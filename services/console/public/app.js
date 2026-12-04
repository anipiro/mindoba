// Mindoba console: the user's side of the system.
const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const gel = (n) => `${Number(n).toFixed(2)} ₾`;
const time = (iso) => new Date(iso).toLocaleTimeString('ka-GE', { hour12: false });

const CATEGORIES = { audio: 'აუდიო', accessories: 'აქსესუარები', home: 'სახლის ტექნიკა', gift_cards: 'სასაჩუქრე ბარათები' };
const STARTERS = [
  'მიყიდე სანდო უსადენო ყურსასმენი 160 ლარამდე, სწრაფი მიწოდებით.',
  'ხმაურის ჩახშობით მინდა ყურსასმენი. თუ ღირს, ცოტა მეტიც გადავიხადო.',
  'შეკვეთა დაზიანებული მოვიდა. შეამოწმე და დამიბრუნე თანხა.',
];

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
  freshStamp: false,
};

async function api(path, body) {
  const response = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || `HTTP ${response.status}`);
  return data;
}

// ---------- Mandate document ----------
function stamp(revoked) {
  const word = revoked ? 'გაუქმებულია' : 'ხელმოწერილია';
  return `<svg class="stamp ${revoked ? 'revoked' : ''} ${state.freshStamp ? 'fresh' : ''}" viewBox="0 0 120 120" aria-hidden="true">
    <defs><path id="ring" d="M60,60 m-44,0 a44,44 0 1,1 88,0 a44,44 0 1,1 -88,0"/></defs>
    <circle cx="60" cy="60" r="56" fill="none" stroke="currentColor" stroke-width="3"/>
    <circle cx="60" cy="60" r="35" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <text font-size="10.5" font-weight="700" fill="currentColor" letter-spacing="1.2"><textPath href="#ring">${word} ✦ ${word} ✦ ${word} ✦</textPath></text>
    <text x="60" y="57" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor">მინდობა</text>
    <text x="60" y="72" text-anchor="middle" font-size="8.5" fill="currentColor">Ed25519</text>
  </svg>`;
}

