// Popup: shows whether the bridge is connected to the harness, and opens the agent window.
const $ = (id) => document.getElementById(id);
const ask = (msg) => chrome.runtime.sendMessage(msg);

async function refresh() {
  const s = await ask({ type: 'status' }).catch(() => null);
  const box = $('status');
  if (!s) return;
  if (document.activeElement !== $('server')) $('server').value = s.server;
  const host = (() => { try { return new URL(s.server).host; } catch { return s.server; } })();
  if (s.connected) {
    box.className = 'status on';
    $('title').textContent = 'Connected';
    $('detail').textContent = `${s.browser} is linked to the harness at ${host}.${s.windowOpen ? ' Agent window is open.' : ''}`;
  } else {
    box.className = s.connecting ? 'status' : 'status off';
    $('title').textContent = s.connecting ? 'Connecting…' : 'Not connected';
    $('detail').textContent = `Start the harness (npm start) at ${host}. This retries every 30 s.`;
  }
  $('open').disabled = !s.connected;
  $('open').textContent = s.windowOpen ? 'Show agent window' : 'Open agent window';
}

$('open').addEventListener('click', async () => {
  const r = await ask({ type: 'open' });
  if (r?.error) $('detail').textContent = r.error;
  else refresh();
});
$('save').addEventListener('click', async () => {
  await ask({ type: 'server', server: $('server').value });
  refresh();
});

refresh();
setInterval(refresh, 1500);
