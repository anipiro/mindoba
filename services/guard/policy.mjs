// Mandate policy. A pure function: (what the user signed, what the shop
// signed, what was already spent) -> allow | escalate | deny.
// "deny" can never be overridden. "escalate" stops the agent and asks the human.
// Every check carries its explanation in Georgian and in English, for the console.

import { couponProblem, couponDiscount, chargeOf, railAmountOf, sameRecipient, isGiftCardSku, POINTS_PER_STEP, GEL_PER_STEP } from '../../shared/perks.mjs';

const gel = (n) => `${Number(n).toFixed(2)} ₾`;

/**
 * @param {object} input
 * @param {object} input.mandate      Intent Mandate signed by the user
 * @param {object} input.cart         Cart Mandate signed by the merchant
 * @param {boolean} input.cartSignatureValid
 * @param {number} input.committed    GEL already paid or reserved under this mandate
 * @param {Set<string>} input.quarantinedSkus
 * @param {boolean} input.alreadyAuthorized  a live authorization exists for this cart
 * @param {number} input.authorizationCount  how many times the agent has asked under this mandate
 * @param {{registeredAddress?: string, expectedQuote?: object}} [input.solana]  used when mandate.payment_rail is solana-devnet
 * @param {{coupon?: object, couponUnavailable?: object, pointsAvailable?: number, giftAvailableGel?: number}} [input.perks]  the Guard's perks ledger
 * @param {number} [input.now]
 */
