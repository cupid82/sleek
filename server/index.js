// Local server for the browser agent harness. Node 22+; only dependency: playwright-core.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  console.warn('No .env file found. Copy .env.example to .env and add your API keys.');
}

const { listProviders, resolveModel } = await import('./llm.js');
const { BrowserController, profileDirFor } = await import('./harness/browser.js');
const { BridgeController, EXTENSION_ID, NOT_CONNECTED } = await import('./harness/bridge.js');
const { acceptUpgrade, WsConnection } = await import('./harness/ws.js');
const { runBrowserTask } = await import('./harness/agent.js');
const { normaliseRun, summarizeRun } = await import('./harness/summary.js');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const EXTENSION_DIR = path.join(ROOT, 'extension');

const isThisServer = (u) => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname.replace(/\.$/, '')) && (u.port || '80') === String(PORT);
// The agent's browser must never load the harness dashboard, its assets or its API —
// otherwise it could click its own "Approve" button.
const blockedUrl = (u) => isThisServer(u) && (u.pathname === '/' || u.pathname === '/index.html' || u.pathname.startsWith('/harness') || u.pathname.startsWith('/api/harness') || u.pathname.startsWith('/bridge'));
// Two ways to drive a browser: the harness's own Chrome profile (Playwright), or the
// user's everyday Chrome / Brave / Edge through the bridge extension (signed-in sessions).
const browser = new BrowserController({ profileDir: profileDirFor(ROOT), blockedUrl });
const bridge = new BridgeController({ blockedUrl });
const driverFor = (target) => (target === 'mine' ? bridge : browser);
const browserStatus = () => ({ browserOpen: browser.isOpen, bridge: bridge.status() });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

// Only accept JSON POSTs from this same local origin. A JSON content type forces a
// CORS preflight, so other websites you visit cannot spend your API credits.
function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  try {
    const u = new URL(origin);
    if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && u.port === String(PORT)) return;
  } catch {}
  throw new HttpError(403, 'Cross-origin requests are not allowed.');
}

async function readJson(req, limit = 100_000) {
  if (!String(req.headers['content-type'] || '').includes('application/json')) throw new HttpError(415, 'Send JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  try {
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

// ---------- browser harness ----------
let harnessRun = null; // { abort }
const harnessPending = new Map(); // id -> { kind, resolve, emit }

async function handleHarnessRun(req, res) {
  const body = await readJson(req);
  if (harnessRun) throw new HttpError(409, 'A task is already running. Stop it first.');
  const task = String(body.task ?? '').trim().slice(0, 2000);
  if (!task) throw new HttpError(400, 'Describe a task first.');
  const { provider, model } = resolveModel(body.provider, body.model);
  const vision = body.vision === true;
  // Optional step limit from the dashboard settings (default 25).
  const maxSteps = Math.min(60, Math.max(5, Math.round(Number(body.maxSteps)) || 25));
  const mode = body.browser === 'mine' ? 'mine' : 'harness';
  if (mode === 'mine' && !bridge.connected) throw new HttpError(409, NOT_CONNECTED);

  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const abort = new AbortController();
  harnessRun = { abort };
  let closed = false;
  const emit = (event) => { if (!closed) res.write(JSON.stringify(event) + '\n'); };
  const cancelPending = () => {
    for (const [id, p] of harnessPending) { harnessPending.delete(id); p.resolve(null); }
  };
  abort.signal.addEventListener('abort', cancelPending);
  res.on('close', () => {
    if (!res.writableFinished) { closed = true; abort.abort(); }
  });

  const waitForUser = (kind, payload) => new Promise((resolve) => {
    const id = randomUUID();
    harnessPending.set(id, { kind, resolve, emit });
    emit({ type: kind, id, ...payload });
  });
  const requestApproval = async (info) => (await waitForUser('approval_request', info)) === true;
  const askUser = (question) => waitForUser('ask_user', { question });

  console.log(`[harness] task (${provider}/${model}${vision ? ', vision' : ''}, max ${maxSteps} steps, ${mode === 'mine' ? 'your browser' : 'harness Chrome'}): ${task.slice(0, 120)}`);
  try {
    await runBrowserTask({ task, provider, model, vision, maxSteps, mode, browser: driverFor(mode), emit, requestApproval, askUser, signal: abort.signal });
  } catch (e) {
    const message = abort.signal.aborted ? 'Stopped.' : e.message;
    console.log('[harness]', message);
    emit({ type: 'error', message });
  } finally {
    cancelPending();
    harnessRun = null;
    emit({ type: 'done' });
    res.end();
  }
}

async function handleHarnessRespond(req, res) {
  const { id, approved, text } = await readJson(req);
  const pending = harnessPending.get(String(id));
  if (!pending) throw new HttpError(404, 'This request is no longer waiting.');
  harnessPending.delete(String(id));
  if (pending.kind === 'approval_request') {
    pending.emit({ type: 'approval_result', id, approved: approved === true });
    pending.resolve(approved === true);
  } else {
    const reply = String(text ?? '').trim().slice(0, 1000) || '(no reply — continue)';
    pending.emit({ type: 'user_reply', id, text: reply });
    pending.resolve(reply);
  }
  sendJson(res, 200, { ok: true });
}

async function handleHarnessBrowser(req, res) {
  const { action, browser: target } = await readJson(req);
  if (harnessRun) throw new HttpError(409, 'Stop the running task first.');
  if (action !== 'open' && action !== 'close') throw new HttpError(400, 'action must be "open" or "close".');
  if (target === 'mine') {
    if (!bridge.connected) throw new HttpError(409, NOT_CONNECTED);
    if (action === 'open') await bridge.ensure();
    else await bridge.close();
  } else if (action === 'open') {
    await browser.ensure();
    const page = await browser.currentPage();
    await page.bringToFront().catch(() => {});
  } else {
    await browser.close();
  }
  sendJson(res, 200, { ok: true, ...browserStatus() });
}

// End-of-run summary written by the same LLM, from the run log the dashboard sends.
async function handleSummarize(req, res) {
  const body = await readJson(req, 400_000);
  const run = normaliseRun(body);
  if (!run.task) throw new HttpError(400, 'Nothing to summarize.');
  const { provider, model } = resolveModel(body.provider, body.model);
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });
  const summary = await summarizeRun({ provider, model, run, signal: abort.signal });
  sendJson(res, 200, { summary, provider, model });
}

