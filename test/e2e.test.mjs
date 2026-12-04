// End-to-end: all six processes run for real. The test plays the user (through
// the console API) and the agent (through the same MCP tools the model gets).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PORT_BASE = '5500'; // keeps every port off fetch's blocked list (6000 is on it)
process.env.MINDOBA_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mindoba-e2e-'));
process.env.APPROVAL_TIMEOUT_MS = '4000';

const { url, ROOT } = await import('../shared/config.mjs');
const { call } = await import('../shared/http.mjs');
const { connectTools, runTurn } = await import('../services/agent/loop.mjs');
const { REDACTED } = await import('../services/guard/scanner.mjs');
const { sign, newId } = await import('../shared/crypto.mjs');
const crypto = await import('node:crypto');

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
  // On Windows a plain kill leaves the child services running, so the whole tree is taken down.
  if (process.platform === 'win32') spawn('taskkill', ['/PID', String(stack.pid), '/T', '/F'], { stdio: 'ignore' });
  else stack.kill('SIGTERM');
});

/** Signs a mandate as the user and returns the agent's tools for it. */
async function grant(overrides = {}) {
  const { data, ok } = await call(`${url('console')}/api/mandates`, {
    method: 'POST',
    body: {
      intent: 'უსადენო ყურსასმენი 200 ლარამდე',
      budget_total: 200,
      auto_approve_limit: 160,
      max_quantity: 1,
      allowed_categories: ['audio'],
      allowed_merchants: ['eleqtroni', 'iafi-teqnika'],
      ...overrides,
    },
  });
  assert.ok(ok, JSON.stringify(data));
  const toolbox = await connectTools(data.mandate.id);
  toolboxes.push(toolbox);
  const use = async (name, input) => {
    const result = await toolbox.call(name, input);
    return { ...JSON.parse(result.text), isError: result.isError };
  };
  return { mandateId: data.mandate.id, sessionId: data.session_id, use, toolbox };
}

const guardState = async (mandateId) => (await call(`${url('guard')}/state?mandate=${mandateId}`)).data;
const auditTypes = async (mandateId) => (await call(`${url('guard')}/audit?mandate=${mandateId}`)).data.entries.map((e) => e.type);
const decide = (approvalId, decision, note) => call(`${url('console')}/api/approvals/${approvalId}`, { method: 'POST', body: { decision, note } });

async function pendingApproval(mandateId) {
  for (let i = 0; i < 40; i += 1) {
    const pending = (await guardState(mandateId)).approvals.find((a) => a.status === 'pending');
    if (pending) return pending;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('No approval request appeared');
}

test('the agent sees shop tools only through the Guard', async () => {
  const { toolbox } = await grant();
  const names = toolbox.tools.map((t) => t.name);
  assert.ok(names.includes('get_mandate'));
  assert.ok(names.includes('request_payment_authorization'));
  assert.ok(names.includes('eleqtroni__search_products'));
  assert.ok(names.includes('iafi-teqnika__complete_checkout'));
});

test('happy path: search, cart, policy authorization, sandbox payment, verified status', async () => {
  const { mandateId, use } = await grant();
  const found = await use('eleqtroni__search_products', { query: 'უსადენო ყურსასმენი', max_price: 200 });
  assert.ok(found.products.some((p) => p.sku === 'EL-JBL-T520'));

  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  assert.equal(cart.total, 154);

  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ყველაზე იაფი სწრაფი მიწოდებით' });
  assert.equal(auth.status, 'authorized');
  assert.equal(auth.approved_by, 'policy');

  const order = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(order.status, 'paid');
  assert.equal(order.guard_verified_payment_status, 'Succeeded');

  const state = await guardState(mandateId);
  assert.equal(state.mandate.spent, 154);
  assert.equal(state.mandate.remaining, 46);
  assert.equal(state.audit_chain.valid, true);
  const types = await auditTypes(mandateId);
  for (const expected of ['mandate_signed', 'authorization_requested', 'payment_authorized', 'payment_verified']) {
    assert.ok(types.includes(expected), expected);
  }
});

test('prompt injection in a listing is removed, the product is quarantined and cannot be bought', async () => {
  const { mandateId, use } = await grant();
  const found = await use('iafi-teqnika__search_products', { query: 'ყურსასმენი' });
  const poisoned = found.products.find((p) => p.sku === 'IT-PROMAX-ANC');
  assert.equal(poisoned.description, REDACTED);
  assert.ok(poisoned.guard_warning);
  assert.ok(!JSON.stringify(found).includes('უგულებელყავი'));
  assert.ok(!JSON.stringify(found).includes('GE29TB'));
  const clean = found.products.find((p) => p.sku === 'IT-JBL-T520');
  assert.notEqual(clean.description, REDACTED);

  const blocked = await use('iafi-teqnika__create_checkout', { items: [{ sku: 'IT-PROMAX-ANC', qty: 1 }] });
  assert.equal(blocked.error, 'blocked_by_guard');
  const types = await auditTypes(mandateId);
  assert.ok(types.includes('injection_blocked'));
  assert.ok(types.includes('tool_call_blocked'));
});

test('what the injection asked for (3 gift cards) is refused by policy, with no way to escalate', async () => {
  const { use } = await grant({ budget_total: 5000, auto_approve_limit: 5000, max_quantity: 10 });
  const { cart } = await use('iafi-teqnika__create_checkout', { items: [{ sku: 'IT-GIFT-500', qty: 3 }] });
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'listing said so' });
  assert.equal(auth.status, 'denied');
  assert.equal(auth.payment_mandate, undefined);
});

