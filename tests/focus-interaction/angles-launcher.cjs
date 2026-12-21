'use strict';
// Starts the REAL angles-to-ads-live "live window" server (scripts/live/server.ts, `npm run live`) so it can run as a
// verified pane descendant, without touching that repository:
//   * the server reads/writes under process.cwd() (public/generated/live) and $HOME (hidden.json), so it is run from a
//     scratch directory whose every entry except public/ is a symlink to the checkout (read-only use), with a scratch HOME;
//   * public/generated/masters is seeded with two synthetic renders (PNG + record) so the strip, switch buttons, stages
//     and the "Copy full prompt" control have something to act on;
//   * .env.local is deliberately NOT linked: the server gets no credentials, so /api/ask|run|save-drive can do nothing real.
// usage: node angles-launcher.cjs <portFile> <checkout> <scratchDir>        (writes "<port> <pid>" once it serves /)
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');
const [portFile, checkout, scratch] = process.argv.slice(2);

function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function up(port) { return new Promise(res => { const r = http.get({ host: '127.0.0.1', port, path: '/api/history', timeout: 1500 }, x => { x.resume(); res(x.statusCode === 200); }); r.on('error', () => res(false)); r.on('timeout', () => { r.destroy(); res(false); }); }); }

(async () => {
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(path.join(scratch, 'home'), { recursive: true });
  fs.mkdirSync(path.join(scratch, 'public', 'generated', 'masters'), { recursive: true });
  for (const e of fs.readdirSync(checkout)) {
    if (['public', '.git', '.next', 'out', '.env.local', '.env', '.claude'].includes(e) || e.startsWith('.env')) continue;
    fs.symlinkSync(path.join(checkout, e), path.join(scratch, e));
  }
  const { quadPng } = require(path.join(__dirname, '..', 'focus-outputs', 'lib.cjs'));
  for (const [i, name] of [[1, 'alpha'], [2, 'bravo']]) {
    const stem = `17000000001${i}0_${name}`;
    fs.writeFileSync(path.join(scratch, 'public/generated/masters', `${stem}.png`), quadPng(64));
    fs.writeFileSync(path.join(scratch, 'public/generated/masters', `${stem}.json`), JSON.stringify({ prompt: `HEADLINE: ${name} headline\nSCENE: a table with ${name}\n`, brand_ref: '', created_at: 1700000000000 + i }));
  }
  const port = await freePort();
  const child = spawn(path.join(checkout, 'node_modules', '.bin', 'tsx'), ['scripts/live/server.ts'], {
    cwd: scratch, stdio: ['ignore', 'ignore', 'ignore'],
    env: { PATH: process.env.PATH, HOME: path.join(scratch, 'home'), LIVE_PORT: String(port), LIVE_APP_URL: 'http://127.0.0.1:9' },
  });
  const stop = () => { try { child.kill('SIGTERM'); } catch { /* gone */ } process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop); process.on('SIGHUP', () => {});
  child.on('exit', () => process.exit(1));
  for (let i = 0; i < 300; i += 1) { if (await up(port)) break; await new Promise(r => setTimeout(r, 200)); }
  // the listener is a descendant of this wrapper (tsx -> node); report the port once it really serves
  const pid = await new Promise(r => require('child_process').execFile('lsof', ['-tiTCP:' + port, '-sTCP:LISTEN', '-nP'], (e, out) => r((out || '').split('\n')[0] || String(child.pid))));
  fs.writeFileSync(`${portFile}.tmp`, `${port} ${pid}`); fs.renameSync(`${portFile}.tmp`, portFile);
})().catch(e => { process.stderr.write(String(e && e.stack)); process.exit(1); });
