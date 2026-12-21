'use strict';
// Shared helpers for the visual-companion spike acceptance runner. Test-only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..', '..');

// Real Playwright: the repository's pinned test package first, then the machine's global install.
let playwrightDir = null;

// Suites run their children with an isolated HOME, and Playwright finds its browser cache through
// HOME. When PLAYWRIGHT_BROWSERS_PATH is not exported, point it at the account's real cache (from
// the passwd entry, not $HOME) if one exists, so the browser is found without being reinstalled.
function ensureBrowserCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
  let home;
  try { home = os.userInfo().homedir; } catch { return; }
  const dir = process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright') : path.join(home, '.cache', 'ms-playwright');
  if (fs.existsSync(dir)) process.env.PLAYWRIGHT_BROWSERS_PATH = dir;
}

function loadPlaywright() {
  ensureBrowserCache();
  const tried = [];
  for (const base of [path.join(ROOT, 'tests', 'acceptance'), ROOT]) {
    try {
      const entry = require.resolve('playwright', { paths: [base] });
      playwrightDir = path.dirname(entry);
      return require(entry);
    } catch (e) { tried.push(base); }
  }
  let globalRoot = null;
  try { globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(); } catch { /* npm missing */ }
  if (globalRoot) {
    try { const pw = require(path.join(globalRoot, 'playwright')); playwrightDir = path.join(globalRoot, 'playwright'); return pw; } catch { tried.push(globalRoot); }
  }
  throw new Error(`a real Chromium is required: playwright not found (looked in ${tried.join(', ')})`);
}

function playwrightVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(playwrightDir, 'package.json'), 'utf8')).version; } catch { return 'unknown'; }
}

const LOOPBACK_LOOKUP = (_h, o, cb) => (o && o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));

// Raw-ish HTTP client that resolves every name to 127.0.0.1 (so *.localhost and spoofed Host
// names reach the loopback listener under test) and reports status, headers and body.
function request(url, { method = 'GET', headers = {}, body, timeoutMs = 6000, agent = false, tls = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const started = Date.now();
    const req = mod.request(u, { method, headers, agent, lookup: LOOPBACK_LOOKUP, rejectUnauthorized: !tls }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), elapsed: Date.now() - started }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body !== undefined && !headers['content-length'] && !headers['Content-Length'] && !headers['transfer-encoding']) {
      req.setHeader('Content-Length', Buffer.byteLength(body));
    }
    req.end(body);
  });
}

// Sends exact bytes and returns the raw response text (for framings browsers refuse to send).
function rawExchange(port, text, { waitMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let out = '';
    const done = () => { s.destroy(); resolve(out); };
    s.on('data', (d) => { out += d.toString('latin1'); });
    s.on('error', done);
    s.on('close', done);
    s.write(text);
    setTimeout(done, waitMs);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 5000, stepMs = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

// Every secret-shaped value is redacted from recorded evidence.
function createRedactor() {
  const secrets = new Set();
  const redact = (value) => {
    let s = typeof value === 'string' ? value : JSON.stringify(value);
    for (const secret of secrets) if (secret && secret.length >= 8) s = s.split(secret).join('[secret]');
    return s.replace(/[A-Za-z0-9_-]{43}/g, '[token]').replace(/([?&]t=)[^&\s"']+/g, '$1[ticket]');
  };
  return { add: (v) => { if (v) secrets.add(String(v)); }, redact };
}

// Assertion bookkeeping: each check records sanitized observed evidence in its detail.
function createRecorder(redactor) {
  const assertions = [];
  const evidence = {};
  // A case that hangs is a failure, not an endless wait.
  const CASE_TIMEOUT_MS = Number(process.env.VC_CASE_TIMEOUT_MS) || 180000;
  async function check(id, fn) {
    const obs = {};
    const started = Date.now();
    process.stderr.write(`[case] start ${id}\n`);
    let timer;
    try {
      await Promise.race([
        fn(obs),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`case timed out after ${CASE_TIMEOUT_MS} ms`)), CASE_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(timer));
      process.stderr.write(`[case] done ${id} ${Date.now() - started} ms\n`);
      assertions.push({ id, status: 'passed', detail: detailOf(id, obs) });
    } catch (e) {
      process.stderr.write(`[case] FAILED ${id} ${Date.now() - started} ms: ${String(e && e.message || e).slice(0, 300)}\n`);
      assertions.push({ id, status: 'failed', detail: detailOf(id, obs, String(e && e.stack || e).slice(0, 2000)) });
    }
    const { summary, ...full } = obs;
    evidence[id] = JSON.parse(redactor.redact(full));
  }
  // The assertion detail is never cut blindly. A case with a large observation sets obs.summary,
  // a bounded structured digest of everything its assertions rely on; the full observation goes to
  // the evidence file. A detail that is still too large is replaced by a pointer, not truncated.
  function detailOf(id, obs, error) {
    const observed = obs.summary !== undefined ? obs.summary : obs;
    const body = error === undefined ? { observed } : { error, observed };
    if (obs.summary !== undefined) body.full_observation = `evidence file, key "${id}"`;
    const text = redactor.redact(body);
    if (text.length <= DETAIL_LIMIT) return text;
    return redactor.redact({ ...(error === undefined ? {} : { error }), observed_keys: Object.keys(observed), full_observation: `evidence file, key "${id}"`, note: `observation larger than ${DETAIL_LIMIT} characters; not truncated here` });
  }
  return { assertions, evidence, check };
}
const DETAIL_LIMIT = 12000;

function writeArtifacts(artifact, assertions, evidenceName, evidence) {
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, JSON.stringify({ assertions }, null, 2) + '\n');
  fs.writeFileSync(path.join(path.dirname(artifact), evidenceName), JSON.stringify(evidence, null, 2) + '\n');
}

function platformInfo() {
  return { platform: process.platform, release: os.release(), arch: process.arch, node: process.version, date: new Date().toISOString() };
}

// Self-signed loopback certificate for the e-ink TLS listener under test. Written only inside the
// test's temporary MATRIX_HOME; no trust store is touched (the browser context ignores the error).
function makeLoopbackCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
}

module.exports = {
  ROOT, loadPlaywright, playwrightVersion, request, rawExchange, freePort, listen, sleep, waitFor,
  createRedactor, createRecorder, writeArtifacts, platformInfo, makeLoopbackCert, LOOPBACK_LOOKUP,
};
