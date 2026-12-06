// Plan B: guided shopping without a language model. When the model is not
// available the console still works: this guide searches the shops, ranks the
// results with fixed rules and buys what the user picks with a button. It uses
// the same MCP tools through the same Guard as the model, so the mandate, the
// limits, the quarantine and the user's approval apply exactly as before.
import { MERCHANTS } from '../../shared/config.mjs';
import { connectTools } from './loop.mjs';
import { newId } from '../../shared/crypto.mjs';

const STOP_WORDS = new Set([
  'need', 'want', 'buy', 'find', 'get', 'for', 'the', 'and', 'with', 'under', 'below', 'max', 'lari', 'gel', 'please', 'some', 'good', 'cheap', 'best', 'new', 'one', 'that', 'this', 'from', 'me', 'my', 'a', 'an', 'to', 'of', 'in', 'up',
  'მინდა', 'მჭირდება', 'მიყიდე', 'მომიძებნე', 'მომეცი', 'ლარამდე', 'ლარი', 'ლარის', 'კარგი', 'იაფი', 'ახალი', 'ერთი', 'რომ', 'და', 'თუ', 'ცოტა', 'მეტიც', 'ღირს',
]);

export const langOf = (text) => (/[ა-ჿ]/.test(String(text || '')) ? 'ka' : 'en');

const words = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));

const relevance = (product, terms) => {
  if (terms.length === 0) return 0;
  const haystack = [product.title, product.title_en, product.brand, product.category].join(' ').toLowerCase();
  return terms.filter((w) => haystack.includes(w.slice(0, 5))).length;
};

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
};

const money = (n) => `${Number(n).toFixed(2).replace(/\.00$/, '')} ₾`;

const T = {
  ka: {
    looking: 'მოდელი ახლა მიუწვდომელია, ამიტომ ვეძებ წესებით: იგივე მინდობილობა, იგივე Guard.',
    found: (n, shops) => `ვიპოვე ${n} შესაფერისი ვარიანტი ${shops} მაღაზიაში. აირჩიე ერთ-ერთი და „ყიდვა“ დააჭირე.`,
    none: 'მინდობილობის ფარგლებში შესაფერისი ვერაფერი ვიპოვე. სცადე სხვა სიტყვებით ან შეცვალე ბიუჯეტი.',
    noMandate: (m) => `მინდობილობა არ მოქმედებს: ${m}`,
    skipped: (shops) => `მიუწვდომელი მაღაზიები: ${shops}.`,
    quarantined: (n) => `${n} პროდუქტი გამოვტოვე: მაღაზიის აღწერა აგენტის მართვას ცდილობდა და Guard-მა კარანტინში მოათავსა.`,
    why: (o) => `${o.title} ${o.merchant_name}-დან: ${money(o.price)}, მიწოდება ${o.delivery_days} დღეში, რეიტინგი ${o.rating}. ავარჩიე შენ თვითონ ორი-სამი ვარიანტიდან, რომლებიც ფასით, მიწოდებით და რეიტინგით დავალაგე.`,
    couponFailed: 'კუპონი ამ კალათაზე არ გავიდა, ვყიდულობ კუპონის გარეშე.',
    paid: (o, c) => `გადახდილია. შეკვეთა ${o.order_id}, ${c.merchant_name}, ჯამი ${money(c.netPayableGel ?? c.total)}${c.coupon ? ` (კუპონი −${money(c.coupon.discountGel)})` : ''}, მიწოდება ${c.deliver_by}-მდე. დაბრუნება შესაძლებელია ${o.return_until || `${c.return_days} დღე`}.`,
    paidSolana: (link) => `ესქროუს ტრანზაქცია Solana Devnet-ზე: ${link}`,
    denied: (r) => `Guard-მა გადახდა არ დაუშვა: ${r}`,
    failed: (r) => `გადახდა ვერ შესრულდა: ${r}`,
    pending: (id) => `გადახდა ჯერ მუშავდება (შეკვეთა ${id}). ხელახლა ნუ იყიდი, ჯერ შეკვეთის სტატუსს შევამოწმებ.`,
    refundDone: (r) => `თანხა დაბრუნდა: ${money(r.amount ?? r.refund?.amount ?? 0)}.`,
    refundRefused: (r) => `დაბრუნება ვერ მოხერხდა: ${r}`,
    reorder: (title, shop) => `შენი ჩვეული: ${title}, ${shop}. ძებნა არ მჭირდება, ვყიდულობ იმავე პროდუქტს.`,
    reorderGone: (title) => `${title} ახლა მარაგში აღარ არის, ამიტომ არაფერი ვიყიდე.`,
    reorderPrice: (title, was, now) => `${title}-ის ფასი შეიცვალა: ${money(was)}-დან ${money(now)}-მდე.`,
    scheduled: 'დაგეგმილი დავალება: ვყიდულობ საუკეთესო ვარიანტს მინდობილობის ფარგლებში.',
  },
  en: {
    looking: 'The model is unavailable right now, so I am searching by fixed rules: same mandate, same Guard.',
    found: (n, shops) => `I found ${n} matching ${n === 1 ? 'option' : 'options'} ${shops === 1 ? 'at one shop' : `across ${shops} shops`}. Pick one and press "Buy".`,
    none: 'Nothing within the mandate matches. Try other words or change the budget.',
    noMandate: (m) => `The mandate is not active: ${m}`,
    skipped: (shops) => `Shops that did not answer: ${shops}.`,
    quarantined: (n) => `I skipped ${n} product(s): the shop's listing tried to steer the agent and the Guard quarantined it.`,
    why: (o) => `${o.title_en || o.title} from ${o.merchant_name}: ${money(o.price)}, delivery in ${o.delivery_days} days, rating ${o.rating}. You picked it from options ranked by price, delivery and rating.`,
    couponFailed: 'The coupon did not apply to this cart, so I am buying without it.',
    paid: (o, c) => `Paid. Order ${o.order_id}, ${c.merchant_name}, total ${money(c.netPayableGel ?? c.total)}${c.coupon ? ` (coupon −${money(c.coupon.discountGel)})` : ''}, delivery by ${c.deliver_by}. Returns accepted until ${o.return_until || `${c.return_days} days after purchase`}.`,
    paidSolana: (link) => `Escrow transaction on Solana Devnet: ${link}`,
    denied: (r) => `The Guard did not allow the payment: ${r}`,
    failed: (r) => `The payment did not go through: ${r}`,
    pending: (id) => `The payment is still processing (order ${id}). Do not buy again; I will check the order status first.`,
    refundDone: (r) => `Refunded: ${money(r.amount ?? r.refund?.amount ?? 0)}.`,
    refundRefused: (r) => `The refund did not go through: ${r}`,
    reorder: (title, shop) => `Your usual: ${title} from ${shop}. No search needed, buying the same product.`,
    reorderGone: (title) => `${title} is out of stock right now, so I did not buy anything.`,
    reorderPrice: (title, was, now) => `The price of ${title} changed from ${money(was)} to ${money(now)}.`,
    scheduled: 'Scheduled task: buying the best option within the mandate.',
  },
};

