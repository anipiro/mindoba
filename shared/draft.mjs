// Drafts an Intent Mandate from one sentence the user typed, in Georgian or
// English. Deterministic rules, no model: the draft is shown to the user to
// check and sign, so it must be predictable and fast, and it must work when the
// language model is unavailable. Nothing here signs or spends anything.

const KEYWORDS = {
  audio: ['ყურსასმენ', 'ყურში', 'დინამიკ', 'სპიკერ', 'headphone', 'earbud', 'headset', 'speaker', 'audio', 'buds'],
  peripherals: ['მაუს', 'თაგვ', 'კლავიატურ', 'mouse', 'keyboard', 'webcam', 'ვებკამ', 'გეიმპად', 'gamepad'],
  monitors: ['მონიტორ', 'ეკრან', 'monitor', 'display', 'screen'],
  accessories: ['დამტენ', 'კაბელ', 'ჰაბ', 'adapter', 'ადაპტერ', 'charger', 'cable', 'hub', 'usb', 'laptop stand', 'სადგამ'],
  home: ['ჩაიდან', 'მიქსერ', 'უთო', 'მტვერსასრუტ', 'kettle', 'blender', 'iron', 'vacuum', 'appliance', 'სახლისთვის'],
  groceries: ['სპაგეტ', 'მაკარონ', 'პასტა', 'ვახშამ', 'სადილ', 'საჭმელ', 'პური', 'რძე', 'კვერცხ', 'ხორც', 'ყველი', 'ყველის', 'პარმეზან', 'ზეთი', 'სასმელი წყალ', 'სურსათ', 'spaghetti', 'pasta', 'dinner', 'lunch', 'cook', 'grocer', 'bread', 'milk', 'eggs', 'cheese', 'beef', 'water', 'recipe', 'food'],
  gift_cards: ['სასაჩუქრე ბარათ', 'gift card', 'giftcard'],
};

// Goals that span several categories.
const BUNDLES = [
  { words: ['გეიმინგ', 'სათამაშო სეტ', 'gaming', 'setup', 'სეტაპ'], categories: ['peripherals', 'monitors', 'accessories', 'audio'], maxQuantity: 6 },
  { words: ['სამუშაო ადგილ', 'ოფისისთვის', 'workstation', 'home office', 'desk setup'], categories: ['peripherals', 'monitors', 'accessories'], maxQuantity: 6 },
];

const GIFT_WORDS = ['აჩუქე', 'საჩუქრად', 'საჩუქარი', 'ვაჩუქო', 'დაბადების დღე', 'gift for', 'as a gift', 'a gift', 'present for', 'birthday'];
const SOLANA_WORDS = ['solana', 'სოლანა', 'tgel', 'კრიპტო', 'crypto', 'devnet'];
const MORE_WORDS = ['ცოტა მეტიც', 'თუ ღირს', 'a bit more', 'if it is worth', 'if worth'];
const WATCH_WORDS = ['when the price', 'when it drops', 'drops below', 'drops under', 'gets cheaper', 'price drop', 'on sale', 'when it is under', 'როცა გაიაფდება', 'გაიაფდება', 'როცა ჩამოვა', 'ფასი ჩამოვა', 'ფასი დაეცემა', 'ფასდაკლებაზე'];

const STOP = new Set(['need', 'want', 'buy', 'find', 'get', 'for', 'the', 'and', 'with', 'under', 'below', 'max', 'lari', 'gel', 'please', 'some', 'good', 'cheap', 'best', 'new', 'one', 'that', 'this', 'from', 'when', 'price', 'drops', 'gets', 'cheaper', 'sale', 'every', 'friday', 'monday', 'tomorrow', 'daily', 'week',
  'მინდა', 'მჭირდება', 'მიყიდე', 'მომიძებნე', 'ლარამდე', 'ლარი', 'ლარის', 'კარგი', 'იაფი', 'ახალი', 'ერთი', 'რომ', 'და', 'თუ', 'როცა', 'ფასი', 'გაიაფდება', 'ჩამოვა', 'ყოველ', 'ხვალ']);

