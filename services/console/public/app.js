// Mindoba console: the user's side of the system.
import { STRINGS } from './i18n.js';

const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const gel = (n) => `${Number(n).toFixed(2)} ₾`;
/** Fills {slots} in a translated sentence with ready HTML. */
const fill = (template, slots) => template.replace(/\{(\w+)\}/g, (_, key) => slots[key] ?? '');

// ---------- Language ----------
let lang = 'ka';
try {
  if (localStorage.getItem('mindoba-lang') === 'en') lang = 'en';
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
};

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

function renderChrome() {
  document.documentElement.lang = lang;
  document.title = lang === 'en' ? 'Mindoba' : 'მინდობა';
  $('#brand-name').textContent = document.title;
  $('#tagline').textContent = L.tagline;
  $('#talk-heading').textContent = L.talkTitle;
  $('#message-label').textContent = L.messageLabel;
  $('#send').textContent = L.send;
  $('#message').placeholder = state.sessionId ? L.placeholderReady : L.placeholderLocked;
  $('#tab-audit').textContent = L.tabAudit;
  $('#tab-money').textContent = L.tabMoney;
  $('#tab-lab').textContent = L.tabLab;
  $('#ledger').setAttribute('aria-label', L.ledgerLabel);
  $('#lang-switch').setAttribute('aria-label', L.langLabel);
  document.querySelectorAll('#lang-switch button').forEach((button) => button.setAttribute('aria-pressed', button.dataset.lang === lang));
  // The header stays clean; a note appears only when the agent cannot run at all.
  const note = $('#model-note');
  note.hidden = state.health === null || Boolean(state.health?.ready);
  note.textContent = L.modelMissing;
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
  renderChrome();
  if (state.mandate) renderMandate();
  else renderMandateForm('', typed);
  $('#approval').dataset.id = '';
  renderApproval();
  renderAudit();
  renderMoney();
  renderLab();
  renderTalk();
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
  };
  const rail = (id, title, hint) => `<label class="rail"><input type="radio" name="payment_rail" value="${id}" ${v.payment_rail === id ? 'checked' : ''}>
      <span class="rail-title">${title}</span><span class="rail-hint">${hint}</span></label>`;

  $('#mandate').innerHTML = `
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
      <p>${fill(L.formRest, {
        qty: `<input type="number" class="narrow" name="max_quantity" value="${esc(v.max_quantity)}" min="1" max="20" aria-label="${L.aria.qty}">`,
        date: `<input type="date" name="deliver_by" value="${esc(v.deliver_by)}" aria-label="${L.aria.date}">`,
        days: `<input type="number" class="narrow" name="valid_days" value="${esc(v.valid_days)}" min="1" max="90" aria-label="${L.aria.days}">`,
      })}</p>
      <div class="doc-actions"><button class="btn btn-sign" type="submit">${L.sign}</button></div>
      ${error ? `<p class="doc-error">${esc(error)}</p>` : ''}
    </form>`;
  $('#mandate-form').addEventListener('submit', signMandate);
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
      ${revoked ? `<button class="btn" id="new-mandate">${L.newMandate}</button>` : `<button class="btn btn-stop" id="revoke">${L.revoke}</button>`}
    </div>`;
  state.freshStamp = false;
  $('#revoke')?.addEventListener('click', async () => {
    await api(`/api/mandates/${m.id}/revoke`, {});
    state.freshStamp = true;
    refresh();
  });
  $('#new-mandate')?.addEventListener('click', () => location.reload());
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
  };
  if (body.allowed_categories.length === 0 || body.allowed_merchants.length === 0) return renderMandateForm(L.pickOne, typed);
  if (body.auto_approve_limit > body.budget_total) return renderMandateForm(L.limitOverBudget, typed);
  const button = event.target.querySelector('button[type=submit]');
  button.disabled = true;
  button.textContent = L.signing;
  try {
    const created = await api('/api/mandates', body);
    state.mandate = created.mandate;
    state.sessionId = created.session_id;
    state.freshStamp = true;
    $('#message').disabled = false;
    $('#send').disabled = false;
    renderChrome();
    listen();
    renderTalk();
    refresh();
  } catch (error) {
    renderMandateForm(L.signFailed(error.message), typed);
  }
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
  if (bare === 'create_checkout' && data.cart) return { who, action, outcome: L.cartTotal(gel(data.cart.total)), tone: '' };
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
      .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a class="chain-link" href="$2" target="_blank" rel="noopener">$1</a>');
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

function renderTalk() {
  renderStatus();
  const talk = $('#talk');
  if (state.events.length === 0) {
    const ready = Boolean(state.sessionId);
    talk.innerHTML = `<div class="empty">
      <h3>${ready ? L.emptyReadyTitle : L.emptyLockedTitle}</h3>
      <p>${ready ? L.emptyReadyText : L.emptyLockedText}</p>
      <ol class="how">${L.how.map(([title, text]) => `<li><b>${title}</b> ${text}</li>`).join('')}</ol>
      <p class="starters-title">${ready ? L.startersReady : L.startersLocked}</p>
      <div class="starters">${L.starters.map((s) => `<button type="button" ${ready ? '' : 'disabled'}>${esc(s)}</button>`).join('')}</div>
    </div>`;
    talk.querySelectorAll('.starters button').forEach((button) => button.addEventListener('click', () => sendMessage(button.textContent)));
    return;
  }

  const results = new Map(state.events.filter((e) => e.type === 'tool_result').map((e) => [e.id, e]));
  const open = new Set([...talk.querySelectorAll('details[open]')].map((d) => d.dataset.id));
  const atBottom = talk.scrollHeight - talk.scrollTop - talk.clientHeight < 60;

  talk.innerHTML =
    state.events
      .map((event) => {
        if (event.type === 'user_text') return `<div class="msg msg-user">${esc(event.text)}</div>`;
        if (event.type === 'assistant_text') return `<div class="msg msg-agent">${formatReply(event.text)}</div>`;
        if (event.type === 'thinking') return `<div class="thinking">${esc(event.text.length > 320 ? `${event.text.slice(0, 320)}…` : event.text)}</div>`;
        if (event.type === 'error') return `<div class="msg msg-error">${esc(event.message)}</div>`;
        if (event.type === 'tool_call') {
          const result = results.get(event.id);
          const step = describeStep(event, result);
          return `<details class="step ${step.tone ? `is-${step.tone}` : ''}" data-id="${esc(event.id)}" ${open.has(event.id) ? 'open' : ''}>
            <summary><span class="who">${esc(step.who)}</span><span>${esc(step.action)}</span><span class="outcome">${esc(step.outcome)}</span></summary>
            <pre>${esc(JSON.stringify(event.input, null, 2))}</pre>${result ? `<pre>${esc(pretty(result.output))}</pre>` : ''}
          </details>`;
        }
        return '';
      })
      .join('') + (state.busy ? `<div class="working">${L.working}</div>` : '');
  if (atBottom) talk.scrollTop = talk.scrollHeight;
}

async function sendMessage(text) {
  const value = text.trim();
  if (!value || !state.sessionId || state.busy) return;
  state.busy = true;
  $('#send').disabled = true;
  $('#message').value = '';
  renderStatus();
  try {
    await api(`/svc/agent/sessions/${state.sessionId}/messages`, { text: value });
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
    </table>
    <blockquote>${L.slipReason} ${esc(pending.justification)}</blockquote>
    <label class="visually-hidden" for="slip-note">${L.slipNote}</label>
    <input id="slip-note" type="text" placeholder="${L.slipNote}" value="${esc(note)}">
    <div class="slip-actions">
      <button class="btn btn-go" data-decision="approve">${L.approve(gel(cart.total))}</button>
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

// ---------- Journal ----------
const chainLink = (signature, href) =>
  `<a class="chain-link" href="${esc(href)}" target="_blank" rel="noopener">${esc(String(signature).slice(0, 10))}…${esc(String(signature).slice(-6))} ${L.onExplorer}</a>`;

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
      return ['go', A.solana_payment_sent(gel(d.amount)), `${(d.lamports / 1e9).toFixed(4)} SOL, ${chainLink(d.signature, d.explorer_url)}`];
    case 'solana_payment_failed':
      return ['stop', A.solana_payment_failed, text(lang === 'en' ? d.reason_en || d.reason : d.reason)];
    case 'refund_verified':
      return ['go', A.refund_verified(gel(d.amount)), d.explorer_url ? chainLink(d.signature, d.explorer_url) : text(d.order_id)];
    case 'status_mismatch':
      return ['stop', A.status_mismatch, text(A.mismatchDetail(d.merchant_says, d.bank_says))];
    case 'cart_signature_invalid':
      return ['stop', A.cart_signature_invalid];
    case 'merchant_unreachable':
      return ['stop', A.merchant_unreachable, text(shopName(d.merchant_id))];
    default:
      return ['', entry.type];
  }
}

function renderAudit() {
  const chain = state.guard?.audit_chain;
  const entries = [...state.audit].reverse();
  $('#panel-audit').innerHTML = `
    ${chain ? `<p class="chain ${chain.valid ? '' : 'broken'}">${chain.valid ? L.chainOk(chain.entries) : L.chainBroken(chain.broken_at)}</p>` : ''}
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
  const sent = state.audit.filter((e) => e.type === 'solana_payment_sent' || (e.type === 'refund_verified' && e.data.explorer_url));
  return `<div class="panel-block">
      <h3>${L.solanaTitle}</h3>
      <div class="stat"><span class="stat-value">${sol.balance_sol === null ? '…' : `${sol.balance_sol.toFixed(4)} SOL`}</span><span class="stat-label">${L.solanaBalance}</span></div>
      <p class="hint">${L.solanaRate((sol.lamports_per_gel / 1e9).toFixed(4))} ${sol.error ? esc(L.solanaDown(sol.error)) : ''}
        <a class="chain-link" href="${esc(sol.explorer_url)}" target="_blank" rel="noopener">${esc(sol.payer.slice(0, 8))}…${esc(sol.payer.slice(-6))} ${L.onExplorer}</a></p>
      ${
        sent.length
          ? `<ul class="rows">${[...sent]
              .reverse()
              .map(
                (e) => `<li><div class="row-head"><span>${gel(e.data.amount)}</span><span class="status status-good">${e.type === 'refund_verified' ? L.solanaRefunded : L.solanaSent}</span></div>
                  <div class="row-sub">${chainLink(e.data.signature, e.data.explorer_url)}, ${time(e.ts)}</div></li>`,
              )
              .join('')}</ul>`
          : `<p class="ledger-empty">${L.solanaNone}</p>`
      }
    </div>`;
}

