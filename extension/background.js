// Agent Harness Bridge — Manifest V3 service worker.
//
// Connects to the Agent Harness running on this PC (ws://localhost:3000/bridge) and lets it
// control tabs in ONE separate "agent" window of this browser, through the DevTools
// protocol (chrome.debugger). Your own windows and tabs are never read or touched, and the
// harness dashboard itself can never be opened or controlled from the agent window.
// While the agent works, the browser shows its "is debugging this browser" bar; pressing
// Cancel there stops the running task.

const DEFAULT_SERVER = 'ws://localhost:3000/bridge';
const PING_MS = 20_000;
// Only these DevTools commands may be sent. Nothing that reads cookies, storage or other tabs.
const ALLOWED = new Set([
  'Runtime.evaluate',
  'Page.navigate',
  'Page.captureScreenshot',
  'Page.getNavigationHistory',
  'Page.navigateToHistoryEntry',
  'Page.bringToFront',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
]);
const NEW_TAB = /^(chrome|brave|edge|opera|vivaldi):\/\/(newtab|new-tab-page)/i;

let ws = null;
let connecting = false;
let pingTimer = null;
let agentWindowId = null;
let currentTabId = null;
const attached = new Set();
const dialogs = new Map(); // tabId -> text of the last dialog that was dismissed

// ---------- state that survives service-worker restarts ----------
const ready = chrome.storage.session.get(['agentWindowId', 'currentTabId']).then((s) => {
  agentWindowId = s.agentWindowId ?? null;
  currentTabId = s.currentTabId ?? null;
}).catch(() => {});
function saveState() {
  chrome.storage.session.set({ agentWindowId, currentTabId }).catch(() => {});
}
async function serverUrl() {
  const { server } = await chrome.storage.local.get('server');
  return server || DEFAULT_SERVER;
}
function harnessPort(server) {
  try { const u = new URL(server); return u.port || '80'; } catch { return '3000'; }
}
async function isHarnessUrl(url) {
  try {
    const u = new URL(url);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || (u.port || '80') !== harnessPort(await serverUrl())) return false;
    return u.pathname === '/' || u.pathname === '/index.html' || u.pathname.startsWith('/harness') || u.pathname.startsWith('/api/harness') || u.pathname.startsWith('/bridge');
  } catch {
    return false;
  }
}

// ---------- connection to the harness ----------
async function connect() {
  if (connecting || (ws && ws.readyState <= 1)) return;
  connecting = true;
  try {
    ws = new WebSocket(await serverUrl());
  } catch {
    connecting = false;
    ws = null;
    setBadge(false);
    return;
  }
  ws.onopen = async () => {
    connecting = false;
    setBadge(true);
    await ready;
    send({ type: 'hello', browser: await browserName(), version: browserVersion(), extension: chrome.runtime.getManifest().version, windowOpen: await windowExists() });
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ type: 'ping' }), PING_MS); // also keeps this worker alive
  };
  ws.onmessage = (ev) => handle(ev.data);
  ws.onclose = () => {
    connecting = false;
    ws = null;
    clearInterval(pingTimer);
    setBadge(false);
  };
  ws.onerror = () => {};
}
function send(obj) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(obj));
}
function setBadge(on) {
  chrome.action.setBadgeText({ text: on ? '' : 'off' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#174D38' }).catch(() => {});
  chrome.action.setTitle({ title: on ? 'Agent Harness: connected' : 'Agent Harness: not connected' }).catch(() => {});
}
async function browserName() {
  try { if (navigator.brave && (await navigator.brave.isBrave())) return 'Brave'; } catch {}
  const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand);
  if (brands.some((b) => /Edge/i.test(b))) return 'Microsoft Edge';
  if (brands.some((b) => /Opera/i.test(b))) return 'Opera';
  if (brands.some((b) => /Brave/i.test(b))) return 'Brave';
  if (brands.some((b) => /Google Chrome/i.test(b))) return 'Google Chrome';
  return 'Chromium';
}
function browserVersion() {
  return (/Chrome\/(\d+)/.exec(navigator.userAgent) || [])[1] || '';
}

// ---------- the agent window ----------
async function windowExists() {
  if (agentWindowId == null) return false;
  try {
    await chrome.windows.get(agentWindowId);
    return true;
  } catch {
    agentWindowId = null;
    currentTabId = null;
    saveState();
    return false;
  }
}
async function agentTabs() {
  if (!(await windowExists())) return [];
  return chrome.tabs.query({ windowId: agentWindowId });
}
async function currentTab() {
  const tabs = await agentTabs();
  if (!tabs.length) throw new Error('The agent window is closed.');
  let tab = tabs.find((t) => t.id === currentTabId);
  if (!tab) {
    tab = tabs.find((t) => t.active) || tabs.at(-1);
    currentTabId = tab.id;
    saveState();
  }
  return tab;
}
async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(String(e?.message || e))) throw e;
  }
  attached.add(tabId);
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
}
const tabInfo = (t) => ({ id: t.id, title: t.title || '', url: t.url || t.pendingUrl || '', active: t.id === currentTabId });

