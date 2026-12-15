// Agent Harness dashboard: send a task, stream the agent's steps, approve risky actions.
// Talks to the server over the NDJSON stream from POST /api/harness/run.
import { icon } from '/harness-icons.js';

// ---------------- helpers ----------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v; // only for sanitised markdown
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
};
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
async function post(path, body = {}) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pad = (n) => String(n).padStart(2, '0');
const fmtClock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${pad(m % 60)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};
const fmtDur = (ms) => {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${pad(Math.round((ms % 60_000) / 1000))}s`;
};
const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
};
const stamp = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`; };

// Minimal, safe markdown for the agent's summary: escape everything, then allow
// **bold**, `code`, bullet / numbered lists, paragraphs and bare links.
function renderMarkdown(text) {
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]]/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
  const out = [];
  let list = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      const type = ul ? 'ul' : 'ol';
      if (list !== type) { if (list) out.push(`</${list}>`); out.push(`<${type}>`); list = type; }
      out.push(`<li>${inline((ul || ol)[1])}</li>`);
      continue;
    }
    if (list) { out.push(`</${list}>`); list = null; }
    if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`</${list}>`);
  return out.join('');
}

// ---------------- static data ----------------
const BASE_TITLE = 'Agent Harness';
const MAX_HISTORY = 30;
const EXAMPLES = [
  { icon: 'messages', title: 'WhatsApp check', desc: 'See who messaged you, in your own signed-in browser. Sends nothing.', tag: 'Your browser', tagClass: 'mine', target: 'mine', task: 'Open web.whatsapp.com and tell me which chats have unread messages and who they are from. Only read the chat list: do not open any chat and do not send anything.' },
  { icon: 'shopping-bag', title: 'Compare headphones', desc: 'Search Flipkart and list the best-rated options with prices.', tag: 'Shopping', task: 'Go to flipkart.com, search for wireless headphones, and list the 3 best-rated results with their price and rating.' },
  { icon: 'book-open', title: 'Wikipedia lookup', desc: 'Search Wikipedia and read the infobox.', tag: 'Read-only', task: 'Go to wikipedia.org, search for Bengaluru, and tell me its population and the year in the infobox.' },
  { icon: 'newspaper', title: 'Hacker News top 5', desc: "Read the titles on today's front page.", tag: 'Read-only', task: 'Open https://news.ycombinator.com and list the titles of the top 5 stories.' },
  { icon: 'globe', title: 'GitHub trending', desc: 'List trending repositories with a short description.', tag: 'Read-only', task: 'Open https://github.com/trending and list the top 5 repositories with a one-line description each.' },
  { icon: 'message-question', title: 'Ask me first', desc: 'The agent asks you a question, then carries on.', tag: 'Asks you', tagClass: 'info', task: 'Ask me which city I want to know about, then look it up on Wikipedia and tell me its population.' },
];
const TOOLS = {
  navigate: { icon: 'globe', label: 'Open page' },
  click: { icon: 'mouse-pointer-click', label: 'Click' },
  type: { icon: 'keyboard', label: 'Type' },
  select_option: { icon: 'list', label: 'Choose option' },
  press_key: { icon: 'corner-down-left', label: 'Press key' },
  scroll: { icon: 'arrow-up-down', label: 'Scroll' },
  go_back: { icon: 'arrow-left', label: 'Go back' },
  switch_tab: { icon: 'app-window', label: 'Switch tab' },
  wait: { icon: 'hourglass', label: 'Wait' },
  ask_user: { icon: 'message-question', label: 'Ask you' },
  done: { icon: 'flag', label: 'Finish' },
};
const MODEL_HINT = {
  'gemini-3.5-flash-lite': 'Fastest: about 1–3 s per step.',
  'gemini-3.5-flash': 'Smarter but slower: about 10–25 s per step.',
  'gemini-3.1-pro-preview': 'Most capable, and the slowest.',
};
const STATE_ICON = { idle: 'zap', running: 'loader', waiting: 'hand', success: 'check-circle', failed: 'alert-triangle', stopped: 'ban', error: 'x-circle' };
const RESULT = {
  success: { icon: 'check-circle', title: 'Task finished', end: 'Finished', cls: 'ok' },
  failed: { icon: 'alert-triangle', title: 'Task not completed', end: 'Not completed', cls: 'bad' },
  stopped: { icon: 'ban', title: 'Stopped', end: 'Stopped', cls: '' },
  error: { icon: 'x-circle', title: 'Run failed', end: 'Ended with an error', cls: 'bad' },
};

// Favicon variants: idle, running (mint dot), needs you (amber dot).
const FAV_BASE = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#6ed3a8'/><stop offset='1' stop-color='#174d38'/></linearGradient></defs><rect width='32' height='32' rx='9' fill='url(#g)'/><path fill='#fff' transform='translate(5.5 6) scale(.8)' d='M4.04 4.69a.5.5 0 0 1 .65-.65l16 6.5a.5.5 0 0 1-.06.95l-6.13 1.58a2 2 0 0 0-1.43 1.43l-1.58 6.13a.5.5 0 0 1-.95.06z'/>";
const FAVICONS = {
  idle: `${FAV_BASE}<path fill='#d6f7e8' d='M23.5 4.5l1.1 3 3 1.1-3 1.1-1.1 3-1.1-3-3-1.1 3-1.1z'/></svg>`,
  run: `${FAV_BASE}<circle cx='25' cy='25' r='6' fill='#5ee6b4' stroke='#020c08' stroke-width='2.5'/></svg>`,
  alert: `${FAV_BASE}<circle cx='25' cy='25' r='6.5' fill='#f5c36b' stroke='#020c08' stroke-width='2.5'/></svg>`,
};
const setFavicon = (kind) => { $('#favicon').href = `data:image/svg+xml,${encodeURIComponent(FAVICONS[kind])}`; };

// ---------------- state ----------------
const S = {
  running: false,
  browserOpen: false,
  providers: [],
  provider: null,
  model: null,
  vision: store.get('vision', false) === true,
  maxSteps: [15, 25, 40, 60].includes(store.get('harness:maxSteps', 25)) ? store.get('harness:maxSteps', 25) : 25,
  notify: store.get('harness:notify', false) === true,
  autoSummary: store.get('harness:autoSummary', true) !== false,
  target: store.get('harness:target', 'harness') === 'mine' ? 'mine' : 'harness', // which browser the agent uses
  bridge: { connected: false, browser: null, version: null, windowOpen: false },
  statusLoaded: false,
  history: store.get('harness:history', []),
  run: null,
  viewing: null, // index of the screenshot being viewed; null = follow the latest
  notification: null,
};
if (!Array.isArray(S.history)) S.history = [];

// ---------------- toasts ----------------
function toast(text, kind = 'info', ic) {
  const wrap = $('#toasts');
  const el = h('div', { class: `toast ${kind}` }, h('span', { class: 'ticon' }, icon(ic || { success: 'check-circle', error: 'alert-circle' }[kind] || 'info')), h('span', {}, text));
  wrap.append(el);
  while (wrap.children.length > 3) wrap.firstElementChild.remove();
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('show')));
  setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 250); }, kind === 'error' ? 5000 : 2800);
}

