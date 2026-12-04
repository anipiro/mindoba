// User console backend. It stands in for the user's own device: it holds the
// user's signing key, signs mandates and approval decisions, and serves the UI.
// The agent has no access to this process or its key.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PORTS, MERCHANTS, url } from '../../shared/config.mjs';
import { createApp, HttpError, call } from '../../shared/http.mjs';
import { sign, loadPrivateKey, newId } from '../../shared/crypto.mjs';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const PROXIED = new Set(['guard', 'agent', 'bank', ...MERCHANTS]);

export async function start() {
  const userKey = loadPrivateKey('user');
  const app = createApp('console');

  const forward = (result) => {
    if (!result.ok) throw new HttpError(result.status, result.data.error || 'upstream_error', result.data.message);
    return result.data;
  };

  app.get('/api/merchants', async () => {
    const shops = await Promise.all(
      MERCHANTS.map(async (id) => {
        try {
          const { data } = await call(`${url(id)}/admin/state`);
          return { id, name: data.name, city: data.city, online: true };
        } catch {
          return { id, name: id, online: false };
        }
      }),
    );
    return { merchants: shops };
  });

  /**
   * Card rail: the user saves a card at a shop once (TPay saveCard). The shop
   * starts the link, the user completes the acquirer's hosted page. In this
   * demo the console completes that page on the user's behalf.
   */
  async function linkCard(merchantId, mandateId) {
    const started = forward(await call(`${url(merchantId)}/cards/link`, { method: 'POST', body: { mandate_id: mandateId } }));
    forward(await call(`${url('bank')}/checkout/${started.pay_id}/approve`, { method: 'POST', body: {} }));
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const status = forward(await call(`${url(merchantId)}/cards/status?mandate=${mandateId}`));
      if (status.linked) return { merchant_id: merchantId, card_mask: status.card_mask };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new HttpError(502, 'card_link_failed', `ბარათის მიბმა მაღაზიაში ${merchantId} ვერ დასრულდა`);
  }

  // The user fills in the form; this builds the Intent Mandate and signs it.
  app.post('/api/mandates', async (req) => {
    const form = req.body;
    const mandate = {
      type: 'IntentMandate',
      id: newId('im'),
      user_id: 'demo-user',
      agent_id: 'mindoba-agent',
      intent: String(form.intent || '').trim(),
      currency: 'GEL',
      budget_total: Number(form.budget_total),
      auto_approve_limit: Number(form.auto_approve_limit),
      max_quantity: Number(form.max_quantity || 1),
      max_authorizations: 6,
      allowed_categories: form.allowed_categories,
      allowed_merchants: form.allowed_merchants,
      deliver_by: form.deliver_by || null,
      payment_rail: form.payment_rail === 'solana-devnet' ? 'solana-devnet' : 'tbc-card',
      created_at: new Date().toISOString(),
      valid_until: new Date(Date.now() + Number(form.valid_days || 7) * 86_400_000).toISOString(),
    };
    const registered = forward(await call(`${url('guard')}/mandates`, { method: 'POST', body: { mandate, signature: sign(mandate, userKey) } }));
    if (mandate.payment_rail === 'tbc-card') {
      registered.linked_cards = await Promise.all(mandate.allowed_merchants.map((merchantId) => linkCard(merchantId, mandate.id)));
    }
    const session = forward(await call(`${url('agent')}/sessions`, { method: 'POST', body: { mandate_id: mandate.id } }));
    return { mandate: registered, session_id: session.session_id };
  });

  app.post('/api/mandates/:id/revoke', async (req) => {
    const revocation = { mandate_id: req.params.id, revoked_at: new Date().toISOString() };
    const revoked = forward(
      await call(`${url('guard')}/mandates/${req.params.id}/revoke`, { method: 'POST', body: { revocation, signature: sign(revocation, userKey) } }),
    );
    // The saved cards go with the mandate.
    await Promise.allSettled(MERCHANTS.map((merchantId) => call(`${url(merchantId)}/cards/unlink`, { method: 'POST', body: { mandate_id: req.params.id } })));
    return revoked;
  });

  // Approve or reject a purchase the Guard stopped. The decision is signed with the user's key.
  app.post('/api/approvals/:id', async (req) => {
    const decision = {
      approval_id: req.params.id,
      decision: req.body.decision,
      note: String(req.body.note || '').slice(0, 300),
      decided_at: new Date().toISOString(),
    };
    return forward(
      await call(`${url('guard')}/approvals/${req.params.id}/decision`, { method: 'POST', body: { decision, signature: sign(decision, userKey) } }),
    );
  });

  /** /svc/<service>/<path> is piped to that service, so the browser needs one origin only. */
  function proxy(req, res, service, rest) {
    const upstream = http.request(
      { host: '127.0.0.1', port: PORTS[service], path: rest, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${PORTS[service]}` } },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'service_unavailable', message: `${service} არ პასუხობს` }));
    });
    res.on('close', () => upstream.destroy()); // the browser went away (for example an event stream was closed)
    req.pipe(upstream);
  }

  function serveStatic(req, res, pathname) {
    const file = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': `${MIME[path.extname(file)] || 'application/octet-stream'}; charset=utf-8`, 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer((req, res) => {
    const { pathname, search } = new URL(req.url, 'http://localhost');
    const svc = /^\/svc\/([^/]+)(\/.*)$/.exec(pathname);
    if (svc && PROXIED.has(svc[1])) return proxy(req, res, svc[1], svc[2] + search);
    if (pathname.startsWith('/api/')) return app.handler(req, res);
    return serveStatic(req, res, pathname);
  });

  await new Promise((resolve) => server.listen(PORTS.console, '127.0.0.1', resolve));
  console.log(`[console] http://127.0.0.1:${PORTS.console}`);
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
