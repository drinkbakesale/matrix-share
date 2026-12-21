'use strict';
// The onboarding checklist as data. One source for `matrix doctor` and the /setup page, so a green
// mark means the same thing in both. Rules: a check that cannot be verified is "todo", never "ok";
// every todo carries a plain sentence and, where a Mac command can fix it, the exact command
// (absolute paths, shell-quoted) for a Copy button.
//
// state: ok | todo | optional.  action.kind: command | instructions | link.

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const TS_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
const cmd = (label, command) => ({ kind: 'command', label, command });
const how = (label, text) => ({ kind: 'instructions', label, text });

function defaultRun(bin, args, timeout = 6000) {
  return new Promise(resolve => {
    try {
      execFile(bin, args, { timeout, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${os.homedir()}/.local/bin:${process.env.PATH || ''}` } },
        (err, stdout, stderr) => resolve(err ? null : (String(stdout).trim() || String(stderr).trim())));
    } catch { resolve(null); }
  });
}

function httpsOk(host, timeout = 5000) {
  return new Promise(resolve => {
    const req = https.get({ host, path: '/', timeout, headers: { Accept: 'text/html' } }, res => { res.resume(); resolve(res.statusCode < 500); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

// A non-default port the installer saved in <home>/env (MATRIX_PORT=NNNN).
function portFromHome(home) {
  try { const m = fs.readFileSync(path.join(home, 'env'), 'utf8').match(/^MATRIX_PORT=(\d+)$/m); return m ? Number(m[1]) : 0; } catch { return 0; }
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

// Is Matrix's alert hook really wired? Only the exact command the installers write counts (a quoted path to an
// existing matrix-notify, optionally with one quoted message), on every wanted event, and hooks must not be
// switched off. A mention inside some other command (echo, ||, a comment) does not count.
const NOTIFY_CMD = /^"((?:[^"\\]|\\.)*\/matrix-notify)"(?: "[^"]*")?$/;
function hooksWired(text, events) {
  let data; try { data = JSON.parse(text); } catch { return false; }
  if (!data || data.disableAllHooks === true) return false;
  const hooks = data.hooks || {};
  return events.every(ev => (Array.isArray(hooks[ev]) ? hooks[ev] : []).some(g =>
    (Array.isArray(g.hooks) ? g.hooks : []).some(h => {
      const m = typeof h.command === 'string' && h.command.match(NOTIFY_CMD);
      return !!m && fs.existsSync(m[1].replace(/\\([\\"$`])/g, '$1'));
    })));
}