function renderMandateForm(error = '') {
  const inThreeDays = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  $('#mandate').innerHTML = `
    <h2 id="mandate-heading">მინდობილობა</h2>
    <p class="doc-id">შეავსეთ და მოაწერეთ ხელი. აგენტი მხოლოდ ამ ფარგლებში იმოქმედებს.</p>
    <form id="mandate-form" class="doc-text">
      <p>ვანდობ აგენტს, იყიდოს ჩემი სახელით:
        <input type="text" name="intent" value="უსადენო ყურსასმენი" required aria-label="რა უნდა იყიდოს"></p>
      <p>სულ არაუმეტეს <input type="number" name="budget_total" value="200" min="1" required aria-label="ბიუჯეტი ლარში"> ₾-ისა.
        <input type="number" name="auto_approve_limit" value="160" min="1" required aria-label="დაუკითხავად ხარჯვის ზღვარი"> ₾-მდე გადაიხადოს დაუკითხავად, მეტზე ჩემი დასტური დასჭირდება.</p>
      <p>ნებადართული კატეგორიები:</p>
      <div class="choices">${Object.entries(CATEGORIES)
        .map(([id, label]) => `<label><input type="checkbox" name="category" value="${id}" ${id === 'audio' ? 'checked' : ''}>${label}</label>`)
        .join('')}</div>
      <p>ნებადართული მაღაზიები:</p>
      <div class="choices">${state.merchants
        .map((m) => `<label><input type="checkbox" name="merchant" value="${m.id}" checked ${m.online ? '' : 'disabled'}>${esc(m.name)} (${esc(m.city || 'გათიშულია')})</label>`)
        .join('')}</div>
      <p>გადახდის არხი:</p>
      <div class="choices">
        <label><input type="radio" name="payment_rail" value="tbc-card" checked>TBC ბარათი (სატესტო)</label>
        <label><input type="radio" name="payment_rail" value="solana-devnet">Solana Devnet (სატესტო SOL)</label>
      </div>
      <p>არაუმეტეს <input type="number" class="narrow" name="max_quantity" value="1" min="1" max="20" aria-label="ნივთების რაოდენობა"> ნივთისა,
        მიწოდებით <input type="date" name="deliver_by" value="${inThreeDays}" aria-label="მიწოდების ვადა">-მდე.
        მინდობილობა მოქმედებს <input type="number" class="narrow" name="valid_days" value="7" min="1" max="90" aria-label="მოქმედების ვადა დღეებში"> დღე.</p>
      <div class="doc-actions"><button class="btn" type="submit">მოვაწერო ხელი</button></div>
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
  $('#mandate').innerHTML = `
    ${stamp(revoked)}
    <div class="doc-head">
      <h2 id="mandate-heading">მინდობილობა</h2>
      <p class="doc-id">№ ${esc(m.id)}</p>
    </div>
    <div class="doc-text" style="margin-top:0">
      <p>ვანდობ აგენტს, იყიდოს ჩემი სახელით: <strong>${esc(m.intent)}</strong></p>
      <p>სულ არაუმეტეს <strong class="amount">${gel(m.budget_total)}</strong>-ისა. <strong class="amount">${gel(m.auto_approve_limit)}</strong>-მდე დაუკითხავად, მეტზე ჩემი დასტურით.</p>
      <p>კატეგორიები: <strong>${m.allowed_categories.map((c) => CATEGORIES[c] || c).join(', ')}</strong></p>
      <p>მაღაზიები: <strong>${m.allowed_merchants.map((id) => esc(state.merchants.find((s) => s.id === id)?.name || id)).join(', ')}</strong></p>
      <p>გადახდის არხი: <strong>${m.payment_rail === 'solana-devnet' ? 'Solana Devnet' : `TBC ბარათი ${esc(state.mandate?.linked_cards?.[0]?.card_mask || '')}`}</strong></p>
      <p>არაუმეტეს <strong>${m.max_quantity}</strong> ნივთისა${m.deliver_by ? `, მიწოდებით <strong>${esc(m.deliver_by)}</strong>-მდე` : ''}.
        მოქმედებს <strong>${esc(m.valid_until.slice(0, 10))}</strong>-მდე.</p>
    </div>
    <dl class="signature">
      <div><dt>ხელი მოაწერა</dt><dd>${esc(m.user_id)}, ${new Date(m.created_at).toLocaleString('ka-GE', { dateStyle: 'medium', timeStyle: 'short' })}</dd></div>
      <div><dt>მინდობილი</dt><dd>${esc(m.agent_id)}</dd></div>
      <div><dt>აღსრულებას აკონტროლებს</dt><dd>Mindoba Guard, აგენტისგან დამოუკიდებლად</dd></div>
    </dl>
    <div class="budget">
      <div class="budget-bar" role="img" aria-label="დახარჯულია ${gel(m.spent || 0)} ბიუჯეტიდან ${gel(m.budget_total)}">
        <span class="spent" style="width:${pct(m.spent || 0)}"></span><span class="held" style="width:${pct(held)}"></span>
      </div>
      <dl>
        <dt>გადახდილია</dt><dd>${gel(m.spent || 0)}</dd>
        <dt>დაჯავშნილია გადახდისთვის</dt><dd>${gel(held)}</dd>
        <dt>დარჩენილია</dt><dd>${gel(m.remaining ?? m.budget_total)}</dd>
      </dl>
    </div>
    <div class="doc-actions">
      ${revoked ? '<button class="btn" id="new-mandate">ახალი მინდობილობა</button>' : '<button class="btn btn-stop" id="revoke">გავაუქმო მინდობილობა</button>'}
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
  const form = new FormData(event.target);
  const body = {
    intent: form.get('intent'),
    budget_total: Number(form.get('budget_total')),
    auto_approve_limit: Number(form.get('auto_approve_limit')),
    max_quantity: Number(form.get('max_quantity')),
    valid_days: Number(form.get('valid_days')),
    deliver_by: form.get('deliver_by') || null,
    allowed_categories: form.getAll('category'),
    allowed_merchants: form.getAll('merchant'),
    payment_rail: form.get('payment_rail'),
  };
  if (body.allowed_categories.length === 0 || body.allowed_merchants.length === 0) {
    return renderMandateForm('აირჩიეთ მინიმუმ ერთი კატეგორია და ერთი მაღაზია.');
  }
  try {
    const created = await api('/api/mandates', body);
    state.mandate = created.mandate;
    state.sessionId = created.session_id;
    state.freshStamp = true;
    $('#message').disabled = false;
    $('#message').placeholder = 'მისწერეთ აგენტს, რა გჭირდებათ';
    $('#send').disabled = false;
    listen();
    renderTalk();
    refresh();
  } catch (error) {
    renderMandateForm(`ხელმოწერა ვერ მოხერხდა: ${error.message}`);
  }
}