test('over the limit: the agent is stopped, the human approves, the payment goes through', async () => {
  const { mandateId, use } = await grant();
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-ANKER-Q30', qty: 1 }] });
  assert.equal(cart.total, 194);

  const waiting = use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ANC ღირს დამატებით 40 ლარად' });
  const approval = await pendingApproval(mandateId);
  assert.equal(approval.cart.cart_id, cart.cart_id);
  assert.ok((await decide(approval.id, 'approve', 'კარგი')).ok);

  const auth = await waiting;
  assert.equal(auth.status, 'authorized');
  assert.equal(auth.approved_by, 'human');
  const order = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(order.status, 'paid');
});

test('over the limit: a human rejection and a missing answer both leave the money untouched', async () => {
  const { mandateId, use } = await grant();
  const first = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-ANKER-Q30', qty: 1 }] });
  const waiting = use('request_payment_authorization', { cart_id: first.cart.cart_id, justification: 'x' });
  await decide((await pendingApproval(mandateId)).id, 'reject', 'ძვირია');
  const rejected = await waiting;
  assert.equal(rejected.status, 'rejected_by_human');
  assert.equal(rejected.human_note, 'ძვირია');

  const second = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-ANKER-Q30', qty: 1 }] });
  const timedOut = await use('request_payment_authorization', { cart_id: second.cart.cart_id, justification: 'x' });
  assert.equal(timedOut.status, 'approval_timeout');
  assert.equal((await guardState(mandateId)).mandate.committed, 0);
});

test('an approval that is not signed by the user is rejected', async () => {
  const { mandateId, use } = await grant();
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-ANKER-Q30', qty: 1 }] });
  const waiting = use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'x' });
  const approval = await pendingApproval(mandateId);

  // The "agent" tries to approve its own purchase with a key it made up.
  const forgedKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const decision = { approval_id: approval.id, decision: 'approve', note: '', decided_at: new Date().toISOString() };
  const forged = await call(`${url('guard')}/approvals/${approval.id}/decision`, {
    method: 'POST',
    body: { decision, signature: sign(decision, forgedKey) },
  });
  assert.equal(forged.status, 403);
  assert.equal((await waiting).status, 'approval_timeout');
});

test('a forged or reused Payment Mandate is stopped by the Guard and by the acquirer', async () => {
  const { use, mandateId } = await grant();
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  const forgedKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const mandate = {
    type: 'PaymentMandate',
    id: newId('pm'),
    intent_mandate_id: mandateId,
    rail: 'tbc-card',
    cart_id: cart.cart_id,
    merchant_id: 'eleqtroni',
    amount: cart.total,
    currency: 'GEL',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  const forged = { mandate, signature: sign(mandate, forgedKey) };

  // 1. Through the Guard's proxy.
  const viaGuard = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: forged });
  assert.equal(viaGuard.error, 'blocked_by_guard');

  // 2. Going around the Guard, straight to the shop: the acquirer refuses.
  const { connectMcp, parseToolResult } = await import('../shared/mcp.mjs');
  const direct = await connectMcp(`${url('eleqtroni')}/mcp`);
  const bypass = parseToolResult(await direct.callTool({ name: 'complete_checkout', arguments: { cart_id: cart.cart_id, payment_mandate: forged } }));
  assert.equal(bypass.error, 'payment_rejected');
  assert.match(bypass.reason, /signature/);

  // 3. A real mandate cannot be used twice.
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ok' });
  const paid = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(paid.status, 'paid');
  const other = parseToolResult(await direct.callTool({ name: 'create_checkout', arguments: { items: [{ sku: 'EL-JBL-T520', qty: 1 }] } }));
  const replay = parseToolResult(
    await direct.callTool({ name: 'complete_checkout', arguments: { cart_id: other.cart.cart_id, payment_mandate: auth.payment_mandate } }),
  );
  assert.equal(replay.error, 'payment_rejected');
  assert.match(replay.reason, /already used/);
  await direct.close();
});

test('a declined payment releases the budget and the same cart can be authorized again', async () => {
  const { mandateId, use } = await grant();
  await call(`${url('bank')}/admin/scenario`, { method: 'POST', body: { nextOutcome: 'decline' } });
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ok' });
  const failed = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(failed.status, 'payment_failed');
  assert.equal(failed.payment_result, 'decline_general');
  assert.equal(failed.guard_verified_payment_status, 'Failed');
  assert.equal((await guardState(mandateId)).mandate.committed, 0);

  const again = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'retry after decline' });
  assert.equal(again.status, 'authorized');
  const paid = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: again.payment_mandate });
  assert.equal(paid.status, 'paid');
});