// ---------------- theme ----------------
const lightMQ = matchMedia('(prefers-color-scheme: light)');
const themeChoice = () => { const t = store.get('harness:theme', 'dark'); return ['dark', 'light', 'system'].includes(t) ? t : 'dark'; };
function applyTheme() {
  const choice = themeChoice();
  const light = choice === 'light' || (choice === 'system' && lightMQ.matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  const btn = $('#themeBtn');
  const label = light ? 'Switch to dark theme' : 'Switch to light theme';
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.replaceChildren(icon(light ? 'moon' : 'sun'));
  for (const b of $$('#themeSeg button')) b.setAttribute('aria-checked', String(b.dataset.themeChoice === choice));
}
lightMQ.addEventListener('change', () => { if (themeChoice() === 'system') applyTheme(); });

// ---------------- where the agent works: its own Chrome, or your browser ----------------
function renderBrowserState() {
  const mine = S.target === 'mine';
  const b = S.bridge;
  const pill = $('#browserPill');
  let state;
  let text;
  let title;
  if (S.running) {
    state = 'busy';
    text = `${S.run?.browser === 'mine' ? b.browser || 'Your browser' : 'Agent Chrome'} · working`;
    title = 'The agent is working';
  } else if (mine && !b.connected) {
    state = 'warn';
    text = 'Your browser · not connected';
    title = 'Click to connect Chrome or Brave';
  } else if (mine) {
    state = 'open';
    text = `${b.browser} · connected`;
    title = b.windowOpen ? 'The agent window is open in your browser' : 'Connected. The agent window opens when a task starts.';
  } else {
    state = S.browserOpen ? 'open' : 'closed';
    text = `Agent Chrome · ${S.browserOpen ? 'open' : 'closed'}`;
    title = "The agent's own Chrome profile. Click to switch browsers.";
  }
  pill.dataset.state = state;
  $('.pill-text', pill).textContent = text;
  pill.title = title;

  const open = mine ? b.connected && b.windowOpen : S.browserOpen;
  const label = mine ? (open ? 'Close agent window' : 'Open agent window') : open ? 'Close browser' : 'Open browser';
  const btn = $('#browserBtn');
  btn.replaceChildren(icon(open ? 'power' : 'app-window'), h('span', { class: 'lbl' }, label));
  btn.setAttribute('aria-label', label);
  btn.title = label;
  for (const el of $$('#targetSeg button, #targetSegPop button')) el.setAttribute('aria-checked', String(el.dataset.target === S.target));
  $('#mineLabel').textContent = b.connected ? b.browser : 'Your browser';
}
function setTarget(target) {
  S.target = target === 'mine' ? 'mine' : 'harness';
  store.set('harness:target', S.target);
  renderBrowserState();
  if (S.target === 'mine' && !S.bridge.connected) openConnect();
}
function applyStatus(s) {
  if ('browserOpen' in s) S.browserOpen = !!s.browserOpen;
  if (s.bridge) {
    const was = S.bridge.connected;
    S.bridge = { connected: !!s.bridge.connected, browser: s.bridge.browser, version: s.bridge.version, windowOpen: !!s.bridge.windowOpen };
    if (!was && S.bridge.connected && S.statusLoaded) toast(`${S.bridge.browser} is connected`, 'success', 'check-circle');
  }
  S.statusLoaded = true;
  renderBrowserState();
  renderConnect();
}
async function toggleBrowser() {
  const mine = S.target === 'mine';
  if (mine && !S.bridge.connected) { openConnect(); return; }
  const btn = $('#browserBtn');
  const opening = !(mine ? S.bridge.windowOpen : S.browserOpen);
  btn.disabled = true;
  btn.replaceChildren(icon('loader', 'spin'), h('span', { class: 'lbl' }, opening ? 'Opening…' : 'Closing…'));
  try {
    const r = await post('/api/harness/browser', { action: opening ? 'open' : 'close', browser: S.target });
    applyStatus(r);
    const msg = mine ? (opening ? `Agent window opened in ${S.bridge.browser}` : 'Agent window closed') : opening ? 'Chrome is open on your desktop' : 'Browser closed';
    toast(msg, 'success', opening ? 'app-window' : 'power');
  } catch (e) {
    toast(e.message, 'error');
  }
  btn.disabled = S.running;
  renderBrowserState();
}
async function refreshStatus() {
  try {
    const s = await (await fetch('/api/harness/status')).json();
    applyStatus(s);
    if (s.running && !S.running) setRunState('running', 'Busy', 'Another window is running a task. Stop it there, or wait for it to finish.');
    else if (!s.running && !S.running && $('#runState').dataset.state === 'running') setRunState('idle', 'Ready', 'Describe a task, then press Run.');
  } catch {}
}

// ---------------- "use your own browser" setup dialog ----------------
let connectTimer = 0;
async function openConnect() {
  const d = $('#connectDialog');
  if (!d.open) d.showModal();
  renderConnect();
  try {
    const info = await (await fetch('/api/harness/bridge')).json();
    $('#extPath').textContent = info.extensionPath;
    applyStatus({ bridge: info });
  } catch {}
  clearInterval(connectTimer);
  connectTimer = setInterval(() => {
    if (!d.open) { clearInterval(connectTimer); return; }
    refreshStatus();
  }, 1500);
}
function renderConnect() {
  const box = $('#connStatus');
  const on = S.bridge.connected;
  box.dataset.state = on ? 'on' : 'waiting';
  $('#connTitle').textContent = on ? `${S.bridge.browser} ${S.bridge.version || ''} is connected`.trim() : 'Waiting for the extension…';
  $('#connSub').textContent = on ? 'Tasks set to "Your browser" run in a separate window of it.' : 'Checking every few seconds. Keep that browser open.';
  $('#connectDone').disabled = !on;
}

function renderProviders() {
  const p = S.providers.find((x) => x.id === S.provider);
  $('#providerSel').replaceChildren(...S.providers.map((x) => h('option', { value: x.id, selected: x.id === S.provider }, x.label + (x.configured ? '' : ' (no key)'))));
  $('#modelSel').replaceChildren(...(p?.models || []).map((m) => h('option', { value: m, selected: m === S.model }, m)));
  $('#modelHint').textContent = p && !p.configured ? 'No API key for this provider in .env.' : MODEL_HINT[S.model] || '';
  $('#modelChipText').textContent = S.model || 'No model';
  $('#maxStepsSel').value = String(S.maxSteps);
}
function setVision(on) {
  S.vision = on;
  store.set('vision', on);
  $('#vision').checked = on;
  $('#visionPop').checked = on;
  if (!S.running) $('#statVision').textContent = on ? 'On' : 'Off';
}

// ---------------- run monitor ----------------
function setRunState(state, title, sub) {
  $('#runState').dataset.state = state;
  $('#stateIcon').replaceChildren(icon(STATE_ICON[state] || 'zap'));
  $('#stateTitle').textContent = title;
  if (sub != null) $('#stateSub').textContent = sub;
}
let ticker = 0;
function updateClock() {
  const run = S.run;
  if (!run) return;
  $('#statTime').textContent = fmtClock((run.endedAt || Date.now()) - run.startedAt);
  const st = run.steps.get(run.currentStep);
  if (st && st.end == null) st.time.textContent = fmtDur(performance.now() - st.start);
}
function startTicker() { clearInterval(ticker); ticker = setInterval(updateClock, 200); updateClock(); }
function stopTicker() { clearInterval(ticker); ticker = 0; }

function setUrl(url, title) {
  const bar = $('.urlbar');
  $('#liveUrl').textContent = url;
  $('#liveUrl').title = title ? `${title}\n${url}` : url;
  const secure = /^https:/i.test(url);
  bar.classList.toggle('secure', secure);
  $('#urlIcon').replaceChildren();
  $('#urlIcon').append(...icon(secure ? 'lock' : 'globe').childNodes);
}
function updateViewTag() {
  const tag = $('#viewTag');
  const shot = S.viewing != null ? S.run?.shots[S.viewing] : null;
  if (shot) {
    tag.dataset.mode = 'step';
    tag.classList.remove('on');
    tag.lastElementChild.textContent = shot.step ? `Step ${shot.step}` : 'Start';
  } else {
    tag.dataset.mode = 'live';
    tag.classList.toggle('on', S.running);
    tag.lastElementChild.textContent = S.running ? 'Live' : S.run?.shots.length ? 'Latest' : 'Live';
  }
  const back = $('#backLive');
  back.hidden = S.viewing == null;
  $('#backLiveText').textContent = S.running ? 'Back to live' : 'Latest screenshot';
}
function showShot(idx) {
  const run = S.run;
  const shot = run?.shots[idx];
  if (!shot) return;
  const img = $('#shot');
  img.src = shot.src;
  img.alt = `Screenshot ${shot.step ? `after step ${shot.step}` : 'at the start'}: ${shot.title || shot.url}`;
  img.hidden = false;
  $('#placeholder').hidden = true;
  $('#screenLoading').hidden = true;
  $('#zoomShot').disabled = false;
  setUrl(shot.url, shot.title);
  for (const s of run.shots) s.frame?.classList.toggle('current', s === shot);
  for (const li of $$('#timeline .step.selected')) li.classList.remove('selected');
  if (S.viewing != null && shot.step) run.steps.get(shot.step)?.li.classList.add('selected');
  updateViewTag();
}
function viewShot(idx) {
  const run = S.run;
  if (!run?.shots[idx]) return;
  S.viewing = idx === run.shots.length - 1 ? null : idx;
  showShot(idx);
  if (matchMedia('(max-width: 1099px)').matches) $('.live').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function viewStep(n) {
  const st = S.run?.steps.get(n);
  if (st?.shotIndex != null) viewShot(st.shotIndex);
}
function backToLive() {
  S.viewing = null;
  if (S.run?.shots.length) showShot(S.run.shots.length - 1);
  else updateViewTag();
}

// ---------------- timeline ----------------
const timelineScroller = () => $('#timelinePanel');
function addItem(el) {
  const sc = timelineScroller();
  const follow = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120;
  $('#timeline').append(el);
  if (follow) requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
  return el;
}
function followTimeline() {
  const sc = timelineScroller();
  if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 240) requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
}
function renderEmptyTimeline() {
  $('#timeline').replaceChildren(h('li', { class: 'empty' },
    h('span', { class: 'empty-icon' }, icon('sparkles')),
    h('h3', {}, 'No run yet'),
    h('p', {}, 'Type a task above or pick an example. Every decision, action and screenshot appears here as it happens.'),
    h('ol', { class: 'how', 'aria-label': 'How it works' },
      h('li', {}, icon('eye'), h('b', {}, 'Observe'), 'Reads the page'),
      h('li', {}, icon('sparkles'), h('b', {}, 'Decide'), 'The AI picks a step'),
      h('li', {}, icon('mouse-pointer-click'), h('b', {}, 'Act'), 'Chrome carries it out'))));
}
function argChips(tool, a = {}) {
  const chip = (text, cls = '', k = '') => h('span', { class: cls ? `arg ${cls}` : 'arg' }, k ? h('span', { class: 'k' }, k) : null, String(text));
  switch (tool) {
    case 'navigate': return [chip(a.url, 'url')];
    case 'click': return [chip(`#${a.id}`, '', 'element')];
    case 'type': return [chip(`#${a.id}`, '', 'into'), chip(`"${a.text ?? ''}"`, 'str'), a.press_enter ? chip('Enter', '', 'then') : null];
    case 'select_option': return [chip(`#${a.id}`, '', 'in'), chip(`"${a.option}"`, 'str')];
    case 'press_key': return [chip(a.key)];
    case 'scroll': return [chip(a.direction || 'down'), a.amount ? chip(a.amount === 'half' ? 'half page' : 'one page') : null];
    case 'switch_tab': return [chip(a.index, '', 'tab')];
    case 'wait': return [chip(`${a.seconds}s`)];
    case 'ask_user': return [chip(a.question, 'str')];
    case 'done': return [chip(a.success === false ? 'not completed' : 'completed')];
    case 'go_back': return [];
    default: return [chip(JSON.stringify(a))];
  }
}
function shortArg(tool, a = {}) {
  switch (tool) {
    case 'navigate': return ` ${a.url}`;
    case 'click': return ` element #${a.id}`;
    case 'type': return ` "${String(a.text ?? '').slice(0, 40)}"`;
    case 'press_key': return ` ${a.key}`;
    case 'scroll': return ` ${a.direction || 'down'}`;
    default: return '';
  }
}

function beginStep(n) {
  const run = S.run;
  closeStep(run.currentStep);
  run.currentStep = n;
  const thinking = h('span', { class: 'thinking' }, icon('loader', 'spin'), h('span', { class: 'shimmer-text' }, 'Deciding the next action…'));
  const time = h('span', { class: 'step-time' }, icon('timer'), h('span', {}, '0 ms'));
  const head = h('div', { class: 'step-head' }, h('span', { class: 'step-title' }, `Step ${n}`), time);
  const body = h('div', { class: 'step-card' }, head, thinking);
  const li = h('li', { class: 'step active', 'data-step': n }, h('span', { class: 'step-node', 'aria-hidden': 'true' }, String(n)), body);
  li.addEventListener('click', (e) => { if (!e.target.closest('button, a, input, form, .ask')) viewStep(n); });
  addItem(li);
  run.steps.set(n, { li, body, head, time: time.lastElementChild, thinking, start: performance.now(), end: null, bad: false, thumb: null, shotIndex: null });
  $('#stepCount').textContent = n;
  $('#statSteps').textContent = `${n}`;
  setRunState('running', `Step ${n}`, 'The AI is deciding the next action…');
}
function closeStep(n) {
  const st = S.run?.steps.get(n);
  if (!st || st.end != null) return;
  st.end = performance.now();
  st.time.textContent = fmtDur(st.end - st.start);
  st.thinking.remove();
  st.li.classList.remove('active');
  st.li.classList.add(st.bad ? 'bad' : 'ok');
}
function addThought(ev) {
  const st = S.run.steps.get(ev.step) || S.run.steps.get(S.run.currentStep);
  if (!st) return;
  st.thinking.remove();
  st.body.append(h('p', { class: 'thought' }, ev.text));
  followTimeline();
}
function addAction(ev) {
  const run = S.run;
  const st = run.steps.get(ev.step) || run.steps.get(run.currentStep);
  st?.thinking.remove();
  const meta = TOOLS[ev.tool] || { icon: 'zap', label: ev.tool };
  const res = h('div', { class: 'res' }, icon('loader', 'spin'), h('span', { class: 'msg' }, 'Running…'));
  const dur = h('span', { class: 'act-dur' });
  const chips = argChips(ev.tool, ev.args).filter(Boolean);
  const card = h('div', { class: `act t-${ev.tool}` },
    h('span', { class: 'act-icon', 'aria-hidden': 'true' }, icon(meta.icon)),
    h('div', { class: 'act-body' },
      h('div', { class: 'act-top' }, h('span', { class: 'act-name' }, meta.label), dur),
      chips.length ? h('div', { class: 'args' }, chips) : null,
      res));
  (st?.body || $('#timeline')).append(card);
  run.actions.set(ev.id, { card, res, dur, start: performance.now(), step: ev.step });
  setRunState('running', `Step ${ev.step}`, `${meta.label}${shortArg(ev.tool, ev.args)}`);
  followTimeline();
}
function finishAction(ev) {
  const a = S.run.actions.get(ev.id);
  if (!a) return;
  a.res.className = `res ${ev.ok ? 'ok' : 'bad'}`;
  a.res.replaceChildren(icon(ev.ok ? 'check' : 'x'), h('span', { class: 'msg' }, ev.message));
  a.dur.textContent = fmtDur(performance.now() - a.start);
  if (!ev.ok) { const st = S.run.steps.get(a.step); if (st) st.bad = true; }
}
function addShot(ev) {
  const run = S.run;
  const shot = { step: run.currentStep, url: ev.url, title: ev.title, src: `data:image/jpeg;base64,${ev.data}`, frame: null };
  const idx = run.shots.push(shot) - 1;
  const frame = h('button', { class: 'frame latest', type: 'button', title: ev.title || ev.url, 'aria-label': shot.step ? `Show the screenshot after step ${shot.step}` : 'Show the screenshot at the start' },
    h('img', { src: shot.src, alt: '' }), h('span', {}, shot.step ? String(shot.step) : 'Start'));
  frame.addEventListener('click', () => viewShot(idx));
  for (const f of $$('#filmstrip .frame.latest')) f.classList.remove('latest');
  const strip = $('#filmstrip');
  strip.append(frame);
  strip.hidden = false;
  strip.scrollLeft = strip.scrollWidth;
  shot.frame = frame;
  const st = run.steps.get(shot.step);
  if (st) {
    st.shotIndex = idx;
    if (!st.thumb) {
      st.thumb = h('button', { class: 'thumb', type: 'button', title: "Show this step's screenshot", 'aria-label': `Show the screenshot after step ${shot.step}` }, h('img', { alt: '' }));
      st.thumb.addEventListener('click', () => viewShot(st.shotIndex));
      st.head.append(st.thumb);
    }
    st.thumb.firstElementChild.src = shot.src;
  }
  if (run.browser === 'mine') S.bridge.windowOpen = true;
  else S.browserOpen = true;
  renderBrowserState();
  if (S.viewing == null) showShot(idx);
  else updateViewTag();
}
function addError(message) {
  const stopped = message === 'Stopped.';
  addItem(h('li', { class: stopped ? 'err-line stopped' : 'err-line', role: stopped ? null : 'alert' },
    icon(stopped ? 'ban' : 'alert-circle'), h('span', {}, stopped ? 'You stopped the run.' : message)));
  const st = S.run?.steps.get(S.run.currentStep);
  if (st && !stopped) st.bad = true;
}

// ---------------- approvals and questions ----------------
function pendingControls(id) {
  return $$(`[data-id="${CSS.escape(id)}"] button, [data-id="${CSS.escape(id)}"] input`);
}
function showAsk(kind, ev) {
  const run = S.run;
  const st = run.steps.get(run.currentStep);
  const note = h('p', { class: 'ask-note' });
  let card;
  if (kind === 'approval') {
    card = h('div', { class: 'ask', 'data-id': ev.id },
      h('div', { class: 'ask-head' }, icon('shield-alert'), 'Approval needed'),
      h('p', { class: 'ask-body' }, ev.summary),
      ev.url ? h('p', { class: 'ask-url' }, ev.url) : null,
      h('div', { class: 'ask-row' },
        h('button', { class: 'btn btn-success btn-sm', type: 'button', onclick: () => respond(ev.id, { approved: true }) }, icon('check'), 'Approve'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => respond(ev.id, { approved: false }) }, icon('x'), 'Decline')),
      note);
  } else {
    const input = h('input', { type: 'text', placeholder: 'Your answer (or leave empty to continue)', 'aria-label': 'Your answer to the agent', maxlength: '1000' });
    const form = h('form', { class: 'ask-row' }, input, h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, icon('send'), 'Continue'));
    form.addEventListener('submit', (e) => { e.preventDefault(); respond(ev.id, { text: input.value }); });
    card = h('div', { class: 'ask', 'data-id': ev.id },
      h('div', { class: 'ask-head' }, icon('message-question'), 'The agent needs you'),
      h('p', { class: 'ask-body' }, ev.question),
      form, note);
  }
  st?.thinking.remove();
  (st?.body || $('#timeline')).append(card);
  run.pending.set(ev.id, { kind, card, note });
  showDock(kind, ev);
  setRunState('waiting', kind === 'approval' ? 'Waiting for your approval' : 'Waiting for your answer', kind === 'approval' ? ev.summary : ev.question);
  setAttention(kind, kind === 'approval' ? ev.summary : ev.question);
  followTimeline();
}
async function respond(id, body) {
  const p = S.run?.pending.get(id);
  if (!p || p.busy) return;
  p.busy = true;
  for (const c of pendingControls(id)) c.disabled = true;
  try {
    await post('/api/harness/respond', { id, ...body });
  } catch (e) {
    p.busy = false;
    for (const c of pendingControls(id)) c.disabled = false;
    p.note.className = 'ask-note bad';
    p.note.replaceChildren(icon('alert-circle'), h('span', {}, e.message));
    toast(e.message, 'error');
    if (/no longer waiting/i.test(e.message)) resolveAsk(id, 'expired');
  }
}
function resolveAsk(id, outcome, text = '') {
  hideDock(id);
  const run = S.run;
  const p = run?.pending.get(id);
  if (!p) return;
  run.pending.delete(id);
  if (!run.pending.size) clearAttention();
  p.card.classList.add('resolved');
  p.card.querySelector('.ask-row')?.remove();
  const out = {
    approved: ['ok', 'check-circle', 'Approved'],
    declined: ['bad', 'x-circle', 'Declined'],
    replied: ['ok', 'check-circle', `You replied: ${text}`],
    expired: ['bad', 'alert-circle', 'This request expired'],
    cancelled: ['bad', 'ban', 'Cancelled when the run ended'],
  }[outcome];
  p.note.className = `ask-note ${out[0]}`;
  p.note.replaceChildren(icon(out[1]), h('span', {}, out[2]));
  if (S.running && !run.pending.size) {
    setRunState('running', `Step ${run.currentStep}`, outcome === 'declined' ? 'You declined. The agent will not retry it.' : 'Continuing…');
  }
}
function showDock(kind, ev) {
  const dock = $('#dock');
  const approval = kind === 'approval';
  dock.className = approval ? 'dock' : 'dock ask-dock';
  dock.dataset.id = ev.id;
  dock.setAttribute('role', 'alertdialog');
  dock.setAttribute('aria-labelledby', 'dockTitle');
  dock.setAttribute('aria-describedby', 'dockText');
  dock.tabIndex = -1;
  const main = h('div', { class: 'dock-main' },
    h('div', { class: 'dock-head' },
      h('span', { class: 'dock-title', id: 'dockTitle' }, approval ? 'Approval needed' : 'The agent needs you'),
      h('span', { class: 'dock-step' }, `Step ${S.run.currentStep} · ${fmtClock(Date.now() - S.run.startedAt)}`)),
    h('p', { class: 'dock-text', id: 'dockText' }, approval ? ev.summary : ev.question),
    approval && ev.url ? h('p', { class: 'dock-url' }, ev.url) : null);
  const parts = [h('span', { class: 'dock-icon', 'aria-hidden': 'true' }, icon(approval ? 'shield-alert' : 'message-question')), main];
  if (approval) {
    parts.push(h('div', { class: 'dock-actions' },
      h('span', { class: 'note' }, icon('eye'), 'Check the Chrome window first'),
      h('button', { class: 'btn', type: 'button', onclick: () => respond(ev.id, { approved: false }) }, icon('x'), 'Decline'),
      h('button', { class: 'btn btn-success', type: 'button', onclick: () => respond(ev.id, { approved: true }) }, icon('check'), 'Approve')));
  } else {
    const input = h('input', { type: 'text', placeholder: 'Type your answer, or leave empty to continue', 'aria-label': 'Your answer to the agent', maxlength: '1000' });
    const form = h('form', {}, input, h('button', { class: 'btn btn-primary', type: 'submit' }, icon('send'), 'Continue'));
    form.addEventListener('submit', (e) => { e.preventDefault(); respond(ev.id, { text: input.value }); });
    parts.push(form);
  }
  dock.replaceChildren(...parts);
  dock.hidden = false;
  (approval ? dock : $('input', dock)).focus({ preventScroll: true });
}
function hideDock(id) {
  const dock = $('#dock');
  if (id && dock.dataset.id !== id) return;
  dock.hidden = true;
  dock.replaceChildren();
  delete dock.dataset.id;
}
function setAttention(kind, text) {
  document.title = `(1) ${kind === 'approval' ? 'Approval needed' : 'Agent needs you'} · ${BASE_TITLE}`;
  setFavicon('alert');
  if (S.notify && 'Notification' in window && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
    try {
      S.notification?.close();
      const n = new Notification(kind === 'approval' ? 'Approval needed' : 'The agent needs you', { body: String(text).slice(0, 180), tag: 'agent-harness', requireInteraction: true });
      n.onclick = () => { window.focus(); n.close(); };
      S.notification = n;
    } catch {}
  }
}
function clearAttention() {
  document.title = S.running ? `Running · ${BASE_TITLE}` : BASE_TITLE;
  setFavicon(S.running ? 'run' : 'idle');
  S.notification?.close();
  S.notification = null;
}

