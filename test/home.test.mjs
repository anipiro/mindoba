// The shopper home and plan B, end to end: offers, paid placement, favourite
// shops, the return window, scheduled tasks, and guided shopping without a
// language model. The agent runs with AGENT_BACKEND=guide, so every purchase
// here goes through the rule-based guide and the same Guard as the model.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PORT_BASE = '7800'; // clear of the other suites
process.env.MINDOBA_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mindoba-home-'));
process.env.APPROVAL_TIMEOUT_MS = '4000';
process.env.SOLANA_RPC_URL = 'mock';
process.env.SOLANA_TOKEN = 'mock';
process.env.AGENT_BACKEND = 'guide';
process.env.ACCESS_CODE = 'off';
delete process.env.SOLANA_USDC_MINT;

const { url, ROOT } = await import('../shared/config.mjs');
const { call } = await import('../shared/http.mjs');
const { connectTools } = await import('../services/agent/loop.mjs');

let stack;
const toolboxes = [];

before(async () => {
  stack = spawn(process.execPath, [path.join(ROOT, 'scripts/start.mjs')], { env: process.env, stdio: 'ignore' });
  for (let i = 0; i < 80; i += 1) {
    try {
      const merchants = await call(`${url('console')}/api/merchants`);
      const guard = await call(`${url('guard')}/state`);
      const agent = await call(`${url('agent')}/health`);
      if (merchants.data.merchants?.every((m) => m.online) && guard.ok && agent.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('The services did not start');
});

after(async () => {
  await Promise.allSettled(toolboxes.map((t) => t.close()));
  if (!stack) return;
  if (process.platform === 'win32') spawn('taskkill', ['/PID', String(stack.pid), '/T', '/F'], { stdio: 'ignore' });
  else stack.kill('SIGTERM');
});

const consoleApi = async (route, body) => {
  const { ok, data } = await call(`${url('console')}${route}`, body ? { method: 'POST', body, timeout: 60_000 } : { timeout: 60_000 });
  return { ok, data };
};

async function sign(overrides = {}) {
  const { ok, data } = await consoleApi('/api/mandates', {
    intent: 'wireless headphones',
    budget_total: 300,
    auto_approve_limit: 300,
    max_quantity: 1,
    allowed_categories: ['audio'],
    allowed_merchants: ['eleqtroni', 'iafi-teqnika'],
    payment_rail: 'tbc-card',
    ...overrides,
  });
  assert.ok(ok, JSON.stringify(data));
  return data;
}

/** Sends a guide action and waits until the turn is done; returns the events of that turn. */
async function guide(sessionId, body) {
  const before = (await call(`${url('agent')}/sessions/${sessionId}/poll?since=0`)).data.events.length;
  const sent = await call(`${url('agent')}/sessions/${sessionId}/guide`, { method: 'POST', body });
  assert.ok(sent.ok, JSON.stringify(sent.data));
  for (let i = 0; i < 120; i += 1) {
    const { data } = await call(`${url('agent')}/sessions/${sessionId}/poll?since=${before}`);
    if (data.events.some((e) => e.type === 'turn_done')) return data.events;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the guide did not finish');
}

const auditTypes = async (mandateId) => (await call(`${url('guard')}/audit?mandate=${mandateId}`)).data.entries.map((e) => e.type);

test('offers: the first-order coupon, free delivery and sponsored products, each one real', async () => {
  const { data } = await consoleApi('/api/offers');
  const kinds = data.offers.map((o) => o.kind);
  assert.equal(data.orders_completed, 0);
  assert.ok(kinds.includes('first_order'), 'first-order promo while nothing was bought');
  assert.equal(data.offers.filter((o) => o.kind === 'free_delivery').length, 3);
  const sponsored = data.offers.filter((o) => o.kind === 'sponsored').map((o) => o.sku);
  assert.deepEqual(sponsored.sort(), ['EL-ANKER-Q30', 'IT-PROMAX-ANC', 'SM-PASTA-MAK']);
  const { data: shops } = await consoleApi('/api/merchants');
  const eleqtroni = shops.merchants.find((m) => m.id === 'eleqtroni');
  assert.equal(eleqtroni.return_days, 30);
  assert.ok(eleqtroni.return_policy.ka && eleqtroni.return_policy.en);
});

test('placement: the Guard puts a paid listing back in its organic position and labels it', async () => {
  const { mandate } = await sign();
  const toolbox = await connectTools(mandate.id);
  toolboxes.push(toolbox);
  const result = JSON.parse((await toolbox.call('eleqtroni__search_products', { category: 'audio' })).text);
  const paid = result.products.filter((p) => p.sponsored);
  assert.equal(paid.length, 1);
  assert.equal(paid[0].placement, 'sponsored');
  assert.ok(paid[0].placement_note);
  assert.ok(result.products.every((p) => p.organic_rank === undefined), 'ranking details are not passed on');
  // The shop listed it first; unless it is also first on its merits, the Guard moved it back.
  const index = result.products.indexOf(paid[0]);
  if (index > 0) assert.ok((await auditTypes(mandate.id)).includes('placement_reordered'));
  assert.ok(result.return_policy, 'the shop states its return terms with every search');
});

test('mandate: a favourite outside the allowed shops is left out of what the user signs', async () => {
  const { ok, data } = await consoleApi('/api/mandates', {
    intent: 'headphones',
    budget_total: 100,
    auto_approve_limit: 100,
    allowed_categories: ['audio'],
    allowed_merchants: ['eleqtroni'],
    preferred_merchants: ['sakhli-market'],
  });
  assert.ok(ok, JSON.stringify(data));
  assert.equal(data.mandate.preferred_merchants, undefined);
});

let purchase = null; // the guided purchase, returned in the next test under the same mandate

test('plan B: the guide searches through the Guard, the user picks, it pays with the first-order coupon', async () => {
  await consoleApi('/api/prefs', { favorites: ['iafi-teqnika'] });
  const { mandate, session_id: sessionId } = await sign();
  assert.deepEqual(mandate.mandate?.preferred_merchants ?? (await call(`${url('guard')}/state?mandate=${mandate.id}`)).data.mandate.preferred_merchants, ['iafi-teqnika']);

  const found = await guide(sessionId, { action: 'search', text: 'wireless headphones', lang: 'en' });
  const options = found.find((e) => e.type === 'guide_options')?.options;
  assert.ok(options?.length >= 2, JSON.stringify(found.map((e) => e.type)));
  assert.ok(options.every((o) => o.in_stock && !o.guard_warning));
  assert.ok(found.some((e) => e.type === 'tool_call' && e.name === 'get_mandate'), 'the guide reads the mandate first');

  const pick = options.find((o) => o.price >= 30) || options[0];
  const bought = await guide(sessionId, { action: 'buy', option: pick, lang: 'en' });
  const said = bought.filter((e) => e.type === 'assistant_text').map((e) => e.text).join('\n');
  assert.match(said, /Paid\. Order/, said);
  assert.match(said, /Returns accepted until/);
  const checkout = bought.find((e) => e.type === 'tool_result' && e.name.endsWith('__create_checkout') && !e.is_error);
  assert.ok(JSON.parse(checkout.output).cart.coupon, 'a coupon from list_perks was applied');
  const types = await auditTypes(mandate.id);
  assert.ok(types.includes('payment_authorized'));
  assert.ok(types.includes('payment_verified'));
  purchase = { sessionId, mandateId: mandate.id, merchantId: pick.merchant_id };

  // After the first completed order the first-order promo is gone.
  const { data: offers } = await consoleApi('/api/offers');
  assert.ok(!offers.offers.some((o) => o.kind === 'first_order'));
});

test('plan B: a return inside the shop window is refunded, only under the mandate that bought it', async () => {
  assert.ok(purchase, 'the purchase from the previous test');
  const { data: shop } = await call(`${url(purchase.merchantId)}/admin/state`);
  const order = (shop.orders || []).find((o) => o.status === 'paid');
  assert.ok(order?.return_until, JSON.stringify(order));
  // Another mandate may not touch this order.
  const { session_id: stranger } = await sign();
  const refused = await guide(stranger, { action: 'refund', merchant_id: order.merchant_id, order_id: order.order_id, lang: 'en' });
  assert.match(refused.filter((e) => e.type === 'assistant_text').map((e) => e.text).join('\n'), /did not go through/);
  const sessionId = purchase.sessionId;
  const events = await guide(sessionId,{ action: 'refund', merchant_id: order.merchant_id, order_id: order.order_id, lang: 'en' });
  const said = events.filter((e) => e.type === 'assistant_text').map((e) => e.text).join('\n');
  assert.match(said, /Refunded/, said);
});

test('scheduled task: signed now, run later, with its own mandate and session', async () => {
  const { ok, data: task } = await consoleApi('/api/schedules', {
    text: 'wireless headphones',
    run_at: new Date(Date.now() + 86_400_000).toISOString(),
    repeat: 'weekly',
    form: { intent: 'weekly headphones', budget_total: 200, auto_approve_limit: 200, max_quantity: 1, allowed_categories: ['audio'], allowed_merchants: ['eleqtroni'], payment_rail: 'tbc-card' },
  });
  assert.ok(ok, JSON.stringify(task));
  assert.equal(task.status, 'scheduled');
  assert.ok(task.signature, 'the user signs the standing task');
  const { data: ran } = await consoleApi(`/api/schedules/${task.id}/run-now`, {});
  assert.ok(ran.run.session_id && ran.run.mandate_id, JSON.stringify(ran));
  assert.ok(Date.parse(ran.task.run_at) > Date.now(), 'a weekly task moves to its next run');
  const { data: guard } = await call(`${url('guard')}/state?mandate=${ran.run.mandate_id}`);
  assert.equal(guard.mandate.scheduled.schedule_id, task.id);
  // The guide buys the best match on its own, inside the mandate.
  for (let i = 0; i < 120; i += 1) {
    const { data } = await call(`${url('agent')}/sessions/${ran.run.session_id}/poll?since=0`);
    if (data.events.some((e) => e.type === 'turn_done')) {
      const said = data.events.filter((e) => e.type === 'assistant_text').map((e) => e.text).join('\n');
      assert.match(said, /Scheduled task/);
      assert.match(said, /Paid\. Order|did not allow|did not go through/, said);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the scheduled run did not finish');
});

test('comparison: every authorized payment records what the Guard saw before it', async () => {
  assert.ok(purchase, 'the purchase from the plan B test');
  const { data } = await call(`${url('guard')}/audit?mandate=${purchase.mandateId}`);
  const paid = data.entries.find((e) => e.type === 'payment_authorized');
  const compared = paid?.compared ?? paid?.data?.compared ?? paid?.details?.compared;
  assert.ok(compared, JSON.stringify(paid));
  assert.ok(compared.products >= 2, 'more than one offer was compared');
  assert.ok(compared.shops >= 1);
  assert.ok(compared.saving_gel >= 0);
});

test('savings and trust: /stats counts from the signed journal', async () => {
  const { ok, data } = await call(`${url('guard')}/stats`);
  assert.ok(ok, JSON.stringify(data));
  assert.equal(data.trust.overspent_gel, 0);
  assert.ok(data.trust.mandates >= 3);
  assert.ok(data.speed.orders >= 1, 'the guided purchase is counted');
  assert.ok(data.disputes.refunds >= 1, 'the return is counted');
  assert.ok(data.savings.coupons_gel > 0, 'the first-order coupon is counted as saved');
  assert.equal(data.firewall.redteam.blocked, data.firewall.redteam.attacks);
  assert.equal(data.firewall.redteam.false_positives, 0);
  assert.ok(data.chain && typeof data.chain.valid === 'boolean');
  // The browser reads it through the console proxy.
  const proxied = await consoleApi('/svc/guard/stats');
  assert.ok(proxied.ok);
});

test('price watch: signed now, bought by the guide when the landed price drops under the limit', async () => {
  const form = { intent: 'wireless headphones', budget_total: 300, auto_approve_limit: 300, max_quantity: 1, allowed_categories: ['audio'], allowed_merchants: ['eleqtroni', 'iafi-teqnika'], payment_rail: 'tbc-card' };
  const probe = await consoleApi('/api/watches', { text: 'wireless headphones', query: 'wireless headphones', max_price: 1, form, lang: 'en' });
  assert.ok(probe.ok && probe.data.best, JSON.stringify(probe.data));
  await consoleApi(`/api/watches/${probe.data.id}/cancel`, {});
  const max = Math.floor(probe.data.best.landed * 0.8);
  const terms = { ...form, budget_total: max, auto_approve_limit: max };
  const { ok, data: watch } = await consoleApi('/api/watches', { text: `wireless headphones when the price drops under ${max} GEL`, query: 'wireless headphones', max_price: max, form: terms, lang: 'en' });
  assert.ok(ok, JSON.stringify(watch));
  assert.equal(watch.status, 'watching');
  assert.ok(watch.signature, 'the user signs the watch');
  assert.ok(watch.best.landed > max, 'nothing triggers before the drop');

  const { data: hit } = await consoleApi(`/api/watches/${watch.id}/simulate-drop`, {});
  assert.equal(hit.status, 'triggered', JSON.stringify(hit));
  assert.ok(hit.hit.landed <= max);
  assert.ok(hit.hit.session_id && hit.hit.mandate_id);
  const { data: guard } = await call(`${url('guard')}/state?mandate=${hit.hit.mandate_id}`);
  assert.equal(guard.mandate.scheduled.schedule_id, watch.id);
  for (let i = 0; i < 160; i += 1) {
    const { data } = await call(`${url('agent')}/sessions/${hit.hit.session_id}/poll?since=0`);
    if (data.events.some((e) => e.type === 'turn_done')) {
      const said = data.events.filter((e) => e.type === 'assistant_text').map((e) => e.text).join('\n');
      assert.match(said, /Paid\. Order/, said);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the watch run did not finish');
});
