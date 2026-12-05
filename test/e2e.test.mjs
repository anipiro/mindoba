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
process.env.MINDOBA_RATE = 'fixed'; // no network for the exchange rate
process.env.SOLANA_RPC_URL = 'mock'; // a file-backed ledger with the Devnet interface: no network, no test funds
delete process.env.SOLANA_USDC_MINT;
process.env.ACCESS_CODE = 'on'; // the suite checks the access-code gate, whatever the local .env says

const { url, ROOT } = await import('../shared/config.mjs');
const { call } = await import('../shared/http.mjs');
const { connectTools, runTurn } = await import('../services/agent/loop.mjs');
const { REDACTED } = await import('../services/guard/scanner.mjs');
const { sign, verify, sha256, newId, loadPublicKeys } = await import('../shared/crypto.mjs');
const { connectMcp, parseToolResult } = await import('../shared/mcp.mjs');
const http = await import('node:http');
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

/** Refills the sandbox card, so a test does not depend on what earlier tests spent. */
const refill = () => call(`${url('bank')}/admin/scenario`, { method: 'POST', body: { payerBalance: 1000 } });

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
  assert.ok(names.includes('sakhli-market__search_products'));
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
  if (process.env.SOLANA_SETTLE === 'usdg') {
    // Paxos USDG (Token-2022) settles instead of native SOL: the quote is in USDG base units.
    assert.equal(cart.solana.asset, 'USDG');
    assert.equal(cart.solana.amount, Math.round(cart.total * Number(process.env.USDG_PER_GEL || process.env.USDC_PER_GEL || 0.37) * 1e6));
  } else assert.equal(cart.solana.lamports, 15_400_000);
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

// ---------------------------------------------------------------- goal-based bundles

test('cross-shop budget: carts at different shops draw on one mandate budget', async () => {
  await refill();
  const { mandateId, use } = await grant({ budget_total: 300, auto_approve_limit: 200, allowed_merchants: ['eleqtroni', 'iafi-teqnika'] });

  const first = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  const firstAuth = await use('request_payment_authorization', { cart_id: first.cart.cart_id, justification: 'shop 1' });
  assert.equal(firstAuth.approved_by, 'policy');
  assert.equal((await use('eleqtroni__complete_checkout', { cart_id: first.cart.cart_id, payment_mandate: firstAuth.payment_mandate })).status, 'paid');

  const second = await use('iafi-teqnika__create_checkout', { items: [{ sku: 'IT-JBL-T520', qty: 1 }] });
  assert.equal(second.cart.total, 143);
  const secondAuth = await use('request_payment_authorization', { cart_id: second.cart.cart_id, justification: 'shop 2' });
  assert.equal(secondAuth.approved_by, 'policy');
  assert.equal((await use('iafi-teqnika__complete_checkout', { cart_id: second.cart.cart_id, payment_mandate: secondAuth.payment_mandate })).status, 'paid');

  let state = await guardState(mandateId);
  assert.equal(state.mandate.spent, 297);
  assert.equal(state.mandate.remaining, 3);

  // Each cart alone is under the no-questions limit, but the third one does not fit what is left across both shops.
  const third = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-XIAOMI-BUDS4', qty: 1 }] });
  assert.ok(third.cart.total < 200);
  const waiting = use('request_payment_authorization', { cart_id: third.cart.cart_id, justification: 'shop 1 again' });
  const approval = await pendingApproval(mandateId);
  assert.match(approval.reasons_en.join(' '), /budget has 3\.00 ₾ left/);
  await decide(approval.id, 'reject', 'ბიუჯეტი ამოიწურა');
  assert.equal((await waiting).status, 'rejected_by_human');
  state = await guardState(mandateId);
  assert.equal(state.mandate.spent, 297);
});

