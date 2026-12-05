// Live check of the Solana Devnet rail against the running stack (`npm start`).
// Plays the agent's side through the same MCP tools and the user's side through
// the console: pays into escrow, tries to reuse the payment, releases one order
// on delivery and refunds another from escrow. Prints every transaction with its
// full Explorer link. Needs test SOL in the payer wallet: see `npm run solana:setup`.
// On the tGEL rail it also shows the mandate anchored on chain with its spending cap,
// the token program refusing a spend above the cap, and the cap withdrawn on revocation.
import { url } from '../shared/config.mjs';
import { call } from '../shared/http.mjs';
import { sha256, verify, loadPublicKeys } from '../shared/crypto.mjs';
import { connectMcp, parseToolResult } from '../shared/mcp.mjs';
import { connectTools } from '../services/agent/loop.mjs';

const fail = (message) => {
  console.error(`FAILED: ${message}`);
  process.exit(1);
};

const wallet = (await call(`${url('guard')}/solana`)).data;
console.log(`Guard wallet model: ${wallet.custody}. Asset: ${wallet.asset}.`);
console.log(`Spending wallet ${wallet.payer}: ${wallet.balance}`);
console.log(`Escrow wallet   ${wallet.escrow}`);
if (wallet.balance === null) fail(`Devnet is not reachable: ${wallet.error}`);
if (wallet.asset === 'SOL' && !(parseFloat(wallet.balance) > 0.05)) fail('The spending wallet needs at least 0.05 test SOL. Fund it at https://faucet.solana.com (Devnet).');

const signed = await call(`${url('console')}/api/mandates`, {
  method: 'POST',
  body: {
    intent: 'უსადენო ყურსასმენი',
    budget_total: 600,
    auto_approve_limit: 200,
    max_quantity: 1,
    allowed_categories: ['audio'],
    allowed_merchants: ['eleqtroni', 'iafi-teqnika'],
    payment_rail: 'solana-devnet',
  },
});
if (!signed.ok) fail(JSON.stringify(signed.data));
const mandateId = signed.data.mandate.id;
const anchor = signed.data.mandate.anchor;
if (anchor) {
  console.log(`
0. Mandate anchored on chain by the user's wallet: ${anchor.explorer_url}`);
  console.log(`   Memo: ${anchor.memo}`);
  if (anchor.allowance) console.log(`   Same transaction: SPL approve, the Guard's key may move at most ${anchor.allowance} out of the user's wallet.`);
} else if (wallet.custody === 'user-wallet-spl-delegate') fail('the mandate has no on-chain anchor');
const toolbox = await connectTools(mandateId);
const use = async (name, input) => JSON.parse((await toolbox.call(name, input)).text);

async function buy(label) {
  const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
  const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'Devnet check' });
  if (auth.status !== 'authorized') fail(`authorization: ${JSON.stringify(auth)}`);
  const pm = auth.payment_mandate;
  const memo = `mindoba:${sha256(`${mandateId}${sha256(cart)}${pm.signature}`)}`;
  if (pm.settlement.memo !== memo) fail(`memo mismatch: ${pm.settlement.memo} vs ${memo}`);
  const order = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: pm });
  if (order.status !== 'paid' || order.guard_verified_payment_status !== 'Succeeded' || order.escrow !== 'ESCROW_HELD') fail(`order: ${JSON.stringify(order)}`);
  console.log(`\n${label} Cart ${cart.cart_id}: ${cart.total} GEL = ${cart.solana.lamports ?? cart.solana.amount} units of ${cart.solana.asset}`);
  console.log(`   Paid into escrow:  ${pm.settlement.explorer_url}`);
  console.log(`   Memo on chain:     ${memo}`);
  console.log(`   = "mindoba:" + sha256(mandate id + cart hash + Guard signature), recomputed here.`);
  console.log(`   Shop verified the transfer on chain (slot ${order.solana.slot}); the Guard verified it independently. Order ${order.order_id}: ESCROW_HELD.`);
  const after = (await call(`${url('guard')}/solana`)).data;
  if (after.allowance) console.log(`   Paid from the user's wallet ${order.solana.payer} by the delegate; on-chain allowance left: ${after.allowance}.`);
  return { cart, pm, order };
}

// 1. Purchase: the Guard pays into escrow, the shop verifies on chain.
const first = await buy('1.');

