// Pricing rules for coupons, loyalty points and gift cards. Pure functions,
// shared by the shop (which signs the cart), the Guard's policy (which checks
// it) and the tests, so every party computes the same numbers.

export const POINTS_PER_STEP = 100; // points are redeemed in steps of 100
export const GEL_PER_STEP = 10; // 100 points = 10 ₾ off
export const MINT_COUPON_POINTS = 200; // "Mint NFT coupon" costs 200 points
export const MINT_COUPON_GEL = 20; // and gives a 20 ₾ coupon
export const GIFT_CARD_AMOUNTS = [50, 100, 200];
export const GIFT_CARD_SKU = (amount) => `MND-GC-${amount}`;
export const isGiftCardSku = (sku) => /^MND-GC-\d+$/.test(String(sku));

const round = (n) => Math.round(n * 100) / 100;

/** 10 points for every full 10 ₾ actually paid. */
export const pointsFor = (netGel) => Math.floor(Math.max(0, Number(netGel) || 0) / 10) * 10;

/** Loyalty tier from the points earned so far. */
export function tierFor(lifetime) {
  if (lifetime >= 2000) return { id: 'gold', ka: 'ოქრო', en: 'Gold', next: null };
  if (lifetime >= 500) return { id: 'silver', ka: 'ვერცხლი', en: 'Silver', next: 2000 };
  return { id: 'bronze', ka: 'ბრინჯაო', en: 'Bronze', next: 500 };
}

/**
 * Why a coupon cannot be used on this cart, or null. `coupon` holds the terms
 * the Guard registered: scope (merchant | platform), merchant_id, kind
 * (percent | fixed), value, min_spend_gel, expires_at.
 */
export function couponProblem(coupon, { merchantId, subtotal, now = Date.now() }) {
  if (!coupon) return { ka: 'კუპონი ვერ მოიძებნა', en: 'coupon not found' };
  if (coupon.expires_at && Date.parse(coupon.expires_at) < now) return { ka: 'კუპონს ვადა გაუვიდა', en: 'the coupon has expired' };
  if (coupon.scope === 'merchant' && coupon.merchant_id !== merchantId) {
    return { ka: `კუპონი მხოლოდ მაღაზიაში ${coupon.merchant_id} მოქმედებს`, en: `the coupon is valid at ${coupon.merchant_id} only` };
  }
  if (coupon.min_spend_gel && subtotal + 0.001 < coupon.min_spend_gel) {
    return { ka: `კუპონს სჭირდება მინიმუმ ${coupon.min_spend_gel} ₾-ის ნივთები`, en: `the coupon needs at least ${coupon.min_spend_gel} GEL of items` };
  }
  return null;
}

/** The coupon's discount on the items (never on delivery, never more than the items cost). */
export function couponDiscount(coupon, subtotal) {
  const raw = coupon.kind === 'percent' ? (subtotal * coupon.value) / 100 : coupon.value;
  return round(Math.min(subtotal, Math.max(0, raw)));
}

/**
 * The whole price of a cart with perks applied, in the fixed order: coupon,
 * then points, then gift card, then whatever is left goes to the payment rail.
 * @returns {{discountGel:number, pointsRedeemed:number, pointsDiscountGel:number, giftCardAppliedGel:number, netPayableGel:number, chargeGel:number}}
 */
export function priceCart({ subtotal, total, coupon = null, points = 0, giftAvailableGel = 0 }) {
  const discountGel = coupon ? couponDiscount(coupon, subtotal) : 0;
  let left = round(total - discountGel);
  const steps = Math.min(Math.floor((Number(points) || 0) / POINTS_PER_STEP), Math.floor(left / GEL_PER_STEP));
  const pointsRedeemed = Math.max(0, steps) * POINTS_PER_STEP;
  const pointsDiscountGel = round((pointsRedeemed / POINTS_PER_STEP) * GEL_PER_STEP);
  left = round(left - pointsDiscountGel);
  const giftCardAppliedGel = round(Math.min(left, Math.max(0, Number(giftAvailableGel) || 0)));
  const netPayableGel = round(left - giftCardAppliedGel);
  return { discountGel, pointsRedeemed, pointsDiscountGel, giftCardAppliedGel, netPayableGel, chargeGel: round(netPayableGel + giftCardAppliedGel) };
}

/** What a cart takes out of the mandate budget: the money paid, on the rail and from a gift card. */
export const chargeOf = (cart) => round((cart.netPayableGel ?? cart.total) + (cart.giftCardAppliedGel || 0));
/** What the payment rail moves for a cart. */
export const railAmountOf = (cart) => round(cart.netPayableGel ?? cart.total);

/** The gift recipient fields, exactly as the user signed them. */
export function recipientOf(gift) {
  if (!gift) return null;
  return {
    recipientName: String(gift.recipientName ?? ''),
    recipientPhone: String(gift.recipientPhone ?? ''),
    recipientAddress: String(gift.recipientAddress ?? ''),
    giftMessage: String(gift.giftMessage ?? ''),
    hidePriceOnReceipt: Boolean(gift.hidePriceOnReceipt),
  };
}

/** Exact match, field by field: no trimming, no case folding. */
export function sameRecipient(a, b) {
  const x = recipientOf(a);
  const y = recipientOf(b);
  if (!x || !y) return !x && !y;
  return Object.keys(x).every((key) => x[key] === y[key]);
}