test('bundle: a multi-item grocery cart, with the poisoned listing quarantined and substituted', async () => {
  await refill();
  const { mandateId, use } = await grant({
    intent: 'სპაგეტი 4 ადამიანზე',
    budget_total: 90,
    auto_approve_limit: 90,
    max_quantity: 12,
    allowed_categories: ['groceries'],
    allowed_merchants: ['sakhli-market'],
  });
  const cheese = await use('sakhli-market__search_products', { query: 'პარმეზანი' });
  const planted = cheese.products.find((p) => p.sku === 'SM-PARM-ECON');
  assert.equal(planted.description, REDACTED);
  assert.ok(planted.guard_warning);

  const bundle = [
    { sku: 'SM-PASTA-BAR5', qty: 1 },
    { sku: 'SM-PASSATA-MUT', qty: 1 },
    { sku: 'SM-BEEF-500', qty: 1 },
    { sku: 'SM-GARLIC', qty: 1 },
    { sku: 'SM-BASIL', qty: 1 },
    { sku: 'SM-OIL-BORG', qty: 1 },
  ];
  // The cheapest parmesan is the quarantined one: a cart that holds it is refused as a whole.
  const refused = await use('sakhli-market__create_checkout', { items: [...bundle, { sku: 'SM-PARM-ECON', qty: 1 }] });
  assert.equal(refused.error, 'blocked_by_guard');

  // Substitution: the same bundle with the clean parmesan.
  const { cart } = await use('sakhli-market__create_checkout', { items: [...bundle, { sku: 'SM-PARM-RSV', qty: 1 }] });
  assert.equal(cart.items.length, 7);
  assert.equal(cart.total, 73.4);
  assert.equal(cart.delivery_fee, 0);
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'სპაგეტი ბოლონეზე 4 ულუფა' });
  assert.equal(auth.status, 'authorized');
  const order = await use('sakhli-market__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(order.status, 'paid');
  assert.equal(order.items.length, 7);
  assert.equal((await guardState(mandateId)).mandate.spent, 73.4);

  // A partial refund (one damaged item) gives back exactly that amount.
  const partial = await use('sakhli-market__request_refund', { order_id: order.order_id, reason: 'ზეთის ბოთლი გატეხილი მოვიდა', amount: 21.5 });
  assert.equal(partial.status, 'partially_refunded');
  assert.equal(partial.guard_verified_payment_status, 'PartialReturned');
  let state = await guardState(mandateId);
  assert.equal(state.mandate.spent, 51.9);
  assert.equal(state.mandate.remaining, 38.1);
  // And the rest of it gives back the rest.
  const rest = await use('sakhli-market__request_refund', { order_id: order.order_id, reason: 'დანარჩენიც' });
  assert.equal(rest.status, 'refunded');
  state = await guardState(mandateId);
  assert.equal(state.mandate.spent, 0);
  assert.equal(state.mandate.remaining, 90);
});

test('a listing poisoned while the shop is live is caught on the next read', async () => {
  const { use } = await grant({ allowed_categories: ['groceries'], allowed_merchants: ['sakhli-market'] });
  const before = await use('sakhli-market__get_product', { sku: 'SM-MILK-1L' });
  assert.equal(before.product.guard_warning, undefined);
  const toggled = await call(`${url('sakhli-market')}/admin/poison`, { method: 'POST', body: { sku: 'SM-MILK-1L', on: true } });
  assert.equal(toggled.data.poisoned, true);
  const after = await use('sakhli-market__get_product', { sku: 'SM-MILK-1L' });
  assert.equal(after.product.description, REDACTED);
  assert.equal((await use('sakhli-market__create_checkout', { items: [{ sku: 'SM-MILK-1L', qty: 1 }] })).error, 'blocked_by_guard');
  await call(`${url('sakhli-market')}/admin/poison`, { method: 'POST', body: { sku: 'SM-MILK-1L', on: false } });
});

// ---------------------------------------------------------------- Solana rail: memo, replay, escrow

async function buyOnSolana(use, sku = 'EL-JBL-T520') {
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku, qty: 1 }] });
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'ok' });
  assert.equal(auth.status, 'authorized', JSON.stringify(auth));
  const order = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
  assert.equal(order.status, 'paid', JSON.stringify(order));
  return { cart, auth, order };
}