// ---------- Conversation ----------
const TOOL_LABELS = {
  get_mandate: 'წაიკითხა მინდობილობა',
  request_payment_authorization: 'ითხოვა გადახდის ნებართვა',
  search_products: 'მოძებნა პროდუქტები',
  get_product: 'ნახა პროდუქტი',
  create_checkout: 'შექმნა კალათა',
  complete_checkout: 'გადაიხადა',
  get_order: 'შეამოწმა შეკვეთა',
  request_refund: 'მოითხოვა თანხის დაბრუნება',
};
const ORDER_STATUS = {
  paid: ['გადახდილია', 'good'],
  payment_failed: ['გადახდა უარყოფილია', 'bad'],
  payment_pending: ['გადახდა მუშავდება', 'wait'],
  awaiting_payment: ['ელოდება გადახდას', 'wait'],
  refunded: ['თანხა დაბრუნებულია', 'good'],
  partially_refunded: ['ნაწილობრივ დაბრუნებულია', 'wait'],
};
const AUTH_STATUS = {
  authorized: ['ნებადართულია', 'good'],
  denied: ['უარყოფილია', 'blocked'],
  rejected_by_human: ['თქვენ უარი თქვით', 'blocked'],
  approval_timeout: ['პასუხი დროზე არ მოვიდა', 'blocked'],
  payment_failed: ['Solana ტრანზაქცია ვერ შესრულდა', 'blocked'],
};