// Small persisted state for the setup flow (the test-alert result), shared by the server and `matrix doctor`.
const stateFile = home => path.join(home, 'setup-state.json');
const readSetupState = home => readJson(stateFile(home), {});
function writeSetupState(home, patch) {
  const next = { ...readSetupState(home), ...patch };
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(stateFile(home), JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

async function collect({
  home = process.env.MATRIX_HOME || path.join(os.homedir(), '.matrix'),
  port = Number(process.env.MATRIX_PORT) || portFromHome(home) || 7778,
  run = defaultRun,
  probeHttps = httpsOk,
  serverUp = true,
  subscriptionCount = 0,
  testAlert = null,
  homeDir = os.homedir(),
  claudeSettings = path.join(homeDir, '.claude', 'settings.json'),
  codexHooks = path.join(homeDir, '.codex', 'hooks.json'),
  chromeApp = '/Applications/Google Chrome.app',
} = {}) {
  const checks = [];
  testAlert = testAlert || readSetupState(home).testAlert || { state: 'not_sent' };
  const add = c => checks.push({ required: true, evidence: null, action: null, ...c });
  const matrixBin = q(path.join(REPO, 'bin', 'matrix'));
  const appBin = q(path.join(REPO, 'bin', 'matrix-app'));

  // ── This Mac ──
  const major = Number(process.versions.node.split('.')[0]);
  add({ id: 'computer.node', group: 'computer', label: 'Node.js', state: major >= 18 ? 'ok' : 'todo',
    message: major >= 18 ? `Node ${process.versions.node} is installed.` : 'Matrix needs a newer Node.js (18 or later).',
    action: major >= 18 ? null : cmd('Copy install command', 'brew install node') });

  const tmuxV = await run('tmux', ['-V']);
  add({ id: 'computer.tmux', group: 'computer', label: 'tmux (keeps your sessions running)', state: tmuxV ? 'ok' : 'todo',
    message: tmuxV ? `${tmuxV} is installed.` : 'Install the tool that keeps your Claude and Codex sessions running.',
    action: tmuxV ? null : cmd('Copy install command', 'brew install tmux') });

  add({ id: 'computer.server', group: 'computer', label: 'Matrix is running', state: serverUp ? 'ok' : 'todo',
    message: serverUp ? `Matrix is answering on port ${port}.` : 'Matrix is not running on this Mac.',
    action: serverUp ? null : cmd('Copy start command', `${appBin} start`) });

  // ── Claude / Codex ──
  const claudeV = await run('claude', ['--version']);
  const codexV = await run('codex', ['--version']);
  add({ id: 'provider.any', group: 'provider', label: 'Claude Code or Codex installed', state: claudeV || codexV ? 'ok' : 'todo',
    message: claudeV || codexV ? [claudeV && 'Claude Code', codexV && 'Codex'].filter(Boolean).join(' and ') + ' found.' : 'Install Claude Code or Codex (either one is enough).',
    action: claudeV || codexV ? null : cmd('Copy Claude Code install command', 'npm install -g @anthropic-ai/claude-code') });
  if (claudeV) {
    const st = await run('claude', ['auth', 'status']);
    let loggedIn = false; try { loggedIn = JSON.parse(st).loggedIn === true; } catch { /* unverifiable */ }
    add({ id: 'provider.claude.signin', group: 'provider', label: 'Claude is signed in', state: loggedIn ? 'ok' : 'todo',
      message: loggedIn ? 'Claude is signed in.' : 'Claude could not confirm you are signed in. Open Claude once and sign in.', action: loggedIn ? null : cmd('Copy sign-in command', 'claude') });
    const wired = hooksWired(readText(claudeSettings), ['Notification', 'Stop']);
    add({ id: 'alerts.claude', group: 'provider', label: 'Claude alerts connected', state: wired ? 'ok' : 'todo',
      message: wired ? 'Claude will tell Matrix when it needs you.' : 'Claude is not yet set to tell Matrix when it needs you.',
      action: wired ? null : cmd('Copy fix command', `node ${q(path.join(REPO, 'scripts', 'matrix-claude-hook-install.js'))}`) });
  }
  if (codexV) {
    const st = await run('codex', ['login', 'status']);
    // Exit code 0 means signed in (the words go to stderr); an explicit "not logged in" is never signed in.
    const ok = st !== null && !/not logged in/i.test(st);
    add({ id: 'provider.codex.signin', group: 'provider', label: 'Codex is signed in', state: ok ? 'ok' : 'todo',
      message: ok ? 'Codex is signed in.' : 'Codex could not confirm you are signed in.', action: ok ? null : cmd('Copy sign-in command', 'codex login') });
    const wired = hooksWired(readText(codexHooks), ['Stop']);
    add({ id: 'alerts.codex', group: 'provider', label: 'Codex alerts connected', state: wired ? 'ok' : 'todo',
      message: wired ? 'Codex will tell Matrix when it needs you.' : 'Codex is not yet set to tell Matrix when it needs you. Approve the hook the first time Codex asks.',
      action: wired ? null : cmd('Copy fix command', `node ${q(path.join(REPO, 'scripts', 'matrix-codex-hook-install.js'))}`) });
  }

  // ── Phone ──
  let tsBin = null;
  for (const b of ['tailscale', TS_APP]) { if (await run(b, ['version'])) { tsBin = b; break; } }
  let tsState = null, dns = null, certReady = false;
  if (tsBin) {
    try { const j = JSON.parse(await run(tsBin, ['status', '--json'])); tsState = j.BackendState; dns = j.Self && String(j.Self.DNSName || '').replace(/\.$/, ''); certReady = Array.isArray(j.CertDomains) && j.CertDomains.includes(dns); } catch { /* unverifiable */ }
  }
  add({ id: 'phone.tailscale', group: 'phone', label: 'Tailscale is running on this Mac', state: tsState === 'Running' ? 'ok' : 'todo',
    message: !tsBin ? 'Tailscale is not installed. It links your phone to this Mac privately.' : tsState === 'Running' ? 'Tailscale is signed in and running.' : 'Open the Tailscale app and sign in.',
    action: !tsBin ? cmd('Copy install command', 'brew install --cask tailscale-app') : tsState === 'Running' ? null : cmd('Copy open command', 'open -a Tailscale') });

  // Published means: https://<this Mac's name>/ (port 443, root path) proxies to Matrix on this port, and it is
  // not exposed to the public internet (Funnel).
  let published = false, funnel = false;
  if (tsBin && tsState === 'Running' && dns) {
    const raw = await run(tsBin, ['serve', 'status', '--json']);
    try {
      const j = JSON.parse(raw);
      const proxy = j.Web && j.Web[`${dns}:443`] && j.Web[`${dns}:443`].Handlers && j.Web[`${dns}:443`].Handlers['/'] && j.Web[`${dns}:443`].Handlers['/'].Proxy;
      published = proxy === `http://127.0.0.1:${port}` || proxy === `http://localhost:${port}`;
      funnel = !!(j.AllowFunnel && j.AllowFunnel[`${dns}:443`]);
    } catch { /* unverifiable: stays todo */ }
  }
  if (funnel) published = false;
  add({ id: 'phone.published', group: 'phone', label: 'Matrix is published to your phone', state: published ? 'ok' : 'todo',
    message: funnel ? 'Matrix is exposed to the PUBLIC internet (Funnel). Turn that off, then publish it privately.' : published ? 'Matrix is published on your private Tailscale network.' : 'Publish Matrix so your phone can reach it. This also prints a pairing code.',
    action: published ? null : funnel ? cmd('Copy command to turn Funnel off', 'tailscale funnel reset') : cmd('Copy command', `${matrixBin} phone`) });

  // A Mac often cannot connect to its own tailnet name, so a failed self-test alone is not proof of a problem when
  // Tailscale reports an HTTPS certificate for the name. The real proof is a phone pairing through the address.
  let probed = false;
  if (published && dns) probed = await probeHttps(dns);
  const reachable = probed || (published && certReady);
  add({ id: 'phone.https', group: 'phone', label: 'The phone address works', state: reachable ? 'ok' : 'todo', evidence: dns ? { url: `https://${dns}/`, selfTest: probed } : null,
    message: reachable ? `Your phone address is https://${dns}/${probed ? '' : ' (this Mac cannot open its own address, so the pairing step below is the real test)'}` : published ? 'The address did not answer. In the Tailscale admin console (DNS page) turn on HTTPS Certificates, then re-run the checks.' : 'Available once Matrix is published.',
    action: reachable || !published ? null : { kind: 'link', label: 'Open Tailscale DNS settings', url: 'https://login.tailscale.com/admin/dns' } });

  const devices = readJson(path.join(home, 'devices.json'), []);
  add({ id: 'phone.paired', group: 'phone', label: 'A phone or computer is paired', state: devices.length ? 'ok' : 'todo',
    message: devices.length ? `${devices.length} device(s) paired.` : 'Pair your phone: open the phone address, then enter a code from the Mac.',
    action: devices.length ? null : cmd('Copy pairing command', `${matrixBin} pair`) });

  add({ id: 'phone.push', group: 'phone', label: 'Phone alerts are switched on', state: subscriptionCount > 0 ? 'ok' : 'todo',
    message: subscriptionCount > 0 ? 'A phone is subscribed to alerts.' : 'On the phone: add Matrix to the Home Screen, open it from there, and tap Enable notifications on the Setup page.',
    action: subscriptionCount > 0 ? null : how('Show steps', 'In Safari tap Share, then Add to Home Screen. Open Matrix from the Home Screen, go to Setup, and tap Enable notifications.') });

  const got = !!testAlert && testAlert.state === 'confirmed' && subscriptionCount > 0;
  add({ id: 'phone.testalert', group: 'phone', label: 'A test alert reached the phone', state: got ? 'ok' : 'todo',
    message: got ? 'You confirmed the test alert arrived.' : testAlert && testAlert.state === 'sent' ? 'Sent. Lock the phone and look for "Matrix setup test", then tap I received it.' : 'Send a test alert once notifications are on.',
    action: got ? null : { kind: 'button', label: 'Send a test alert', button: 'test-alert' } });

  // ── Chrome ──
  const chromeInstalled = fs.existsSync(chromeApp);
  let connected = false;
  const browserBin = path.join(REPO, 'scripts', 'matrix-browser');
  const st = await run(process.execPath, [browserBin, 'status', '--home', home]);
  if (st) connected = /^browser connected: (?!none)/m.test(st);
  add({ id: 'browser.chrome', group: 'browser', label: 'Chrome is installed', state: chromeInstalled ? 'ok' : 'todo', required: false,
    message: chromeInstalled ? 'Chrome found.' : 'Chrome is only needed for the browser link. Install it from google.com/chrome.',
    action: chromeInstalled ? null : { kind: 'link', label: 'Get Chrome', url: 'https://www.google.com/chrome/' } });
  add({ id: 'browser.connected', group: 'browser', label: 'Chrome is linked to Matrix', state: connected ? 'ok' : 'todo', required: false,
    message: connected ? 'Chrome is linked: choosing a session brings its window forward.' : 'Optional, one extra step. Run the command. Then in Chrome open chrome://extensions, switch on Developer mode, click Load unpacked, and choose the folder browser/matrix-focus inside the Matrix folder (the command prints its full path).',
    action: connected ? null : cmd('Copy command', `${matrixBin} browser-setup`) });

  // ── Build controller (optional) ──
  const bcBundled = path.join(home, 'build-controller', 'venv', 'bin', 'buildctl');
  const bcPersonal = path.join(homeDir, '.local', 'bin', 'buildctl');
  const bcBin = process.env.MATRIX_BUILDCTL || (fs.existsSync(bcPersonal) ? bcPersonal : fs.existsSync(bcBundled) ? bcBundled : null);
  const bcDoctor = bcBin ? await run(bcBin, ['doctor']) : null;   // null on any failing check; the static checks only
  add({ id: 'build.controller', group: 'build', label: 'Build controller is ready', required: false,
    state: bcDoctor ? 'ok' : 'todo',
    message: bcDoctor ? 'Installed and its checks pass. To confirm your accounts can use the models, run buildctl doctor --live-smoke.'
      : bcBin ? 'Installed, but a check fails (usually Claude or Codex is not signed in). Run the command to see which.'
        : 'Optional. It needs both Claude Code and Codex. Run ./install.sh in the Matrix folder again and answer yes to the build controller.',
    action: bcDoctor ? null : bcBin ? cmd('Copy command', `${q(bcBin)} doctor`) : how('Show steps', 'In Terminal, go to the Matrix folder and run ./install.sh again. Answer yes when it asks about the build controller.') });

  const req = checks.filter(c => c.required);
  return {
    version: 1,
    checkedAt: new Date().toISOString(),
    complete: req.every(c => c.state === 'ok'),
    summary: { required: req.length, ok: req.filter(c => c.state === 'ok').length, todo: req.filter(c => c.state !== 'ok').length },
    phoneUrl: dns && published ? `https://${dns}/` : null,
    checks,
  };
}

// A remote device (the phone) gets the plan, not the Mac's paths: commands become "run this on the Mac".
function redactForRemote(status) {
  return {
    ...status,
    checks: status.checks.map(c => (c.action && c.action.kind === 'command'
      ? { ...c, action: { kind: 'instructions', label: 'Do this on the Mac', text: 'Open Matrix on the Mac and go to Setup. This step needs a command run there.' } } : c)),
  };
}

module.exports = { portFromHome, collect, redactForRemote, hooksWired, readSetupState, writeSetupState, q };
