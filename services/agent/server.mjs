// Agent service: holds conversations, runs the loop, streams every step.
// It has no keys and no access to the acquirer. All it can do is call MCP
// tools through the Guard.
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { PORTS, DATA_DIR, MERCHANTS } from '../../shared/config.mjs';
import { createPhotoRegistry, describePhotoCheck } from '../../shared/photo.mjs';
import { createApp, HttpError, sse } from '../../shared/http.mjs';
import { newId, sha256 } from '../../shared/crypto.mjs';
import { createClaudeModel, describeModelError } from './model.mjs';
import { runTurn, connectTools } from './loop.mjs';
import { cliAvailable, runTurnWithCli } from './claude-cli.mjs';
import { guideAuto, guideBuy, guideRefund, guideReorder, guideSearch, langOf } from './guide.mjs';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

export async function start() {
  const app = createApp('agent');
  const sessions = new Map();
  let model = null;
  const photos = createPhotoRegistry(path.join(DATA_DIR, 'photos.json'));

  /** The order's creation time, read through the Guard like every other tool call the agent makes. */
  async function orderCreatedAt(mandateId, merchantId, orderId) {
    if (!MERCHANTS.includes(merchantId)) return null;
    const toolbox = await connectTools(mandateId);
    try {
      const { text, isError } = await toolbox.call(`${merchantId}__get_order`, { order_id: orderId });
      return isError ? null : JSON.parse(text).created_at || null;
    } catch {
      return null;
    } finally {
      await toolbox.close();
    }
  }

  // With an API key the agent calls the Anthropic API directly. Without one it
  // drives the same model through the Claude Code CLI login on this machine.
  const hasKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  const backend = process.env.AGENT_BACKEND || (hasKey ? 'api' : cliAvailable() ? 'claude-cli' : 'api');
  console.log(`[agent] model backend: ${backend}`);
  // Set when the model last failed; cleared when it answers again. The console shows plan B while it is set.
  let degraded = backend === 'guide' ? { since: new Date().toISOString(), reason: 'guide_only' } : null;

  function session(id) {
    const found = sessions.get(id);
    if (!found) throw new HttpError(404, 'session_not_found', 'No such session');
    return found;
  }

  function emit(current, event) {
    const stamped = { seq: current.events.length + 1, ts: new Date().toISOString(), ...event };
    current.events.push(stamped);
    for (const push of current.subscribers) push(stamped);
  }

  app.post('/sessions', (req) => {
    if (!req.body.mandate_id) throw new HttpError(400, 'mandate_required', 'mandate_id is required');
    const created = { id: newId('ses'), mandateId: req.body.mandate_id, messages: [], events: [], inspections: [], subscribers: new Set(), busy: false };
    sessions.set(created.id, created);
    return { session_id: created.id };
  });

  app.post('/sessions/:id/messages', (req) => {
    const current = session(req.params.id);
    let text = String(req.body.text || '').trim();
    if (!text) throw new HttpError(400, 'empty_message', 'text is required');
    if (current.busy) throw new HttpError(409, 'agent_busy', 'The agent is still working on the previous message');

    // An optional photo, for example of a parcel that arrived damaged.
    let image = null;
    if (req.body.image) {
      const { media_type: mediaType, data } = req.body.image;
      if (!IMAGE_TYPES.includes(mediaType) || typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        throw new HttpError(400, 'invalid_image', 'image must be a base64 PNG, JPEG or WebP');
      }
      if (data.length > 5_000_000) throw new HttpError(413, 'image_too_large', 'The image is too large. Send one under 3.5 MB.');
      image = { media_type: mediaType, data };
    }
    const inspectOrder = image && req.body.inspect_order ? String(req.body.inspect_order) : null;

    current.busy = true;
    const turnStart = current.messages.length;
    const firstEvent = current.events.length;
    current.messages.push({
      role: 'user',
      content: image ? [{ type: 'image', source: { type: 'base64', media_type: image.media_type, data: image.data } }, { type: 'text', text }] : text,
    });
    emit(current, { type: 'user_text', text, ...(image ? { attachment: 'image' } : {}) });

    (async () => {
      let photoCheck = null;
      try {
        if (inspectOrder) {
          // Cheap fakes first: a reused photo, one taken before the order, one saved by an editor.
          const createdAt = await orderCreatedAt(current.mandateId, String(req.body.inspect_merchant || ''), inspectOrder).catch(() => null);
          photoCheck = photos.check(image, { orderId: inspectOrder, orderCreatedAt: createdAt });
          const lang = req.body.lang === 'en' ? 'en' : langOf(text);
          emit(current, { type: 'photo_check', verdict: photoCheck.verdict, findings: photoCheck.findings, lines: describePhotoCheck(photoCheck, lang) });
          if (photoCheck.findings.length) {
            const lines = describePhotoCheck(photoCheck, 'en').map((line) => `- ${line}`);
            const note = ['', '', '[Photo checks by the system, not written by the user]', ...lines, 'A reused photo or one taken before the order does not support a refund: say what the check found and ask the user for a new photo instead of requesting the refund.'].join('\n');
            text += note;
            const last = current.messages[turnStart];
            if (Array.isArray(last?.content)) last.content.push({ type: 'text', text: note.trim() });
          }
        }
        // A saved item bought again needs no model: the exact product, by SKU, through the same Guard.
        if (req.body.reorder) {
          await guideReorder({ mandateId: current.mandateId, reorder: req.body.reorder, emit: (event) => emit(current, event), lang: req.body.lang === 'en' ? 'en' : 'ka' });
          current.messages.length = turnStart;
          return;
        }
        if (backend === 'guide') {
          await (req.body.scheduled ? guideAuto : guideSearch)({ mandateId: current.mandateId, text: String(req.body.guide_text || text), emit: (event) => emit(current, event), ...(['ka', 'en'].includes(req.body.lang) ? { lang: req.body.lang } : {}) });
          current.messages.length = turnStart;
          return;
        }
        if (backend === 'claude-cli') {
          await runTurnWithCli({ session: current, text, image, emit: (event) => emit(current, event) });
        } else {
          model ||= createClaudeModel();
          await runTurn({ model, messages: current.messages, mandateId: current.mandateId, emit: (event) => emit(current, event) });
        }
        degraded = null;
      } catch (error) {
        console.error('[agent]', error);
        emit(current, { type: 'error', message: describeModelError(error) });
        // Roll the failed turn back so the next message starts from a valid history.
        current.messages.length = turnStart;
        degraded = { since: new Date().toISOString(), reason: describeModelError(error) };
        // Plan B: the guide answers the same message with fixed rules, through the same Guard.
        // A photo needs the model, so it stays with the error above.
        if (!image) {
          try {
            const lang = ['ka', 'en'].includes(req.body.lang) ? req.body.lang : undefined;
            await (req.body.scheduled ? guideAuto : guideSearch)({ mandateId: current.mandateId, text: String(req.body.guide_text || text), emit: (event) => emit(current, event), explain: false, ...(lang ? { lang } : {}) });
          } catch (guideError) {
            console.error('[agent] guide', guideError);
            emit(current, { type: 'error', message: guideError.message });
          }
        }
      } finally {
        if (inspectOrder) {
          // What the agent said about the photo is kept with the order, for the dispute file.
          const said = current.events.slice(firstEvent).filter((event) => event.type === 'assistant_text').map((event) => event.text);
          current.inspections.push({
            order_id: inspectOrder,
            at: new Date().toISOString(),
            image_media_type: image.media_type,
            image_sha256: sha256(image.data),
            ...(photoCheck ? { photo_check: { verdict: photoCheck.verdict, findings: photoCheck.findings, camera: photoCheck.camera, file_sha256: photoCheck.sha256 } } : {}),
            summary: said.join('\n\n') || null,
          });
        }
        current.busy = false;
        emit(current, { type: 'turn_done' });
      }
    })();

    return { accepted: true };
  });

  // Plan B actions the console sends from buttons: search, buy the picked option, refund an order.
  app.post('/sessions/:id/guide', (req) => {
    const current = session(req.params.id);
    if (current.busy) throw new HttpError(409, 'agent_busy', 'The agent is still working on the previous message');
    const { action } = req.body;
    const lang = req.body.lang === 'en' ? 'en' : req.body.lang === 'ka' ? 'ka' : langOf(req.body.text);
    const out = (event) => emit(current, event);
    let job;
    if (action === 'search') {
      const text = String(req.body.text || '').trim();
      if (!text) throw new HttpError(400, 'empty_message', 'text is required');
      emit(current, { type: 'user_text', text });
      job = () => guideSearch({ mandateId: current.mandateId, text, emit: out, lang, explain: Boolean(degraded) });
    } else if (action === 'buy') {
      const option = req.body.option;
      if (!option?.sku || !option?.merchant_id) throw new HttpError(400, 'option_required', 'option with sku and merchant_id is required');
      emit(current, { type: 'user_text', text: lang === 'ka' ? `ვიყიდი: ${option.title}` : `Buy: ${option.title_en || option.title}` });
      // perks: false (the judge tour) buys without a coupon, so a rehearsal never uses up the user's perks.
      job = () => guideBuy({ mandateId: current.mandateId, option, qty: req.body.qty, emit: out, lang, usePerks: req.body.perks !== false });
    } else if (action === 'refund') {
      if (!req.body.order_id || !req.body.merchant_id) throw new HttpError(400, 'order_required', 'order_id and merchant_id are required');
      emit(current, { type: 'user_text', text: lang === 'ka' ? `დაბრუნება: ${req.body.order_id}` : `Return: ${req.body.order_id}` });
      job = () => guideRefund({ mandateId: current.mandateId, merchantId: req.body.merchant_id, orderId: req.body.order_id, reason: req.body.reason, emit: out, lang });
    } else {
      throw new HttpError(400, 'unknown_action', 'action must be search, buy or refund');
    }
    current.busy = true;
    (async () => {
      try {
        await job();
      } catch (error) {
        console.error('[agent] guide', error);
        emit(current, { type: 'error', message: error.message });
      } finally {
        current.busy = false;
        emit(current, { type: 'turn_done' });
      }
    })();
    return { accepted: true };
  });

  app.get('/sessions/:id/events', (req, res) => {
    const current = session(req.params.id);
    const push = sse(req, res);
    for (const event of current.events) push(event);
    current.subscribers.add(push);
    req.on('close', () => current.subscribers.delete(push));
  });

  // Same events as the stream, for clients behind a proxy that buffers event streams.
  app.get('/sessions/:id/poll', (req) => {
    const current = session(req.params.id);
    const since = Number(req.query.since || 0);
    return { busy: current.busy, events: current.events.filter((event) => event.seq > since) };
  });

  // The conversation as a record: what was said and which tools were called. Tool results are shortened.
  app.get('/sessions/:id/transcript', (req) => {
    const current = session(req.params.id);
    const conversation = current.events
      .filter((event) => ['user_text', 'assistant_text', 'tool_call', 'tool_result', 'error'].includes(event.type))
      .map((event) => {
        const base = { seq: event.seq, ts: event.ts, type: event.type };
        if (event.type === 'tool_call') return { ...base, tool: event.name, input: event.input, ...(event.by ? { by: event.by } : {}) };
        if (event.type === 'tool_result') return { ...base, is_error: Boolean(event.is_error), output: String(event.output || '').slice(0, 600) };
        if (event.type === 'error') return { ...base, message: event.message };
        return { ...base, text: event.text, ...(event.attachment ? { attachment: event.attachment } : {}) };
      });
    return { session_id: current.id, mandate_id: current.mandateId, backend, conversation, inspections: current.inspections };
  });

  app.get('/health', () => ({
    backend,
    model: process.env.AGENT_MODEL || (backend === 'api' ? 'claude-opus-5-5' : 'Claude'),
    ready: backend === 'claude-cli' || backend === 'guide' || hasKey,
    guide: true,
    degraded,
  }));

  return app.listen(PORTS.agent);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
