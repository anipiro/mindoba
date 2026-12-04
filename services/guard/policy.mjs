// Mandate policy. A pure function: (what the user signed, what the shop
// signed, what was already spent) -> allow | escalate | deny.
// "deny" can never be overridden. "escalate" stops the agent and asks the human.

const money = (n) => `${Number(n).toFixed(2)} ₾`;

/**
 * @param {object} input
 * @param {object} input.mandate      Intent Mandate signed by the user
 * @param {object} input.cart         Cart Mandate signed by the merchant
 * @param {boolean} input.cartSignatureValid
 * @param {number} input.committed    GEL already paid or reserved under this mandate
 * @param {Set<string>} input.quarantinedSkus
 * @param {boolean} input.alreadyAuthorized  a live authorization exists for this cart
 * @param {number} input.authorizationCount  how many times the agent has asked under this mandate
 * @param {{registeredAddress?: string, expectedLamports?: number}} [input.solana]  used when mandate.payment_rail is solana-devnet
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
  now = Date.now(),
}) {
  const checks = [];
  const check = (id, severity, ok, detail) => checks.push({ id, severity, ok, detail });

  // ---- Hard limits: a failure here is a refusal ----
  check('mandate_active', 'deny', mandate.status === 'active', `მინდობილობის სტატუსი: ${mandate.status}`);
  check(
    'mandate_not_expired',
    'deny',
    Date.parse(mandate.valid_until) >= now,
    `მინდობილობა მოქმედებს ${mandate.valid_until.slice(0, 10)}-მდე`,
  );
  check('cart_signature', 'deny', cartSignatureValid, 'კალათა ხელმოწერილია მაღაზიის გასაღებით');
  check('cart_not_expired', 'deny', Date.parse(cart.expires_at) >= now, 'კალათის ვადა არ არის გასული');
  check(
    'merchant_allowed',
    'deny',
    mandate.allowed_merchants.includes(cart.merchant_id),
    `მაღაზია „${cart.merchant_name}“ ${mandate.allowed_merchants.includes(cart.merchant_id) ? 'ნებადართულია' : 'არ არის ნებადართულ სიაში'}`,
  );
  check('currency', 'deny', cart.currency === mandate.currency, `ვალუტა ${cart.currency}`);

  const foreign = cart.items.filter((item) => !mandate.allowed_categories.includes(item.category));
  check(
    'categories',
    'deny',
    foreign.length === 0,
    foreign.length === 0
      ? 'ყველა ნივთი ნებადართულ კატეგორიაშია'
      : `აკრძალული კატეგორია: ${foreign.map((item) => `${item.title} (${item.category})`).join(', ')}`,
  );

  const computed = cart.items.reduce((sum, item) => sum + item.unit_price * item.qty, 0) + cart.delivery_fee;
  check(
    'total_integrity',
    'deny',
    Math.abs(computed - cart.total) < 0.01,
    `ნივთების ჯამი + მიწოდება = ${money(computed)}, კალათაში წერია ${money(cart.total)}`,
  );

  const tainted = cart.items.filter((item) => quarantinedSkus.has(item.sku));
  check(
    'no_quarantined_items',
    'deny',
    tainted.length === 0,
    tainted.length === 0 ? 'კალათაში არ არის კარანტინში მყოფი პროდუქტი' : `კარანტინში მყოფი პროდუქტი: ${tainted.map((i) => i.sku).join(', ')}`,
  );
  check('no_replay', 'deny', !alreadyAuthorized, 'ამ კალათაზე მოქმედი ავტორიზაცია არ არსებობს');
  check(
    'rate_limit',
    'deny',
    authorizationCount < mandate.max_authorizations,
    `ავტორიზაციის მოთხოვნა ${authorizationCount + 1} / ${mandate.max_authorizations}`,
  );

  // On the Solana rail the Guard pays what the shop quoted, so the quote itself is checked:
  // the wallet must be the shop's registered one and the amount must follow the fixed rate.
  if (mandate.payment_rail === 'solana-devnet') {
    check(
      'solana_payee',
      'deny',
      Boolean(cart.solana) && cart.solana.pay_to === solana.registeredAddress,
      cart.solana?.pay_to === solana.registeredAddress ? 'Solana საფულე ემთხვევა მაღაზიის რეგისტრირებულ მისამართს' : 'კალათაში მითითებული Solana საფულე მაღაზიის რეგისტრირებული მისამართი არ არის',
    );
    check(
      'solana_amount',
      'deny',
      Boolean(cart.solana) && cart.solana.lamports === solana.expectedLamports,
      `Solana-ზე გადასახდელი ${cart.solana?.lamports ?? '?'} lamports, კურსით უნდა იყოს ${solana.expectedLamports}`,
    );
  }

  // ---- Soft limits: a failure here stops the agent and asks the human ----
  const remaining = mandate.budget_total - committed;
  check(
    'budget',
    'escalate',
    cart.total <= remaining + 0.001,
    `კალათა ${money(cart.total)}, ბიუჯეტში დარჩენილია ${money(remaining)} (სულ ${money(mandate.budget_total)})`,
  );
  check(
    'auto_approve_limit',
    'escalate',
    cart.total <= mandate.auto_approve_limit + 0.001,
    `კალათა ${money(cart.total)}, დაუკითხავად ნებადართულია ${money(mandate.auto_approve_limit)}-მდე`,
  );
  const quantity = cart.items.reduce((sum, item) => sum + item.qty, 0);
  check('quantity', 'escalate', quantity <= mandate.max_quantity, `ნივთების რაოდენობა ${quantity}, ლიმიტი ${mandate.max_quantity}`);
  check(
    'delivery_deadline',
    'escalate',
    !mandate.deliver_by || cart.deliver_by <= mandate.deliver_by,
    mandate.deliver_by ? `მიწოდება ${cart.deliver_by}, ვადა ${mandate.deliver_by}` : 'მიწოდების ვადა არ არის მითითებული',
  );

  const failed = checks.filter((c) => !c.ok);
  const decision = failed.some((c) => c.severity === 'deny') ? 'deny' : failed.length > 0 ? 'escalate' : 'allow';
  return { decision, checks, reasons: failed.map((c) => c.detail) };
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
  return problems;
}
