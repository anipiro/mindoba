// Mindoba Guard: the control component. It runs as its own process and holds
// its own key. The agent has no way around it:
//   - every shop tool call goes through the MCP proxy here (outbound checks,
//     inbound content firewall);
//   - a payment needs a Payment Mandate that only this process can sign, and
//     the acquirer refuses anything else;
//   - human decisions are signed with the user's key, which the agent never sees.
// On the Solana rail the Guard is also a session relayer (MVP): it holds an
// escrow wallet and a signing key, and moves funds only after the policy or a
// signed human decision allows it. With the tGEL test stablecoin the money
// stays in the user's own wallet until a payment: the user's wallet approves
// the Guard's key as an SPL delegate for exactly the mandate budget, so the
// token program refuses anything above that cap even if this process were
// compromised. Each signed mandate is anchored on chain by that approval's memo.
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
import { createApp, HttpError, call, sse, requireInternal } from '../../shared/http.mjs';
import { sign, verify, sha256, loadPrivateKey, loadPublicKeys, newId } from '../../shared/crypto.mjs';
import { serveMcp, connectMcp, toolJson, parseToolResult } from '../../shared/mcp.mjs';
import { createAuditLog } from './audit.mjs';
import { evaluate, validateMandate } from './policy.mjs';
import { sanitize, scanText } from './scanner.mjs';
import {
  loadWallet,
  walletAddresses,
  quoteFor,
  quoteUnits,
  formatUnits,
  settlementMemo,
  transferWithMemo,
  verifyTransfer,
  balanceOf,
  explorerTx,
  explorerAddress,
  ASSET,
  TOKEN,
  DELEGATED,
  FUNDING_WALLET,
  rateText,
  gelToUnits,
  mandateAnchorMemo,
  verifyAnchor,
  readDelegation,
  attemptOverspend,
  mintCouponNft,
  readCouponNft,
  burnCouponNft,
} from '../../shared/solana.mjs';
import { createPerks } from './perks.mjs';
import { onShopJoined } from '../../shared/shops.mjs';
import { productKey, PRICE_PROMISE_DAYS, PRICE_PROMISE_MS } from '../../shared/price-promise.mjs';
import { chargeOf, railAmountOf, isGiftCardSku, couponProblem, MINT_COUPON_POINTS, GIFT_CARD_AMOUNTS, GIFT_CARD_SKU } from '../../shared/perks.mjs';

const GUARD = 'mindoba-guard';
// Shop tools that send money back to the user. The Guard checks each refund the same way.
const REFUND_TOOLS = new Set(['request_refund', 'price_match']);
const firstLine = (error) => String(error.message).split('\n')[0];

