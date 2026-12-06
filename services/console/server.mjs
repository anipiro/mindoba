// User console backend. It stands in for the user's own device: it holds the
// user's signing key, signs mandates, approval decisions and delivery
// confirmations, and serves the UI. The agent has no access to this process or
// its key.
//
// Who may use it: a browser on this machine is the user. Anyone who arrives
// another way (for example through a public tunnel link) must first enter the
// access code from data/access-code.txt and then carries a session cookie.
// Without it nothing here answers, so a stranger with the link cannot approve
// a payment or change demo state. ACCESS_CODE=off in .env turns this gate off.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PORTS, MERCHANTS, DATA_DIR, url, CONSOLE_HOST, catalogPath } from '../../shared/config.mjs';
import { checkShop, shopFromCsv, joinShop, onShopJoined, liveJoinAvailable } from '../../shared/shops.mjs';
import { createApp, HttpError, call, readBody, INTERNAL_HEADER } from '../../shared/http.mjs';
import { sign, sha256, loadPrivateKey, loadInternalToken, newId } from '../../shared/crypto.mjs';
import { loadWallet, walletAddresses, approveDelegate, revokeDelegate, readDelegation, mandateAnchorMemo, gelToUnits, DELEGATED, formatUnits, approveCouponNft, explorerTx } from '../../shared/solana.mjs';
import { railAmountOf } from '../../shared/perks.mjs';
import { draftMandate, searchWords, matchScore } from '../../shared/draft.mjs';
import QRCode from 'qrcode';
import { currentRate } from '../../shared/rate.mjs';

const firstLine = (error) => String(error?.message || error).split(/\r?\n/)[0];

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const PROXIED = new Set(['guard', 'agent', 'bank', ...MERCHANTS]);
const COOKIE = 'mindoba_session';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

function loginPage(failed) {
  return `<!doctype html><html lang="ka"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>მინდობა</title>
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Georgian:wght@400;600&family=Noto+Serif+Georgian:wght@600;700&display=swap" rel="stylesheet">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #101b33; color: #14213d; font: 16px/1.5 'Noto Sans Georgian', 'Segoe UI', sans-serif; }
  form { background: #fbfaf5; width: min(92vw, 400px); padding: 34px 32px 30px; border-radius: 6px; box-shadow: 0 24px 60px rgba(0, 0, 0, .4); }
  h1 { font: 700 26px/1.2 'Noto Serif Georgian', Georgia, serif; margin: 0 0 6px; }
  p { margin: 0 0 20px; color: #5a6780; font-size: 14.5px; }
  label { display: block; font-weight: 600; font-size: 14px; margin-bottom: 6px; }
  input { width: 100%; box-sizing: border-box; padding: 12px 14px; font: 600 20px/1 ui-monospace, Consolas, monospace; letter-spacing: .18em; text-transform: uppercase; border: 1.5px solid #b9c2d3; border-radius: 4px; background: #fff; color: #14213d; }
  input:focus-visible, button:focus-visible { outline: 3px solid #2b44c7; outline-offset: 2px; }
  button { margin-top: 16px; width: 100%; padding: 13px; border: 0; border-radius: 4px; background: #2b44c7; color: #fff; font: 600 16px/1 inherit; cursor: pointer; }
  .wrong { color: #8a4b00; background: #fdf1dc; padding: 9px 12px; border-radius: 4px; font-size: 14px; margin-bottom: 16px; }
</style></head><body>
<form method="post" action="/login">
  <h1>მინდობა</h1>
  <p>ეს დემო დაცულია წვდომის კოდით. კოდი გუნდის წევრისგან მიიღე.<br>This demo opens with an access code. Ask the team for it.</p>
  ${failed ? '<div class="wrong">კოდი არ ემთხვევა. სცადე ხელახლა. / That code does not match. Try again.</div>' : ''}
  <label for="code">წვდომის კოდი / Access code</label>
  <input id="code" name="code" autocomplete="off" autofocus required maxlength="12">
  <button>შესვლა / Open</button>
</form></body></html>`;
}

const prefsFile = () => path.join(DATA_DIR, 'prefs.json');
function readPrefs() {
  try {
    return { favorites: [], default_rail: 'tbc-card', ...JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) };
  } catch {
    return { favorites: [], default_rail: 'tbc-card' };
  }
}
const writePrefs = (prefs) => fs.writeFileSync(prefsFile(), JSON.stringify(prefs, null, 2));