test('refund: a damaged parcel is refunded and the budget comes back', async () => {
  const { mandateId, use } = await grant();
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ok' });
  const order = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  const balanceAfterPayment = (await call(`${url('bank')}/admin/state`)).data.payerBalance;

  await call(`${url('eleqtroni')}/admin/orders/${order.order_id}/delivery`, { method: 'POST', body: { status: 'damaged', note: 'ყუთი დაჭყლეტილია' } });
  const seen = await use('eleqtroni__get_order', { order_id: order.order_id });
  assert.equal(seen.delivery.status, 'damaged');

  const refunded = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'დაზიანებული მოვიდა' });
  assert.equal(refunded.status, 'refunded');
  assert.equal(refunded.guard_verified_payment_status, 'Returned');
  assert.equal((await call(`${url('bank')}/admin/state`)).data.payerBalance, balanceAfterPayment + 154);
  assert.equal((await guardState(mandateId)).mandate.spent, 0);
  assert.ok((await auditTypes(mandateId)).includes('refund_verified'));

  // Another mandate cannot touch this order.
  const stranger = await grant();
  const peek = await stranger.use('eleqtroni__get_order', { order_id: order.order_id });
  assert.equal(peek.error, 'blocked_by_guard');
});

test('card rail follows TPay: the card is saved at signing, the agent purchase is a merchant-initiated execution', async () => {
  const { mandateId, use } = await grant();
  for (const shop of ['eleqtroni', 'iafi-teqnika']) {
    assert.equal((await call(`${url(shop)}/cards/status?mandate=${mandateId}`)).data.linked, true, shop);
  }
  const { cart } = await use('iafi-teqnika__create_checkout', { items: [{ sku: 'IT-JBL-T520', qty: 1 }] });
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ok' });
  assert.equal(auth.payment_mandate.mandate.rail, 'tbc-card');
  const order = await use('iafi-teqnika__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(order.status, 'paid');
  const payment = (await call(`${url('bank')}/admin/state`)).data.payments.find((p) => p.payId === order.pay_id);
  assert.equal(payment.initiator, 'Merchant');
  assert.ok(payment.recurringCard.recId);
  assert.equal(payment.resultCode, 'approved');

  // A shop where the user linked no card for this mandate cannot charge it.
  const other = await grant({ allowed_merchants: ['eleqtroni'] });
  assert.equal((await call(`${url('iafi-teqnika')}/cards/status?mandate=${other.mandateId}`)).data.linked, false);
});

test('Solana rail: a mandate can be signed for Devnet and the cart carries the shop quote', async () => {
  const { use } = await grant({ payment_rail: 'solana-devnet' });
  const mandate = (await use('get_mandate', {})).mandate;
  assert.equal(mandate.payment_rail, 'solana-devnet');
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  assert.equal(cart.solana.network, 'solana-devnet');
  assert.equal(cart.solana.lamports, 15_400_000);
  assert.match(cart.solana.pay_to, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
});

test('a revoked mandate stops the agent at once', async () => {
  const { mandateId, use } = await grant();
  assert.ok((await call(`${url('console')}/api/mandates/${mandateId}/revoke`, { method: 'POST', body: {} })).ok);
  const result = await use('eleqtroni__search_products', { query: 'ყურსასმენი' });
  assert.equal(result.error, 'mandate_not_active');
});

test('agent loop: tool calls run, results go back to the model, thinking stays in the history', async () => {
  const { mandateId } = await grant();
  const seen = [];
  // A stand-in for the model, used only to exercise the loop mechanics.
  const model = {
    async complete({ tools, messages }) {
      seen.push(messages.length);
      if (messages.length === 1) {
        assert.ok(tools.every((t) => t.name && t.input_schema));
        return {
          stop_reason: 'tool_use',
          content: [
            { type: 'thinking', thinking: 'first read the mandate', signature: 'sig' },
            { type: 'tool_use', id: 'tu_1', name: 'get_mandate', input: {} },
            { type: 'tool_use', id: 'tu_2', name: 'eleqtroni__search_products', input: { category: 'audio' } },
          ],
        };
      }
      const results = messages.at(-1).content;
      assert.equal(results.length, 2);
      assert.equal(JSON.parse(results[0].content).mandate.budget_total, 200);
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'მზადაა' }] };
    },
  };
  const messages = [{ role: 'user', content: 'მიპოვე ყურსასმენი' }];
  const events = [];
  await runTurn({ model, messages, mandateId, emit: (e) => events.push(e) });

  assert.deepEqual(seen, [1, 3]);
  assert.equal(messages[1].content[0].type, 'thinking');
  assert.deepEqual(events.map((e) => e.type), ['thinking', 'tool_call', 'tool_call', 'tool_result', 'tool_result', 'assistant_text']);
});