// 1b. A compromised Guard asks the token program for more than the allowance.
if (wallet.custody === 'user-wallet-spl-delegate') {
  const over = await call(`${url('guard')}/demo/overspend`, { method: 'POST', body: { mandate_id: mandateId }, timeout: 60_000 });
  if (!over.ok || !over.data.refused) fail(`overspend was not refused: ${JSON.stringify(over.data)}`);
  console.log(`
1b. Guard key asked to move ${over.data.attempted} with ${over.data.allowance} allowed: refused by the token program.`);
  console.log(`    Failed transaction on chain: ${over.data.explorer_url}`);
}

// 2. Replay: the same mandate and transaction presented for a second cart, around the Guard.
const direct = await connectMcp(`${url('eleqtroni')}/mcp`);
const second = parseToolResult(await direct.callTool({ name: 'create_checkout', arguments: { items: [{ sku: 'EL-JBL-T520', qty: 1 }] } }));
const replay = parseToolResult(await direct.callTool({ name: 'complete_checkout', arguments: { cart_id: second.cart.cart_id, payment_mandate: first.pm } }));
if (replay.error !== 'payment_rejected') fail(`replay was not rejected: ${JSON.stringify(replay)}`);
console.log(`\n2. Replay refused by the shop: ${replay.reason}`);
await direct.close();

// 3. The user confirms delivery: the escrow is released to the shop.
const released = await call(`${url('console')}/api/orders/eleqtroni/${first.order.order_id}/confirm-delivery`, { method: 'POST', body: {}, timeout: 60_000 });
if (!released.ok || released.data.escrow !== 'RELEASED') fail(`release: ${JSON.stringify(released.data)}`);
const afterRelease = await use('eleqtroni__get_order', { order_id: first.order.order_id });
if (afterRelease.escrow !== 'RELEASED') fail(`shop did not record the release: ${JSON.stringify(afterRelease)}`);
console.log(`\n3. Delivery confirmed, escrow RELEASED to the shop: ${released.data.explorer_url}`);

// 4. A second order arrives damaged: the refund goes back from escrow and the budget is restored.
const damaged = await buy('4.');
const refunded = await use('eleqtroni__request_refund', { order_id: damaged.order.order_id, reason: 'ყუთი დაჭყლეტილია' });
if (refunded.status !== 'refunded' || refunded.escrow !== 'REFUNDED' || refunded.guard_verified_payment_status !== 'Returned') fail(`refund: ${JSON.stringify(refunded)}`);
console.log(`   Defect reported, escrow REFUNDED to the paying wallet: ${refunded.refund.explorer_url}`);

// 5. The books.
const state = (await call(`${url('guard')}/state?mandate=${mandateId}`)).data;
if (state.mandate.spent !== first.cart.total) fail(`budget: spent ${state.mandate.spent}, expected ${first.cart.total}`);
const head = (await call(`${url('guard')}/audit/verify`)).data;
const headOk = verify(head.signed_head.payload, head.signed_head.signature, loadPublicKeys()['mindoba-guard']);
if (!head.valid || !headOk) fail('audit chain head did not verify');
console.log(`\n5. Budget: ${state.mandate.spent} GEL spent (the released order), ${state.mandate.remaining} GEL left; the refunded ${damaged.cart.total} GEL is back.`);
console.log(`   Audit chain valid: ${head.valid}, ${head.entries} entries, head signed by the Guard: ${headOk}.`);
// 6. Revocation withdraws the on-chain allowance.
if (wallet.custody === 'user-wallet-spl-delegate') {
  const revoked = await call(`${url('console')}/api/mandates/${mandateId}/revoke`, { method: 'POST', body: {}, timeout: 60_000 });
  if (!revoked.ok) fail(`revoke: ${JSON.stringify(revoked.data)}`);
  const entry = (await call(`${url('guard')}/audit?mandate=${mandateId}`)).data.entries.find((e) => e.type === 'allowance_revoked');
  const left = (await call(`${url('guard')}/solana`)).data.allowance;
  if (!entry || left !== '0.00 tGEL') fail(`allowance not withdrawn: ${left}`);
  console.log(`
6. Mandate revoked; the user's wallet withdrew the allowance on chain: ${entry.data.explorer_url}`);
}
await toolbox.close();
process.exit(0);