// ---------------- run lifecycle ----------------
function logEvent(run, ev) {
  const t = Date.now() - run.startedAt;
  if (ev.type === 'screenshot') run.events.push({ t, type: 'screenshot', url: ev.url, title: ev.title, jpeg_bytes: Math.round((ev.data?.length || 0) * 0.75) });
  else run.events.push({ t, ...ev });
}
function handle(ev) {
  const run = S.run;
  if (!run) return;
  logEvent(run, ev);
  switch (ev.type) {
    case 'start':
      run.started = true;
      run.provider = ev.provider;
      run.model = ev.model;
      $('#timeline').replaceChildren(h('li', { class: 'task-line' },
        h('span', { class: 'tl-label' }, icon('terminal'), 'Task', h('span', { class: 'model' }, `${run.browser === 'mine' ? S.bridge.browser || 'your browser' : 'agent Chrome'} · ${ev.model}`)),
        h('p', {}, ev.task)));
      setRunState('running', 'Starting', `Using ${ev.model}`);
      break;
    case 'status':
      $('#stateSub').textContent = ev.text;
      $('#screenLoadingText').textContent = ev.text;
      break;
    case 'thinking': beginStep(ev.step); break;
    case 'thought': addThought(ev); break;
    case 'action': addAction(ev); break;
    case 'action_result': finishAction(ev); break;
    case 'screenshot': addShot(ev); break;
    case 'approval_request': showAsk('approval', ev); break;
    case 'approval_result': resolveAsk(ev.id, ev.approved ? 'approved' : 'declined'); break;
    case 'ask_user': showAsk('question', ev); break;
    case 'user_reply': resolveAsk(ev.id, 'replied', ev.text); break;
    case 'final': run.final = { success: ev.success !== false, summary: String(ev.summary || '') }; break;
    case 'error': run.error = ev.message; addError(ev.message); break;
    case 'done': finishRun(); break;
  }
}

