// Harness for the text apps system tests. It starts PRODUCTION code — the
// express mount and router, the Mac Messages reader and sender, the web
// fetcher, the Go gateway and the Go tablet client — and replaces only the
// outside world: the Messages database (generated files), osascript (a
// recorder), DNS and TCP dialling (a table of local fixture servers), the
// e-ink panel (the client's capture backend) and the tablet's ssh/scp.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

export function createLib({ candidate, artifacts }) {
  const require = createRequire(path.join(candidate, 'package.json'));
  const procs = [];
  const closers = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-'));
  let hostBinPath = null;
  const tmp = (name) => fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(fn, ms, what) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
      await wait(25);
    }
  }
  const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
  const save = (name, data) => { const f = path.join(artifacts, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 1)); return f; };

  function build(target, env = {}) {
    const r = spawnSync(path.join(candidate, 'scripts', 'rm2-build'), [target], { encoding: 'utf8', env: { ...process.env, ...env } });
    if (r.status !== 0) throw new Error(`rm2-build ${target} failed: ${r.stderr}`);
    return r.stdout.trim().split('\n').pop();
  }
  function hostBin() { return hostBinPath || (hostBinPath = build('host')); }

  function makeCert(names) {
    const dir = tmp('cert');
    const list = [].concat(names);
    const san = list.map((n) => (net.isIP(n) ? `IP:${n}` : `DNS:${n}`)).join(',');
    const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${list[0]}`, '-addext', `subjectAltName=${san}`, '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`openssl: ${r.stderr}`);
    const pem = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
    return { dir, cert: path.join(dir, 'cert.pem'), key: path.join(dir, 'key.pem'), pem, keyPem: fs.readFileSync(path.join(dir, 'key.pem'), 'utf8'), name: list[0], pin: sha256(new crypto.X509Certificate(pem).raw) };
  }

  // ---- the Mac: production mount, router and TLS listener, in this process -------------------
  const tmuxDouble = (() => {
    const dir = tmp('tmux');
    const calls = path.join(dir, 'calls.log');
    const file = path.join(dir, 'tmux');
    // The tmux boundary: records every call and says there is no tmux server (zero sessions).
    fs.writeFileSync(file, `#!/bin/sh\necho "$@" >> "${calls}"\necho "no server running on /tmp/fake" >&2\nexit 1\n`, { mode: 0o755 });
    return { file, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : []) };
  })();

  async function startMac({ providers, configured = true, home = tmp('home'), bindAll = false, config = null, tmux = tmuxDouble.file } = {}) {
    const tls = spawnSync(process.execPath, [path.join(candidate, 'scripts', 'matrix-eink'), 'setup-tls', '--json'], { env: { ...process.env, MATRIX_HOME: home }, encoding: 'utf8' });
    if (tls.status !== 0) throw new Error(`setup-tls failed: ${tls.stderr}`);
    const pin = JSON.parse(tls.stdout);
    process.env.MATRIX_TMUX = tmux;
    const express = require('express');
    const eink = require(path.join(candidate, 'server/lib/eink'));
    const { createStore } = require(path.join(candidate, 'server/lib/eink/store'));
    const { createAuth } = require(path.join(candidate, 'server/lib/eink/auth'));
    const textapps = require(path.join(candidate, 'server/lib/textapps'));
    const auth = createAuth({ store: createStore({ dir: path.join(home, 'eink') }) });
    if (config) { fs.mkdirSync(path.join(home, 'textapps'), { recursive: true }); fs.writeFileSync(path.join(home, 'textapps', 'config.json'), JSON.stringify(config)); }
    const apps = configured && providers ? textapps.build({ home, auth, providers }) : textapps.build({ home, auth });
    const app = express();
    const mounted = eink.mount(app, { home, webpush: { sendNotification() {} }, textapps: apps, pollMs: 3600000, heartbeatMs: 2000 });
    const main = app.listen(0, bindAll ? '0.0.0.0' : '127.0.0.1');
    await new Promise((r) => main.once('listening', r));
    const tlsPort = await freePort();
    const lan = eink.listenTls({ router: mounted.router, home, port: tlsPort, bind: '127.0.0.1' });
    if (!lan.started) throw new Error(`TLS listener: ${lan.reason}`);
    await new Promise((r) => lan.server.once('listening', r));
    const sockets = new Set();
    const seen = { tls: [] }; // every request that reached the Mac's TLS listener (method + path)
    const watch = (srv) => srv.on('request', (req) => seen.tls.push(`${req.method} ${req.url}`));
    watch(lan.server);
    for (const s of [main, lan.server]) s.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
    const mac = {
      home, pin, port: main.address().port, tlsPort, apps, auth, tmuxCalls: tmuxDouble.calls, seen,
      base: `http://127.0.0.1:${main.address().port}/api/eink/v1`,
      token: (scope, o) => auth.issueToken(scope, o).token,
      issue: (scope, o) => auth.issueToken(scope, o),
      endpoint: (name = 'home-lan') => ({ name, url: `https://127.0.0.1:${tlsPort}`, cert_pem: pin.cert_pem, server_name: pin.server_name, pin_sha256: pin.pin_sha256 }),
      // Drops every connection and stops listening, like a Mac that fell asleep.
      async stop() { for (const c of sockets) c.destroy(); await Promise.all([new Promise((r) => main.close(r)), new Promise((r) => lan.server.close(r))]); await mounted.close(); },
      // Stops answering on the TLS listener only; restart() brings the same address back.
      async sleep() { for (const c of sockets) c.destroy(); await new Promise((r) => lan.server.close(r)); },
      async wake() { const l2 = eink.listenTls({ router: mounted.router, home, port: tlsPort, bind: '127.0.0.1' }); if (!l2.started) throw new Error(l2.reason); lan.server = l2.server; watch(l2.server); l2.server.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); }); await new Promise((r) => l2.server.once('listening', r)); },
    };
    closers.push(() => mac.stop().catch(() => {}));
    return mac;
  }

  // One HTTPS/HTTP request with full control over headers; never follows redirects.
  function request(url, { method = 'POST', token, body, headers = {}, ca, servername, raw } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      const payload = raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body));
      const req = mod.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false, ca, servername, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, text, data, headers: res.headers }); });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  const call = (ep, route, body, o = {}) => request(`${ep.url}/api/eink/v1/apps${route}`, { body, ca: ep.cert_pem, servername: ep.server_name, ...o });

  // ---- the travel gateway: the production Go binary ------------------------------------------
  async function startGateway(mac, cert, { port, upstreamPort, tokenSha, upstreamCa } = {}) {
    port = port || await freePort();
    const ca = path.join(tmp('upca'), 'up.pem');
    fs.writeFileSync(ca, upstreamCa || mac.pin.cert_pem);
    const args = ['gateway', '--listen', `127.0.0.1:${port}`, '--upstream', `https://127.0.0.1:${upstreamPort || mac.tlsPort}`, '--upstream-ca', ca, '--upstream-name', mac.pin.server_name, '--cert', cert.cert, '--key', cert.key];
    if (tokenSha) args.push('--token-sha256', tokenSha);
    const proc = spawn(hostBin(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(proc);
    const g = { proc, port, stderr: '', endpoint: (name = 'travel-gateway') => ({ name, url: `https://127.0.0.1:${port}`, cert_pem: cert.pem, server_name: cert.name, pin_sha256: cert.pin }) };
    proc.stderr.on('data', (d) => { g.stderr += d; });
    g.stop = async () => { if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGKILL'); await new Promise((r) => proc.once('exit', r)); } };
    await until(() => /listening/.test(g.stderr) || proc.exitCode !== null, 8000, 'the gateway to listen');
    if (proc.exitCode !== null) throw new Error(`gateway exited: ${g.stderr}`);
    await until(() => new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); }), 5000, 'the gateway port');
    return g;
  }

  // ---- the tablet: the production client with the capture panel ------------------------------
  function deviceRoot() {
    const root = tmp('rmroot');
    const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
    w('sys/devices/soc0/machine', 'reMarkable 2.0\n');
    w('etc/os-release', 'NAME="codex"\nIMG_VERSION="3.28.0.162"\n');
    w('home/root/xovi/xovi.so', 'x'); w('home/root/xovi/extensions.d/qt-resource-rebuilder.so', 'x'); w('home/root/xovi/extensions.d/appload.so', 'x');
    w('home/root/xovi/exthome/qt-resource-rebuilder/hashtab', 'x');
    return root;
  }

  async function startClient({ app, endpoints, token, stateDir = path.join(tmp('client'), 'state'), root = deviceRoot(), display = { typing_coalesce_ms: 100, clean_after_partials: 100, quiet_ms: 3000 }, bin = hostBin(), env = {}, waitReady = true }) {
    const dir = tmp('clientcfg');
    const cfg = path.join(dir, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ endpoints, token, display }), { mode: 0o600 });
    const beat = path.join(dir, 'beat');
    const args = ['run', '--backend', 'capture', '--config', cfg, '--root', root, '--state-dir', stateDir, '--heartbeat-file', beat];
    if (app) args.push('--app', app);
    const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    procs.push(proc);
    const c = { proc, dir, cfg, stateDir, beat, lines: [], refreshes: [], stderr: '', dumps: [], firstrun: null, frames: [], touches: [], released: null };
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.refresh) c.refreshes.push({ ...o.refresh, wall: Date.now() });
        if (o.dump) c.dumps.push(o.dump);
        if (o.firstrun) c.firstrun = o;
        if (o.frame) c.frames.push(o.frame);
        if ('released' in o) c.released = o.released;
      }
    });
    proc.stderr.on('data', (d) => { c.stderr += d; if (!c.startedAt && /app \w+ started/.test(c.stderr)) c.startedAt = Date.now(); });
    c.send = (o) => { if (!c.exited()) proc.stdin.write(JSON.stringify(o) + '\n'); };
    c.touch = (type, x, y, id = 0) => { c.touches.push({ type, x, y, id, wall: Date.now() }); c.send({ touch: [{ press: 0x10, release: 0x11, update: 0x12 }[type], id, x, y] }); };
    c.tapXY = (x, y, id = 0) => { c.touch('press', x, y, id); c.touch('release', x, y, id); };
    c.dump = async () => { const n = c.dumps.length; c.send({ dump: true }); await until(() => c.dumps.length > n || c.exited(), 8000, 'a client dump'); if (c.dumps.length === n) throw new Error(`client exited: ${c.stderr.slice(-400)}`); return c.dumps[c.dumps.length - 1]; };
    c.waitDump = (pred, ms, what) => until(async () => { const d = await c.dump(); return pred(d) ? d : null; }, ms, what);
    c.center = async (name) => { const d = await c.dump(); const r = d.targets[name]; if (!r) throw new Error(`no target "${name}" on screen (${d.screen}); targets: ${Object.keys(d.targets).filter((k) => !k.startsWith('key:')).join(', ')}`); return [r[0] + Math.floor(r[2] / 2), r[1] + Math.floor(r[3] / 2)]; };
    // tap: one press and one release at the centre of a named control, then wait until the client has handled it.
    c.tap = async (name) => { const [x, y] = await c.center(name); c.tapXY(x, y); return c.dump(); };
    c.has = async (name) => !!(await c.dump()).targets[name];
    // drag: one finger put down inside a region, moved by dy pixels in steps and lifted (negative dy: up the
    // screen, which brings later content into view). There are no page buttons on the tablet.
    c.drag = async (region, dy) => {
      const d = await c.dump(); const r = d.regions[region];
      if (!r) throw new Error(`no region "${region}" on screen (${d.screen})`);
      const x = r[0] + Math.floor(r[2] / 2); const y = dy < 0 ? r[1] + r[3] - 30 : r[1] + 30;
      c.touch('press', x, y);
      for (let k = 1; k <= 6; k++) { c.touch('update', x, Math.round(y + dy * k / 6)); await c.dump(); }
      c.touch('release', x, y + dy);
      return c.dump();
    };
    // type: finds each character on the keyboard, switching layers the way a person would.
    c.type = async (text) => {
      for (const ch of text) {
        const want = ch === ' ' ? 'key:space' : (ch === '\n' ? 'key:return' : `key:${ch}`);
        for (let i = 0; ; i++) {
          const d = await c.dump();
          if (d.targets[want]) break;
          if (i > 4) throw new Error(`the keyboard has no key for ${JSON.stringify(ch)} (layer ${d.keyboard})`);
          const letter = /^[a-zA-Z]$/.test(ch);
          let sw;
          if (letter && !d.targets['key:q'] && !d.targets['key:Q']) sw = 'key:layer:abc';
          else if (letter) sw = 'key:shift';
          else if (d.targets['key:q']) sw = 'key:shift'; // ! and ? are Shift + comma and full stop, as on an iPad
          else if (d.targets['key:layer:123']) sw = 'key:layer:123';
          else sw = 'key:layer:#+=';
          await c.tap(sw);
        }
        await c.tap(want);
      }
    };
    c.frame = async (name) => { const file = path.join(artifacts, 'frames', `${name}.pgm`); fs.mkdirSync(path.dirname(file), { recursive: true }); const n = c.frames.length; c.send({ frame: file }); await until(() => c.frames.length > n, 8000, 'a client frame'); writePng(file, file.replace(/\.pgm$/, '.png')); return file; };
    c.exited = () => proc.exitCode !== null || proc.signalCode !== null;
    c.stop = async () => { if (!c.exited()) { c.send({ quit: true }); await Promise.race([new Promise((r) => proc.once('exit', r)), wait(4000)]); if (!c.exited()) proc.kill('SIGKILL'); } await wait(20); };
    c.kill = async () => { if (!c.exited()) { proc.kill('SIGKILL'); await new Promise((r) => proc.once('exit', r)); } };
    if (waitReady) {
      // A state directory that already passed the first-run check goes straight to the app.
      await until(() => c.firstrun || /app \w+ started/.test(c.stderr) || c.exited(), 30000, 'the first-run screen or the app');
      if (c.exited()) throw new Error(`client exited during first run: ${c.stderr}`);
      if (!/app \w+ started/.test(c.stderr)) c.tapXY(700, 900);
      // The first-run screen ignores everything but the tap; ask for a dump only once the app itself has started.
      await until(() => /app \w+ started/.test(c.stderr) || c.exited(), 20000, 'the app to start after the first-run tap');
      if (c.exited()) throw new Error(`client exited after first run: ${c.stderr}`);
      await c.waitDump((d) => d.app, 20000, 'the app screen');
    }
    return c;
  }

  // PGM (8-bit, one byte per pixel) -> PNG, so raster evidence can be opened anywhere.
  function writePng(pgm, png) {
    const d = fs.readFileSync(pgm);
    let off = 0; const parts = [];
    while (parts.length < 4) { const nl = d.indexOf(10, off); parts.push(d.subarray(off, nl).toString()); off = nl + 1; if (parts.length === 3) break; }
    const [w, h] = parts[1].split(' ').map(Number);
    const pix = d.subarray(off);
    const rows = Buffer.alloc((w + 1) * h);
    for (let y = 0; y < h; y++) { rows[y * (w + 1)] = 0; pix.copy(rows, y * (w + 1) + 1, y * w, (y + 1) * w); }
    const chunk = (t, b) => { const len = Buffer.alloc(4); len.writeUInt32BE(b.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(t), b])) >>> 0); return Buffer.concat([len, Buffer.from(t), b, crc]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
    fs.writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
    return { w, h, pix };
  }
  const readPgm = (file) => { const d = fs.readFileSync(file); let off = 0; for (let i = 0; i < 3; i++) off = d.indexOf(10, off) + 1; return d.subarray(off); };

  function appscript(input) {
    const r = spawnSync(hostBin(), ['appscript'], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`appscript failed: ${r.stderr}`);
    return JSON.parse(r.stdout);
  }

  async function cleanup() {
    for (const p of procs.splice(0)) { if (p.exitCode === null && p.signalCode === null) { p.kill('SIGKILL'); await new Promise((r) => p.once('exit', r)); } }
    for (const c of closers.splice(0)) await c();
  }
  const destroy = () => fs.rmSync(tmpRoot, { recursive: true, force: true });
  const registerProc = (p) => procs.push(p);
  const onCleanup = (fn) => closers.push(fn);

  return { assert, fs, path, os, net, crypto, zlib, https, http, spawn, spawnSync, require, candidate, artifacts, tmp, wait, until, freePort, sha256, save, build, hostBin, makeCert, startMac, request, call, startGateway, deviceRoot, startClient, writePng, readPgm, appscript, cleanup, destroy, registerProc, onCleanup, tmuxDouble };
}
