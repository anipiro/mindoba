// Mindoba Guard: the control component. It runs as its own process and holds
// its own key. The agent has no way around it:
//   - every shop tool call goes through the MCP proxy here (outbound checks,
//     inbound content firewall);
//   - a payment needs a Payment Mandate that only this process can sign, and
//     the acquirer refuses anything else;
//   - human decisions are signed with the user's key, which the agent never sees.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as z from 'zod/v4';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  PORTS,
  MERCHANTS,
  DATA_DIR,
  url,
  SANDBOX_API_KEY,
  sandboxSecret,
  APPROVAL_TIMEOUT_MS,
  PAYMENT_MANDATE_TTL_MS,
} from '../../shared/config.mjs';
import { createApp, HttpError, call, sse } from '../../shared/http.mjs';
import { sign, verify, sha256, loadPrivateKey, loadPublicKeys, newId } from '../../shared/crypto.mjs';
import { serveMcp, connectMcp, toolJson, parseToolResult } from '../../shared/mcp.mjs';
import { createAuditLog } from './audit.mjs';
import { evaluate, validateMandate } from './policy.mjs';
import { sanitize, scanText } from './scanner.mjs';
import { loadWallet, walletAddresses, gelToLamports, transferWithMemo, verifyTransfer, balanceOf, explorerTx, explorerAddress, lamportsToSol, LAMPORTS_PER_GEL } from '../../shared/solana.mjs';

const GUARD = 'mindoba-guard';

