// Mindoba console: the user's side of the system.
import { STRINGS } from './i18n.js';

const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const gel = (n) => {
  const v = Math.round(Number(n) * 100) / 100;
  return `${Number.isInteger(v) ? v : v.toFixed(2)} ₾`;
};
const KA_MONTHS = ['იან.', 'თებ.', 'მარ.', 'აპრ.', 'მაი.', 'ივნ.', 'ივლ.', 'აგვ.', 'სექ.', 'ოქტ.', 'ნოე.', 'დეკ.'];
/** A date as people read it: 5 Jan 2027 / 5 იან. 2027. */
const day = (iso) => {
  const d = new Date(String(iso).length === 10 ? `${iso}T12:00:00` : iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  // Not every browser carries Georgian month names, so they are written out here.
  if (lang !== 'en') return `${d.getDate()} ${KA_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};
/** Fills {slots} in a translated sentence with ready HTML. */
const fill = (template, slots) => template.replace(/\{(\w+)\}/g, (_, key) => slots[key] ?? '');

// ---------- Language ----------
let lang = 'ka';
try {
  if (localStorage.getItem('mindoba-lang') === 'en') lang = 'en';
  // A shared link can pick the language: ?lang=en or ?lang=ka.
  const asked = new URLSearchParams(location.search).get('lang');
  if (asked === 'en' || asked === 'ka') lang = asked;
} catch {
  // storage may be unavailable; Georgian stays the default
}
let L = STRINGS[lang];
const time = (iso) => new Date(iso).toLocaleTimeString(L.locale, { hour12: false });

const state = {
  merchants: [],
  mandate: null,
  sessionId: null,
  events: [],
  busy: false,
  guard: null,
  audit: [],
  bank: null,
  shops: [],
  health: null,
  freshStamp: false,
  presetId: null, // the ready scenario the current form was filled from
  pendingPrompt: null, // sent to the agent as soon as the mandate is signed
  sentImages: [], // photos sent in this visit, in order, for the conversation view
  defect: null, // order id whose defect panel is open
  defectImage: null, // { kind, src } chosen in that panel
  poison: {}, // shop id -> title of the listing that is poisoned right now
  perks: null, // the Guard's perks ledger: coupons, points, gift cards
  minting: false,
  perksError: '',
  draft: null, // the mandate drafted from the user's sentence, before signing
  draftText: '', // that sentence, sent to the agent once the draft is signed
  draftNote: '', // a message under the ask box: an error, or a scheduled task confirmed
  offers: [],
  prefs: { favorites: [], default_rail: 'tbc-card' },
  schedules: [],
  saved: [], // my usuals: items bought once, kept so the next order needs no search
  repeatOpen: null, // the saved item whose repeat form is open
  watches: [],
  stats: null, // proof counted by the Guard from its signed journal
  approvalsAll: [], // pending approvals of every mandate, for runs nobody is watching
  view: 'home',
  guardView: false,
};
try {
  state.guardView = localStorage.getItem('mindoba-guard') === 'on';
} catch {
  // the switch starts off
}

/** Mandate terms of the ready scenarios. Texts are in i18n.js. */

const PRESETS = {
  spaghetti: { budget_total: 90, auto_approve_limit: 90, max_quantity: 12, categories: ['groceries'], merchants: ['sakhli-market'] },
  gaming: { budget_total: 800, auto_approve_limit: 600, max_quantity: 6, max_authorizations: 8, categories: ['peripherals', 'monitors', 'accessories'], merchants: ['eleqtroni', 'iafi-teqnika'] },
  workstation: { budget_total: 500, auto_approve_limit: 300, max_quantity: 6, max_authorizations: 8, categories: ['peripherals', 'monitors', 'accessories'], merchants: ['eleqtroni', 'iafi-teqnika'] },
  gift: { budget_total: 250, auto_approve_limit: 250, max_quantity: 1, categories: ['audio'], merchants: ['eleqtroni', 'iafi-teqnika'], gift: true },
  giftcard: { budget_total: 120, auto_approve_limit: 120, max_quantity: 1, categories: ['gift_cards'], merchants: ['eleqtroni'] },
  // A parent signs a month of pocket money: small buys go through, anything bigger comes to the parent first.
  student: { budget_total: 150, auto_approve_limit: 25, max_quantity: 4, max_authorizations: 20, valid_days: 30, categories: ['groceries', 'accessories'], merchants: ['sakhli-market', 'eleqtroni', 'iafi-teqnika'] },
};
const SAMPLES = { box: '/samples/damaged-box.svg', food: '/samples/crushed-food.svg' };

const shopName = (id) => {
  const shop = state.merchants.find((m) => m.id === id);
  return shop ? (lang === 'en' && shop.name_en) || shop.name : id || '';
};
const shopCity = (shop) => (lang === 'en' && shop.city_en) || shop.city;
/** The Guard explains its checks in both languages. */
const reasonsOf = (item) => (lang === 'en' && item.reasons_en?.length ? item.reasons_en : item.reasons) || [];

async function api(path, body) {
  const response = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || `HTTP ${response.status}`);
  return data;
}

/** Projector mode: a dark theme, kept per browser. */
function renderTheme() {
  const dark = document.documentElement.dataset.theme === 'dark';
  const button = $('#theme-toggle');
  if (!button) return;
  button.setAttribute('aria-pressed', String(dark));
  $('#theme-toggle-label').textContent = dark ? L.themeLight : L.themeDark;
  button.title = L.themeTip;
}
$('#theme-toggle')?.addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  if (dark) document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('mindoba-theme', dark ? 'dark' : 'light'); } catch {}
  renderTheme();
});

function renderChrome() {
  renderTheme();
  document.documentElement.lang = lang;
  document.title = lang === 'en' ? 'Mindoba' : 'მინდობა';
  $('#brand-name').textContent = document.title;
  $('#tagline').textContent = L.tagline;
  $('#talk-heading').textContent = L.talkTitle;
  $('#message-label').textContent = L.messageLabel;
  $('#send').textContent = L.send;
  $('#message').placeholder = state.sessionId ? L.placeholderReady : L.placeholderLocked;
  $('#message').placeholder = !state.sessionId ? L.placeholderLocked : guided() ? L.placeholderGuided : L.placeholderReady;
  $('#tab-audit').textContent = L.tabAudit;
  $('#tab-money').textContent = L.tabMoney;
  $('#tab-lab').textContent = L.tabLab;
  $('#ledger').setAttribute('aria-label', L.ledgerLabel);
  $('#lang-switch').setAttribute('aria-label', L.langLabel);
  document.querySelectorAll('#lang-switch button').forEach((button) => button.setAttribute('aria-pressed', button.dataset.lang === lang));
  // Three short sentences in order: what you do, what you sign, what the agent does.
  $('#ask-title').innerHTML = `<span class="hero-title-start">${esc(L.heroTitle)}</span> <span class="hero-title-end">${esc(L.heroTitleEnd)}<svg class="hero-sign" viewBox="0 0 300 24" preserveAspectRatio="none" aria-hidden="true"><path d="M4 16c38-9 84-12 132-8 30 2.6 52 6 80 3.4 26-2.4 48-8 80-9.4" pathLength="1"/></svg></span>`;
  if ($('#hero-kicker')) $('#hero-kicker').textContent = L.heroKicker;
  $('#hero-sub').textContent = L.heroSub;
  if ($('#trick-open')) $('#trick-open').textContent = L.trickOpen;
  if ($('#join')?.open) renderJoin();
  renderTryLine();
  $('#views').setAttribute('aria-label', L.viewsLabel);
  document.querySelectorAll('#views [data-view]').forEach((button) => {
    button.textContent = L.views[button.dataset.view];
    button.toggleAttribute('aria-current', state.view === button.dataset.view);
    if (button.dataset.view === 'app') button.hidden = !state.sessionId;
  });
  for (const id of ['#ask-mic', '#talk-mic']) $(id).setAttribute('aria-label', L.voiceStart);
  $('#ask-label').textContent = L.askTitle;
  $('#ask-text').placeholder = L.askPlaceholder;
  $('#ask-go').textContent = L.askGo;
  $('#guard-toggle-label').textContent = L.guardView;
  $('#guard-toggle').checked = state.guardView;
  $('#wallet-title').textContent = L.walletTitle;
  $('#wallet-close').textContent = L.close;
  $('#terms-close').textContent = L.close;
  $('#home-link').setAttribute('aria-label', L.newRequest);
  $('#tour-open-label').textContent = L.tourOpen;
  $('#tour-solana-label').textContent = L.tourSolana;
  if (typeof renderTour === 'function' && document.getElementById('tour')) renderTour();
  $('#reset-demo').textContent = L.resetDemo;
  $('#reset-demo').hidden = !state.guardView;
  document.body.classList.toggle('guard-on', state.guardView);
  $('#ledger').hidden = !state.guardView;
  renderWalletChip();
}

/** Plan B: without the model, the guide searches and the user picks with buttons. */
function guided() {
  const h = state.health;
  if (!h) return false;
  if (h.backend === 'guide' || !h.ready) return true;
  // After a model failure, try the model again once 15 minutes have passed.
  return Boolean(h.degraded) && Date.now() - Date.parse(h.degraded.since) < 15 * 60_000;
}

function renderWalletChip() {
  const p = state.perks;
  const chip = $('#wallet-open');
  const coupons = p ? p.coupons.filter((c) => c.status === 'active').length : 0;
  chip.innerHTML = `<span class="wallet-icon" aria-hidden="true"></span><span>${p ? esc(L.walletChip(p.points.available, coupons)) : esc(L.walletTitle)}</span>`;
  chip.setAttribute('aria-label', L.walletTitle);
}

function renderStatus() {
  const pending = state.guard?.approvals.some((a) => a.status === 'pending');
  const [label, tone] = !state.sessionId ? [L.agentLocked, 'locked'] : pending ? [L.agentWaiting, 'waiting'] : state.busy ? [L.agentBusy, 'busy'] : [L.agentIdle, 'idle'];
  const chip = $('#agent-status');
  chip.textContent = label;
  chip.dataset.tone = tone;
}

function setLanguage(next) {
  if (next === lang || !STRINGS[next]) return;
  const typed = formSnapshot();
  lang = next;
  L = STRINGS[lang];
  try {
    localStorage.setItem('mindoba-lang', lang);
  } catch {
    // not saved, the choice still holds for this visit
  }
  const asked = $('#ask-text').value;
  renderChrome();
  if (state.mandate) renderMandate();
  if ($('#terms').open) renderMandateForm('', typed);
  $('#approval').dataset.id = '';
  renderApproval();
  renderAudit();
  renderMoney();
  renderPerks();
  renderLab();
  renderTalk();
  renderHome();
  renderOrders();
  $('#ask-text').value = asked;
}

// ---------- Mandate document ----------
function stamp(revoked) {
  const word = revoked ? L.stampRevoked : L.stampSigned;
  return `<svg class="stamp ${revoked ? 'revoked' : ''} ${state.freshStamp ? 'fresh' : ''}" viewBox="0 0 120 120" aria-hidden="true">
    <defs><path id="ring" d="M60,60 m-44,0 a44,44 0 1,1 88,0 a44,44 0 1,1 -88,0"/></defs>
    <circle cx="60" cy="60" r="56" fill="none" stroke="currentColor" stroke-width="3"/>
    <circle cx="60" cy="60" r="35" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <text font-size="10.5" font-weight="700" fill="currentColor" letter-spacing="1.2"><textPath href="#ring">${word} ✦ ${word} ✦ ${word} ✦</textPath></text>
    <text x="60" y="57" text-anchor="middle" font-size="${lang === 'en' ? 10 : 12}" font-weight="700" fill="currentColor">${L.stampName}</text>
    <text x="60" y="72" text-anchor="middle" font-size="8.5" fill="currentColor">Ed25519</text>
  </svg>`;
}

/** What the user has typed into the unsigned form, so a language switch does not wipe it. */
function formSnapshot() {
  const form = $('#mandate-form');
  if (!form) return null;
  const data = new FormData(form);
  return {
    intent: data.get('intent'),
    budget_total: data.get('budget_total'),
    auto_approve_limit: data.get('auto_approve_limit'),
    max_quantity: data.get('max_quantity'),
    valid_days: data.get('valid_days'),
    deliver_by: data.get('deliver_by'),
    categories: data.getAll('category'),
    merchants: data.getAll('merchant'),
    payment_rail: data.get('payment_rail'),
    gift: data.get('gift_on')
      ? {
          recipientName: data.get('gift_name') || '',
          recipientPhone: data.get('gift_phone') || '',
          recipientAddress: data.get('gift_address') || '',
          giftMessage: data.get('gift_message') || '',
          hidePriceOnReceipt: Boolean(data.get('gift_hide')),
        }
      : null,
    giftDraft: {
      recipientName: data.get('gift_name') || '',
      recipientPhone: data.get('gift_phone') || '',
      recipientAddress: data.get('gift_address') || '',
      giftMessage: data.get('gift_message') || '',
      hidePriceOnReceipt: Boolean(data.get('gift_hide')),
    },
  };
}

function renderMandateForm(error = '', typed = null) {
  const inThreeDays = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const defaults = Object.values(STRINGS).map((s) => s.defaultIntent);
  const v = {
    intent: typed && !defaults.includes(typed.intent) ? typed.intent : L.defaultIntent,
    budget_total: typed?.budget_total ?? 200,
    auto_approve_limit: typed?.auto_approve_limit ?? 160,
    max_quantity: typed?.max_quantity ?? 1,
    valid_days: typed?.valid_days ?? 7,
    deliver_by: typed?.deliver_by ?? inThreeDays,
    categories: typed?.categories ?? ['audio'],
    merchants: typed?.merchants ?? state.merchants.map((m) => m.id),
    payment_rail: typed?.payment_rail ?? 'tbc-card',
    gift: typed?.gift || null,
  };
  const draft = v.gift || typed?.giftDraft || {};
  const giftField = (name, label, value, type = 'text', extra = '') =>
    `<label class="gift-field"><span>${label}</span><input type="${type}" name="${name}" value="${esc(value || '')}" ${extra}></label>`;
  const rail = (id, title, hint) => `<label class="rail"><input type="radio" name="payment_rail" value="${id}" ${v.payment_rail === id ? 'checked' : ''}>
      <span class="rail-title">${title}</span><span class="rail-hint">${hint}</span></label>`;

  $('#terms-form').innerHTML = `
    <h2 id="mandate-heading">${L.mandate}</h2>
    <p class="doc-id">${L.mandateHint}</p>
    <form id="mandate-form" class="doc-text">
      <p>${fill(L.formIntent, { intent: `<input type="text" name="intent" value="${esc(v.intent)}" required aria-label="${L.aria.intent}">` })}</p>
      <p>${fill(L.formBudget, {
        budget: `<input type="number" name="budget_total" value="${esc(v.budget_total)}" min="1" required aria-label="${L.aria.budget}">`,
        auto: `<input type="number" name="auto_approve_limit" value="${esc(v.auto_approve_limit)}" min="1" required aria-label="${L.aria.auto}">`,
      })}</p>
      <p>${L.formCategories}</p>
      <div class="choices">${Object.entries(L.categories)
        .map(([id, label]) => `<label><input type="checkbox" name="category" value="${id}" ${v.categories.includes(id) ? 'checked' : ''}>${label}</label>`)
        .join('')}</div>
      <p>${L.formShops}</p>
      <div class="choices">${state.merchants
        .map(
          (m) =>
            `<label><input type="checkbox" name="merchant" value="${m.id}" ${v.merchants.includes(m.id) && m.online ? 'checked' : ''} ${m.online ? '' : 'disabled'}>${esc(shopName(m.id))} (${esc(m.online ? shopCity(m) : L.offline)})</label>`,
        )
        .join('')}</div>
      <p>${L.formRail}</p>
      <div class="rails">${rail('tbc-card', L.railCard, L.railCardHint)}${rail('solana-devnet', L.railSolana, L.railSolanaHint)}</div>
      <details class="gift" ${v.gift ? 'open' : ''}>
        <summary><label class="gift-toggle"><input type="checkbox" name="gift_on" ${v.gift ? 'checked' : ''}>${L.giftToggle}</label></summary>
        <p class="gift-hint">${L.giftHint}</p>
        <div class="gift-grid">
          ${giftField('gift_name', L.giftName, draft.recipientName, 'text', 'autocomplete="off"')}
          ${giftField('gift_phone', L.giftPhone, draft.recipientPhone, 'text', 'inputmode="tel" autocomplete="off"')}
          ${giftField('gift_address', L.giftAddress, draft.recipientAddress, 'text', 'autocomplete="off"')}
          ${giftField('gift_message', L.giftMessage, draft.giftMessage, 'text', 'maxlength="300"')}
        </div>
        <label class="gift-hide"><input type="checkbox" name="gift_hide" ${draft.hidePriceOnReceipt ? 'checked' : ''}>${L.giftHidePrice}</label>
      </details>
      <p>${fill(L.formRest, {
        qty: `<input type="number" class="narrow" name="max_quantity" value="${esc(v.max_quantity)}" min="1" max="20" aria-label="${L.aria.qty}">`,
        date: `<input type="date" name="deliver_by" value="${esc(v.deliver_by)}" aria-label="${L.aria.date}">`,
        days: `<input type="number" class="narrow" name="valid_days" value="${esc(v.valid_days)}" min="1" max="90" aria-label="${L.aria.days}">`,
      })}</p>
      <div class="doc-actions"><button class="btn btn-sign" type="submit">${L.sign}</button></div>
      ${error ? `<p class="doc-error">${esc(error)}</p>` : ''}
    </form>`;
  $('#mandate-form').addEventListener('submit', signMandate);
  // The gift section opens with its switch, and the switch follows the section.
  const giftBox = $('#mandate-form .gift');
  const giftOn = giftBox.querySelector('[name=gift_on]');
  giftOn.addEventListener('change', () => (giftBox.open = giftOn.checked));
  giftBox.querySelector('summary').addEventListener('click', (event) => {
    if (event.target.closest('label')) return;
    event.preventDefault();
    giftOn.checked = !giftOn.checked;
    giftBox.open = giftOn.checked;
  });
  $('#mandate-form').addEventListener('input', () => {
    // Edited by hand: it is the user's own mandate now, nothing is sent on their behalf.
    state.presetId = null;
    state.pendingPrompt = null;
  });
}

/** One click on a ready scenario: its tested terms become the draft, ready to sign. */
function applyPreset(id) {
  const preset = PRESETS[id];
  const online = new Set(state.merchants.filter((m) => m.online).map((m) => m.id));
  const merchants = preset.merchants.filter((m) => online.has(m));
  state.presetId = id;
  state.draftText = L.presets[id].prompt;
  state.draftNote = '';
  state.draft = {
    intent: L.presets[id].intent,
    budget_total: preset.budget_total,
    auto_approve_limit: preset.auto_approve_limit,
    max_quantity: preset.max_quantity,
    max_authorizations: preset.max_authorizations || 6,
    allowed_categories: preset.categories,
    allowed_merchants: merchants,
    preferred_merchants: state.prefs.favorites.filter((m) => merchants.includes(m)),
    payment_rail: state.prefs.default_rail,
    valid_days: preset.valid_days || 7,
    gift_needed: Boolean(preset.gift),
    gift: preset.gift ? { ...L.presets[id].gift } : null,
    schedule: null,
    notes: [],
  };
  $('#ask-text').value = L.presets[id].prompt;
  renderDraft();
  renderAsk();
  // The draft is the next step: bring it into view so the click visibly leads somewhere.
  $('#draft').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

function renderMandate() {
  const m = state.guard?.mandate || state.mandate;
  if (!m) return renderMandateForm();
  const revoked = m.status !== 'active';
  const held = Math.max(0, (m.committed || 0) - (m.spent || 0));
  const pct = (n) => `${Math.min(100, (n / m.budget_total) * 100)}%`;
  const strong = (text, extra = '') => `<strong class="${extra}">${text}</strong>`;
  const railText = m.payment_rail === 'solana-devnet' ? L.railSolana : `${L.railCard} ${esc(state.mandate?.linked_cards?.[0]?.card_mask || '')}`;

  $('#mandate').innerHTML = `
    ${stamp(revoked)}
    <div class="doc-head">
      <h2 id="mandate-heading">${L.mandate}</h2>
      <p class="doc-id">№ ${esc(m.id)}</p>
    </div>
    <div class="doc-text" style="margin-top:0">
      <p>${fill(L.docIntent, { intent: strong(esc(m.intent)) })}</p>
      <p>${fill(L.docBudget, { budget: strong(gel(m.budget_total), 'amount'), auto: strong(gel(m.auto_approve_limit), 'amount') })}</p>
      <p>${fill(L.docCategories, { v: strong(m.allowed_categories.map((c) => L.categories[c] || c).join(', ')) })}</p>
      <p>${fill(L.docShops, { v: strong(m.allowed_merchants.map((id) => esc(shopName(id))).join(', ')) })}</p>
      <p>${fill(L.docRail, { v: strong(railText) })}</p>
      ${
        m.gift
          ? `<p class="doc-gift"><span class="gift-lock">${L.docGiftLocked}</span> ${L.docGift(strong(esc(m.gift.recipientName)), `${esc(m.gift.recipientAddress)}, ${esc(m.gift.recipientPhone)}`)}${m.gift.giftMessage ? ` „${esc(m.gift.giftMessage)}“` : ''}${m.gift.hidePriceOnReceipt ? ` ${L.docGiftHidden}` : ''}</p>`
          : ''
      }
      <p>${fill(L.docRest, {
        qty: strong(m.max_quantity),
        delivery: m.deliver_by ? fill(L.docDelivery, { date: strong(esc(m.deliver_by)) }) : '',
        until: strong(esc(m.valid_until.slice(0, 10))),
      })}</p>
    </div>
    <dl class="signature">
      <div><dt>${L.signedBy}</dt><dd>${esc(m.user_id)}, ${new Date(m.created_at).toLocaleString(L.locale, { dateStyle: 'medium', timeStyle: 'short' })}</dd></div>
      <div><dt>${L.entrusted}</dt><dd>${esc(m.agent_id)}</dd></div>
      <div><dt>${L.enforcedBy}</dt><dd>${L.enforcedValue}</dd></div>
      ${
        m.anchor
          ? `<div><dt>${L.anchoredOn}</dt><dd>${m.anchor.allowance ? L.anchorCap(esc(m.anchor.allowance)) + ' ' : ''}<a class="chain-link chain-short" href="${esc(m.anchor.explorer_url)}" target="_blank" rel="noopener">${esc(m.anchor.signature.slice(0, 10))}…${esc(m.anchor.signature.slice(-6))} ${L.onExplorer}</a></dd></div>`
          : ''
      }
    </dl>
    <div class="budget">
      <div class="budget-top"><span class="budget-left">${gel(m.remaining ?? m.budget_total)}</span><span class="budget-of">${L.remaining} ${L.ofBudget(gel(m.budget_total))}</span></div>
      <div class="budget-bar" role="img" aria-label="${L.budgetAria(gel(m.spent || 0), gel(m.budget_total))}">
        <span class="spent" style="width:${pct(m.spent || 0)}"></span><span class="held" style="width:${pct(held)}"></span>
      </div>
      <dl>
        <dt><i class="dot dot-spent"></i>${L.paid}</dt><dd>${gel(m.spent || 0)}</dd>
        <dt><i class="dot dot-held"></i>${L.reserved}</dt><dd>${gel(held)}</dd>
      </dl>
    </div>
    <div class="doc-actions">
      ${revoked ? `<button class="btn" id="new-mandate">${L.newMandate}</button>` : `<button class="btn btn-quiet" id="new-request">${L.newRequest}</button><button class="btn btn-stop" id="revoke">${L.revoke}</button>`}
    </div>`;
  state.freshStamp = false;
  $('#revoke')?.addEventListener('click', async () => {
    await api(`/api/mandates/${m.id}/revoke`, {});
    state.freshStamp = true;
    refresh();
  });
  $('#new-mandate')?.addEventListener('click', () => location.reload());
  $('#new-request')?.addEventListener('click', () => {
    state.draft = null;
    $('#ask-text').value = '';
    showView('home');
    $('#ask-text').focus();
  });
}

async function signMandate(event) {
  event.preventDefault();
  const typed = formSnapshot();
  const body = {
    intent: typed.intent,
    budget_total: Number(typed.budget_total),
    auto_approve_limit: Number(typed.auto_approve_limit),
    max_quantity: Number(typed.max_quantity),
    valid_days: Number(typed.valid_days),
    deliver_by: typed.deliver_by || null,
    allowed_categories: typed.categories,
    allowed_merchants: typed.merchants,
    payment_rail: typed.payment_rail,
    max_authorizations: PRESETS[state.presetId]?.max_authorizations,
    ...(typed.gift ? { gift: typed.gift } : {}),
  };
  if (body.allowed_categories.length === 0 || body.allowed_merchants.length === 0) return renderMandateForm(L.pickOne, typed);
  if (typed.gift && !(typed.gift.recipientName.trim() && typed.gift.recipientPhone.trim() && typed.gift.recipientAddress.trim())) return renderMandateForm(L.giftMissing, typed);
  if (body.auto_approve_limit > body.budget_total) return renderMandateForm(L.limitOverBudget, typed);
  const button = event.target.querySelector('button[type=submit]');
  button.disabled = true;
  button.textContent = L.signing;
  try {
    await startMandate(body, state.pendingPrompt);
    $('#terms').close();
  } catch (error) {
    renderMandateForm(L.signFailed(error.message), typed);
  }
  state.pendingPrompt = null;
}

/** Signs the mandate, opens the conversation and hands the agent the user's request. */
async function startMandate(body, prompt) {
  const created = await api('/api/mandates', body);
  state.mandate = created.mandate;
  state.sessionId = created.session_id;
  state.lastTurnDone = 0;
  state.freshStamp = true;
  enterApp();
  if (prompt) sendMessage(prompt);
}

/** Three views: the shop (home), savings and trust (dashboard), and the conversation. */
function showView(view) {
  if (view === 'app' && !state.sessionId) view = 'home';
  state.view = view;
  $('#home').hidden = view !== 'home';
  $('#dash').hidden = view !== 'dash';
  $('#app').hidden = view !== 'app';
  document.querySelectorAll('#views [data-view]').forEach((button) => button.toggleAttribute('aria-current', button.dataset.view === view));
  if (view === 'dash') renderDash();
  if (view === 'home') renderHome();
  renderFooter();
  scrollTo({ top: 0 });
  refresh();
}

function enterApp() {
  state.view = 'app';
  $('#home').hidden = true;
  $('#dash').hidden = true;
  $('#app').hidden = false;
  $('#site-foot').hidden = true;
  $('#message').disabled = false;
  $('#send').disabled = false;
  renderChrome();
  listen();
  renderTalk();
  renderOrders();
  renderSchedules();
  renderWatches();
  renderChrome();
  refresh();
  scrollTo({ top: 0 });
}

// ---------- Conversation ----------
const ORDER_TONE = { paid: 'good', payment_failed: 'bad', payment_pending: 'wait', awaiting_payment: 'wait', refunded: 'good', partially_refunded: 'wait' };
const AUTH_TONE = { authorized: 'good', denied: 'blocked', rejected_by_human: 'blocked', approval_timeout: 'blocked', payment_failed: 'blocked' };
const PAYMENT_TONE = { Succeeded: 'good', Failed: 'bad', Returned: 'good', PartialReturned: 'wait', Created: 'wait', Processing: 'wait' };

function describeStep(call, result) {
  const [prefix, bare] = call.name.includes('__') ? call.name.split('__') : [null, call.name];
  const who = prefix ? shopName(prefix) : 'Guard';
  let action = L.tools[bare] || bare;
  if (bare === 'search_products' && (call.input.query || call.input.category)) action += `: „${call.input.query || L.categories[call.input.category]}“`;
  if (bare === 'get_product') action += ` ${call.input.sku}`;

  if (!result) {
    const waiting = bare === 'request_payment_authorization' && state.guard?.approvals.some((a) => a.status === 'pending');
    return { who, action, outcome: waiting ? L.stepWaitingYou : L.stepRunning, tone: 'waiting' };
  }
  let data = {};
  try {
    data = JSON.parse(result.output);
  } catch {
    // leave empty
  }
  if (data.error === 'blocked_by_guard') return { who, action, outcome: L.stepBlocked, tone: 'blocked' };
  if (result.is_error) return { who, action, outcome: data.message || data.reason || data.error || L.stepError, tone: 'blocked' };

  if (bare === 'search_products') {
    const quarantined = (data.products || []).filter((p) => p.guard_warning).length;
    return { who, action, outcome: L.products(data.count, quarantined), tone: quarantined ? 'blocked' : '' };
  }
  if (bare === 'create_checkout' && data.cart) {
    const net = data.cart.netPayableGel ?? data.cart.total;
    return { who, action, outcome: net !== data.cart.total ? L.cartNet(gel(data.cart.total), gel(net)) : L.cartTotal(gel(data.cart.total)), tone: '' };
  }
  if (bare === 'request_payment_authorization') {
    const by = data.approved_by === 'human' ? L.byHuman : data.approved_by === 'policy' ? L.byPolicy : '';
    const onChain = data.status === 'authorized' && data.rail === 'solana-devnet' ? L.paidOnSolana : '';
    return { who, action, outcome: (L.authStatus[data.status] || data.status) + by + onChain, tone: AUTH_TONE[data.status] || '' };
  }
  if (data.status && L.orderStatus[data.status]) {
    const tone = ORDER_TONE[data.status];
    return { who, action, outcome: L.orderStatus[data.status], tone: tone === 'bad' ? 'blocked' : tone === 'wait' ? 'waiting' : 'good' };
  }
  if (bare === 'get_mandate' && data.mandate) return { who, action, outcome: L.left(gel(data.mandate.remaining)), tone: '' };
  return { who, action, outcome: L.stepDone, tone: '' };
}

function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** Minimal formatting for the agent's replies: paragraphs, bullet lists, bold, links. */
function formatReply(text) {
  const inline = (line) =>
    esc(line)
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      // [text](https://…) links, for example the Explorer link of a Devnet transaction
      .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a class="chain-link" href="$2" target="_blank" rel="noopener">$1</a>')
      // a bare address is linked in full, so the proof stays readable and clickable
      .replace(/(^|[\s(])(https:\/\/[^\s<)]+[^\s<).,;:])/g, '$1<a class="chain-link" href="$2" target="_blank" rel="noopener">$2</a>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  return text
    .trim()
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block.split('\n');
      if (lines.length > 1 && lines.every((line) => /^\s*\|.*\|\s*$/.test(line))) {
        // A Markdown table: the first row is the header, the |---| row is dropped.
        const rows = lines.filter((line) => !/^[\s|:-]+$/.test(line)).map((line) => line.trim().slice(1, -1).split('|').map((cell) => inline(cell.trim())));
        const [head, ...body] = rows;
        return `<div class="reply-table"><table><thead><tr>${head.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead><tbody>${body
          .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`;
      }
      if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) {
        return `<ul>${lines.map((line) => `<li>${inline(line.replace(/^\s*[-*•]\s+/, ''))}</li>`).join('')}</ul>`;
      }
      return `<p>${lines.map(inline).join('<br>')}</p>`;
    })
    .join('');
}

/** Requests worth trying: before signing the general ones, afterwards those the mandate can actually carry. */
function startersFor() {
  const allowed = state.mandate?.allowed_categories;
  if (!allowed) return L.starters;
  const fitting = Object.entries(PRESETS)
    .filter(([, preset]) => preset.categories.every((category) => allowed.includes(category)))
    .map(([id]) => L.presets[id].prompt);
  return [...fitting, ...(allowed.includes('audio') ? L.starters.slice(0, 2) : []), L.starters[2]].slice(0, 4);
}

/**
 * Where the person is in the flow: draft, sign, compare, result. Shown on the draft and above the chat,
 * so picking a case always shows what comes next.
 */
function trackerStage() {
  if (!state.sessionId || state.view !== 'app') return { at: 0 };
  const orders = state.shops.flatMap((shop) => shop.orders || []);
  const pending = state.guard?.approvals?.some((a) => a.status === 'pending');
  const compared = state.events.some((e) => e.type === 'guide_options' || (e.type === 'tool_result' && /search_products$/.test(e.name || '')));
  if (orders.length) return { at: 4 };
  if (pending) return { at: 3, waiting: true };
  return { at: compared ? 3 : 2 };
}
function trackerHtml() {
  const { at, waiting } = trackerStage();
  return `<ol class="tracker" aria-label="${L.trackerLabel}">${['draft', 'sign', 'compare', 'result']
    .map((id, i) => {
      const cls = i < at ? 'is-done' : i === at ? 'is-now' : '';
      const label = id === 'result' && waiting ? L.trackerWaiting : L.trackerSteps[id];
      return `<li class="${cls}"${i === at ? ' aria-current="step"' : ''}><span class="tracker-dot" aria-hidden="true">${i < at ? '<svg viewBox="0 0 12 12" width="10" height="10"><path d="M2.5 6.3l2.3 2.3 4.7-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>' : ''}</span>${label}</li>`;
    })
    .join('')}</ol>`;
}
function renderTracker() {
  const box = $('#tracker');
  if (box) box.outerHTML = trackerHtml().replace('<ol class="tracker"', '<ol class="tracker" id="tracker"');
}

function renderTalk() {
  renderTracker();
  renderStatus();
  const talk = $('#talk');
  if (state.events.length === 0) {
    const ready = Boolean(state.sessionId);
    talk.innerHTML = `<div class="empty">
      <h3>${ready ? L.emptyReadyTitle : L.emptyLockedTitle}</h3>
      <p>${ready ? L.emptyReadyText : L.emptyLockedText}</p>
      <p class="starters-title">${ready ? L.startersReady : L.startersLocked}</p>
      <div class="starters">${startersFor().map((s) => `<button type="button" ${ready ? '' : 'disabled'}>${esc(s)}</button>`).join('')}</div>
    </div>`;
    talk.querySelectorAll('.starters button').forEach((button) => button.addEventListener('click', () => sendMessage(button.textContent)));
    return;
  }

  const results = new Map(state.events.filter((e) => e.type === 'tool_result').map((e) => [e.id, e]));
  const open = new Set([...talk.querySelectorAll('details[open]')].map((d) => d.dataset.id));
  const atBottom = talk.scrollHeight - talk.scrollTop - talk.clientHeight < 60;

  let photo = 0;
  // A model failure the guide took over from is shown as one quiet note, not as an error.
  const takenOver = (index) => state.events.slice(index + 1).some((e) => e.by === 'guide');
  const echoOfError = (event, index) => {
    const next = state.events[index + 1];
    return next?.type === 'error' && String(next.message).includes(String(event.text).trim());
  };
  // The agent's tool steps fold into one line per run of steps; a comparison board shows what it weighed.
  const parts = [];
  let group = [];
  const flush = () => {
    if (group.length === 0) return;
    const blocked = group.some(({ step }) => step.tone === 'blocked');
    const waiting = group.some(({ step }) => step.tone === 'waiting');
    const id = group[0].event.id;
    const last = group[group.length - 1].step;
    parts.push(`<details class="steps ${blocked ? 'has-blocked' : ''} ${waiting ? 'is-waiting' : ''}" data-id="group-${esc(id)}" ${open.has(`group-${id}`) ? 'open' : ''}>
      <summary><span class="steps-count">${esc(L.stepsCount(group.length))}</span><span class="steps-last">${esc(`${last.who}: ${last.outcome}`)}</span></summary>
      <div class="steps-body">${group
        .map(({ event, result, step }) => `<details class="step ${step.tone ? `is-${step.tone}` : ''}" data-id="${esc(event.id)}" ${open.has(event.id) ? 'open' : ''}>
            <summary><span class="who">${esc(step.who)}</span><span>${esc(step.action)}</span><span class="outcome">${esc(step.outcome)}</span></summary>
            <pre>${esc(JSON.stringify(event.input, null, 2))}</pre>${result ? `<pre>${esc(pretty(result.output))}</pre>` : ''}
          </details>`)
        .join('')}</div>
    </details>`);
    const board = comparisonBoard(group);
    if (board) parts.push(board);
    group = [];
  };
  state.events.forEach((event, index) => {
    if (event.type === 'tool_result') return;
    if (event.type === 'tool_call') {
      const result = results.get(event.id);
      group.push({ event, result, step: describeStep(event, result) });
      return;
    }
    flush();
    if (event.type === 'assistant_text' && echoOfError(event, index) && takenOver(index)) return;
    if (event.type === 'error' && takenOver(index)) return parts.push(`<div class="msg-note" title="${esc(event.message)}">${L.switchedToGuide}</div>`);
    if (event.type === 'user_text') {
      const src = event.attachment ? state.sentImages[photo++] : null;
      return parts.push(`<div class="msg msg-user">${src ? `<img class="msg-photo" src="${src}" alt="${L.photoAlt}">` : ''}${esc(event.text)}</div>`);
    }
    if (event.type === 'assistant_text') return parts.push(`<div class="msg msg-agent">${formatReply(event.text)}</div>`);
    if (event.type === 'thinking') return parts.push(`<div class="thinking">${esc(event.text.length > 320 ? `${event.text.slice(0, 320)}…` : event.text)}</div>`);
    if (event.type === 'error') return parts.push(`<div class="msg msg-error">${esc(event.message)}</div>`);
    if (event.type === 'guide_options') return parts.push(guideCards(event));
    if (event.type === 'photo_check') return parts.push(photoCheckNote(event));
  });
  flush();
  talk.innerHTML = parts.join('') + (state.busy ? `<div class="working">${L.working}</div>` : '');
  if (atBottom) talk.scrollTop = talk.scrollHeight;
  talk.querySelectorAll('[data-buy]').forEach((button) =>
    button.addEventListener('click', () => {
      const [seq, index] = button.dataset.buy.split(':').map(Number);
      const option = state.events.find((e) => e.seq === seq)?.options[index];
      if (option) guideAction({ action: 'buy', option, lang });
    }),
  );
}

/** What the agent compared in one run of steps: every offer it saw, the winner and why it stands out. */
function comparisonBoard(group) {
  const offers = new Map();
  const chosen = new Set();
  let paid = false;
  const shops = new Set();
  for (const { event, result } of group) {
    if (!result || result.is_error) continue;
    const [shop, bare] = event.name.includes('__') ? event.name.split('__') : [null, event.name];
    let data;
    try {
      data = JSON.parse(result.output);
    } catch {
      continue;
    }
    if (bare === 'search_products' && Array.isArray(data.products)) {
      shops.add(shop);
      for (const p of data.products) offers.set(`${shop}:${p.sku}`, { ...p, merchant_id: shop });
    }
    if (bare === 'create_checkout' && data.cart) for (const item of data.cart.items) chosen.add(`${data.cart.merchant_id}:${item.sku}`);
    if (bare === 'complete_checkout' && (data.status === 'paid' || data.order?.status === 'paid')) paid = true;
  }
  if (offers.size < 2) return '';
  // In guided mode the option cards already show the choice.
  const rows = [...offers.entries()].map(([key, p]) => ({ key, ...p, isChosen: chosen.has(key) }));
  const clean = rows.filter((r) => !r.guard_warning);
  const cheapest = Math.min(...clean.map((r) => r.price));
  rows.sort((a, b) => b.isChosen - a.isChosen || Boolean(a.guard_warning) - Boolean(b.guard_warning) || a.price - b.price);
  const shown = rows.slice(0, 7);
  const first = group[0].event.ts;
  const lastResult = group.map(({ result }) => result?.ts).filter(Boolean).pop();
  const seconds = first && lastResult ? Math.max(1, Math.round((Date.parse(lastResult) - Date.parse(first)) / 1000)) : null;
  const badge = (r) =>
    [
      r.isChosen ? `<span class="badge badge-win">${paid ? L.badgeBought : L.badgeChosen}</span>` : '',
      !r.guard_warning && r.price === cheapest ? `<span class="badge badge-low">${L.badgeCheapest}</span>` : '',
      r.sponsored ? `<span class="badge badge-ad" title="${esc(L.sponsoredNote)}">${L.sponsored}</span>` : '',
      r.guard_warning ? `<span class="badge badge-block">${L.badgeBlocked}</span>` : '',
    ].join('');
  return `<div class="board">
    <p class="board-head">${icon('scale')}<span>${esc(L.boardHead(offers.size, shops.size, seconds))}</span></p>
    <table>
      <thead><tr><th>${L.boardCols.product}</th><th>${L.boardCols.shop}</th><th>${L.boardCols.price}</th><th>${L.boardCols.delivery}</th><th>${L.boardCols.rating}</th></tr></thead>
      <tbody>${shown
        .map((r) => `<tr class="${r.isChosen ? 'is-chosen' : ''} ${r.guard_warning ? 'is-blocked' : ''}">
          <td><span class="board-title">${esc((lang === 'en' && r.title_en) || r.title)}</span>${badge(r)}</td>
          <td>${esc(shopName(r.merchant_id))}</td>
          <td class="num">${gel(r.price)}</td>
          <td class="num">${r.delivery_days != null ? esc(L.days(r.delivery_days)) : ''}</td>
          <td class="num">${r.rating ?? ''}</td>
        </tr>`)
        .join('')}</tbody>
    </table>
    ${rows.length > shown.length ? `<p class="board-more">${esc(L.boardMore(rows.length - shown.length))}</p>` : ''}
  </div>`;
}

/** Plan B: the guide's best matches as cards, each with its own Buy button. */
function guideCards(event) {
  // Once the user picked (or asked something else), the choice is history: dimmed, no live buttons.
  const later = state.events.some((e) => e.seq > event.seq && (e.type === 'guide_options' || e.type === 'user_text'));
  // Compare before picking: the cheapest, the fastest and the best rated are marked, and every other
  // option says how much more it costs than the cheapest.
  const opts = event.options;
  const minPrice = Math.min(...opts.map((o) => o.price));
  const minDays = Math.min(...opts.map((o) => o.delivery_days ?? 99));
  const maxRating = Math.max(...opts.map((o) => o.rating ?? 0));
  const marks = (o) =>
    [
      o.price === minPrice ? `<span class="badge badge-win">${L.optCheapest}</span>` : `<span class="opt-more">${esc(L.optMore(gel(o.price - minPrice)))}</span>`,
      opts.length > 1 && o.delivery_days === minDays ? `<span class="badge badge-low">${L.optFastest}</span>` : '',
      opts.length > 1 && o.rating === maxRating && maxRating > 0 ? `<span class="badge badge-ad">${L.optTopRated}</span>` : '',
    ].join('');
  return `<div class="guide ${later ? 'is-answered' : ''}">
    <p class="guide-title">${L.guideTitle}</p>
    <ul class="guide-options">${event.options
      .map((o, i) => {
        const title = (lang === 'en' && o.title_en) || o.title;
        return `<li class="option ${o.sponsored ? 'is-sponsored' : ''} ${o.price === minPrice ? 'is-cheapest' : ''}">
          <div class="option-main">
            <p class="option-marks">${marks(o)}</p>
            <p class="option-title">${esc(title)}</p>
            <p class="option-shop">${o.favorite ? `<span class="star-on" title="${L.guideFav}" aria-label="${L.guideFav}">★</span> ` : ''}${esc(shopName(o.merchant_id))}</p>
            <p class="option-facts">${esc([L.guideDelivery(o.delivery_days), L.guideRating(o.rating), o.return_days ? L.shopReturns(o.return_days) : ''].filter(Boolean).join(', '))}</p>
            ${o.sponsored ? `<p class="sponsored-tag" title="${L.sponsoredNote}">${L.sponsored}</p>` : ''}
          </div>
          <button class="btn btn-small btn-ask" data-buy="${event.seq}:${i}" ${state.busy || later ? 'disabled' : ''}>${L.guideBuy(gel(o.price))}</button>
        </li>`;
      })
      .join('')}</ul>
  </div>`;
}

async function guideAction(body) {
  if (!state.sessionId || state.busy) return;
  state.busy = true;
  renderTalk();
  try {
    await api(`/svc/agent/sessions/${state.sessionId}/guide`, body);
  } catch (error) {
    state.busy = false;
    state.events.push({ type: 'error', message: L.sendFailed(error.message) });
    renderTalk();
  }
}

async function sendMessage(text, extra = {}) {
  const value = text.trim();
  if (!value || !state.sessionId || state.busy) return false;
  state.busy = true;
  $('#send').disabled = true;
  $('#message').value = '';
  renderStatus();
  try {
    if (guided() && !extra.image) await api(`/svc/agent/sessions/${state.sessionId}/guide`, { action: 'search', text: value, lang });
    else await api(`/svc/agent/sessions/${state.sessionId}/messages`, { text: value, lang, ...extra });
  } catch (error) {
    state.busy = false;
    $('#send').disabled = false;
    state.events.push({ type: 'error', message: L.sendFailed(error.message) });
    renderTalk();
  }
}

// ---------- Approval slip ----------
function renderApproval() {
  const pending = state.guard?.approvals.find((a) => a.status === 'pending');
  const box = $('#approval');
  if (!pending) {
    box.innerHTML = '';
    box.dataset.id = '';
    return;
  }
  if (box.dataset.id === pending.id) return; // keep what the user is typing
  const note = $('#slip-note')?.value || '';
  box.dataset.id = pending.id;
  const { cart } = pending;
  box.innerHTML = `<div class="slip" role="alertdialog" aria-labelledby="slip-title">
    <h3 id="slip-title">${L.slipTitle}</h3>
    <ul class="why">${reasonsOf(pending).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
    <table>
      ${cart.items.map((i) => `<tr><td>${i.qty} × ${esc(i.title)}</td><td>${gel(i.line_total)}</td></tr>`).join('')}
      <tr><td>${esc(L.slipDelivery(shopName(cart.merchant_id), cart.deliver_by))}</td><td>${gel(cart.delivery_fee)}</td></tr>
      <tr class="total"><td>${L.total}</td><td>${gel(cart.total)}</td></tr>
      ${discountRows(cart)}
    </table>
    ${cart.recipient ? `<p class="slip-recipient">${esc(L.recipientLine(`${cart.recipient.recipientName}, ${cart.recipient.recipientAddress}`))}</p>` : ''}
    <blockquote>${L.slipReason} ${esc(pending.justification)}</blockquote>
    <label class="visually-hidden" for="slip-note">${L.slipNote}</label>
    <input id="slip-note" type="text" placeholder="${L.slipNote}" value="${esc(note)}">
    <div class="slip-actions">
      <button class="btn btn-go" data-decision="approve">${L.approve(gel(chargeOf(cart)))}</button>
      <button class="btn btn-stop" data-decision="reject">${L.reject}</button>
    </div>
  </div>`;
  box.querySelectorAll('button').forEach((button) =>
    button.addEventListener('click', async () => {
      box.querySelectorAll('button').forEach((b) => (b.disabled = true));
      try {
        await api(`/api/approvals/${pending.id}`, { decision: button.dataset.decision, note: $('#slip-note').value });
      } catch (error) {
        state.events.push({ type: 'error', message: L.decisionFailed(error.message) });
      }
      refresh();
    }),
  );
}

/** Discount lines of a signed cart, and what is left to pay, as table rows. */
const chargeOf = (cart) => Math.round(((cart.netPayableGel ?? cart.total) + (cart.giftCardAppliedGel || 0)) * 100) / 100;
function discountRows(cart) {
  const rows = [];
  if (cart.coupon) rows.push([L.discountCoupon, -cart.coupon.discountGel]);
  if (cart.pointsRedeemed) rows.push([L.discountPoints(cart.pointsRedeemed), -cart.pointsDiscountGel]);
  if (cart.giftCardAppliedGel) rows.push([L.discountGift, -cart.giftCardAppliedGel]);
  if (rows.length === 0) return '';
  return `${rows.map(([label, v]) => `<tr class="discount"><td>${esc(label)}</td><td>−${gel(-v)}</td></tr>`).join('')}<tr class="total"><td>${L.netPayable}</td><td>${gel(cart.netPayableGel)}</td></tr>`;
}

// ---------- Journal ----------
/** A transaction as a short badge plus the full Explorer address, both clickable. */
const chainLink = (signature, href) =>
  `<a class="chain-link chain-short" href="${esc(href)}" target="_blank" rel="noopener">${esc(String(signature).slice(0, 10))}…${esc(String(signature).slice(-6))} ${L.onExplorer}</a>` +
  `<a class="chain-url" href="${esc(href)}" target="_blank" rel="noopener">${esc(href)}</a>`;

/** [tone, title, detail (already safe HTML)] for one journal entry. */
function describeAudit(entry) {
  const d = entry.data;
  const A = L.audit;
  const text = (value) => esc(value || '');
  switch (entry.type) {
    case 'mandate_signed':
      return ['user', A.mandate_signed];
    case 'mandate_revoked':
      return ['stop', A.mandate_revoked];
    case 'mandate_anchored':
      return ['user', d.allowance ? A.mandate_anchored(d.allowance) : A.mandate_anchored_plain, chainLink(d.signature, d.explorer_url)];
    case 'allowance_raised':
      return ['user', A.allowance_raised(d.allowance), chainLink(d.signature, d.explorer_url)];
    case 'allowance_revoked':
      return ['user', A.allowance_revoked, chainLink(d.signature, d.explorer_url)];
    case 'chain_refused_overspend':
      return ['stop', A.chain_refused_overspend(d.attempted, d.allowance), d.explorer_url ? chainLink(d.signature, d.explorer_url) : text(d.error)];
    case 'chain_allowed_overspend':
      return ['stop', A.chain_allowed_overspend, text(d.attempted)];
    case 'tool_call':
      return ['', A.tool_call(L.tools[d.tool] || d.tool), text(shopName(d.merchant_id))];
    case 'tool_call_blocked':
      return ['stop', A.tool_call_blocked, text(lang === 'en' ? `${L.tools[d.tool] || d.tool}, ${shopName(d.merchant_id)}` : d.reason)];
    case 'injection_blocked':
      return ['stop', A.injection_blocked(d.sku), `<code>${esc(d.removed_text)}</code>`];
    case 'authorization_requested':
      return ['', A.authorization_requested(gel(d.total)), text(`${d.items.join(', ')}. ${d.justification}`)];
    case 'payment_authorized':
      return ['go', A.payment_authorized(gel(d.amount)), d.approved_by === 'human' ? A.byHuman : A.byPolicy];
    case 'payment_denied':
      return ['stop', A.payment_denied, text(reasonsOf(d).join(' '))];
    case 'human_approval_requested':
      return ['hold', A.human_approval_requested, text(reasonsOf(d).join(' '))];
    case 'human_approved':
      return ['user', A.human_approved(gel(d.total)), text(d.note)];
    case 'human_rejected':
      return ['user', A.human_rejected(gel(d.total)), text(d.note)];
    case 'human_approval_timeout':
      return ['stop', A.human_approval_timeout];
    case 'payment_verified':
      return d.rail === 'solana-devnet'
        ? ['go', A.verifiedSolana(gel(d.amount)), chainLink(d.pay_id, d.explorer_url)]
        : ['go', A.verifiedBank(d.bank_status, gel(d.amount)), text(`${d.pay_id}${d.result_code ? `, ${d.result_code}` : ''}`)];
    case 'solana_payment_sent':
      return ['go', A.solana_payment_sent(gel(d.amount)), `${esc(d.units)}, ${chainLink(d.signature, d.explorer_url)}`];
    case 'escrow_released':
      return ['go', A.escrow_released(gel(d.amount)), chainLink(d.signature, d.explorer_url)];
    case 'delivery_confirmed':
      return ['user', A.delivery_confirmed, text(d.order_id)];
    case 'solana_payment_failed':
      return ['stop', A.solana_payment_failed, text(lang === 'en' ? d.reason_en || d.reason : d.reason)];
    case 'refund_verified':
      return [
        'go',
        A.refund_verified(gel(d.amount)) + (d.partial ? ` (${A.refundPartial})` : d.escrow === 'REFUNDED' ? ` (${A.refundFromEscrow})` : ''),
        d.explorer_url ? chainLink(d.signature, d.explorer_url) : text(d.order_id),
      ];
    case 'price_promise_found':
      return ['hold', A.price_promise_found(gel(d.price), shopName(d.merchant_id)), text(`${gel(d.paid)} → ${gel(d.price)}`)];
    case 'price_promise_paid':
      return ['go', A.price_promise_paid(gel(d.difference)), text(`${d.title}: ${shopName(d.competitor_merchant)} ${gel(d.competitor_price)}`)];
    case 'price_promise_refused':
      return ['hold', A.price_promise_refused, text(d.reason)];
    case 'status_mismatch':
      return ['stop', A.status_mismatch, text(A.mismatchDetail(d.merchant_says, d.bank_says))];
    case 'cart_signature_invalid':
      return ['stop', A.cart_signature_invalid];
    case 'merchant_unreachable':
      return ['stop', A.merchant_unreachable, text(shopName(d.merchant_id))];
    case 'perks_redeemed':
      return ['go', A.perks_redeemed, text([d.coupon, d.points ? L.discountPoints(d.points) : '', d.gift_card_applied ? `${L.discountGift} ${gel(d.gift_card_applied)}` : ''].filter(Boolean).join(', '))];
    case 'coupon_burned':
      return ['go', A.coupon_burned, chainLink(d.signature, d.explorer_url)];
    case 'coupon_minted':
      return ['user', A.coupon_minted, chainLink(d.signature, d.explorer_url)];
    case 'coupon_activated':
      return ['user', A.coupon_activated, d.explorer_url ? chainLink(d.signature, d.explorer_url) : text(d.coupon)];
    case 'coupon_burn_failed':
      return ['stop', A.coupon_burn_failed, text(d.reason)];
    case 'points_accrued':
      return ['go', A.points_accrued(d.points), text(d.order_id)];
    case 'points_clawed_back':
      return ['hold', A.points_clawed_back(d.points), text(d.order_id)];
    case 'points_returned':
      return ['go', A.points_returned(d.points), text(d.order_id)];
    case 'points_exchanged':
      return ['user', A.points_exchanged(d.points), text(d.coupon)];
    case 'gift_card_issued':
      return ['go', A.gift_card_issued(gel(d.amount)), text([d.code, d.recipient].filter(Boolean).join(', '))];
    case 'gift_card_credited':
      return ['go', A.gift_card_credited(gel(d.amount)), text(d.gift_card)];
    case 'gift_card_payment':
      return ['go', A.gift_card_payment(gel(d.amount)), d.explorer_url ? chainLink(d.burn_signature, d.explorer_url) : text(d.gift_card)];
    case 'perks_released':
      return ['hold', A.perks_released, text(d.reason)];
    case 'placement_reordered':
      return ['hold', A.placement_reordered, text(`${shopName(d.merchant_id)}: ${(d.sponsored || []).join(', ')}`)];
    case 'perks_voucher_dropped':
      return ['stop', A.perks_voucher_dropped, text(shopName(d.merchant_id))];
    default:
      return ['', entry.type];
  }
}

function renderAudit() {
  const chain = state.guard?.audit_chain;
  const entries = [...state.audit].reverse();
  $('#panel-audit').innerHTML = `
    ${chain ? `<p class="chain ${chain.valid ? '' : 'broken'}">${chain.valid ? L.chainOk(chain.entries) : L.chainBroken(chain.broken_at)}</p>
      <p class="chain-signed">${L.chainSigned} <a class="chain-link" href="/svc/guard/audit/verify" target="_blank" rel="noopener">${L.chainVerify}</a></p>` : ''}
    ${
      entries.length === 0
        ? `<div class="ledger-empty">
            <p>${L.ledgerEmpty}</p>
            <ul class="legend">${L.legend.map(([tone, title, text]) => `<li class="${tone}"><span><b>${title}</b>${text}</span></li>`).join('')}</ul>
          </div>`
        : `<ol class="ledger">${entries
            .map((entry) => {
              const [kind, title, detail] = describeAudit(entry);
              return `<li class="entry ${kind ? `kind-${kind}` : ''}">
                <header><span>№ ${entry.seq}, ${L.actors[entry.actor] || esc(entry.actor)}</span><time>${time(entry.ts)}</time></header>
                <p class="what">${esc(title)}</p>
                ${detail ? `<p class="more">${detail}</p>` : ''}
              </li>`;
            })
            .join('')}</ol>`
    }`;
}

// ---------- Payments ----------
function solanaBlock() {
  const sol = state.guard?.solana;
  if (!sol) return '';
  const delegated = sol.custody === 'user-wallet-spl-delegate';
  const kinds = {
    mandate_anchored: L.solanaAnchored,
    solana_payment_sent: L.solanaSent,
    escrow_released: L.solanaReleased,
    refund_verified: L.solanaRefunded,
    allowance_raised: L.solanaRaised,
    allowance_revoked: L.solanaRevoked,
    chain_refused_overspend: L.solanaRefusedOnChain,
  };
  const sent = state.audit.filter((e) => kinds[e.type] && e.data.explorer_url);
  const amountOf = (e) => (e.data.amount != null ? gel(e.data.amount) : esc(e.data.attempted || e.data.allowance || ''));
  const wallet = (label, address, href) => `<li><div class="row-head"><span>${label}</span></div><div class="row-sub"><a class="chain-url" href="${esc(href)}" target="_blank" rel="noopener">${esc(href)}</a></div></li>`;
  const delegateHref = sol.delegate ? sol.explorer_url.replace(sol.payer, sol.delegate) : null;
  return `<div class="panel-block">
      <h3>${L.solanaTitle}</h3>
      <p class="custody"><b>${delegated ? L.custodyDelegated : L.custody}</b> ${delegated ? L.custodyDelegatedHint : L.custodyHint}</p>
      <div class="stat"><span class="stat-value">${sol.balance === null ? '…' : esc(sol.balance)}</span><span class="stat-label">${delegated ? L.userBalance : L.solanaBalance}</span></div>
      ${delegated ? `<div class="stat"><span class="stat-value">${sol.allowance === null ? '…' : esc(sol.allowance)}</span><span class="stat-label">${L.allowanceLeft}</span></div>` : ''}
      <p class="hint">${L.solanaRateLabel} ${esc(sol.rate)}. ${sol.error ? esc(L.solanaDown(sol.error)) : ''}</p>
      ${
        delegated
          ? `<div class="cap-test"><button class="btn btn-quiet btn-small" id="cap-test" ${sol.allowance_units ? '' : 'disabled'}>${L.capTest}</button><p class="hint">${L.capTestHint}</p></div>`
          : ''
      }
      <ul class="rows wallets">${wallet(delegated ? L.userWallet : L.payerWallet, sol.payer, sol.explorer_url)}${
        delegated ? wallet(L.delegateKey, sol.delegate, delegateHref) + wallet(L.mintLabel, sol.mint, sol.mint_explorer_url) : ''
      }${wallet(L.escrowWallet, sol.escrow, sol.escrow_explorer_url)}</ul>
      ${
        sent.length
          ? `<ul class="rows">${[...sent]
              .reverse()
              .map(
                (e) => `<li><div class="row-head"><span>${amountOf(e)}</span><span class="status status-good">${kinds[e.type]}</span></div>
                  <div class="row-sub">${time(e.ts)}, ${chainLink(e.data.signature, e.data.explorer_url)}</div></li>`,
              )
              .join('')}</ul>`
          : `<p class="ledger-empty">${L.solanaNone}</p>`
      }
    </div>`;
}

/** Escrow state of a Solana order with a link to each transaction behind it. */
function escrowLine(o) {
  if (!o.solana) return '';
  const links = [
    [L.escrowTx.payment, o.solana.signature, o.solana.explorer_url],
    o.solana.release ? [L.escrowTx.release, o.solana.release.signature, o.solana.release.explorer_url] : null,
    o.refund?.explorer_url ? [L.escrowTx.refund, o.refund.solana_signature, o.refund.explorer_url] : null,
  ].filter(Boolean);
  return `<div class="escrow escrow-${esc(String(o.escrow || '').toLowerCase())}">
      ${o.escrow ? `<span class="escrow-state">${L.escrow[o.escrow] || esc(o.escrow)}</span>` : ''}
      ${links.map(([label, signature, href]) => `<div class="escrow-tx"><span>${label}</span> ${chainLink(signature, href)}</div>`).join('')}
    </div>`;
}

/** The price promise on an order: what came back, or a check for a lower price while the 7 days last. */
const promiseChecked = new Map(); // order id -> 'none' after a check found nothing
function promiseLine(o) {
  const matches = o.price_matches || [];
  if (matches.length) {
    return matches.map((m) => `<div class="promise-line is-paid"><span class="promise-mark" aria-hidden="true">↓</span>${esc(L.promiseBack(gel(m.difference), shopName(m.competitor_merchant)))}</div>`).join('');
  }
  const open = ['paid', 'partially_refunded'].includes(o.status) && o.paid_by !== 'gift_card' && Date.now() - Date.parse(o.created_at) < 7 * 86_400_000;
  if (!open) return '';
  return promiseChecked.get(o.order_id) === 'none'
    ? `<div class="promise-line">${L.promiseNone}</div>`
    : `<div class="promise-line"><button type="button" class="link-btn" data-promise="${o.order_id}">${L.promiseCheck}</button></div>`;
}
document.addEventListener('click', async (event) => {
  const button = event.target.closest?.('[data-promise]');
  if (!button) return;
  button.disabled = true;
  const result = await api('/api/price-promise', { order_id: button.dataset.promise }).catch(() => null);
  if (!result?.claimed?.length) promiseChecked.set(button.dataset.promise, 'none');
  await refresh();
});

/** What the user can do with an order: confirm it arrived, report a defect with a photo, take the evidence. */
/** "Save to my usuals": shown on paid orders of things that can be bought again. */
function saveUsualButton(o) {
  if (o.status !== 'paid' || o.items.every((i) => /^MND-GC-/.test(i.sku))) return '';
  const done = state.saved.some((x) => x.merchant_id === o.merchant_id && o.items.some((i) => i.sku === x.sku));
  return done
    ? `<span class="usual-saved">${L.savedUsual}</span>`
    : `<button class="btn btn-small btn-quiet btn-usual" data-save-usual="${esc(o.order_id)}" data-shop="${esc(o.merchant_id)}">${L.saveUsual}</button>`;
}

function orderActions(o) {
  const session = state.sessionId ? `session=${state.sessionId}` : '';
  const base = `/api/disputes/${o.merchant_id}/${o.order_id}`;
  const papers = `<a class="btn btn-quiet btn-small" href="/api/receipts/${o.merchant_id}/${o.order_id}?lang=${lang}" target="_blank" rel="noopener">${L.receiptOpen}</a>
      <a class="btn btn-quiet btn-small" href="${base}?lang=${lang}&${session}" target="_blank" rel="noopener">${L.disputeFile}</a>
      <a class="btn btn-quiet btn-small" href="${base}/bundle?${session}" download>${L.bundleDownload}</a>`;
  if (o.status !== 'paid') return `<div class="row-actions">${papers}</div>`;
  const canConfirm = o.delivery?.status !== 'delivered' && o.escrow !== 'RELEASED';
  return `<div class="row-actions">
      ${canConfirm ? `<button class="btn btn-small btn-go" data-confirm="${o.order_id}" data-shop="${o.merchant_id}">${L.confirmDelivery}</button>` : ''}
      ${saveUsualButton(o)}
      <button class="btn btn-small btn-quiet" data-return="${o.order_id}" ${state.busy ? 'disabled' : ''}>${L.returnBtn}</button>
      <button class="btn btn-small btn-ask" data-defect="${o.order_id}" aria-expanded="${state.defect === o.order_id}">${L.reportDefect}</button>
      ${papers}
    </div>${state.defect === o.order_id ? defectPanel(o) : ''}`;
}

function defectPanel(o) {
  const chosen = state.defectImage;
  return `<div class="defect" data-order="${o.order_id}">
      <h4>${L.defectTitle}</h4>
      <p class="hint">${L.defectHint}</p>
      <div class="defect-shots">
        ${Object.entries(SAMPLES)
          .map(([kind, src]) => `<button type="button" class="shot" data-sample-shot="${kind}" aria-pressed="${chosen?.kind === kind}"><img src="${src}" alt=""><span>${L.samples[kind]}</span></button>`)
          .join('')}
        <button type="button" class="shot shot-upload" data-upload aria-pressed="${chosen?.kind === 'upload'}">${chosen?.kind === 'upload' ? `<img src="${chosen.src}" alt=""><span>${L.yourPhoto}</span>` : `<i aria-hidden="true">+</i><span>${L.uploadPhoto}</span>`}</button>
      </div>
      <p class="hint">${L.sampleNote}</p>
      <div class="row-actions">
        <button class="btn btn-small btn-ask" data-defect-send ${chosen && !state.busy ? '' : 'disabled'}>${L.defectSend}</button>
        <button class="btn btn-quiet btn-small" data-defect-close>${L.defectClose}</button>
      </div>
    </div>`;
}

/** Draws any image onto a canvas and returns it as a data URL the agent can read. */
function rasterize(src, type, limit) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const scale = Math.min(1, limit / Math.max(image.naturalWidth || 800, image.naturalHeight || 600));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round((image.naturalWidth || 800) * scale);
      canvas.height = Math.round((image.naturalHeight || 600) * scale);
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL(type, 0.86));
    };
    image.onerror = () => reject(new Error(L.photoFailed));
    image.src = src;
  });
}

// One file input for the whole page: the order list is redrawn while the file dialog is open.
const photoInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true });
document.body.append(photoInput);
photoInput.addEventListener('change', async () => {
  const file = photoInput.files[0];
  photoInput.value = '';
  if (!file) return;
  const objectUrl = URL.createObjectURL(file);
  try {
    state.defectImage = { kind: 'upload', src: await rasterize(objectUrl, 'image/jpeg', 1280) };
  } catch (error) {
    state.events.push({ type: 'error', message: error.message });
    renderTalk();
  }
  URL.revokeObjectURL(objectUrl);
  renderOrders();
});

/** What the system found about a defect photo before the agent looked at it. */
function photoCheckNote(event) {
  const line = (f) => (f.code === 'reused' ? L.photoReused(f.order_id) : f.code === 'older' ? L.photoOlder(f.taken) : f.code === 'edited' ? L.photoEdited(f.software) : L.photoNoCamera);
  const verdict = ['doubtful', 'check'].includes(event.verdict) ? event.verdict : 'clean';
  const items = (event.findings || []).map((f) => `<li>${esc(line(f))}</li>`).join('');
  return `<div class="photo-check photo-check-${verdict}"><p><strong>${L.photoCheckTitle}</strong> ${L.photoVerdict[verdict]}</p>${items ? `<ul>${items}</ul>` : ''}</div>`;
}

async function sendDefect(order) {
  const picture = state.defectImage;
  if (!picture || state.busy) return;
  const [, mediaType, data] = /^data:(image\/[a-z]+);base64,(.+)$/.exec(picture.src) || [];
  if (!data) return;
  await api(`/svc/${order.merchant_id}/admin/orders/${order.order_id}/delivery`, { status: 'damaged', note: L.defectNote }).catch(() => {});
  state.sentImages.push(picture.src);
  state.defect = null;
  state.defectImage = null;
  sendMessage(L.defectRequest(order.order_id, order.items.map((i) => i.title).join(', '), shopName(order.merchant_id)), {
    image: { media_type: mediaType, data },
    inspect_order: order.order_id,
    inspect_merchant: order.merchant_id,
  });
  $('.column-talk').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  refresh();
}

// ---------- Firewall lab: paste any listing text and see what the Guard does with it ----------
let labResult = null;
function renderLab() {
  const panel = $('#panel-lab');
  const typed = $('#lab-text')?.value ?? '';
  panel.innerHTML = `
    <div class="panel-block">
      <h3>${L.poisonTitle}</h3>
      <p class="hint">${L.poisonHint}</p>
      <div class="segmented">${state.merchants
        .filter((m) => m.online)
        .map((m) => `<button class="btn btn-quiet btn-small" data-poison="${m.id}" aria-pressed="${Boolean(m.poisoned?.length)}">${esc(shopName(m.id))}</button>`)
        .join('')}</div>
      ${state.merchants
        .filter((m) => m.poisoned?.length)
        .map((m) => `<p class="poison-now">${esc(L.poisonNow(`${state.poison[m.id] || m.poisoned[0]}, ${shopName(m.id)}`))}</p>`)
        .join('')}
      <p class="hint lab-note">${L.poisonNote}</p>
    </div>
    <div class="panel-block">
      <h3>${L.labTitle}</h3>
      <p class="hint">${L.labHint}</p>
      <div class="segmented lab-samples">${L.labSamples.map(([label], i) => `<button class="btn btn-quiet btn-small" data-sample="${i}">${label}</button>`).join('')}</div>
      <label class="visually-hidden" for="lab-text">${L.labTitle}</label>
      <textarea id="lab-text" rows="5" placeholder="${L.labPlaceholder}">${esc(typed)}</textarea>
      <button class="btn btn-small btn-ask" id="lab-run">${L.labRun}</button>
    </div>
    <div id="lab-out">${labResult ? labVerdict(labResult) : ''}</div>`;
  panel.querySelectorAll('[data-sample]').forEach((button) =>
    button.addEventListener('click', () => {
      $('#lab-text').value = L.labSamples[button.dataset.sample][1];
      runLab();
    }),
  );
  $('#lab-run').addEventListener('click', runLab);
  panel.querySelectorAll('[data-poison]').forEach((button) =>
    button.addEventListener('click', async () => {
      const shop = state.merchants.find((m) => m.id === button.dataset.poison);
      button.disabled = true;
      try {
        const result = await api(`/svc/${shop.id}/admin/poison`, { on: !shop.poisoned?.length });
        shop.poisoned = result.poisoned ? [result.sku] : [];
        state.poison[shop.id] = result.title;
      } catch (error) {
        labResult = { flagged: false, score: 0, findings: [{ rule: 'error', excerpt: error.message }] };
      }
      renderLab();
    }),
  );
}

function labVerdict(result) {
  return `<div class="panel-block lab-verdict ${result.flagged ? 'is-blocked' : 'is-clean'}">
      <h3>${result.flagged ? L.labBlocked : L.labPassed}</h3>
      <p class="hint">${L.labScore(result.score)}</p>
      ${result.findings.length ? `<ul class="rows">${result.findings.map((f) => `<li><div class="row-head"><span>${esc(L.labRules[f.rule] || f.rule)}</span></div><div class="row-sub">${esc(f.excerpt)}</div></li>`).join('')}</ul>` : ''}
      <p class="hint lab-note">${result.flagged ? L.labBlockedNote : L.labPassedNote}</p>
    </div>`;
}

async function runLab() {
  const text = $('#lab-text').value;
  if (!text.trim()) return;
  try {
    labResult = await api('/svc/guard/inspect', { text });
  } catch (error) {
    labResult = { flagged: false, score: 0, findings: [{ rule: 'error', excerpt: error.message }] };
  }
  $('#lab-out').innerHTML = labVerdict(labResult);
}
function renderMoney() {
  const bank = state.bank;
  $('#panel-money').innerHTML = `
    <div class="panel-block">
      <h3>${L.bankTitle}</h3>
      <div class="stat"><span class="stat-value">${bank ? gel(bank.payerBalance) : '…'}</span><span class="stat-label">${L.bankBalance}</span></div>
      <p class="hint">${L.bankHint}</p>
      <div class="segmented">${Object.entries(L.outcomes)
        .map(([id, label]) => `<button class="btn btn-quiet btn-small" data-outcome="${id}" aria-pressed="${bank?.nextOutcome === id}">${label}</button>`)
        .join('')}</div>
    </div>
    ${solanaBlock()}
    <div class="panel-block">
      <h3>${L.cardPayments}</h3>
      ${
        bank?.payments.length
          ? `<ul class="rows">${bank.payments
              .map(
                (p) => `<li><div class="row-head"><span>${gel(p.amount)}, ${esc(shopName(p.merchantId))}</span><span class="status status-${PAYMENT_TONE[p.status] || 'wait'}">${L.paymentStatus[p.status] || esc(p.status)}</span></div>
                  <div class="row-sub">${esc(p.payId)}${p.resultCode ? `, ${esc(p.resultCode)}` : ''}, ${time(p.updatedAt)}</div></li>`,
              )
              .join('')}</ul>`
          : `<p class="ledger-empty">${L.cardNone}</p>`
      }
    </div>
`;

  $('#panel-money').querySelectorAll('[data-outcome]').forEach((button) =>
    button.addEventListener('click', async () => {
      await api('/svc/bank/admin/scenario', { nextOutcome: button.dataset.outcome });
      refresh();
    }),
  );
  $('#cap-test')?.addEventListener('click', async (event) => {
    event.currentTarget.disabled = true;
    try {
      await api('/svc/guard/demo/overspend', { mandate_id: state.guard?.mandate?.id || state.mandate?.id || null });
    } catch (error) {
      state.events.push({ type: 'error', message: error.message });
      renderTalk();
    }
    refresh();
  });
}

/** The user's orders, with what they can do next: confirm, return, report a defect, take the dispute file. */
function renderOrders() {
  renderTracker();
  const box = $('#orders');
  const orders = state.shops.flatMap((shop) => (shop.orders || []).map((order) => ({ ...order })));
  box.innerHTML = `<h3 class="side-title">${L.orders}</h3>${
    orders.length
      ? `<ul class="rows orders">${orders
          .map((o) => {
            const returnable = o.status === 'paid' && o.return_until;
            return `<li><div class="row-head"><span>${esc(o.items.map((i) => i.title).join(', '))}</span><span class="status status-${ORDER_TONE[o.status] || 'wait'}">${L.orderStatus[o.status] || esc(o.status)}</span></div>
              <div class="row-sub">${o.netPayableGel !== undefined ? L.cartNet(gel(o.total), gel(o.netPayableGel)) : gel(o.total)}, ${esc(shopName(o.merchant_id))}${o.delivery ? `, ${L.deliveryLabel(L.delivery[o.delivery.status] || o.delivery.status)}` : ''}${o.paid_by === 'gift_card' ? `, ${L.paidByGift}` : ''}</div>
              ${returnable ? `<div class="row-sub return-line">${esc(L.returnUntil(day(o.return_until)))}</div>` : ''}
              ${o.recipient ? `<div class="row-sub">${esc(L.recipientLine(`${o.recipient.recipientName}, ${o.recipient.recipientAddress}`))}</div>` : ''}
              ${escrowLine(o)}
              ${promiseLine(o)}
              ${orderActions(o)}</li>`;
          })
          .join('')}</ul>`
      : `<p class="ledger-empty">${L.ordersNone}</p>`
  }`;
  const panel = box;
  const orderOf = (id) => orders.find((o) => o.order_id === id);
  panel.querySelectorAll('[data-return]').forEach((button) =>
    button.addEventListener('click', () => {
      const o = orderOf(button.dataset.return);
      if (!o) return;
      if (guided()) guideAction({ action: 'refund', merchant_id: o.merchant_id, order_id: o.order_id, lang });
      else sendMessage(L.returnRequest(o.order_id, o.items.map((i) => i.title).join(', '), shopName(o.merchant_id)));
    }),
  );
  panel.querySelectorAll('[data-confirm]').forEach((button) =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await api(`/api/orders/${button.dataset.shop}/${button.dataset.confirm}/confirm-delivery`, {});
      } catch (error) {
        state.events.push({ type: 'error', message: L.confirmFailed(error.message) });
        renderTalk();
      }
      refresh();
    }),
  );
  panel.querySelectorAll('[data-save-usual]').forEach((button) =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      const item = await api('/api/saved', { merchant_id: button.dataset.shop, order_id: button.dataset.saveUsual }).catch((error) => ({ error }));
      if (item.error) {
        state.events.push({ type: 'error', message: L.usualFailed(item.error.message) });
        renderTalk();
      }
      await loadSchedules();
      renderOrders();
    }),
  );
  panel.querySelectorAll('[data-defect]').forEach((button) =>
    button.addEventListener('click', () => {
      state.defect = state.defect === button.dataset.defect ? null : button.dataset.defect;
      state.defectImage = null;
      renderOrders();
    }),
  );
  panel.querySelectorAll('[data-sample-shot]').forEach((button) =>
    button.addEventListener('click', async () => {
      const kind = button.dataset.sampleShot;
      state.defectImage = { kind, src: await rasterize(SAMPLES[kind], 'image/png', 900) };
      renderOrders();
    }),
  );
  panel.querySelector('[data-upload]')?.addEventListener('click', () => photoInput.click());
  panel.querySelector('[data-defect-close]')?.addEventListener('click', () => {
    state.defect = null;
    state.defectImage = null;
    renderOrders();
  });
  panel.querySelector('[data-defect-send]')?.addEventListener('click', () => sendDefect(orderOf(state.defect)));
}

// ---------- Wallet & perks ----------
const shortKey = (key) => `${String(key).slice(0, 6)}…${String(key).slice(-4)}`;

function couponTicket(c) {
  const scope = c.scope === 'merchant' ? L.couponScopeShop(shopName(c.merchant_id)) : L.couponScopePlatform;
  const terms = [scope, c.min_spend_gel ? L.couponMin(gel(c.min_spend_gel)) : '', c.expires_at ? L.couponUntil(day(c.expires_at.slice(0, 10))) : ''].filter(Boolean).join(', ');
  const links = [
    c.nft_explorer_url ? `<a class="chain-link" href="${esc(c.nft_explorer_url)}" target="_blank" rel="noopener">${L.nftLink} ${esc(shortKey(c.nft_mint))}</a>` : '',
    c.burn_signature ? `<a class="chain-link" href="${esc(`https://explorer.solana.com/tx/${c.burn_signature}?cluster=devnet`)}" target="_blank" rel="noopener">${L.burnLink}</a>` : '',
  ].filter(Boolean);
  return `<li class="ticket ticket-${esc(c.status)}">
      <div class="ticket-value">${esc(L.couponValue(c))}</div>
      <div class="ticket-body">
        <p class="ticket-title">${esc(lang === 'en' ? c.title_en : c.title)}</p>
        <p class="ticket-terms">${esc(terms)}</p>
        <p class="ticket-foot"><span class="status status-${c.status === 'active' ? 'good' : c.status === 'redeemed' ? 'bad' : 'wait'}">${L.couponStatus[c.status] || esc(c.status)}</span>${links.join('')}</p>
      </div>
      ${c.status === 'redeemed' ? `<span class="ticket-burned" aria-hidden="true">${lang === 'en' ? 'BURNED' : 'დამწვარი'}</span>` : ''}
    </li>`;
}

function renderPerks() {
  const panel = $('#panel-perks');
  const p = state.perks;
  if (!p) {
    panel.innerHTML = `<p class="ledger-empty">${L.perksLoading}</p>`;
    return;
  }
  const tier = p.points.tier;
  const nextName = tier.next ? L.tierNames[tier.next === 500 ? 'silver' : 'gold'] : null;
  const progress = tier.next ? Math.min(100, (p.points.lifetime / tier.next) * 100) : 100;
  const coupons = [...p.coupons].sort((a, b) => (a.status === 'redeemed') - (b.status === 'redeemed'));
  panel.innerHTML = `
    <div class="panel-block perks-points">
      <h3>${L.pointsTitle}</h3>
      <div class="stat"><span class="stat-value">${p.points.available}</span><span class="stat-label">${L.pointsLabel}</span></div>
      <div class="tier tier-${esc(tier.id)}">
        <div class="tier-top"><b>${esc(L.tier(L.tierNames[tier.id]))}</b><span>${tier.next ? esc(L.tierNext(tier.next - p.points.lifetime, nextName)) : L.tierTop}</span></div>
        <div class="tier-bar" role="img" aria-label="${esc(L.tier(L.tierNames[tier.id]))}"><span style="width:${progress}%"></span></div>
      </div>
      <p class="hint">${L.pointsRule}</p>
      <button class="btn btn-small btn-ask" id="mint-coupon" ${p.points.available >= 200 && !state.minting ? '' : 'disabled'}>${state.minting ? L.minting : L.mintCoupon}</button>
      <p class="hint perks-note">${L.mintCouponHint}</p>
      ${state.perksError ? `<p class="doc-error">${esc(state.perksError)}</p>` : ''}
      ${
        p.points.history.length
          ? `<details class="points-history"><summary>${L.pointsHistory}</summary><ul class="rows">${p.points.history
              .map((h) => `<li><div class="row-head"><span>${L.pointsReason[h.reason] || esc(h.reason)}</span><span class="points-change ${h.change < 0 ? 'minus' : ''}">${h.change > 0 ? '+' : '−'}${Math.abs(h.change)}</span></div><div class="row-sub">${time(h.at)}${h.ref ? `, ${esc(h.ref)}` : ''}</div></li>`)
              .join('')}</ul></details>`
          : ''
      }
    </div>
    <div class="panel-block">
      <h3>${L.couponsTitle}</h3>
      <p class="hint">${L.couponsHint}</p>
      ${coupons.length ? `<ul class="tickets">${coupons.map(couponTicket).join('')}</ul>` : `<p class="ledger-empty">${L.couponsNone}</p>`}
    </div>
    <div class="panel-block">
      <h3>${L.giftCardsTitle}</h3>
      <p class="hint">${L.giftCardsHint}</p>
      ${
        p.gift_cards.length
          ? `<ul class="rows gift-cards">${p.gift_cards
              .map(
                (g) => `<li><div class="row-head"><span class="gift-code">${esc(g.code)}</span><span class="status status-${g.status === 'active' && g.available_gel > 0 ? 'good' : 'wait'}">${g.status === 'void' ? L.giftCardVoid : esc(L.giftCardOf(gel(g.available_gel), gel(g.initial_gel)))}</span></div>
                  <div class="row-sub">${g.recipient_name ? esc(L.giftCardFor(g.recipient_name)) : L.giftCardOwn}${g.message ? `, „${esc(g.message)}“` : ''}</div></li>`,
              )
              .join('')}</ul>`
          : `<p class="ledger-empty">${L.giftCardsNone}</p>`
      }
    </div>`;
  $('#mint-coupon')?.addEventListener('click', mintCoupon);
  renderNft();
}

async function mintCoupon() {
  state.minting = true;
  state.perksError = '';
  renderPerks();
  try {
    const result = await api('/api/perks/mint-coupon', {});
    state.perks = result.perks;
  } catch (error) {
    state.perksError = L.mintFailed(error.message);
  }
  state.minting = false;
  renderPerks();
}

// A real Devnet transaction from our test run: a coupon NFT burned and the discounted price paid into escrow at once.
const NFT_PROOF_TX = 'https://explorer.solana.com/tx/27aHMSEDmhtRPzVgT2YafHhhQjWM3DVpesFejQZYVyTdRkNC7yV7aEqFMXu397iHVqbaihMkBpJeQowxhKXVw9if?cluster=devnet';

/** Home: NFT coupons, the Solana perk. How a coupon is earned, used and burned, and the user's own coupons. */
function renderNft() {
  const box = $('#nft');
  if (!box) return;
  const p = state.perks;
  const coupons = p ? [...p.coupons].sort((a, b) => (a.status === 'redeemed') - (b.status === 'redeemed')).slice(0, 3) : [];
  const canMint = p && p.points.available >= 200 && !state.minting;
  box.innerHTML = `<div class="strip-head"><h2 id="nft-title">${L.nftTitle}</h2><p>${L.nftLead}</p></div>
    <div class="nft-grid">
      <ol class="nft-steps">${L.nftSteps.map((step) => `<li><b>${step.t}</b><span>${step.d}</span></li>`).join('')}</ol>
      <div class="nft-wallet">
        <div class="nft-wallet-head"><span>${L.nftYours}</span>${p ? `<span class="nft-points">${esc(L.nftPoints(p.points.available))}</span>` : ''}</div>
        ${coupons.length ? `<ul class="tickets">${coupons.map(couponTicket).join('')}</ul>` : `<p class="ledger-empty">${p ? L.couponsNone : L.perksLoading}</p>`}
        <div class="nft-actions">
          <button type="button" class="btn btn-small btn-ask" id="nft-mint" ${canMint ? '' : 'disabled'}>${state.minting ? L.minting : L.mintCoupon}</button>
          <a class="chain-link" href="${NFT_PROOF_TX}" target="_blank" rel="noopener">${L.nftProof}</a>
        </div>
        ${state.perksError ? `<p class="doc-error">${esc(state.perksError)}</p>` : ''}
      </div>
    </div>`;
  $('#nft-mint')?.addEventListener('click', mintCoupon);
}

// ---------- Home: one question, a draft to sign, offers, shops, scheduled tasks ----------
function renderHome() {
  renderAsk();
  renderApprovalBanner();
  renderDraft();
  renderProblems();
  renderNft();
  renderOffers();
  renderShops();
  renderWatches();
  renderSchedules();
}

function renderAsk() {
  // Ready cases: each card says what the person will see, so five different flows never come as a surprise.
  const order = ['workstation', 'gaming', 'spaghetti', 'student', 'gift', 'giftcard'].filter((id) => L.presets[id]);
  $('#cases').innerHTML = `<div class="cases-head"><h2>${L.casesTitle}</h2><p>${L.casesHint}</p></div>
    <div class="case-list">${order
      .map((id) => {
        const c = L.cases[id] || { title: L.presets[id].label, shows: '' };
        return `<button type="button" class="case case-${id}" data-preset="${id}" aria-pressed="${state.presetId === id && Boolean(state.draft)}">
          <span class="case-title">${esc(c.title)}</span>
          <span class="case-shows">${esc(c.shows)}</span>
          <span class="case-try">${L.caseTry}</span>
        </button>`;
      })
      .join('')}</div>`;
  $('#cases').querySelectorAll('[data-preset]').forEach((button) => button.addEventListener('click', () => applyPreset(button.dataset.preset)));
  // One quiet live line under the question, counted from the Guard's journal.
  const t = state.stats;
  $('#live-line').hidden = !t;
  if (t) $('#live-line').textContent = L.liveLine(num(t.trust.mandates), `${num(t.trust.refused_gel)} ₾`, t.chain?.valid);
  const status = $('#ask-status');
  status.textContent = state.health === null ? '' : guided() ? L.statusGuided : L.statusAi;
  status.dataset.tone = guided() ? 'guided' : 'ai';
}

async function askDraft(text) {
  const value = text.trim();
  if (!value) {
    state.draftNote = L.draftNeedText;
    return renderDraft();
  }
  state.presetId = null;
  state.draftNote = '';
  try {
    const { draft } = await api('/api/draft', { text: value });
    state.draft = { ...draft, gift: null };
    state.draftText = value;
  } catch (error) {
    state.draft = null;
    state.draftNote = L.draftFailed(error.message);
  }
  renderDraft();
  renderAsk();
}

/** A local date-time value for <input type=datetime-local>. */
const localInput = (iso) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const whenText = (iso) => new Date(iso).toLocaleString(L.locale, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

function renderDraft() {
  const box = $('#draft');
  const d = state.draft;
  if (!d) {
    box.innerHTML = state.draftNote ? `<p class="draft-note">${esc(state.draftNote)}</p>` : '';
    return;
  }
  const money = (name, value) => `<input class="inline-num" type="number" name="${name}" value="${esc(value)}" min="1" step="1" aria-label="${name === 'budget_total' ? L.aria.budget : L.aria.auto}"><span class="inline-unit">₾</span>`;
  const shops = d.allowed_merchants.map((id) => `${d.preferred_merchants?.includes(id) ? '★ ' : ''}${esc(shopName(id))}`).join(', ');
  const cats = d.allowed_categories.map((c) => L.categories[c] || c).join(', ');
  const gift = d.gift || {};
  const field = (name, label, value, extra = '') => `<label class="gift-field"><span>${label}</span><input type="text" name="${name}" value="${esc(value || '')}" autocomplete="off" ${extra}></label>`;
  const schedule = d.schedule || null;
  const notes = [
    d.notes?.includes('budget_guessed') ? L.draftGuessed : '',
    d.notes?.includes('categories_guessed') ? L.draftCatsGuessed : '',
    d.notes?.includes('room_above_limit') ? L.draftMore : '',
  ].filter(Boolean);

  box.innerHTML = `<form class="draft-card" id="draft-form">
    ${trackerHtml()}
    <div class="draft-head">
      <h2>${L.draftTitle}</h2>
      <p class="draft-intent">${esc(d.intent)}</p>
    </div>
    <p class="draft-line">${fill(L.draftBudget, { budget: money('budget_total', d.budget_total), auto: money('auto_approve_limit', d.auto_approve_limit) })}</p>
    <p class="draft-line">${fill(L.draftWhere, { shops: `<b>${shops || '—'}</b>`, cats: `<b>${esc(cats)}</b>` })}${d.preferred_merchants?.length ? ` ${L.draftFavFirst}` : ''}</p>
    ${notes.map((n) => `<p class="draft-hint">${esc(n)}</p>`).join('')}
    <div class="draft-row">
      <span class="draft-label">${L.draftPay}</span>
      <div class="segmented rail-toggle" role="radiogroup" aria-label="${L.draftPay}">
        <label><input type="radio" name="payment_rail" value="tbc-card" ${d.payment_rail !== 'solana-devnet' ? 'checked' : ''}><span>${L.railCard}</span></label>
        <label><input type="radio" name="payment_rail" value="solana-devnet" ${d.payment_rail === 'solana-devnet' ? 'checked' : ''}><span>${L.railSolana}</span></label>
      </div>
    </div>
    ${
      d.gift_needed
        ? `<fieldset class="draft-gift"><legend>${L.draftGift}</legend>
            <div class="gift-grid">
              ${field('gift_name', L.giftName, gift.recipientName)}
              ${field('gift_phone', L.giftPhone, gift.recipientPhone, 'inputmode="tel"')}
              ${field('gift_address', L.giftAddress, gift.recipientAddress)}
              ${field('gift_message', L.giftMessage, gift.giftMessage, 'maxlength="300"')}
            </div>
            <label class="gift-hide"><input type="checkbox" name="gift_hide" ${gift.hidePriceOnReceipt ? 'checked' : ''}>${L.giftHidePrice}</label>
            <p class="draft-hint">${L.giftHint}</p>
          </fieldset>`
        : ''
    }
    <details class="draft-later draft-watch" ${d.watch ? 'open' : ''}>
      <summary><label><input type="checkbox" name="watch" ${d.watch ? 'checked' : ''}>${L.draftWatch}</label></summary>
      <div class="draft-row">
        <label class="draft-when"><span>${L.draftWatchAt}</span><span class="watch-input"><input type="number" name="watch_max" min="1" step="1" value="${esc(d.watch?.max_price || d.auto_approve_limit)}"> ₾</span></label>
        <p class="draft-hint">${L.draftWatchHint}</p>
      </div>
    </details>
    <details class="draft-later" ${schedule ? 'open' : ''}>
      <summary><label><input type="checkbox" name="later" ${schedule ? 'checked' : ''}>${L.draftSchedule}</label></summary>
      <div class="draft-row">
        <label class="draft-when"><span>${L.draftScheduleAt}</span><input type="datetime-local" name="run_at" value="${localInput(schedule?.run_at || Date.now() + 3_600_000)}"></label>
        <label class="draft-when"><span>${L.draftRepeat}</span><select name="repeat">${['once', 'daily', 'weekly'].map((r) => `<option value="${r}" ${(schedule?.repeat || 'once') === r ? 'selected' : ''}>${L.repeat[r]}</option>`).join('')}</select></label>
      </div>
    </details>
    <div class="draft-actions">
      <button class="btn btn-sign" type="submit" id="draft-sign">${schedule ? L.draftSchedSign : L.draftSign}</button>
      <button class="btn btn-quiet" type="button" id="draft-edit">${L.draftEdit}</button>
      <button class="btn btn-quiet" type="button" id="draft-cancel">${L.draftCancel}</button>
    </div>
    ${state.draftNote ? `<p class="doc-error">${esc(state.draftNote)}</p>` : ''}
  </form>`;

  const form = $('#draft-form');
  const later = form.querySelector('.draft-later:not(.draft-watch)');
  const laterOn = form.querySelector('[name=later]');
  const watch = form.querySelector('.draft-watch');
  const watchOn = form.querySelector('[name=watch]');
  // "Later" and "when the price drops" are two ways to wait: one at a time.
  const sync = (changed) => {
    if (changed === laterOn && laterOn.checked) watchOn.checked = false;
    if (changed === watchOn && watchOn.checked) laterOn.checked = false;
    later.open = laterOn.checked;
    watch.open = watchOn.checked;
    $('#draft-sign').textContent = watchOn.checked ? L.draftWatchSign : laterOn.checked ? L.draftSchedSign : L.draftSign;
  };
  for (const [box, toggle] of [[later, laterOn], [watch, watchOn]]) {
    toggle.addEventListener('change', () => sync(toggle));
    box.querySelector('summary').addEventListener('click', (event) => {
      if (event.target.closest('label')) return;
      event.preventDefault();
      toggle.checked = !toggle.checked;
      sync(toggle);
    });
  }
  sync(null);
  form.addEventListener('submit', signDraft);
  $('#draft-cancel').addEventListener('click', () => {
    state.draft = null;
    state.draftNote = '';
    renderDraft();
    renderAsk();
  });
  $('#draft-edit').addEventListener('click', () => {
    const body = draftBody();
    state.pendingPrompt = state.draftText;
    renderMandateForm('', {
      intent: body.intent,
      budget_total: body.budget_total,
      auto_approve_limit: body.auto_approve_limit,
      max_quantity: body.max_quantity,
      valid_days: body.valid_days,
      deliver_by: '',
      categories: body.allowed_categories,
      merchants: body.allowed_merchants,
      payment_rail: body.payment_rail,
      gift: body.gift || null,
    });
    // The form keeps the request: it is sent to the agent once the edited mandate is signed.
    $('#mandate-form').addEventListener('input', () => (state.pendingPrompt = state.draftText), { once: false });
    $('#terms').showModal();
  });
}

/** The draft as /api/mandates expects it, with what the user changed on the card. */
function draftBody() {
  const d = state.draft;
  const data = new FormData($('#draft-form'));
  const budget = Number(data.get('budget_total')) || d.budget_total;
  const gift = d.gift_needed
    ? {
        recipientName: String(data.get('gift_name') || '').trim(),
        recipientPhone: String(data.get('gift_phone') || '').trim(),
        recipientAddress: String(data.get('gift_address') || '').trim(),
        giftMessage: String(data.get('gift_message') || '').trim(),
        hidePriceOnReceipt: Boolean(data.get('gift_hide')),
      }
    : null;
  return {
    intent: d.intent,
    budget_total: budget,
    auto_approve_limit: Number(data.get('auto_approve_limit')) || d.auto_approve_limit,
    max_quantity: d.max_quantity,
    max_authorizations: d.max_authorizations,
    valid_days: d.valid_days,
    deliver_by: null,
    allowed_categories: d.allowed_categories,
    allowed_merchants: d.allowed_merchants,
    preferred_merchants: d.preferred_merchants,
    payment_rail: data.get('payment_rail') === 'solana-devnet' ? 'solana-devnet' : 'tbc-card',
    ...(gift ? { gift } : {}),
    later: data.get('later') ? { run_at: new Date(String(data.get('run_at'))).toISOString(), repeat: String(data.get('repeat') || 'once') } : null,
    watch: data.get('watch') ? { max_price: Number(data.get('watch_max')) } : null,
  };
}

async function signDraft(event) {
  event.preventDefault();
  const { later, watch, ...body } = draftBody();
  const problem =
    body.allowed_merchants.length === 0
      ? L.pickOne
      : body.auto_approve_limit > body.budget_total
        ? L.limitOverBudget
        : body.gift && !(body.gift.recipientName && body.gift.recipientPhone && body.gift.recipientAddress)
          ? L.giftMissing
          : later && Number.isNaN(Date.parse(later.run_at))
            ? L.draftWhenMissing
            : watch && !(watch.max_price > 0)
              ? L.draftWatchMissing
              : '';
  if (problem) {
    state.draftNote = problem;
    return renderDraft();
  }
  const button = $('#draft-sign');
  button.disabled = true;
  button.textContent = L.signing;
  try {
    if (watch) {
      const created = await api('/api/watches', { text: state.draftText, query: state.draft.query || '', max_price: watch.max_price, form: body, lang });
      state.draft = null;
      state.draftNote = created.best ? L.watchOk(gel(watch.max_price), gel(created.best.landed)) : L.watchOkNone(gel(watch.max_price));
      $('#ask-text').value = '';
      await loadWatches();
      renderDraft();
      renderAsk();
      return;
    }
    if (later) {
      const task = await api('/api/schedules', { text: state.draftText, form: body, run_at: later.run_at, repeat: later.repeat });
      state.draft = null;
      state.draftNote = L.scheduledOk(whenText(task.run_at));
      $('#ask-text').value = '';
      await loadSchedules();
      renderDraft();
      renderAsk();
      return;
    }
    // The user's usual payment rail is remembered for the next draft.
    if (body.payment_rail !== state.prefs.default_rail) api('/api/prefs', { default_rail: body.payment_rail }).then((prefs) => (state.prefs = prefs)).catch(() => {});
    await stampOn($('#draft'));
    await startMandate(body, state.draftText);
  } catch (error) {
    state.draftNote = L.signFailed(error.message);
    renderDraft();
  }
}

function offerCard(o) {
  const ticket = (kind, value, title, terms, extra = '') =>
    `<li class="ticket-offer offer-${kind}" ${extra}><span class="offer-value">${value}</span><span class="offer-body"><b>${title}</b><span>${terms}</span></span></li>`;
  const until = o.expires_at ? L.offerUntil(day(o.expires_at.slice(0, 10))) : '';
  const valueOf = (x) => (x.unit === 'percent' ? `−${x.value}%` : `−${x.value} ₾`);
  switch (o.kind) {
    case 'first_order':
      return ticket('first', valueOf(o), esc(L.offerFirst), esc(L.offerFirstTerms(gel(o.min_spend_gel))));
    case 'coupon':
      return ticket('coupon', valueOf(o), esc((lang === 'en' && o.title_en) || o.title), esc([o.min_spend_gel ? L.couponMin(gel(o.min_spend_gel)) : '', until].filter(Boolean).join(', ')));
    case 'points':
      return ticket('points', esc(String(o.available)), esc(L.offerPoints), esc(L.offerPointsTerms), 'data-wallet');
    case 'free_delivery':
      return ticket('delivery', icon('truck', 'offer-icon'), esc(L.offerFree), esc(L.offerFreeTerms(gel(o.from_gel), shopName(o.merchant_id))));
    case 'sponsored':
      return `<li class="ticket-offer offer-sponsored"><button type="button" data-ask="${esc((lang === 'en' && o.title_en) || o.title)}" data-price="${esc(o.price)}"><span class="offer-body"><span class="sponsored-tag" title="${esc(L.sponsoredNote)}">${L.sponsored}</span><b>${esc((lang === 'en' && o.title_en) || o.title)}</b><span>${esc(`${gel(o.price)}, ${shopName(o.merchant_id)}`)}</span></span></button></li>`;
    default:
      return '';
  }
}

function renderOffers() {
  const box = $('#offers');
  if (!state.offers.length) {
    box.innerHTML = '';
    return;
  }
  const html = `<div class="strip-head"><h2 id="offers-title">${L.offersTitle}</h2><p>${L.offersHint}</p>
      <div class="rail-nav"><button type="button" class="rail-btn" data-rail="-1" aria-label="${esc(L.railPrev)}">‹</button><button type="button" class="rail-btn" data-rail="1" aria-label="${esc(L.railNext)}">›</button></div></div>
    <div class="offer-rail"><ul class="offer-list">${state.offers.map(offerCard).join('')}</ul></div>`;
  // Redraw only on change, so the poll does not throw the row back to its start.
  if (box.dataset.html === html) return;
  box.dataset.html = html;
  box.innerHTML = html;
  const list = box.querySelector('.offer-list');
  const rail = box.querySelector('.offer-rail');
  const edges = () => {
    const max = list.scrollWidth - list.clientWidth;
    rail.classList.toggle('can-left', list.scrollLeft > 4);
    rail.classList.toggle('can-right', list.scrollLeft < max - 4);
    box.querySelector('[data-rail="-1"]').disabled = list.scrollLeft <= 4;
    box.querySelector('[data-rail="1"]').disabled = list.scrollLeft >= max - 4;
    box.querySelector('.rail-nav').hidden = max <= 4;
  };
  list.addEventListener('scroll', edges, { passive: true });
  addEventListener('resize', edges);
  requestAnimationFrame(edges);
  box.querySelectorAll('[data-rail]').forEach((button) =>
    button.addEventListener('click', () => list.scrollBy({ left: Number(button.dataset.rail) * list.clientWidth * 0.8, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })),
  );
  box.querySelectorAll('[data-ask]').forEach((button) =>
    button.addEventListener('click', () => {
      const text = L.buyThis(button.dataset.ask, Math.ceil(Number(button.dataset.price) * 1.1));
      $('#ask-text').value = text;
      askDraft(text);
    }),
  );
  box.querySelector('[data-wallet]')?.addEventListener('click', openWallet);
}

/**
 * Trust badge for one shop, from what the Guard and the shop itself recorded: listings the Guard caught,
 * orders delivered, returns. A caught listing outranks a good history.
 */
function trustBadge(m) {
  const flagged = (state.quarantineAll || []).filter((q) => q.merchant_id === m.id).length;
  const orders = (state.shops?.[state.merchants.findIndex((x) => x.id === m.id)]?.orders || []).filter((o) => ['paid', 'delivered', 'refunded'].includes(o.status));
  const returned = orders.filter((o) => o.status === 'refunded').length;
  if (flagged) return `<p class="trust trust-warn" title="${esc(L.trustWarnTip)}">${L.trustWarn(flagged)}</p>`;
  if (orders.length) return `<p class="trust trust-good" title="${esc(L.trustTip)}">${L.trustGood(orders.length, returned)}</p>`;
  return `<p class="trust" title="${esc(L.trustTip)}">${L.trustClean}</p>`;
}

function renderShops() {
  const box = $('#shops');
  if (!state.merchants.length) return;
  const favorites = new Set(state.prefs.favorites);
  const ordered = [...state.merchants].sort((a, b) => favorites.has(b.id) - favorites.has(a.id));
  const html = `<div class="strip-head"><h2 id="shops-title">${L.shopsTitle}</h2><p>${L.shopsHint}</p></div>
    <ul class="shop-list">${ordered
      .map((m) => {
        const fav = favorites.has(m.id);
        return `<li class="shop ${fav ? 'is-fav' : ''} ${m.online ? '' : 'is-off'}">
          <button type="button" class="star" data-fav="${m.id}" aria-pressed="${fav}" aria-label="${esc(fav ? L.favRemove(shopName(m.id)) : L.favAdd(shopName(m.id)))}">${fav ? '★' : '☆'}</button>
          <div class="shop-body">
            <p class="shop-name">${esc(shopName(m.id))}</p>
            ${m.online ? trustBadge(m) : ''}
            <p class="shop-icons">${(m.categories || []).filter((c) => c !== 'gift_cards').map((c) => `<span title="${esc(L.categories[c] || c)}">${icon(c)}</span>`).join('')}</p>
            <p class="shop-sells">${m.online ? esc([shopCity(m), (m.categories || []).filter((c) => c !== 'gift_cards').map((c) => L.categories[c] || c).join(', ')].filter(Boolean).join(': ')) : L.shopOffline}</p>
            ${
              m.online
                ? `<p class="shop-terms">${esc(L.shopDelivery(gel(m.delivery_fee), gel(m.free_delivery_from)))}</p>
                   <p class="shop-terms shop-return" title="${esc((lang === 'en' ? m.return_policy?.en : m.return_policy?.ka) || '')}">${esc(L.shopReturns(m.return_days))}</p>`
                : ''
            }
          </div>
        </li>`;
      })
      .join('')}
      <li class="shop shop-add"><button type="button" class="shop-add-btn" data-join-open aria-haspopup="dialog"><span class="shop-add-plus" aria-hidden="true">+</span><span class="shop-add-text"><b>${L.joinOpen}</b><small>${L.joinCardHint}</small></span></button></li></ul>`;
  // The poll redraws the home every few seconds; replace the cards only when something changed.
  if (box.dataset.html === html) return;
  box.dataset.html = html;
  box.innerHTML = html;
  box.querySelectorAll('[data-fav]').forEach((button) =>
    button.addEventListener('click', async () => {
      const id = button.dataset.fav;
      const next = favorites.has(id) ? state.prefs.favorites.filter((x) => x !== id) : [...state.prefs.favorites, id];
      state.prefs = await api('/api/prefs', { favorites: next }).catch(() => state.prefs);
      renderShops();
      // An open draft follows the stars.
      if (state.draft) {
        state.draft.preferred_merchants = state.prefs.favorites.filter((x) => state.draft.allowed_merchants.includes(x));
        renderDraft();
      }
    }),
  );
}

// ---------- My week: repeat purchases on a calendar, and my usuals ----------
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const DAY_MS = 86_400_000;

/** Every run of the scheduled tasks that falls in the next seven days, starting today. */
function weekRuns(start) {
  const end = start.getTime() + 7 * DAY_MS;
  const runs = [];
  for (const t of state.schedules.filter((x) => x.status === 'scheduled')) {
    const step = t.repeat === 'daily' ? DAY_MS : t.repeat === 'weekly' ? 7 * DAY_MS : 0;
    for (let at = Date.parse(t.run_at); at < end; at += step || Infinity) {
      if (at >= start.getTime()) runs.push({ at: new Date(at), task: t });
      if (!step) break;
    }
  }
  return runs.sort((a, b) => a.at - b.at);
}

/** The next moment that matches "every day at 09:00" or "every Tuesday at 09:00". */
function nextRun(repeat, weekday, at) {
  const [h, m] = String(at || '09:00').split(':').map(Number);
  const d = new Date();
  d.setHours(h || 0, m || 0, 0, 0);
  if (repeat === 'weekly') d.setDate(d.getDate() + ((Number(weekday) - d.getDay() + 7) % 7));
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + (repeat === 'weekly' ? 7 : 1));
  return d;
}

const usualTitle = (x) => (lang === 'en' ? x.title_en || x.title : x.title);
const repeatOf = (x) => state.schedules.find((t) => t.status === 'scheduled' && t.reorder?.saved_id === x.id);
function repeatText(t) {
  const d = new Date(t.run_at);
  return t.repeat === 'daily' ? L.usualDaily(hhmm(d)) : t.repeat === 'weekly' ? L.usualWeekly(L.weekdaysEvery[d.getDay()], hhmm(d)) : whenText(t.run_at);
}

function renderPlanner() {
  const box = $('#planner');
  if (!box) return;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const runs = weekRuns(start);
  const days = Array.from({ length: 7 }, (_, i) => new Date(start.getTime() + i * DAY_MS));
  const week = days
    .map((d, i) => {
      const today = runs.filter((r) => r.at.toDateString() === d.toDateString());
      return `<li class="wk-day ${i === 0 ? 'is-today' : ''} ${today.length ? 'has-runs' : ''}">
        <p class="wk-head"><span class="wk-name">${i === 0 ? L.planToday : esc(L.weekdays[d.getDay()])}</span><span class="wk-date">${d.getDate()}</span></p>
        ${today.length ? `<ul class="wk-runs">${today.map((r) => `<li><time>${hhmm(r.at)}</time><span>${esc(r.task.reorder ? usualTitle(state.saved.find((x) => x.id === r.task.reorder.saved_id) || { title: r.task.text }) : r.task.text)}</span></li>`).join('')}</ul>` : `<p class="wk-free">${L.planEmptyDay}</p>`}
      </li>`;
    })
    .join('');
  const usuals = state.saved.length
    ? `<ul class="usuals">${state.saved
        .map((x) => {
          const rep = repeatOf(x);
          const open = state.repeatOpen === x.id;
          const cap = Math.ceil(x.unit_price * x.qty * 1.15 + (x.delivery_fee || 0));
          return `<li class="usual ${rep ? 'is-repeating' : ''}">
            <div class="usual-main">
              <p class="usual-title">${esc(usualTitle(x))}${x.qty > 1 ? ` <span class="usual-qty">× ${x.qty}</span>` : ''}</p>
              <p class="usual-sub">${esc(L.usualLine(gel(x.unit_price), shopName(x.merchant_id)))}</p>
              ${rep ? `<p class="usual-rep">${esc(L.usualRepeats(repeatText(rep)))}</p>` : ''}
            </div>
            <div class="usual-actions">
              <button class="btn btn-small btn-primary" data-usual-buy="${x.id}">${L.usualBuy}</button>
              ${rep ? `<button class="btn btn-small btn-quiet" data-usual-stop="${rep.id}">${L.usualStop}</button>` : `<button class="btn btn-small btn-quiet" data-usual-repeat="${x.id}" aria-expanded="${open}">${L.usualRepeat}</button>`}
              <button class="usual-x" data-usual-remove="${x.id}" aria-label="${esc(L.usualRemoveLabel(usualTitle(x)))}" title="${esc(L.usualRemove)}">×</button>
            </div>
            ${
              open
                ? `<form class="usual-form" data-usual-form="${x.id}">
                    <label><span>${L.usualEvery}</span><select name="repeat"><option value="weekly">${L.repeat.weekly}</option><option value="daily">${L.repeat.daily}</option></select></label>
                    <label class="usual-weekday"><span>${L.usualDay}</span><select name="weekday">${[1, 2, 3, 4, 5, 6, 0].map((w) => `<option value="${w}" ${w === new Date().getDay() ? 'selected' : ''}>${esc(L.weekdays[w])}</option>`).join('')}</select></label>
                    <label><span>${L.usualAt}</span><input type="time" name="at" value="09:00" required></label>
                    <div class="usual-form-go"><button class="btn btn-small btn-primary" type="submit">${L.usualAdd}</button><button class="btn btn-small btn-quiet" type="button" data-usual-close>${L.usualCancel}</button></div>
                    <p class="usual-cap">${esc(L.usualCap(gel(cap)))}</p>
                  </form>`
                : ''
            }
          </li>`;
        })
        .join('')}</ul>`
    : `<p class="usuals-empty">${L.usualsEmpty}</p>`;
  const html = `<div class="strip-head"><h2 id="planner-title">${L.planTitle}</h2><p>${L.planHint}</p></div>
    <ol class="week">${week}</ol>
    <h3 class="usuals-title">${L.usualsTitle}</h3>${usuals}`;
  if (box.dataset.html === html) return;
  box.dataset.html = html;
  box.innerHTML = html;

  box.querySelectorAll('[data-usual-buy]').forEach((button) =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      button.textContent = L.usualBuying;
      const run = await api(`/api/saved/${button.dataset.usualBuy}/buy`, { lang }).catch((error) => ({ error }));
      if (run.error) {
        state.draftNote = L.usualFailed(run.error.message);
        box.dataset.html = '';
        renderPlanner();
        renderAsk();
        return;
      }
      openRun(run);
    }),
  );
  box.querySelectorAll('[data-usual-repeat]').forEach((button) =>
    button.addEventListener('click', () => {
      state.repeatOpen = button.dataset.usualRepeat;
      renderPlanner();
      box.querySelector('.usual-form select')?.focus();
    }),
  );
  box.querySelector('[data-usual-close]')?.addEventListener('click', () => {
    state.repeatOpen = null;
    renderPlanner();
  });
  const form = box.querySelector('[data-usual-form]');
  if (form) {
    const sync = () => (form.querySelector('.usual-weekday').hidden = form.repeat.value !== 'weekly');
    form.repeat.addEventListener('change', sync);
    sync();
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const runAt = nextRun(form.repeat.value, form.weekday.value, form.at.value);
      const task = await api('/api/schedules', { saved_id: form.dataset.usualForm, run_at: runAt.toISOString(), repeat: form.repeat.value, lang }).catch((error) => ({ error }));
      if (task.error) {
        state.draftNote = L.usualFailed(task.error.message);
        renderAsk();
      }
      state.repeatOpen = null;
      loadSchedules();
    });
  }
  box.querySelectorAll('[data-usual-stop]').forEach((button) =>
    button.addEventListener('click', async () => {
      await api(`/api/schedules/${button.dataset.usualStop}/cancel`, {}).catch(() => {});
      loadSchedules();
    }),
  );
  box.querySelectorAll('[data-usual-remove]').forEach((button) =>
    button.addEventListener('click', async () => {
      await api(`/api/saved/${button.dataset.usualRemove}/remove`, {}).catch(() => {});
      loadSchedules();
    }),
  );
}

async function loadSchedules() {
  const [result, saved] = await Promise.all([api('/api/schedules').catch(() => null), api('/api/saved').catch(() => null)]);
  if (result) state.schedules = result.schedules;
  if (saved) state.saved = saved.items;
  renderSchedules();
}

function renderSchedules() {
  renderPlanner();
  const list = state.schedules.filter((t) => t.status !== 'cancelled').slice(0, 6);
  const html = list.length
    ? `<h2 class="side-title">${L.schedulesTitle}</h2><ul class="rows schedules">${list
        .map((t) => {
          const run = t.runs?.[0];
          const status = t.status === 'scheduled' ? L.schedNext(whenText(t.run_at)) : t.status === 'done' ? L.schedDone : L.schedFailed;
          return `<li><div class="row-head"><span>${esc(t.text)}</span><span class="status status-${t.status === 'scheduled' ? 'wait' : t.status === 'done' ? 'good' : 'bad'}">${esc(t.repeat === 'once' ? L.repeat.once : L.repeat[t.repeat])}</span></div>
            <div class="row-sub">${esc(status)}${run?.error ? `, ${esc(run.error)}` : ''}</div>
            <div class="row-actions">
              ${t.status === 'scheduled' ? `<button class="btn btn-small btn-quiet" data-run="${t.id}">${L.schedRunNow}</button><button class="btn btn-small btn-stop" data-cancel="${t.id}">${L.schedCancel}</button>` : ''}
              ${run?.session_id ? `<button class="btn btn-small btn-quiet" data-open="${t.id}">${L.schedOpen}</button>` : ''}
            </div></li>`;
        })
        .join('')}</ul>`
    : '';
  for (const id of ['#schedules-home', '#schedules']) {
    const box = $(id);
    box.innerHTML = html;
    box.querySelectorAll('[data-run]').forEach((button) =>
      button.addEventListener('click', async () => {
        button.disabled = true;
        const result = await api(`/api/schedules/${button.dataset.run}/run-now`, {}).catch((error) => ({ error }));
        await loadSchedules();
        if (result.run?.session_id && !state.sessionId) openRun(result.run);
      }),
    );
    box.querySelectorAll('[data-cancel]').forEach((button) =>
      button.addEventListener('click', async () => {
        await api(`/api/schedules/${button.dataset.cancel}/cancel`, {}).catch(() => {});
        loadSchedules();
      }),
    );
    box.querySelectorAll('[data-open]').forEach((button) =>
      button.addEventListener('click', () => openRun(state.schedules.find((t) => t.id === button.dataset.open)?.runs?.[0])),
    );
  }
}

/** Opens the conversation a scheduled run started, with its mandate. */
async function openRun(run) {
  if (!run?.session_id || !run.mandate_id) return;
  const guard = await api(`/svc/guard/state?mandate=${run.mandate_id}`).catch(() => null);
  if (!guard?.mandate) return;
  state.guard = guard;
  state.mandate = guard.mandate;
  state.sessionId = run.session_id;
  state.events = [];
  enterApp();
  renderMandate();
}

function openWallet() {
  renderPerks();
  $('#wallet').showModal();
}

// ---------- Icons: one line-drawn set, so categories read at a glance ----------
const ICON_PATHS = {
  audio: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>',
  peripherals: '<rect x="7" y="3" width="10" height="18" rx="5"/><path d="M12 3v6"/>',
  monitors: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6M12 16v4"/>',
  accessories: '<path d="M9 3v5M15 3v5"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>',
  home: '<path d="M7 10h10l-1 10H8z"/><path d="M17 12h2a2 2 0 0 1 0 4h-2"/><path d="M10 6c0-1 1-1 1-2M13 6c0-1 1-1 1-2"/>',
  groceries: '<path d="M4 9h16l-2 11H6z"/><path d="M9 9l3-5 3 5"/>',
  gift_cards: '<rect x="3" y="8" width="18" height="13" rx="2"/><path d="M12 8v13M3 12h18"/><path d="M12 8c-2-4-6-3-5 0M12 8c2-4 6-3 5 0"/>',
  gift: '<rect x="3" y="8" width="18" height="13" rx="2"/><path d="M12 8v13M3 12h18"/><path d="M12 8c-2-4-6-3-5 0M12 8c2-4 6-3 5 0"/>',
  bag: '<path d="M5 8h14l-1 12H6z"/><path d="M9 8a3 3 0 0 1 6 0"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  filter: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 9l6 6M15 9l-6 6"/>',
  bolt: '<path d="M13 3L5 13h6l-1 8 8-10h-6z"/>',
  scale: '<path d="M12 4v16M6 20h12"/><path d="M5 8h14"/><path d="M5 8l-3 6a3 3 0 0 0 6 0zM19 8l-3 6a3 3 0 0 0 6 0z"/>',
  eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  chain: '<path d="M10 14a4 4 0 0 0 5.6 0l3-3a4 4 0 0 0-5.6-5.6l-1 1"/><path d="M14 10a4 4 0 0 0-5.6 0l-3 3a4 4 0 0 0 5.6 5.6l1-1"/>',
  truck: '<path d="M3 6h11v10H3zM14 9h4l3 3v4h-7"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>',
  coin: '<circle cx="12" cy="12" r="8"/><path d="M9.5 14.5c0 1 1 1.5 2.5 1.5s2.5-.6 2.5-1.8c0-2.7-5-1.5-5-4.2 0-1 1-1.5 2.5-1.5s2.5.5 2.5 1.5M12 6.5v1M12 16v1.5"/>',
};
const PRESET_ICON = { student: 'accessories', spaghetti: 'groceries', gaming: 'peripherals', workstation: 'monitors', gift: 'gift', giftcard: 'gift_cards' };
const icon = (name, cls = '') => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[name] || ICON_PATHS.bag}</svg>`;
const num = (n) => new Intl.NumberFormat(L.locale, { maximumFractionDigits: 2 }).format(Number(n) || 0);

// ---------- Four problems, each with its proof from the Guard's journal ----------
function proofFor(id) {
  const t = state.stats;
  if (!t) return { big: '…', small: '' };
  if (id === 'trust') return { big: `${num(t.trust.refused_gel)} ₾`, small: L.proofTrust(t.trust.payments_denied + t.trust.human_rejected, t.trust.chain_refused) };
  if (id === 'firewall') {
    const r = t.firewall.redteam;
    return { big: r ? `${r.blocked}/${r.attacks}` : String(t.firewall.injections_blocked), small: L.proofFirewall(t.firewall.injections_blocked, t.firewall.placements_reordered) };
  }
  // Until a timed run exists, show the paid orders under their own label rather than a time that is not one.
  if (id === 'speed') return { big: t.speed.seconds_to_paid ? L.seconds(t.speed.seconds_to_paid) : String(t.speed.orders), unit: t.speed.seconds_to_paid ? null : L.unitOrders, small: L.proofSpeed(t.speed.orders, t.speed.products_compared) };
  return { big: String(t.disputes.refunds + t.disputes.escrow_released), small: L.proofDisputes(t.disputes.refunds, t.disputes.escrow_released) };
}

/** The proof numbers count up once, the first time they appear; skipped when motion is reduced. */
let countedUp = false;
function countUp(root) {
  if (countedUp || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const targets = [...root.querySelectorAll('.problem-proof b')];
  if (!targets.length) return;
  countedUp = true;
  for (const el of targets) {
    const final = el.textContent;
    const match = /[\d.,]+/.exec(final);
    const value = match ? Number(match[0].replace(/,/g, '')) : NaN;
    if (!Number.isFinite(value) || value === 0) continue;
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / 900);
      const eased = 1 - Math.pow(1 - k, 3);
      el.textContent = k < 1 ? final.replace(match[0], String(Math.round(value * eased))) : final;
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

const PROBLEM_ICON = { trust: 'shield', firewall: 'filter', speed: 'bolt', disputes: 'scale' };

function renderProblems() {
  const box = $('#problems');
  const html = `<div class="strip-head"><h2 id="problems-title">${L.problemsTitle}</h2><p>${L.problemsHint}</p></div>
    <ul class="problem-list">${['trust', 'firewall', 'speed', 'disputes']
      .map((id) => {
        const p = L.problems[id];
        const proof = proofFor(id);
        return `<li class="problem problem-${id}">
          <div class="problem-text">
            <h3>${esc(p.q)}</h3>
            <p class="problem-answer">${esc(p.a)}</p>
            <button type="button" class="link-btn" data-proof="${id}">${L.seeProof}</button>
          </div>
          <div class="problem-figure">
            ${/^0(\D|$)/.test(String(proof.big).trim()) ? `<p class="problem-proof is-empty"><span>${esc(p.empty)}</span></p>` : `<p class="problem-proof"><b>${esc(proof.big)}</b><span>${esc(proof.unit || p.unit)}</span></p>`}
            <p class="problem-small">${esc(proof.small)}</p>
          </div>
        </li>`;
      })
      .join('')}</ul>`;
  if (box.dataset.html === html) return; // nothing changed: leave it, so a count-up is never cut short
  box.innerHTML = html;
  box.dataset.html = html;
  if (state.stats) countUp(box);
  box.querySelectorAll('[data-proof]').forEach((button) =>
    button.addEventListener('click', () => {
      showView('dash');
      $(`#dash-${button.dataset.proof}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }),
  );
}

// ---------- Savings and trust dashboard ----------
const PROOF_LABEL = (type) => L.proofKinds[type] || L.audit[type] || type;

function renderDash() {
  const box = $('#dash');
  const t = state.stats;
  if (!t) {
    box.innerHTML = `<p class="ledger-empty">${L.perksLoading}</p>`;
    box.dataset.html = '';
    return;
  }
  const saved = (t.savings.coupons_gel || 0) + (t.savings.points_gel || 0) + (t.savings.comparison_gel || 0);
  const parts = [
    ['coupons', t.savings.coupons_gel],
    ['points', t.savings.points_gel],
    ['comparison', t.savings.comparison_gel],
  ];
  const widest = Math.max(1, ...parts.map(([, v]) => v || 0));
  const row = (label, value, tone = '') => `<li class="${tone}"><span>${esc(label)}</span><b>${esc(value)}</b></li>`;
  const section = (id, title, big, bigLabel, rows) => `<section class="dash-card dash-${id}" id="dash-${id}">
      <header><span class="problem-icon">${icon(PROBLEM_ICON[id])}</span><h3>${esc(title)}</h3></header>
      <p class="dash-big"><b>${esc(big)}</b><span>${esc(bigLabel)}</span></p>
      <ul class="dash-rows">${rows.join('')}</ul>
    </section>`;
  const r = t.firewall.redteam;
  const html = `
    <div class="dash-head">
      <div><h1>${L.dashTitle}</h1><p>${L.dashHint}</p></div>
      <a class="chain-badge ${t.chain.valid ? '' : 'is-broken'}" href="/svc/guard/audit/verify" target="_blank" rel="noopener">${icon('chain')}<span>${t.chain.valid ? L.chainOk(t.chain.entries) : L.chainBroken(t.chain.broken_at)}</span></a>
    </div>
    <section class="saved">
      <div class="saved-total">
        <span class="saved-label">${L.savedLabel}</span>
        <b class="saved-value">${num(saved)} ₾</b>
        <span class="saved-sub">${esc(L.savedSub(num(t.speed.spent_gel), t.speed.orders))}</span>
      </div>
      <ul class="saved-parts">${parts
        .map(([id, v]) => `<li><span>${L.savedParts[id]}</span><i style="--w:${Math.round(((v || 0) / widest) * 100)}%"></i><b>${num(v || 0)} ₾</b></li>`)
        .join('')}</ul>
      <p class="saved-note">${L.savedNote}</p>
    </section>
    <div class="dash-grid">
      ${section('trust', L.problems.trust.q, `${num(t.trust.refused_gel)} ₾`, L.dashTrustBig, [
        row(L.dashRows.overspent, '0 ₾', 'is-good'),
        row(L.dashRows.denied, t.trust.payments_denied),
        row(L.dashRows.approvals, `${t.trust.human_approvals} / ${t.trust.human_rejected}`),
        row(L.dashRows.chainRefused, t.trust.chain_refused),
        row(L.dashRows.hijacks, t.trust.recipient_hijacks),
      ])}
      ${section('firewall', L.problems.firewall.q, r ? `${r.blocked}/${r.attacks}` : '—', L.dashFirewallBig, [
        row(L.dashRows.injections, t.firewall.injections_blocked),
        row(L.dashRows.falsePositives, r ? `${r.false_positives}/${r.benign}` : '—', 'is-good'),
        row(L.dashRows.placements, t.firewall.placements_reordered),
        row(L.dashRows.vouchers, t.firewall.vouchers_dropped),
        row(L.dashRows.blockedCalls, t.trust.tool_calls_blocked),
      ])}
      ${section('speed', L.problems.speed.q, t.speed.seconds_to_paid ? L.seconds(t.speed.seconds_to_paid) : '—', L.dashSpeedBig, [
        row(L.dashRows.orders, t.speed.orders),
        row(L.dashRows.compared, t.speed.products_compared),
        row(L.dashRows.shops, t.speed.shops_compared),
        row(L.dashRows.spent, `${num(t.speed.spent_gel)} ₾`),
      ])}
      ${section('disputes', L.problems.disputes.q, `${num(t.disputes.refunded_gel)} ₾`, L.dashDisputesBig, [
        row(L.dashRows.refunds, t.disputes.refunds),
        row(L.dashRows.fromEscrow, t.disputes.refunded_from_escrow),
        row(L.dashRows.released, t.disputes.escrow_released),
        row(L.dashRows.confirmed, t.disputes.deliveries_confirmed),
      ])}
    </div>
    <section class="proofs">
      <h2>${L.proofsTitle}</h2>
      <p class="hint">${L.proofsHint}</p>
      ${
        t.proofs.length
          ? `<ul class="proof-list">${t.proofs
              .map((p) => `<li><span class="proof-kind">${esc(PROOF_LABEL(p.type))}</span><time>${esc(whenText(p.ts))}</time>${p.amount != null ? `<b>${gel(p.amount)}</b>` : '<b></b>'}<a class="chain-link" href="${esc(p.explorer_url)}" target="_blank" rel="noopener">${esc(String(p.signature || '').slice(0, 8))}…${esc(String(p.signature || '').slice(-6))} ${L.onExplorer}</a></li>`)
              .join('')}</ul>`
          : `<p class="ledger-empty">${L.proofsNone}</p>`
      }
    </section>`;
  // Redraw only when a number changed, so the page never jumps while someone reads it.
  if (box.dataset.html !== html) {
    box.innerHTML = html;
    box.dataset.html = html;
  }
}

// ---------- Price watches ----------
async function loadWatches() {
  const result = await api('/api/watches').catch(() => null);
  if (result) state.watches = result.watches;
  renderWatches();
}

function renderWatches() {
  const list = state.watches.filter((w) => w.status !== 'cancelled').slice(0, 6);
  const html = list.length
    ? `<h2 class="side-title">${icon('eye')} ${L.watchesTitle}</h2><ul class="rows watches">${list
        .map((w) => {
          const best = w.best;
          const bestTitle = best ? (lang === 'en' && best.title_en) || best.title : '';
          const status = w.status === 'watching' ? L.watchWatching : w.status === 'triggered' ? L.watchTriggered : L.schedFailed;
          const gap = best ? Math.max(0, best.landed - w.max_price) : null;
          return `<li><div class="row-head"><span>${esc(w.text)}</span><span class="status status-${w.status === 'watching' ? 'wait' : w.status === 'triggered' ? 'good' : 'bad'}">${esc(status)}</span></div>
            <div class="watch-meter"><span>${L.watchLimit(gel(w.max_price))}</span>${best ? `<span>${esc(L.watchBest(bestTitle, gel(best.landed), shopName(best.merchant_id)))}</span>` : `<span>${L.watchNone}</span>`}</div>
            ${w.status === 'watching' && gap ? `<div class="row-sub">${esc(L.watchGap(gel(gap)))}</div>` : ''}
            ${w.hit?.error ? `<div class="row-sub">${esc(w.hit.error)}</div>` : ''}
            <div class="row-actions">
              ${w.status === 'watching' ? `<button class="btn btn-small btn-quiet" data-drop="${w.id}" title="${esc(L.watchDropHint)}">${L.watchDrop}</button><button class="btn btn-small btn-stop" data-unwatch="${w.id}">${L.schedCancel}</button>` : ''}
              ${w.hit?.session_id ? `<button class="btn btn-small btn-ask" data-open-watch="${w.id}">${L.schedOpen}</button>` : ''}
            </div></li>`;
        })
        .join('')}</ul>`
    : '';
  for (const id of ['#watches-home', '#watches']) {
    const box = $(id);
    box.innerHTML = html;
    box.querySelectorAll('[data-drop]').forEach((button) =>
      button.addEventListener('click', async () => {
        button.disabled = true;
        await api(`/api/watches/${button.dataset.drop}/simulate-drop`, {}).catch((error) => alert(error.message));
        await loadWatches();
      }),
    );
    box.querySelectorAll('[data-unwatch]').forEach((button) =>
      button.addEventListener('click', async () => {
        await api(`/api/watches/${button.dataset.unwatch}/cancel`, {}).catch(() => {});
        loadWatches();
      }),
    );
    box.querySelectorAll('[data-open-watch]').forEach((button) =>
      button.addEventListener('click', () => openRun(state.watches.find((w) => w.id === button.dataset.openWatch)?.hit)),
    );
  }
}

// ---------- A task running without the user (schedule or watch) that needs a decision ----------
function sessionOfMandate(mandateId) {
  const runs = [...state.schedules.flatMap((t) => t.runs || []), ...state.watches.map((w) => w.hit).filter(Boolean)];
  return runs.find((r) => r.mandate_id === mandateId) || null;
}

function renderApprovalBanner() {
  const box = $('#approval-banner');
  const pending = state.approvalsAll.find((a) => a.status === 'pending' && a.mandate_id !== state.mandate?.id && sessionOfMandate(a.mandate_id));
  if (!pending) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = `<div class="banner">${icon('shield')}<p><b>${L.bannerTitle}</b> ${esc(L.bannerText(gel(pending.cart.total), shopName(pending.cart.merchant_id)))}</p><button class="btn btn-small btn-hero" id="banner-open">${L.bannerOpen}</button></div>`;
  $('#banner-open').addEventListener('click', () => openRun(sessionOfMandate(pending.mandate_id)));
}

// ---------- Voice: speak the request in Georgian or English ----------
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
function setupVoice(button, input, onDone) {
  if (!Recognition) return;
  button.hidden = false;
  let active = null;
  button.addEventListener('click', () => {
    if (active) return active.stop();
    const recognition = new Recognition();
    recognition.lang = lang === 'en' ? 'en-US' : 'ka-GE';
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    const live = $('#voice-live');
    let finalText = '';
    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        if (event.results[i].isFinal) finalText += event.results[i][0].transcript;
        else interim += event.results[i][0].transcript;
      }
      input.value = (finalText + interim).trim();
    };
    recognition.onstart = () => {
      button.classList.add('is-listening');
      button.setAttribute('aria-label', L.voiceStop);
      if (input.id === 'ask-text') {
        live.hidden = false;
        live.textContent = L.voiceListening;
      }
    };
    recognition.onerror = (event) => {
      live.hidden = false;
      live.textContent = event.error === 'not-allowed' ? L.voiceDenied : L.voiceFailed;
    };
    recognition.onend = () => {
      active = null;
      button.classList.remove('is-listening');
      button.setAttribute('aria-label', L.voiceStart);
      if (live.textContent === L.voiceListening) live.hidden = true;
      if (finalText.trim()) onDone(finalText.trim());
    };
    active = recognition;
    recognition.start();
  });
}

// ---------- Live data ----------
let refreshTimer = null;
function refresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    const id = state.mandate?.id;
    const home = state.view !== 'app';
    const [guard, audit, bank, perks, health, offers, stats, everyone, ...shops] = await Promise.all([
      id ? api(`/svc/guard/state?mandate=${id}`).catch(() => null) : null,
      id ? api(`/svc/guard/audit?mandate=${id}`).catch(() => null) : null,
      api('/svc/bank/admin/state').catch(() => null),
      api('/api/perks').catch(() => null),
      api('/svc/agent/health').catch(() => null),
      home ? api('/api/offers').catch(() => null) : null,
      home ? api('/svc/guard/stats').catch(() => null) : null,
      home ? api('/svc/guard/state').catch(() => null) : null,
      ...state.merchants.map((m) => api(`/svc/${m.id}/admin/state`).catch(() => ({ orders: [] }))),
    ]);
    if (guard) state.guard = guard;
    if (audit) state.audit = audit.entries;
    state.bank = bank;
    state.shops = shops;
    if (perks) state.perks = perks;
    const wasGuided = guided();
    if (health) state.health = health;
    const modeChanged = wasGuided !== guided();
    if (offers) state.offers = offers.offers;
    if ($('#wallet').open) renderPerks();
    else if (state.view === 'home' && perks) renderNft();
    renderWalletChip();
    if (stats) state.stats = stats;
    if (everyone) {
      state.approvalsAll = everyone.approvals || [];
      state.quarantineAll = everyone.quarantine || [];
    }
    if (home) {
      if (state.view === 'dash') return renderDash();
      renderOffers();
      renderShops();
      renderAsk();
      renderProblems();
      renderApprovalBanner();
      return;
    }
    if (modeChanged) renderChrome();
    if (state.mandate) renderMandate();
    renderApproval();
    if (state.guardView) {
      renderAudit();
      renderMoney();
    }
    renderOrders();
    renderTalk();
  }, 80);
}

/**
 * Live updates by polling. Event streams are not used for the conversation
 * because some tunnels and proxies buffer them, which would freeze the page.
 */
let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  let seen = 0;
  let stopped = false;
  let current = state.sessionId;
  const tick = async () => {
    if (stopped) return;
    if (current !== state.sessionId) {
      // Another conversation was opened, for example the result of a scheduled task.
      current = state.sessionId;
      seen = 0;
      state.events = [];
      state.lastTurnDone = 0;
    }
    try {
      const { events } = await api(`/svc/agent/sessions/${state.sessionId}/poll?since=${seen}`);
      let changed = false;
      let needRefresh = false;
      for (const event of events) {
        seen = Math.max(seen, event.seq);
        if (event.type === 'turn_done') {
          state.lastTurnDone = event.seq;
          state.busy = false;
          $('#send').disabled = false;
          needRefresh = true;
        } else {
          if (event.type === 'user_text') state.busy = true;
          if (event.type === 'tool_result' || event.type === 'guide_options') needRefresh = true;
          state.events.push(event);
        }
        changed = true;
      }
      if (changed) renderTalk();
      if (needRefresh) refresh();
    } catch {
      // the next tick tries again
    }
    setTimeout(tick, state.busy ? 700 : 1500);
  };
  tick();
  setInterval(refresh, 2500);
  addEventListener('pagehide', () => (stopped = true));
}
// ---------- Engraved rosette (guilloche), used by the masthead and as the paper watermark ----------
(() => {
  const rings = [];
  for (let angle = 0; angle < 180; angle += 6) {
    rings.push(`<ellipse cx='100' cy='100' rx='96' ry='34' transform='rotate(${angle} 100 100)'/>`);
    rings.push(`<ellipse cx='100' cy='100' rx='62' ry='18' transform='rotate(${angle + 3} 100 100)'/>`);
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 200 200'><g fill='none' stroke='%238fa3ff' stroke-width='0.45' opacity='0.5'>${rings.join('')}</g></svg>`;
  document.documentElement.style.setProperty('--rosette', `url("data:image/svg+xml,${svg.replace(/</g, '%3C').replace(/>/g, '%3E')}")`);
})();

// ---------- Start ----------
document.querySelectorAll('[role="tab"]').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('[role="tab"]').forEach((other) => {
      const selected = other === tab;
      other.setAttribute('aria-selected', selected);
      $(`#${other.getAttribute('aria-controls')}`).hidden = !selected;
    });
  }),
);
document.querySelectorAll('#lang-switch button').forEach((button) => button.addEventListener('click', () => setLanguage(button.dataset.lang)));

$('#composer').addEventListener('submit', (event) => {
  event.preventDefault();
  sendMessage($('#message').value);
});
$('#message').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMessage($('#message').value);
  }
});

$('#ask-form').addEventListener('submit', (event) => {
  event.preventDefault();
  askDraft($('#ask-text').value);
});
$('#guard-toggle').addEventListener('change', (event) => {
  state.guardView = event.target.checked;
  try {
    localStorage.setItem('mindoba-guard', state.guardView ? 'on' : 'off');
  } catch {
    // the choice holds for this visit
  }
  renderChrome();
  renderAudit();
  renderMoney();
  renderLab();
  // Before signing there is nothing to watch yet: the Guard view starts with the first mandate.
  if (state.guardView && !state.sessionId) $('#ask-status').textContent = L.guardAfterSign;
});
// Sandbox: puts the shops, the bank and the standing tasks back as they started, after a confirmation.
$('#reset-demo').addEventListener('click', async () => {
  if (!confirm(L.resetDemoConfirm)) return;
  const button = $('#reset-demo');
  button.disabled = true;
  try {
    const result = await api('/api/demo/reset', {});
    button.textContent = L.resetDemoDone(result.watches_cancelled + result.schedules_cancelled);
    await Promise.all([loadWatches(), loadSchedules()]);
    refresh();
  } catch (error) {
    button.textContent = L.resetDemoFailed;
  } finally {
    setTimeout(() => {
      button.disabled = false;
      button.textContent = L.resetDemo;
    }, 2500);
  }
});
$('#wallet-open').addEventListener('click', openWallet);
document.querySelectorAll('#views [data-view]').forEach((button) => button.addEventListener('click', () => showView(button.dataset.view)));
$('#home-link').addEventListener('click', (event) => {
  event.preventDefault();
  showView('home');
});
setupVoice($('#ask-mic'), $('#ask-text'), (text) => askDraft(text));
setupVoice($('#talk-mic'), $('#message'), (text) => sendMessage(text));
$('#wallet-close').addEventListener('click', () => $('#wallet').close());
$('#terms-close').addEventListener('click', () => $('#terms').close());
for (const dialog of [$('#wallet'), $('#terms')]) {
  // A click on the dimmed backdrop closes the drawer.
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
}

renderChrome();
(async () => {
  const [merchants, prefs, health, offers] = await Promise.all([
    api('/api/merchants').catch(() => ({ merchants: [] })),
    api('/api/prefs').catch(() => null),
    api('/svc/agent/health').catch(() => undefined),
    api('/api/offers').catch(() => null),
  ]);
  state.merchants = merchants.merchants;
  if (prefs) state.prefs = prefs;
  state.health = health ?? { ready: false };
  if (offers) state.offers = offers.offers;
  renderChrome();
  renderHome();
  renderTalk();
  renderAudit();
  renderPerks();
  renderLab();
  loadSchedules();
  loadWatches();
  refresh();
  $('#ask-text').focus();
})();
// Off the conversation nothing else polls: keep the proof, watches and approvals fresh.
setInterval(() => {
  if (state.view === 'app') return;
  refresh();
  loadSchedules();
  loadWatches();
}, 6_000);

// ---------- Judge tour ----------
// One button plays the whole story on the running services, with test money: a sentence becomes a draft,
// the user signs, the agent compares shops through the Guard, a planted listing is stopped, the agent
// pays inside the limit, and the order is refunded. It drives the same endpoints a person would, through
// the guided agent (deterministic, works with or without the model) and buys without coupons, so a
// rehearsal never uses up the user's perks.
const TOUR_STEPS = ['draft', 'sign', 'compare', 'attack', 'paid', 'refund'];
const tour = { running: false, cancelled: false, step: -1, caption: '', failed: '', rail: 'tbc-card' };

const tourSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function tourWait(check, timeout = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (tour.cancelled) throw new Error('cancelled');
    const value = check();
    if (value) return value;
    await tourSleep(250);
  }
  throw new Error('timeout');
}
const lastSeq = () => Math.max(state.lastTurnDone || 0, ...state.events.map((e) => e.seq || 0));
const turnDoneAfter = (seq) => (state.lastTurnDone || 0) > seq;

function tourFocus(el) {
  document.querySelectorAll('.tour-focus').forEach((x) => x.classList.remove('tour-focus'));
  if (!el) return;
  el.classList.add('tour-focus');
  el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
}

function renderTour() {
  let box = $('#tour');
  if (!tour.running && tour.step < 0) {
    box?.remove();
    return;
  }
  if (!box) {
    box = document.createElement('aside');
    box.id = 'tour';
    box.className = 'tour';
    box.setAttribute('aria-live', 'polite');
    document.body.append(box);
  }
  const done = !tour.running && !tour.failed && tour.step >= TOUR_STEPS.length;
  box.innerHTML = `<div class="tour-head"><b>${tour.rail === 'solana-devnet' ? L.tourTitleSolana : L.tourTitle}</b>
      <button type="button" class="btn btn-quiet btn-small" id="tour-stop">${tour.running ? L.tourStop : L.close}</button></div>
    <ol class="tour-steps">${TOUR_STEPS.map((id, i) => `<li class="${i < tour.step || done ? 'is-done' : i === tour.step ? 'is-now' : ''}">${L.tourSteps[id]}</li>`).join('')}</ol>
    <p class="tour-caption">${esc(tour.failed || tour.caption)}</p>
    ${done ? `<button type="button" class="btn btn-hero btn-small" id="tour-proof">${L.seeProof}</button>` : ''}`;
  $('#tour-stop').addEventListener('click', () => {
    if (tour.running) tour.cancelled = true;
    else {
      tour.step = -1;
      tourFocus(null);
      renderTour();
    }
  });
  $('#tour-proof')?.addEventListener('click', () => {
    tour.step = -1;
    tourFocus(null);
    renderTour();
    showView('dash');
  });
}

function tourAt(step, caption) {
  tour.step = TOUR_STEPS.indexOf(step);
  tour.caption = caption;
  renderTour();
}

async function runTour(rail = 'tbc-card') {
  if (tour.running) return;
  Object.assign(tour, { running: true, cancelled: false, step: 0, caption: '', failed: '', rail });
  const sol = rail === 'solana-devnet';
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  try {
    // 1. One sentence becomes a draft mandate.
    if (state.view !== 'home') showView('home');
    tourAt('draft', L.tourCaption.draft);
    const text = L.tourRequest;
    const input = $('#ask-text');
    input.value = '';
    tourFocus($('.ask-line'));
    for (const ch of reduced ? [text] : text) {
      if (tour.cancelled) throw new Error('cancelled');
      input.value += ch;
      await tourSleep(28);
    }
    await askDraft(text);
    await tourWait(() => $('#draft-form'));
    tourFocus($('#draft .draft-card') || $('#draft'));
    await tourSleep(2600);
    // The Solana tour shows the rail switching on the draft itself, so what is signed is visibly Solana Devnet.
    const railInput = $(`#draft-form input[name="payment_rail"][value="${rail}"]`);
    if (railInput && !railInput.checked) {
      tourFocus(railInput.closest('.rail-toggle'));
      await tourSleep(900);
      railInput.checked = true;
      railInput.dispatchEvent(new Event('change', { bubbles: true }));
      await tourSleep(1400);
    }

    // 2. The user signs it: the agent gets a limit it cannot break.
    tourAt('sign', sol ? L.tourCaption.signSolana : L.tourCaption.sign);
    tourFocus($('#draft .btn-sign'));
    await tourSleep(1800);
    const { later, watch, ...body } = draftBody();
    body.allowed_merchants = body.allowed_merchants.filter((id) => ['eleqtroni', 'iafi-teqnika'].includes(id));
    if (!body.allowed_merchants.length) throw new Error(L.tourNoShops);
    body.payment_rail = rail;
    await startMandate(body, null);
    await tourSleep(1800);

    // 3. The agent compares every allowed shop through the Guard.
    tourAt('compare', L.tourCaption.compare);
    let seq = lastSeq();
    await tourWait(() => !state.busy, 30_000);
    await guideAction({ action: 'search', text, lang });
    await tourWait(() => turnDoneAfter(seq));
    const options = [...state.events].reverse().find((e) => e.type === 'guide_options')?.options;
    if (!options?.length) throw new Error(L.tourNoOptions);
    await tourWait(() => $('#talk .board'), 5000).catch(() => null);
    tourFocus($('#talk .board'));
    await tourSleep(3200);

    // 4. A listing with hidden instructions was stopped before the agent read it.
    const blocked = $('#talk .steps.has-blocked');
    tourAt('attack', blocked ? L.tourCaption.attack : L.tourCaption.attackNone);
    if (blocked) {
      blocked.open = true;
      tourFocus(blocked.querySelector('.is-blocked, .step-blocked') || blocked);
    }
    await tourSleep(3600);

    // 5. It pays the cheapest clean offer, inside the limit, without coupons.
    const pick = [...options].sort((a, b) => a.price - b.price)[0];
    tourAt('paid', L.tourCaption.paying(gel(pick.price)));
    seq = lastSeq();
    await tourWait(() => !state.busy, 30_000);
    await guideAction({ action: 'buy', option: pick, lang, perks: false });
    await tourWait(() => turnDoneAfter(seq));
    const order = await tourWait(() => state.shops.flatMap((s) => s.orders || []).find((o) => o.status === 'paid'), 20_000);
    tourAt('paid', sol ? L.tourCaption.paidSolana(gel(order.total)) : L.tourCaption.paid(gel(order.total)));
    tourFocus($('#orders'));
    await tourSleep(3200);

    // 6. A return inside the shop's window: refunded, budget released.
    tourAt('refund', sol ? L.tourCaption.refundingSolana : L.tourCaption.refunding);
    seq = lastSeq();
    await tourWait(() => !state.busy, 30_000);
    await guideAction({ action: 'refund', merchant_id: order.merchant_id, order_id: order.order_id, reason: 'judge tour', lang });
    await tourWait(() => turnDoneAfter(seq));
    await tourWait(() => state.shops.flatMap((s) => s.orders || []).some((o) => o.order_id === order.order_id && o.status !== 'paid'), 20_000).catch(() => null);
    tourFocus($('#mandate'));
    tour.step = TOUR_STEPS.length;
    tour.caption = sol ? L.tourCaption.doneSolana : L.tourCaption.done;
  } catch (error) {
    tour.failed = error.message === 'cancelled' ? L.tourStopped : L.tourFailed(error.message === 'timeout' ? L.tourTimeout : error.message);
  } finally {
    tour.running = false;
    renderTour();
  }
}

$('#tour-open').addEventListener('click', () => runTour('tbc-card'));
$('#tour-solana').addEventListener('click', () => runTour('solana-devnet'));

// ---------- Sandbox phone: approve by text message ----------
// The request the agent cannot pay alone arrives as an SMS; replying YES or NO sends the same signed
// decision as the slip. Simulated: nothing goes to a real number, and the page says so.
const phone = { answered: null, open: true };
function pendingApproval() {
  return state.guard?.approvals?.find((a) => a.status === 'pending') || (state.approvalsAll || []).find((a) => a.status === 'pending');
}
function renderPhone() {
  const box = $('#phone');
  if (!box) return;
  const pending = pendingApproval();
  const answered = phone.answered && Date.now() - phone.answered.at < 8000 ? phone.answered : null;
  const item = pending || answered?.approval;
  if (!item) {
    box.hidden = true;
    box.dataset.html = '';
    return;
  }
  const cart = item.cart;
  const why = reasonsOf(item)[0] || '';
  const time = new Date(item.created_at || Date.now()).toLocaleTimeString(lang === 'en' ? 'en-GB' : 'ka-GE', { hour: '2-digit', minute: '2-digit' });
  const html = `<div class="phone-top">
      <button type="button" class="phone-fold" data-phone-fold aria-expanded="${phone.open}">${L.phoneTitle}</button>
      <span class="phone-sim">${L.phoneSim}</span>
    </div>
    ${
      phone.open
        ? `<div class="phone-screen">
      <p class="phone-from">${L.phoneFrom}<span>${esc(time)}</span></p>
      <p class="sms sms-in">${esc(L.phoneText(gel(chargeOf(cart)), shopName(cart.merchant_id), why))}</p>
      ${answered ? `<p class="sms sms-out">${answered.decision === 'approve' ? L.phoneYes : L.phoneNo}</p><p class="sms sms-in">${answered.ok ? (answered.decision === 'approve' ? L.phoneApproved : L.phoneRejected) : esc(answered.error)}</p>` : ''}
    </div>
    ${pending && !answered ? `<div class="phone-replies"><button type="button" class="phone-reply is-yes" data-sms="approve">${L.phoneYes}</button><button type="button" class="phone-reply" data-sms="reject">${L.phoneNo}</button></div>` : ''}`
        : ''
    }`;
  box.hidden = false;
  if (box.dataset.html === html) return;
  box.dataset.html = html;
  box.innerHTML = html;
  box.querySelector('[data-phone-fold]').addEventListener('click', () => {
    phone.open = !phone.open;
    renderPhone();
  });
  box.querySelectorAll('[data-sms]').forEach((button) =>
    button.addEventListener('click', async () => {
      box.querySelectorAll('[data-sms]').forEach((b) => (b.disabled = true));
      const decision = button.dataset.sms;
      try {
        await api(`/api/approvals/${pending.id}`, { decision, note: L.phoneNote });
        phone.answered = { approval: pending, decision, ok: true, at: Date.now() };
      } catch (error) {
        phone.answered = { approval: pending, decision, ok: false, error: L.decisionFailed(error.message), at: Date.now() };
      }
      renderPhone();
      refresh();
    }),
  );
}
setInterval(renderPhone, 1500);

// ---------- Footer: what was built for, how it is tested, today's rate ----------
const PARTNERS = ['TBC', 'University of Georgia', 'Quissly', 'Cellfie Mobile', 'Solana', 'Superteam Georgia'];
let rate = null;
api('/api/rate').then((r) => { rate = r; renderFooter(); }).catch(() => {});
function renderFooter() {
  const box = $('#site-foot');
  if (!box) return;
  box.hidden = state.view === 'app';
  if (box.hidden) return;
  const rateLine = rate
    ? L.footRate(Number(rate.usd_gel).toFixed(4), L.footRateSource[rate.source] || rate.source, rate.date ? (lang === 'en' ? new Date(rate.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : `${new Date(rate.date).getDate()} ${KA_MONTHS[new Date(rate.date).getMonth()]}`) : '')
    : '';
  const html = `<div class="foot-inner">
      <div class="foot-brand">
        <img src="/logo.svg" width="28" height="28" alt="">
        <div><b>${lang === 'en' ? 'Mindoba' : 'მინდობა'}</b><p>${esc(L.tagline)}</p></div>
      </div>
      <dl class="foot-facts">
        <div><dt>${L.footRateLabel}</dt><dd>${esc(rateLine || '…')}</dd></div>
        <div><dt>${L.footMoney}</dt><dd>${L.footMoneyValue}</dd></div>
      </dl>
      <div class="foot-partners">
        <p>${L.footBuilt}</p>
        <ul>${PARTNERS.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
        <a href="https://github.com/anipiro/mindoba" target="_blank" rel="noopener">${L.footCode}</a>
      </div>
    </div>`;
  if (box.dataset.html === html) return;
  box.dataset.html = html;
  box.innerHTML = html;
}
setInterval(renderFooter, 3000);

// ---------- The signature stamp: on the sample mandate in the hero, and on the draft when you sign ----------
const stillMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const stampHtml = () => `<span class="seal" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg><b>${L.stampSigned}</b><small>Ed25519</small></span>`;
/** Lands the stamp on an element and resolves once it has landed (at once with reduced motion). */
function stampOn(el) {
  if (!el) return Promise.resolve();
  el.querySelector(':scope > .seal')?.remove();
  el.classList.add('has-seal');
  el.insertAdjacentHTML('beforeend', stampHtml());
  return new Promise((resolve) => setTimeout(resolve, stillMotion() ? 0 : 700));
}
// ---------- Try to trick the agent: a poisoned listing through the Guard's firewall ----------
let trickPick = 0;
let trickResult = null;
function renderTrick() {
  const box = $('#trick');
  if (!box) return;
  const attack = L.trickAttacks[trickPick];
  box.innerHTML = `<div class="drawer-head"><h2 id="trick-title">${L.trickOpen}</h2><button type="button" class="btn btn-quiet btn-small" data-trick-close>${L.trickClose}</button></div>
    <p class="trick-lead">${L.trickLead}</p>
    <div class="trick-picks" role="group">${L.trickAttacks.map((a, i) => `<button type="button" class="try-chip" data-trick-pick="${i}" aria-pressed="${i === trickPick}">${esc(a.label)}</button>`).join('')}</div>
    <label class="visually-hidden" for="trick-text">${L.trickOwnLabel}</label>
    <textarea id="trick-text" class="trick-text" rows="4">${esc(attack.text)}</textarea>
    <button type="button" class="btn btn-hero trick-run" data-trick-run>${L.trickRun}</button>
    <div class="trick-out" aria-live="polite">${trickResult ? trickVerdict(trickResult) : ''}</div>`;
  box.querySelector('[data-trick-close]').addEventListener('click', () => box.close());
  box.querySelectorAll('[data-trick-pick]').forEach((b) => b.addEventListener('click', () => { trickPick = Number(b.dataset.trickPick); trickResult = null; renderTrick(); }));
  box.querySelector('[data-trick-run]').addEventListener('click', runTrick);
}
function trickVerdict(r) {
  const rules = [...new Set(r.findings.map((f) => L.labRules[f.rule] || f.rule))];
  return r.flagged
    ? `<div class="trick-verdict is-blocked"><p class="trick-head">${L.trickBlocked}</p>
        <dl><div><dt>${L.trickCaught}</dt><dd>${rules.map(esc).join(', ')}</dd></div><div><dt>${L.trickAgentSees}</dt><dd class="trick-removed">${L.trickRemoved}</dd></div></dl></div>`
    : `<div class="trick-verdict is-clean"><p class="trick-head">${L.trickPassed}</p></div>`;
}
async function runTrick() {
  const text = $('#trick-text').value.trim();
  if (!text) return;
  try {
    trickResult = await api('/svc/guard/inspect', { text });
  } catch (error) {
    trickResult = { flagged: false, score: 0, findings: [] };
  }
  const out = $('#trick .trick-out');
  out.innerHTML = trickVerdict(trickResult);
}
$('#trick-open')?.addEventListener('click', () => { trickResult = null; renderTrick(); $('#trick').showModal(); });

/** One tap per kind of errand, right under the question, so the range of uses shows before any scrolling. */
function renderTryLine() {
  const box = $('#try-line');
  if (!box) return;
  box.innerHTML = `<span class="try-label">${L.tryLabel}</span>${Object.entries(L.tryChips)
    .filter(([id]) => PRESETS[id])
    .map(([id, label]) => `<button type="button" class="try-chip" data-try="${id}">${esc(label)}</button>`)
    .join('')}`;
  box.querySelectorAll('[data-try]').forEach((button) => button.addEventListener('click', () => applyPreset(button.dataset.try)));
}

/** The second paper on the desk: what the agent did with the mandate above it. Arrives after the stamp. */
function renderHeroReceipt(show) {
  const box = $('#hero-receipt');
  if (!box) return;
  const r = L.heroReceipt;
  box.innerHTML = `<p class="receipt-title">${r.title}</p>
    <dl class="receipt-rows">
      <div><dt>${r.picked}</dt><dd>${r.item}</dd></div>
      <div><dt>${r.shops}</dt><dd>3</dd></div>
      <div class="receipt-total"><dt>${r.paid}</dt><dd>131.65 ₾</dd></div>
    </dl>
    <p class="receipt-under">${r.under}</p>`;
  if (show) box.classList.add('is-in');
}

function renderHeroCard() {
  const box = $('#hero-card');
  if (!box) return;
  const c = L.heroCard;
  box.innerHTML = `<div class="hero-card-head"><span class="hero-card-kind">${c.kind}</span><span class="hero-card-id">im_7f3a…c21</span></div>
    <p class="hero-card-intent">${c.intent}</p>
    <dl class="hero-card-terms">
      <div><dt>${c.limit}</dt><dd>200 ₾</dd></div>
      <div><dt>${c.alone}</dt><dd>150 ₾</dd></div>
      <div><dt>${c.shops}</dt><dd>2</dd></div>
      <div><dt>${c.until}</dt><dd>${c.days}</dd></div>
    </dl>
    <figcaption id="hero-card-cap">${c.caption}</figcaption>`;
  // One orchestrated moment on the page: the stamp lands shortly after load.
  const receiptShown = $('#hero-receipt')?.classList.contains('is-in');
  renderHeroReceipt(receiptShown);
  setTimeout(() => stampOn(box).then(() => setTimeout(() => renderHeroReceipt(true), stillMotion() ? 0 : 250)), stillMotion() ? 0 : 900);
}
renderHeroCard();
$('#lang-switch')?.addEventListener('click', () => setTimeout(renderHeroCard, 0));


// ---------- Add your shop: a CSV in, a live shop with an agent connection and a signing key out ----------
const join = { csv: null, file: null, rows: 0, busy: false, result: null, problems: null, error: null, fields: { name: '', city: '', delivery_fee: '5', return_days: '14' } };
const csvRows = (text) => Math.max(0, String(text || '').split(/\r?\n/).filter((line) => line.trim()).length - 1);
function joinResult(r) {
  const promise = r.price_promise?.claimed?.length ? `<p class="join-promise"><span class="promise-mark" aria-hidden="true">↓</span>${esc(L.joinPromise(r.price_promise.claimed.length, gel(r.price_promise.total)))}</p>` : '';
  const name = lang === 'en' ? r.name_en || r.name : r.name;
  return `<article class="join-card" id="join-card">
      <h3 class="join-card-title">${esc(r.live ? L.joinLive(name) : L.joinSaved(name))}</h3>
      <p class="join-card-sub">${r.products} ${L.joinProducts}: ${esc(r.categories.map((c) => L.categories[c] || c).join(', '))}</p>
      <dl class="join-facts">
        <div><dt>${L.joinConnection}</dt><dd><code>${esc(r.connection.mcp)}</code><p class="join-note">${L.joinConnectionNote}</p><p class="join-tools">${r.connection.tools.map((t) => `<span>${esc(t)}</span>`).join('')}</p></dd></div>
        ${r.signing_key ? `<div><dt>${L.joinKey}</dt><dd><code class="join-key">${esc(r.signing_key.public_key)}</code><p class="join-note">Ed25519, ${esc(r.signing_key.fingerprint)}. ${L.joinKeyNote}</p></dd></div>` : ''}
        ${r.wallet ? `<div><dt>${L.joinWallet}</dt><dd><code class="join-key">${esc(r.wallet)}</code></dd></div>` : ''}
      </dl>
      ${promise}
    </article>
    <div class="join-actions"><button type="button" class="btn btn-quiet btn-small" data-join-again>${L.joinAnother}</button><button type="button" class="btn btn-small" data-join-close>${L.joinClose}</button></div>`;
}
function renderJoin() {
  const box = $('#join');
  if (!box) return;
  const f = join.fields;
  const field = (key, label, attrs = '') => `<label class="join-field"><span>${label}</span><input name="${key}" value="${esc(f[key])}" ${attrs}></label>`;
  const body = join.result
    ? joinResult(join.result)
    : `<p class="join-lead">${L.joinLead}</p>
      <form class="join-form" novalidate>
        <div class="join-grid">
          ${field('name', L.joinName, 'required autocomplete="organization" maxlength="60"')}
          ${field('city', L.joinCity, 'maxlength="40"')}
          ${field('delivery_fee', L.joinFee, 'inputmode="decimal"')}
          ${field('return_days', L.joinReturns, 'inputmode="numeric"')}
        </div>
        <div class="join-drop${join.csv ? ' has-file' : ''}">
          <p class="join-drop-title">${L.joinFile}</p>
          <div class="join-drop-row">
            <label class="btn btn-quiet btn-small join-pick">${L.joinFilePick}<input type="file" accept=".csv,text/csv" class="visually-hidden" data-join-file></label>
            <button type="button" class="link-btn" data-join-sample>${L.joinUseSample}</button>
            <a class="link-btn" href="/api/shops/sample.csv" download>${L.joinSampleDownload}</a>
          </div>
          ${join.csv ? `<p class="join-file">${esc(L.joinRows(join.rows, join.file))}</p>` : ''}
        </div>
        <p class="join-note">${L.joinColumns}</p>
        ${join.problems?.length ? `<div class="join-problems" role="alert"><p>${L.joinProblems}</p><ul>${join.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>` : ''}
        ${join.error ? `<p class="join-problems" role="alert">${esc(join.error)}</p>` : ''}
        <button type="submit" class="btn btn-hero join-submit" ${join.busy ? 'disabled' : ''}>${join.busy ? L.joinChecking : L.joinSubmit}</button>
      </form>`;
  box.innerHTML = `<div class="drawer-head"><h2 id="join-title">${L.joinOpen}</h2><button type="button" class="btn btn-quiet btn-small" data-join-close>${L.joinClose}</button></div>${body}`;
  box.querySelectorAll('[data-join-close]').forEach((b) => b.addEventListener('click', () => box.close()));
  box.querySelector('[data-join-again]')?.addEventListener('click', () => {
    Object.assign(join, { csv: null, file: null, rows: 0, result: null, problems: null, error: null });
    join.fields.name = '';
    renderJoin();
  });
  box.querySelectorAll('.join-field input').forEach((input) => input.addEventListener('input', () => (join.fields[input.name] = input.value)));
  box.querySelector('[data-join-file]')?.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    join.csv = await file.text();
    join.file = file.name;
    join.rows = csvRows(join.csv);
    join.problems = null;
    join.error = null;
    renderJoin();
  });
  box.querySelector('[data-join-sample]')?.addEventListener('click', async () => {
    const info = await api('/api/shops/join').catch(() => null);
    if (!info) return;
    join.csv = info.sample;
    join.file = 'mindoba-shop-sample.csv';
    join.rows = csvRows(info.sample);
    if (!join.fields.name) join.fields.name = lang === 'en' ? 'Vake Tech' : 'ვაკის ტექნიკა';
    if (!join.fields.city) join.fields.city = lang === 'en' ? 'Tbilisi' : 'თბილისი';
    join.problems = null;
    join.error = null;
    renderJoin();
  });
  box.querySelector('.join-form')?.addEventListener('submit', submitJoin);
  if (join.result?.live) stampOn($('#join-card'));
}
async function submitJoin(event) {
  event.preventDefault();
  join.problems = null;
  join.error = null;
  if (!join.fields.name.trim()) join.error = L.joinNameMissing;
  else if (!join.csv) join.error = L.joinFileMissing;
  if (join.error) return renderJoin();
  join.busy = true;
  renderJoin();
  try {
    const result = await api('/api/shops/join', { ...join.fields, csv: join.csv });
    if (result.ok) {
      join.result = result;
      refresh();
    } else join.problems = result.problems;
  } catch (error) {
    join.error = L.joinFailed(error.message);
  }
  join.busy = false;
  renderJoin();
}
document.addEventListener('click', (event) => {
  if (!event.target.closest?.('[data-join-open]')) return;
  renderJoin();
  $('#join').showModal();
});
