'use strict';
// Regressions from the adversarial review of the onboarding flow.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'onb-'));
process.env.MATRIX_HOME = HOME;
fs.writeFileSync(path.join(HOME, 'vapid.json'), JSON.stringify(require('web-push').generateVAPIDKeys()));
const webpush = require('web-push');
const sent = [];
webpush.sendNotification = async (sub) => { sent.push(sub.endpoint); };
const express = require('express');
const notify = require('../server/lib/notify-routes');
const { collect, hooksWired, writeSetupState, portFromHome } = require('../server/lib/setup-checks');
const REPO = path.resolve(__dirname, '..');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'onb2-'));
const find = (s, id) => s.checks.find(c => c.id === id);
const base = (over = {}) => ({ home: tmp(), homeDir: tmp(), port: 7778, run: async () => null, probeHttps: async () => false, chromeApp: '/x.app', ...over });

test('unpairing a phone stops its alerts (subscriptions follow the device)', async () => {
  notify.loadVapid();
  let who = 'dev1';
  const app = express(); app.use(express.json());
  notify.mount(app, { deviceOf: () => who });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const sub = e => fetch(`${url}/api/push/subscribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: e, keys: { p256dh: 'x', auth: 'y' } }) });
    assert.equal((await sub('https://push.example/a')).status, 200);
    who = 'dev2'; assert.equal((await sub('https://push.example/b')).status, 200);
    fs.writeFileSync(path.join(HOME, 'devices.json'), JSON.stringify([{ id: 'dev1' }, { id: 'dev2' }]));
    assert.equal(notify.subscriptionCount(), 2);
    let r = await notify.sendTestPush('t1'); assert.equal(r.sent, 2);
    fs.writeFileSync(path.join(HOME, 'devices.json'), JSON.stringify([{ id: 'dev2' }])); // matrix unpair dev1
    sent.length = 0;
    assert.equal(notify.subscriptionCount(), 1);
    r = await notify.sendTestPush('t2');
    assert.deepEqual(sent, ['https://push.example/b'], 'the revoked phone must not be sent anything');
  } finally { server.close(); }
});

test('Codex sign-in: exit 0 with the words on stderr is signed in; "Not logged in" never is', async () => {
  const mk = out => async (bin, args) => (bin === 'codex' && args[0] === '--version' ? '1' : bin === 'codex' && args[0] === 'login' ? out : null);
  assert.equal(find(await collect(base({ run: mk('Logged in using ChatGPT') })), 'provider.codex.signin').state, 'ok');
  assert.equal(find(await collect(base({ run: mk('') })), 'provider.codex.signin').state, 'ok');
  assert.equal(find(await collect(base({ run: mk('Not logged in') })), 'provider.codex.signin').state, 'todo');
  assert.equal(find(await collect(base({ run: async (b, a) => (b === 'codex' && a[0] === '--version' ? '1' : null) })), 'provider.codex.signin').state, 'todo');
});

test('published must be https://<this Mac>/ at the root, to Matrix, and never Funnel', async () => {
  const mk = serve => async (bin, args) => {
    if (args[0] === 'version') return '1';
    if (args[0] === 'status') return JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac.tn.ts.net.' }, CertDomains: ['mac.tn.ts.net'] });
    return args[0] === 'serve' ? JSON.stringify(serve) : null;
  };
  const h = proxy => ({ Handlers: { '/': { Proxy: proxy } } });
  const M = 'http://127.0.0.1:7778';
  const state = async serve => find(await collect(base({ run: mk(serve) })), 'phone.published');
  assert.equal((await state({ Web: { 'mac.tn.ts.net:443': h(M) } })).state, 'ok');
  assert.equal((await state({ Web: { 'mac.tn.ts.net:8443': h(M) } })).state, 'todo', 'wrong port');
  assert.equal((await state({ Web: { 'mac.tn.ts.net:80': h(M) } })).state, 'todo', 'plain http');
  assert.equal((await state({ Web: { 'mac.tn.ts.net:443': { Handlers: { '/matrix': { Proxy: M } } } } })).state, 'todo', 'sub-path only');
  assert.equal((await state({ Web: { 'other.ts.net:443': h(M) } })).state, 'todo', 'another name');
  const fun = await state({ Web: { 'mac.tn.ts.net:443': h(M) }, AllowFunnel: { 'mac.tn.ts.net:443': true } });
  assert.equal(fun.state, 'todo'); assert.match(fun.message, /PUBLIC/);
});

test('hooks count only as the exact installed command; echo, || and disableAllHooks do not', () => {
  const n = path.join(tmp(), 'matrix-notify'); fs.writeFileSync(n, '');
  const mk = (cmd, extra = {}) => JSON.stringify({ ...extra, hooks: { Stop: [{ hooks: [{ command: cmd }] }] } });
  assert.equal(hooksWired(mk(`"${n}" "Task finished"`), ['Stop']), true);
  assert.equal(hooksWired(mk(`echo "${n}"`), ['Stop']), false);
  assert.equal(hooksWired(mk(`true || "${n}"`), ['Stop']), false);
  assert.equal(hooksWired(mk(`"${n}"`, { disableAllHooks: true }), ['Stop']), false);
});

test('the test-alert result survives a restart and only counts while a phone is subscribed', async () => {
  const home = tmp();
  writeSetupState(home, { testAlert: { state: 'confirmed' } });
  assert.equal(find(await collect(base({ home, subscriptionCount: 1 })), 'phone.testalert').state, 'ok');
  assert.equal(find(await collect(base({ home, subscriptionCount: 0 })), 'phone.testalert').state, 'todo');
});

test('a saved custom port is found by the checks', () => {
  const home = tmp(); fs.writeFileSync(path.join(home, 'env'), 'MATRIX_PORT=7791\n');
  assert.equal(portFromHome(home), 7791); assert.equal(portFromHome(tmp()), 0);
});

test('hook commands survive a repo path with spaces, $ and backticks', () => {
  const dir = path.join(tmp(), 'we ird $USER `echo pwn`'); const settings = path.join(tmp(), 's.json');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true }); fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'scripts', 'matrix-claude-hook-install.js'), path.join(dir, 'scripts', 'matrix-claude-hook-install.js'));
  fs.writeFileSync(path.join(dir, 'bin', 'matrix-notify'), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  execFileSync('node', [path.join(dir, 'scripts', 'matrix-claude-hook-install.js'), '--settings', settings]);
  const cmd = JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.Notification[0].hooks[0].command;
  const out = execFileSync('/bin/sh', ['-c', `${cmd} hello`], { encoding: 'utf8' });
  assert.equal(out.trim(), 'hello', 'the path must be taken literally, not expanded or executed');
  assert.equal(hooksWired(fs.readFileSync(settings, 'utf8'), ['Notification', 'Stop']), true);
});

test('uninstall removes every Matrix hook and keeps the user\'s own', () => {
  const settings = path.join(tmp(), 's.json');
  fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'echo mine' }] }] } }));
  execFileSync('node', [path.join(REPO, 'scripts', 'matrix-claude-hook-install.js'), '--settings', settings]);
  execFileSync('node', [path.join(REPO, 'scripts', 'matrix-collisions-install.js'), '--settings', settings]);
  assert.match(fs.readFileSync(settings, 'utf8'), /matrix-collisions/);
  execFileSync('node', [path.join(REPO, 'scripts', 'matrix-claude-hook-install.js'), '--settings', settings, '--uninstall']);
  execFileSync('node', [path.join(REPO, 'scripts', 'matrix-collisions-install.js'), '--settings', settings, '--uninstall']);
  const left = fs.readFileSync(settings, 'utf8');
  assert.doesNotMatch(left, /matrix/); assert.match(left, /echo mine/);
});

test('a subscription with no owner is revoked once pairing is in use, and a damaged device store deletes nothing', async () => {
  const dev = path.join(HOME, 'devices.json');
  const subsFile = path.join(HOME, 'push-subscriptions.json');
  fs.writeFileSync(dev, JSON.stringify([{ id: 'devA' }]));
  const app = express(); app.use(express.json());
  let who = 'devA';
  notify.mount(app, { deviceOf: () => who });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const sub = e => fetch(`${url}/api/push/subscribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: e, keys: { p256dh: 'x', auth: 'y' } }) });
  try {
    await sub('https://push.example/owned'); who = null; await sub('https://push.example/ownerless');
    assert.equal(notify.subscriptionCount(), 1, 'ownerless subscription must be dropped once a device store exists');
    fs.writeFileSync(dev, '[{"id":"devA"},'); // damaged
    assert.equal(notify.subscriptionCount(), 0, 'nothing is sent while the store is unreadable');
    assert.match(fs.readFileSync(subsFile, 'utf8'), /owned/, 'but the saved subscription is kept');
    fs.writeFileSync(dev, JSON.stringify([{ id: 'devA' }]));
    assert.equal(notify.subscriptionCount(), 1, 'and it works again once the store is repaired');
  } finally { server.close(); }
});