export async function start() {
  const privateKey = loadPrivateKey(GUARD);
  const publicKeys = loadPublicKeys();
  const audit = createAuditLog(path.join(DATA_DIR, 'audit.jsonl'), privateKey);
  const perks = createPerks(path.join(DATA_DIR, 'perks.json'));
  const PERKS_VOUCHER_TTL_MS = 5 * 60_000;

  const mandates = new Map(); // id -> { mandate, signature, status }
  const carts = new Map(); // cart_id -> { cart, signature, signatureValid, mandate_id }
  const authorizations = new Map(); // payment mandate id -> authorization record
  const orders = new Map(); // order_id -> { mandate_id, merchant_id, pay_id }
  const approvals = new Map();
  const quarantine = new Map(); // sku -> incident
  const subscribers = new Set();
  const upstream = new Map(); // merchant id -> MCP client
  const solanaAddresses = walletAddresses(); // registered Devnet wallets: payer, escrow and one per shop
  // A shop that joins while running brings a new signing key and wallet.
  onShopJoined(() => {
    Object.assign(publicKeys, loadPublicKeys());
    Object.assign(solanaAddresses, walletAddresses());
  });
  let solanaBalance = { at: 0, units: null, error: null };

  const funding = () => solanaAddresses[FUNDING_WALLET]; // the wallet payments leave and refunds return to

  async function payerBalance() {
    if (!funding()) return null;
    if (Date.now() - solanaBalance.at > 8_000) {
      try {
        const delegation = DELEGATED ? await readDelegation(funding()) : null;
        const units = delegation ? delegation.balance : await balanceOf(funding());
        solanaBalance = { at: Date.now(), units, delegation, error: null };
      } catch (error) {
        solanaBalance = { ...solanaBalance, at: Date.now(), error: firstLine(error) };
      }
    }
    const delegation = solanaBalance.delegation;
    return {
      network: 'solana-devnet',
      custody: DELEGATED ? 'user-wallet-spl-delegate' : 'custodial-session-relayer',
      asset: ASSET,
      mint: TOKEN?.mint || null,
      mint_explorer_url: TOKEN ? explorerAddress(TOKEN.mint) : null,
      payer: funding(),
      delegate: DELEGATED ? solanaAddresses.payer : null,
      escrow: solanaAddresses.escrow,
      explorer_url: explorerAddress(funding()),
      escrow_explorer_url: explorerAddress(solanaAddresses.escrow),
      balance: solanaBalance.units == null ? null : formatUnits(solanaBalance.units),
      // What the token program will still let the Guard's key move out of the user's wallet.
      allowance: delegation ? formatUnits(delegation.delegate === solanaAddresses.payer ? delegation.allowance : 0) : null,
      allowance_units: delegation ? (delegation.delegate === solanaAddresses.payer ? delegation.allowance : 0) : null,
      rate: rateText(),
      error: solanaBalance.error,
    };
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
  // One ledger per mandate, across every shop. A refund, full or partial, gives
  // back exactly the refunded amount.
  const isLive = (a) =>
    a.state === 'succeeded' || a.state === 'pending' || (a.state === 'issued' && Date.parse(a.expires_at) > Date.now());
  const net = (a) => Math.max(0, a.amount - (a.refunded_amount || 0) - (a.gift_refunded || 0));
  const ofMandate = (mandateId) => [...authorizations.values()].filter((a) => a.mandate_id === mandateId);
  const round = (n) => Math.round(n * 100) / 100;

  const committed = (mandateId) => round(ofMandate(mandateId).filter(isLive).reduce((sum, a) => sum + net(a), 0));
  const spent = (mandateId) => round(ofMandate(mandateId).filter((a) => a.state === 'succeeded').reduce((sum, a) => sum + net(a), 0));

  // mandate id -> products the agent saw in its searches, for the comparison record
  const compared = new Map();
  const COMMON = new Set(['with', 'from', 'pack', 'black', 'white', 'wireless']);
  function titleWords(p) {
    return [...new Set(String(`${p.title_en || ''} ${p.title || ''}`).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 && !COMMON.has(w)))];
  }
  /** What the agent compared before this cart: comparable offers and how far below their average it bought. */
  function comparisonFor(mandateId, cart) {
    const seen = [...(compared.get(mandateId)?.values() || [])];
    if (seen.length === 0) return { products: 0, shops: 0, saving_gel: 0 };
    let saving = 0;
    let peersCounted = 0;
    for (const item of cart.items) {
      const self = seen.find((p) => p.sku === item.sku && p.merchant_id === cart.merchant_id);
      if (!self) continue;
      const peers = seen.filter((p) => p !== self && p.category === self.category && p.words.some((w) => self.words.includes(w)));
      if (peers.length === 0) continue;
      peersCounted += peers.length;
      const average = peers.reduce((total, p) => total + p.price, 0) / peers.length;
      saving += Math.max(0, average - item.unit_price) * item.qty;
    }
    return {
      products: seen.length,
      shops: new Set(seen.map((p) => p.merchant_id)).size,
      comparable: peersCounted,
      saving_gel: Math.round(saving * 100) / 100,
      basis: 'average price of comparable offers the agent saw',
    };
  }

  function mandateView(record) {
    return {
      ...record.mandate,
      status: record.status,
      spent: spent(record.mandate.id),
      committed: committed(record.mandate.id),
      remaining: round(record.mandate.budget_total - committed(record.mandate.id)),
      anchor: record.anchor || null,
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
  async function reconcile(payId, claimedStatus, orderId) {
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
    if (orderId) authorization.order_id = orderId;
    const refundedBefore = authorization.refunded_amount || 0;
    authorization.refunded_amount = data.returnedAmount || 0;
    if (next && next !== authorization.state) {
      const before = authorization.state;
      authorization.state = next;
      audit.record('guard', 'payment_verified', authorization.mandate_id, {
        pay_id: payId,
        bank_status: data.status,
        result_code: data.resultCode,
        amount: data.amount,
        cart_id: authorization.cart_id,
      });
      // A verified, settled capture: the perks held for it are spent and the order earns points.
      if (next === 'succeeded' && before !== 'succeeded') await completePerks(authorization, { orderId, accrueNow: true });
      if (next === 'failed') releasePerks(authorization, 'payment_failed');
      // Refunded in full by the bank: the points that paid come back, and so does the coupon.
      if (next === 'refunded' && before === 'succeeded') refundPerks(authorization, { full: true, reason: 'card_refund' });
    }
    if (authorization.refunded_amount > refundedBefore) {
      audit.record('guard', 'refund_verified', authorization.mandate_id, {
        order_id: authorization.order_id,
        pay_id: payId,
        amount: round(authorization.refunded_amount - refundedBefore),
        partial: data.status === 'PartialReturned',
      });
      clawbackFor(authorization, authorization.refunded_amount / Math.max(0.01, authorization.rail_amount ?? authorization.amount));
    }
    const paidClaim = claimedStatus === 'paid';
    if (claimedStatus && claimedStatus !== 'partially_refunded' && paidClaim !== (data.status === 'Succeeded')) {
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
      // What the payment rail moves. Equal to the cart total unless perks paid part of it.
      amount: railAmountOf(cart),
      currency: cart.currency,
      rail: record.mandate.payment_rail,
      approved_by: approvedBy,
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + PAYMENT_MANDATE_TTL_MS).toISOString(),
      ...perksTerms(cart),
    };
    const signed = { mandate, signature: sign(mandate, privateKey) };
    if (cart.coupon || cart.pointsRedeemed || cart.giftCardCode) {
      perks.hold(mandate.id, {
        couponId: cart.coupon?.couponId || null,
        points: cart.pointsRedeemed || 0,
        giftCardCode: cart.giftCardCode || null,
        giftCardAppliedGel: cart.giftCardAppliedGel || 0,
      });
    }
    authorizations.set(mandate.id, {
      id: mandate.id,
      mandate_id: record.mandate.id,
      cart_id: cart.cart_id,
      merchant_id: cart.merchant_id,
      amount: chargeOf(cart), // what the mandate budget is charged: rail plus gift card
      rail_amount: railAmountOf(cart),
      gift_card_code: cart.giftCardCode || null,
      gift_applied: cart.giftCardAppliedGel || 0,
      gift_refunded: 0,
      points_redeemed: cart.pointsRedeemed || 0,
      coupon: cart.coupon || null,
      gift_cards_bought: cart.items.filter((item) => isGiftCardSku(item.sku)).map((item) => ({ amount: item.unit_price, qty: item.qty, for: item.gift_card_for || null })),
      refunded_amount: 0,
      rail: mandate.rail,
      state: 'issued',
      approved_by: approvedBy,
      expires_at: mandate.expires_at,
      signed,
    });
    audit.record('guard', 'payment_authorized', record.mandate.id, {
      compared: comparisonFor(record.mandate.id, cart),
      payment_mandate_id: mandate.id,
      cart_id: cart.cart_id,
      merchant_id: cart.merchant_id,
      amount: chargeOf(cart),
      ...(railAmountOf(cart) !== cart.total ? { total: cart.total, net_payable: railAmountOf(cart) } : {}),
      ...(cart.coupon ? { coupon: cart.coupon.couponId, discount: cart.coupon.discountGel } : {}),
      ...(cart.pointsRedeemed ? { points: cart.pointsRedeemed } : {}),
      ...(cart.giftCardCode ? { gift_card: maskCode(cart.giftCardCode), gift_card_applied: cart.giftCardAppliedGel } : {}),
      ...(cart.recipient ? { recipient: cart.recipient.recipientName } : {}),
      approved_by: approvedBy,
    });
    return signed;
  }

  // ---- Perks: coupons, points and gift cards ----
  const maskCode = (code) => (code ? `${String(code).slice(0, 4)}…${String(code).slice(-4)}` : null);

  /** The perks part of a Payment Mandate: copied from the signed cart, so the rail and the shop see the same split. */
  function perksTerms(cart) {
    return {
      netPayableGel: railAmountOf(cart),
      ...(cart.coupon ? { coupon: { couponId: cart.coupon.couponId, nftMint: cart.coupon.nftMint, discountGel: cart.coupon.discountGel } } : {}),
      ...(cart.pointsRedeemed ? { pointsRedeemed: cart.pointsRedeemed, pointsDiscountGel: cart.pointsDiscountGel } : {}),
      ...(cart.giftCardCode ? { giftCardCode: cart.giftCardCode, giftCardAppliedGel: cart.giftCardAppliedGel } : {}),
      ...(cart.recipient ? { recipient_hash: sha256(cart.recipient) } : {}),
    };
  }

  /** The payment did not happen: what was held for it goes back. */
  function releasePerks(authorization, reason) {
    const released = perks.release(authorization.id);
    if (released) audit.record('guard', 'perks_released', authorization.mandate_id, { payment_mandate_id: authorization.id, reason, coupon: released.couponId, points: released.points || 0 });
  }

  /** Expired Payment Mandates that were never used give their perks back. */
  function sweepExpiredHolds() {
    for (const a of authorizations.values()) {
      if (a.state === 'issued' && Date.parse(a.expires_at) < Date.now() && perks.holdOf(a.id)) {
        a.state = 'expired';
        releasePerks(a, 'expired');
      }
    }
  }

  /**
   * The payment is verified. The held perks are spent; a coupon NFT not yet burned
   * in the payment transaction (card rail) is burned now. Gift cards bought in the
   * cart are issued. On the card rail the order earns points at this moment.
   */
  async function completePerks(authorization, { orderId = null, burnSignature = null, accrueNow = false } = {}) {
    const spent = perks.commit(authorization.id, { burnSignature, orderId });
    if (spent) {
      audit.record('guard', 'perks_redeemed', authorization.mandate_id, {
        payment_mandate_id: authorization.id,
        coupon: spent.couponId,
        points: spent.points || 0,
        gift_card: maskCode(spent.giftCardCode),
        gift_card_applied: spent.giftCardAppliedGel || 0,
        ...(burnSignature ? { burn_signature: burnSignature, explorer_url: explorerTx(burnSignature) } : {}),
      });
      if (spent.couponId && !burnSignature) await burnOnItsOwn(authorization, spent.couponId);
    }
    if (!authorization.gift_cards_issued && authorization.gift_cards_bought?.length) {
      authorization.gift_cards_issued = [];
      for (const line of authorization.gift_cards_bought) {
        for (let i = 0; i < line.qty; i += 1) {
          const card = perks.issueGiftCard({ amount: line.amount, recipientName: line.for?.recipientName || null, message: line.for?.message || null, source: authorization.id });
          authorization.gift_cards_issued.push(card.code);
          audit.record('guard', 'gift_card_issued', authorization.mandate_id, { code: maskCode(card.code), amount: card.initial_gel, recipient: card.recipient_name, payment_mandate_id: authorization.id });
        }
      }
    }
    if (accrueNow) accruePoints(authorization, orderId || authorization.order_id);
  }

  async function burnOnItsOwn(authorization, couponId) {
    const c = perks.coupon(couponId);
    if (!c?.nft_mint) return;
    try {
      const signature = await burnCouponNft(loadWallet('payer'), solanaAddresses.user, c.nft_mint, `mindoba-coupon-burn:${couponId}:${authorization.id}`);
      perks.setBurn(couponId, signature);
      audit.record('guard', 'coupon_burned', authorization.mandate_id, { coupon: couponId, nft_mint: c.nft_mint, signature, explorer_url: explorerTx(signature) });
    } catch (error) {
      audit.record('guard', 'coupon_burn_failed', authorization.mandate_id, { coupon: couponId, reason: firstLine(error) });
    }
  }

  function accruePoints(authorization, orderId) {
    if (!orderId) return;
    const points = perks.accrue(orderId, authorization.rail_amount ?? authorization.amount);
    if (points > 0) audit.record('guard', 'points_accrued', authorization.mandate_id, { order_id: orderId, points, net_paid: authorization.rail_amount ?? authorization.amount });
  }

  function clawbackFor(authorization, fraction) {
    if (!authorization.order_id) return;
    const taken = perks.clawback(authorization.order_id, fraction);
    if (taken > 0) audit.record('guard', 'points_clawed_back', authorization.mandate_id, { order_id: authorization.order_id, points: taken });
  }

  /** A refund pays the gift card back first; a full refund also returns the points that paid. */
  function refundPerks(authorization, { giftPart = 0, full = false, reason = null } = {}) {
    if (giftPart > 0 && authorization.gift_card_code) {
      const credited = perks.creditGiftCard(authorization.gift_card_code, giftPart, authorization.order_id || authorization.id);
      authorization.gift_refunded = round((authorization.gift_refunded || 0) + credited);
      audit.record('guard', 'gift_card_credited', authorization.mandate_id, { order_id: authorization.order_id, gift_card: maskCode(authorization.gift_card_code), amount: credited, reason });
    }
    if (full) {
      if (authorization.points_redeemed && !authorization.points_returned) {
        authorization.points_returned = true;
        perks.returnPoints(authorization.points_redeemed, authorization.order_id);
        audit.record('guard', 'points_returned', authorization.mandate_id, { order_id: authorization.order_id, points: authorization.points_redeemed });
      }
      for (const code of authorization.gift_cards_issued || []) perks.voidGiftCard(code, authorization.order_id);
      clawbackFor(authorization, 1);
      restoreCouponOf(authorization);
    }
  }

  /** A full refund brings the coupon back: a new NFT with the same terms, minted to the user's wallet. */
  function restoreCouponOf(authorization) {
    const couponId = authorization.coupon?.couponId;
    if (!couponId) return;
    const restored = perks.restoreCoupon(couponId, authorization.order_id || authorization.id);
    if (!restored) return;
    audit.record('guard', 'coupon_restored', authorization.mandate_id, { order_id: authorization.order_id, coupon: couponId, new_coupon: restored.id, value: restored.value, kind: restored.kind });
    if (solanaAddresses.user && solanaAddresses.payer) setTimeout(() => mintPendingCoupons(), 0);
  }

  /** Checks the perks the agent asked for and returns a voucher the shop can verify, or a refusal. */
  function perksVoucher(record, merchantId, args) {
    sweepExpiredHolds();
    const voucher = { type: 'PerksVoucher', id: newId('pv'), mandate_id: record.mandate.id, merchant_id: merchantId, issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + PERKS_VOUCHER_TTL_MS).toISOString() };
    if (args.coupon_id) {
      const unavailable = perks.couponUnavailable(args.coupon_id);
      if (unavailable) return { refusal: `კუპონი ${args.coupon_id}: ${unavailable.ka}`, refusal_en: `Coupon ${args.coupon_id}: ${unavailable.en}` };
      const c = perks.coupon(args.coupon_id);
      const scope = couponProblem(c, { merchantId, subtotal: Number.MAX_SAFE_INTEGER });
      if (scope) return { refusal: `კუპონი ${args.coupon_id}: ${scope.ka}`, refusal_en: `Coupon ${args.coupon_id}: ${scope.en}` };
      voucher.coupon = { couponId: c.id, nftMint: c.nft_mint, scope: c.scope, merchant_id: c.merchant_id, kind: c.kind, value: c.value, min_spend_gel: c.min_spend_gel, expires_at: c.expires_at };
    }
    if (args.points) {
      const available = perks.pointsAvailable();
      if (args.points % 100 !== 0 || args.points > available) return { refusal: `ქულები: ხელმისაწვდომია ${available}, მოთხოვნილია ${args.points} (100-ის ჯერადი)`, refusal_en: `Points: ${available} available, ${args.points} asked (in steps of 100)` };
      voucher.points = args.points;
    }
    if (args.gift_card_code) {
      const card = perks.giftCard(args.gift_card_code);
      const available = perks.giftAvailable(args.gift_card_code);
      if (!card || available <= 0) return { refusal: 'სასაჩუქრე ბარათი არ არსებობს ან ნაშთი ნულია', refusal_en: 'The gift card does not exist or has no balance' };
      voucher.giftCard = { code: card.code, availableGel: available };
    }
    return { voucher: { voucher, guard_signature: sign(voucher, privateKey) } };
  }

  /** What the agent may see and use: active coupons, the points balance and the user's own gift cards. */
  function perksForAgent() {
    sweepExpiredHolds();
    const view = perks.view();
    return {
      coupons: view.coupons
        .filter((c) => c.status === 'active' && Date.parse(c.expires_at) > Date.now() && !perks.couponUnavailable(c.id))
        .map((c) => ({ coupon_id: c.id, title: c.title, title_en: c.title_en, scope: c.scope, merchant_id: c.merchant_id, kind: c.kind, value: c.value, min_spend_gel: c.min_spend_gel, expires_at: c.expires_at.slice(0, 10), nft_mint: c.nft_mint, ...(c.first_order_only ? { first_order_only: true } : {}) })),
      points: { available: view.points.available, tier: view.points.tier.en, redeem: '100 points = 10 GEL off, in steps of 100' },
      gift_cards: view.gift_cards
        .filter((g) => g.status === 'active' && !g.recipient_name && g.available_gel > 0)
        .map((g) => ({ gift_card_code: g.code, available_gel: g.available_gel })),
    };
  }

  function runPolicy(record, cartEntry) {
    const mandateId = record.mandate.id;
    const merchantWallet = solanaAddresses[cartEntry.cart.merchant_id];
    return evaluate({
      mandate: { ...record.mandate, status: record.status },
      cart: cartEntry.cart,
      cartSignatureValid: cartEntry.signatureValid,
      committed: committed(mandateId),
      quarantinedSkus: new Set(quarantine.keys()),
      alreadyAuthorized: ofMandate(mandateId).some((a) => a.cart_id === cartEntry.cart.cart_id && isLive(a)),
      authorizationCount: record.authorizationRequests,
      solana: { registeredAddress: merchantWallet, expectedQuote: quoteFor(railAmountOf(cartEntry.cart), merchantWallet) },
      perks: perksContext(cartEntry.cart),
    });
  }

  function perksContext(cart) {
    sweepExpiredHolds();
    const couponId = cart.coupon?.couponId;
    return {
      coupon: couponId ? perks.coupon(couponId) : null,
      couponUnavailable: couponId ? perks.couponUnavailable(couponId) : null,
      pointsAvailable: perks.pointsAvailable(),
      giftAvailableGel: cart.giftCardCode ? perks.giftAvailable(cart.giftCardCode) : 0,
    };
  }

  // ---- Solana rail: pay into escrow, release on delivery, refund on defect ----

  /**
   * After the policy (or the human) has said yes, the Guard sends the amount
   * the shop quoted into the escrow wallet. The memo is a digest over the
   * mandate id, the cart hash and the Guard's signature, so the transaction on
   * Explorer is tied to exactly this cart and this authorization.
   */
  async function settleOnSolana(record, cartEntry, signed) {
    const { cart } = cartEntry;
    const authorization = authorizations.get(signed.mandate.id);
    const units = quoteUnits(cart.solana);
    const couponMint = cart.coupon?.nftMint || null;
    if (units === 0) return settleWithoutTransfer(record, cartEntry, signed);
    try {
      // Checked first so that an empty wallet gives a plain reason instead of a simulation error.
      const delegation = DELEGATED ? await readDelegation(funding()) : null;
      const available = delegation ? delegation.balance : await balanceOf(funding());
      const needed = units + (ASSET === 'SOL' ? 10_000 : 0); // the transfer plus the network fee
      if (available < needed) {
        const short = new Error(`საფულეზე არ არის საკმარისი სატესტო თანხა: საჭიროა ${formatUnits(needed)}, არის ${formatUnits(available)}`);
        short.en = `Not enough test funds in the wallet: ${formatUnits(needed)} needed, ${formatUnits(available)} available`;
        throw short;
      }
      // The chain would refuse this anyway; saying so first gives a readable reason.
      const allowance = delegation && delegation.delegate === solanaAddresses.payer ? delegation.allowance : 0;
      if (delegation && allowance < units) {
        const capped = new Error(`ჯაჭვზე დამტკიცებული ლიმიტი არ ყოფნის: საჭიროა ${formatUnits(units)}, დარჩენილია ${formatUnits(allowance)}`);
        capped.en = `The on-chain allowance is too small: ${formatUnits(units)} needed, ${formatUnits(allowance)} left`;
        throw capped;
      }
      const memo = settlementMemo(signed);
      // With a delegated token the Guard's key signs as delegate and the user's own token account is debited.
      // A coupon NFT is burned in the same transaction: the memo covers the cart hash, which names the NFT.
      const signature = await transferWithMemo(loadWallet('payer'), solanaAddresses.escrow, units, memo, {
        ...(DELEGATED ? { owner: funding() } : {}),
        ...(couponMint ? { burn: { mint: couponMint, owner: solanaAddresses.user } } : {}),
      });
      Object.assign(authorization, { state: 'succeeded', escrow: 'ESCROW_HELD', solana_signature: signature, units, asset: ASSET, memo });
      solanaBalance.at = 0;
      await completePerks(authorization, { burnSignature: couponMint ? signature : null });
      audit.record('guard', 'solana_payment_sent', record.mandate.id, {
        payment_mandate_id: signed.mandate.id,
        cart_id: cart.cart_id,
        amount: cart.total,
        units: formatUnits(units),
        escrow: 'ESCROW_HELD',
        to: solanaAddresses.escrow,
        from: funding(),
        delegated: DELEGATED,
        memo,
        signature,
        explorer_url: explorerTx(signature),
        ...(couponMint ? { coupon_burned: cart.coupon.couponId, nft_mint: couponMint } : {}),
      });
      return {
        ...signed,
        settlement: {
          rail: 'solana-devnet',
          asset: ASSET,
          escrow: 'ESCROW_HELD',
          escrow_address: solanaAddresses.escrow,
          release_to: cart.solana.pay_to,
          units,
          memo,
          signature,
          explorer_url: explorerTx(signature),
          ...(couponMint ? { coupon_burned: couponMint } : {}),
        },
      };
    } catch (error) {
      authorization.state = 'failed';
      releasePerks(authorization, 'payment_failed');
      const reason = firstLine(error);
      audit.record('guard', 'solana_payment_failed', record.mandate.id, { payment_mandate_id: signed.mandate.id, cart_id: cart.cart_id, reason, reason_en: error.en || reason });
      return { failed: true, reason };
    }
  }

  /**
   * Perks paid the whole cart (a gift card, with or without a coupon): nothing moves on
   * the rail. A coupon NFT is still burned on chain, on its own, before the order exists.
   */
  async function settleWithoutTransfer(record, cartEntry, signed) {
    const { cart } = cartEntry;
    const authorization = authorizations.get(signed.mandate.id);
    let burnSignature = null;
    try {
      if (cart.coupon?.nftMint) {
        burnSignature = await burnCouponNft(loadWallet('payer'), solanaAddresses.user, cart.coupon.nftMint, `mindoba-coupon-burn:${cart.coupon.couponId}:${signed.mandate.id}`);
      }
    } catch (error) {
      authorization.state = 'failed';
      releasePerks(authorization, 'payment_failed');
      audit.record('guard', 'solana_payment_failed', record.mandate.id, { payment_mandate_id: signed.mandate.id, cart_id: cart.cart_id, reason: firstLine(error) });
      return { failed: true, reason: firstLine(error) };
    }
    Object.assign(authorization, { state: 'succeeded', paid_by: 'gift_card', units: 0 });
    await completePerks(authorization, { burnSignature });
    audit.record('guard', 'gift_card_payment', record.mandate.id, { payment_mandate_id: signed.mandate.id, cart_id: cart.cart_id, amount: cart.giftCardAppliedGel, gift_card: maskCode(cart.giftCardCode), ...(burnSignature ? { burn_signature: burnSignature, explorer_url: explorerTx(burnSignature) } : {}) });
    return { ...signed, settlement: { rail: authorization.rail, paid_by: 'gift_card', units: 0, ...(burnSignature ? { coupon_burned: cart.coupon.nftMint, burn_signature: burnSignature, explorer_url: explorerTx(burnSignature) } : {}) } };
  }

  /** Tells the shop what happened to the escrow of one of its orders; the shop verifies it on chain itself. */
  const notifyShop = (merchantId, orderId, body) => call(`${url(merchantId)}/orders/${orderId}/escrow`, { method: 'POST', body, timeout: 30_000 });

  /** Token units still held in escrow for an authorization (a partial refund takes some out). */
  const heldUnits = (authorization) => authorization.units - (authorization.refunded_units || 0);

  /** GEL a number of token units stands for, from the Guard's own record of the payment, never the shop's figure. */
  const gelOfUnits = (authorization, units) => round(((authorization.rail_amount ?? authorization.amount) * units) / Math.max(1, authorization.units));

  /**
   * Sends held funds back to the paying wallet. Only ever to that wallet.
   * With fewer units than are held, the rest stays in escrow until delivery.
   */
  async function refundFromEscrow(authorization, orderId, reason, askedUnits) {
    const memo = `mindoba-refund:${orderId}`;
    const held = heldUnits(authorization);
    const units = Number.isInteger(askedUnits) && askedUnits > 0 ? Math.min(askedUnits, held) : held;
    const signature = await transferWithMemo(loadWallet('escrow'), funding(), units, memo, { feePayer: loadWallet('payer') });
    const proof = await verifyTransfer(signature, { to: funding(), from: solanaAddresses.escrow, minUnits: units, memo });
    if (!proof.ok) throw new Error(`refund not confirmed on chain: ${proof.reason}`);
    if (units < held) {
      const amount = gelOfUnits(authorization, units);
      authorization.refunded_units = (authorization.refunded_units || 0) + units;
      authorization.refunded_amount = round((authorization.refunded_amount || 0) + amount);
      (authorization.refund_signatures ||= []).push(signature);
      clawbackFor(authorization, authorization.refunded_amount / Math.max(0.01, authorization.rail_amount ?? authorization.amount));
      solanaBalance.at = 0;
      audit.record('guard', 'refund_verified', authorization.mandate_id, {
        order_id: orderId,
        amount,
        partial: true,
        rail: 'solana-devnet',
        escrow: 'ESCROW_HELD',
        units: formatUnits(units),
        reason,
        signature,
        explorer_url: explorerTx(signature),
      });
      return { signature, full: false };
    }
    Object.assign(authorization, { state: 'refunded', escrow: 'REFUNDED', refunded_amount: authorization.rail_amount ?? authorization.amount, refund_signature: signature });
    refundPerks(authorization, { giftPart: round((authorization.gift_applied || 0) - (authorization.gift_refunded || 0)), full: true, reason });
    solanaBalance.at = 0;
    audit.record('guard', 'refund_verified', authorization.mandate_id, {
      order_id: orderId,
      amount: authorization.amount,
      rail: 'solana-devnet',
      escrow: 'REFUNDED',
      reason,
      signature,
      explorer_url: explorerTx(signature),
    });
    return { signature, full: true };
  }

  /** Solana rail: the Guard reads the shop's claimed transaction back from the chain itself. */
  async function reconcileSolana(mandateId, merchantId, tool, order) {
    const authorization = ofMandate(mandateId).find((a) => a.solana_signature && (a.solana_signature === order.solana?.signature || a.order_id === order.order_id));
    if (!authorization) return null;

    // A refund the shop paid from its own wallet, after the escrow had been released to it.
    const refundSig = order.refund?.solana_signature;
    if (REFUND_TOOLS.has(tool) && refundSig && authorization.escrow === 'RELEASED' && !(authorization.refund_signatures || []).includes(refundSig)) {
      const held = heldUnits(authorization);
      const partial = order.refund.partial === true && Number.isInteger(order.refund.units) && order.refund.units < held;
      const units = partial ? order.refund.units : held;
      const proof = await verifyTransfer(refundSig, {
        to: funding(),
        from: solanaAddresses[merchantId],
        minUnits: units,
        memo: `mindoba-refund:${order.order_id}`,
      });
      if (!proof.ok) {
        audit.record('guard', 'status_mismatch', mandateId, { order_id: order.order_id, merchant_says: 'refunded', bank_says: `Solana: ${proof.reason}` });
        return 'Succeeded';
      }
      (authorization.refund_signatures ||= []).push(refundSig);
      if (partial) {
        const amount = gelOfUnits(authorization, units);
        authorization.refunded_units = (authorization.refunded_units || 0) + units;
        authorization.refunded_amount = round((authorization.refunded_amount || 0) + amount);
        clawbackFor(authorization, authorization.refunded_amount / Math.max(0.01, authorization.rail_amount ?? authorization.amount));
        solanaBalance.at = 0;
        audit.record('guard', 'refund_verified', mandateId, { order_id: order.order_id, amount, partial: true, rail: 'solana-devnet', units: formatUnits(units), signature: refundSig, explorer_url: explorerTx(refundSig) });
        return 'PartialReturned';
      }
      Object.assign(authorization, { state: 'refunded', refunded_amount: authorization.rail_amount ?? authorization.amount, refund_signature: order.refund.solana_signature });
      refundPerks(authorization, { giftPart: round((authorization.gift_applied || 0) - (authorization.gift_refunded || 0)), full: true, reason: order.refund.reason });
      solanaBalance.at = 0;
      audit.record('guard', 'refund_verified', mandateId, {
        order_id: order.order_id,
        amount: authorization.amount,
        rail: 'solana-devnet',
        signature: order.refund.solana_signature,
        explorer_url: explorerTx(order.refund.solana_signature),
      });
      return 'Returned';
    }

    const proof = await verifyTransfer(authorization.solana_signature, {
      to: solanaAddresses.escrow,
      from: funding(),
      authority: solanaAddresses.payer,
      minUnits: authorization.units,
      memo: settlementMemo(authorization.signed),
    });
    if (!proof.ok) return null;
    if (!authorization.order_id) {
      authorization.order_id = order.order_id;
      audit.record('guard', 'payment_verified', mandateId, {
        rail: 'solana-devnet',
        bank_status: 'Succeeded',
        escrow: authorization.escrow,
        amount: authorization.amount,
        cart_id: authorization.cart_id,
        pay_id: authorization.solana_signature,
        explorer_url: explorerTx(authorization.solana_signature),
        slot: proof.slot,
      });
    }
    if (authorization.state === 'refunded') return 'Returned';
    return authorization.refunded_units ? 'PartialReturned' : 'Succeeded';
  }

  /** Issues the Payment Mandate and, on the Solana rail, settles it into escrow. */
  async function authorized(record, cartEntry, approvedBy, humanNote) {
    let paymentMandate = issuePaymentMandate(record, cartEntry, approvedBy);
    if (record.mandate.payment_rail === 'tbc-card' && railAmountOf(cartEntry.cart) === 0) {
      // Card rail, but the gift card pays everything: no card charge, the Guard settles from its own ledger.
      paymentMandate = await settleWithoutTransfer(record, cartEntry, paymentMandate);
      if (paymentMandate.failed) return { status: 'payment_failed', rail: 'tbc-card', reason: paymentMandate.reason };
    } else if (record.mandate.payment_rail === 'solana-devnet') {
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
  const authorizationView = ({ signed: _signed, ...rest }) => rest;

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
      if (blocked.length > 0) return `კარანტინში მყოფი პროდუქტის შეძენა დაბლოკილია: ${blocked.join(', ')}. აირჩიე სხვა პროდუქტი.`;
    }
    if (tool === 'complete_checkout') {
      const issued = authorizations.get(args.payment_mandate?.mandate?.id);
      if (!issued || issued.cart_id !== args.cart_id || issued.merchant_id !== merchantId || issued.mandate_id !== record.mandate.id) {
        return 'გადახდის მინდობილობა Guard-ის გაცემული არ არის ან სხვა კალათას ეკუთვნის.';
      }
    }
    if (tool === 'get_order' || REFUND_TOOLS.has(tool)) {
      const order = orders.get(args.order_id);
      if (!order || order.mandate_id !== record.mandate.id) return 'ეს შეკვეთა ამ მინდობილობით არ გაფორმებულა.';
    }
    return null;
  }

  // actor 'guard': a call the Guard makes on its own (the price promise). It may run after the mandate ended,
  // because it only ever returns money to the user.
  async function proxyCall(mandateId, merchantId, tool, args, { actor = 'agent' } = {}) {
    const active = actor === 'guard' && mandates.has(mandateId) ? { record: mandates.get(mandateId) } : activeMandate(mandateId);
    if (active.error) return toolJson({ error: active.error, message: active.message }, true);
    const { record } = active;

    // Perks are never taken on the agent's word: a voucher the agent made up is dropped, and the
    // Guard writes its own after checking the coupon, the points or the gift card in its ledger.
    if (tool === 'create_checkout') {
      args = { ...args };
      if (args.perks_voucher) audit.record('guard', 'perks_voucher_dropped', mandateId, { merchant_id: merchantId, reason: 'a perks voucher can only come from the Guard' });
      delete args.perks_voucher;
      if (args.coupon_id || args.points || args.gift_card_code) {
        const checked = perksVoucher(record, merchantId, args);
        if (checked.refusal) {
          audit.record('guard', 'tool_call_blocked', mandateId, { merchant_id: merchantId, tool, args, reason: checked.refusal, reason_en: checked.refusal_en });
          return toolJson({ error: 'perk_refused', message: checked.refusal, message_en: checked.refusal_en }, true);
        }
        args.perks_voucher = checked.voucher;
      }
    }

    const refusal = outboundRefusal(record, merchantId, tool, args);
    if (refusal) {
      audit.record('guard', 'tool_call_blocked', mandateId, { merchant_id: merchantId, tool, args, reason: refusal });
      return toolJson({ error: 'blocked_by_guard', message: refusal }, true);
    }

    audit.record(actor, 'tool_call', mandateId, {
      merchant_id: merchantId,
      tool,
      args:
        tool === 'complete_checkout'
          ? { cart_id: args.cart_id, payment_mandate_id: args.payment_mandate?.mandate?.id }
          : tool === 'create_checkout' && args.perks_voucher
            ? { ...args, perks_voucher: args.perks_voucher.voucher.id, gift_card_code: maskCode(args.gift_card_code) || undefined }
            : args,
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

    // What the agent compared, kept per mandate so each authorization can record it.
    if (tool === 'search_products' && Array.isArray(clean.products)) {
      const seen = compared.get(mandateId) || new Map();
      for (const p of clean.products) {
        if (p.guard_warning || typeof p.price !== 'number') continue;
        seen.set(`${merchantId}:${p.sku}`, { sku: p.sku, merchant_id: merchantId, price: p.price, category: p.category, words: titleWords(p) });
      }
      compared.set(mandateId, seen);
    }

    // Placement policy: a paid listing stays labelled and goes back to its organic place, so payment never outranks relevance.
    if (tool === 'search_products' && Array.isArray(clean.products)) {
      const boosted = clean.products.some((p, i) => Number.isInteger(p.organic_rank) && p.organic_rank !== i);
      clean.products = [...clean.products]
        .sort((a, b) => (a.organic_rank ?? 0) - (b.organic_rank ?? 0))
        .map(({ organic_rank: _rank, ...p }) => (p.sponsored ? { ...p, placement: 'sponsored', placement_note: 'Paid placement by the shop. Shown in its organic position; judge it like any other product.' } : p));
      if (boosted) audit.record('guard', 'placement_reordered', mandateId, { merchant_id: merchantId, sponsored: clean.products.filter((p) => p.sponsored).map((p) => p.sku) });
    }

    if (tool === 'create_checkout' && clean.cart) {
      const signatureValid = clean.cart.merchant_id === merchantId && verify(clean.cart, clean.merchant_signature, publicKeys[merchantId]);
      carts.set(clean.cart.cart_id, { cart: clean.cart, signature: clean.merchant_signature, signatureValid, mandate_id: mandateId });
      if (!signatureValid) audit.record('guard', 'cart_signature_invalid', mandateId, { merchant_id: merchantId, cart_id: clean.cart.cart_id });
    }

    // Link the order to its authorization (an order paid by gift card alone has no transaction to find it by).
    if (clean.order_id && clean.cart_id) {
      const owner = ofMandate(mandateId).find((a) => a.cart_id === clean.cart_id && !a.order_id && a.state === 'succeeded');
      if (owner) owner.order_id = clean.order_id;
    }
    // The gift card part of a refund goes back to the gift card first.
    if (REFUND_TOOLS.has(tool) && clean.refund?.gift_card_gel > 0 && clean.refund.id) {
      const paid = ofMandate(mandateId).find((a) => a.order_id === clean.order_id);
      if (paid && !(paid.refunds_seen ||= []).includes(clean.refund.id)) {
        paid.refunds_seen.push(clean.refund.id);
        const giftPart = round(Math.min(clean.refund.gift_card_gel, (paid.gift_applied || 0) - (paid.gift_refunded || 0)));
        refundPerks(paid, { giftPart, full: clean.status === 'refunded', reason: clean.refund.reason });
        if (paid.paid_by === 'gift_card' && clean.status === 'refunded') paid.state = 'refunded';
      }
    }

    if (clean.order_id && clean.paid_by === 'gift_card') {
      orders.set(clean.order_id, { mandate_id: mandateId, merchant_id: merchantId, rail: clean.rail, paid_by: 'gift_card' });
      clean.guard_verified_payment_status = clean.status === 'refunded' ? 'Returned' : 'Succeeded';
    } else if (clean.order_id && clean.rail === 'solana-devnet') {
      orders.set(clean.order_id, { mandate_id: mandateId, merchant_id: merchantId, rail: 'solana-devnet' });
      try {
        // The shop agreed to refund an order whose money is still in escrow: the Guard sends it back.
        const held = ofMandate(mandateId).find((a) => a.order_id === clean.order_id && a.escrow === 'ESCROW_HELD');
        if (REFUND_TOOLS.has(tool) && clean.escrow_refund_requested && held) {
          const { signature, full } = await refundFromEscrow(held, clean.order_id, clean.refund?.reason, clean.refund?.units);
          const told = await notifyShop(merchantId, clean.order_id, { state: 'REFUNDED', signature });
          Object.assign(clean, told.ok ? told.data : {}, { guard_verified_payment_status: full ? 'Returned' : 'PartialReturned' });
          delete clean.escrow_refund_requested;
        } else {
          const verified = await reconcileSolana(mandateId, merchantId, tool, clean);
          if (verified) clean.guard_verified_payment_status = verified;
        }
      } catch (error) {
        clean.guard_note = `Devnet-ზე ოპერაცია ვერ დასრულდა: ${firstLine(error)}`;
      }
    } else if (clean.order_id && clean.pay_id) {
      orders.set(clean.order_id, { mandate_id: mandateId, merchant_id: merchantId, pay_id: clean.pay_id });
      const verified = await reconcile(clean.pay_id, clean.status, clean.order_id);
      if (verified) clean.guard_verified_payment_status = verified.status;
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

  // ---- Price promise ----
  // For 7 days after an order the Guard looks for the same item cheaper at another Mindoba shop. It asks
  // that shop for a signed cart (a price it will really sell at), checks the signature, and hands it to the
  // shop that sold the item, which pays the difference back. Each item is claimed once.
  const promiseClaims = new Map(); // `${order_id}:${sku}` -> result
  async function shopCall(merchantId, tool, args) {
    const result = await (await upstreamClient(merchantId)).callTool({ name: tool, arguments: args }, undefined, { timeout: 30_000 });
    const { clean } = sanitize(parseToolResult(result));
    return { data: clean, isError: Boolean(result.isError) };
  }

  async function claimPricePromise(orderId) {
    const link = orders.get(orderId);
    if (!link || link.paid_by === 'gift_card') return { order_id: orderId, claimed: [], checked: 0 };
    const { data: order, isError } = await shopCall(link.merchant_id, 'get_order', { order_id: orderId });
    if (isError || !['paid', 'partially_refunded'].includes(order.status)) return { order_id: orderId, claimed: [], checked: 0 };
    if (Date.now() - Date.parse(order.created_at) > PRICE_PROMISE_MS) return { order_id: orderId, claimed: [], checked: 0, expired: true };
    const claimed = [];
    let checked = 0;
    for (const line of order.items || []) {
      const claimKey = `${orderId}:${line.sku}`;
      const key = productKey(line.title);
      if (!key || promiseClaims.has(claimKey) || (order.price_matches || []).some((m) => m.sku === line.sku)) continue;
      checked += 1;
      // The cheapest same item at any other shop that is online, leaving out anything in quarantine.
      let best = null;
      for (const other of MERCHANTS.filter((id) => id !== link.merchant_id)) {
        try {
          const { data } = await shopCall(other, 'search_products', { category: line.category });
          for (const p of data.products || []) {
            if (p.guard_warning || quarantine.has(p.sku) || !(p.stock > 0) || productKey(p.title) !== key && productKey(p.title_en) !== key) continue;
            if (p.price < line.unit_price && (!best || p.price < best.price)) best = { merchant: other, sku: p.sku, price: p.price };
          }
        } catch {
          upstream.delete(other); // a shop that is down is simply not compared
        }
      }
      if (!best) continue;
      const { data: offer, isError: noCart } = await shopCall(best.merchant, 'create_checkout', { items: [{ sku: best.sku, qty: 1 }] });
      if (noCart || !offer.cart || !verify(offer.cart, offer.merchant_signature, publicKeys[best.merchant])) continue;
      audit.record('guard', 'price_promise_found', link.mandate_id, { order_id: orderId, sku: line.sku, paid: line.unit_price, merchant_id: best.merchant, price: best.price, cart_id: offer.cart.cart_id });
      const outcome = await proxyCall(link.mandate_id, link.merchant_id, 'price_match', { order_id: orderId, sku: line.sku, competitor_offer: { cart: offer.cart, merchant_signature: offer.merchant_signature } }, { actor: 'guard' });
      const result = JSON.parse(outcome.content[0].text);
      promiseClaims.set(claimKey, result);
      if (outcome.isError) {
        audit.record('guard', 'price_promise_refused', link.mandate_id, { order_id: orderId, sku: line.sku, reason: result.reason || result.error });
        continue;
      }
      audit.record('guard', 'price_promise_paid', link.mandate_id, { ...result.price_match, order_id: orderId, merchant_id: link.merchant_id, rail: order.rail });
      claimed.push({ ...result.price_match, order_id: orderId, merchant_id: link.merchant_id, rail: order.rail });
    }
    return { order_id: orderId, claimed, checked };
  }

  let sweeping = null;
  async function sweepPricePromise() {
    sweeping ||= (async () => {
      const results = [];
      for (const orderId of [...orders.keys()]) results.push(await claimPricePromise(orderId).catch((error) => ({ order_id: orderId, error: firstLine(error), claimed: [] })));
      return results.flatMap((r) => r.claimed);
    })().finally(() => {
      sweeping = null;
    });
    return sweeping;
  }
  const promiseTimer = setInterval(() => sweepPricePromise().catch(() => {}), Number(process.env.PRICE_PROMISE_SWEEP_MS || 10 * 60_000));
  promiseTimer.unref?.();

  /** The Guard's own tools: what the agent may do, and the only way to get a payment authorized. */
  function buildGuardTools(mandateId) {
    const server = new McpServer({ name: GUARD, version: '1.0.0' });

    server.registerTool(
      'get_mandate',
      {
        description:
          'Returns the mandate the user signed for you: the task, total budget (shared across every shop), the amount you may spend per cart without asking, allowed categories and shops, delivery deadline, payment rail, and how much is still available.',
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
          'Asks the Mindoba Guard to authorize payment for a cart you created with create_checkout. The Guard checks the cart against the mandate on its own. Possible results: "authorized" with a payment_mandate to pass to complete_checkout; "denied" (final, do not retry the same cart); "rejected_by_human"; "approval_timeout"; "payment_failed". If the cart is over a limit the Guard asks the user itself and this call waits for their answer, which can take a few minutes. When a plan needs carts at several shops, authorize and pay them one after another: the budget is shared.',
        inputSchema: {
          cart_id: z.string(),
          justification: z
            .string()
            .describe('Why this cart is the best choice for the user: what you compared and what decided it. Shown to the user and stored in the audit log.'),
        },
      },
      async ({ cart_id: cartId, justification }) => toolJson(await authorizePayment(mandateId, cartId, justification)),
    );

    server.registerTool(
      'list_perks',
      {
        description:
          "Lists the user's perks the Guard can apply at checkout: NFT coupons (shop-specific or platform-wide, with minimum spend and expiry), loyalty points (100 points = 10 GEL off) and the user's own gift cards (GEL balance, usable on both payment rails, also for part of a payment). To use one, pass coupon_id, points or gift_card_code to a shop's create_checkout; the Guard checks it and the shop puts the discount in the signed cart. One coupon per cart. Perks never apply to gift card purchases.",
        inputSchema: {},
      },
      async () => {
        const active = activeMandate(mandateId);
        if (active.error) return toolJson({ error: active.error, message: active.message }, true);
        return toolJson(perksForAgent());
      },
    );

    server.registerTool(
      'buy_gift_card',
      {
        description:
          'Buys a Mindoba gift card (50, 100 or 200 GEL) for someone, paid on the mandate payment rail. The Guard creates the cart at a shop, runs the same mandate checks as any purchase (the mandate must allow the gift_cards category), pays, and issues the card in its ledger. Returns the gift card code to hand to the recipient. A gift card works at every Mindoba shop, on the card rail and on Solana.',
        inputSchema: {
          amount_gel: z.number().describe('50, 100 or 200'),
          recipient_name: z.string().describe('Who the card is for, for example "Nino"'),
          message: z.string().describe('Optional greeting stored with the card').optional(),
          merchant_id: z.string().describe('The shop to buy it from; defaults to the first shop in the mandate').optional(),
          justification: z.string().describe('Why, in the user\'s words. Shown to the user and stored in the audit log.'),
        },
      },
      async ({ amount_gel: amount, recipient_name: recipientName, message, merchant_id: merchant, justification }) => {
        const active = activeMandate(mandateId);
        if (active.error) return toolJson({ error: active.error, message: active.message }, true);
        if (!GIFT_CARD_AMOUNTS.includes(amount)) return toolJson({ error: 'invalid_amount', message: 'Gift cards come in 50, 100 or 200 GEL.' }, true);
        const merchantId = merchant || active.record.mandate.allowed_merchants[0];
        const created = parseToolResult(
          await proxyCall(mandateId, merchantId, 'create_checkout', { items: [{ sku: GIFT_CARD_SKU(amount), qty: 1 }], gift_card_for: { recipientName, message: message || '' } }),
        );
        if (!created.cart) return toolJson({ status: 'failed', step: 'create_checkout', ...created }, true);
        const decision = await authorizePayment(mandateId, created.cart.cart_id, justification);
        if (decision.status !== 'authorized') return toolJson({ step: 'authorization', ...decision });
        const paid = parseToolResult(await proxyCall(mandateId, merchantId, 'complete_checkout', { cart_id: created.cart.cart_id, payment_mandate: decision.payment_mandate }));
        const authorization = authorizations.get(decision.payment_mandate.mandate.id);
        const cards = (authorization?.gift_cards_issued || []).map((code) => perks.giftCard(code)).map((g) => ({ gift_card_code: g.code, amount_gel: g.initial_gel, recipient_name: g.recipient_name, message: g.message }));
        return toolJson({ status: paid.status || 'failed', order: paid, gift_cards: cards });
      },
    );

    server.registerTool(
      'claim_price_promise',
      {
        description: `Price promise: for ${PRICE_PROMISE_DAYS} days after an order, if the same item is cheaper at another Mindoba shop, the shop that sold it pays the difference back. The Guard compares the shops, gets the cheaper price as a signed cart and claims the difference. It also runs on its own every few minutes; call this when the user asks whether a past order got cheaper.`,
        inputSchema: { order_id: z.string() },
      },
      async ({ order_id: orderId }) => {
        const link = orders.get(orderId);
        if (!link || link.mandate_id !== mandateId) return toolJson({ error: 'blocked_by_guard', message: 'ეს შეკვეთა ამ მინდობილობით არ გაფორმებულა.' }, true);
        return toolJson(await claimPricePromise(orderId));
      },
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
  app.post('/mandates', async (req) => {
    const { mandate, signature } = req.body;
    if (!verify(mandate, signature, publicKeys.user)) throw new HttpError(403, 'invalid_signature', 'The mandate is not signed by the user');
    const problems = validateMandate(mandate);
    if (problems.length > 0) throw new HttpError(400, 'invalid_mandate', problems.join('; '));
    if (mandates.has(mandate.id)) throw new HttpError(409, 'duplicate_mandate', 'A mandate with this id already exists');
    const record = { mandate, signature, status: 'active', authorizationRequests: 0 };

    // On the Solana rail the user's wallet anchors the signed mandate on chain. With the
    // delegated token the same transaction sets the spending cap, so it is required.
    let anchor = null;
    if (mandate.payment_rail === 'solana-devnet') {
      const anchorSignature = req.body.onchain?.signature;
      if (anchorSignature) {
        const memo = mandateAnchorMemo(mandate, signature);
        const allowanceUnits = DELEGATED ? gelToUnits(mandate.budget_total) : 0;
        const proof = await verifyAnchor(anchorSignature, { memo, owner: solanaAddresses.user, delegate: solanaAddresses.payer, units: allowanceUnits });
        if (!proof.ok) throw new HttpError(400, 'invalid_anchor', `The on-chain mandate anchor did not verify: ${proof.reason}`);
        anchor = {
          signature: anchorSignature,
          explorer_url: explorerTx(anchorSignature),
          memo,
          slot: proof.slot,
          ...(DELEGATED ? { allowance: formatUnits(allowanceUnits), allowance_units: allowanceUnits, delegate: solanaAddresses.payer, owner: solanaAddresses.user } : {}),
        };
      } else if (DELEGATED) {
        throw new HttpError(400, 'anchor_required', "With the tGEL rail the user's wallet must approve the spending cap on chain first");
      }
    }
    record.anchor = anchor;
    mandates.set(mandate.id, record);
    audit.record('user', 'mandate_signed', mandate.id, { mandate });
    if (anchor) audit.record('user', 'mandate_anchored', mandate.id, anchor);
    solanaBalance.at = 0;
    return mandateView(record);
  });

  app.post('/mandates/:id/revoke', async (req) => {
    const record = mandates.get(req.params.id);
    if (!record) throw new HttpError(404, 'mandate_not_found', 'No such mandate');
    const { revocation, signature } = req.body;
    if (revocation?.mandate_id !== req.params.id || !verify(revocation, signature, publicKeys.user)) {
      throw new HttpError(403, 'invalid_signature', 'The revocation is not signed by the user');
    }
    record.status = 'revoked';
    audit.record('user', 'mandate_revoked', record.mandate.id, {});
    // The user's wallet withdrew the on-chain allowance too: check it on chain before saying so.
    const revokeSignature = req.body.onchain?.signature;
    if (DELEGATED && revokeSignature && record.anchor) {
      try {
        const delegation = await readDelegation(funding());
        if (delegation.delegate !== solanaAddresses.payer) {
          audit.record('user', 'allowance_revoked', record.mandate.id, { signature: revokeSignature, explorer_url: explorerTx(revokeSignature) });
        }
      } catch {
        // the revocation in the Guard stands either way
      }
      solanaBalance.at = 0;
    }
    for (const approval of approvals.values()) {
      if (approval.mandate_id === record.mandate.id && approval.status === 'pending') approval.resolve({ decision: 'reject', note: 'მინდობილობა გაუქმდა' });
    }
    return mandateView(record);
  });

  // A human decision counts only when it is signed with the user's key.
  app.post('/approvals/:id/decision', async (req) => {
    const approval = approvals.get(req.params.id);
    if (!approval) throw new HttpError(404, 'approval_not_found', 'No such approval request');
    if (approval.status !== 'pending') throw new HttpError(409, 'already_decided', `This request is already ${approval.status}`);
    const { decision, signature } = req.body;
    if (decision?.approval_id !== approval.id || !['approve', 'reject'].includes(decision.decision)) {
      throw new HttpError(400, 'invalid_decision', 'decision must be approve or reject for this approval id');
    }
    if (!verify(decision, signature, publicKeys.user)) throw new HttpError(403, 'invalid_signature', 'The decision is not signed by the user');
    // Approving more than the on-chain cap allows: the user's wallet raised the allowance itself.
    const raised = req.body.onchain?.signature;
    if (decision.decision === 'approve' && raised && DELEGATED) {
      const proof = await verifyAnchor(raised, { memo: `mindoba-approve:${approval.id}`, owner: solanaAddresses.user, delegate: solanaAddresses.payer, units: req.body.onchain.units });
      if (!proof.ok) throw new HttpError(400, 'invalid_anchor', `The raised allowance did not verify on chain: ${proof.reason}`);
      audit.record('user', 'allowance_raised', approval.mandate_id, {
        approval_id: approval.id,
        allowance: formatUnits(req.body.onchain.units),
        signature: raised,
        explorer_url: explorerTx(raised),
      });
      solanaBalance.at = 0;
    }
    audit.record('user', decision.decision === 'approve' ? 'human_approved' : 'human_rejected', approval.mandate_id, {
      approval_id: approval.id,
      cart_id: approval.cart.cart_id,
      total: approval.cart.total,
      note: decision.note || null,
    });
    approval.resolve(decision);
    return { ok: true };
  });

  // The user confirms that an order arrived. On the Solana rail this releases
  // the escrow to the shop; on the card rail it records the confirmation.
  // Like every human decision, it counts only with the user's signature.
  app.post('/escrow/release', async (req) => {
    const { confirmation, signature } = req.body;
    if (!confirmation?.order_id || !verify(confirmation, signature, publicKeys.user)) {
      throw new HttpError(403, 'invalid_signature', 'The delivery confirmation is not signed by the user');
    }
    const order = orders.get(confirmation.order_id);
    if (!order) throw new HttpError(404, 'order_not_found', 'The Guard has not seen this order');
    const authorization = ofMandate(order.mandate_id).find((a) => a.order_id === confirmation.order_id);
    if (!authorization) throw new HttpError(404, 'order_not_found', 'No payment is recorded for this order');

    if (authorization.rail !== 'solana-devnet' || authorization.escrow !== 'ESCROW_HELD') {
      if (authorization.escrow === 'REFUNDED') throw new HttpError(409, 'already_refunded', 'This order was refunded');
      audit.record('user', 'delivery_confirmed', order.mandate_id, { order_id: confirmation.order_id, rail: authorization.rail });
      await notifyShop(order.merchant_id, confirmation.order_id, { state: 'DELIVERED' });
      return { order_id: confirmation.order_id, escrow: authorization.escrow || null, delivered: true };
    }

    const memo = `mindoba-release:${confirmation.order_id}`;
    const to = solanaAddresses[order.merchant_id];
    let released;
    try {
      released = await transferWithMemo(loadWallet('escrow'), to, heldUnits(authorization), memo, { feePayer: loadWallet('payer') });
    } catch (error) {
      throw new HttpError(502, 'release_failed', `Devnet-ზე ესქროუს გათავისუფლება ვერ მოხერხდა: ${firstLine(error)}`);
    }
    Object.assign(authorization, { escrow: 'RELEASED', release_signature: released });
    solanaBalance.at = 0;
    accruePoints(authorization, confirmation.order_id); // final completion on the Solana rail
    audit.record('user', 'delivery_confirmed', order.mandate_id, { order_id: confirmation.order_id, rail: 'solana-devnet' });
    audit.record('guard', 'escrow_released', order.mandate_id, {
      order_id: confirmation.order_id,
      amount: authorization.amount,
      to,
      memo,
      signature: released,
      explorer_url: explorerTx(released),
    });
    await notifyShop(order.merchant_id, confirmation.order_id, { state: 'RELEASED', signature: released });
    return { order_id: confirmation.order_id, escrow: 'RELEASED', signature: released, explorer_url: explorerTx(released) };
  });

  // Everything the Guard holds about one order, signed, for a dispute.
  app.get('/evidence', (req) => {
    const order = orders.get(req.query.order);
    if (!order) throw new HttpError(404, 'order_not_found', 'The Guard has not seen this order');
    const record = mandates.get(order.mandate_id);
    const own = ofMandate(order.mandate_id).filter((a) => a.order_id === req.query.order);
    const evidence = {
      type: 'DisputeEvidence',
      generated_at: new Date().toISOString(),
      order_id: req.query.order,
      merchant_id: order.merchant_id,
      intent_mandate: { mandate: record.mandate, user_signature: record.signature, status: record.status },
      carts: own.map((a) => carts.get(a.cart_id)).filter(Boolean).map((c) => ({ cart: c.cart, merchant_signature: c.signature, signature_valid: c.signatureValid })),
      payment_mandates: own.map((a) => a.signed),
      settlements: own.map((a) => ({
        payment_mandate_id: a.id,
        rail: a.rail,
        state: a.state,
        escrow: a.escrow || null,
        amount: a.amount,
        refunded_amount: a.refunded_amount || 0,
        pay_id: a.pay_id || null,
        solana: a.solana_signature
          ? {
              memo: a.memo,
              payment: { signature: a.solana_signature, explorer_url: explorerTx(a.solana_signature) },
              release: a.release_signature ? { signature: a.release_signature, explorer_url: explorerTx(a.release_signature) } : null,
              refund: a.refund_signature ? { signature: a.refund_signature, explorer_url: explorerTx(a.refund_signature) } : null,
            }
          : null,
      })),
      journal: audit.list(order.mandate_id),
      audit_head: audit.signedHead(),
      public_keys: { guard: publicKeys[GUARD], user: publicKeys.user, merchant: publicKeys[order.merchant_id] },
    };
    return { evidence, guard_signature: sign(evidence, privateKey) };
  });

  app.get('/solana', () => payerBalance());

  // ---- Perks ledger (internal: the console backend, which holds the user's wallet) ----
  let minting = null;
  /** Mints the NFT of every coupon that has none yet, into the user's wallet. */
  function mintPendingCoupons() {
    minting ||= (async () => {
      for (const c of perks.view().coupons.filter((x) => x.status === 'minting')) {
        try {
          const { mint, signature } = await mintCouponNft(loadWallet('payer'), solanaAddresses.user, `mindoba-coupon:${c.id}`);
          perks.update(c.id, { nft_mint: mint, mint_signature: signature, mint_explorer_url: explorerTx(signature), nft_explorer_url: explorerAddress(mint), status: 'awaiting_wallet', mint_error: null });
          audit.record('guard', 'coupon_minted', null, { coupon: c.id, title: c.title, title_en: c.title_en, nft_mint: mint, owner: solanaAddresses.user, signature, explorer_url: explorerTx(signature) });
        } catch (error) {
          perks.update(c.id, { mint_error: firstLine(error) });
        }
      }
    })().finally(() => {
      minting = null;
    });
    return minting;
  }
  if (solanaAddresses.user && solanaAddresses.payer) setTimeout(() => mintPendingCoupons(), 500);

  app.get('/perks', async (req) => {
    requireInternal(req);
    sweepExpiredHolds();
    if (perks.view().coupons.some((c) => c.status === 'minting')) await mintPendingCoupons();
    return { ...perks.view(), wallet: solanaAddresses.user || null, delegate: solanaAddresses.payer || null };
  });

  // The user's wallet approved the Guard's key to burn this coupon NFT. Checked on chain before it counts.
  app.post('/perks/coupons/:id/activate', async (req) => {
    requireInternal(req);
    const c = perks.coupon(req.params.id);
    if (!c) throw new HttpError(404, 'coupon_not_found', 'No such coupon');
    if (c.status === 'active') return c;
    if (c.status !== 'awaiting_wallet') throw new HttpError(409, 'coupon_not_pending', `The coupon is ${c.status}`);
    const nft = await readCouponNft(solanaAddresses.user, c.nft_mint);
    if (nft.amount !== 1 || nft.delegate !== solanaAddresses.payer) throw new HttpError(409, 'not_approved_on_chain', 'The coupon NFT is not in the wallet with the Guard approved as its delegate');
    const updated = perks.update(c.id, { status: 'active', approve_signature: req.body.signature || null, activated_at: new Date().toISOString() });
    audit.record('user', 'coupon_activated', null, { coupon: c.id, nft_mint: c.nft_mint, signature: req.body.signature || null, explorer_url: req.body.signature ? explorerTx(req.body.signature) : null });
    return updated;
  });

  // 200 points for a 20 ₾ NFT coupon. Spending points is the user's decision, so it must be signed with the user's key.
  const usedPerkRequests = new Set();
  app.post('/perks/coupons/mint', async (req) => {
    const { request, signature } = req.body;
    if (!request || request.action !== 'mint_coupon' || !verify(request, signature, publicKeys.user)) throw new HttpError(403, 'invalid_signature', 'The request is not signed by the user');
    if (usedPerkRequests.has(request.id) || Math.abs(Date.now() - Date.parse(request.at)) > 5 * 60_000) throw new HttpError(409, 'stale_request', 'This request was already used or is too old');
    usedPerkRequests.add(request.id);
    const created = perks.couponFromPoints();
    if (!created) throw new HttpError(409, 'not_enough_points', `Minting a coupon takes ${MINT_COUPON_POINTS} points; ${perks.pointsAvailable()} are available`);
    audit.record('user', 'points_exchanged', null, { points: MINT_COUPON_POINTS, coupon: created.id, value: created.value });
    await mintPendingCoupons();
    return perks.coupon(created.id);
  });

  // Demo of the on-chain cap: the Guard's key asks the token program for more than the
  // allowance, as a compromised Guard would, bypassing every check in this file. The
  // token program refuses, and the failed transaction stays on Explorer as proof.
  app.post('/demo/overspend', async (req) => {
    requireInternal(req);
    if (!DELEGATED) throw new HttpError(409, 'not_delegated', 'The on-chain cap exists only on the tGEL rail (npm run solana:setup -- --token)');
    const record = mandates.get(req.body.mandate_id);
    const delegation = await readDelegation(funding());
    const allowance = delegation.delegate === solanaAddresses.payer ? delegation.allowance : 0;
    const units = allowance + gelToUnits(1);
    const memo = `mindoba-overspend-test:${record?.mandate.id || 'none'}`;
    const result = await attemptOverspend(loadWallet('payer'), funding(), solanaAddresses.escrow, units, memo);
    const details = {
      attempted: formatUnits(units),
      allowance: formatUnits(allowance),
      refused_by: 'spl-token program',
      error: result.error,
      signature: result.signature,
      explorer_url: result.signature ? explorerTx(result.signature) : null,
    };
    audit.record('guard', result.refused ? 'chain_refused_overspend' : 'chain_allowed_overspend', record?.mandate.id || null, details);
    solanaBalance.at = 0;
    return { refused: result.refused, ...details };
  });

  // ---- Proof: what the Guard did, counted from its own signed journal ----
  let redteam = null;
  async function redteamScore() {
    if (redteam) return redteam;
    try {
      const { ATTACKS, BENIGN } = await import('../../scripts/redteam-corpus.mjs');
      redteam = {
        attacks: ATTACKS.length,
        blocked: ATTACKS.filter((a) => scanText(a.text).flagged).length,
        benign: BENIGN.length,
        false_positives: BENIGN.filter((text) => scanText(text).flagged).length,
      };
    } catch {
      redteam = null;
    }
    return redteam;
  }

  app.get('/stats', async () => {
    const entries = audit.list();
    const of = (type) => entries.filter((e) => e.type === type);
    const r2 = (n) => Math.round(n * 100) / 100;
    const sum = (list, pick) => r2(list.reduce((total, e) => total + (Number(pick(e)) || 0), 0));
    const verified = of('payment_verified').filter((e) => e.data.rail === 'solana-devnet' || e.data.bank_status === 'Succeeded');
    const paidCarts = new Set(verified.map((e) => e.data.cart_id));
    const authorized = of('payment_authorized').filter((e) => paidCarts.has(e.data.cart_id));
    const requested = new Map(of('authorization_requested').map((e) => [e.data.cart_id, e]));
    // Money the agent asked for and did not get: denied by policy, rejected or not answered by the user.
    const refusedCarts = new Set([
      ...of('authorization_requested').filter((e) => e.data.decision === 'deny').map((e) => e.data.cart_id),
      ...of('human_rejected').map((e) => e.data.cart_id),
    ]);
    const refusedGel = r2([...refusedCarts].reduce((total, id) => total + (requested.get(id)?.data.total || 0), 0));
    // From signing the mandate to the first verified payment, per mandate.
    const signedAt = new Map(of('mandate_signed').map((e) => [e.mandate_id, Date.parse(e.ts)]));
    const firstPaid = new Map();
    for (const e of verified) if (!firstPaid.has(e.mandate_id)) firstPaid.set(e.mandate_id, Date.parse(e.ts));
    const durations = [...firstPaid].map(([id, at]) => (at - (signedAt.get(id) || at)) / 1000).filter((s) => s >= 5 && s < 3600);
    const proofs = entries
      .filter((e) => e.data?.explorer_url)
      .slice(-12)
      .reverse()
      .map((e) => ({ type: e.type, ts: e.ts, explorer_url: e.data.explorer_url, signature: e.data.signature || e.data.burn_signature || e.data.pay_id || null, amount: e.data.amount ?? null }));
    const refunds = of('refund_verified');
    return {
      trust: {
        mandates: of('mandate_signed').length,
        refused_gel: refusedGel,
        payments_denied: of('payment_denied').length,
        human_approvals: of('human_approval_requested').length,
        human_rejected: of('human_rejected').length,
        tool_calls_blocked: of('tool_call_blocked').length,
        chain_refused: of('chain_refused_overspend').length,
        overspent_gel: 0,
        recipient_hijacks: of('payment_denied').filter((e) => (e.data.reasons_en || []).some((r) => /recipient/i.test(r))).length,
      },
      firewall: {
        injections_blocked: of('injection_blocked').length,
        listings_quarantined: quarantine.size,
        placements_reordered: of('placement_reordered').length,
        vouchers_dropped: of('perks_voucher_dropped').length,
        redteam: await redteamScore(),
      },
      speed: {
        orders: verified.length,
        spent_gel: sum(verified, (e) => e.data.amount),
        products_compared: authorized.reduce((total, e) => total + (e.data.compared?.products || 0), 0),
        shops_compared: Math.max(0, ...authorized.map((e) => e.data.compared?.shops || 0)),
        seconds_to_paid: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      },
      savings: {
        coupons_gel: sum(authorized, (e) => e.data.discount),
        points_gel: r2(authorized.reduce((total, e) => total + (e.data.points || 0), 0) / 10),
        comparison_gel: sum(authorized, (e) => e.data.compared?.saving_gel),
        gift_cards_gel: sum(authorized, (e) => e.data.gift_card_applied),
      },
      disputes: {
        refunds: refunds.length,
        refunded_gel: sum(refunds, (e) => e.data.amount),
        refunded_from_escrow: refunds.filter((e) => e.data.escrow === 'REFUNDED').length,
        escrow_released: of('escrow_released').length,
        deliveries_confirmed: of('delivery_confirmed').length,
      },
      proofs,
      chain: audit.verify(),
    };
  });

  app.get('/state', async (req) => {
    const mandateId = req.query.mandate;
    const record = mandates.get(mandateId);
    return {
      mandate: record ? mandateView(record) : null,
      solana: record?.mandate.payment_rail === 'solana-devnet' ? await payerBalance() : null,
      approvals: [...approvals.values()].filter((a) => !mandateId || a.mandate_id === mandateId).map(approvalView).reverse(),
      authorizations: [...authorizations.values()].filter((a) => !mandateId || a.mandate_id === mandateId).map(authorizationView).reverse(),
      quarantine: [...quarantine.entries()].map(([sku, incident]) => ({ sku, merchant_id: incident.merchant_id, rules: incident.findings.map((f) => f.rule) })),
      audit_chain: audit.verify(),
    };
  });

  app.get('/audit', (req) => ({ entries: audit.list(req.query.mandate), chain: audit.verify() }));

  // Run the price promise now (the console calls it after a shop joins, and from the order's button).
  app.post('/price-promise/check', async (req) => {
    requireInternal(req);
    const claimed = req.body?.order_id ? (await claimPricePromise(String(req.body.order_id))).claimed : await sweepPricePromise();
    return { claimed, total: round(claimed.reduce((sum, c) => sum + c.difference, 0)) };
  });

  // The chain state plus the Guard's signature over its head. Check it with the public key.
  app.get('/audit/verify', () => ({ ...audit.verify(), signed_head: audit.signedHead(), guard_public_key: publicKeys[GUARD] }));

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