/** What the user can do with a paid order: report the courier's result, then ask the agent for a refund. */
function orderActions(o) {
  const mandateId = state.mandate?.id || '';
  const file = `<a class="btn btn-quiet btn-small" href="/api/disputes/${o.merchant_id}/${o.order_id}?mandate=${mandateId}&lang=${lang}" target="_blank" rel="noopener">${L.disputeFile}</a>`;
  if (o.status !== 'paid') return ['refunded', 'payment_failed'].includes(o.status) ? `<div class="row-actions">${file}</div>` : '';
  const delivery = o.delivery?.status;
  if (delivery === 'damaged') {
    return `<div class="row-actions"><button class="btn btn-small btn-ask" data-ask-refund="${esc(o.items[0]?.title || o.order_id)}" ${state.busy ? 'disabled' : ''}>${L.askRefund}</button>${file}</div>`;
  }
  if (delivery === 'delivered') return '';
  return `<div class="row-actions">
      <button class="btn btn-quiet btn-small" data-order="${o.order_id}" data-shop="${o.merchant_id}" data-delivery="delivered">${L.markDelivered}</button>
      <button class="btn btn-quiet btn-small" data-order="${o.order_id}" data-shop="${o.merchant_id}" data-delivery="damaged">${L.markDamaged}</button>
    </div>`;
}