// ---------- browser-extension bridge (WebSocket) ----------
// Only the Agent Harness Bridge extension may connect: browsers always send the real
// Origin of a WebSocket, so web pages (and other extensions) are refused.
function handleUpgrade(req, socket, head) {
  let pathname = '';
  try { ({ pathname } = new URL(req.url, 'http://localhost')); } catch {}
  if (pathname !== '/bridge') return socket.destroy();
  if (req.headers.origin !== `chrome-extension://${EXTENSION_ID}`) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  if (!acceptUpgrade(req, socket)) return;
  bridge.attach(new WsConnection(socket, head));
}
bridge.onCancel = () => {
  if (!harnessRun) return;
  console.log('[bridge] debugging was cancelled in the browser; stopping the task');
  harnessRun.abort.abort();
};

// ---------- static files ----------
async function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'Bad path.'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(403, 'Forbidden.');
  let data;
  try { data = await readFile(file); } catch { throw new HttpError(404, 'Not found.'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(data);
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const { pathname } = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET') {
      if (pathname === '/api/providers') return sendJson(res, 200, listProviders());
      if (pathname === '/api/harness/status') return sendJson(res, 200, { running: !!harnessRun, ...browserStatus() });
      if (pathname === '/api/harness/bridge') return sendJson(res, 200, { extensionPath: EXTENSION_DIR, extensionId: EXTENSION_ID, ...bridge.status() });
      if (pathname.startsWith('/api/')) throw new HttpError(404, 'Not found.');
      return await serveStatic(req, res, pathname);
    }
    if (req.method === 'POST') {
      checkOrigin(req);
      switch (pathname) {
        case '/api/harness/run': return await handleHarnessRun(req, res);
        case '/api/harness/respond': return await handleHarnessRespond(req, res);
        case '/api/harness/stop': { await readJson(req); harnessRun?.abort.abort(); return sendJson(res, 200, { ok: true }); }
        case '/api/harness/browser': return await handleHarnessBrowser(req, res);
        case '/api/harness/summarize': return await handleSummarize(req, res);
        default: throw new HttpError(404, 'Not found.');
      }
    }
    throw new HttpError(405, 'Method not allowed.');
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) sendJson(res, status, { error: e.message || 'Server error.' });
    else res.end();
  }
});

server.on('upgrade', handleUpgrade);

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Set PORT in .env to another number.`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const p = listProviders();
  console.log('\n  Browser agent harness');
  console.log(`  Dashboard: http://localhost:${PORT}/\n`);
  for (const pr of p.providers) console.log(`  ${pr.configured ? '[ok]     ' : '[no key] '} ${pr.label}`);
  console.log(`  Default provider: ${p.default}\n`);
});