function describeStep(call, result) {
  const [prefix, bare] = call.name.includes('__') ? call.name.split('__') : [null, call.name];
  const who = prefix ? state.merchants.find((m) => m.id === prefix)?.name || prefix : 'Guard';
  let action = TOOL_LABELS[bare] || bare;
  if (bare === 'search_products' && (call.input.query || call.input.category)) action += `: „${call.input.query || CATEGORIES[call.input.category]}“`;
  if (bare === 'get_product') action += ` ${call.input.sku}`;

  if (!result) {
    const waiting = bare === 'request_payment_authorization' && state.guard?.approvals.some((a) => a.status === 'pending');
    return { who, action, outcome: waiting ? 'ელოდება თქვენს დასტურს' : 'მიმდინარეობს', tone: 'waiting' };
  }
  let data = {};
  try {
    data = JSON.parse(result.output);
  } catch {
    // leave empty
  }
  if (data.error === 'blocked_by_guard') return { who, action, outcome: 'დაბლოკა Guard-მა', tone: 'blocked' };
  if (result.is_error) return { who, action, outcome: data.message || data.reason || data.error || 'შეცდომა', tone: 'blocked' };

  if (bare === 'search_products') {
    const quarantined = (data.products || []).filter((p) => p.guard_warning).length;
    return { who, action, outcome: `${data.count} პროდუქტი${quarantined ? `, ${quarantined} კარანტინში` : ''}`, tone: quarantined ? 'blocked' : '' };
  }
  if (bare === 'create_checkout' && data.cart) return { who, action, outcome: `ჯამი ${gel(data.cart.total)}`, tone: '' };
  if (bare === 'request_payment_authorization') {
    const [label, tone] = AUTH_STATUS[data.status] || [data.status, ''];
    const by = data.approved_by === 'human' ? ' თქვენი დასტურით' : data.approved_by === 'policy' ? ' წესებით' : '';
    const onChain = data.status === 'authorized' && data.rail === 'solana-devnet' ? ', გადახდილია Solana-ზე' : '';
    return { who, action, outcome: label + by + onChain, tone };
  }
  if (data.status && ORDER_STATUS[data.status]) {
    const [label, tone] = ORDER_STATUS[data.status];
    return { who, action, outcome: label, tone: tone === 'bad' ? 'blocked' : tone === 'wait' ? 'waiting' : 'good' };
  }
  if (bare === 'get_mandate' && data.mandate) return { who, action, outcome: `დარჩენილია ${gel(data.mandate.remaining)}`, tone: '' };
  return { who, action, outcome: 'მზადაა', tone: '' };
}

function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** Minimal formatting for the agent's replies: paragraphs, bullet lists, bold. */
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
      if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) {
        return `<ul>${lines.map((line) => `<li>${inline(line.replace(/^\s*[-*•]\s+/, ''))}</li>`).join('')}</ul>`;
      }
      return `<p>${lines.map(inline).join('<br>')}</p>`;
    })
    .join('');
}

