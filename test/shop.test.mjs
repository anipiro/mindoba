// A shop that joins with one file, and the sandbox reset. Runs its own stack
// with an extra shop in a temporary shops folder.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PORT_BASE = '8100'; // clear of the other suites
process.env.MINDOBA_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mindoba-shop-'));
process.env.MINDOBA_SHOPS = fs.mkdtempSync(path.join(os.tmpdir(), 'mindoba-shops-'));
process.env.SOLANA_RPC_URL = 'mock';
process.env.SOLANA_TOKEN = 'mock';
process.env.AGENT_BACKEND = 'guide';
process.env.ACCESS_CODE = 'off';
delete process.env.SOLANA_USDC_MINT;

const template = JSON.parse(fs.readFileSync(new URL('../shops/example-shop.json.example', import.meta.url), 'utf8'));
fs.writeFileSync(path.join(process.env.MINDOBA_SHOPS, 'batumi-tech.json'), JSON.stringify(template));

const { url, ROOT, MERCHANTS, PORTS } = await import('../shared/config.mjs');
const { call } = await import('../shared/http.mjs');
const { connectTools } = await import('../services/agent/loop.mjs');

let stack;
let toolbox;

before(async () => {
  stack = spawn(process.execPath, [path.join(ROOT, 'scripts/start.mjs')], { env: process.env, stdio: 'ignore' });
  for (let i = 0; i < 80; i += 1) {
    try {
      const merchants = await call(`${url('console')}/api/merchants`);
      const guard = await call(`${url('guard')}/state`);
      if (merchants.data.merchants?.length === 4 && merchants.data.merchants.every((m) => m.online) && guard.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('The services did not start');
});

after(async () => {
  await toolbox?.close().catch(() => {});
  if (!stack) return;
  if (process.platform === 'win32') spawn('taskkill', ['/PID', String(stack.pid), '/T', '/F'], { stdio: 'ignore' });
  else stack.kill('SIGTERM');
});

test('one file: the new shop gets a port, shows in the console and is reached through the Guard', async () => {
  assert.deepEqual(MERCHANTS, ['eleqtroni', 'iafi-teqnika', 'sakhli-market', 'batumi-tech']);
  assert.equal(PORTS['batumi-tech'], 8204);
  const { data } = await call(`${url('console')}/api/merchants`);
  const shop = data.merchants.find((m) => m.id === 'batumi-tech');
  assert.ok(shop?.online, JSON.stringify(data.merchants));
  assert.equal(shop.return_days, 14);

  const { ok, data: signed } = await call(`${url('console')}/api/mandates`, {
    method: 'POST',
    body: { intent: 'charger', budget_total: 150, auto_approve_limit: 150, max_quantity: 1, allowed_categories: ['accessories'], allowed_merchants: ['batumi-tech'], payment_rail: 'tbc-card' },
  });
  assert.ok(ok, JSON.stringify(signed));
  toolbox = await connectTools(signed.mandate.id);
  const found = JSON.parse((await toolbox.call('batumi-tech__search_products', { category: 'accessories' })).text);
  assert.ok(found.products.some((p) => p.sku === 'BT-ANKER-CHG65'), JSON.stringify(found));
});

test('reset demo: planted listings, sale prices, a declining bank and open watches are undone', async () => {
  await call(`${url('iafi-teqnika')}/admin/poison`, { method: 'POST', body: { on: true } });
  await call(`${url('eleqtroni')}/admin/price`, { method: 'POST', body: { sku: 'EL-JBL-T520', price: 1 } });
  await call(`${url('bank')}/admin/scenario`, { method: 'POST', body: { nextOutcome: 'decline' } });
  const form = { intent: 'headphones', budget_total: 100, auto_approve_limit: 100, max_quantity: 1, allowed_categories: ['audio'], allowed_merchants: ['eleqtroni'], payment_rail: 'tbc-card' };
  const watch = await call(`${url('console')}/api/watches`, { method: 'POST', body: { text: 'headphones', query: 'sony', max_price: 2, form, lang: 'en' } });
  assert.ok(watch.ok, JSON.stringify(watch.data));

  const { ok, data } = await call(`${url('console')}/api/demo/reset`, { method: 'POST', body: {} });
  assert.ok(ok, JSON.stringify(data));
  assert.ok(data.shops.every((s) => s.ok));
  assert.equal(data.bank_reset, true);
  assert.ok(data.watches_cancelled >= 1);

  const shop = (await call(`${url('iafi-teqnika')}/admin/state`)).data;
  assert.deepEqual(shop.poisoned, []);
  const catalog = (await call(`${url('eleqtroni')}/admin/catalog`)).data.products;
  const jbl = catalog.find((p) => p.sku === 'EL-JBL-T520');
  assert.equal(jbl.price, jbl.list_price);
  assert.notEqual(jbl.price, 1);
  const bank = (await call(`${url('bank')}/admin/state`)).data;
  assert.equal(bank.nextOutcome, 'approve');
});