/** Calls a tool and records it in the conversation like the model's calls. */
function caller(toolbox, emit) {
  return async (name, input = {}) => {
    const id = newId('guide');
    emit({ type: 'tool_call', id, name, input, by: 'guide' });
    const { text, isError } = await toolbox.call(name, input);
    emit({ type: 'tool_result', id, name, output: text, is_error: isError });
    return { data: parse(text), isError };
  };
}

async function readMandate(call) {
  const { data, isError } = await call('get_mandate');
  if (isError || !data.mandate) return { error: data.message || data.error || 'mandate_unavailable' };
  return { mandate: data.mandate };
}

/** Searches every allowed shop, favourites first, and ranks the results. */
export async function guideSearch({ mandateId, text, emit, lang = langOf(text), limit = 4, explain = true }) {
  const t = T[lang];
  const toolbox = await connectTools(mandateId);
  const call = caller(toolbox, emit);
  try {
    if (explain) emit({ type: 'assistant_text', text: t.looking, by: 'guide' });
    const { mandate, error } = await readMandate(call);
    if (error) {
      emit({ type: 'assistant_text', text: t.noMandate(error), by: 'guide' });
      return { options: [] };
    }
    const favorites = mandate.preferred_merchants || [];
    const shops = MERCHANTS.filter((id) => mandate.allowed_merchants.includes(id)).sort((a, b) => favorites.includes(b) - favorites.includes(a));
    const terms = words(text);
    const cap = mandate.remaining;
    const skipped = [];
    let quarantined = 0;

    const perShop = await Promise.all(
      shops.map(async (shop) => {
        const tool = `${shop}__search_products`;
        if (!toolbox.tools.some((x) => x.name === tool)) {
          skipped.push(shop);
          return [];
        }
        let { data, isError } = await call(tool, { ...(terms.length ? { query: terms.join(' ') } : {}), max_price: cap });
        // No word matched: list the allowed categories instead.
        if (!isError && terms.length && !(data.products || []).length) {
          const lists = await Promise.all(mandate.allowed_categories.filter((c) => c !== 'gift_cards').map((category) => call(tool, { category, max_price: cap })));
          data = { ...data, products: lists.flatMap((r) => (r.isError ? [] : r.data.products || [])) };
        }
        if (isError) {
          skipped.push(shop);
          return [];
        }
        return (data.products || [])
          .filter((p) => {
            if (p.guard_warning || p.quarantined) quarantined += 1;
            return !p.guard_warning && !p.quarantined && p.in_stock && mandate.allowed_categories.includes(p.category);
          })
          .map((p) => ({ ...p, merchant_id: shop, merchant_name: data.merchant_name || shop, favorite: favorites.includes(shop), relevance: relevance(p, terms) }));
      }),
    );

    const all = perShop.flat();
    const best = all.reduce((m, p) => Math.max(m, p.relevance), 0);
    const cheapest = Math.min(...all.map((p) => p.price));
    // Fixed rules: relevance first, then a score of price, delivery and rating. Favourite shops get a small bonus;
    // a sponsored listing gets none: paid placement never changes the ranking.
    const score = (p) => p.price / cheapest + p.delivery_days * 0.08 - (p.rating || 0) * 0.1 - (p.favorite ? 0.15 : 0);
    const options = all
      .filter((p) => p.relevance === best)
      .sort((a, b) => score(a) - score(b))
      .slice(0, limit)
      .map(({ relevance: _r, organic_rank: _o, ...p }) => p);

    if (quarantined) emit({ type: 'assistant_text', text: t.quarantined(quarantined), by: 'guide' });
    if (skipped.length) emit({ type: 'assistant_text', text: t.skipped(skipped.join(', ')), by: 'guide' });
    if (options.length === 0) {
      emit({ type: 'assistant_text', text: t.none, by: 'guide' });
      return { options };
    }
    emit({ type: 'assistant_text', text: t.found(options.length, new Set(options.map((o) => o.merchant_id)).size), by: 'guide' });
    emit({ type: 'guide_options', lang, options, remaining: mandate.remaining, rail: mandate.payment_rail });
    return { options };
  } finally {
    await toolbox.close();
  }
}