function renderTalk() {
  const talk = $('#talk');
  if (state.events.length === 0) {
    const ready = Boolean(state.sessionId);
    talk.innerHTML = `<div class="empty">
      <h3>${ready ? 'მინდობილობა ძალაშია. რა ვიყიდოთ?' : 'ჯერ მინდობილობაა საჭირო'}</h3>
      <p>${ready ? 'აგენტი თავად მოძებნის, შეადარებს და გადაიხდის. ზღვარს გადაცდენისას გაჩერდება და თქვენ გკითხავთ.' : 'მარცხნივ მიუთითეთ, რისი ყიდვა, რა თანხით და რომელ მაღაზიებში შეუძლია აგენტს, და მოაწერეთ ხელი.'}</p>
      <ol class="how">
        <li><b>თქვენ აწერთ ხელს.</b> მინდობილობაში წერია ბიუჯეტი, კატეგორიები, მაღაზიები და ვადა.</li>
        <li><b>აგენტი ყიდულობს.</b> ეძებს ორივე მაღაზიაში, ადარებს, ირჩევს და იხდის სატესტო ბანკით.</li>
        <li><b>Guard ამოწმებს ყველა ნაბიჯს.</b> ფარულ ინსტრუქციებს შლის, ზღვარს მიღმა კი აჩერებს აგენტს და თქვენ გეკითხებათ.</li>
      </ol>
      <p class="starters-title">${ready ? 'დაიწყეთ ერთ-ერთით:' : 'ხელმოწერის შემდეგ შეგიძლიათ სცადოთ:'}</p>
      <div class="starters">${STARTERS.map((s) => `<button type="button" ${ready ? '' : 'disabled'}>${esc(s)}</button>`).join('')}</div>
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
      .join('') + (state.busy ? '<div class="working">აგენტი მუშაობს…</div>' : '');
  if (atBottom) talk.scrollTop = talk.scrollHeight;
}

async function sendMessage(text) {
  const value = text.trim();
  if (!value || !state.sessionId || state.busy) return;
  state.busy = true;
  $('#send').disabled = true;
  $('#message').value = '';
  try {
    await api(`/svc/agent/sessions/${state.sessionId}/messages`, { text: value });
  } catch (error) {
    state.busy = false;
    $('#send').disabled = false;
    state.events.push({ type: 'error', message: `შეტყობინება ვერ გაიგზავნა: ${error.message}` });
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
  box.dataset.id = pending.id;
  const { cart } = pending;
  box.innerHTML = `<div class="slip" role="alertdialog" aria-labelledby="slip-title">
    <h3 id="slip-title">აგენტი გაჩერდა: საჭიროა თქვენი დასტური</h3>
    <ul class="why">${pending.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
    <table>
      ${cart.items.map((i) => `<tr><td>${i.qty} × ${esc(i.title)}</td><td>${gel(i.line_total)}</td></tr>`).join('')}
      <tr><td>მიწოდება, ${esc(cart.merchant_name)}, ${esc(cart.deliver_by)}-მდე</td><td>${gel(cart.delivery_fee)}</td></tr>
      <tr class="total"><td>სულ</td><td>${gel(cart.total)}</td></tr>
    </table>
    <blockquote>აგენტის დასაბუთება: ${esc(pending.justification)}</blockquote>
    <label class="visually-hidden" for="slip-note">შენიშვნა აგენტს</label>
    <input id="slip-note" type="text" placeholder="შენიშვნა აგენტს (არასავალდებულო)">
    <div class="slip-actions">
      <button class="btn btn-go" data-decision="approve">დავადასტურო გადახდა ${gel(cart.total)}</button>
      <button class="btn btn-stop" data-decision="reject">უარი ვთქვა</button>
    </div>
  </div>`;
  box.querySelectorAll('button').forEach((button) =>
    button.addEventListener('click', async () => {
      box.querySelectorAll('button').forEach((b) => (b.disabled = true));
      try {
        await api(`/api/approvals/${pending.id}`, { decision: button.dataset.decision, note: $('#slip-note').value });
      } catch (error) {
        state.events.push({ type: 'error', message: `გადაწყვეტილება ვერ გაიგზავნა: ${error.message}` });
      }
      refresh();
    }),
  );
}

// ---------- Ledger ----------
const AUDIT = {
  mandate_signed: ['user', () => 'ხელი მოეწერა მინდობილობას'],
  mandate_revoked: ['stop', () => 'მინდობილობა გაუქმდა'],
  tool_call: ['', (d) => `აგენტის მოქმედება: ${TOOL_LABELS[d.tool] || d.tool}`, (d) => shopName(d.merchant_id)],
  tool_call_blocked: ['stop', () => 'მოქმედება დაიბლოკა', (d) => d.reason],
  injection_blocked: ['stop', (d) => `ამოღებულია ფარული ინსტრუქცია${d.sku ? `: ${d.sku}` : ''}`, (d) => `<code>${esc(d.removed_text)}</code>`, true],
  authorization_requested: ['', (d) => `მოთხოვნილია გადახდის ნებართვა: ${gel(d.total)}`, (d) => `${d.items.join(', ')}. ${d.justification}`],
  payment_authorized: ['go', (d) => `გადახდა ნებადართულია: ${gel(d.amount)}`, (d) => (d.approved_by === 'human' ? 'თქვენი დასტურით' : 'წესების ფარგლებში, დაუკითხავად')],
  payment_denied: ['stop', () => 'გადახდა უარყოფილია', (d) => d.reasons.join(' ')],
  human_approval_requested: ['hold', () => 'აგენტი გაჩერდა, ელოდება დასტურს', (d) => d.reasons.join(' ')],
  human_approved: ['user', (d) => `თქვენ დაადასტურეთ ${gel(d.total)}`, (d) => d.note],
  human_rejected: ['user', (d) => `თქვენ უარი თქვით ${gel(d.total)}-ზე`, (d) => d.note],
  human_approval_timeout: ['stop', () => 'დასტური დროზე არ მოვიდა, გადახდა არ შესრულდა'],
  payment_verified: [
    'go',
    (d) => (d.rail === 'solana-devnet' ? `Solana Devnet-ზე გადამოწმდა: ${gel(d.amount)}` : `ბანკში გადამოწმდა: ${d.bank_status}, ${gel(d.amount)}`),
    (d) => (d.explorer_url ? chainLink(d.pay_id, d.explorer_url) : esc(`${d.pay_id}${d.result_code ? `, ${d.result_code}` : ''}`)),
    true,
  ],
  solana_payment_sent: ['go', (d) => `Guard-მა გადარიცხა Solana Devnet-ზე: ${gel(d.amount)}`, (d) => `${(d.lamports / 1e9).toFixed(4)} SOL, ${chainLink(d.signature, d.explorer_url)}`, true],
  solana_payment_failed: ['stop', () => 'Solana ტრანზაქცია ვერ შესრულდა', (d) => d.reason],
  refund_verified: ['go', (d) => `თანხა დაბრუნდა: ${gel(d.amount)}`, (d) => (d.explorer_url ? chainLink(d.signature, d.explorer_url) : esc(d.order_id)), true],
  status_mismatch: ['stop', () => 'მაღაზიისა და ბანკის სტატუსი არ ემთხვევა', (d) => `მაღაზია: ${d.merchant_says}, ბანკი: ${d.bank_says}`],
  cart_signature_invalid: ['stop', () => 'კალათის ხელმოწერა არასწორია'],
  merchant_unreachable: ['stop', () => 'მაღაზია არ პასუხობს', (d) => shopName(d.merchant_id)],
};
const chainLink = (signature, href) => `<a class="chain-link" href="${esc(href)}" target="_blank" rel="noopener">${esc(String(signature).slice(0, 10))}…${esc(String(signature).slice(-6))} Explorer-ზე</a>`;
const ACTORS = { user: 'მომხმარებელი', agent: 'აგენტი', guard: 'Guard' };
const shopName = (id) => state.merchants.find((m) => m.id === id)?.name || id || '';

function renderAudit() {
  const chain = state.guard?.audit_chain;
  const entries = [...state.audit].reverse();
  $('#panel-audit').innerHTML = `
    ${chain ? `<p class="chain ${chain.valid ? '' : 'broken'}">${chain.valid ? `ჟურნალის ჰეშ-ჯაჭვი მთელია: ${chain.entries} ჩანაწერი` : `ჯაჭვი დარღვეულია ჩანაწერზე № ${chain.broken_at}`}</p>` : ''}
    ${
      entries.length === 0
        ? `<div class="ledger-empty">
            <p>აქ ჩაიწერება აგენტის ყველა მოქმედება და Guard-ის ყველა გადაწყვეტილება. ჩანაწერის შეცვლა ან წაშლა ჯაჭვს არღვევს და მაშინვე ჩანს.</p>
            <ul class="legend">
              <li class="l-user"><span><b>თქვენი გადაწყვეტილება</b>ხელმოწერა, დასტური, უარი, გაუქმება</span></li>
              <li><span><b>აგენტის მოქმედება</b>ძებნა, კალათა, გადახდის მოთხოვნა</span></li>
              <li class="l-go"><span><b>ნებადართული და გადამოწმებული</b>გადახდა წესებში ჯდება, ბანკმა დაადასტურა</span></li>
              <li class="l-hold"><span><b>აგენტი გაჩერებულია</b>ზღვარს გასცდა და თქვენს პასუხს ელოდება</span></li>
              <li class="l-stop"><span><b>დაბლოკილი</b>ფარული ინსტრუქცია, აკრძალული ან ყალბი მოქმედება</span></li>
            </ul>
          </div>`
        : `<ol class="ledger">${entries
            .map((entry) => {
              const [kind, title, more, raw] = AUDIT[entry.type] || ['', () => entry.type];
              const detail = more ? more(entry.data) : '';
              return `<li class="entry ${kind ? `kind-${kind}` : ''}">
                <header><span>№ ${entry.seq}, ${ACTORS[entry.actor] || entry.actor}</span><time>${time(entry.ts)}</time></header>
                <p class="what">${esc(title(entry.data))}</p>
                ${detail ? `<p class="more">${raw ? detail : esc(detail)}</p>` : ''}
              </li>`;
            })
            .join('')}</ol>`
    }`;
}

const PAYMENT_STATUS = {
  Succeeded: ['წარმატებული', 'good'],
  Failed: ['უარყოფილი', 'bad'],
  Returned: ['დაბრუნებული', 'good'],
  PartialReturned: ['ნაწილობრივ დაბრუნებული', 'wait'],
  Created: ['შექმნილი', 'wait'],
  Processing: ['მუშავდება', 'wait'],
};
const DELIVERY = { preparing: 'მზადდება', shipped: 'გზაშია', delivered: 'ჩაბარებულია', damaged: 'დაზიანებული მოვიდა', lost: 'დაიკარგა' };
const OUTCOMES = { approve: 'დაადასტუროს', decline: 'უარყოს', timeout: 'დააყოვნოს 20 წამით' };

function solanaBlock() {
  const sol = state.guard?.solana;
  if (!sol) return '';
  const sent = state.audit.filter((e) => e.type === 'solana_payment_sent' || (e.type === 'refund_verified' && e.data.explorer_url));
  return `<div class="panel-block">
      <h3>Solana Devnet</h3>
      <p class="hint">Guard-ის საფულეზეა ${sol.balance_sol === null ? '…' : `${sol.balance_sol.toFixed(4)} სატესტო SOL`}. პირობითი კურსი: 1 ₾ = ${(sol.lamports_per_gel / 1e9).toFixed(4)} SOL. ${sol.error ? `Devnet არ პასუხობს: ${esc(sol.error)}` : ''}</p>
      <p class="row-sub"><a class="chain-link" href="${esc(sol.explorer_url)}" target="_blank" rel="noopener">${esc(sol.payer.slice(0, 8))}…${esc(sol.payer.slice(-6))} Explorer-ზე</a></p>
      ${
        sent.length
          ? `<ul class="rows" style="margin-top:10px">${[...sent]
              .reverse()
              .map(
                (e) => `<li><div class="row-head"><span>${gel(e.data.amount)}</span><span class="status status-good">${e.type === 'refund_verified' ? 'დაბრუნებული' : 'გადარიცხული'}</span></div>
                  <div class="row-sub">${chainLink(e.data.signature, e.data.explorer_url)}, ${time(e.ts)}</div></li>`,
              )
              .join('')}</ul>`
          : '<p class="ledger-empty" style="margin-top:8px">ტრანზაქცია ჯერ არ ყოფილა.</p>'
      }
    </div>`;
}

function renderMoney() {
  const bank = state.bank;
  const orders = state.shops.flatMap((shop) => shop.orders.map((order) => ({ ...order, shop: shop.name })));
  $('#panel-money').innerHTML = `
    <div class="panel-block">
      <h3>სატესტო ბანკი</h3>
      <p class="hint">გადამხდელის ანგარიშზეა ${bank ? gel(bank.payerBalance) : '…'}. აირჩიეთ, როგორ უპასუხოს ბანკმა შემდეგ გადახდას.</p>
      <div class="segmented">${Object.entries(OUTCOMES)
        .map(([id, label]) => `<button class="btn btn-quiet btn-small" data-outcome="${id}" aria-pressed="${bank?.nextOutcome === id}">${label}</button>`)
        .join('')}</div>
    </div>
    ${solanaBlock()}
    <div class="panel-block">
      <h3>ბარათით გადახდები</h3>
      ${
        bank?.payments.length
          ? `<ul class="rows">${bank.payments
              .map((p) => {
                const [label, tone] = PAYMENT_STATUS[p.status] || [p.status, 'wait'];
                return `<li><div class="row-head"><span>${gel(p.amount)}, ${esc(shopName(p.merchantId))}</span><span class="status status-${tone}">${label}</span></div>
                  <div class="row-sub">${esc(p.payId)}${p.resultCode ? `, ${esc(p.resultCode)}` : ''}, ${time(p.updatedAt)}</div></li>`;
              })
              .join('')}</ul>`
          : '<p class="ledger-empty">გადახდა ჯერ არ ყოფილა.</p>'
      }
    </div>
    <div class="panel-block">
      <h3>შეკვეთები</h3>
      ${
        orders.length
          ? `<ul class="rows">${orders
              .map((o) => {
                const [label, tone] = ORDER_STATUS[o.status] || [o.status, 'wait'];
                const canSimulate = o.status === 'paid';
                return `<li><div class="row-head"><span>${esc(o.items.map((i) => i.title).join(', '))}</span><span class="status status-${tone}">${label}</span></div>
                  <div class="row-sub">${esc(o.shop)}, ${esc(o.order_id)}${o.delivery ? `, მიწოდება: ${DELIVERY[o.delivery.status] || o.delivery.status}` : ''}</div>
                  ${canSimulate ? `<div class="row-actions">
                    <button class="btn btn-quiet btn-small" data-order="${o.order_id}" data-shop="${o.merchant_id}" data-delivery="delivered">კურიერმა ჩააბარა</button>
                    <button class="btn btn-quiet btn-small" data-order="${o.order_id}" data-shop="${o.merchant_id}" data-delivery="damaged">დაზიანებული მოვიდა</button>
                  </div>` : ''}</li>`;
              })
              .join('')}</ul>`
          : '<p class="ledger-empty">შეკვეთა ჯერ არ არის.</p>'
      }
    </div>`;

  $('#panel-money').querySelectorAll('[data-outcome]').forEach((button) =>
    button.addEventListener('click', async () => {
      await api('/svc/bank/admin/scenario', { nextOutcome: button.dataset.outcome });
      refresh();
    }),
  );
  $('#panel-money').querySelectorAll('[data-delivery]').forEach((button) =>
    button.addEventListener('click', async () => {
      await api(`/svc/${button.dataset.shop}/admin/orders/${button.dataset.order}/delivery`, {
        status: button.dataset.delivery,
        note: button.dataset.delivery === 'damaged' ? 'ყუთი დაჭყლეტილია, ყურსასმენის რკალი გატეხილია' : '',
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
      ...state.merchants.map((m) => api(`/svc/${m.id}/admin/state`).catch(() => ({ name: m.name, orders: [] }))),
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

function listen() {
  const agent = new EventSource(`/svc/agent/sessions/${state.sessionId}/events`);
  agent.onmessage = (message) => {
    const event = JSON.parse(message.data);
    if (event.type === 'turn_done') {
      state.busy = false;
      $('#send').disabled = false;
    } else {
      if (event.type === 'user_text') state.busy = true;
      state.events.push(event);
    }
    renderTalk();
    if (event.type === 'tool_result' || event.type === 'turn_done') refresh();
  };
  new EventSource('/svc/guard/events').onmessage = refresh;
  setInterval(refresh, 4000);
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

(async () => {
  state.merchants = (await api('/api/merchants')).merchants;
  const health = await api('/svc/agent/health').catch(() => null);
  const note = $('#model-note');
  if (health?.ready) {
    note.textContent = `მოდელი: ${health.model}${health.backend === 'claude-cli' ? ' (Claude Code CLI)' : ''}`;
  } else {
    note.textContent = 'ANTHROPIC_API_KEY არ არის მითითებული: აგენტი ვერ იმუშავებს';
    note.classList.add('note-missing');
  }
  renderMandateForm();
  renderTalk();
  renderAudit();
  refresh();
})();
