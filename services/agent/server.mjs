// Agent service: holds conversations, runs the loop, streams every step.
// It has no keys and no access to the acquirer. All it can do is call MCP
// tools through the Guard.
import { pathToFileURL } from 'node:url';
import { PORTS } from '../../shared/config.mjs';
import { createApp, HttpError, sse } from '../../shared/http.mjs';
import { newId } from '../../shared/crypto.mjs';
import { createClaudeModel, describeModelError } from './model.mjs';
import { runTurn } from './loop.mjs';
import { cliAvailable, runTurnWithCli } from './claude-cli.mjs';

export async function start() {
  const app = createApp('agent');
  const sessions = new Map();
  let model = null;

  // With an API key the agent calls the Anthropic API directly. Without one it
  // drives the same model through the Claude Code CLI login on this machine.
  const hasKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  const backend = process.env.AGENT_BACKEND || (hasKey ? 'api' : cliAvailable() ? 'claude-cli' : 'api');
  console.log(`[agent] model backend: ${backend}`);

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
    const created = { id: newId('ses'), mandateId: req.body.mandate_id, messages: [], events: [], subscribers: new Set(), busy: false };
    sessions.set(created.id, created);
    return { session_id: created.id };
  });

  app.post('/sessions/:id/messages', (req) => {
    const current = session(req.params.id);
    const text = String(req.body.text || '').trim();
    if (!text) throw new HttpError(400, 'empty_message', 'text is required');
    if (current.busy) throw new HttpError(409, 'agent_busy', 'The agent is still working on the previous message');

    current.busy = true;
    const turnStart = current.messages.length;
    current.messages.push({ role: 'user', content: text });
    emit(current, { type: 'user_text', text });

    (async () => {
      try {
        if (backend === 'claude-cli') {
          await runTurnWithCli({ session: current, text, emit: (event) => emit(current, event) });
        } else {
          model ||= createClaudeModel();
          await runTurn({ model, messages: current.messages, mandateId: current.mandateId, emit: (event) => emit(current, event) });
        }
      } catch (error) {
        console.error('[agent]', error);
        emit(current, { type: 'error', message: describeModelError(error) });
        // Roll the failed turn back so the next message starts from a valid history.
        current.messages.length = turnStart;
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

  app.get('/health', () => ({
    backend,
    model: process.env.AGENT_MODEL || (backend === 'api' ? 'claude-opus-5-5' : 'Claude'),
    ready: backend === 'claude-cli' || hasKey,
  }));

  return app.listen(PORTS.agent);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
