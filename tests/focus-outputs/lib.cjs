'use strict';
// Shared harness for tests/focus-outputs/acceptance.cjs.
//
// Real: the production visual stack on a loopback port (composed like server.js through
// tests/visual-registry/harness.cjs, real isolated tmux, real store/auth/collector), the real
// laptop helper process (scripts/matrix-companion), the shipped companion shell and desktop script
// driven by a real Chromium (Playwright), and the installed hook commands executed as child
// processes. Simulated, and named as such: ONLY the native executor behind the one Open / Show in
// Finder action (`native`, recorded and scripted - acceptance never opens a real user app) and the
// browser-level stalls a case installs on purpose. Everything uses synthetic files and loopback
// ports; no production config, account or network is read or touched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const H = require(path.join(ROOT, 'tests', 'visual-registry', 'harness.cjs'));
const COMPANION = path.join(ROOT, 'scripts', 'matrix-companion');
const SETUP = path.join(ROOT, 'scripts', 'matrix-visual-setup');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- recorder: every sub-condition counts; a case passes only if all of them do ----------------------
function recorder(id) {
  const subs = [];
  const add = (name, pass, detail) => { subs.push({ name, pass: !!pass, detail: pass ? undefined : String(detail === undefined ? '' : detail).slice(0, 400) }); return !!pass; };
  return {
    id, subs,
    ok: add,
    eq(name, actual, expected) { return add(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`); },
    result() {
      const failed = subs.filter(s => !s.pass);
      return { status: subs.length > 0 && failed.length === 0 ? 'passed' : 'failed',
        detail: failed.length ? `${failed.length}/${subs.length} failed: ${failed.slice(0, 6).map(f => `${f.name} [${f.detail}]`).join('; ')}` : `${subs.length}/${subs.length} sub-conditions passed`, subs };
    },
  };
}

// ---- cleanup ledger (runs on failure and on signals) -------------------------------------------------
const cleanups = [];
function onCleanup(fn) { cleanups.push(fn); }
async function cleanupAll() {
  while (cleanups.length) { const fn = cleanups.pop(); try { await fn(); } catch { /* best effort */ } }
  await H.cleanupAll().catch(() => {});
}

// ---- no request may leave loopback --------------------------------------------------------------------
// Enforced, not just recorded: net-guard.cjs refuses non-loopback sockets in this process and every Node child
// (it is preloaded through NODE_OPTIONS, set up by acceptance.cjs before anything starts); Chromium traffic is
// refused by guardedContext() below. Every attempt lands in $FO_NET_LOG, which the runner fails a case on.
const NET_GUARD = path.join(__dirname, 'net-guard.cjs');
const LOOPBACK_URL = /^(https?|wss?):\/\/(127(\.\d{1,3}){3}|localhost|\[::1\]|[^/:]*\.localhost)(:\d+)?(\/|$)/i;
function installNetGuard(logFile) {
  process.env.FO_NET_LOG = logFile;
  const opt = `--require ${NET_GUARD}`;
  process.env.NODE_OPTIONS = `${(process.env.NODE_OPTIONS || '').replace(opt, '').trim()} ${opt}`.trim();
  require(NET_GUARD);
  if (!require(NET_GUARD).isInstalled()) throw new Error('net guard did not install');
}
function netHits() { const f = process.env.FO_NET_LOG; return f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []; }
// A browser context whose every non-loopback request is logged and aborted before any network I/O.
// Cases that expect one deliberate external navigation register their own (later, so earlier-matching) route.
async function guardedContext(b, opts) {
  const ctx = await b.newContext(opts);
  await ctx.route(url => !LOOPBACK_URL.test(url.href) && !/^(data|blob|about):/i.test(url.href), route => {
    const u = new URL(route.request().url());
    if (process.env.FO_NET_LOG) { try { fs.appendFileSync(process.env.FO_NET_LOG, `${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}\n`); } catch { /* best effort */ } }
    return route.abort('blockedbyclient');
  });
  return ctx;
}

// ---- the simulated native executor (the ONLY simulated production boundary) --------------------------
function makeNative() {
  const n = {
    calls: [], mode: 'ok', delayMs: 0,
    async exec(file, args, opts) {
      n.calls.push({ file, args: [...args], shell: opts && opts.shell, timeoutMs: opts && opts.timeoutMs });
      if (n.delayMs) await sleep(n.delayMs);
      if (n.mode === 'nonzero') return { exitCode: 1, timedOut: false, spawnError: null };
      if (n.mode === 'timeout') return { exitCode: null, timedOut: true, spawnError: null };
      if (n.mode === 'spawn') return { exitCode: null, timedOut: false, spawnError: 'ENOENT' };
      return { exitCode: 0, timedOut: false, spawnError: null };
    },
  };
  return n;
}

// ---- fixtures ----------------------------------------------------------------------------------------
function crc(buf) { return zlib.crc32(buf) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, c]);
}
// A real PNG whose four quadrants are red, green, blue and yellow.
function quadPng(size = 64) {
  const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
  const rows = [];
  for (let y = 0; y < size; y += 1) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x += 1) { const c = colors[(y >= size / 2 ? 2 : 0) + (x >= size / 2 ? 1 : 0)]; row[1 + x * 3] = c[0]; row[2 + x * 3] = c[1]; row[3 + x * 3] = c[2]; }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const QUAD = { tl: [255, 0, 0], tr: [0, 255, 0], bl: [0, 0, 255], br: [255, 255, 0] };
// A valid one-page PDF: a large known title (baseline 92 pt below the top) and a pure-green rectangle spanning
// x 50-250, y 400-500 (792 pt page, 612 wide) - a generic icon cannot reproduce that geometry and colour.
function titlePdf(title) {
  const objs = [];
  const content = `0 0.6 0 rg 50 400 200 100 re f 0 g BT /F1 44 Tf 30 700 Td (${title}) Tj ET`;
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>');
  objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const htmlDoc = (title, extra = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{margin:0;background:#fff;font:48px sans-serif}#blk{background:#ff00ff;height:200px}</style></head><body><h1 id="t">${title}</h1><div id="blk">BLOCK</div>${extra}</body></html>`;

// Decodes an 8-bit non-interlaced PNG (what Chromium screenshots are) -> {width,height,at(x,y)=[r,g,b,a]}.
function decodePng(buf) {
  let off = 8; let w = 0; let h = 0; let ct = 0; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('latin1', off + 4, off + 8); const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported png'); }
    if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : (() => { throw new Error('unsupported png colour type'); })();
  const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = w * bpp; const out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y += 1) {
    const f = raw[y * (stride + 1)]; const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0; const b = y > 0 ? out[(y - 1) * stride + x] : 0; const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp] : 0;
      let v = src[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      out[y * stride + x] = v & 255;
    }
  }
  return { width: w, height: h, at: (x, y) => [out[y * stride + x * bpp], out[y * stride + x * bpp + 1], out[y * stride + x * bpp + 2], bpp === 4 ? out[y * stride + x * bpp + 3] : 255] };
}
const near = (c, want, tol = 40) => Math.abs(c[0] - want[0]) <= tol && Math.abs(c[1] - want[1]) <= tol && Math.abs(c[2] - want[2]) <= tol;
// count of pixels in the decoded image satisfying pred
function countPixels(img, pred) { let n = 0; for (let y = 0; y < img.height; y += 1) for (let x = 0; x < img.width; x += 1) if (pred(img.at(x, y))) n += 1; return n; }

// ---- a world: Matrix visual stack + helper + native fake ----------------------------------------------
async function makeWorld({ tag, projects = 1, hostPlatform } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fo-${tag}-`)));
  const roots = [];
  for (let i = 0; i < projects; i += 1) { const d = path.join(base, `proj${i}`); fs.mkdirSync(d); roots.push(d); }
  const fakeHome = path.join(base, 'fake-home'); fs.mkdirSync(fakeHome);
  const native = makeNative();
  const env = await H.makeEnv({ tag, roots });
  await env.restart({ hostExec: (f, a, o) => native.exec(f, a, o), ...(hostPlatform ? { hostPlatform } : {}) });
  const w = { base, roots, proj: roots[0], fakeHome, env, native, children: [], helper: null };
  onCleanup(async () => { for (const c of w.children) { try { c.kill('SIGKILL'); } catch { /* gone */ } } await env.close().catch(() => {}); fs.rmSync(base, { recursive: true, force: true }); });

  w.session = (name, cwd = roots[0]) => env.newSession(name, cwd);
  w.incarnation = async name => (await env.registry.snapshot({ fresh: true })).sessions.find(s => s.name === name).incarnation;
  w.paneEvidence = async name => {
    const sess = (await env.registry.snapshot({ fresh: true })).sessions.find(s => s.name === name);
    const info = env.tmux('display-message', '-p', '-t', `=${name}:`, '#{pid}|#{session_id}|#{session_created}').trim().split('|');
    return { socketPath: env.sock, serverPid: Number(info[0]), serverBirth: H.birthOf(Number(info[0])), sessionId: info[1], sessionCreated: Number(info[2]), incarnation: sess.incarnation };
  };
  w.token = (perms = ['visual:read', 'visual:write', 'visual:produce'], projectsScope = '*') => env.pair(perms, projectsScope);
  w.api = (method, route, token, body, headers) => env.req(method, route, { token, body, headers });
  w.companion = async (token, inc) => (await env.req('POST', `/companion?incarnation=${inc}`, { token, body: { presentation: {} } })).json;
  w.write = (name, data, dir = roots[0]) => { const p = path.join(dir, name); fs.writeFileSync(p, data); return p; };
  w.register = async (token, name, file, { visibility, id } = {}) => {
    const ev = await w.paneEvidence(name);
    return env.req('POST', '/outputs', { token, body: { evidence: { socketPath: ev.socketPath, serverPid: ev.serverPid, serverBirth: ev.serverBirth, sessionId: ev.sessionId, sessionCreated: ev.sessionCreated },
      event: { id: id || `fo-${Math.random().toString(16).slice(2, 10)}`, source: 'write' }, locator: { type: 'file', path: file }, ...(visibility ? { visibility } : {}) } });
  };

  // helper: pair + start the real process
  w.startHelper = async (perms = ['visual:read', 'visual:write']) => {
    const { code } = H.issueCode(path.join(env.home, 'visual'), { perms });
    const cfg = path.join(base, 'helper', 'companion.json');
    const pair = await runNode(COMPANION, ['pair', '--endpoint', env.origin, '--code', code, '--config', cfg, '--allow-loopback'], { env: { HOME: fakeHome } });
    if (pair.code !== 0) throw new Error(`helper pair failed: ${pair.stderr}`);
    const child = spawn(process.execPath, [COMPANION, 'start', '--config', cfg, '--json'], { env: { ...process.env, HOME: fakeHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    w.children.push(child);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    const info = await H.waitFor(() => { for (const line of out.split('\n')) { try { const j = JSON.parse(line); if (j.shellOrigin) return j; } catch { /* partial */ } } return false; }, { timeoutMs: 20000, what: 'helper start' });
    w.helper = { child, cfg, pid: child.pid, port: info.port, shellOrigin: info.shellOrigin, shellHost: new URL(info.shellOrigin).host, capabilityId: JSON.parse(fs.readFileSync(cfg, 'utf8')).capabilityId };
    return w.helper;
  };
  return w;
}

function runNode(script, args, { env = {}, input, cwd = ROOT, timeoutMs = 30000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? undefined : input);
  });
}

// ---- real Chromium + the shipped desktop script ------------------------------------------------------
function loadPlaywright() {
  for (const base of [path.join(ROOT, 'tests', 'acceptance'), ROOT]) { try { return require(require.resolve('playwright', { paths: [base] })); } catch { /* next */ } }
  return require(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'playwright'));
}
let sharedBrowser = null;
async function browser() {
  if (!sharedBrowser) { sharedBrowser = await loadPlaywright().chromium.launch(); onCleanup(async () => { await sharedBrowser.close(); sharedBrowser = null; }); }
  return sharedBrowser;
}

async function startDesktop(shellOrigin) {
  const js = fs.readFileSync(path.join(ROOT, 'server/public/desktop-companion.js'));
  const page = `<!doctype html><title>desk</title><button id="companion-open"></button>
<script src="/desktop-companion.js"></script><script>window.pick=(s)=>MatrixCompanion.onSelect(s,'proj');</script>`;
  const server = http.createServer((q, s) => {
    if (q.url === '/api/companion/config') { s.writeHead(200, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ enabled: true, shellOrigin })); }
    if (q.url === '/desktop-companion.js') { s.writeHead(200, { 'content-type': 'text/javascript' }); return s.end(js); }
    s.writeHead(200, { 'content-type': 'text/html' }); return s.end(page);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  onCleanup(() => new Promise(res => { server.closeAllConnections && server.closeAllConnections(); server.close(res); }));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

// Opens the shipped companion shell for `sessionName` and returns the page. Later `select()` calls
// re-target the SAME window, exactly as the desktop does.
async function openShell(w, sessionName, { viewport = { width: 1280, height: 800 } } = {}) {
  const b = await browser();
  const ctx = await guardedContext(b, { viewport });
  onCleanup(() => ctx.close());
  const desk = await startDesktop(w.helper.shellOrigin);
  const dpage = await ctx.newPage();
  await dpage.goto(desk.url);
  const popupP = ctx.waitForEvent('page');
  await dpage.evaluate(s => window.pick(s), sessionName);
  const shell = await popupP;
  await shell.setViewportSize(viewport).catch(() => {});
  await shell.waitForSelector('#companion', { timeout: 20000 });
  if (process.env.FO_DEBUG) { shell.on('console', m => process.stderr.write(`[console] ${m.text()}\n`)); shell.on('response', q => { if (q.status() >= 400 || /thumb-pdf|vendor/.test(q.url())) process.stderr.write(`[resp] ${q.status()} ${q.url()}\n`); }); shell.on('pageerror', e => process.stderr.write(`[pageerror] ${e.message}\n`)); shell.on('requestfailed', q => process.stderr.write(`[reqfailed] ${q.url()} ${q.failure() && q.failure().errorText}\n`)); }
  const api = { ctx, desk: dpage, shell, requests: [], responses: [], failed: [], select: async name => { await dpage.evaluate(s => window.pick(s), name); } };
  shell.on('request', rq => { if (rq.url().includes('/__vc/api/')) api.requests.push({ route: new URL(rq.url()).pathname.replace('/__vc/api/', ''), body: rq.postData() || '', at: Date.now() }); });
  shell.on('response', q => { if (q.url().includes('/__vc/api/')) api.responses.push({ route: new URL(q.url()).pathname.replace('/__vc/api/', ''), status: q.status() }); });
  shell.on('requestfailed', q => { if (q.url().includes('/__vc/api/')) api.failed.push({ route: new URL(q.url()).pathname.replace('/__vc/api/', ''), error: q.failure() && q.failure().errorText }); });
  return api;
}

async function waitShell(shell, fn, arg, timeout = 20000) { return shell.waitForFunction(fn, arg, { timeout }); }

module.exports = { ROOT, H, COMPANION, SETUP, sleep, recorder, cleanupAll, onCleanup, installNetGuard, netHits, guardedContext, makeNative, quadPng, QUAD, titlePdf, htmlDoc, decodePng, near, countPixels, makeWorld, runNode, loadPlaywright, browser, startDesktop, openShell, waitShell };