const COMMANDS = {
  async open() {
    if (await windowExists()) {
      await chrome.windows.update(agentWindowId, { focused: true });
      return COMMANDS.state();
    }
    const w = await chrome.windows.create({ url: 'about:blank', focused: true, width: 1280, height: 860 });
    agentWindowId = w.id;
    currentTabId = w.tabs?.[0]?.id ?? null;
    saveState();
    return COMMANDS.state();
  },
  async close() {
    if (await windowExists()) await chrome.windows.remove(agentWindowId).catch(() => {});
    agentWindowId = null;
    currentTabId = null;
    saveState();
    return { windowOpen: false };
  },
  async state() {
    const tabs = await agentTabs();
    return { windowOpen: agentWindowId != null, tabs: tabs.map(tabInfo) };
  },
  async tabs() {
    await currentTab().catch(() => null);
    return (await agentTabs()).map(tabInfo);
  },
  async current() {
    return tabInfo(await currentTab());
  },
  async activate({ tabId }) {
    const tabs = await agentTabs();
    if (!tabs.some((t) => t.id === tabId)) throw new Error('That tab is not in the agent window.');
    await chrome.tabs.update(tabId, { active: true });
    currentTabId = tabId;
    saveState();
    return true;
  },
  async cdp({ method, params }) {
    if (!ALLOWED.has(method)) throw new Error(`${method} is not allowed by the extension.`);
    const tab = await currentTab();
    if (method === 'Page.navigate' ? await isHarnessUrl(params?.url || '') : await isHarnessUrl(tab.url || tab.pendingUrl || '')) {
      throw new Error('That page is the harness itself and is off-limits to the agent.');
    }
    await attach(tab.id);
    return chrome.debugger.sendCommand({ tabId: tab.id }, method, params || {});
  },
  async dialog() {
    const tab = await currentTab().catch(() => null);
    if (!tab) return null;
    const d = dialogs.get(tab.id) || null;
    dialogs.delete(tab.id);
    return d;
  },
};

async function handle(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || msg.type === 'ping' || !msg.id) return;
  await ready;
  const fn = COMMANDS[msg.cmd];
  try {
    if (!fn) throw new Error(`Unknown command ${msg.cmd}.`);
    send({ id: msg.id, ok: true, result: (await fn(msg.args || {})) ?? null });
  } catch (e) {
    send({ id: msg.id, ok: false, error: String(e?.message || e) });
  }
}

// ---------- browser events ----------
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.javascriptDialogOpening' || !source.tabId) return;
  // Dialogs are dismissed, never accepted, so a confirm("Delete?") can't slip past approval.
  dialogs.set(source.tabId, `${params.type}: ${String(params.message || '').slice(0, 200)}`);
  chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId) attached.delete(source.tabId);
  if (reason === 'canceled_by_user') send({ type: 'event', event: 'canceled' });
});
chrome.tabs.onCreated.addListener((tab) => {
  // Follow tabs the page opens (links with target=_blank), not blank tabs you open yourself.
  if (tab.windowId !== agentWindowId || tab.openerTabId == null || NEW_TAB.test(tab.pendingUrl || tab.url || '')) return;
  currentTabId = tab.id;
  saveState();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  dialogs.delete(tabId);
  if (tabId === currentTabId) {
    currentTabId = null;
    saveState();
  }
});
chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (!change.url || tab.windowId !== agentWindowId) return;
  if (await isHarnessUrl(change.url)) chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
});
chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId !== agentWindowId) return;
  agentWindowId = null;
  currentTabId = null;
  saveState();
  send({ type: 'event', event: 'window-closed' });
});

// ---------- popup ----------
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    await ready;
    if (msg?.type === 'status') {
      await connect();
      reply({ connected: ws?.readyState === 1, connecting, server: await serverUrl(), windowOpen: await windowExists(), browser: await browserName() });
    } else if (msg?.type === 'open') {
      reply(await COMMANDS.open().then(() => ({ ok: true }), (e) => ({ error: e.message })));
    } else if (msg?.type === 'server') {
      const server = String(msg.server || '').trim() || DEFAULT_SERVER;
      await chrome.storage.local.set({ server });
      ws?.close();
      ws = null;
      connecting = false;
      await connect();
      reply({ ok: true });
    } else {
      reply({ error: 'Unknown request.' });
    }
  })();
  return true; // reply asynchronously
});

// ---------- stay connected ----------
chrome.alarms.create('harness-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
setBadge(false);
connect();
