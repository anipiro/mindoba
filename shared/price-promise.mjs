// Price promise: when the same item gets cheaper at another Mindoba shop within 7 days of the order,
// the shop that sold it pays the difference back. The cheaper price must come as a Cart Mandate signed by
// the other shop, so a price nobody can sell at never counts.

export const PRICE_PROMISE_DAYS = 7;
export const PRICE_PROMISE_MS = PRICE_PROMISE_DAYS * 86_400_000;

/**
 * Two listings are the same item when they name the same brand and the same model numbers, whatever else
 * the title says and in whichever language: "JBL Tune 520BT უსადენო ყურსასმენი" and "JBL Tune 520BT
 * wireless headphones" are one item. A title with no model number never matches anything.
 * @returns {string|null}
 */
export function productKey(title) {
  const words = String(title || '')
    .toLowerCase()
    .normalize('NFKD')
    .match(/[a-z0-9]+(?:-[a-z0-9]+)*/g);
  if (!words) return null;
  const models = [...new Set(words.filter((w) => /\d/.test(w) && /[a-z]/.test(w) || /^\d{3,}$/.test(w)).map((w) => w.replace(/-/g, '')))].sort();
  if (models.length === 0) return null;
  const brand = words.find((w) => !/\d/.test(w));
  return brand ? `${brand}:${models.join('+')}` : null;
}