function resetRunUI() {
  $('#timeline').replaceChildren();
  $('#result').hidden = true;
  $('#filmstrip').replaceChildren();
  $('#filmstrip').hidden = true;
  const img = $('#shot');
  img.hidden = true;
  img.removeAttribute('src');
  $('#placeholder').hidden = true;
  $('#screenLoading').hidden = false;
  $('#screenLoadingText').textContent = 'Opening the browser…';
  $('#zoomShot').disabled = true;
  setUrl('Waiting for the first page…', '');
  S.viewing = null;
  $('#stepCount').textContent = '0';
  $('#statSteps').textContent = '0';
  $('#statTime').textContent = '0:00';
  $('#statVision').textContent = S.run?.vision ? 'On' : 'Off';
  $('#copyLog').disabled = true;
  $('#exportLog').disabled = true;
  hideDock();
  updateViewTag();
}
function setRunning(on) {
  S.running = on;
  $('#runBtn').hidden = on;
  $('#stopBtn').hidden = !on;
  $('#stopBtn').disabled = false;
  $('#task').disabled = on;
  for (const b of $$('.example')) b.disabled = on;
  $('#browserBtn').disabled = on;
  for (const id of ['#providerSel', '#modelSel', '#maxStepsSel', '#vision', '#visionPop']) $(id).disabled = on;
  for (const b of $$('#targetSeg button, #targetSegPop button')) b.disabled = on;
  document.title = on ? `Running · ${BASE_TITLE}` : BASE_TITLE;
  setFavicon(on ? 'run' : 'idle');
  renderBrowserState();
  renderHistory();
  updateViewTag();
}