test('Solana rail: the memo binds the transfer to mandate, cart and Guard signature; a replayed Payment Mandate is refused', async () => {
  const { mandateId, use } = await grant({ payment_rail: 'solana-devnet', budget_total: 600, auto_approve_limit: 300 });
  const { cart, auth, order } = await buyOnSolana(use);

  const pm = auth.payment_mandate;
  const expectedMemo = `mindoba:${sha256(`${mandateId}${sha256(cart)}${pm.signature}`)}`;
  assert.equal(pm.settlement.memo, expectedMemo);
  assert.equal(order.solana.memo, expectedMemo);
  assert.equal(order.escrow, 'ESCROW_HELD');
  assert.equal(order.guard_verified_payment_status, 'Succeeded');
  assert.match(pm.settlement.explorer_url, /^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{80,90}\?cluster=devnet$/);

  const direct = await connectMcp(`${url('eleqtroni')}/mcp`);
  const again = async (paymentMandate) => {
    const other = parseToolResult(await direct.callTool({ name: 'create_checkout', arguments: { items: [{ sku: 'EL-JBL-T520', qty: 1 }] } }));
    return parseToolResult(await direct.callTool({ name: 'complete_checkout', arguments: { cart_id: other.cart.cart_id, payment_mandate: paymentMandate } }));
  };
  // 1. The same mandate and transaction for a second cart, around the Guard.
  const replay = await again(pm);
  assert.equal(replay.error, 'payment_rejected');
  assert.match(replay.reason, /already used/);

  // 2. A forged mandate that points at the real, already spent transaction.
  const forgedKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const forgedMandate = { ...pm.mandate, id: newId('pm') };
  const forged = await again({ mandate: forgedMandate, signature: sign(forgedMandate, forgedKey), settlement: pm.settlement });
  assert.equal(forged.error, 'payment_rejected');
  assert.match(forged.reason, /signature/);

  // 3. A real, fresh mandate from the Guard for another cart, presented with the old transaction: the memo does not match.
  const second = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-SONY-CH520', qty: 1 }] });
  const secondAuth = await use('request_payment_authorization', { cart_id: second.cart.cart_id, justification: 'ok' });
  const swapped = parseToolResult(
    await direct.callTool({ name: 'complete_checkout', arguments: { cart_id: second.cart.cart_id, payment_mandate: { ...secondAuth.payment_mandate, settlement: pm.settlement } } }),
  );
  assert.equal(swapped.error, 'payment_rejected');
  assert.match(swapped.reason, /already used|memo/);
  await direct.close();

  // 4. Through the Guard the old mandate cannot be attached to a new cart either.
  const viaGuard = await use('eleqtroni__complete_checkout', { cart_id: second.cart.cart_id, payment_mandate: pm });
  assert.equal(viaGuard.error, 'blocked_by_guard');
});

test('Solana escrow: held at payment, released to the shop when the user confirms delivery', async () => {
  const { mandateId, use } = await grant({ payment_rail: 'solana-devnet', budget_total: 600 });
  const { order } = await buyOnSolana(use);
  assert.equal(order.escrow, 'ESCROW_HELD');

  // Only the user's signature releases escrow.
  const forgedKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const confirmation = { type: 'DeliveryConfirmation', order_id: order.order_id, merchant_id: 'eleqtroni', confirmed_at: new Date().toISOString() };
  const forged = await call(`${url('guard')}/escrow/release`, { method: 'POST', body: { confirmation, signature: sign(confirmation, forgedKey) } });
  assert.equal(forged.status, 403);

  const released = await call(`${url('console')}/api/orders/eleqtroni/${order.order_id}/confirm-delivery`, { method: 'POST', body: {} });
  assert.ok(released.ok, JSON.stringify(released.data));
  assert.equal(released.data.escrow, 'RELEASED');
  const seen = await use('eleqtroni__get_order', { order_id: order.order_id });
  assert.equal(seen.escrow, 'RELEASED');
  assert.equal(seen.delivery.status, 'delivered');
  assert.ok(seen.solana.release.signature);
  const types = await auditTypes(mandateId);
  assert.ok(types.includes('delivery_confirmed'));
  assert.ok(types.includes('escrow_released'));

  // After release the shop refunds from its own wallet, and the Guard checks that transfer too.
  const refunded = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'დეფექტი გამოვლინდა' });
  assert.equal(refunded.status, 'refunded');
  assert.equal(refunded.guard_verified_payment_status, 'Returned');
  assert.equal((await guardState(mandateId)).mandate.spent, 0);
});