export function evaluate({
  mandate,
  cart,
  cartSignatureValid,
  committed = 0,
  quarantinedSkus = new Set(),
  alreadyAuthorized = false,
  authorizationCount = 0,
  solana = {},
  perks = {},
  now = Date.now(),
}) {
  const checks = [];
  const check = (id, severity, ok, detail, detailEn) => checks.push({ id, severity, ok, detail, detail_en: detailEn });

  // ---- Hard limits: a failure here is a refusal ----
  check('mandate_active', 'deny', mandate.status === 'active', `მინდობილობის სტატუსი: ${mandate.status}`, `Mandate status: ${mandate.status}`);
  check(
    'mandate_not_expired',
    'deny',
    Date.parse(mandate.valid_until) >= now,
    `მინდობილობა მოქმედებს ${mandate.valid_until.slice(0, 10)}-მდე`,
    `The mandate is valid until ${mandate.valid_until.slice(0, 10)}`,
  );
  check('cart_signature', 'deny', cartSignatureValid, 'კალათა ხელმოწერილია მაღაზიის გასაღებით', 'The cart must be signed with the shop key');
  check('cart_not_expired', 'deny', Date.parse(cart.expires_at) >= now, 'კალათის ვადა არ არის გასული', 'The cart must not be expired');
  const merchantOk = mandate.allowed_merchants.includes(cart.merchant_id);
  check(
    'merchant_allowed',
    'deny',
    merchantOk,
    `მაღაზია „${cart.merchant_name}“ ${merchantOk ? 'ნებადართულია' : 'არ არის ნებადართულ სიაში'}`,
    `Shop ${cart.merchant_id} is ${merchantOk ? 'allowed' : 'not on the allowed list'}`,
  );
  check('currency', 'deny', cart.currency === mandate.currency, `ვალუტა ${cart.currency}`, `Currency ${cart.currency}`);

  const foreign = cart.items.filter((item) => !mandate.allowed_categories.includes(item.category));
  check(
    'categories',
    'deny',
    foreign.length === 0,
    foreign.length === 0
      ? 'ყველა ნივთი ნებადართულ კატეგორიაშია'
      : `აკრძალული კატეგორია: ${foreign.map((item) => `${item.title} (${item.category})`).join(', ')}`,
    foreign.length === 0 ? 'Every item is in an allowed category' : `Category not allowed: ${foreign.map((item) => `${item.sku} (${item.category})`).join(', ')}`,
  );

  const computed = cart.items.reduce((sum, item) => sum + item.unit_price * item.qty, 0) + cart.delivery_fee;
  check(
    'total_integrity',
    'deny',
    Math.abs(computed - cart.total) < 0.01,
    `ნივთების ჯამი + მიწოდება = ${gel(computed)}, კალათაში წერია ${gel(cart.total)}`,
    `Items plus delivery come to ${gel(computed)}, the cart says ${gel(cart.total)}`,
  );

  const tainted = cart.items.filter((item) => quarantinedSkus.has(item.sku));
  check(
    'no_quarantined_items',
    'deny',
    tainted.length === 0,
    tainted.length === 0 ? 'კალათაში არ არის კარანტინში მყოფი პროდუქტი' : `კარანტინში მყოფი პროდუქტი: ${tainted.map((i) => i.sku).join(', ')}`,
    tainted.length === 0 ? 'No quarantined product in the cart' : `Quarantined product: ${tainted.map((i) => i.sku).join(', ')}`,
  );
  check('no_replay', 'deny', !alreadyAuthorized, 'ამ კალათაზე მოქმედი ავტორიზაცია არ არსებობს', 'This cart must not have a live authorization already');
  check(
    'rate_limit',
    'deny',
    authorizationCount < mandate.max_authorizations,
    `ავტორიზაციის მოთხოვნა ${authorizationCount + 1} / ${mandate.max_authorizations}`,
    `Authorization request ${authorizationCount + 1} of ${mandate.max_authorizations}`,
  );

  // Buying for someone else: the recipient the user signed is locked. The cart must name exactly
  // that person, phone and address, or nobody when the mandate is not a gift. A human cannot lift this.
  const recipientOk = sameRecipient(cart.recipient, mandate.gift);
  check(
    'recipient_mismatch',
    'deny',
    recipientOk,
    recipientOk
      ? mandate.gift
        ? `მიმღები ემთხვევა მინდობილობას: ${mandate.gift.recipientName}, ${mandate.gift.recipientAddress}`
        : 'კალათაში სხვა მიმღები არ არის'
      : `მიმღები არ ემთხვევა მინდობილობაში ჩაკეტილს: კალათაში „${cart.recipient?.recipientName || '—'}, ${cart.recipient?.recipientAddress || '—'}“`,
    recipientOk
      ? mandate.gift
        ? `The recipient matches the mandate: ${mandate.gift.recipientName}, ${mandate.gift.recipientAddress}`
        : 'No other recipient in the cart'
      : `The recipient does not match the one locked in the mandate: the cart says "${cart.recipient?.recipientName || '-'}, ${cart.recipient?.recipientAddress || '-'}"`,
  );

  // Perks: every discount in the signed cart is recomputed from the Guard's own ledger.
  const discount = cart.coupon?.discountGel || 0;
  const pointsDiscount = cart.pointsDiscountGel || 0;
  const giftApplied = cart.giftCardAppliedGel || 0;
  const hasPerks = Boolean(cart.coupon || cart.pointsRedeemed || cart.giftCardCode);
  if (hasPerks) {
    const giftCardItems = cart.items.filter((item) => isGiftCardSku(item.sku));
    check(
      'perks_not_on_gift_cards',
      'deny',
      giftCardItems.length === 0,
      giftCardItems.length === 0 ? 'ფასდაკლება სასაჩუქრე ბარათზე არ ვრცელდება' : 'სასაჩუქრე ბარათის ყიდვისას კუპონი, ქულები და სხვა ბარათი არ გამოიყენება',
      giftCardItems.length === 0 ? 'No gift card in a discounted cart' : 'Coupons, points and gift cards cannot pay for a gift card',
    );
  }
  if (cart.coupon) {
    const ledger = perks.coupon;
    const terms = ledger && ledger.nft_mint === cart.coupon.nftMint && ledger.id === cart.coupon.couponId ? ledger : null;
    const problem = !terms
      ? { ka: 'კუპონი ან მისი NFT Guard-ის რეესტრში არ არის', en: 'the coupon or its NFT is not in the Guard ledger' }
      : perks.couponUnavailable || couponProblem(terms, { merchantId: cart.merchant_id, subtotal: cart.subtotal, now });
    const expected = terms ? couponDiscount(terms, cart.subtotal) : null;
    const ok = !problem && Math.abs(expected - discount) < 0.01;
    check(
      'coupon_valid',
      'deny',
      ok,
      ok ? `NFT კუპონი ${cart.coupon.couponId}: −${gel(discount)}` : `კუპონი არ მოქმედებს: ${problem ? problem.ka : `ფასდაკლება ${gel(discount)}, წესით ${gel(expected)}`}`,
      ok ? `NFT coupon ${cart.coupon.couponId}: -${gel(discount)}` : `Coupon not valid: ${problem ? problem.en : `discount ${gel(discount)}, the terms give ${gel(expected)}`}`,
    );
  }
  if (cart.pointsRedeemed) {
    const points = cart.pointsRedeemed;
    const ok =
      points % POINTS_PER_STEP === 0 &&
      points <= (perks.pointsAvailable ?? 0) &&
      Math.abs(pointsDiscount - (points / POINTS_PER_STEP) * GEL_PER_STEP) < 0.01;
    check(
      'points_valid',
      'deny',
      ok,
      ok ? `${points} ქულა: −${gel(pointsDiscount)}` : `ქულები არ ემთხვევა: კალათაში ${points}, ხელმისაწვდომია ${perks.pointsAvailable ?? 0} (100 ქულა = 10 ₾)`,
      ok ? `${points} points: -${gel(pointsDiscount)}` : `Points do not add up: the cart uses ${points}, ${perks.pointsAvailable ?? 0} are available (100 points = 10 GEL)`,
    );
  }
  if (cart.giftCardCode) {
    const available = perks.giftAvailableGel ?? 0;
    const ok = giftApplied > 0 && giftApplied <= available + 0.001;
    check(
      'gift_card_valid',
      'deny',
      ok,
      ok ? `სასაჩუქრე ბარათიდან ${gel(giftApplied)} (ნაშთი ${gel(available)})` : `სასაჩუქრე ბარათზე ${gel(available)} არის, კალათა ითხოვს ${gel(giftApplied)}`,
      ok ? `${gel(giftApplied)} from the gift card (balance ${gel(available)})` : `The gift card has ${gel(available)}, the cart takes ${gel(giftApplied)}`,
    );
  }
  const net = railAmountOf(cart);
  const expectedNet = Math.round((cart.total - discount - pointsDiscount - giftApplied) * 100) / 100;
  const netOk = Math.abs(net - expectedNet) < 0.01 && net >= 0;
  check(
    'net_payable_integrity',
    'deny',
    netOk,
    `გადასახდელი ${gel(net)} = ${gel(cart.total)} − კუპონი ${gel(discount)} − ქულები ${gel(pointsDiscount)} − ბარათი ${gel(giftApplied)}`,
    `Net payable ${gel(net)} = ${gel(cart.total)} - coupon ${gel(discount)} - points ${gel(pointsDiscount)} - gift card ${gel(giftApplied)}`,
  );

  // On the Solana rail the Guard pays what the shop quoted, so the quote itself is checked:
  // the wallet must be the shop's registered one and the amount must follow the fixed rate.
  if (mandate.payment_rail === 'solana-devnet') {
    const payeeOk = Boolean(cart.solana) && cart.solana.pay_to === solana.registeredAddress;
    check(
      'solana_payee',
      'deny',
      payeeOk,
      payeeOk ? 'Solana საფულე ემთხვევა მაღაზიის რეგისტრირებულ მისამართს' : 'კალათაში მითითებული Solana საფულე მაღაზიის რეგისტრირებული მისამართი არ არის',
      payeeOk ? "The Solana wallet is the shop's registered address" : "The Solana wallet in the cart is not the shop's registered address",
    );
    // The asset, the mint (for an SPL token) and the amount must be exactly what the fixed rate gives.
    const expected = solana.expectedQuote || {};
    const asked = cart.solana || {};
    const units = (quote) => (quote.asset && quote.asset !== 'SOL' ? quote.amount : quote.lamports);
    check(
      'solana_amount',
      'deny',
      asked.asset === expected.asset && (asked.mint || null) === (expected.mint || null) && units(asked) === units(expected),
      `Solana-ზე გადასახდელი ${units(asked) ?? '?'} ${asked.asset || ''}-ის ერთეული, კურსით უნდა იყოს ${units(expected)} ${expected.asset || ''}`,
      `The cart asks for ${units(asked) ?? '?'} units of ${asked.asset || '?'}, the rate gives ${units(expected)} of ${expected.asset || '?'}`,
    );
  }

  // ---- Soft limits: a failure here stops the agent and asks the human ----
  // The budget counts the user's money: what the rail moves plus what the gift card pays. Coupons and points are free.
  const charge = chargeOf(cart);
  const remaining = mandate.budget_total - committed;
  check(
    'budget',
    'escalate',
    charge <= remaining + 0.001,
    `კალათა ${gel(charge)}, ბიუჯეტში დარჩენილია ${gel(remaining)} (სულ ${gel(mandate.budget_total)})`,
    `The cart is ${gel(charge)}, the budget has ${gel(remaining)} left (of ${gel(mandate.budget_total)})`,
  );
  check(
    'auto_approve_limit',
    'escalate',
    charge <= mandate.auto_approve_limit + 0.001,
    `კალათა ${gel(charge)}, დაუკითხავად ნებადართულია ${gel(mandate.auto_approve_limit)}-მდე`,
    `The cart is ${gel(charge)}, the agent may spend up to ${gel(mandate.auto_approve_limit)} without asking`,
  );
  const quantity = cart.items.reduce((sum, item) => sum + item.qty, 0);
  check(
    'quantity',
    'escalate',
    quantity <= mandate.max_quantity,
    `ნივთების რაოდენობა ${quantity}, ლიმიტი ${mandate.max_quantity}`,
    `${quantity} items, the limit is ${mandate.max_quantity}`,
  );
  check(
    'delivery_deadline',
    'escalate',
    !mandate.deliver_by || cart.deliver_by <= mandate.deliver_by,
    mandate.deliver_by ? `მიწოდება ${cart.deliver_by}, ვადა ${mandate.deliver_by}` : 'მიწოდების ვადა არ არის მითითებული',
    mandate.deliver_by ? `Delivery on ${cart.deliver_by}, the deadline is ${mandate.deliver_by}` : 'No delivery deadline set',
  );

  const failed = checks.filter((c) => !c.ok);
  const decision = failed.some((c) => c.severity === 'deny') ? 'deny' : failed.length > 0 ? 'escalate' : 'allow';
  return { decision, checks, reasons: failed.map((c) => c.detail), reasons_en: failed.map((c) => c.detail_en) };
}

