// End-to-end on the tGEL rail: the test stablecoin paid from the user's own wallet
// through an SPL delegation capped at the mandate budget. Runs the whole stack on
// the test ledger, which plays the token program's delegate rule.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PORT_BASE = '7100'; // clear of 5500+ (e2e) and of port 6000, which fetch refuses
process.env.MINDOBA_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mindoba-token-'));
process.env.APPROVAL_TIMEOUT_MS = '4000';
process.env.SOLANA_RPC_URL = 'mock';
process.env.SOLANA_TOKEN = 'mock';
delete process.env.SOLANA_USDC_MINT;

const { url, ROOT } = await import('../shared/config.mjs');
const { call } = await import('../shared/http.mjs');
const { connectTools } = await import('../services/agent/loop.mjs');
const { sign, loadPrivateKey, sha256 } = await import('../shared/crypto.mjs');
const { walletAddresses, mandateAnchorMemo } = await import('../shared/solana.mjs');

let stack;
const toolboxes = [];
const TGEL = 1_000_000; // base units per tGEL (6 decimals), and 1 tGEL = 1 GEL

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

async function grant(overrides = {}) {
  const { data, ok } = await call(`${url('console')}/api/mandates`, {
    method: 'POST',
    body: {
      intent: 'უსადენო ყურსასმენი',
      budget_total: 600,
      auto_approve_limit: 300,
      max_quantity: 1,
      allowed_categories: ['audio'],
      allowed_merchants: ['eleqtroni', 'iafi-teqnika'],
      payment_rail: 'solana-devnet',
      ...overrides,
      auto_approve_limit: overrides.auto_approve_limit ?? Math.min(300, overrides.budget_total ?? 600),
    },
  });
  assert.ok(ok, JSON.stringify(data));
  const toolbox = await connectTools(data.mandate.id);
  toolboxes.push(toolbox);
  const use = async (name, input) => JSON.parse((await toolbox.call(name, input)).text);
  return { mandate: data.mandate, mandateId: data.mandate.id, use };
}

const guardState = async (mandateId) => (await call(`${url('guard')}/state?mandate=${mandateId}`)).data;
const auditEntries = async (mandateId) => (await call(`${url('guard')}/audit?mandate=${mandateId}`)).data.entries;
const wallet = async () => (await call(`${url('guard')}/solana`)).data;

async function pendingApproval(mandateId) {
  for (let i = 0; i < 40; i += 1) {
    const pending = (await guardState(mandateId)).approvals.find((a) => a.status === 'pending');
    if (pending) return pending;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('No approval request appeared');
}

test('tGEL: signing anchors the mandate on chain and sets the spending cap to the budget', async () => {
  const { mandate, mandateId } = await grant({ budget_total: 450 });
  const wallets = walletAddresses();
  assert.ok(mandate.anchor, 'the mandate carries its on-chain anchor');
  assert.equal(mandate.anchor.allowance_units, 450 * TGEL);
  assert.equal(mandate.anchor.owner, wallets.user);
  assert.equal(mandate.anchor.delegate, wallets.payer);
  assert.match(mandate.anchor.memo, /^mindoba-mandate:[0-9a-f]{64}$/);
  assert.match(mandate.anchor.explorer_url, /^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{80,90}\?cluster=devnet$/);

  const info = await wallet();
  assert.equal(info.custody, 'user-wallet-spl-delegate');
  assert.equal(info.asset, 'tGEL');
  assert.equal(info.payer, wallets.user);
  assert.equal(info.allowance_units, 450 * TGEL);
  assert.ok((await auditEntries(mandateId)).some((e) => e.type === 'mandate_anchored'));
});

test('tGEL: the Guard refuses a Solana mandate that has no on-chain approval', async () => {
  const userKey = loadPrivateKey('user');
  const mandate = {
    type: 'IntentMandate',
    id: `im_${sha256(String(Date.now())).slice(0, 12)}`,
    user_id: 'demo-user',
    agent_id: 'mindoba-agent',
    intent: 'ყურსასმენი',
    currency: 'GEL',
    budget_total: 100,
    auto_approve_limit: 50,
    max_quantity: 1,
    max_authorizations: 6,
    allowed_categories: ['audio'],
    allowed_merchants: ['eleqtroni'],
    deliver_by: null,
    payment_rail: 'solana-devnet',
    created_at: new Date().toISOString(),
    valid_until: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const signature = sign(mandate, userKey);
  const missing = await call(`${url('guard')}/mandates`, { method: 'POST', body: { mandate, signature } });
  assert.equal(missing.status, 400, JSON.stringify(missing.data));
  assert.equal(missing.data.error, 'anchor_required');
  // An anchor from another transaction (the memo of a different mandate) is refused too.
  const { mandate: other } = await grant({ budget_total: 100 });
  const wrong = await call(`${url('guard')}/mandates`, { method: 'POST', body: { mandate, signature, onchain: { signature: other.anchor.signature } } });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.data.error, 'invalid_anchor');
  assert.notEqual(other.anchor.memo, mandateAnchorMemo(mandate, signature));
});

test("tGEL: a payment leaves the user's own wallet through the delegate and uses up the allowance", async () => {
  const { mandateId, use } = await grant({ budget_total: 600 });
  const wallets = walletAddresses();
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  assert.equal(cart.solana.asset, 'tGEL');
  assert.equal(cart.solana.amount, 154 * TGEL);
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ok' });
  assert.equal(auth.status, 'authorized', JSON.stringify(auth));
  const order = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(order.status, 'paid', JSON.stringify(order));
  assert.equal(order.escrow, 'ESCROW_HELD');
  assert.equal(order.solana.payer, wallets.user, "the shop sees the user's wallet as the payer");
  assert.equal((await wallet()).allowance_units, (600 - 154) * TGEL);

  // A defect refund goes back to the user's wallet; the cap only ever gets tighter.
  const refunded = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'ყუთი დაჭყლეტილია' });
  assert.equal(refunded.status, 'refunded');
  assert.equal(refunded.guard_verified_payment_status, 'Returned');
  assert.equal((await guardState(mandateId)).mandate.spent, 0);
});