test('the PATH line survives an apostrophe in the repo path (zsh and bash both parse it)', () => {
  const dir = "/Users/x/Bob's Stuff/bin";
  const line = execFileSync('bash', ['-c', `BIN_DIR=${JSON.stringify(dir)}; ` + execFileSync('sed', ['-n', "s/^  printf \\(.*PATH.*\\) >> \"\\$SHELL_RC\"$/printf \\1/p", path.join(REPO, 'install.sh')], { encoding: 'utf8' }).trim()], { encoding: 'utf8' });
  for (const sh of ['bash', 'zsh']) {
    const rc = path.join(tmp(), 'rc'); fs.writeFileSync(rc, line + '\necho SENTINEL >&2\n');
    const out = execFileSync(sh, ['-c', `. ${JSON.stringify(rc)}; printf '%s\\n' "$PATH" | tr ':' '\\n' | head -1`], { encoding: 'utf8' }).trim();
    assert.equal(out, dir, `${sh} must see the exact directory`);
  }
});

test('has-browser is false for a revoked or unknown browser, so a revoked credential is re-minted', () => {
  const home = tmp(); const bin = path.join(REPO, 'scripts', 'matrix-browser');
  const pf = path.join(tmp(), 'p.json');
  execFileSync('node', [bin, 'pair-browser', '--home', home, '--endpoint', 'http://127.0.0.1:7778', '--label', 't', '--out', pf, '--allow-loopback']);
  const id = JSON.parse(fs.readFileSync(pf, 'utf8')).browserId;
  const has = () => { try { execFileSync('node', [bin, 'has-browser', '--home', home, '--browser-id', id], { stdio: 'pipe' }); return true; } catch { return false; } };
  assert.equal(has(), true);
  execFileSync('node', [bin, 'unpair', '--home', home, '--browser-id', id]);
  assert.equal(has(), false);
});