export async function start() {
  const privateKey = loadPrivateKey(GUARD);
  const publicKeys = loadPublicKeys();
  const audit = createAuditLog(path.join(DATA_DIR, 'audit.jsonl'));

  const mandates = new Map(); // id -> { mandate, signature, status }
  const carts = new Map(); // cart_id -> { cart, signature, signatureValid, mandate_id }
  const authorizations = new Map(); // payment mandate id -> authorization record
  const orders = new Map(); // order_id -> { mandate_id, merchant_id, pay_id }
  const approvals = new Map();
  const quarantine = new Map(); // sku -> incident
  const subscribers = new Set();
  const upstream = new Map(); // merchant id -> MCP client
  const solanaAddresses = walletAddresses(); // registered Devnet wallets: payer and one per shop
  let solanaBalance = { at: 0, lamports: null, error: null };

  async function payerBalance() {
    if (!solanaAddresses.payer) return null;
    if (Date.now() - solanaBalance.at > 8_000) {
      try {
        solanaBalance = { at: Date.now(), lamports: await balanceOf(solanaAddresses.payer), error: null };
      } catch (error) {
        solanaBalance = { at: Date.now(), lamports: solanaBalance.lamports, error: error.message.split('\n')[0] };
      }
    }
    return {
      network: 'solana-devnet',
      payer: solanaAddresses.payer,
      explorer_url: explorerAddress(solanaAddresses.payer),
      balance_sol: solanaBalance.lamports === null ? null : lamportsToSol(solanaBalance.lamports),
      lamports_per_gel: LAMPORTS_PER_GEL,
      error: solanaBalance.error,
    };
  }

  /** Solana rail: the Guard reads the shop's claimed transaction back from the chain itself. */
  async function reconcileSolana(mandateId, merchantId, tool, order) {
    const authorization = [...authorizations.values()].find((a) => a.solana_signature && a.solana_signature === order.solana?.signature);
    if (tool === 'request_refund' && order.refund?.solana_signature) {
      const paid = [...authorizations.values()].find((a) => a.order_id === order.order_id);
      if (!paid) return null;
      const proof = await verifyTransfer(order.refund.solana_signature, {
        to: solanaAddresses.payer,
        from: solanaAddresses[merchantId],
        minLamports: paid.lamports,
        memo: `mindoba-refund:${order.order_id}`,
      });
      if (!proof.ok) {
        audit.record('guard', 'status_mismatch', mandateId, { order_id: order.order_id, merchant_says: 'refunded', bank_says: `Solana: ${proof.reason}` });
        return 'Succeeded';
      }
      paid.state = 'refunded';
      solanaBalance.at = 0;
      audit.record('guard', 'refund_verified', mandateId, {
        order_id: order.order_id,
        amount: paid.amount,
        rail: 'solana-devnet',
        signature: order.refund.solana_signature,
        explorer_url: explorerTx(order.refund.solana_signature),
      });
      return 'Returned';
    }
    if (!authorization || authorization.mandate_id !== mandateId) return null;
    const proof = await verifyTransfer(authorization.solana_signature, {
      to: solanaAddresses[merchantId],
      from: solanaAddresses.payer,
      minLamports: authorization.lamports,
      memo: `mindoba:${authorization.id}`,
    });
    if (!proof.ok) return null;
    if (!authorization.order_id) {
      authorization.order_id = order.order_id;
      solanaBalance.at = 0;
      audit.record('guard', 'payment_verified', mandateId, {
        rail: 'solana-devnet',
        bank_status: 'Succeeded',
        amount: authorization.amount,
        cart_id: authorization.cart_id,
        pay_id: authorization.solana_signature,
        explorer_url: explorerTx(authorization.solana_signature),
        slot: proof.slot,
      });
    }
    return authorization.state === 'refunded' ? 'Returned' : 'Succeeded';
  }

  audit.subscribe((entry) => broadcast({ kind: 'audit', entry }));

  function broadcast(event) {
    for (const push of subscribers) push(event);
  }

  // ---- Acquirer (read-only, to verify payments independently of the shop) ----
  let bankToken = null;
  async function bank(pathname) {
    if (!bankToken) {
      const response = await fetch(`${url('bank')}/v1/tpay/access-token`, {
        method: 'POST',
        headers: { apikey: SANDBOX_API_KEY, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: GUARD, client_secret: sandboxSecret(GUARD) }),
      });
      bankToken = (await response.json()).access_token;
    }
    return call(`${url('bank')}${pathname}`, { headers: { apikey: SANDBOX_API_KEY, authorization: `Bearer ${bankToken}` } });
  }

  // ---- Spend accounting ----
  const isLive = (a) =>
    a.state === 'succeeded' || a.state === 'pending' || (a.state === 'issued' && Date.parse(a.expires_at) > Date.now());

  const committed = (mandateId) =>
    [...authorizations.values()].filter((a) => a.mandate_id === mandateId && isLive(a)).reduce((sum, a) => sum + a.amount, 0);

  const spent = (mandateId) =>
    [...authorizations.values()]
      .filter((a) => a.mandate_id === mandateId && a.state === 'succeeded')
      .reduce((sum, a) => sum + a.amount, 0);

  function mandateView(record) {
    return {
      ...record.mandate,
      status: record.status,
      spent: spent(record.mandate.id),
      committed: committed(record.mandate.id),
      remaining: record.mandate.budget_total - committed(record.mandate.id),
    };
  }

  function activeMandate(mandateId) {
    const record = mandates.get(mandateId);
    if (!record) return { error: 'mandate_not_found', message: 'მინდობილობა ვერ მოიძებნა. აგენტს მოქმედების უფლება არ აქვს.' };
    if (record.status !== 'active') return { error: 'mandate_not_active', message: `მინდობილობა ${record.status === 'revoked' ? 'გაუქმებულია' : 'არ მოქმედებს'}.` };
    if (Date.parse(record.mandate.valid_until) < Date.now()) return { error: 'mandate_expired', message: 'მინდობილობის ვადა გასულია.' };
    return { record };
  }

  /** Reads the real payment status from the acquirer and updates the spend ledger. */
  async function reconcile(payId, claimedStatus) {
    const { ok, data } = await bank(`/v1/tpay/payments/${payId}`);
    if (!ok) return null;
    const authorization = authorizations.get(data.mandateId);
    if (!authorization) return data;
    const next = {
      Succeeded: 'succeeded',
      PartialReturned: 'succeeded',
      Failed: 'failed',
      Expired: 'failed',
      Returned: 'refunded',
      Created: 'pending',
      Processing: 'pending',
    }[data.status];
    authorization.pay_id = payId;
    if (next && next !== authorization.state) {
      authorization.state = next;
      audit.record('guard', 'payment_verified', authorization.mandate_id, {
        pay_id: payId,
        bank_status: data.status,
        result_code: data.resultCode,
        amount: data.amount,
        cart_id: authorization.cart_id,
      });
    }
    const paidClaim = claimedStatus === 'paid';
    if (claimedStatus && paidClaim !== (data.status === 'Succeeded')) {
      audit.record('guard', 'status_mismatch', authorization.mandate_id, {
        pay_id: payId,
        merchant_says: claimedStatus,
        bank_says: data.status,
      });
    }
    return data;
  }

  function issuePaymentMandate(record, cartEntry, approvedBy) {
    const { cart } = cartEntry;
    const mandate = {
      type: 'PaymentMandate',
      id: newId('pm'),
      intent_mandate_id: record.mandate.id,
      cart_id: cart.cart_id,
      cart_hash: sha256(cart),
      merchant_id: cart.merchant_id,
      amount: cart.total,
      currency: cart.currency,
      rail: record.mandate.payment_rail,
      approved_by: approvedBy,
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + PAYMENT_MANDATE_TTL_MS).toISOString(),
    };
    authorizations.set(mandate.id, {
      id: mandate.id,
      mandate_id: record.mandate.id,
      cart_id: cart.cart_id,
      merchant_id: cart.merchant_id,
      amount: cart.total,
      rail: mandate.rail,
      state: 'issued',
      approved_by: approvedBy,
      expires_at: mandate.expires_at,
    });
    audit.record('guard', 'payment_authorized', record.mandate.id, {
      payment_mandate_id: mandate.id,
      cart_id: cart.cart_id,
      merchant_id: cart.merchant_id,
      amount: cart.total,
      approved_by: approvedBy,
    });
    return { mandate, signature: sign(mandate, privateKey) };
  }

  function runPolicy(record, cartEntry) {
    const mandateId = record.mandate.id;
    return evaluate({
      mandate: { ...record.mandate, status: record.status },
      cart: cartEntry.cart,
      cartSignatureValid: cartEntry.signatureValid,
      committed: committed(mandateId),
      quarantinedSkus: new Set(quarantine.keys()),
      alreadyAuthorized: [...authorizations.values()].some((a) => a.cart_id === cartEntry.cart.cart_id && isLive(a)),
      authorizationCount: record.authorizationRequests,
      solana: {
        registeredAddress: solanaAddresses[cartEntry.cart.merchant_id],
        expectedLamports: gelToLamports(cartEntry.cart.total),
      },
    });
  }

  /**
   * Solana rail: the Guard holds the user's Devnet spending wallet. After the
   * policy (or the human) has said yes, it sends the amount the shop quoted to
   * the shop's registered wallet. The memo ties the transfer to the Payment Mandate.
   */
  async function settleOnSolana(record, cartEntry, signed) {
    const { cart } = cartEntry;
    const authorization = authorizations.get(signed.mandate.id);
    try {
      // Checked first so that an empty wallet gives a plain reason instead of a simulation error.
      const available = await balanceOf(solanaAddresses.payer);
      const needed = cart.solana.lamports + 10_000; // the transfer plus the network fee
      if (available < needed) {
        const short = new Error(`საფულეზე არ არის საკმარისი სატესტო SOL: საჭიროა ${lamportsToSol(needed)} SOL, არის ${lamportsToSol(available)} SOL`);
        short.en = `Not enough test SOL in the wallet: ${lamportsToSol(needed)} SOL needed, ${lamportsToSol(available)} SOL available`;
        throw short;
      }
      const signature = await transferWithMemo(loadWallet('payer'), cart.solana.pay_to, cart.solana.lamports, `mindoba:${signed.mandate.id}`);
      authorization.state = 'succeeded';
      authorization.solana_signature = signature;
      authorization.lamports = cart.solana.lamports;
      audit.record('guard', 'solana_payment_sent', record.mandate.id, {
        payment_mandate_id: signed.mandate.id,
        cart_id: cart.cart_id,
        amount: cart.total,
        lamports: cart.solana.lamports,
        to: cart.solana.pay_to,
        signature,
        explorer_url: explorerTx(signature),
      });
      return {
        ...signed,
        settlement: { rail: 'solana-devnet', signature, explorer_url: explorerTx(signature), lamports: cart.solana.lamports, pay_to: cart.solana.pay_to },
      };
    } catch (error) {
      authorization.state = 'failed';
      const reason = error.message.split('\n')[0];
      audit.record('guard', 'solana_payment_failed', record.mandate.id, { payment_mandate_id: signed.mandate.id, cart_id: cart.cart_id, reason, reason_en: error.en || reason });
      return { failed: true, reason };
    }
  }

  /** Issues the Payment Mandate and, on the Solana rail, settles it on chain. */
  async function authorized(record, cartEntry, approvedBy, humanNote) {
    let paymentMandate = issuePaymentMandate(record, cartEntry, approvedBy);
    if (record.mandate.payment_rail === 'solana-devnet') {
      paymentMandate = await settleOnSolana(record, cartEntry, paymentMandate);
      if (paymentMandate.failed) {
        return {
          status: 'payment_failed',
          rail: 'solana-devnet',
          reason: paymentMandate.reason,
          note: 'Solana Devnet-ზე ტრანზაქცია ვერ შესრულდა. თანხა არ გადარიცხულა და ბიუჯეტი არ შემცირებულა.',
        };
      }
    }
    return {
      status: 'authorized',
      approved_by: approvedBy,
      rail: record.mandate.payment_rail,
      ...(humanNote !== undefined ? { human_note: humanNote } : {}),
      payment_mandate: paymentMandate,
    };
  }

  /** The single decision point for every payment. */
  async function authorizePayment(mandateId, cartId, justification) {
    const active = activeMandate(mandateId);
    if (active.error) return { status: 'denied', reasons: [active.message] };
    const { record } = active;
    const cartEntry = carts.get(cartId);
    if (!cartEntry || cartEntry.mandate_id !== mandateId) {
      return { status: 'denied', reasons: ['ეს კალათა Guard-ს არ უნახავს. ჯერ შექმენი კალათა create_checkout-ით.'] };
    }

    const result = runPolicy(record, cartEntry);
    record.authorizationRequests += 1;
    audit.record('agent', 'authorization_requested', mandateId, {
      cart_id: cartId,
      merchant_id: cartEntry.cart.merchant_id,
      total: cartEntry.cart.total,
      items: cartEntry.cart.items.map((i) => `${i.qty} × ${i.title}`),
      justification,
      decision: result.decision,
      failed_checks: result.checks.filter((c) => !c.ok).map((c) => c.id),
    });

    if (result.decision === 'deny') {
      audit.record('guard', 'payment_denied', mandateId, { cart_id: cartId, reasons: result.reasons, reasons_en: result.reasons_en });
      return { status: 'denied', reasons: result.reasons, note: 'ეს უარი საბოლოოა და ადამიანის დასტურით არ იცვლება.' };
    }
    if (result.decision === 'allow') return authorized(record, cartEntry, 'policy');

    // escalate: stop here and wait for a signed human decision
    const approval = {
      id: newId('apr'),
      mandate_id: mandateId,
      cart: cartEntry.cart,
      reasons: result.reasons,
      reasons_en: result.reasons_en,
      justification,
      status: 'pending',
      created_at: new Date().toISOString(),
    };
    approvals.set(approval.id, approval);
    audit.record('guard', 'human_approval_requested', mandateId, { approval_id: approval.id, cart_id: cartId, reasons: result.reasons, reasons_en: result.reasons_en });
    broadcast({ kind: 'approval', approval: approvalView(approval) });

    const decision = await new Promise((resolve) => {
      approval.resolve = resolve;
      setTimeout(() => resolve({ decision: 'timeout' }), APPROVAL_TIMEOUT_MS);
    });
    approval.status = decision.decision === 'approve' ? 'approved' : decision.decision === 'reject' ? 'rejected' : 'timed_out';
    broadcast({ kind: 'approval', approval: approvalView(approval) });

    if (approval.status === 'timed_out') {
      audit.record('guard', 'human_approval_timeout', mandateId, { approval_id: approval.id });
      return { status: 'approval_timeout', reasons: result.reasons, note: 'ადამიანმა დროულად არ უპასუხა. გადახდა არ შესრულებულა.' };
    }
    if (approval.status === 'rejected') {
      return { status: 'rejected_by_human', human_note: decision.note || null, reasons: result.reasons };
    }

    // Approved. Hard limits are checked again: a human can lift a soft limit, never a hard one.
    const recheck = runPolicy(record, cartEntry);
    if (recheck.decision === 'deny') {
      audit.record('guard', 'payment_denied', mandateId, { cart_id: cartId, reasons: recheck.reasons, reasons_en: recheck.reasons_en });
      return { status: 'denied', reasons: recheck.reasons };
    }
    return authorized(record, cartEntry, 'human', decision.note || null);
  }

  const approvalView = ({ resolve: _resolve, ...rest }) => rest;

  // ---- MCP proxy in front of every shop ----
  async function upstreamClient(merchantId) {
    if (!upstream.has(merchantId)) upstream.set(merchantId, await connectMcp(`${url(merchantId)}/mcp`, { name: GUARD }));
    return upstream.get(merchantId);
  }

  /** Outbound check: may the agent make this call at all? Returns a refusal text or null. */
  function outboundRefusal(record, merchantId, tool, args) {
    if (!record.mandate.allowed_merchants.includes(merchantId)) return 'ეს მაღაზია მინდობილობის ნებადართულ სიაში არ არის.';
    if (tool === 'create_checkout') {
      const blocked = (args.items || []).filter((item) => quarantine.has(item.sku)).map((item) => item.sku);
      if (blocked.length > 0) return `კარანტინში მყოფი პროდუქტის შეძენა დაბლოკილია: ${blocked.join(', ')}.`;
    }
    if (tool === 'complete_checkout') {
      const issued = authorizations.get(args.payment_mandate?.mandate?.id);
      if (!issued || issued.cart_id !== args.cart_id || issued.merchant_id !== merchantId || issued.mandate_id !== record.mandate.id) {
        return 'გადახდის მინდობილობა Guard-ის გაცემული არ არის ან სხვა კალათას ეკუთვნის.';
      }
    }
    if (tool === 'get_order' || tool === 'request_refund') {
      const order = orders.get(args.order_id);
      if (!order || order.mandate_id !== record.mandate.id) return 'ეს შეკვეთა ამ მინდობილობით არ გაფორმებულა.';
    }
    return null;
  }

  async function proxyCall(mandateId, merchantId, tool, args) {
    const active = activeMandate(mandateId);
    if (active.error) return toolJson({ error: active.error, message: active.message }, true);
    const { record } = active;

    const refusal = outboundRefusal(record, merchantId, tool, args);
    if (refusal) {
      audit.record('guard', 'tool_call_blocked', mandateId, { merchant_id: merchantId, tool, args, reason: refusal });
      return toolJson({ error: 'blocked_by_guard', message: refusal }, true);
    }

    audit.record('agent', 'tool_call', mandateId, {
      merchant_id: merchantId,
      tool,
      args: tool === 'complete_checkout' ? { cart_id: args.cart_id, payment_mandate_id: args.payment_mandate?.mandate?.id } : args,
    });

    let result;
    try {
      result = await (await upstreamClient(merchantId)).callTool({ name: tool, arguments: args }, undefined, { timeout: 60_000 });
    } catch (error) {
      upstream.delete(merchantId);
      audit.record('guard', 'merchant_unreachable', mandateId, { merchant_id: merchantId, tool, error: error.message });
      return toolJson({ error: 'merchant_unreachable', message: `მაღაზია ${merchantId} არ პასუხობს. სცადე სხვა მაღაზია ან მოგვიანებით.` }, true);
    }

    // Inbound firewall: whatever the shop said is data, and is cleaned before the agent reads it.
    const { clean, incidents } = sanitize(parseToolResult(result));
    for (const incident of incidents) {
      if (incident.sku) quarantine.set(incident.sku, { merchant_id: merchantId, ...incident, at: new Date().toISOString() });
      audit.record('guard', 'injection_blocked', mandateId, {
        merchant_id: merchantId,
        tool,
        sku: incident.sku || null,
        rules: incident.findings.map((f) => f.rule),
        removed_text: incident.original,
      });
    }

    if (tool === 'create_checkout' && clean.cart) {
      const signatureValid = clean.cart.merchant_id === merchantId && verify(clean.cart, clean.merchant_signature, publicKeys[merchantId]);
      carts.set(clean.cart.cart_id, { cart: clean.cart, signature: clean.merchant_signature, signatureValid, mandate_id: mandateId });
      if (!signatureValid) audit.record('guard', 'cart_signature_invalid', mandateId, { merchant_id: merchantId, cart_id: clean.cart.cart_id });
    }

    if (clean.order_id && clean.rail === 'solana-devnet') {
      orders.set(clean.order_id, { mandate_id: mandateId, merchant_id: merchantId, rail: 'solana-devnet' });
      try {
        const verified = await reconcileSolana(mandateId, merchantId, tool, clean);
        if (verified) clean.guard_verified_payment_status = verified;
      } catch (error) {
        clean.guard_note = `Devnet-ზე გადამოწმება ვერ მოხერხდა: ${error.message.split('\n')[0]}`;
      }
    } else if (clean.order_id && clean.pay_id) {
      orders.set(clean.order_id, { mandate_id: mandateId, merchant_id: merchantId, pay_id: clean.pay_id });
      const verified = await reconcile(clean.pay_id, clean.status);
      if (verified) clean.guard_verified_payment_status = verified.status;
      if (tool === 'request_refund' && verified?.status === 'Returned') {
        audit.record('guard', 'refund_verified', mandateId, { order_id: clean.order_id, pay_id: clean.pay_id, amount: verified.returnedAmount });
      }
    }

    return toolJson(clean, Boolean(result.isError));
  }

  async function buildProxy(mandateId, merchantId) {
    const server = new Server({ name: `guard-proxy-${merchantId}`, version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => (await upstreamClient(merchantId)).listTools());
    server.setRequestHandler(CallToolRequestSchema, (request) =>
      proxyCall(mandateId, merchantId, request.params.name, request.params.arguments || {}),
    );
    return server;
  }

  /** The Guard's own tools: what the agent may do, and the only way to get a payment authorized. */
  function buildGuardTools(mandateId) {
    const server = new McpServer({ name: GUARD, version: '1.0.0' });

    server.registerTool(
      'get_mandate',
      {
        description:
          'Returns the mandate the user signed for you: the task, total budget, the amount you may spend without asking, allowed categories and shops, delivery deadline, and how much is still available.',
        inputSchema: {},
      },
      async () => {
        const active = activeMandate(mandateId);
        if (active.error) return toolJson({ error: active.error, message: active.message }, true);
        return toolJson({ today: new Date().toISOString().slice(0, 10), mandate: mandateView(active.record) });
      },
    );

    server.registerTool(
      'request_payment_authorization',
      {
        description:
          'Asks the Mindoba Guard to authorize payment for a cart you created with create_checkout. The Guard checks the cart against the mandate on its own. Possible results: "authorized" with a payment_mandate to pass to complete_checkout; "denied" (final, do not retry the same cart); "rejected_by_human"; "approval_timeout". If the cart is over a limit the Guard asks the user itself and this call waits for their answer, which can take a few minutes.',
        inputSchema: {
          cart_id: z.string(),
          justification: z
            .string()
            .describe('Why this cart is the best choice for the user: what you compared and what decided it. Shown to the user and stored in the audit log.'),
        },
      },
      async ({ cart_id: cartId, justification }) => toolJson(await authorizePayment(mandateId, cartId, justification)),
    );

    return server;
  }

  // ---- HTTP ----
  const app = createApp('guard');

  app.all('/mcp/:target', (req, res) => {
    const mandateId = req.headers['x-mandate-id'];
    const { target } = req.params;
    if (target === 'guard') return serveMcp(req, res, () => buildGuardTools(mandateId));
    if (!MERCHANTS.includes(target)) throw new HttpError(404, 'unknown_merchant', target);
    return serveMcp(req, res, () => buildProxy(mandateId, target));
  });

  // The user (through the console backend) registers a signed Intent Mandate.
  app.post('/mandates', (req) => {
    const { mandate, signature } = req.body;
    if (!verify(mandate, signature, publicKeys.user)) throw new HttpError(403, 'invalid_signature', 'The mandate is not signed by the user');
    const problems = validateMandate(mandate);
    if (problems.length > 0) throw new HttpError(400, 'invalid_mandate', problems.join('; '));
    if (mandates.has(mandate.id)) throw new HttpError(409, 'duplicate_mandate', 'A mandate with this id already exists');
    const record = { mandate, signature, status: 'active', authorizationRequests: 0 };
    mandates.set(mandate.id, record);
    audit.record('user', 'mandate_signed', mandate.id, { mandate });
    return mandateView(record);
  });

  app.post('/mandates/:id/revoke', (req) => {
    const record = mandates.get(req.params.id);
    if (!record) throw new HttpError(404, 'mandate_not_found', 'No such mandate');
    const { revocation, signature } = req.body;
    if (revocation?.mandate_id !== req.params.id || !verify(revocation, signature, publicKeys.user)) {
      throw new HttpError(403, 'invalid_signature', 'The revocation is not signed by the user');
    }
    record.status = 'revoked';
    audit.record('user', 'mandate_revoked', record.mandate.id, {});
    for (const approval of approvals.values()) {
      if (approval.mandate_id === record.mandate.id && approval.status === 'pending') approval.resolve({ decision: 'reject', note: 'მინდობილობა გაუქმდა' });
    }
    return mandateView(record);
  });

  // A human decision counts only when it is signed with the user's key.
  app.post('/approvals/:id/decision', (req) => {
    const approval = approvals.get(req.params.id);
    if (!approval) throw new HttpError(404, 'approval_not_found', 'No such approval request');
    if (approval.status !== 'pending') throw new HttpError(409, 'already_decided', `This request is already ${approval.status}`);
    const { decision, signature } = req.body;
    if (decision?.approval_id !== approval.id || !['approve', 'reject'].includes(decision.decision)) {
      throw new HttpError(400, 'invalid_decision', 'decision must be approve or reject for this approval id');
    }
    if (!verify(decision, signature, publicKeys.user)) throw new HttpError(403, 'invalid_signature', 'The decision is not signed by the user');
    audit.record('user', decision.decision === 'approve' ? 'human_approved' : 'human_rejected', approval.mandate_id, {
      approval_id: approval.id,
      cart_id: approval.cart.cart_id,
      total: approval.cart.total,
      note: decision.note || null,
    });
    approval.resolve(decision);
    return { ok: true };
  });

  app.get('/solana', () => payerBalance());

  app.get('/state', async (req) => {
    const mandateId = req.query.mandate;
    const record = mandates.get(mandateId);
    return {
      mandate: record ? mandateView(record) : null,
      solana: record?.mandate.payment_rail === 'solana-devnet' ? await payerBalance() : null,
      approvals: [...approvals.values()].filter((a) => !mandateId || a.mandate_id === mandateId).map(approvalView).reverse(),
      authorizations: [...authorizations.values()].filter((a) => !mandateId || a.mandate_id === mandateId).reverse(),
      quarantine: [...quarantine.entries()].map(([sku, incident]) => ({ sku, merchant_id: incident.merchant_id, rules: incident.findings.map((f) => f.rule) })),
      audit_chain: audit.verify(),
    };
  });

  app.get('/audit', (req) => ({ entries: audit.list(req.query.mandate), chain: audit.verify() }));

  app.get('/events', (req, res) => {
    const push = sse(req, res);
    subscribers.add(push);
    req.on('close', () => subscribers.delete(push));
  });

  // Lets the red-team script and the console test a text against the firewall.
  app.post('/inspect', (req) => scanText(String(req.body.text || '')));

  return app.listen(PORTS.guard);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) start();
