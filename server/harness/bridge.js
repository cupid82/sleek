// Drives the user's own Chrome / Brave / Edge through the "Agent Harness Bridge" extension.
// The extension connects over a WebSocket and runs DevTools-protocol commands in a separate
// agent window, so the agent gets the user's signed-in sessions (WhatsApp Web, Gmail, shops…).
// Same interface as BrowserController in browser.js, so agent.js works with either.
import { indexPage, describeElement, focusedInfo, riskOf, isSensitiveField, MAX_ELEMENTS, MAX_TEXT } from './browser.js';

export const EXTENSION_ID = 'banjalllhhbmmfdolidcgcneemnlbdcg';
export const NOT_CONNECTED = 'Your browser is not connected. In the dashboard choose Settings, then "Your Chrome / Brave", and load the Agent Harness Bridge extension. Keep that browser open while the agent works.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- functions that run inside the page (must be self-contained) ----------
function centerOf(id) {
  const el = document.querySelector(`[data-harness-id="${id}"]`);
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  const points = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + Math.min(6, r.width / 2), r.top + Math.min(6, r.height / 2)], [r.right - Math.min(6, r.width / 2), r.bottom - Math.min(6, r.height / 2)]];
  for (const [x, y] of points) {
    const hit = document.elementFromPoint(x, y);
    if (hit && (hit === el || el.contains(hit) || hit.contains(el))) return { x, y };
  }
  return { x: points[0][0], y: points[0][1] };
}
function selectEditable(target) {
  if (!target) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    try { target.select(); } catch {}
    return true;
  }
  if (target.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(target);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }
  return false;
}
function selectOption({ id, option }) {
  const el = document.querySelector(`[data-harness-id="${id}"]`);
  if (!(el instanceof HTMLSelectElement)) return { error: 'That element is not a dropdown.' };
  const want = String(option).trim().toLowerCase();
  const opts = [...el.options];
  const opt = opts.find((o) => o.label.trim().toLowerCase() === want || o.text.trim().toLowerCase() === want)
    || opts.find((o) => o.value === option)
    || opts.find((o) => o.text.trim().toLowerCase().includes(want));
  if (!opt) return { error: `There is no option "${option}" in that dropdown.` };
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, opt.value); // works with React too
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34], home: ['Home', 'Home', 36], end: ['End', 'End', 35],
};
const MODIFIERS = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

export class BridgeController {
  constructor({ blockedUrl }) {
    this.blockedUrl = blockedUrl;
    this.conn = null;
    this.info = null;
    this.pending = new Map();
    this.seq = 0;
    this.windowOpen = false;
    this.onCancel = null; // set by the server: stop the run when the user cancels debugging
  }

  get connected() { return !!this.conn; }
  get isOpen() { return this.connected && this.windowOpen; }
  status() {
    return { connected: this.connected, browser: this.info?.browser || null, version: this.info?.version || null, windowOpen: this.isOpen };
  }