test('matrix-app stop really stops the server (the recorded PID is the server itself)', () => {
  const home = tmp(); const port = String(7900 + Math.floor(Math.random() * 90));
  const env = { ...process.env, MATRIX_HOME: home, MATRIX_PORT: port, PORT: port, HOME: home };
  const app = path.join(REPO, 'bin', 'matrix-app');
  try {
    execFileSync(app, ['start'], { env, stdio: 'pipe', timeout: 60000 });
    const pid = Number(fs.readFileSync(path.join(home, 'matrix.pid'), 'utf8'));
    assert.match(execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }), /node/, 'the PID file must hold node, not a subshell');
    execFileSync(app, ['stop'], { env, stdio: 'pipe' });
    execFileSync('sleep', ['1']);
    assert.throws(() => process.kill(pid, 0), 'server process must be gone after stop');
  } finally { try { execFileSync(app, ['stop'], { env, stdio: 'pipe' }); } catch {} }
});

test('Matrix finds the bundled build controller, and an existing ~/.local/bin/buildctl still wins', () => {
  const probe = (home, env = {}) => execFileSync('node', ['-e', "console.log(require(process.argv[1]).BUILDCTL_PATH)", path.join(REPO, 'server', 'lib', 'matrix-config.js')],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, ...env } }).trim();
  const home = tmp();
  assert.equal(probe(home), path.join(REPO, 'bin', 'buildctl'));
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true }); fs.writeFileSync(path.join(home, '.local', 'bin', 'buildctl'), '#!/bin/sh\n');
  assert.equal(probe(home), path.join(home, '.local', 'bin', 'buildctl'));
  assert.equal(probe(home, { MATRIX_BUILDCTL: '/x/buildctl' }), '/x/buildctl');
});

test('the Setup page shows the build controller as todo when absent, ok when its checks pass, and todo with a command when they fail', async () => {
  const home = tmp(); const homeDir = tmp(); const bin = path.join(home, 'build-controller', 'venv', 'bin', 'buildctl');
  const bc = s => find(s, 'build.controller');
  let s = await collect(base({ home, homeDir }));
  assert.equal(bc(s).state, 'todo'); assert.equal(bc(s).required, false); assert.equal(bc(s).action.kind, 'instructions');
  fs.mkdirSync(path.dirname(bin), { recursive: true }); fs.writeFileSync(bin, '#!/bin/sh\n');
  s = await collect(base({ home, homeDir, run: async (b, a) => (b === bin && a[0] === 'doctor' ? '[PASS] python' : null) }));
  assert.equal(bc(s).state, 'ok');
  s = await collect(base({ home, homeDir, run: async () => null }));
  assert.equal(bc(s).state, 'todo'); assert.equal(bc(s).action.kind, 'command'); assert.match(bc(s).action.command, /buildctl.* doctor/);
  assert.equal(s.complete === false || s.complete === true, true);
});

test('bin/buildctl says what to do when the controller is not installed, and the bundled tree is lean and clean', () => {
  let err;
  try { execFileSync(path.join(REPO, 'bin', 'buildctl'), ['--help'], { stdio: 'pipe', env: { PATH: process.env.PATH, HOME: tmp(), MATRIX_HOME: tmp() } }); } catch (e) { err = e; }
  assert.equal(err.status, 127); assert.match(String(err.stderr), /not installed.*install\.sh/s);
  const V = path.join(REPO, 'vendor', 'build-controller');
  assert.ok(fs.existsSync(path.join(V, 'src', 'buildctl', 'cli.py')) && fs.existsSync(path.join(V, 'VERSION')));
  for (const gone of ['backups', 'tests', '.claude']) assert.equal(fs.existsSync(path.join(V, gone)), false, `${gone} must not ship`);
  const g = require('child_process').spawnSync('grep', ['-rIlE', [['william', 'kehler'], ['will\\.', 'kehler'], ['drink', 'bakesale'], ['bill', 'labs']].map(p => p.join('')).join('|'), V], { encoding: 'utf8' });
  assert.equal(g.status, 1, `personal strings in the bundled controller: ${g.stdout}`);
});