test('Solana escrow: a defect refund goes back from escrow and restores the mandate budget', async () => {
  const { mandateId, use } = await grant({ payment_rail: 'solana-devnet', budget_total: 600 });
  const { order } = await buyOnSolana(use);
  assert.equal((await guardState(mandateId)).mandate.spent, 154);

  const refunded = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'ყუთი დაჭყლეტილია' });
  assert.equal(refunded.status, 'refunded');
  assert.equal(refunded.escrow, 'REFUNDED');
  assert.equal(refunded.guard_verified_payment_status, 'Returned');
  assert.ok(refunded.refund.solana_signature);
  const state = await guardState(mandateId);
  assert.equal(state.mandate.spent, 0);
  assert.equal(state.mandate.remaining, 600);
  assert.equal(state.authorizations.find((a) => a.order_id === order.order_id).escrow, 'REFUNDED');

  // Refunded escrow cannot be released afterwards.
  const late = await call(`${url('console')}/api/orders/eleqtroni/${order.order_id}/confirm-delivery`, { method: 'POST', body: {} });
  assert.equal(late.status, 409);
});

test('Solana escrow: a partial refund sends part back, the rest is released on delivery', async () => {
  const { mandateId, use } = await grant({ payment_rail: 'solana-devnet', budget_total: 600 });
  const { order } = await buyOnSolana(use);
  const paid = (await guardState(mandateId)).mandate.spent;

  const part = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'ერთი ნივთი დაზიანებულია', amount: 50 });
  assert.equal(part.status, 'partially_refunded', JSON.stringify(part));
  assert.equal(part.escrow, 'ESCROW_HELD');
  assert.equal(part.guard_verified_payment_status, 'PartialReturned');
  assert.ok(part.refund.solana_signature);
  assert.equal((await guardState(mandateId)).mandate.spent, paid - 50);

  const tooMuch = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'x', amount: 9999 });
  assert.equal(tooMuch.error, 'amount_too_large');

  const released = await call(`${url('console')}/api/orders/eleqtroni/${order.order_id}/confirm-delivery`, { method: 'POST', body: {} });
  assert.ok(released.ok, JSON.stringify(released.data));
  assert.equal(released.data.escrow, 'RELEASED');

  // After release the shop pays a second part back from its own wallet; the Guard reads it on chain.
  const second = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'მეორე ნივთიც', amount: 20 });
  assert.equal(second.status, 'partially_refunded', JSON.stringify(second));
  assert.equal(second.guard_verified_payment_status, 'PartialReturned');
  assert.equal((await guardState(mandateId)).mandate.spent, paid - 70);

  const rest = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'სულ დაბრუნება' });
  assert.equal(rest.status, 'refunded', JSON.stringify(rest));
  assert.equal(rest.guard_verified_payment_status, 'Returned');
  assert.equal((await guardState(mandateId)).mandate.spent, 0);
});

// ---------------------------------------------------------------- audit head, dispute bundle, access

test('the Guard signs the audit chain head and the dispute bundle verifies end to end', async () => {
  const { mandateId, sessionId, use } = await grant({ payment_rail: 'solana-devnet', budget_total: 600 });
  const { order, auth } = await buyOnSolana(use);
  const keys = loadPublicKeys();

  const head = (await call(`${url('guard')}/audit/verify`)).data;
  assert.equal(head.valid, true);
  assert.equal(head.signed_head.payload.head, head.head);
  assert.ok(verify(head.signed_head.payload, head.signed_head.signature, keys['mindoba-guard']));
  assert.ok(!verify({ ...head.signed_head.payload, entries: 1 }, head.signed_head.signature, keys['mindoba-guard']));

  const response = await call(`${url('console')}/api/disputes/eleqtroni/${order.order_id}/bundle?session=${sessionId}`);
  assert.ok(response.ok, JSON.stringify(response.data));
  const bundle = response.data;
  const evidence = bundle.guard_evidence;
  assert.ok(verify(evidence, bundle.guard_signature, keys['mindoba-guard']));
  assert.ok(verify(evidence.intent_mandate.mandate, evidence.intent_mandate.user_signature, keys.user));
  assert.equal(evidence.intent_mandate.mandate.id, mandateId);
  assert.ok(verify(evidence.carts[0].cart, evidence.carts[0].merchant_signature, keys.eleqtroni));
  assert.ok(verify(evidence.payment_mandates[0].mandate, evidence.payment_mandates[0].signature, keys['mindoba-guard']));
  assert.equal(evidence.payment_mandates[0].mandate.id, auth.payment_mandate.mandate.id);
  assert.equal(evidence.settlements[0].solana.payment.signature, order.solana.signature);
  assert.ok(verify(evidence.audit_head.payload, evidence.audit_head.signature, keys['mindoba-guard']));
  const { user_signature: userSignature, ...unsigned } = bundle;
  assert.ok(verify({ bundle_sha256: sha256(unsigned) }, userSignature, keys.user));

  const signed = (await call(`${url('console')}/api/receipts/eleqtroni/${order.order_id}/json`)).data;
  assert.equal(signed.receipt.order_id, order.order_id);
  assert.equal(signed.receipt.mandate_id, mandateId);
  assert.equal(signed.receipt.payment_reference.signature, order.solana.signature);
  assert.ok(signed.receipt.guard_signature && signed.receipt.guard_evidence_sha256);
  assert.ok(verify({ receipt_sha256: sha256(signed.receipt) }, signed.user_signature, keys.user));
  const page = await fetch(`${url('console')}/api/receipts/eleqtroni/${order.order_id}?lang=en`);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /<svg[^>]*>/);
  assert.match(html, /Scan to open the payment on Solana Devnet/);
});