async function startRun(task, opts = {}) {
  if (S.running) return;
  task = String(task || '').trim();
  if (!task) { $('#task').focus(); toast('Describe a task first.', 'error'); return; }
  if (S.target === 'mine' && !S.bridge.connected) {
    openConnect();
    toast('Connect your browser first, or switch to Agent Chrome.', 'error');
    return;
  }
  const o = { provider: opts.provider ?? S.provider, model: opts.model ?? S.model, vision: opts.vision ?? S.vision, maxSteps: opts.maxSteps ?? S.maxSteps, browser: S.target };
  $('#task').value = task;
  store.set('lastTask', task);
  S.run = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    task, ...o, startedAt: Date.now(), endedAt: null, started: false, status: 'running',
    events: [], steps: new Map(), currentStep: 0, actions: new Map(), shots: [], pending: new Map(), final: null, error: null,
  };
  selectTab('timeline');
  resetRunUI();
  setRunning(true);
  setRunState('running', 'Starting', 'Connecting to the harness…');
  startTicker();
  try {
    const res = await fetch('/api/harness/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task, provider: o.provider, model: o.model, vision: o.vision, maxSteps: o.maxSteps, browser: o.browser }),
    });
    if (!res.ok || !res.body) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `Request failed (${res.status})`);
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) handle(JSON.parse(line));
      }
    }
  } catch (e) {
    handle({ type: 'error', message: e.message });
  }
  if (S.run.status === 'running') finishRun();
  setRunning(false);
  updateClock();
  refreshStatus();
}
function finishRun() {
  const run = S.run;
  if (!run || run.status !== 'running') return;
  run.endedAt = Date.now();
  closeStep(run.currentStep);
  for (const id of [...run.pending.keys()]) resolveAsk(id, 'cancelled');
  hideDock();
  run.status = run.final ? (run.final.success ? 'success' : 'failed') : run.error === 'Stopped.' ? 'stopped' : 'error';
  stopTicker();
  updateClock();
  $('#screenLoading').hidden = true;
  if (!run.shots.length) $('#placeholder').hidden = false;
  const r = RESULT[run.status];
  if (run.started) addItem(h('li', { class: `end-line ${r.cls}` }, icon(r.icon), `${r.end} · ${fmtDur(run.endedAt - run.startedAt)} · ${plural(run.currentStep, 'step')}`));
  else if (!$('#timeline').children.length) renderEmptyTimeline();
  renderResult(run);
  setRunState(run.status, r.title, run.final ? `${plural(run.currentStep, 'step')} in ${fmtDur(run.endedAt - run.startedAt)}` : run.error === 'Stopped.' ? 'You stopped the run.' : run.error || '');
  if (run.started) saveHistory(run);
  $('#copyLog').disabled = !run.started;
  $('#exportLog').disabled = !run.started;
  S.running = false;
  clearAttention();
  if (run.started && S.autoSummary) summarize(run);
}
function renderResult(run) {
  const box = $('#result');
  const r = RESULT[run.status];
  run.summaryEl = run.started ? h('section', { class: 'ai-summary', 'aria-label': 'AI summary', 'aria-live': 'polite' }) : null;
  renderSummaryBox(run);
  const answer = run.final
    ? h('details', { class: 'answer', open: !run.started || !S.autoSummary || null },
      h('summary', {}, icon('chevron-right'), "Agent's own answer"),
      h('div', { class: 'summary', html: renderMarkdown(run.final.summary || 'Done.') }))
    : h('p', { class: 'summary' }, run.status === 'stopped' ? 'You stopped the run before it finished.' : run.error || 'The run ended without a summary.');
  box.className = `card result ${run.status}`;
  box.replaceChildren(
    h('div', { class: 'result-head' }, icon(r.icon), h('h2', {}, r.title), run.started ? h('span', { class: 'meta' }, `${fmtDur(run.endedAt - run.startedAt)} · ${plural(run.currentStep, 'step')}`) : null),
    run.summaryEl,
    answer,
    h('div', { class: 'result-actions' },
      run.final ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => copyText(run.final.summary, "Agent's answer copied") }, icon('copy'), 'Copy answer') : null,
      run.started ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => exportLog(run) }, icon('file-json'), 'Export log') : null,
      h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => startRun(run.task) }, icon('rotate-ccw'), 'Run again')));
  box.hidden = false;
}