// ---------- Firewall lab: paste any listing text and see what the Guard does with it ----------
let labResult = null;
function renderLab() {
  const panel = $('#panel-lab');
  const typed = $('#lab-text')?.value ?? '';
  panel.innerHTML = `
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
  const orders = state.shops.flatMap((shop) => (shop.orders || []).map((order) => ({ ...order })));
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
    <div class="panel-block">
      <h3>${L.orders}</h3>
      ${
        orders.length
          ? `<ul class="rows">${orders
              .map(
                (o) => `<li><div class="row-head"><span>${esc(o.items.map((i) => i.title).join(', '))}</span><span class="status status-${ORDER_TONE[o.status] || 'wait'}">${L.orderStatus[o.status] || esc(o.status)}</span></div>
                  <div class="row-sub">${esc(shopName(o.merchant_id))}, ${esc(o.order_id)}${o.delivery ? `, ${L.deliveryLabel(L.delivery[o.delivery.status] || o.delivery.status)}` : ''}</div>
                  ${orderActions(o)}</li>`,
              )
              .join('')}</ul>`
          : `<p class="ledger-empty">${L.ordersNone}</p>`
      }
    </div>`;

  $('#panel-money').querySelectorAll('[data-outcome]').forEach((button) =>
    button.addEventListener('click', async () => {
      await api('/svc/bank/admin/scenario', { nextOutcome: button.dataset.outcome });
      refresh();
    }),
  );
  $('#panel-money').querySelectorAll('[data-ask-refund]').forEach((button) =>
    button.addEventListener('click', () => {
      sendMessage(L.refundRequest(button.dataset.askRefund));
      $('.column-talk').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }),
  );
  $('#panel-money').querySelectorAll('[data-delivery]').forEach((button) =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      await api(`/svc/${button.dataset.shop}/admin/orders/${button.dataset.order}/delivery`, {
        status: button.dataset.delivery,
        note: button.dataset.delivery === 'damaged' ? L.damageNote : '',
      });
      refresh();
    }),
  );
}

