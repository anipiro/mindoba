// Live check of the Solana Devnet rail against the running stack (`npm start`).
// Plays the agent's side through the same MCP tools: buys on Devnet, tries to
// reuse the payment, then refunds. Prints every transaction with its Explorer link.
// Needs test SOL in the payer wallet: see `npm run solana:setup`.
import { url } from '../shared/config.mjs';
import { call } from '../shared/http.mjs';
import { connectMcp, parseToolResult } from '../shared/mcp.mjs';
import { connectTools } from '../services/agent/loop.mjs';

const fail = (message) => {
  console.error(`FAILED: ${message}`);
  process.exit(1);
};

const wallet = (await call(`${url('guard')}/solana`)).data;
console.log(`Payer wallet ${wallet.payer}: ${wallet.balance_sol} test SOL`);
if (!(wallet.balance_sol > 0.03)) fail('The payer wallet needs at least 0.03 test SOL. Fund it at https://faucet.solana.com (Devnet).');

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
const toolbox = await connectTools(mandateId);
const use = async (name, input) => JSON.parse((await toolbox.call(name, input)).text);

// 1. Purchase: the Guard pays on Devnet, the shop verifies on chain.
const { cart } = await use('eleqtroni__create_checkout', { items: [{ sku: 'EL-JBL-T520', qty: 1 }] });
console.log(`\nCart ${cart.cart_id}: ${cart.total} GEL = ${cart.solana.lamports} lamports to ${cart.solana.pay_to}`);
const auth = await use('request_payment_authorization', { cart_id: cart.cart_id, justification: 'Devnet check' });
if (auth.status !== 'authorized') fail(`authorization: ${JSON.stringify(auth)}`);
console.log(`1. Paid on Devnet:    ${auth.payment_mandate.settlement.explorer_url}`);
const order = await use('eleqtroni__complete_checkout', { cart_id: cart.cart_id, payment_mandate: auth.payment_mandate });
if (order.status !== 'paid' || order.guard_verified_payment_status !== 'Succeeded') fail(`order: ${JSON.stringify(order)}`);
console.log(`   Shop verified it on chain (slot ${order.solana.slot}); Guard verified it independently. Order ${order.order_id} is paid.`);

// 2. Failure scenario: the same transaction and mandate presented for a second cart, around the Guard.
const direct = await connectMcp(`${url('eleqtroni')}/mcp`);
const second = parseToolResult(await direct.callTool({ name: 'create_checkout', arguments: { items: [{ sku: 'EL-JBL-T520', qty: 1 }] } }));
const replay = parseToolResult(
  await direct.callTool({ name: 'complete_checkout', arguments: { cart_id: second.cart.cart_id, payment_mandate: auth.payment_mandate } }),
);
if (replay.error !== 'payment_rejected') fail(`replay was not rejected: ${JSON.stringify(replay)}`);
console.log(`2. Replay refused:    ${replay.reason}`);
await direct.close();

// 3. A second cart cannot be paid with a transaction that pays a different amount: policy stops a swapped wallet before any transfer.
// (Covered by the unit tests; nothing is sent on chain for it.)

// 4. Refund: the shop sends the lamports back to the paying wallet, the Guard verifies the refund on chain.
await call(`${url('eleqtroni')}/admin/orders/${order.order_id}/delivery`, { method: 'POST', body: { status: 'damaged', note: 'ყუთი დაჭყლეტილია' } });
const refunded = await use('eleqtroni__request_refund', { order_id: order.order_id, reason: 'დაზიანებული მოვიდა' });
if (refunded.status !== 'refunded' || refunded.guard_verified_payment_status !== 'Returned') fail(`refund: ${JSON.stringify(refunded)}`);
console.log(`3. Refunded on Devnet: ${refunded.refund.explorer_url}`);

const state = (await call(`${url('guard')}/state?mandate=${mandateId}`)).data;
console.log(`\nBudget spent after refund: ${state.mandate.spent} GEL. Audit chain valid: ${state.audit_chain.valid}.`);
await toolbox.close();
process.exit(0);