// ---------------- AI summary box ----------------
// Turns the run's events into the compact log the server summarizes.
function summaryPayload(run) {
  const steps = [];
  const acts = new Map();
  let cur = null;
  const step = () => cur || (cur = { step: 0, thought: '', actions: [], notes: [] }, steps.push(cur), cur);
  for (const ev of run.events) {
    if (ev.type === 'thinking') { cur = { step: ev.step, thought: '', actions: [], notes: [] }; steps.push(cur); }
    else if (ev.type === 'thought') step().thought = ev.text;
    else if (ev.type === 'action') { const a = { tool: ev.tool, args: ev.args, ok: true, result: '' }; acts.set(ev.id, a); step().actions.push(a); }
    else if (ev.type === 'action_result') { const a = acts.get(ev.id); if (a) { a.ok = ev.ok; a.result = ev.message; } }
    else if (ev.type === 'approval_request') step().notes.push(`Asked the user to approve: ${ev.summary}`);
    else if (ev.type === 'approval_result') step().notes.push(ev.approved ? 'The user approved it.' : 'The user declined it.');
    else if (ev.type === 'ask_user') step().notes.push(`Asked the user: ${ev.question}`);
    else if (ev.type === 'user_reply') step().notes.push(`The user replied: ${ev.text}`);
  }
  return {
    task: run.task, status: run.status, answer: run.final?.summary || '', error: run.error || '',
    durationMs: (run.endedAt || Date.now()) - run.startedAt, steps, provider: run.provider, model: run.model,
  };
}
async function summarize(run) {
  run.ai = { state: 'loading' };
  renderSummaryBox(run);
  try {
    const r = await post('/api/harness/summarize', summaryPayload(run));
    run.ai = { state: 'done', text: r.summary };
    const entry = S.history.find((e) => e.id === run.id);
    if (entry) {
      entry.aiSummary = String(r.summary).slice(0, 2000);
      store.set('harness:history', S.history);
      renderHistory();
    }
  } catch (e) {
    run.ai = { state: 'error', error: e.message };
  }
  renderSummaryBox(run);
}
function renderSummaryBox(run) {
  const el = run.summaryEl;
  if (!el) return;
  const ai = run.ai || { state: 'idle' };
  const actions = h('div', { class: 'ai-actions' },
    ai.state === 'done' ? h('button', { class: 'icon-btn sm', type: 'button', title: 'Copy the summary', 'aria-label': 'Copy the summary', onclick: () => copyText(ai.text, 'Summary copied') }, icon('copy')) : null,
    ai.state === 'done' || ai.state === 'error' ? h('button', { class: 'icon-btn sm', type: 'button', title: 'Write it again', 'aria-label': 'Write the summary again', onclick: () => summarize(run) }, icon('rotate-ccw')) : null);
  let body;
  if (ai.state === 'loading') {
    body = h('div', { class: 'ai-loading', 'aria-label': 'Writing the summary' }, h('span', { class: 'skeleton' }), h('span', { class: 'skeleton' }), h('span', { class: 'skeleton' }));
  } else if (ai.state === 'done') {
    body = h('div', { class: 'ai-body', html: renderMarkdown(ai.text) });
  } else if (ai.state === 'error') {
    body = h('div', { class: 'ai-error' }, icon('alert-circle'), h('span', {}, `Couldn't write the summary: ${ai.error}`));
  } else {
    body = h('div', {}, h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => summarize(run) }, icon('sparkles'), 'Summarize this run'));
  }
  el.replaceChildren(h('div', { class: 'ai-head' }, h('span', { class: 'ai-badge' }, icon('sparkles'), ai.state === 'loading' ? 'Summarizing…' : 'AI summary'), actions), body);
}
async function stopRun() {
  if (!S.running) return;
  $('#stopBtn').disabled = true;
  setRunState('running', 'Stopping…', 'Finishing the current action, then stopping.');
  try { await post('/api/harness/stop'); } catch (e) { toast(e.message, 'error'); $('#stopBtn').disabled = false; }
}