// ---------- Live data ----------
let refreshTimer = null;
function refresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    const id = state.mandate?.id;
    const [guard, audit, bank, ...shops] = await Promise.all([
      id ? api(`/svc/guard/state?mandate=${id}`).catch(() => null) : null,
      id ? api(`/svc/guard/audit?mandate=${id}`).catch(() => null) : null,
      api('/svc/bank/admin/state').catch(() => null),
      ...state.merchants.map((m) => api(`/svc/${m.id}/admin/state`).catch(() => ({ orders: [] }))),
    ]);
    if (guard) state.guard = guard;
    if (audit) state.audit = audit.entries;
    state.bank = bank;
    state.shops = shops;
    if (state.mandate) renderMandate(); // before signing, the form keeps what the user typed
    renderApproval();
    renderAudit();
    renderMoney();
    renderTalk();
  }, 80);
}

/**
 * Live updates by polling. Event streams are not used for the conversation
 * because some tunnels and proxies buffer them, which would freeze the page.
 */
function listen() {
  let seen = 0;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const { events } = await api(`/svc/agent/sessions/${state.sessionId}/poll?since=${seen}`);
      let changed = false;
      let needRefresh = false;
      for (const event of events) {
        seen = Math.max(seen, event.seq);
        if (event.type === 'turn_done') {
          state.busy = false;
          $('#send').disabled = false;
          needRefresh = true;
        } else {
          if (event.type === 'user_text') state.busy = true;
          if (event.type === 'tool_result') needRefresh = true;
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

renderChrome();
(async () => {
  state.merchants = (await api('/api/merchants')).merchants;
  state.health = (await api('/svc/agent/health').catch(() => undefined)) ?? { ready: false };
  renderChrome();
  renderMandateForm();
  renderTalk();
  renderAudit();
  renderLab();
  refresh();
})();