function bestCoupon(coupons, merchantId, subtotal) {
  const fits = coupons.filter((c) => (c.scope === 'platform' || c.merchant_id === merchantId) && subtotal >= (c.min_spend_gel || 0));
  const saving = (c) => (c.kind === 'percent' ? (subtotal * c.value) / 100 : c.value);
  return fits.sort((a, b) => saving(b) - saving(a))[0] || null;
}

/** Buys one product the user picked: coupon if one fits, Guard authorization, payment. */
export async function guideBuy({ mandateId, option, qty = 1, emit, lang = 'ka', usePerks = true }) {
  const t = T[lang];
  const toolbox = await connectTools(mandateId);
  const call = caller(toolbox, emit);
  try {
    const { mandate, error } = await readMandate(call);
    if (error) {
      emit({ type: 'assistant_text', text: t.noMandate(error), by: 'guide' });
      return { status: 'mandate_inactive' };
    }
    const shop = option.merchant_id;
    if (!mandate.allowed_merchants.includes(shop)) {
      emit({ type: 'assistant_text', text: t.denied(shop), by: 'guide' });
      return { status: 'denied' };
    }
    const items = [{ sku: option.sku, qty: Math.max(1, Math.min(Number(qty) || 1, mandate.max_quantity || 1)) }];
    const recipient = mandate.gift ? { recipient: mandate.gift } : {};
    const perks = usePerks ? (await call('list_perks')).data : { coupons: [] };
    const coupon = option.category === 'gift_cards' ? null : bestCoupon(perks.coupons || [], shop, option.price * items[0].qty);

    let cart = await call(`${shop}__create_checkout`, { items, ...recipient, ...(coupon ? { coupon_id: coupon.coupon_id } : {}) });
    if (cart.isError && coupon) {
      emit({ type: 'assistant_text', text: t.couponFailed, by: 'guide' });
      cart = await call(`${shop}__create_checkout`, { items, ...recipient });
    }
    if (cart.isError || !cart.data.cart) {
      const reason = cart.data.reason || cart.data.message || cart.data.error || 'cart_failed';
      emit({ type: 'assistant_text', text: t.failed(reason), by: 'guide' });
      return { status: 'cart_failed' };
    }
    const c = cart.data.cart;

    const auth = await call('request_payment_authorization', { cart_id: c.cart_id, justification: t.why(option) });
    if (auth.data.status !== 'authorized') {
      const reason = auth.data.reason || auth.data.message || auth.data.status || 'denied';
      emit({ type: 'assistant_text', text: auth.data.status === 'payment_failed' ? t.failed(reason) : t.denied(reason), by: 'guide' });
      return { status: auth.data.status || 'denied' };
    }

    const paid = await call(`${shop}__complete_checkout`, { cart_id: c.cart_id, payment_mandate: auth.data.payment_mandate });
    const order = paid.data.order || paid.data;
    const status = order.status || order.payment_status;
    if (status === 'paid' || order.guard_verified_payment_status === 'Succeeded' || paid.data.guard_verified_payment_status === 'Succeeded') {
      const lines = [t.paid(order, c)];
      const link = auth.data.payment_mandate?.settlement?.explorer_url || auth.data.payment_mandate?.settlement?.explorer;
      if (link) lines.push(t.paidSolana(link));
      emit({ type: 'assistant_text', text: lines.join('\n\n'), by: 'guide' });
      return { status: 'paid', order_id: order.order_id };
    }
    if (status === 'payment_pending') {
      emit({ type: 'assistant_text', text: t.pending(order.order_id), by: 'guide' });
      return { status };
    }
    emit({ type: 'assistant_text', text: t.failed(order.reason || paid.data.reason || paid.data.error || status), by: 'guide' });
    return { status: status || 'payment_failed' };
  } finally {
    await toolbox.close();
  }
}