  /** Called for each WebSocket connection from the extension. The newest connection wins. */
  attach(conn) {
    if (this.conn && this.conn !== conn) this.conn.close();
    this.conn = conn;
    conn.on('message', (text) => this.onMessage(text));
    conn.on('close', () => {
      if (this.conn !== conn) return;
      this.conn = null;
      this.info = null;
      this.windowOpen = false;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('The browser extension disconnected.')); }
      this.pending.clear();
    });
  }

  onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === 'hello') {
      this.info = { browser: String(msg.browser || 'Browser').slice(0, 40), version: String(msg.version || '').slice(0, 20) };
      this.windowOpen = !!msg.windowOpen;
      console.log(`[bridge] ${this.info.browser} ${this.info.version} connected`);
      return;
    }
    if (msg.type === 'ping') return;
    if (msg.type === 'event') {
      if (msg.event === 'window-closed') this.windowOpen = false;
      if (msg.event === 'canceled') this.onCancel?.();
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'The browser command failed.'));
  }

  call(cmd, args = {}, timeout = 30_000) {
    if (!this.conn) return Promise.reject(new Error(NOT_CONNECTED));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The browser did not answer in time (${cmd}).`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.conn.send(JSON.stringify({ id, cmd, args }));
    });
  }
  cdp(method, params = {}, timeout) { return this.call('cdp', { method, params }, timeout); }

  async evaluateExpr(expression) {
    const r = await this.cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] || r.exceptionDetails.text || 'Script error on the page.');
    return r?.result?.value;
  }
  evaluate(fn, arg) {
    return this.evaluateExpr(`(${fn.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`);
  }

  // ---------- lifecycle ----------
  async ensure() {
    if (!this.connected) throw new Error(NOT_CONNECTED);
    await this.call('open');
    this.windowOpen = true;
  }
  async close() {
    if (this.connected) await this.call('close').catch(() => {});
    this.windowOpen = false;
  }
  // The current agent tab. If the user closed the agent window, open a fresh one.
  async current() {
    try {
      return await this.call('current');
    } catch (e) {
      if (!/agent window is closed/i.test(e.message)) throw e;
      await this.ensure();
      return this.call('current');
    }
  }
  async currentUrl() {
    return (await this.current())?.url || '';
  }
  async settle(ms = 400) {
    await sleep(ms);
    for (let i = 0; i < 10; i++) {
      try { if ((await this.evaluate(() => document.readyState)) !== 'loading') return; } catch {}
      await sleep(300);
    }
  }
  async waitForLoad(timeout = 20_000) {
    const end = Date.now() + timeout;
    await sleep(300);
    while (Date.now() < end) {
      try {
        const state = await this.evaluate(() => document.readyState);
        if (state === 'complete' || state === 'interactive') return;
      } catch {}
      await sleep(300);
    }
  }

  // ---------- observing ----------
  async observe() {
    await this.current(); // reopens the agent window if it was closed
    let data = null;
    for (let attempt = 0; attempt < 3 && !data; attempt++) {
      try { data = await this.evaluate(indexPage, { maxElements: MAX_ELEMENTS, maxText: MAX_TEXT }); }
      catch { await this.settle(); }
    }
    data ||= { elements: [], text: '(could not read this page)', scrollY: 0, scrollMax: 0 };
    const cur = await this.current();
    const tabs = await this.call('tabs').catch(() => []);
    const dialog = await this.call('dialog').catch(() => null);
    return {
      url: cur.url,
      title: cur.title,
      tabs: tabs.map((t, i) => `[${i}] ${(t.title || '(untitled)').slice(0, 50)} — ${String(t.url).slice(0, 80)}${t.id === cur.id ? ' (active)' : ''}`),
      dialog,
      ...data,
    };
  }
  async screenshot() {
    try {
      const r = await this.cdp('Page.captureScreenshot', { format: 'jpeg', quality: 55, optimizeForSpeed: true }, 12_000);
      return r?.data || null;
    } catch {
      return null;
    }
  }
  async element(id) {
    const n = Number(id);
    if (!Number.isInteger(n)) return { error: `"${id}" is not an element number.` };
    const info = await this.evaluateExpr(`(() => { const el = document.querySelector('[data-harness-id="${n}"]'); return el ? (${describeElement.toString()})(el) : null; })()`).catch(() => null);
    if (!info) return { error: `Element [${id}] is not on the page any more. Use the ids from the latest page state.` };
    return { id: n, info, url: await this.currentUrl() };
  }
  riskOf(action, info, extra) { return riskOf(action, info, extra); }
  isSensitiveField(info) { return isSensitiveField(info); }
  async focusedElementInfo() { return this.evaluate(focusedInfo).catch(() => null); }

  // ---------- acting ----------
  async navigate(rawUrl) {
    let url = String(rawUrl || '').trim();
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
    let parsed;
    try { parsed = new URL(url); } catch { return { error: `"${rawUrl}" is not a valid URL.` }; }
    if (!['http:', 'https:'].includes(parsed.protocol)) return { error: 'Only http and https pages can be opened.' };
    if (this.blockedUrl(parsed)) return { error: 'That page is the harness itself and is off-limits to the agent.' };
    const r = await this.cdp('Page.navigate', { url: parsed.href }, 25_000);
    if (r?.errorText) return { error: `Could not open ${parsed.href}: ${r.errorText}` };
    await this.waitForLoad();
    return { ok: true, message: `Opened ${await this.currentUrl()}` };
  }
  async mouseClick(x, y) {
    await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await this.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }
  async click(el) {
    const box = await this.evaluate(centerOf, el.id).catch(() => null);
    if (!box) return { error: `Click failed: element [${el.id}] is not visible.` };
    await this.mouseClick(box.x, box.y);
    await this.settle();
    return { ok: true, message: `Clicked "${el.info.text || el.info.tag}"` };
  }
  async type(el, text, pressEnter) {
    // Focus the field and select what is in it, so the new text replaces it.
    let ready = await this.evaluateExpr(`(() => {
      const el = document.querySelector('[data-harness-id="${el.id}"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus({ preventScroll: true });
      const t = document.activeElement;
      return !!t && (t === el || el.contains(t)) && (${selectEditable.toString()})(t);
    })()`).catch(() => false);
    if (!ready) {
      const box = await this.evaluate(centerOf, el.id).catch(() => null);
      if (!box) return { error: `Typing failed: element [${el.id}] is not on the page any more.` };
      await this.mouseClick(box.x, box.y);
      ready = await this.evaluateExpr(`(${selectEditable.toString()})(document.activeElement)`).catch(() => false);
      if (!ready) return { error: 'Typing failed: that element does not accept text.' };
    }
    const value = String(text ?? '');
    if (value) await this.cdp('Input.insertText', { text: value });
    else await this.evaluate(() => document.execCommand('delete'));
    if (pressEnter) await this.key('Enter');
    await this.settle();
    return { ok: true, message: `Typed into "${el.info.text || el.info.tag}"${pressEnter ? ' and pressed Enter' : ''}` };
  }
  async select(el, option) {
    const r = await this.evaluate(selectOption, { id: el.id, option: String(option) }).catch((e) => ({ error: e.message }));
    if (r?.error) return { error: `Could not select "${option}": ${r.error}` };
    await this.settle();
    return { ok: true, message: `Selected "${option}"` };
  }
  async key(combo) {
    const parts = String(combo).split('+').map((p) => p.trim()).filter(Boolean);
    let modifiers = 0;
    for (const p of parts.slice(0, -1)) modifiers |= MODIFIERS[p.toLowerCase()] || 0;
    const main = parts.at(-1) || '';
    let def = KEYS[main.toLowerCase()];
    if (!def && /^f([1-9]|1[0-2])$/i.test(main)) def = [main.toUpperCase(), main.toUpperCase(), 111 + Number(main.slice(1))];
    if (!def && main.length === 1) {
      const up = main.toUpperCase();
      const letter = /[a-z]/i.test(main);
      def = [main, letter ? `Key${up}` : /\d/.test(main) ? `Digit${main}` : '', letter ? up.charCodeAt(0) : main.charCodeAt(0), main];
    }
    if (!def) throw new Error(`Unknown key "${main}".`);
    const [key, code, keyCode, text] = def;
    const withText = !!text && !(modifiers & 7);
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
    await this.cdp('Input.dispatchKeyEvent', { ...base, type: withText ? 'keyDown' : 'rawKeyDown', ...(withText ? { text, unmodifiedText: text } : {}) });
    await this.cdp('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }
  async press(key) {
    try { await this.key(key); } catch (e) { return { error: `Key press failed: ${e.message}` }; }
    await this.settle();
    return { ok: true, message: `Pressed ${key}` };
  }
  async scroll(direction, amount = 'page') {
    const sign = direction === 'up' ? -1 : 1;
    const factor = amount === 'half' ? 0.5 : 0.85;
    await this.evaluate(([s, f]) => window.scrollBy({ top: s * innerHeight * f, behavior: 'instant' }), [sign, factor]).catch(() => {});
    await sleep(250);
    return { ok: true, message: `Scrolled ${direction}` };
  }
  async back() {
    const h = await this.cdp('Page.getNavigationHistory');
    if (!h || h.currentIndex <= 0) return { error: 'There is no previous page in this tab.' };
    await this.cdp('Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex - 1].id });
    await this.waitForLoad();
    return { ok: true, message: `Went back to ${await this.currentUrl()}` };
  }
  async switchTab(index) {
    const tabs = await this.call('tabs');
    const t = tabs[Number(index)];
    if (!t) return { error: `There is no tab ${index}.` };
    await this.call('activate', { tabId: t.id });
    return { ok: true, message: `Switched to tab ${index}` };
  }
}