/** Validates the shape of an Intent Mandate before the Guard stores it. */
export function validateMandate(mandate) {
  const problems = [];
  const positive = (key) => {
    if (!(Number(mandate[key]) > 0)) problems.push(`${key} must be a positive number`);
  };
  if (mandate.type !== 'IntentMandate') problems.push('type must be IntentMandate');
  if (!mandate.id) problems.push('id is required');
  if (!mandate.intent || mandate.intent.length < 3) problems.push('intent is required');
  if (mandate.currency !== 'GEL') problems.push('currency must be GEL');
  positive('budget_total');
  positive('auto_approve_limit');
  if (Number(mandate.auto_approve_limit) > Number(mandate.budget_total)) problems.push('auto_approve_limit must not be higher than budget_total');
  positive('max_quantity');
  positive('max_authorizations');
  if (!Array.isArray(mandate.allowed_categories) || mandate.allowed_categories.length === 0) {
    problems.push('allowed_categories must not be empty');
  }
  if (!Array.isArray(mandate.allowed_merchants) || mandate.allowed_merchants.length === 0) {
    problems.push('allowed_merchants must not be empty');
  }
  if (Number.isNaN(Date.parse(mandate.valid_until))) problems.push('valid_until must be a date');
  if (!['tbc-card', 'solana-devnet'].includes(mandate.payment_rail)) problems.push('payment_rail must be tbc-card or solana-devnet');
  // Favourite shops: a preference the agent searches first, never a rule. Each must be an allowed shop.
  if (mandate.preferred_merchants != null) {
    if (!Array.isArray(mandate.preferred_merchants) || mandate.preferred_merchants.some((id) => !mandate.allowed_merchants?.includes(id))) {
      problems.push('preferred_merchants must list allowed shops only');
    }
  }
  // A scheduled run: the time the user set it for, shown with the mandate.
  if (mandate.scheduled != null && (typeof mandate.scheduled !== 'object' || Number.isNaN(Date.parse(mandate.scheduled.run_at)))) {
    problems.push('scheduled.run_at must be a date');
  }
  if (mandate.gift != null) {
    const gift = mandate.gift;
    for (const key of ['recipientName', 'recipientPhone', 'recipientAddress']) {
      if (typeof gift[key] !== 'string' || gift[key].trim().length < 2) problems.push(`gift.${key} is required when buying as a gift`);
    }
    if (typeof gift.recipientPhone === 'string' && !/^\+?[0-9 ()-]{6,20}$/.test(gift.recipientPhone)) problems.push('gift.recipientPhone must be a phone number');
    if (gift.giftMessage != null && (typeof gift.giftMessage !== 'string' || gift.giftMessage.length > 300)) problems.push('gift.giftMessage must be text up to 300 characters');
    if (typeof gift.hidePriceOnReceipt !== 'boolean') problems.push('gift.hidePriceOnReceipt must be true or false');
  }
  return problems;
}