test('tGEL: asked for more than the allowance, the token program refuses even the Guard key', async () => {
  const { mandateId } = await grant({ budget_total: 120 });
  const before = await wallet();
  const attempt = await call(`${url('guard')}/demo/overspend`, { method: 'POST', body: { mandate_id: mandateId } });
  assert.ok(attempt.ok, JSON.stringify(attempt.data));
  assert.equal(attempt.data.refused, true);
  assert.equal(attempt.data.attempted, '121.00 tGEL');
  assert.match(attempt.data.explorer_url, /explorer\.solana\.com\/tx\//);
  const after = await wallet();
  assert.equal(after.allowance_units, before.allowance_units);
  assert.equal(after.balance, before.balance);
  assert.ok((await auditEntries(mandateId)).some((e) => e.type === 'chain_refused_overspend'));

  // Without the internal token nobody can trigger it.
  const outside = await fetch(`${url('guard')}/demo/overspend`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mandate_id: mandateId }) });
  assert.equal(outside.status, 401);
});

test("tGEL: approving a cart over the budget raises the cap from the user's wallet, then pays", async () => {
  const { mandateId, use } = await grant({ budget_total: 100, auto_approve_limit: 100 });
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  const waiting = use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'over budget' });
  const approval = await pendingApproval(mandateId);
  const decided = await call(`${url('console')}/api/approvals/${approval.id}`, { method: 'POST', body: { decision: 'approve', note: 'ok' } });
  assert.ok(decided.ok, JSON.stringify(decided.data));
  const auth = await waiting;
  assert.equal(auth.status, 'authorized', JSON.stringify(auth));
  const raised = (await auditEntries(mandateId)).find((e) => e.type === 'allowance_raised');
  assert.ok(raised, 'the raised allowance is in the journal');
  assert.equal(raised.data.allowance, '154.00 tGEL');
  assert.equal((await wallet()).allowance_units, 0);
});

test("tGEL: revoking the mandate withdraws the Guard's allowance on chain", async () => {
  const { mandateId } = await grant({ budget_total: 200 });
  assert.equal((await wallet()).allowance_units, 200 * TGEL);
  const revoked = await call(`${url('console')}/api/mandates/${mandateId}/revoke`, { method: 'POST', body: {} });
  assert.ok(revoked.ok, JSON.stringify(revoked.data));
  assert.equal((await wallet()).allowance_units, 0);
  assert.ok((await auditEntries(mandateId)).some((e) => e.type === 'allowance_revoked'));
});