/** Refunds an order the user named, through the shop's request_refund. */
export async function guideRefund({ mandateId, merchantId, orderId, reason, emit, lang = 'ka' }) {
  const t = T[lang];
  const toolbox = await connectTools(mandateId);
  const call = caller(toolbox, emit);
  try {
    const { data, isError } = await call(`${merchantId}__request_refund`, { order_id: orderId, reason: reason || (lang === 'ka' ? 'მომხმარებელმა დაბრუნება მოითხოვა' : 'Return requested by the user') });
    emit({ type: 'assistant_text', text: isError ? t.refundRefused(data.reason_ka && lang === 'ka' ? data.reason_ka : data.reason || data.error) : t.refundDone(data), by: 'guide' });
    return { status: isError ? 'refused' : 'refunded' };
  } finally {
    await toolbox.close();
  }
}

/** A scheduled run without the model: search, then buy the top option. */
export async function guideAuto({ mandateId, text, emit, lang = langOf(text) }) {
  emit({ type: 'assistant_text', text: T[lang].scheduled, by: 'guide' });
  const { options } = await guideSearch({ mandateId, text, emit, lang, limit: 3 });
  if (!options.length) return { status: 'nothing_found' };
  return guideBuy({ mandateId, option: options[0], emit, lang });
}

/** Buys a saved item again: the exact product from the same shop, read by SKU, then the usual Guard checks. */
export async function guideReorder({ mandateId, reorder, emit, lang = 'ka' }) {
  const t = T[lang];
  const toolbox = await connectTools(mandateId);
  const call = caller(toolbox, emit);
  let option;
  try {
    const { data, isError } = await call(`${reorder.merchant_id}__get_product`, { sku: String(reorder.sku) });
    const p = data.product;
    if (isError || !p) {
      emit({ type: 'assistant_text', text: t.failed(data.error || 'product_not_found'), by: 'guide' });
      return { status: 'not_found' };
    }
    const title = lang === 'en' ? p.title_en || p.title : p.title;
    if (p.guard_warning || p.quarantined) {
      emit({ type: 'assistant_text', text: t.quarantined(1), by: 'guide' });
      return { status: 'quarantined' };
    }
    if (!p.in_stock) {
      emit({ type: 'assistant_text', text: t.reorderGone(title), by: 'guide' });
      return { status: 'out_of_stock' };
    }
    option = { ...p, merchant_id: reorder.merchant_id, merchant_name: data.merchant_name || reorder.merchant_id, favorite: true };
    emit({ type: 'assistant_text', text: t.reorder(title, option.merchant_name), by: 'guide' });
    if (reorder.unit_price && Math.abs(Number(reorder.unit_price) - p.price) >= 0.01) emit({ type: 'assistant_text', text: t.reorderPrice(title, reorder.unit_price, p.price), by: 'guide' });
  } finally {
    await toolbox.close();
  }
  return guideBuy({ mandateId, option, qty: reorder.qty || 1, emit, lang });
}
