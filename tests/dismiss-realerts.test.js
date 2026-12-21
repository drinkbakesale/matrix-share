'use strict';
// A dismissal snoozes the alert you dismissed, not the session. When the session next needs you
// it must be flagged (yellow) again: on the server, on the desktop sidebar and in the mobile app.
// It used to stay hidden: the server kept suppressing the identical hook text ("Claude needs
// input in <project>") until a tool ran or you typed, dismissing a row with nothing pending
// suppressed everything, and both clients kept their own dismissed list until reload (desktop)
// or forever (mobile, localStorage).
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { slice } = require('./client-sources');

const ROOT = path.join(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, timeout: 5000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = out ? JSON.parse(out) : null; } catch { parsed = out; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(data);
  });
}

test('server: after a dismiss, the session is flagged again when it next needs you', { timeout: 40000 }, async () => {
  const tmuxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-tmux-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-home-'));
  // A UTF-8 locale like the real server's: without one tmux prints the session-list separator as
  // "_", the listing cannot be parsed and the session never appears (fails from a bare shell).
  const env = { ...process.env, TMUX_TMPDIR: tmuxDir, MATRIX_HOME: home, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
  delete env.TMUX;
  delete env.MATRIX_VISUAL_ENABLED;
  execFileSync('tmux', ['new-session', '-d', '-s', 'proj', 'sleep 600'], { env });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    cwd: ROOT, detached: true, stdio: 'ignore',
    env: { ...env, MATRIX_PORT: String(port), MATRIX_EINK_TLS_PORT: String(await freePort()) },
  });
  const flagged = async () => (await request(port, 'GET', '/api/sessions')).body.sessions
    .find(s => s.name === 'proj').needsAttention;
  // Exactly what bin/matrix-notify posts: Claude Code calls it with no argument, so every
  // alert from a session carries the same text.
  const notify = () => request(port, 'POST', '/api/notify',
    { message: 'Claude needs input in proj', project: 'proj', session: 'proj', tmuxSession: 'proj' });
  const dismiss = () => request(port, 'POST', '/api/dismiss', { session: 'proj' });
  try {
    for (let i = 0; i < 80; i++) {
      const up = await request(port, 'GET', '/api/sessions').catch(() => null);
      if (up && up.status === 200) break;
      await new Promise(r => setTimeout(r, 150));
    }

    // The same wait re-notifying (permission prompt, then the idle reminder) stays snoozed.
    await notify();
    assert.equal(await flagged(), true);
    await dismiss();
    assert.equal(await flagged(), false, 'dismissing un-flags it');
    await notify();
    assert.equal(await flagged(), false, 'a repeat of the same wait stays snoozed');

    // The session finished a turn (Stop hook): the next alert is a new wait and must flag.
    const moved = await request(port, 'POST', '/api/attention/activity', { tmuxSession: 'proj' });
    assert.equal(moved.status, 200);
    await notify();
    assert.equal(await flagged(), true, 'the next time it needs you, it is flagged again');

    // Dismissing a row that is not waiting must not snooze anything in advance.
    await request(port, 'POST', '/api/attention/clear', { tmuxSession: 'proj' });
    assert.equal(await flagged(), false);
    await dismiss();
    await notify();
    assert.equal(await flagged(), true, 'a dismiss with nothing pending snoozes nothing');
  } finally {
    try { process.kill(-child.pid); } catch {}
    try { execFileSync('tmux', ['kill-server'], { env }); } catch {}
  }
});

test('desktop: a dismissal ends once the server no longer flags the session', async () => {
  const SOURCE = slice('desktop-sidebar.js', 'async function loadSessions(', 'function renderSidebar(');
  let served = [];
  const reply = body => Promise.resolve({ json: () => Promise.resolve(body) });
  const context = vm.createContext({
    sessions: [], recentProjects: [], sessionAttention: {}, dismissed: { A: 1 },
    switchToastSession: null, removeSwitchToast() {}, renderSidebar() {}, console, Date,
    fetch: url => reply(url === '/api/sessions' ? { sessions: served } : { projects: [] }),
  });
  // app.js renders rows through MatrixProvider (since f062c80); load the real one into the sandbox.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'matrix-provider.js'), 'utf8'), context);
  vm.runInContext(SOURCE + '\nthis.loadSessions = loadSessions;', context);

  served = [{ name: 'A', needsAttention: true }];
  await context.loadSessions();
  assert.equal(!!context.sessionAttention.A, false, 'the dismissed alert stays hidden while it is pending');

  served = [{ name: 'A', needsAttention: false }];
  await context.loadSessions();
  assert.equal(!!context.dismissed.A, false, 'the dismissal is forgotten once the alert is gone');

  served = [{ name: 'A', needsAttention: true }];
  await context.loadSessions();
  assert.equal(context.sessionAttention.A, true, 'the next alert highlights the row again');
});

test('mobile: a dismissal ends once the server no longer flags the session', async () => {
  const SOURCE = slice('app.js', 'function getDismissed(', '// ── Session List ──')
    + slice('app.js', 'async function loadSessions(', 'function setupSwipeDismiss(');
  const store = { dismissed: JSON.stringify({ A: 1 }) };
  let served = [];
  const container = { innerHTML: '', querySelectorAll: () => [] };
  const context = vm.createContext({
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
    fetch: () => Promise.resolve({}), console, JSON, Date,
    fetchSessions: () => Promise.resolve(served), syncToastWithSessions() {},
    document: { getElementById: () => container, querySelectorAll: () => [] },
    escapeHtml: s => String(s), sessionLabel: s => s.name, openTerminal() {}, setupSwipeDismiss() {},
  });
  // app.js renders rows through MatrixProvider (since f062c80); load the real one into the sandbox.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'matrix-provider.js'), 'utf8'), context);
  vm.runInContext(SOURCE + '\nthis.loadSessions = loadSessions;', context);
  const isDismissed = () => !!JSON.parse(store.dismissed || '{}').A;

  served = [{ name: 'A', needsAttention: true, windows: 1 }];
  await context.loadSessions();
  assert.equal(isDismissed(), true, 'still snoozed while that alert is pending');

  served = [{ name: 'A', needsAttention: false, windows: 1 }];
  await context.loadSessions();
  assert.equal(isDismissed(), false, 'the dismissal is forgotten once the alert is gone');

  served = [{ name: 'A', needsAttention: true, windows: 1 }];
  await context.loadSessions();
  assert.match(container.innerHTML, /session-card attention/, 'the next alert shows as waiting again');
});