export async function start() {
  const userKey = loadPrivateKey('user');
  const app = createApp('console');

  // ---- Access ----
  const codeFile = path.join(DATA_DIR, 'access-code.txt');
  if (!fs.existsSync(codeFile)) {
    fs.writeFileSync(codeFile, Array.from(crypto.randomBytes(8), (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join(''));
  }
  // Hosted copies have no readable disk: MINDOBA_ACCESS_CODE (a secret in the host's settings) sets the code instead.
  const accessCode = String(process.env.MINDOBA_ACCESS_CODE || '').trim().toUpperCase() || fs.readFileSync(codeFile, 'utf8').trim();
  // ACCESS_CODE=off opens the console to anyone with the link (for example judges on a public tunnel).
  const codeRequired = String(process.env.ACCESS_CODE || '').trim().toLowerCase() !== 'off';
  if (!codeRequired) console.log('[console] ACCESS_CODE=off: visitors through a public link are let in without the access code');
  const sessionSecret = crypto.randomBytes(32);
  const sessionToken = (id) => `${id}.${crypto.createHmac('sha256', sessionSecret).update(id).digest('hex')}`;
  const attempts = []; // timestamps of recent wrong codes, to slow guessing down

  const sameText = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

  /** A request that reached this port directly from this machine, not through a tunnel or proxy. */
  function isLocal(req) {
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    const forwarded = req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-host'] || req.headers.forwarded;
    return !forwarded && ['127.0.0.1', 'localhost', '[::1]'].includes(host) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  }

  function hasSession(req) {
    const cookie = String(req.headers.cookie || '').split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`));
    if (!cookie) return false;
    const value = cookie.slice(COOKIE.length + 1);
    const id = value.split('.')[0];
    return sameText(value, sessionToken(id));
  }

  /** A page on another site must not be able to drive this console through the user's browser. */
  function crossSite(req) {
    const origin = req.headers.origin;
    if (!origin || origin === 'null') return origin === 'null' && req.method !== 'GET';
    try {
      return new URL(origin).host !== req.headers.host;
    } catch {
      return true;
    }
  }

  async function login(req, res) {
    const now = Date.now();
    while (attempts.length && attempts[0] < now - 60_000) attempts.shift();
    if (attempts.length >= 8) {
      res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '60' }).end('Too many attempts. Wait a minute.');
      return;
    }
    const body = await readBody(req).catch(() => ({}));
    const given = String(body.code || '').trim().toUpperCase();
    if (!sameText(given, accessCode)) {
      attempts.push(now);
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(loginPage(true));
      return;
    }
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.writeHead(303, {
      location: '/',
      'set-cookie': `${COOKIE}=${sessionToken(crypto.randomBytes(12).toString('hex'))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}`,
    }).end();
  }

  const forward = (result) => {
    if (!result.ok) throw new HttpError(result.status, result.data.error || 'upstream_error', result.data.message);
    return result.data;
  };

  const knownShop = (merchant) => {
    if (!MERCHANTS.includes(merchant)) throw new HttpError(404, 'unknown_merchant', merchant);
    return merchant;
  };

  app.get('/api/merchants', async () => {
    const shops = await Promise.all(
      MERCHANTS.map(async (id) => {
        try {
          const { data } = await call(`${url(id)}/admin/state`);
          return {
            id,
            name: data.name,
            name_en: data.name_en,
            city: data.city,
            city_en: data.city_en,
            poisoned: data.poisoned || [],
            delivery_fee: data.delivery_fee,
            free_delivery_from: data.free_delivery_from,
            return_days: data.return_days,
            return_policy: data.return_policy,
            categories: data.categories || [],
            sponsored_products: data.sponsored_products || [],
            favorite: readPrefs().favorites.includes(id),
            online: Boolean(data.name),
          };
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

  // The user fills in the form (or a scheduled task does); this builds the Intent Mandate and signs it.
  async function createMandate(form) {
    const allowedMerchants = Array.isArray(form.allowed_merchants) ? form.allowed_merchants : [];
    // Favourite shops ride along as a preference the agent searches first; never as a rule.
    const preferred = (Array.isArray(form.preferred_merchants) ? form.preferred_merchants : readPrefs().favorites).filter((id) => allowedMerchants.includes(id));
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
      max_authorizations: Number(form.max_authorizations) > 0 ? Math.min(12, Number(form.max_authorizations)) : 6,
      allowed_categories: form.allowed_categories,
      allowed_merchants: form.allowed_merchants,
      deliver_by: form.deliver_by || null,
      payment_rail: form.payment_rail === 'solana-devnet' ? 'solana-devnet' : 'tbc-card',
      ...(preferred.length ? { preferred_merchants: preferred } : {}),
      ...(form.scheduled ? { scheduled: { schedule_id: String(form.scheduled.schedule_id), run_at: String(form.scheduled.run_at) } } : {}),
      // Buying as a gift: the recipient is locked into what the user signs. The Guard refuses any cart that names someone else.
      ...(form.gift
        ? {
            gift: {
              recipientName: String(form.gift.recipientName || '').trim(),
              recipientPhone: String(form.gift.recipientPhone || '').trim(),
              recipientAddress: String(form.gift.recipientAddress || '').trim(),
              giftMessage: String(form.gift.giftMessage || '').trim(),
              hidePriceOnReceipt: Boolean(form.gift.hidePriceOnReceipt),
            },
          }
        : {}),
      created_at: new Date().toISOString(),
      valid_until: new Date(Date.now() + Number(form.valid_days || 7) * 86_400_000).toISOString(),
    };
    const signature = sign(mandate, userKey);
    // Solana rail: the user's own wallet anchors the signed mandate on chain and, with tGEL,
    // approves the Guard's key as delegate for exactly the budget (the on-chain spending cap).
    let onchain;
    const wallets = walletAddresses();
    if (mandate.payment_rail === 'solana-devnet' && wallets.user) {
      try {
        const units = DELEGATED ? gelToUnits(mandate.budget_total) : 0;
        onchain = { signature: await approveDelegate(loadWallet('user'), wallets.payer, units, mandateAnchorMemo(mandate, signature)) };
      } catch (error) {
        if (DELEGATED) {
          throw new HttpError(502, 'anchor_failed', `მინდობილობის ჯაჭვზე დამტკიცება ვერ მოხერხდა: ${firstLine(error)}`);
        }
        // With test SOL the anchor is a bonus: the mandate still works without it.
      }
    }
    const registered = forward(await call(`${url('guard')}/mandates`, { method: 'POST', body: { mandate, signature, ...(onchain ? { onchain } : {}) }, timeout: 45_000 }));
    if (mandate.payment_rail === 'tbc-card') {
      registered.linked_cards = await Promise.all(mandate.allowed_merchants.map((merchantId) => linkCard(merchantId, mandate.id)));
    }
    const session = forward(await call(`${url('agent')}/sessions`, { method: 'POST', body: { mandate_id: mandate.id } }));
    return { mandate: registered, session_id: session.session_id };
  }

  app.post('/api/mandates', (req) => createMandate(req.body));

  // ---- Preferences: favourite shops and the usual payment rail ----
  app.get('/api/prefs', () => readPrefs());
  // The USD rate of this run (TBC Exchange Rates API, NBG, or fixed), shown in the footer.
  app.get('/api/rate', () => currentRate());
  app.post('/api/prefs', (req) => {
    const prefs = readPrefs();
    if (Array.isArray(req.body.favorites)) prefs.favorites = [...new Set(req.body.favorites.filter((id) => MERCHANTS.includes(id)))];
    if (['tbc-card', 'solana-devnet'].includes(req.body.default_rail)) prefs.default_rail = req.body.default_rail;
    writePrefs(prefs);
    return prefs;
  });

  async function shopsInfo() {
    return Promise.all(
      MERCHANTS.map(async (id) => {
        const result = await call(`${url(id)}/admin/state`).catch(() => ({ ok: false }));
        return result.ok ? { id, online: true, ...result.data } : { id, online: false };
      }),
    );
  }

  // "What do you need?": one sentence becomes a draft mandate for the user to check and sign. Rules, no model.
  app.post('/api/draft', async (req) => {
    const prefs = readPrefs();
    const shops = await shopsInfo();
    return { draft: draftMandate(String(req.body.text || ''), { shops, favorites: prefs.favorites, defaultRail: prefs.default_rail }) };
  });

  // ---- Offers: everything listed here really applies at checkout ----
  app.get('/api/offers', async () => {
    const [view, shops] = await Promise.all([perksView().catch(() => null), shopsInfo()]);
    const offers = [];
    const active = (view?.coupons || []).filter((c) => c.status === 'active' && Date.parse(c.expires_at) > Date.now());
    const first = active.find((c) => c.first_order_only);
    if (first && !view.orders_completed) offers.push({ kind: 'first_order', coupon_id: first.id, value: first.value, unit: first.kind, min_spend_gel: first.min_spend_gel, expires_at: first.expires_at });
    for (const c of active.filter((c) => !c.first_order_only)) {
      offers.push({ kind: 'coupon', coupon_id: c.id, title: c.title, title_en: c.title_en, value: c.value, unit: c.kind, merchant_id: c.merchant_id, min_spend_gel: c.min_spend_gel, expires_at: c.expires_at });
    }
    if (view && view.points.available >= 200) offers.push({ kind: 'points', available: view.points.available });
    for (const shop of shops.filter((s) => s.online)) offers.push({ kind: 'free_delivery', merchant_id: shop.id, from_gel: shop.free_delivery_from, fee_gel: shop.delivery_fee });
    for (const shop of shops.filter((s) => s.online)) for (const p of shop.sponsored_products || []) offers.push({ kind: 'sponsored', merchant_id: shop.id, ...p });
    return { offers, orders_completed: view?.orders_completed ?? 0 };
  });

  // ---- Scheduled tasks: a request the user signs now and the console starts later ----
  const schedulesFile = path.join(DATA_DIR, 'schedules.json');
  let schedules = [];
  try {
    schedules = JSON.parse(fs.readFileSync(schedulesFile, 'utf8'));
  } catch {
    schedules = [];
  }
  const saveSchedules = () => fs.writeFileSync(schedulesFile, JSON.stringify(schedules, null, 2));
  const REPEAT_MS = { daily: 86_400_000, weekly: 7 * 86_400_000 };

  app.get('/api/schedules', () => ({ schedules: [...schedules].reverse() }));

  app.post('/api/schedules', (req) => {
    const { run_at: runAt, repeat = 'once' } = req.body;
    // A saved item repeats as itself: the console writes the terms from the item, so nothing else is needed.
    const item = req.body.saved_id ? savedItem(String(req.body.saved_id)) : null;
    const text = item ? reorderText(item, req.body.lang) : req.body.text;
    const form = item ? reorderTerms(item, req.body.lang) : req.body.form;
    if (!String(text || '').trim()) throw new HttpError(400, 'text_required', 'What should the agent do?');
    if (Number.isNaN(Date.parse(runAt))) throw new HttpError(400, 'run_at_invalid', 'run_at must be a date');
    if (!['once', 'daily', 'weekly'].includes(repeat)) throw new HttpError(400, 'repeat_invalid', 'repeat must be once, daily or weekly');
    if (!form || !Array.isArray(form.allowed_categories) || !Array.isArray(form.allowed_merchants)) throw new HttpError(400, 'form_required', 'The mandate terms are required');
    // The user's consent to the standing task, signed with the user's key like a mandate.
    const consent = {
      type: 'ScheduledTask',
      id: newId('sch'),
      text: String(text).slice(0, 300),
      terms: form,
      run_at: new Date(runAt).toISOString(),
      repeat,
      created_at: new Date().toISOString(),
      ...(item ? { reorder: { saved_id: item.id, merchant_id: item.merchant_id, sku: item.sku, qty: item.qty, unit_price: item.unit_price } } : {}),
      ...(['ka', 'en'].includes(req.body.lang) ? { lang: req.body.lang } : {}),
    };
    const task = { ...consent, status: 'scheduled', signature: sign(consent, userKey), runs: [] };
    schedules.push(task);
    saveSchedules();
    return task;
  });

  app.post('/api/schedules/:id/cancel', (req) => {
    const task = schedules.find((t) => t.id === req.params.id);
    if (!task) throw new HttpError(404, 'schedule_not_found', req.params.id);
    task.status = 'cancelled';
    saveSchedules();
    return task;
  });

  async function runSchedule(task) {
    const run = { at: new Date().toISOString(), status: 'started' };
    task.runs.unshift(run);
    task.runs = task.runs.slice(0, 10);
    try {
      const created = await createMandate({ ...task.terms, intent: task.terms.intent || task.text, scheduled: { schedule_id: task.id, run_at: task.run_at } });
      run.mandate_id = created.mandate.id;
      run.session_id = created.session_id;
      forward(await call(`${url('agent')}/sessions/${created.session_id}/messages`, { method: 'POST', body: { text: task.text, scheduled: true, ...(task.reorder ? { reorder: task.reorder } : {}), ...(task.lang ? { lang: task.lang } : {}) } }));
    } catch (error) {
      run.status = 'failed';
      run.error = firstLine(error);
    }
    if (REPEAT_MS[task.repeat]) {
      let next = Date.parse(task.run_at);
      while (next <= Date.now()) next += REPEAT_MS[task.repeat];
      task.run_at = new Date(next).toISOString();
    } else {
      task.status = run.status === 'failed' ? 'failed' : 'done';
    }
    saveSchedules();
    return run;
  }

  app.post('/api/schedules/:id/run-now', async (req) => {
    const task = schedules.find((t) => t.id === req.params.id && t.status === 'scheduled');
    if (!task) throw new HttpError(404, 'schedule_not_found', req.params.id);
    const run = await runSchedule(task);
    return { task, run };
  });

  let ticking = false;
  setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      for (const task of schedules.filter((t) => t.status === 'scheduled' && Date.parse(t.run_at) <= Date.now())) await runSchedule(task);
    } finally {
      ticking = false;
    }
  }, 15_000).unref();

  // ---- My usuals: an item bought once, saved so the next order needs no search ----
  const savedFile = path.join(DATA_DIR, 'saved.json');
  let saved = [];
  try {
    saved = JSON.parse(fs.readFileSync(savedFile, 'utf8'));
  } catch {
    saved = [];
  }
  const saveSaved = () => fs.writeFileSync(savedFile, JSON.stringify(saved, null, 2));
  const MAX_SAVED = 24;

  function savedItem(id) {
    const item = saved.find((x) => x.id === id);
    if (!item) throw new HttpError(404, 'saved_not_found', id);
    return item;
  }
  function catalogProduct(merchantId, sku) {
    try {
      return JSON.parse(fs.readFileSync(catalogPath(merchantId), 'utf8')).products.find((p) => p.sku === sku) || null;
    } catch {
      return null;
    }
  }
  const reorderText = (item, lang) => (lang === 'en' ? `Buy my usual again: ${item.title_en || item.title}` : `ჩემი ჩვეული ხელახლა: ${item.title}`);
  // The terms of a reorder: this one shop, this one category, and room for the price to move up to 15%.
  // A bigger jump stops at the Guard instead of being paid.
  function reorderTerms(item, lang) {
    const budget = Math.ceil(item.unit_price * item.qty * 1.15 + (item.delivery_fee || 0));
    return {
      intent: reorderText(item, lang),
      budget_total: budget,
      auto_approve_limit: budget,
      max_quantity: item.qty,
      max_authorizations: 2,
      allowed_categories: [item.category],
      allowed_merchants: [item.merchant_id],
      preferred_merchants: [item.merchant_id],
      payment_rail: readPrefs().default_rail,
      valid_days: 1,
    };
  }

  app.get('/api/saved', () => ({ items: [...saved].reverse() }));

  // Saves an item from a paid order. The price, title and category come from the shop's own records.
  app.post('/api/saved', async (req) => {
    const merchantId = knownShop(String(req.body.merchant_id || ''));
    const shop = forward(await call(`${url(merchantId)}/admin/state`));
    const order = shop.orders.find((o) => o.order_id === String(req.body.order_id || ''));
    if (!order) throw new HttpError(404, 'order_not_found', String(req.body.order_id || ''));
    // Gift cards are made per order and are not in the catalog, so they never qualify.
    const fits = (i) => (!req.body.sku || i.sku === req.body.sku) && catalogProduct(merchantId, i.sku)?.category !== undefined && catalogProduct(merchantId, i.sku).category !== 'gift_cards';
    const line = order.items.find(fits);
    if (!line) throw new HttpError(400, 'nothing_to_save', 'This order has no item that can be bought again');
    const product = catalogProduct(merchantId, line.sku);
    const existing = saved.find((x) => x.merchant_id === merchantId && x.sku === line.sku);
    if (existing) return existing;
    const item = {
      id: newId('usual'),
      merchant_id: merchantId,
      sku: line.sku,
      title: product.title || line.title,
      title_en: product.title_en || null,
      category: product.category,
      unit_price: Number(line.unit_price ?? product.price),
      qty: Math.max(1, Number(line.qty) || 1),
      delivery_fee: Number(shop.delivery_fee) || 0,
      saved_at: new Date().toISOString(),
      from_order: order.order_id,
    };
    saved.push(item);
    saved = saved.slice(-MAX_SAVED);
    saveSaved();
    return item;
  });

  app.post('/api/saved/:id/remove', (req) => {
    const item = savedItem(req.params.id);
    saved = saved.filter((x) => x !== item);
    for (const t of schedules.filter((x) => x.status === 'scheduled' && x.reorder?.saved_id === item.id)) t.status = 'cancelled';
    saveSaved();
    saveSchedules();
    return { removed: item.id };
  });

  // "Buy again": a fresh mandate for this one item, signed now, and the agent buys exactly that product.
  app.post('/api/saved/:id/buy', async (req) => {
    const item = savedItem(req.params.id);
    const lang = req.body.lang === 'en' ? 'en' : 'ka';
    const created = await createMandate(reorderTerms(item, lang));
    const reorder = { saved_id: item.id, merchant_id: item.merchant_id, sku: item.sku, qty: item.qty, unit_price: item.unit_price };
    forward(await call(`${url('agent')}/sessions/${created.session_id}/messages`, { method: 'POST', body: { text: reorderText(item, lang), reorder, lang } }));
    return { mandate_id: created.mandate.id, session_id: created.session_id };
  });

  // ---- Price watch: "buy it when it drops under N ₾". Signed now, bought by the agent when the price fits ----
  const watchesFile = path.join(DATA_DIR, 'watches.json');
  let watches = [];
  try {
    watches = JSON.parse(fs.readFileSync(watchesFile, 'utf8'));
  } catch {
    watches = [];
  }
  const saveWatches = () => fs.writeFileSync(watchesFile, JSON.stringify(watches, null, 2));

  /** The cheapest matching offer, counted with delivery, so a triggered run never needs a second approval. */
  async function bestOffer(watch) {
    const shops = await shopsInfo();
    const words = searchWords(watch.query || watch.text);
    const offers = [];
    for (const shop of shops.filter((s) => s.online && watch.terms.allowed_merchants.includes(s.id))) {
      const listed = await call(`${url(shop.id)}/admin/catalog`).catch(() => null);
      for (const p of listed?.data?.products || []) {
        if (p.stock < 1 || !watch.terms.allowed_categories.includes(p.category)) continue;
        const score = words.length ? matchScore(p, words) : 1;
        if (score === 0) continue;
        const delivery = p.price >= shop.free_delivery_from ? 0 : shop.delivery_fee;
        offers.push({ sku: p.sku, title: p.title, title_en: p.title_en, merchant_id: shop.id, price: p.price, list_price: p.list_price, delivery, landed: Math.round((p.price + delivery) * 100) / 100, score });
      }
    }
    const top = Math.max(0, ...offers.map((o) => o.score));
    return offers.filter((o) => o.score === top).sort((a, b) => a.landed - b.landed)[0] || null;
  }

  app.get('/api/watches', () => ({ watches: [...watches].reverse() }));

  app.post('/api/watches', async (req) => {
    const { text, query, max_price: maxPrice, form, lang } = req.body;
    if (!String(text || '').trim()) throw new HttpError(400, 'text_required', 'What should the agent watch?');
    if (!(Number(maxPrice) > 0)) throw new HttpError(400, 'max_price_invalid', 'max_price must be a positive number');
    if (!form || !Array.isArray(form.allowed_categories) || !Array.isArray(form.allowed_merchants)) throw new HttpError(400, 'form_required', 'The mandate terms are required');
    const consent = { type: 'PriceWatch', id: newId('wch'), text: String(text).slice(0, 300), query: String(query || '').slice(0, 120), max_price: Number(maxPrice), terms: form, lang: lang === 'en' ? 'en' : 'ka', created_at: new Date().toISOString() };
    const watch = { ...consent, status: 'watching', signature: sign(consent, userKey), checked_at: null, best: null, hit: null };
    watch.best = await bestOffer(watch);
    watch.checked_at = new Date().toISOString();
    watches.push(watch);
    saveWatches();
    return watch;
  });

  app.post('/api/watches/:id/cancel', (req) => {
    const watch = watches.find((w) => w.id === req.params.id);
    if (!watch) throw new HttpError(404, 'watch_not_found', req.params.id);
    watch.status = 'cancelled';
    saveWatches();
    return watch;
  });

  // Sandbox: undoes what anyone with the public link may have switched (planted listings, sale prices,
  // a bank told to decline, standing watches and tasks). Orders, perks and the journal stay as they are.
  app.post('/api/demo/reset', async () => {
    const shops = await Promise.all(
      MERCHANTS.map((id) =>
        call(`${url(id)}/admin/reset-demo`, { method: 'POST', body: {} })
          .then((r) => ({ id, ok: r.ok }))
          .catch(() => ({ id, ok: false })),
      ),
    );
    const bank = await call(`${url('bank')}/admin/scenario`, { method: 'POST', body: { nextOutcome: 'approve' } }).then((r) => r.ok).catch(() => false);
    let watchesCancelled = 0;
    for (const w of watches.filter((x) => x.status === 'watching')) {
      w.status = 'cancelled';
      watchesCancelled += 1;
    }
    let schedulesCancelled = 0;
    for (const t of schedules.filter((x) => x.status === 'scheduled')) {
      t.status = 'cancelled';
      schedulesCancelled += 1;
    }
    saveWatches();
    saveSchedules();
    return { shops, bank_reset: bank, watches_cancelled: watchesCancelled, schedules_cancelled: schedulesCancelled };
  });

  // Sandbox: the best matching shop puts the product on sale just under the watch price, to show the trigger.
  app.post('/api/watches/:id/simulate-drop', async (req) => {
    const watch = watches.find((w) => w.id === req.params.id && w.status === 'watching');
    if (!watch) throw new HttpError(404, 'watch_not_found', req.params.id);
    const best = await bestOffer(watch);
    if (!best) throw new HttpError(409, 'nothing_to_drop', 'No matching product in the allowed shops');
    const price = Math.max(1, Math.floor((watch.max_price - best.delivery) * 0.97));
    forward(await call(`${url(best.merchant_id)}/admin/price`, { method: 'POST', body: { sku: best.sku, price: Math.min(price, best.price) } }));
    return checkWatch(watch);
  });

  async function checkWatch(watch) {
    const best = await bestOffer(watch);
    watch.best = best;
    watch.checked_at = new Date().toISOString();
    if (watch.status === 'watching' && best && best.landed <= watch.max_price) {
      watch.status = 'triggered';
      const hit = { at: new Date().toISOString(), ...best };
      watch.hit = hit;
      try {
        const created = await createMandate({ ...watch.terms, intent: watch.terms.intent || watch.text, scheduled: { schedule_id: watch.id, run_at: hit.at } });
        hit.mandate_id = created.mandate.id;
        hit.session_id = created.session_id;
        const title = watch.lang === 'en' ? best.title_en || best.title : best.title;
        const message =
          watch.lang === 'en'
            ? `Price watch: ${title} is now ${best.price} GEL (${best.landed} GEL with delivery), within my limit of ${watch.max_price} GEL. Buy the best matching offer now. My request was: ${watch.text}`
            : `ფასის მონიტორინგი: ${title} ახლა ${best.price} ლარია (მიწოდებით ${best.landed} ლარი), ჩემს ${watch.max_price}-ლარიან ზღვარში. იყიდე საუკეთესო შესაფერისი ვარიანტი. ჩემი მოთხოვნა იყო: ${watch.text}`;
        forward(await call(`${url('agent')}/sessions/${created.session_id}/messages`, { method: 'POST', body: { text: message, scheduled: true, lang: watch.lang, guide_text: watch.query || watch.text } }));
      } catch (error) {
        watch.status = 'failed';
        hit.error = firstLine(error);
      }
    }
    saveWatches();
    return watch;
  }

  let watching = false;
  setInterval(async () => {
    if (watching) return;
    watching = true;
    try {
      for (const watch of watches.filter((w) => w.status === 'watching')) await checkWatch(watch);
    } finally {
      watching = false;
    }
  }, 10_000).unref();

  app.post('/api/mandates/:id/revoke', async (req) => {
    const revocation = { mandate_id: req.params.id, revoked_at: new Date().toISOString() };
    // With tGEL the user's wallet also withdraws the Guard's on-chain allowance.
    let onchain;
    if (DELEGATED) {
      try {
        const state = forward(await call(`${url('guard')}/state?mandate=${encodeURIComponent(req.params.id)}`));
        const wallets = walletAddresses();
        const delegation = state.mandate?.anchor ? await readDelegation(wallets.user) : null;
        if (delegation?.delegate === wallets.payer) onchain = { signature: await revokeDelegate(loadWallet('user'), `mindoba-revoke:${req.params.id}`) };
      } catch {
        // the signed revocation below still stops the Guard
      }
    }
    const revoked = forward(
      await call(`${url('guard')}/mandates/${req.params.id}/revoke`, {
        method: 'POST',
        body: { revocation, signature: sign(revocation, userKey), ...(onchain ? { onchain } : {}) },
        timeout: 45_000,
      }),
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
    // Approving a cart the on-chain cap does not cover: the user's wallet raises the cap to
    // exactly this cart, in the same act as the signed approval.
    let onchain;
    if (DELEGATED && decision.decision === 'approve') {
      const state = forward(await call(`${url('guard')}/state`));
      const approval = state.approvals.find((a) => a.id === req.params.id);
      const mandate = approval && (forward(await call(`${url('guard')}/state?mandate=${encodeURIComponent(approval.mandate_id)}`))).mandate;
      if (approval && mandate?.anchor) {
        const wallets = walletAddresses();
        const needed = gelToUnits(railAmountOf(approval.cart));
        const delegation = await readDelegation(wallets.user);
        const allowance = delegation.delegate === wallets.payer ? delegation.allowance : 0;
        if (allowance < needed) {
          try {
            onchain = { signature: await approveDelegate(loadWallet('user'), wallets.payer, needed, `mindoba-approve:${approval.id}`), units: needed };
          } catch (error) {
            throw new HttpError(502, 'allowance_failed', `ჯაჭვზე ლიმიტის გაზრდა (${formatUnits(needed)}) ვერ მოხერხდა: ${firstLine(error)}`);
          }
        }
      }
    }
    return forward(
      await call(`${url('guard')}/approvals/${req.params.id}/decision`, {
        method: 'POST',
        body: { decision, signature: sign(decision, userKey), ...(onchain ? { onchain } : {}) },
        timeout: 45_000,
      }),
    );
  });

  // ---- A shop joins: a CSV product list in, an agent connection and a signing key out ----
  // The same checks as `npm run shop:check`, the Guard's firewall over every text included. The shop's private
  // key is made and kept in data/keys like the built-in shops' keys; only the public half is shown.
  onShopJoined((id) => PROXIED.add(id));
  const joinedThisRun = [];
  const SAMPLE_CSV = [
    'sku,title,title_en,brand,category,price,stock,delivery_days,description,tags',
    'VK-JBL-T520,JBL Tune 520BT უსადენო ყურსასმენი,JBL Tune 520BT wireless headphones,JBL,audio,129,8,1,"Bluetooth 5.3, up to 57 hours of battery, foldable.",ყურსასმენი|უსადენო|headphones|bluetooth',
    'VK-ANKER-65W,Anker 65W USB-C დამტენი,Anker 65W USB-C charger,Anker,accessories,79,15,1,"Two USB-C ports and one USB-A, charges a laptop and a phone.",დამტენი|charger|usb-c',
    'VK-LOGI-K120,Logitech K120 კლავიატურა,Logitech K120 keyboard,Logitech,peripherals,35,20,2,Quiet keys and a spill-resistant body.,კლავიატურა|keyboard',
  ].join('\n');
  app.get('/api/shops/sample.csv', (req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="mindoba-shop-sample.csv"' });
    res.end(`﻿${SAMPLE_CSV}\n`);
  });
  app.get('/api/shops/join', () => ({ live: liveJoinAvailable(), sample: SAMPLE_CSV, joined: joinedThisRun }));
  app.post('/api/shops/join', async (req) => {
    const body = req.body || {};
    if (String(body.csv || '').length > 300_000) throw new HttpError(413, 'csv_too_large', 'The CSV is larger than 300 KB');
    if (!String(body.name || '').trim()) throw new HttpError(400, 'shop_name_missing', 'The shop needs a name');
    if (joinedThisRun.length >= 5) throw new HttpError(429, 'too_many_shops', 'Five shops can join per run of the demo');
    const built = shopFromCsv(body);
    if (!built.shop) return { ok: false, problems: built.problems, warnings: [] };
    const { problems, warnings } = checkShop(built.shop);
    if (problems.length) return { ok: false, id: built.shop.id, problems, warnings };
    if (body.dry_run) return { ok: true, dry_run: true, id: built.shop.id, products: built.shop.products.length, warnings };
    let joined;
    try {
      joined = await joinShop(built.shop);
    } catch (error) {
      throw new HttpError(409, error.code || 'join_failed', firstLine(error));
    }
    const { loadPublicKeys } = await import('../../shared/crypto.mjs');
    const pem = loadPublicKeys()[joined.id] || null;
    const raw = pem ? crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' }).subarray(-32) : null;
    const result = {
      ok: true,
      id: joined.id,
      name: built.shop.name,
      name_en: built.shop.name_en,
      live: joined.live,
      products: built.shop.products.length,
      categories: [...new Set(built.shop.products.map((p) => p.category))],
      warnings,
      connection: { mcp: `guard/mcp/${joined.id}`, tools: ['search_products', 'get_product', 'create_checkout', 'complete_checkout', 'get_order', 'request_refund', 'price_match'] },
      signing_key: raw ? { algorithm: 'Ed25519', public_key: raw.toString('base64'), fingerprint: sha256(raw.toString('base64')).slice(0, 16) } : null,
      wallet: walletAddresses()[joined.id] || null,
    };
    joinedThisRun.push({ id: result.id, name: result.name, name_en: result.name_en, live: result.live, products: result.products });
    // A new shop may sell something cheaper than a past order paid: the price promise runs at once.
    if (result.live) result.price_promise = await checkPricePromise().catch(() => null);
    return result;
  });

  // ---- Price promise: run the Guard's check now ----
  const checkPricePromise = async (orderId) =>
    forward(await call(`${url('guard')}/price-promise/check`, { method: 'POST', body: orderId ? { order_id: orderId } : {}, timeout: 60_000 }));
  app.post('/api/price-promise', (req) => checkPricePromise(req.body?.order_id));

  // ---- Wallet & perks ----
  // The user's wallet (held here) approves the Guard's key to burn each new coupon NFT, so a
  // coupon can be redeemed in the same transaction as a payment. The Guard checks it on chain.
  async function activateCoupons(view) {
    const wallets = walletAddresses();
    for (const coupon of view.coupons.filter((c) => c.status === 'awaiting_wallet' && c.nft_mint)) {
      try {
        const signature = await approveCouponNft(loadWallet('user'), coupon.nft_mint, wallets.payer, `mindoba-coupon-approve:${coupon.id}`);
        await call(`${url('guard')}/perks/coupons/${coupon.id}/activate`, { method: 'POST', body: { signature }, timeout: 45_000 });
      } catch (error) {
        console.warn(`[console] coupon ${coupon.id} not activated: ${firstLine(error)}`);
      }
    }
  }

  async function perksView() {
    let view = forward(await call(`${url('guard')}/perks`, { timeout: 90_000 }));
    if (view.coupons.some((c) => c.status === 'awaiting_wallet')) {
      await activateCoupons(view);
      view = forward(await call(`${url('guard')}/perks`, { timeout: 90_000 }));
    }
    return view;
  }

  app.get('/api/perks', () => perksView());

  // "Mint NFT coupon (200 points)": a signed request from the user, then the new NFT is approved for burning.
  app.post('/api/perks/mint-coupon', async () => {
    const request = { action: 'mint_coupon', id: newId('pr'), points: 200, at: new Date().toISOString() };
    const coupon = forward(await call(`${url('guard')}/perks/coupons/mint`, { method: 'POST', body: { request, signature: sign(request, userKey) }, timeout: 90_000 }));
    const view = await perksView();
    return { coupon: view.coupons.find((c) => c.id === coupon.id) || coupon, perks: view, explorer_url: coupon.mint_signature ? explorerTx(coupon.mint_signature) : null };
  });

  // "It arrived and it is fine." Signed with the user's key; on the Solana rail the Guard then releases the escrow to the shop.
  app.post('/api/orders/:merchant/:orderId/confirm-delivery', async (req) => {
    knownShop(req.params.merchant);
    const confirmation = { type: 'DeliveryConfirmation', order_id: req.params.orderId, merchant_id: req.params.merchant, confirmed_at: new Date().toISOString() };
    return forward(await call(`${url('guard')}/escrow/release`, { method: 'POST', body: { confirmation, signature: sign(confirmation, userKey) }, timeout: 60_000 }));
  });

  /** Everything about one order, from every party that holds a piece of it. */
  async function disputeBundle(merchant, orderId, sessionId) {
    const shop = forward(await call(`${url(merchant)}/admin/state`));
    const order = shop.orders.find((o) => o.order_id === orderId);
    if (!order) throw new HttpError(404, 'order_not_found', orderId);
    const guard = forward(await call(`${url('guard')}/evidence?order=${encodeURIComponent(orderId)}`));
    let agent = { conversation: [], inspections: [] };
    if (sessionId) {
      const transcript = await call(`${url('agent')}/sessions/${encodeURIComponent(sessionId)}/transcript`);
      if (transcript.ok) agent = transcript.data;
    }
    const inspection = agent.inspections.filter((i) => i.order_id === orderId).at(-1) || null;
    const bundle = {
      type: 'MindobaDisputeBundle',
      version: 1,
      generated_at: new Date().toISOString(),
      order_id: orderId,
      shop: { id: merchant, name: shop.name, name_en: shop.name_en, solana_address: shop.solana_address },
      shop_order_record: order,
      guard_evidence: guard.evidence,
      guard_signature: guard.guard_signature,
      agent_conversation: agent.conversation,
      defect_inspection: inspection,
      how_to_verify: [
        'guard_signature is an Ed25519 signature by guard_evidence.public_keys.guard over the canonical JSON (keys sorted, no spaces) of guard_evidence.',
        'guard_evidence.intent_mandate.user_signature is the user signature over the Intent Mandate; each cart carries the shop signature; each payment mandate carries the Guard signature.',
        'guard_evidence.audit_head.signature is the Guard signature over the hash-chain head of its journal; recompute the chain from guard_evidence.journal (each hash = sha256 of the canonical entry without its hash field).',
        'On the Solana rail the memo of the payment transaction equals "mindoba:" + sha256(intent_mandate_id + cart_hash + payment mandate signature). Open the explorer_url links to see it on chain.',
        'user_signature below is the user console signature over sha256 of this bundle without the user_signature field.',
      ],
    };
    return { ...bundle, user_signature: sign({ bundle_sha256: sha256(bundle) }, userKey) };
  }

  // The signed dispute bundle as a JSON file.
  app.get('/api/disputes/:merchant/:orderId/bundle', async (req, res) => {
    const merchant = knownShop(req.params.merchant);
    const bundle = await disputeBundle(merchant, req.params.orderId, req.query.session);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="mindoba-dispute-${req.params.orderId}.json"`,
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(bundle, null, 2));
  });

  // Receipt: one shareable page per paid order, signed twice. The Guard's evidence signature covers the
  // mandate, the cart and the payment; the console adds the user signature over the receipt itself. The QR
  // code opens the Solana transaction (Solana rail) or this receipt (card rail). A gift keeps its prices hidden.
  async function receiptOf(merchant, orderId) {
    const shop = forward(await call(`${url(merchant)}/admin/state`));
    const order = shop.orders.find((o) => o.order_id === orderId);
    if (!order) throw new HttpError(404, 'order_not_found', orderId);
    const guard = forward(await call(`${url('guard')}/evidence?order=${encodeURIComponent(orderId)}`));
    const hide = Boolean(order.recipient?.hidePriceOnReceipt);
    const receipt = {
      type: 'MindobaReceipt',
      version: 1,
      order_id: order.order_id,
      shop: { id: merchant, name: shop.name, name_en: shop.name_en },
      created_at: order.created_at,
      items: order.items.map((i) => (hide ? { title: i.title, qty: i.qty } : { title: i.title, qty: i.qty, unit_price: i.unit_price, line_total: i.line_total })),
      ...(hide ? { prices_hidden: true } : { total: order.total }),
      status: order.status,
      rail: order.rail,
      payment_reference: order.solana ? { signature: order.solana.signature, explorer_url: order.solana.explorer_url, memo: order.solana.memo } : { pay_id: order.pay_id, status: order.payment_status },
      refund: order.refund && !order.refund.pending ? { amount: hide ? undefined : order.refund.amount, explorer_url: order.refund.explorer_url || null } : null,
      return_until: order.return_until || null,
      mandate_id: guard.evidence?.intent_mandate?.mandate?.id || null,
      guard_evidence_sha256: sha256(guard.evidence),
      guard_signature: guard.guard_signature,
      guard_public_key: guard.evidence?.public_keys?.guard || null,
    };
    return { receipt, user_signature: sign({ receipt_sha256: sha256(receipt) }, userKey) };
  }

  app.get('/api/receipts/:merchant/:orderId/json', async (req, res) => {
    const signed = await receiptOf(knownShop(req.params.merchant), req.params.orderId);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="mindoba-receipt-${req.params.orderId}.json"`, 'cache-control': 'no-store' });
    res.end(JSON.stringify(signed, null, 2));
  });

  app.get('/api/receipts/:merchant/:orderId', async (req, res) => {
    const merchant = knownShop(req.params.merchant);
    const { receipt, user_signature: userSignature } = await receiptOf(merchant, req.params.orderId);
    const en = req.query.lang === 'en';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORTS.console}`).split(',')[0].trim();
    const proto = String(req.headers['x-forwarded-proto'] || (host.startsWith('127.0.0.1') || host.startsWith('localhost') ? 'http' : 'https')).split(',')[0].trim();
    const self = `${proto}://${host}/api/receipts/${encodeURIComponent(merchant)}/${encodeURIComponent(receipt.order_id)}${en ? '?lang=en' : ''}`;
    const target = receipt.payment_reference.explorer_url || self;
    const qr = await QRCode.toString(target, { type: 'svg', margin: 1, color: { dark: '#1b1e24', light: '#ffffff' } });
    const t = en
      ? { title: 'Receipt', shop: 'Shop', items: 'Items', total: 'Total', hidden: 'Prices hidden: this is a gift', status: 'Status', rail: 'Paid with', ref: 'Payment reference', refund: 'Refund', returns: 'Returns until', mandate: 'Under mandate', scanChain: 'Scan to open the payment on Solana Devnet', scanSelf: 'Scan to open this receipt', guard: 'Guard signature (Ed25519)', user: 'User signature (Ed25519)', json: 'Download the signed receipt (JSON)', note: 'The Guard signature covers the mandate, the cart and the payment for this order. The user signature covers this receipt. Test money: card sandbox or Solana Devnet.', rails: { 'tbc-card': 'Card (sandbox)', 'solana-devnet': 'Solana Devnet' }, statuses: { paid: 'Paid', refunded: 'Refunded', delivered: 'Delivered' } }
      : { title: 'ქვითარი', shop: 'მაღაზია', items: 'ნივთები', total: 'ჯამი', hidden: 'ფასები დამალულია: ეს საჩუქარია', status: 'სტატუსი', rail: 'გადახდა', ref: 'გადახდის იდენტიფიკატორი', refund: 'დაბრუნება', returns: 'დაბრუნება შესაძლებელია', mandate: 'მინდობილობა', scanChain: 'დაასკანერე და ნახე გადახდა Solana Devnet-ზე', scanSelf: 'დაასკანერე და გახსენი ეს ქვითარი', guard: 'Guard-ის ხელმოწერა (Ed25519)', user: 'მომხმარებლის ხელმოწერა (Ed25519)', json: 'ხელმოწერილი ქვითრის ჩამოტვირთვა (JSON)', note: 'Guard-ის ხელმოწერა ფარავს ამ შეკვეთის მინდობილობას, კალათას და გადახდას. მომხმარებლის ხელმოწერა ფარავს ამ ქვითარს. ფული სატესტოა: ბარათის sandbox ან Solana Devnet.', rails: { 'tbc-card': 'ბარათი (sandbox)', 'solana-devnet': 'Solana Devnet' }, statuses: { paid: 'გადახდილია', refunded: 'დაბრუნებულია', delivered: 'მიწოდებულია' } };
    const row = (label, value) => (value ? `<tr><th>${label}</th><td>${value}</td></tr>` : '');
    const ref = receipt.payment_reference.explorer_url
      ? `<a href="${esc(receipt.payment_reference.explorer_url)}">${esc(String(receipt.payment_reference.signature).slice(0, 10))}…</a>`
      : esc([receipt.payment_reference.pay_id, receipt.payment_reference.status].filter(Boolean).join(', '));
    const shopName = en ? receipt.shop.name_en || receipt.shop.name : receipt.shop.name;
    const when = receipt.created_at ? new Date(receipt.created_at) : null;
    const stamp = when && !Number.isNaN(when.getTime()) ? `, ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
    // The page is built in full before anything is sent, so an error still gets a clean 500.
    const page = `<!doctype html><html lang="${en ? 'en' : 'ka'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${t.title} ${esc(receipt.order_id)}</title>
      <link href="https://fonts.googleapis.com/css2?family=Google+Sans:wght@400;500;700&family=Noto+Sans+Georgian:wght@400;500&display=swap" rel="stylesheet">
      <style>
        body { margin: 0; background: #f6f7f9; color: #1b1e24; font: 15px/1.55 'Google Sans', 'Noto Sans Georgian', sans-serif; }
        main { max-width: 560px; margin: 40px auto; background: #fff; border: 1px solid #e4e6eb; border-radius: 22px; padding: 28px 30px; }
        .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; }
        .brand i { width: 30px; height: 30px; border-radius: 9px; background: #17694e; color: #fff; display: grid; place-items: center; font-style: normal; }
        h1 { font-weight: 500; font-size: 26px; margin: 18px 0 2px; }
        .meta { color: #5c6270; margin: 0 0 18px; }
        table { width: 100%; border-collapse: collapse; }
        th, td { text-align: left; vertical-align: top; padding: 8px 0; border-top: 1px solid #eef0f3; }
        th { color: #5c6270; font-weight: 400; width: 40%; padding-right: 12px; }
        .total td { font-size: 20px; font-weight: 500; }
        .qr { display: flex; gap: 18px; align-items: center; margin: 22px 0 6px; padding: 14px; border: 1px solid #e4e6eb; border-radius: 16px; }
        .qr svg { width: 128px; height: 128px; flex: none; }
        code { font: 11.5px ui-monospace, Consolas, monospace; word-break: break-all; color: #5c6270; }
        a { color: #17694e; }
        .get { display: inline-block; margin-top: 16px; padding: 9px 16px; border-radius: 999px; background: #17694e; color: #fff; text-decoration: none; font-weight: 500; }
        .note { color: #5c6270; font-size: 13px; margin-top: 16px; }
        @media print { body { background: #fff; } main { border: 0; margin: 0 auto; } .get { display: none; } }
      </style></head><body><main>
      <div class="brand"><img src="/logo.svg" width="30" height="30" alt="">${en ? 'Mindoba' : 'მინდობა'}</div>
      <h1>${t.title}</h1>
      <p class="meta">${esc(receipt.order_id)}${esc(stamp)}</p>
      <table>
        ${row(t.shop, esc(shopName))}
        ${row(t.items, receipt.items.map((i) => `${i.qty} × ${esc(i.title)}${i.line_total !== undefined ? ` <span style="float:right">${esc(i.line_total)} ₾</span>` : ''}`).join('<br>'))}
        ${receipt.prices_hidden ? row(t.total, t.hidden) : `<tr class="total"><th>${t.total}</th><td>${esc(receipt.total)} ₾</td></tr>`}
        ${row(t.status, esc(t.statuses[receipt.status] || receipt.status))}
        ${row(t.rail, esc(t.rails[receipt.rail] || receipt.rail))}
        ${row(t.ref, ref)}
        ${row(t.refund, receipt.refund ? `${receipt.refund.amount !== undefined ? `${esc(receipt.refund.amount)} ₾` : '✓'}${receipt.refund.explorer_url ? `, <a href="${esc(receipt.refund.explorer_url)}">Explorer</a>` : ''}` : '')}
        ${row(t.returns, receipt.status === 'paid' ? esc(receipt.return_until) : '')}
        ${row(t.mandate, `<code>${esc(receipt.mandate_id)}</code>`)}
      </table>
      <div class="qr">${qr}<p>${receipt.payment_reference.explorer_url ? t.scanChain : t.scanSelf}</p></div>
      <table>
        ${row(t.guard, `<code>${esc(receipt.guard_signature)}</code>`)}
        ${row(t.user, `<code>${esc(userSignature)}</code>`)}
      </table>
      <a class="get" href="/api/receipts/${encodeURIComponent(merchant)}/${encodeURIComponent(receipt.order_id)}/json">${t.json}</a>
      <p class="note">${t.note}</p>
    </main></body></html>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(page);
  });

  // Dispute file: one printable page with everything a human reviewer needs
  // about an order: the mandate, the order and payment, and the Guard's journal.
  app.get('/api/disputes/:merchant/:orderId', async (req, res) => {
    const merchant = knownShop(req.params.merchant);
    const { orderId } = req.params;
    const en = req.query.lang === 'en';
    const bundle = await disputeBundle(merchant, orderId, req.query.session);
    const order = bundle.shop_order_record;
    const evidence = bundle.guard_evidence;
    const m = evidence.intent_mandate.mandate;
    const head = evidence.audit_head;
    const t = en
      ? { title: 'Dispute file', made: 'Generated', order: 'Order', shop: 'Shop', status: 'Status', total: 'Total', rail: 'Payment rail', payment: 'Payment', escrow: 'Escrow', release: 'Released to the shop', delivery: 'Delivery', refund: 'Refund', mandate: 'Mandate terms', budget: 'Budget', limit: 'Limit without asking', categories: 'Categories', shops: 'Allowed shops', signed: 'Signed', inspection: 'Defect inspection by the agent', photoCheck: 'Photo checks', photoVerdicts: { no_issue_found: 'No sign of the simple fakes', check: 'One thing to look at', doubtful: 'Doubtful' }, journal: 'Guard journal for this mandate', chainOk: 'Hash chain intact', chainBad: 'Hash chain broken', entries: 'entries', head: 'Chain head', headSig: 'Guard signature over the head', memo: 'Memo', note: 'This file is assembled from the shop record, the acquirer or chain reference and the Guard journal. Journal entries are hash-chained and the Guard signs the chain head: a changed, removed or rewritten entry is detectable. The same content, with every signature, is in the JSON bundle.', actor: 'Actor', event: 'Event', details: 'Details', time: 'Time', items: 'Items', json: 'Download the signed bundle (JSON)' }
      : { title: 'დავის ფაილი', made: 'შექმნილია', order: 'შეკვეთა', shop: 'მაღაზია', status: 'სტატუსი', total: 'ჯამი', rail: 'გადახდის არხი', payment: 'გადახდა', escrow: 'ესქროუ', release: 'გადაეცა მაღაზიას', delivery: 'მიწოდება', refund: 'თანხის დაბრუნება', mandate: 'მინდობილობის პირობები', budget: 'ბიუჯეტი', limit: 'ზღვარი დაუკითხავად', categories: 'კატეგორიები', shops: 'ნებადართული მაღაზიები', signed: 'ხელმოწერილია', inspection: 'დეფექტის შემოწმება აგენტის მიერ', photoCheck: 'ფოტოს შემოწმება', photoVerdicts: { no_issue_found: 'გაყალბების მარტივი ნიშნები არ ჩანს', check: 'ერთი რამ გადასამოწმებელია', doubtful: 'საეჭვოა' }, journal: 'Guard-ის ჟურნალი ამ მინდობილობაზე', chainOk: 'ჰეშ-ჯაჭვი მთელია', chainBad: 'ჰეშ-ჯაჭვი დარღვეულია', entries: 'ჩანაწერი', head: 'ჯაჭვის თავი', headSig: 'Guard-ის ხელმოწერა ჯაჭვის თავზე', memo: 'მემო', note: 'ფაილი შედგენილია მაღაზიის ჩანაწერის, ბანკის ან ჯაჭვის იდენტიფიკატორისა და Guard-ის ჟურნალის მიხედვით. ჟურნალის ჩანაწერები ჰეშ-ჯაჭვითაა დაკავშირებული და ჯაჭვის თავს Guard-ი ხელს აწერს: შეცვლილი, წაშლილი ან თავიდან დაწერილი ჩანაწერი შესამჩნევია. იგივე შინაარსი, ყველა ხელმოწერით, JSON ფაილშია.', actor: 'ვინ', event: 'მოვლენა', details: 'დეტალები', time: 'დრო', items: 'ნივთები', json: 'ხელმოწერილი ფაილის ჩამოტვირთვა (JSON)' };
    const row = (label, value) => (value ? `<tr><th>${label}</th><td>${value}</td></tr>` : '');
    const link = (href) => `<a href="${esc(href)}">${esc(href)}</a>`;
    const reference = order.solana
      ? `${link(order.solana.explorer_url)}<br>${t.memo}: <code>${esc(order.solana.memo)}</code>`
      : esc([order.pay_id, order.payment_status, order.payment_result].filter(Boolean).join(', '));
    const refund = order.refund && !order.refund.pending ? `${esc(order.refund.amount)} ₾, ${esc(order.refund.reason)}${order.refund.explorer_url ? `<br>${link(order.refund.explorer_url)}` : ''}` : '';
    const summarize = (data) => esc(JSON.stringify(data, (key, value) => (key === 'mandate' ? undefined : value)).slice(0, 420));
    const bundleHref = `/api/disputes/${encodeURIComponent(merchant)}/${encodeURIComponent(orderId)}/bundle${req.query.session ? `?session=${encodeURIComponent(req.query.session)}` : ''}`;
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
        .chain.bad { background: #fdf1dc; color: #8a4b00; }
        .note { color: #5a6780; font-size: 12.5px; margin-top: 18px; }
        code { font: 12px ui-monospace, Consolas, monospace; word-break: break-all; }
        a { color: #1f33a0; word-break: break-all; }
        .get { display: inline-block; margin-top: 12px; padding: 8px 14px; border: 1.5px solid #1f33a0; border-radius: 4px; text-decoration: none; font-weight: 600; }
        @media print { body { margin: 0; } .get { display: none; } }
      </style></head><body>
      <h1>${t.title}: ${esc(order.order_id)}</h1>
      <p class="meta">Mindoba, ${t.made} ${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC</p>
      <a class="get" href="${esc(bundleHref)}">${t.json}</a>
      <h2>${t.order}</h2>
      <table>
        ${row(t.shop, esc(en ? bundle.shop.name_en || bundle.shop.name : bundle.shop.name))}
        ${row(t.items, order.items.map((i) => `${i.qty} × ${esc(i.title)} (${i.unit_price} ₾)`).join('<br>'))}
        ${row(t.total, `${order.total} ₾`)}
        ${row(t.status, esc(order.status))}
        ${row(t.rail, esc(order.rail))}
        ${row(t.payment, reference)}
        ${row(t.escrow, esc(order.escrow))}
        ${row(t.release, order.solana?.release ? link(order.solana.release.explorer_url) : '')}
        ${row(t.delivery, order.delivery ? esc([order.delivery.status, order.delivery.note].filter(Boolean).join(': ')) : '')}
        ${row(t.refund, refund)}
      </table>
      <h2>${t.mandate}</h2><table>
        ${row('№', esc(m.id))}
        ${row(t.budget, `${m.budget_total} ₾`)}
        ${row(t.limit, `${m.auto_approve_limit} ₾`)}
        ${row(t.categories, esc(m.allowed_categories.join(', ')))}
        ${row(t.shops, esc(m.allowed_merchants.join(', ')))}
        ${row(t.rail, esc(m.payment_rail))}
        ${row(t.signed, `${esc(`${m.user_id}, ${m.created_at}`)}<br><code>${esc(evidence.intent_mandate.user_signature)}</code>`)}
      </table>
      ${bundle.defect_inspection ? `<h2>${t.inspection}</h2><table>${row(t.time, esc(bundle.defect_inspection.at))}${row('SHA-256', `<code>${esc(bundle.defect_inspection.image_sha256)}</code>`)}${bundle.defect_inspection.photo_check ? row(t.photoCheck, `${esc(t.photoVerdicts[bundle.defect_inspection.photo_check.verdict] || bundle.defect_inspection.photo_check.verdict)}${bundle.defect_inspection.photo_check.findings.length ? `: ${bundle.defect_inspection.photo_check.findings.map((f) => esc(f.code + (f.order_id ? ` (${f.order_id})` : f.taken ? ` (${f.taken})` : f.software ? ` (${f.software})` : ''))).join(', ')}` : ''}`) : ''}${row(t.details, esc(bundle.defect_inspection.summary).replace(/\n/g, '<br>'))}</table>` : ''}
      <h2>${t.journal}</h2>
      <p><span class="chain ${head.payload.valid ? '' : 'bad'}">${head.payload.valid ? t.chainOk : t.chainBad}</span> ${head.payload.entries} ${t.entries}</p>
      <table>${row(t.head, `<code>${esc(head.payload.head)}</code>`)}${row(t.headSig, `<code>${esc(head.signature)}</code>`)}</table>
      <table class="log"><tr><th>№</th><th>${t.time}</th><th>${t.actor}</th><th>${t.event}</th><th>${t.details}</th></tr>
        ${evidence.journal.map((e) => `<tr><td>${e.seq}</td><td>${esc(e.ts.slice(11, 19))}</td><td>${esc(e.actor)}</td><td>${esc(e.type)}</td><td>${summarize(e.data)}</td></tr>`).join('')}
      </table>
      <p class="note">${t.note}</p>
    </body></html>`);
  });

  /** /svc/<service>/<path> is piped to that service, so the browser needs one origin only. */
  function proxy(req, res, service, rest) {
    const headers = { ...req.headers, host: `127.0.0.1:${PORTS[service]}`, [INTERNAL_HEADER]: loadInternalToken() || '' };
    delete headers.cookie; // the console session is nobody else's business
    const upstream = http.request({ host: '127.0.0.1', port: PORTS[service], path: rest, method: req.method, headers }, (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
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

    if (crossSite(req)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'cross_site_request', message: 'Requests from other sites are not accepted' }));
      return;
    }
    // Liveness for the host's health check: open without the access code, says nothing about the stack.
    if (pathname === '/healthz') return void res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('ok');
    if (pathname === '/login' && req.method === 'POST') return void login(req, res);
    if (codeRequired && !isLocal(req) && !hasSession(req)) {
      const wantsPage = req.method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/svc/');
      if (wantsPage) res.writeHead(pathname === '/' || pathname === '/login' ? 200 : 401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(loginPage(false));
      else res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'access_code_required', message: 'Open the console and enter the access code first' }));
      return;
    }

    const svc = /^\/svc\/([^/]+)(\/.*)$/.exec(pathname);
    if (svc && PROXIED.has(svc[1])) return proxy(req, res, svc[1], svc[2] + search);
    if (pathname.startsWith('/api/')) return app.handler(req, res);
    return serveStatic(req, res, pathname);
  });

  await new Promise((resolve) => server.listen(PORTS.console, CONSOLE_HOST, resolve));
  console.log(`[console] http://${CONSOLE_HOST}:${PORTS.console}`);
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