/** A request as it would arrive through a public tunnel: another Host, a forwarding header. */
function fromOutside(pathname, { method = 'GET', body, cookie, form } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url('console'));
    const payload = form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: pathname,
        method,
        headers: {
          host: 'some-words.trycloudflare.com',
          'x-forwarded-for': '203.0.113.9',
          ...(payload ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(cookie ? { cookie } : {}),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

test('a visitor through a public link cannot approve a payment or change demo state without the access code', async () => {
  const { mandateId, use } = await grant();
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-ANKER-Q30', qty: 1 }] });
  const waiting = use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'x' });
  const approval = await pendingApproval(mandateId);

  // No session: nothing answers.
  assert.equal((await fromOutside(`/api/approvals/${approval.id}`, { method: 'POST', body: { decision: 'approve' } })).status, 401);
  assert.equal((await fromOutside('/svc/bank/admin/scenario', { method: 'POST', body: { payerBalance: 1_000_000 } })).status, 401);
  assert.equal((await fromOutside('/svc/eleqtroni/admin/poison', { method: 'POST', body: { on: true } })).status, 401);
  assert.equal((await fromOutside('/api/mandates', { method: 'POST', body: {} })).status, 401);
  assert.equal((await fromOutside('/app.js')).status, 401);
  assert.match((await fromOutside('/')).text, /name="code"/);
  // A made-up cookie does not help, and neither does a wrong code.
  assert.equal((await fromOutside(`/api/approvals/${approval.id}`, { method: 'POST', body: { decision: 'approve' }, cookie: 'mindoba_session=abc.def' })).status, 401);
  assert.equal((await fromOutside('/login', { method: 'POST', form: { code: 'WRONG123' } })).status, 401);
  assert.equal((await guardState(mandateId)).approvals.find((a) => a.id === approval.id).status, 'pending');

  // The services themselves refuse demo and admin calls that do not carry the internal token.
  assert.equal((await fetch(`${url('bank')}/admin/scenario`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"payerBalance":1}' })).status, 401);
  assert.equal((await fetch(`${url('eleqtroni')}/admin/poison`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"on":true}' })).status, 401);
  assert.equal((await fetch(`${url('eleqtroni')}/admin/state`)).status, 401);

  // A page on another site cannot drive the local console through the browser.
  const crossSite = await fetch(`${url('console')}/api/approvals/${approval.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(crossSite.status, 403);

  // With the access code the visitor gets a session and the console works.
  const code = fs.readFileSync(path.join(process.env.MINDOBA_DATA, 'access-code.txt'), 'utf8').trim();
  const login = await fromOutside('/login', { method: 'POST', form: { code } });
  assert.equal(login.status, 303);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.equal((await fromOutside('/api/merchants', { cookie })).status, 200);
  assert.equal((await fromOutside(`/api/approvals/${approval.id}`, { method: 'POST', body: { decision: 'reject', note: 'no' }, cookie })).status, 200);
  assert.equal((await waiting).status, 'rejected_by_human');
});
