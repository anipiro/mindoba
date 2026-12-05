// The Guard's perks ledger: NFT coupons, loyalty points and gift cards for the
// one demo user. Persisted to data/perks.json. Every redemption goes through a
// hold that is tied to one Payment Mandate: the hold is committed when the
// payment is verified and released when it fails or expires, so a coupon, a
// point or a lari of gift card balance can never pay for two carts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pointsFor, tierFor, MINT_COUPON_POINTS, MINT_COUPON_GEL } from '../../shared/perks.mjs';

const round = (n) => Math.round(n * 100) / 100;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randomCode = () => `MND-${[0, 1].map(() => Array.from(crypto.randomBytes(4), (b) => CODE_ALPHABET[b % 32]).join('')).join('-')}`;
const days = (n) => new Date(Date.now() + n * 86_400_000).toISOString();

export const SEED_GIFT_CARD = 'MND-DEMO-0050';

export function createPerks(file) {
  const empty = () => ({ coupons: {}, gift_cards: {}, points: { balance: 0, lifetime: 0, history: [] }, holds: {}, accruals: {}, seeded: false });
  let state = fs.existsSync(file) ? { ...empty(), ...JSON.parse(fs.readFileSync(file, 'utf8')) } : empty();
  const save = () => fs.writeFileSync(file, JSON.stringify(state, null, 2));

  function addCoupon(terms) {
    const id = terms.id || `cpn_${crypto.randomBytes(5).toString('hex')}`;
    state.coupons[id] = { id, status: 'minting', nft_mint: null, created_at: new Date().toISOString(), ...terms };
    save();
    return state.coupons[id];
  }

  function issueGiftCard({ amount, recipientName = null, message = null, source, code = randomCode() }) {
    state.gift_cards[code] = {
      code,
      initial_gel: round(amount),
      balance_gel: round(amount),
      currency: 'GEL',
      recipient_name: recipientName,
      message,
      status: 'active',
      source,
      created_at: new Date().toISOString(),
      history: [{ at: new Date().toISOString(), change: round(amount), reason: source }],
    };
    save();
    return state.gift_cards[code];
  }

  function pointsEntry(change, reason, ref) {
    state.points.balance = Math.max(0, state.points.balance + change);
    if (reason === 'accrued' || reason === 'clawback') state.points.lifetime = Math.max(0, state.points.lifetime + change);
    state.points.history.unshift({ at: new Date().toISOString(), change, reason, ref: ref || null });
    state.points.history = state.points.history.slice(0, 50);
  }

  // Seed data for the demo: one shop coupon, one platform coupon, a 50 ₾ gift card and 250 points.
  if (!state.seeded) {
    addCoupon({
      id: 'cpn_eleqtroni15',
      title: '15% ფასდაკლება ელექტრონში',
      title_en: '15% off at Eleqtroni',
      scope: 'merchant',
      merchant_id: 'eleqtroni',
      kind: 'percent',
      value: 15,
      min_spend_gel: 100,
      expires_at: days(30),
      source: 'seed',
    });
    addCoupon({
      id: 'cpn_platform10',
      title: '10 ₾ ფასდაკლება ყველა მაღაზიაში',
      title_en: '10 GEL off at every shop',
      scope: 'platform',
      merchant_id: null,
      kind: 'fixed',
      value: 10,
      min_spend_gel: 50,
      expires_at: days(30),
      source: 'seed',
    });
    issueGiftCard({ amount: 50, source: 'seed', code: SEED_GIFT_CARD });
    pointsEntry(250, 'accrued', 'welcome');
    state.seeded = true;
    save();
  }
  // The first-order promo: a platform NFT coupon that works only while the user has no completed order.
  if (!state.first_order_seeded) {
    addCoupon({
      id: 'cpn_first_order',
      title: 'პირველი შეკვეთა: −10%',
      title_en: 'First order: 10% off',
      scope: 'platform',
      merchant_id: null,
      kind: 'percent',
      value: 10,
      min_spend_gel: 30,
      first_order_only: true,
      expires_at: days(60),
      source: 'promo',
    });
    state.first_order_seeded = true;
    save();
  }

  // ---- reading ----
  const heldPoints = () => Object.values(state.holds).reduce((sum, h) => sum + (h.points || 0), 0);
  const heldGift = (code) => round(Object.values(state.holds).filter((h) => h.giftCardCode === code).reduce((sum, h) => sum + (h.giftCardAppliedGel || 0), 0));
  const pointsAvailable = () => Math.max(0, state.points.balance - heldPoints());
  const giftCard = (code) => state.gift_cards[code] || null;
  const giftAvailable = (code) => {
    const card = giftCard(code);
    return card && card.status === 'active' ? Math.max(0, round(card.balance_gel - heldGift(code))) : 0;
  };
  const coupon = (id) => state.coupons[id] || null;
  /** Orders that went all the way (bank-verified capture or escrow released). */
  const ordersCompleted = () => Object.keys(state.accruals).length;

  /** Why this coupon cannot be put on a new cart, or null. Chain-independent part only. */
  function couponUnavailable(id) {
    const c = coupon(id);
    if (!c) return { ka: 'ასეთი კუპონი არ არსებობს', en: 'no such coupon' };
    if (c.status === 'redeemed') return { ka: 'კუპონი უკვე გამოყენებულია და დამწვარია', en: 'the coupon was already redeemed and burned' };
    if (c.status === 'held') return { ka: 'კუპონი სხვა გადახდაზეა დაკავებული', en: 'the coupon is held by another payment' };
    if (c.status !== 'active') return { ka: 'კუპონის NFT საფულეს ჯერ არ დაუდასტურებია', en: 'the coupon NFT is not activated by the wallet yet' };
    if (c.first_order_only && ordersCompleted() > 0) return { ka: 'ეს კუპონი მხოლოდ პირველ შეკვეთაზე მოქმედებს', en: 'this coupon works on the first order only' };
    return null;
  }

  // ---- holds tied to one Payment Mandate ----
  function hold(paymentMandateId, { couponId = null, points = 0, giftCardCode = null, giftCardAppliedGel = 0 }) {
    if (couponId) state.coupons[couponId].status = 'held';
    state.holds[paymentMandateId] = { couponId, points, giftCardCode, giftCardAppliedGel: round(giftCardAppliedGel), at: new Date().toISOString() };
    save();
  }

  /** The payment went through: the coupon is spent, the points and the gift card balance are taken. */
  function commit(paymentMandateId, { burnSignature = null, orderId = null } = {}) {
    const h = state.holds[paymentMandateId];
    if (!h) return null;
    if (h.couponId) Object.assign(state.coupons[h.couponId], { status: 'redeemed', redeemed_at: new Date().toISOString(), payment_mandate_id: paymentMandateId, burn_signature: burnSignature, order_id: orderId });
    if (h.points) pointsEntry(-h.points, 'redeemed', paymentMandateId);
    if (h.giftCardCode && h.giftCardAppliedGel) {
      const card = state.gift_cards[h.giftCardCode];
      card.balance_gel = round(card.balance_gel - h.giftCardAppliedGel);
      card.history.unshift({ at: new Date().toISOString(), change: -h.giftCardAppliedGel, reason: 'spent', ref: paymentMandateId });
    }
    delete state.holds[paymentMandateId];
    save();
    return h;
  }

  /** The payment failed or expired: everything held goes back. */
  function release(paymentMandateId) {
    const h = state.holds[paymentMandateId];
    if (!h) return null;
    if (h.couponId && state.coupons[h.couponId].status === 'held') state.coupons[h.couponId].status = 'active';
    delete state.holds[paymentMandateId];
    save();
    return h;
  }

  function setBurn(couponId, signature) {
    if (state.coupons[couponId]) state.coupons[couponId].burn_signature = signature;
    save();
  }

  // ---- loyalty ----
  /** Points for one completed order, once. */
  function accrue(orderId, netGel) {
    if (state.accruals[orderId]) return 0;
    const points = pointsFor(netGel);
    state.accruals[orderId] = { points, net_gel: round(netGel), clawed: 0 };
    if (points > 0) pointsEntry(points, 'accrued', orderId);
    save();
    return points;
  }

  /** Takes back the points of a refunded order: `fraction` of what it earned, in total. */
  function clawback(orderId, fraction) {
    const accrual = state.accruals[orderId];
    if (!accrual) return 0;
    const target = Math.round(accrual.points * Math.min(1, fraction));
    const take = target - accrual.clawed;
    if (take <= 0) return 0;
    accrual.clawed = target;
    pointsEntry(-take, 'clawback', orderId);
    save();
    return take;
  }

  /** Gives back points that paid for a cart that was then refunded in full. */
  function returnPoints(points, ref) {
    if (points > 0) pointsEntry(points, 'returned', ref);
    save();
  }

  function creditGiftCard(code, amount, ref) {
    const card = state.gift_cards[code];
    if (!card || !(amount > 0)) return 0;
    card.balance_gel = round(card.balance_gel + amount);
    card.history.unshift({ at: new Date().toISOString(), change: round(amount), reason: 'refund', ref });
    save();
    return round(amount);
  }

  function voidGiftCard(code, ref) {
    const card = state.gift_cards[code];
    if (!card) return;
    card.status = 'void';
    card.history.unshift({ at: new Date().toISOString(), change: -card.balance_gel, reason: 'void', ref });
    card.balance_gel = 0;
    save();
  }

  /** Exchanges 200 points for a 20 ₾ platform coupon (its NFT is minted next). */
  function couponFromPoints() {
    if (pointsAvailable() < MINT_COUPON_POINTS) return null;
    pointsEntry(-MINT_COUPON_POINTS, 'minted_coupon', null);
    const created = addCoupon({
      title: `${MINT_COUPON_GEL} ₾ ფასდაკლება (${MINT_COUPON_POINTS} ქულა)`,
      title_en: `${MINT_COUPON_GEL} GEL off (${MINT_COUPON_POINTS} points)`,
      scope: 'platform',
      merchant_id: null,
      kind: 'fixed',
      value: MINT_COUPON_GEL,
      min_spend_gel: 0,
      expires_at: days(60),
      source: 'points',
    });
    state.points.history[0].ref = created.id;
    save();
    return created;
  }

  /**
   * A refunded order gives its coupon back. The old NFT was burned at payment, so a new coupon with the
   * same terms is created and its NFT is minted to the user's wallet. Once per coupon.
   */
  function restoreCoupon(couponId, ref) {
    const old = state.coupons[couponId];
    if (!old || old.status !== 'redeemed' || old.restored_as) return null;
    const { id, status, nft_mint, created_at, redeemed_at, payment_mandate_id, burn_signature, order_id, mint_signature, mint_explorer_url, nft_explorer_url, mint_error, approve_signature, activated_at, restored_as, ...terms } = old;
    const minExpiry = days(14);
    const created = addCoupon({ ...terms, expires_at: Date.parse(old.expires_at) > Date.parse(minExpiry) ? old.expires_at : minExpiry, source: 'refund', restored_from: couponId, restored_for: ref || null });
    old.restored_as = created.id;
    save();
    return created;
  }

  function update(couponId, fields) {
    Object.assign(state.coupons[couponId], fields);
    save();
    return state.coupons[couponId];
  }

  function view() {
    const tier = tierFor(state.points.lifetime);
    return {
      coupons: Object.values(state.coupons),
      gift_cards: Object.values(state.gift_cards).map((card) => ({ ...card, available_gel: giftAvailable(card.code) })),
      points: { balance: state.points.balance, available: pointsAvailable(), lifetime: state.points.lifetime, tier, history: state.points.history.slice(0, 12) },
      orders_completed: ordersCompleted(),
      holds: state.holds,
    };
  }

  return {
    addCoupon,
    restoreCoupon,
    issueGiftCard,
    coupon,
    couponUnavailable,
    giftCard,
    giftAvailable,
    pointsAvailable,
    hold,
    commit,
    release,
    setBurn,
    accrue,
    clawback,
    returnPoints,
    creditGiftCard,
    voidGiftCard,
    couponFromPoints,
    update,
    holdOf: (id) => state.holds[id] || null,
    ordersCompleted,
    view,
  };
}