/** The words that name the product: "wireless headphones" from "wireless headphones when they drop under 150 GEL". */
export function searchWords(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

/** How many of the words a product matches; Georgian endings vary, so the first five letters count. */
export function matchScore(product, words) {
  const haystack = [product.title, product.title_en, product.brand, product.category, ...(product.tags || [])].join(' ').toLowerCase();
  return words.filter((w) => haystack.includes(w.slice(0, 5))).length;
}

const WEEKDAYS = [
  { day: 1, words: ['ორშაბათ', 'monday'] },
  { day: 2, words: ['სამშაბათ', 'tuesday'] },
  { day: 3, words: ['ოთხშაბათ', 'wednesday'] },
  { day: 4, words: ['ხუთშაბათ', 'thursday'] },
  { day: 5, words: ['პარასკევ', 'friday'] },
  { day: 6, words: ['შაბათ', 'saturday'] },
  { day: 0, words: ['კვირა დღე', 'კვირას', 'sunday'] },
];

const has = (text, words) => words.some((w) => text.includes(w));
const round5 = (n) => Math.ceil(n / 5) * 5;

/** The largest money amount in the sentence: "160 ლარამდე", "800 ₾", "under 200 GEL", "200 lari". */
export function amountIn(text) {
  const found = [...text.matchAll(/(\d{2,5}(?:[.,]\d{1,2})?)\s*(₾|ლარ|lari|gel\b)/gi)].map((m) => Number(m[1].replace(',', '.')));
  if (found.length) return Math.max(...found);
  const under = /(?:under|below|up to|max|მდე)\s*(\d{2,5})/i.exec(text) || /(\d{2,5})\s*-?მდე/.exec(text);
  return under ? Number(under[1]) : null;
}

/** "every Friday at 10:00", "ყოველ პარასკევს", "tomorrow at 9", "ხვალ": a suggested schedule, or null. */
export function scheduleIn(text, now = new Date()) {
  const lower = text.toLowerCase();
  const time = /(\d{1,2})[:.](\d{2})/.exec(lower) || /\bat (\d{1,2})\b/.exec(lower);
  const hour = time ? Math.min(23, Number(time[1])) : 10;
  const minute = time && time[2] ? Math.min(59, Number(time[2])) : 0;
  const every = has(lower, ['ყოველ', 'every', 'weekly', 'ყოველკვირ']);
  const weekday = WEEKDAYS.find((d) => has(lower, d.words));
  const at = new Date(now);
  at.setSeconds(0, 0);
  at.setHours(hour, minute);
  if (weekday) {
    const ahead = (weekday.day - now.getDay() + 7) % 7 || (at <= now ? 7 : 0);
    at.setDate(at.getDate() + ahead);
    return { run_at: at.toISOString(), repeat: every ? 'weekly' : 'once' };
  }
  if (has(lower, ['ხვალ', 'tomorrow'])) {
    at.setDate(at.getDate() + 1);
    return { run_at: at.toISOString(), repeat: 'once' };
  }
  if (has(lower, ['ყოველდღე', 'every day', 'daily'])) {
    if (at <= now) at.setDate(at.getDate() + 1);
    return { run_at: at.toISOString(), repeat: 'daily' };
  }
  return null;
}

/**
 * @param {string} text  what the user typed
 * @param {{shops: {id: string, online?: boolean, categories?: string[]}[], favorites?: string[], defaultRail?: string, now?: Date}} context
 * @returns the form fields for /api/mandates plus what the drafter noticed
 */
export function draftMandate(text, { shops = [], favorites = [], defaultRail = 'tbc-card', now = new Date() } = {}) {
  const sentence = String(text || '').trim();
  const lower = sentence.toLowerCase();
  const notes = [];

  let categories = Object.entries(KEYWORDS)
    .filter(([, words]) => has(lower, words))
    .map(([id]) => id);
  let maxQuantity = 1;
  const bundle = BUNDLES.find((b) => has(lower, b.words));
  if (bundle) {
    categories = [...new Set([...bundle.categories, ...categories])];
    maxQuantity = bundle.maxQuantity;
  }
  // A gift card is its own kind of purchase: never mixed with goods.
  if (categories.includes('gift_cards')) categories = ['gift_cards'];
  if (categories.includes('groceries')) maxQuantity = Math.max(maxQuantity, 12);
  const guessed = categories.length === 0;
  if (guessed) {
    categories = ['audio', 'peripherals', 'monitors', 'accessories', 'home'];
    notes.push('categories_guessed');
  }

  const online = shops.filter((s) => s.online !== false);
  const sells = (shop) => !shop.categories || categories.some((c) => shop.categories.includes(c));
  let merchants = online.filter(sells).map((s) => s.id);
  if (categories.includes('gift_cards')) merchants = merchants.slice(0, 1);
  if (merchants.length === 0) merchants = online.map((s) => s.id);
  const preferred = favorites.filter((id) => merchants.includes(id));

  const amount = amountIn(sentence);
  const wantsMore = has(lower, MORE_WORDS);
  let budget;
  let auto;
  if (amount) {
    auto = amount;
    budget = wantsMore ? round5(amount * 1.3) : amount;
  } else {
    budget = categories.includes('groceries') ? 90 : categories.includes('gift_cards') ? 120 : bundle ? 800 : 200;
    auto = budget;
    notes.push('budget_guessed');
  }
  if (wantsMore) notes.push('room_above_limit');

  const gift = (has(lower, GIFT_WORDS) || /\bgift\b/.test(lower)) && !categories.includes('gift_cards');
  if (gift) notes.push('gift_needs_recipient');
  const watch = has(lower, WATCH_WORDS) && amount ? { max_price: amount } : null;
  const schedule = watch ? null : scheduleIn(sentence, now);
  if (schedule) notes.push('schedule_suggested');
  if (watch) notes.push('watch_suggested');

  return {
    intent: sentence.slice(0, 200) || 'Shopping',
    budget_total: budget,
    auto_approve_limit: Math.min(auto, budget),
    max_quantity: maxQuantity,
    max_authorizations: bundle || categories.includes('groceries') ? 8 : 6,
    allowed_categories: categories,
    allowed_merchants: merchants,
    preferred_merchants: preferred,
    payment_rail: has(lower, SOLANA_WORDS) ? 'solana-devnet' : defaultRail === 'solana-devnet' ? 'solana-devnet' : 'tbc-card',
    valid_days: 7,
    gift_needed: gift,
    schedule,
    watch,
    query: searchWords(sentence).join(' '),
    notes,
  };
}
