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
          return { id, name: data.name, name_en: data.name_en, city: data.city, city_en: data.city_en, online: true };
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

  // Dispute file: one printable page with everything a human reviewer needs
  // about an order: the mandate, the order and payment, and the Guard's journal.
  app.get('/api/disputes/:merchant/:orderId', async (req, res) => {
    const { merchant, orderId } = req.params;
    if (!MERCHANTS.includes(merchant)) throw new HttpError(404, 'unknown_merchant', merchant);
    const en = req.query.lang === 'en';
    const shop = forward(await call(`${url(merchant)}/admin/state`));
    const order = shop.orders.find((o) => o.order_id === orderId);
    if (!order) throw new HttpError(404, 'order_not_found', orderId);
    const guard = req.query.mandate ? forward(await call(`${url('guard')}/state?mandate=${req.query.mandate}`)) : {};
    const journal = req.query.mandate ? forward(await call(`${url('guard')}/audit?mandate=${req.query.mandate}`)) : { entries: [], chain: {} };
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    const t = en
      ? { title: 'Dispute file', made: 'Generated', order: 'Order', shop: 'Shop', status: 'Status', total: 'Total', rail: 'Payment rail', payment: 'Payment reference', delivery: 'Delivery', refund: 'Refund', mandate: 'Mandate terms', budget: 'Budget', limit: 'Limit without asking', categories: 'Categories', shops: 'Allowed shops', signed: 'Signed', journal: 'Guard journal for this mandate', chainOk: 'Hash chain intact', chainBad: 'Hash chain BROKEN', entries: 'entries', head: 'chain head', note: 'This file is assembled from the shop record, the acquirer or chain reference and the Guard journal. Journal entries are hash-chained: a changed or removed entry breaks the chain.', actor: 'Actor', event: 'Event', details: 'Details', time: 'Time', items: 'Items' }
      : { title: 'დავის ფაილი', made: 'შექმნილია', order: 'შეკვეთა', shop: 'მაღაზია', status: 'სტატუსი', total: 'ჯამი', rail: 'გადახდის არხი', payment: 'გადახდის იდენტიფიკატორი', delivery: 'მიწოდება', refund: 'თანხის დაბრუნება', mandate: 'მინდობილობის პირობები', budget: 'ბიუჯეტი', limit: 'ზღვარი დაუკითხავად', categories: 'კატეგორიები', shops: 'ნებადართული მაღაზიები', signed: 'ხელმოწერილია', journal: 'Guard-ის ჟურნალი ამ მინდობილობაზე', chainOk: 'ჰეშ-ჯაჭვი მთელია', chainBad: 'ჰეშ-ჯაჭვი დარღვეულია', entries: 'ჩანაწერი', head: 'ჯაჭვის თავი', note: 'ფაილი შედგენილია მაღაზიის ჩანაწერის, ბანკის ან ჯაჭვის იდენტიფიკატორისა და Guard-ის ჟურნალის მიხედვით. ჟურნალის ჩანაწერები ჰეშ-ჯაჭვითაა დაკავშირებული: შეცვლილი ან წაშლილი ჩანაწერი ჯაჭვს არღვევს.', actor: 'ვინ', event: 'მოვლენა', details: 'დეტალები', time: 'დრო', items: 'ნივთები' };
    const m = guard.mandate;
    const row = (label, value) => (value ? `<tr><th>${label}</th><td>${value}</td></tr>` : '');
    const link = (href) => `<a href="${esc(href)}">${esc(href)}</a>`;
    const reference = order.solana ? link(order.solana.explorer_url) : esc([order.pay_id, order.payment_status, order.payment_result].filter(Boolean).join(', '));
    const refund = order.refund ? `${esc(order.refund.amount)} ₾, ${esc(order.refund.reason)}${order.refund.explorer_url ? `<br>${link(order.refund.explorer_url)}` : ''}` : '';
    const summarize = (data) => esc(JSON.stringify(data, (key, value) => (key === 'mandate' ? undefined : value)).slice(0, 420));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html lang="${en ? 'en' : 'ka'}"><head><meta charset="utf-8"><title>${t.title} ${esc(order.order_id)}</title>
      <style>
        body { font: 14px/1.5 'Noto Sans Georgian', 'Segoe UI', sans-serif; color: #14213d; max-width: 900px; margin: 32px auto; padding: 0 24px; }
        h1 { font: 700 26px/1.2 'Noto Serif Georgian', Georgia, serif; margin: 0; }
        h2 { font: 700 17px/1.3 'Noto Serif Georgian', Georgia, serif; margin: 28px 0 8px; border-bottom: 2px solid #14213d; padding-bottom: 4px; }
        .meta { color: #5a6780; margin: 4px 0 0; }
        table { border-collapse: collapse; width: 100%; }
        th, td { text-align: left; vertical-align: top; padding: 6px 10px; border-bottom: 1px solid #dfe5ec; }
        th { width: 210px; color: #5a6780; font-weight: 600; }
        .log th { width: auto; background: #f1f4fd; color: #14213d; }
        .log td { font-size: 12.5px; word-break: break-word; }
        .chain { display: inline-block; padding: 4px 12px; border-radius: 999px; font-weight: 600; background: #e2f4ea; color: #17794e; }
        .chain.bad { background: #fceceA; color: #b3261e; }
        .note { color: #5a6780; font-size: 12.5px; margin-top: 18px; }
        a { color: #1f33a0; word-break: break-all; }
        @media print { body { margin: 0; } }
      </style></head><body>
      <h1>${t.title}: ${esc(order.order_id)}</h1>
      <p class="meta">Mindoba, ${t.made} ${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC</p>
      <h2>${t.order}</h2>
      <table>
        ${row(t.shop, esc(en ? shop.name_en || shop.name : shop.name))}
        ${row(t.items, order.items.map((i) => `${i.qty} × ${esc(i.title)} (${i.unit_price} ₾)`).join('<br>'))}
        ${row(t.total, `${order.total} ₾`)}
        ${row(t.status, esc(order.status))}
        ${row(t.rail, esc(order.rail))}
        ${row(t.payment, reference)}
        ${row(t.delivery, order.delivery ? esc([order.delivery.status, order.delivery.note].filter(Boolean).join(': ')) : '')}
        ${row(t.refund, refund)}
      </table>
      ${
        m
          ? `<h2>${t.mandate}</h2><table>
        ${row('№', esc(m.id))}
        ${row(t.budget, `${m.budget_total} ₾`)}
        ${row(t.limit, `${m.auto_approve_limit} ₾`)}
        ${row(t.categories, esc(m.allowed_categories.join(', ')))}
        ${row(t.shops, esc(m.allowed_merchants.join(', ')))}
        ${row(t.rail, esc(m.payment_rail))}
        ${row(t.signed, esc(`${m.user_id}, ${m.created_at}`))}
      </table>`
          : ''
      }
      <h2>${t.journal}</h2>
      <p><span class="chain ${journal.chain.valid ? '' : 'bad'}">${journal.chain.valid ? t.chainOk : t.chainBad}</span> ${journal.chain.entries ?? 0} ${t.entries}, ${t.head} ${esc(String(journal.chain.head || '').slice(0, 16))}…</p>
      <table class="log"><tr><th>№</th><th>${t.time}</th><th>${t.actor}</th><th>${t.event}</th><th>${t.details}</th></tr>
        ${journal.entries.map((e) => `<tr><td>${e.seq}</td><td>${esc(e.ts.slice(11, 19))}</td><td>${esc(e.actor)}</td><td>${esc(e.type)}</td><td>${summarize(e.data)}</td></tr>`).join('')}
      </table>
      <p class="note">${t.note}</p>
    </body></html>`);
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