// ---------------- run log: copy / export ----------------
function runLog(run) {
  return {
    task: run.task,
    provider: run.provider,
    model: run.model,
    vision: run.vision,
    started_at: new Date(run.startedAt).toISOString(),
    duration_ms: (run.endedAt || Date.now()) - run.startedAt,
    status: run.status,
    steps: run.currentStep,
    summary: run.final?.summary ?? null,
    error: run.error,
    events: run.events,
  };
}
async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message, 'success', 'copy');
  } catch {
    toast('Copy failed: the browser blocked clipboard access.', 'error');
  }
}
function exportLog(run) {
  const blob = new Blob([JSON.stringify(runLog(run), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: `agent-run-${stamp(run.startedAt)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('Run log downloaded as JSON', 'success', 'download');
}

// ---------------- history ----------------
const HSTATUS = { success: ['check-circle', 'Finished'], failed: ['alert-triangle', 'Not completed'], stopped: ['ban', 'Stopped'], error: ['x-circle', 'Failed'] };
function saveHistory(run) {
  const entry = {
    id: run.id, task: run.task, provider: run.provider, model: run.model, vision: run.vision,
    startedAt: run.startedAt, durationMs: run.endedAt - run.startedAt, steps: run.currentStep, status: run.status,
    summary: String(run.final?.summary || run.error || '').slice(0, 400),
  };
  S.history = [entry, ...S.history.filter((e) => e.id !== entry.id)].slice(0, MAX_HISTORY);
  store.set('harness:history', S.history);
  renderHistory();
}
function renderHistory() {
  $('#historyCount').textContent = S.history.length;
  $('#historyActions').hidden = $('#historyPanel').hidden || !S.history.length;
  const ul = $('#history');
  if (!S.history.length) {
    ul.replaceChildren(h('li', { class: 'empty' },
      h('span', { class: 'empty-icon' }, icon('history')),
      h('h3', {}, 'No runs yet'),
      h('p', {}, 'Finished runs are saved in this browser with their status, duration and step count, so you can run them again.')));
    return;
  }
  ul.replaceChildren(...S.history.map((e) => {
    const [ic, label] = HSTATUS[e.status] || ['info', e.status];
    return h('li', { class: 'h-item' },
      h('span', { class: `h-status s-${e.status}`, title: label }, icon(ic)),
      h('button', { class: 'h-main', type: 'button', title: e.summary ? `${label}: ${e.summary}` : 'Put this task in the editor', onclick: () => useTask(e) },
        h('span', { class: 'h-task' }, e.task),
        h('span', { class: 'h-meta' },
          h('span', {}, label),
          h('span', {}, icon('clock'), ago(e.startedAt)),
          h('span', {}, icon('timer'), fmtDur(e.durationMs)),
          h('span', {}, icon('layers'), plural(e.steps, 'step')),
          h('span', { class: 'mono' }, e.model))),
      e.aiSummary ? h('details', { class: 'h-summary' }, h('summary', {}, icon('sparkles'), 'AI summary'), h('div', { class: 'ai-body', html: renderMarkdown(e.aiSummary) })) : null,
      h('div', { class: 'h-actions' },
        h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': 'Run this task again', title: 'Run again', disabled: S.running, onclick: () => startRun(e.task) }, icon('rotate-ccw')),
        h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': 'Remove from history', title: 'Remove', onclick: () => removeHistory(e.id) }, icon('x'))));
  }));
}
function useTask(e) {
  if (S.running) return;
  $('#task').value = e.task;
  $('#task').focus();
  toast('Task copied into the editor', 'info', 'terminal');
}
function removeHistory(id) {
  S.history = S.history.filter((e) => e.id !== id);
  store.set('harness:history', S.history);
  renderHistory();
}

// ---------------- tabs ----------------
function selectTab(name) {
  const timeline = name === 'timeline';
  for (const [tab, on] of [[$('#tabTimeline'), timeline], [$('#tabHistory'), !timeline]]) {
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  $('#timelinePanel').hidden = !timeline;
  $('#historyPanel').hidden = timeline;
  $('#timelineActions').hidden = !timeline;
  $('#historyActions').hidden = timeline || !S.history.length;
  if (!timeline) renderHistory();
}

// ---------------- popover / lightbox ----------------
let popAnchor = null;
function placePopover(pop, anchor) {
  const r = anchor.getBoundingClientRect();
  const w = Math.min(330, innerWidth - 24);
  pop.style.left = `${Math.max(12, Math.min(r.right - w, innerWidth - w - 12))}px`;
  pop.style.top = `${r.bottom + 8}px`;
}
function openLightbox() {
  const img = $('#shot');
  if (img.hidden || !img.src) return;
  $('#lbImg').src = img.src;
  $('#lbImg').alt = img.alt;
  $('#lbTitle').textContent = $('#liveUrl').textContent;
  $('#lightbox').showModal();
}

// ---------------- wiring ----------------
function renderExamples() {
  $('#examples').replaceChildren(...EXAMPLES.map((ex) => h('button', {
    class: 'example', type: 'button', title: ex.task,
    onclick: () => {
      $('#task').value = ex.task;
      $('#task').focus();
      if (ex.target && ex.target !== S.target) setTarget(ex.target);
    },
  }, h('span', { class: 'ex-icon', 'aria-hidden': 'true' }, icon(ex.icon)), h('span', { class: 'ex-title' }, ex.title), h('span', { class: 'ex-desc' }, ex.desc), h('span', { class: ex.tagClass ? `ex-tag ${ex.tagClass}` : 'ex-tag' }, ex.tag))));
}

function wire() {
  $('#taskForm').addEventListener('submit', (e) => { e.preventDefault(); startRun($('#task').value); });
  $('#stopBtn').addEventListener('click', stopRun);
  $('#browserBtn').addEventListener('click', toggleBrowser);
  $('#themeBtn').addEventListener('click', () => { store.set('harness:theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); applyTheme(); });
  for (const b of $$('#themeSeg button')) b.addEventListener('click', () => { store.set('harness:theme', b.dataset.themeChoice); applyTheme(); });

  $('#vision').addEventListener('change', (e) => setVision(e.target.checked));
  $('#visionPop').addEventListener('change', (e) => setVision(e.target.checked));
  $('#providerSel').addEventListener('change', (e) => {
    S.provider = e.target.value;
    S.model = S.providers.find((x) => x.id === S.provider)?.defaultModel;
    store.set('h_provider', S.provider);
    store.set('h_model', S.model);
    renderProviders();
  });
  $('#modelSel').addEventListener('change', (e) => { S.model = e.target.value; store.set('h_model', S.model); renderProviders(); });
  $('#maxStepsSel').addEventListener('change', (e) => { S.maxSteps = Number(e.target.value) || 25; store.set('harness:maxSteps', S.maxSteps); });
  $('#notifyPop').checked = S.notify && 'Notification' in window && Notification.permission === 'granted';
  $('#notifyPop').addEventListener('change', async (e) => {
    let on = e.target.checked;
    if (on) {
      if (!('Notification' in window)) on = false;
      else if (Notification.permission !== 'granted') on = (await Notification.requestPermission()) === 'granted';
      if (!on) $('#notifyHint').textContent = 'The browser blocked notifications for this page. Allow them in site settings, then try again.';
    }
    e.target.checked = on;
    S.notify = on;
    store.set('harness:notify', on);
    if (on) toast('Desktop alerts are on', 'success', 'bell');
  });
  for (const b of [$('#settingsBtn'), $('#modelChip')]) b.addEventListener('click', () => { popAnchor = b; });
  $('#settings').addEventListener('beforetoggle', (e) => { if (e.newState === 'open') placePopover($('#settings'), popAnchor || $('#settingsBtn')); });
  $('#summaryPop').checked = S.autoSummary;
  $('#summaryPop').addEventListener('change', (e) => { S.autoSummary = e.target.checked; store.set('harness:autoSummary', S.autoSummary); });

  // which browser the agent works in
  for (const b of $$('#targetSeg button, #targetSegPop button')) b.addEventListener('click', () => setTarget(b.dataset.target));
  $('#browserPill').addEventListener('click', openConnect);
  $('#connectLink').addEventListener('click', () => { $('#settings').hidePopover?.(); openConnect(); });
  $('#connectClose').addEventListener('click', () => $('#connectDialog').close());
  $('#connectUseHarness').addEventListener('click', () => { setTarget('harness'); $('#connectDialog').close(); });
  $('#connectDone').addEventListener('click', () => { setTarget('mine'); $('#connectDialog').close(); toast(`Tasks now run in ${S.bridge.browser}`, 'success', 'check-circle'); });
  for (const b of $$('[data-copy]')) b.addEventListener('click', () => copyText($(b.dataset.copy).textContent.trim(), 'Copied'));

  $('#tabTimeline').addEventListener('click', () => selectTab('timeline'));
  $('#tabHistory').addEventListener('click', () => selectTab('history'));
  $('.tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const next = $('#tabTimeline').getAttribute('aria-selected') === 'true' ? 'history' : 'timeline';
    selectTab(next);
    $(next === 'timeline' ? '#tabTimeline' : '#tabHistory').focus();
  });
  $('#copyLog').addEventListener('click', () => S.run && copyText(JSON.stringify(runLog(S.run), null, 2), 'Run log copied as JSON'));
  $('#exportLog').addEventListener('click', () => S.run && exportLog(S.run));
  let armed = 0;
  $('#clearHistory').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    if (!armed) {
      btn.replaceChildren(icon('trash'), 'Click again to clear');
      armed = setTimeout(() => { armed = 0; btn.replaceChildren(icon('trash'), 'Clear'); }, 3000);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    btn.replaceChildren(icon('trash'), 'Clear');
    S.history = [];
    store.set('harness:history', S.history);
    renderHistory();
    toast('History cleared', 'success', 'trash');
  });

  $('#backLive').addEventListener('click', backToLive);
  $('#zoomShot').addEventListener('click', openLightbox);
  $('#shot').addEventListener('click', openLightbox);
  $('#lbClose').addEventListener('click', () => $('#lightbox').close());
  $('#lightbox').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!S.running) startRun($('#task').value);
      return;
    }
    if (e.key === 'Escape' && S.running) {
      if ($('#lightbox').open || $('#connectDialog').open) return;
      try { if (document.querySelector(':popover-open')) return; } catch {}
      e.preventDefault();
      stopRun();
    }
  });
  addEventListener('beforeunload', (e) => { if (S.running) e.preventDefault(); });
  addEventListener('focus', () => { if (!S.running) refreshStatus(); });
  setInterval(() => { if (!$('#historyPanel').hidden) renderHistory(); }, 60_000);
}

async function init() {
  applyTheme();
  setFavicon('idle');
  renderExamples();
  renderEmptyTimeline();
  renderHistory();
  setVision(S.vision);
  renderBrowserState();
  $('#task').value = store.get('lastTask', '');
  wire();
  try {
    const prov = await (await fetch('/api/providers')).json();
    S.providers = prov.providers;
    const savedP = store.get('h_provider', null);
    S.provider = S.providers.some((p) => p.id === savedP) ? savedP : prov.default;
    const p = S.providers.find((x) => x.id === S.provider);
    const savedM = store.get('h_model', null);
    S.model = p?.models.includes(savedM) ? savedM : p?.defaultModel;
    renderProviders();
  } catch (e) {
    $('#modelChipText').textContent = 'Unavailable';
    toast(`Couldn't load the AI providers: ${e.message}`, 'error');
  }
  refreshStatus();
  setInterval(() => { if (!S.running) refreshStatus(); }, 5000);
}

init();
