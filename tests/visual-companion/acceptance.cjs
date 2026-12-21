#!/usr/bin/env node
'use strict';
// Visual companion (slice 3) acceptance suite: materializes the frozen 13-case plan
// (oracle cases.json) against the production companion projection, the Matrix render transport,
// the real laptop helper process, the real installed capture hook and the shipped companion shell.
//
//   node tests/visual-companion/acceptance.cjs --cases <cases.json> --artifact <companion.json>
//
// Writes {"assertions":[{id,status,detail}]} to --artifact, sanitized per-case observations to
// companion-evidence.json and real Chromium screenshots to screenshots/ beside it. Expected
// outcomes are written here, never read back from the implementation. Every frozen case is
// required: a missing dependency, a missing entry point or an unobservable claim FAILS. There is
// no skip path and no environment that turns a case off.
//
// Boundaries this suite keeps:
//   * Two real OS processes: the Studio Matrix server (server/server.js) and the laptop helper
//     (scripts/matrix-companion). They only ever talk through a test-owned endpoint proxy that
//     stands in for the tailnet hop, counts every request/upgrade and can hold, fail or
//     black-hole matching traffic deterministically.
//   * Real Chromium (Playwright) drives the real desktop page and the real companion shell.
//   * Isolated everything: temp MATRIX_HOME, temp HOME (every child under test gets HOME
//     explicitly, with inherited TMUX/MATRIX_* scrubbed), own tmux socket, own helper config,
//     own Claude settings fixture, ephemeral loopback ports. No global install, no production
//     config, no network beyond loopback.
//   * Suite-owned resources (the long existing regression suites) live in a separate lifetime
//     ledger from per-case resources, so per-case teardown cannot kill them or delete their
//     artifacts.
//
// ─────────────────────────────────────────────────────────────────────────────────────────────
// PRODUCTION CONTRACT UNDER TEST (slice-3 surfaces this suite drives; nothing else is mocked)
//
// Matrix, mounted under /api/visual/v1 when MATRIX_VISUAL_ENABLED=1, header-auth + Origin rules
// exactly as slice 2 (server/lib/visual/routes.js):
//   POST /companion?incarnation=<id>   body {presentation:{openedOutputIds,closedOutputIds,
//                      lastSelectedOutputId}}  -> 200 {binding, projectId, revision, identity,
//                      discovery, tabs[], tabIds[], selectedOutputId, inventory:{outputs,
//                      candidates}}.  tabIds/selectedOutputId MUST be the return of
//                      server/lib/visual/companion-selection.js#projectSession (the frozen seam).
//                      associatedOutputIds are derived server-side from stored validated evidence
//                      links; a client-supplied associatedOutputIds field is refused (422
//                      unknown_field), never honoured. Each tab carries {pinned, shared,
//                      associationSources} in addition to the slice-2 safe metadata.
//   POST /render/launch?incarnation=<id>  body {outputId, contentRevision, resource} -> 200
//                      {ticket, mode:'runtime'|'file'|'external', entry:{resource}, expiresAt}.
//                      Strict: any other field (url/port/path/target/host) -> 422 unknown_field.
//   ALL  /render/stream/:ticket/<resource...>  -> the authenticated relay channel (bodies, status
//                      codes, same-upstream redirects, SSE and WebSocket upgrades). Authority is
//                      re-checked per request: capability (incl. expiry, project scope),
//                      incarnation, file revision, runtime pid/birth, resource path.
//   GET  /api/companion/config (main app, outside the visual prefix) -> {enabled, shellOrigin}
//                      so the desktop knows the one configured helper shell origin.
//
// Laptop helper — scripts/matrix-companion (its own process, numeric loopback bind only):
//   pair  --endpoint <url> --code <code> --config <file> [--allow-loopback]
//   check-endpoint --endpoint <url> [--allow-loopback] --json  -> {ok, kind:'tailnet'|'loopback'|
//                      'refused', reason}. Pure validation: performs NO network I/O, so endpoint
//                      policy is testable without leaving loopback.
//   start --config <file> [--port <n>] --json   -> one JSON line {shellUrl, shellOrigin, port, pid}
//   status --config <file> --json  |  stop --config <file>
//   Shell on its own exact *.localhost host; each output on a unique *.localhost host (slice-1
//   isolation). Local API under /__vc/api/ requires exact Origin, exact Host, the HttpOnly local
//   session cookie and X-VC-Local: 1; bodies are bounded (<=64 KiB). The 0600 config holds
//   {endpoint, token, capabilityId, ...}: the token stays server-side and never reaches the
//   browser, and capabilityId lets the operator (and this suite) say which capability is in use.
//     GET  /__vc/api/config                     POST /__vc/api/session      {incarnation}
//     POST /__vc/api/presentation {incarnation, action, outputId}
//     POST /__vc/api/launch {incarnation, outputId, contentRevision} -> {launchUrl, origin}
//     POST /__vc/api/pin|unpin|forget|view      GET  /__vc/api/events?incarnation=
//
// Capture — scripts/matrix-visual-setup (idempotent, preserves unrelated settings):
//   install --home <dir> --port <n> --tmux-socket <path> --settings <file>
//   status  --home <dir> --port <n> --settings <file> --json  ->
//     {configured:{installed,home,port,socket,settingsPath,hookCommand}, pairing,
//      observed:{evidenceSeen,lastEvidenceAt}, captureHealthy, notes:[...]}
//     It must not claim healthy capture before evidence has arrived, and the notes must explain
//     the one-time reload of Claude processes that cached their settings.
//   uninstall --settings <file>   (removes only the visual hook)
//   The installed PostToolUse hook runs hooks/matrix-visual-dispatch.js, which maps the pane's
//   tmux socket to ONE explicitly configured Matrix instance (mapping file overridable with
//   MATRIX_VISUAL_DISPATCH_CONFIG), never broadcasts, never falls back to the live default, and
//   always exits 0 with no stdout.
//
// Shell DOM contract (server/public/companion/**), asserted by the UI and browser cases:
//   #companion[data-state=loading|populated|empty|offline|degraded|auth]
//   #session-heading > #session-name, #project-name          #banner[data-kind] with
//       [data-action="retry"] / [data-action="repair"] where applicable
//   #tab-strip[role=tablist] > button[role=tab][data-output-id][aria-selected][data-kind]
//       [data-shared][data-availability][data-pinned] with .tab-label and full aria-label,
//       plus .tab-close[aria-label="Close <title>"]
//   #content[role=tabpanel] > iframe#preview (sandboxed, own origin)   #render-state[data-state]
//   #empty-state, #reopen, #project-outputs, #overflow, #actions > #pin-session,#pin-project,
//       #unpin,#forget,#open-external,#full-size
//   window.__vcHandshakeNonce — the live per-window handshake nonce, exposed so forgery negatives
//       can vary exactly one factor against a captured-real-nonce positive control. Required to
//       be a non-empty string once handshaked; there is no fallback in this suite.
//   window.__vcLastSelectionSeq — the sequence number of the last APPLIED selection message (a
//       number once a selection has been applied). Exposed so injected test messages use
//       sequences compatible with the desktop's own counter instead of desynchronising it, and so
//       "this message was not applied" is observable as a sequence that did not advance.
//   Handshake: shell -> opener {type:'vc-shell-ready', nonce}; desktop -> shell
//       {type:'vc-select', nonce, seq, incarnation, session, project}.
// Desktop: #companion-open inside #chat-header, data-state idle|open|blocked|unavailable,
//   window name "matrix-companion", opened synchronously on the selection gesture. The
//   new-session button region is untouched.
// Docs: docs/visual-companion.md must contain a fenced block tagged `vc-trial` whose lines are the
//   executable trial commands, using the placeholder tokens <MATRIX_HOME>, <MATRIX_PORT>,
//   <TMUX_SOCKET>, <SETTINGS>, <HELPER_CONFIG>, <HELPER_PORT>, <ENDPOINT>, <PAIRING_CODE>,
//   <SHELL_ORIGIN>. Companion::isolated_trial substitutes and EXECUTES those lines.
// ─────────────────────────────────────────────────────────────────────────────────────────────

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PREFIX = '/api/visual/v1';
const CASE_TIMEOUT_MS = 300000;
const CASE_TIMEOUT_OVERRIDE = { 'Companion::compatibility': 420000, 'Companion::isolated_trial': 420000, 'Companion::ui': 420000 };

// Production entry points. Absent or unusable => the owning case fails (never skips).
const ENTRY = {
  server: 'server/server.js',
  projection: 'server/lib/visual/companion-selection.js',
  shellDir: 'server/public/companion',
  desktopJs: 'server/public/desktop.js',
  desktopHtml: 'server/public/desktop.html',
  helperCli: 'scripts/matrix-companion',
  setupCli: 'scripts/matrix-visual-setup',
  dispatcher: 'hooks/matrix-visual-dispatch.js',
  evidenceHook: 'hooks/matrix-visual-evidence.js',
  pairCli: 'scripts/visual-pair',
  doc: 'docs/visual-companion.md',
};

const abs = rel => path.join(ROOT, rel);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function requireEntry(...keys) {
  for (const k of keys) {
    const p = abs(ENTRY[k]);
    if (!fs.existsSync(p)) throw new Error(`missing production entry point ${ENTRY[k]} (slice-3 deliverable)`);
  }
}

// ── sanitization ───────────────────────────────────────────────────────────────────────────────
const secrets = new Set();
const noteSecret = v => { if (typeof v === 'string' && v.length >= 8) secrets.add(v); };

function scrubString(s) {
  let out = s;
  for (const sec of secrets) if (sec) out = out.split(sec).join('<redacted>');
  return out
    .replace(/mvc_[0-9a-f]{16}_[0-9a-f]{64}/g, '<token>')
    .replace(/vc[a-z]*_[A-Za-z0-9_-]{16,}/g, '<token>')
    .replace(/\b[0-9a-f]{40,}\b/g, '<hash>')
    .replace(/\/(private\/)?var\/folders\/[^\s"':,)]*/g, '<tmp>')
    .replace(/\/tmp\/[^\s"':,)]*/g, '<tmp>');
}

function scrub(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value, (k, v) => (typeof v === 'string' ? scrubString(v) : v)));
}

// ── two-tier cleanup ledger ────────────────────────────────────────────────────────────────────
// 'case' resources are torn down after every case. 'suite' resources (the background regression
// runs and their artifact directory) live for the whole run and are only torn down at the end,
// so per-case teardown can never kill them or delete results before they are read.
function newLedger() {
  return { children: new Set(), servers: new Set(), browsers: new Set(), sockets: new Set(), dirs: new Set(), closers: new Set() };
}
const live = { case: newLedger(), suite: newLedger() };
let tier = 'case';

function track(kind, item, where = tier) {
  live[where][kind].add(item);
  // A cancelled (timed-out) case must not keep accumulating live resources: anything it still
  // manages to create is torn down at once rather than leaking into the next case.
  if (where === 'case' && caseToken.cancelled) {
    if (kind === 'children') killTree(item);
    if (kind === 'closers') { try { item(); } catch { /* best effort */ } }
  }
  return item;
}

function killTree(child) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* not a group leader */ }
  try { child.kill('SIGKILL'); } catch { /* gone */ }
}

async function closeServer(server) {
  try { if (server.closeAllConnections) server.closeAllConnections(); } catch { /* ok */ }
  // Bounded: an upgraded socket that refuses to die must not stop the suite from finishing.
  await Promise.race([new Promise(r => server.close(() => r())), sleep(3000)]);
}

async function cleanup(where) {
  const L = live[where];
  for (const c of [...L.closers]) { L.closers.delete(c); try { await Promise.race([c(), sleep(8000)]); } catch { /* best effort */ } }
  for (const b of [...L.browsers]) { L.browsers.delete(b); try { await Promise.race([b.close(), sleep(8000)]); } catch { /* gone */ } }
  for (const s of [...L.servers]) { L.servers.delete(s); await closeServer(s); }
  for (const c of [...L.children]) { L.children.delete(c); killTree(c); }
  for (const sock of [...L.sockets]) {
    L.sockets.delete(sock);
    try { execFileSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore', timeout: 5000 }); } catch { /* no server */ }
  }
  for (const d of [...L.dirs]) { L.dirs.delete(d); try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* keep going */ } }
}

const cleanupCase = () => cleanup('case');
const cleanupAll = async () => { await cleanup('case'); await cleanup('suite'); };

// ── small primitives ───────────────────────────────────────────────────────────────────────────
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

// Cancellation: when a case times out the runner flips this token, and every polling helper and
// child-spawning helper below refuses to continue. Without it a timed-out case keeps polling and
// keeps creating resources inside the NEXT case's ledger.
class CaseCancelled extends Error {}
let caseToken = { cancelled: false, id: 0 };
function newCaseToken(id) { caseToken = { cancelled: false, id }; return caseToken; }
function cancelCase() { caseToken.cancelled = true; }
function throwIfCancelled(where) {
  if (caseToken.cancelled) throw new CaseCancelled(`case cancelled (timed out) before ${where}`);
}

async function waitFor(fn, { timeoutMs = 10000, everyMs = 100, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  const token = caseToken;
  let last;
  for (;;) {
    if (token.cancelled) throw new CaseCancelled(`case cancelled while waiting for ${what}`);
    try { last = await fn(); } catch (e) { if (e instanceof CaseCancelled) throw e; last = false; }
    if (last) return last;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
    if (token.cancelled) throw new CaseCancelled(`case cancelled while waiting for ${what}`);
  }
}

function tmpBase(tag, where = tier) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `vc3-${tag || 'x'}-`)));
  return track('dirs', d, where);
}

function mkdirs(base, ...names) {
  return names.map(n => { const d = path.join(base, n); fs.mkdirSync(d, { recursive: true }); return d; });
}

// A child environment with every inherited Matrix/tmux/Claude variable scrubbed, so a test child
// can only see what the test gives it. Negative cases rely on this: an inherited TMUX_PANE or
// MATRIX_HOME would silently rescue a case that must fail.
const SCRUBBED = ['TMUX', 'TMUX_PANE', 'MATRIX_HOME', 'MATRIX_PORT', 'MATRIX_VISUAL_ENABLED', 'MATRIX_VISUAL_TMUX_SOCKET',
  'MATRIX_COMPANION_SHELL_ORIGIN', 'MATRIX_VISUAL_DISPATCH_CONFIG', 'MATRIX_EINK_TLS_PORT', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR'];

function childEnv(home, extra = {}) {
  const env = { ...process.env };
  for (const k of SCRUBBED) delete env[k];
  env.HOME = home;
  return { ...env, ...extra };
}

const LOOPBACK_LOOKUP = (_h, o, cb) => (o && o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));

function request(url, { method = 'GET', headers = {}, body, timeoutMs = 20000 } = {}) {
  throwIfCancelled('an HTTP request');
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(u, { method, headers, agent: false, lookup: LOOPBACK_LOOKUP }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: buf, text: buf.toString('utf8'), json });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body !== undefined) req.end(body); else req.end();
  });
}

// An SSE reader that reports when the FIRST event arrived (so "the stream really opened" is an
// observation) and when the server closed it (so revocation latency is measured, not assumed).
function openSse(url, headers = {}) {
  const state = { status: null, events: [], openedAt: null, closedAt: null, firstEventAt: null, error: null };
  const u = new URL(url);
  const req = http.request(u, { method: 'GET', headers: { accept: 'text/event-stream', ...headers }, agent: false, lookup: LOOPBACK_LOOKUP }, res => {
    state.status = res.statusCode;
    state.openedAt = Date.now();
    let buf = '';
    res.on('data', d => {
      buf += d.toString('utf8');
      let at;
      while ((at = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, at); buf = buf.slice(at + 2);
        const ev = /^event: (.*)$/m.exec(block);
        const data = /^data: (.*)$/m.exec(block);
        state.events.push({ event: ev ? ev[1] : 'message', data: data ? data[1] : null, at: Date.now() });
        if (state.firstEventAt === null) state.firstEventAt = Date.now();
      }
    });
    const done = () => { if (state.closedAt === null) state.closedAt = Date.now(); };
    res.on('end', done);
    res.on('close', done);
    res.on('error', e => { state.error = String(e.message); done(); });
  });
  req.on('error', e => { state.error = String(e.message); if (state.closedAt === null) state.closedAt = Date.now(); });
  req.end();
  state.abort = () => { try { req.destroy(); } catch { /* done */ } };
  track('closers', async () => state.abort());
  state.waitOpen = (ms = 10000) => waitFor(() => (state.firstEventAt !== null ? state : false), { timeoutMs: ms, everyMs: 50, what: 'the SSE stream to deliver its first event' });
  state.waitClosed = (ms = 8000) => waitFor(() => (state.closedAt !== null ? state : false), { timeoutMs: ms, everyMs: 50, what: 'the SSE stream to close' });
  return state;
}

// A long-lived chunked HTTP response: proves an ESTABLISHED plain-HTTP stream is torn down too.
function openChunked(url, headers = {}) {
  const state = { status: null, bytes: 0, firstChunkAt: null, closedAt: null, error: null };
  const u = new URL(url);
  const req = http.request(u, { method: 'GET', headers, agent: false, lookup: LOOPBACK_LOOKUP }, res => {
    state.status = res.statusCode;
    res.on('data', d => { state.bytes += d.length; if (state.firstChunkAt === null) state.firstChunkAt = Date.now(); });
    const done = () => { if (state.closedAt === null) state.closedAt = Date.now(); };
    res.on('end', done);
    res.on('close', done);
    res.on('error', e => { state.error = String(e.message); done(); });
  });
  req.on('error', e => { state.error = String(e.message); if (state.closedAt === null) state.closedAt = Date.now(); });
  req.end();
  state.abort = () => { try { req.destroy(); } catch { /* done */ } };
  track('closers', async () => state.abort());
  state.waitOpen = (ms = 10000) => waitFor(() => (state.firstChunkAt !== null ? state : false), { timeoutMs: ms, everyMs: 50, what: 'the chunked stream to deliver its first bytes' });
  state.waitClosed = (ms = 8000) => waitFor(() => (state.closedAt !== null ? state : false), { timeoutMs: ms, everyMs: 50, what: 'the chunked stream to close' });
  return state;
}

// A raw WebSocket client over the relay: handshake, one echo, then observe teardown.
function openWebSocket(url, { headers = {} } = {}) {
  const u = new URL(url);
  const key = crypto.randomBytes(16).toString('base64');
  const state = { status: null, upgraded: false, frames: [], openedAt: null, closedAt: null, error: null, socket: null };
  const req = http.request({
    host: '127.0.0.1', port: Number(u.port), path: u.pathname + u.search, method: 'GET', agent: false,
    headers: { ...headers, host: u.host, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': key, 'sec-websocket-version': '13' },
  });
  req.on('upgrade', (res, socket) => {
    state.status = res.statusCode; state.upgraded = true; state.openedAt = Date.now(); state.socket = socket;
    state.responseHeaders = res.headers;
    state.responseRawHeaders = res.rawHeaders;
    socket.on('data', buf => {
      // Minimal unmasked text-frame decode, enough to confirm an echo arrived.
      if (buf.length >= 2 && (buf[0] & 0x0f) === 0x1) {
        let len = buf[1] & 0x7f; let off = 2;
        if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
        state.frames.push(buf.slice(off, off + len).toString('utf8'));
      }
    });
    const done = () => { if (state.closedAt === null) state.closedAt = Date.now(); };
    socket.on('close', done);
    socket.on('end', done);
    socket.on('error', e => { state.error = String(e.message); done(); });
  });
  req.on('response', res => { state.status = res.statusCode; res.resume(); res.on('end', () => { if (state.closedAt === null) state.closedAt = Date.now(); }); });
  req.on('error', e => { state.error = String(e.message); if (state.closedAt === null) state.closedAt = Date.now(); });
  req.end();
  state.send = text => {
    const payload = Buffer.from(text, 'utf8');
    const mask = crypto.randomBytes(4);
    const head = Buffer.from([0x81, 0x80 | payload.length]);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i % 4];
    state.socket.write(Buffer.concat([head, mask, masked]));
  };
  state.abort = () => { try { if (state.socket) state.socket.destroy(); req.destroy(); } catch { /* done */ } };
  track('closers', async () => state.abort());
  state.waitOpen = (ms = 10000) => waitFor(() => (state.upgraded ? state : false), { timeoutMs: ms, everyMs: 50, what: 'the WebSocket upgrade' });
  state.waitFrame = (ms = 8000) => waitFor(() => (state.frames.length > 0 ? state : false), { timeoutMs: ms, everyMs: 50, what: 'a WebSocket echo frame' });
  state.waitClosed = (ms = 8000) => waitFor(() => (state.closedAt !== null ? state : false), { timeoutMs: ms, everyMs: 50, what: 'the WebSocket to close' });
  return state;
}

// ── real Chromium ──────────────────────────────────────────────────────────────────────────────
let playwrightDir = null;
function loadPlaywright() {
  const tried = [];
  for (const base of [path.join(ROOT, 'tests', 'acceptance'), ROOT]) {
    try { const entry = require.resolve('playwright', { paths: [base] }); playwrightDir = path.dirname(entry); return require(entry); } catch { tried.push(base); }
  }
  let globalRoot = null;
  try { globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(); } catch { /* npm missing */ }
  if (globalRoot) {
    try { const pw = require(path.join(globalRoot, 'playwright')); playwrightDir = path.join(globalRoot, 'playwright'); return pw; } catch { tried.push(globalRoot); }
  }
  throw new Error(`a real Chromium is required and must not be skipped: playwright not found (looked in ${tried.join(', ')})`);
}

let sharedBrowser = null;
async function browser() {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  const pw = loadPlaywright();
  sharedBrowser = await pw.chromium.launch();
  track('browsers', sharedBrowser);
  return sharedBrowser;
}

function playwrightVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(playwrightDir, 'package.json'), 'utf8')).version; } catch { return 'unknown'; }
}

// A context that records every request the browser itself made, so "the browser never talks to the
// Studio or the app port directly" is an observation, not a claim.
async function newContext(opts = {}) {
  throwIfCancelled('opening a browser context');
  const b = await browser();
  const ctx = await b.newContext({ ignoreHTTPSErrors: false, ...opts });
  const requests = [];
  ctx.on('request', r => requests.push({ url: r.url(), method: r.method(), type: r.resourceType() }));
  ctx.requests = requests;
  ctx.hostnames = () => [...new Set(requests.map(r => { try { return new URL(r.url).host; } catch { return r.url; } }))];
  live[tier].closers.add(async () => { try { await ctx.close(); } catch { /* closed */ } });
  return ctx;
}

// ── fixture upstream web app (the "Studio-hosted web app") ─────────────────────────────────────
const PNG_1PX = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea735c0a40000000049454e44ae426082', 'hex');
const JPEG_1PX = Buffer.from('ffd8ffe000104a46494600010100000100010000ffdb004300ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc00011080001000101011100ffc40014000100000000000000000000000000000003ffda0008010100003f00d2cf20ffd9', 'hex');
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
  + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R>>endobj\n'
  + '4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 20 100 Td (VC3 FIXTURE) Tj ET\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'utf8');

const APP_HTML = `<!doctype html><html><head><title>vc3 fixture app</title>
<link rel="stylesheet" href="style.css"><script src="app.js" defer></script></head>
<body><h1 id="title">VC3 APP</h1><img id="pic" src="img.png" width="16" height="16">
<ul id="echoes"></ul><div id="api"></div><div id="sse"></div><button id="send">send</button><div id="posted"></div></body></html>`;

// `port` pins the listen port (used to reuse a freed runtime port for the stale-grant case).
async function startUpstreamApp({ tag = 'app', port = 0, retryMs = 12000 } = {}) {
  throwIfCancelled('starting a fixture app');
  let WebSocketServer;
  try { ({ WebSocketServer } = require(require.resolve('ws', { paths: [ROOT] }))); }
  catch { throw new Error('the ws dependency is required for the runtime fixture app and must not be skipped'); }
  const requests = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, path: u.pathname, cookie: req.headers.cookie || null, origin: req.headers.origin || null, host: req.headers.host || null, headerNames: Object.keys(req.headers), body });
      const send = (status, type, payload, extra = {}) => { res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(payload), ...extra }); res.end(payload); };
      if (u.pathname === '/' || u.pathname === '/index.html') return send(200, 'text/html; charset=utf-8', APP_HTML);
      if (u.pathname === '/style.css') return send(200, 'text/css', '#title{color:rgb(17,51,34)}');
      if (u.pathname === '/app.js') {
        return send(200, 'application/javascript', `(()=>{
          fetch('/api/ping').then(r=>r.text()).then(t=>{document.getElementById('api').textContent=t;});
          const es=new EventSource('/events');es.onmessage=e=>{const d=document.getElementById('sse');d.textContent=(d.textContent||'')+e.data+';';};
          const ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
          ws.onopen=()=>ws.send('hello-ws');
          ws.onmessage=e=>{const li=document.createElement('li');li.textContent=String(e.data);document.getElementById('echoes').appendChild(li);};
          document.getElementById('send').addEventListener('click',()=>{fetch('/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({n:7})}).then(r=>r.text()).then(t=>{document.getElementById('posted').textContent=t;});});
        })();`);
      }
      if (u.pathname === '/img.png') { res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG_1PX.length }); return res.end(PNG_1PX); }
      if (u.pathname === '/app') return send(200, 'text/plain', `app-entry x=${u.searchParams.get('x')}`);
      if (u.pathname === '/api/ping') return send(200, 'text/plain', 'pong');
      if (u.pathname === '/submit') return send(req.method === 'POST' ? 201 : 405, 'application/json', JSON.stringify({ got: body }));
      if (u.pathname === '/setcookie') return send(200, 'text/plain', 'cookie-set', { 'Set-Cookie': 'app=yes; Path=/' });
      // Response-side filtering fixtures: a sibling-scoping Domain cookie, a reserved transport
      // cookie name and a backend control header the browser must never see.
      if (u.pathname === '/wide-cookie') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '4', 'Set-Cookie': ['wide=1; Domain=localhost; Path=/', 'vcgw_s=forged-by-app; Path=/'], 'X-Matrix-Token': 'LEAKEDCONTROL' }); return res.end('wide'); }
      if (u.pathname === '/redir') { res.writeHead(302, { Location: '/landed', 'Content-Length': '0' }); return res.end(); }
      if (u.pathname === '/landed') return send(200, 'text/plain', 'landed-ok');
      if (u.pathname === '/evil-redirect') { res.writeHead(302, { Location: 'http://evil.test/steal', 'Content-Length': '0' }); return res.end(); }
      if (u.pathname === '/encoded-redirect') { res.writeHead(302, { Location: '//evil.test/steal', 'Content-Length': '0' }); return res.end(); }
      // A deterministic framing refusal, for the "deployed site that cannot be embedded" case.
      if (u.pathname === '/framed-deny') return send(200, 'text/html', '<!doctype html><title>deny</title><h1>DENIED SITE</h1>', { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
      if (u.pathname === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write('data: tick-1\n\n');
        const iv = setInterval(() => { try { res.write(`data: tick-${Date.now()}\n\n`); } catch { clearInterval(iv); } }, 400);
        req.on('close', () => clearInterval(iv));
        return undefined;
      }
      if (u.pathname === '/slow-stream') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
        res.write('chunk-open\n');
        const iv = setInterval(() => { try { res.write(`chunk-${Date.now()}\n`); } catch { clearInterval(iv); } }, 400);
        req.on('close', () => clearInterval(iv));
        return undefined;
      }
      return send(404, 'text/plain', 'nope');
    });
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  // Response-side WebSocket filtering fixture: the upstream tries to set a reserved transport
  // cookie, a sibling-scoping cookie and a backend control header on the 101 handshake.
  wss.on('headers', headers => {
    headers.push('Set-Cookie: vcgw_s=forged-by-app-on-101; Path=/');
    headers.push('Set-Cookie: wide101=1; Domain=localhost; Path=/');
    headers.push('X-Matrix-Token: LEAKEDCONTROL101');
  });
  wss.on('connection', (ws, req) => {
    requests.push({ method: 'WS', url: req.url, path: '/ws', cookie: req.headers.cookie || null, origin: req.headers.origin || null, host: req.headers.host || null, headerNames: Object.keys(req.headers), body: '' });
    ws.on('message', m => { try { ws.send(`echo:${m.toString()}`); } catch { /* closed */ } });
  });
  track('servers', server);
  // A freed port can still be briefly unbindable; retry so same-port reuse is deterministic.
  await waitFor(async () => {
    try { await new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', () => { server.off('error', rej); res(); }); }); return true; }
    catch { return false; }
  }, { timeoutMs: port ? retryMs : 5000, everyMs: 250, what: `the fixture app to bind port ${port || 'ephemeral'}` });
  const bound = server.address().port;
  return {
    port: bound, tag, requests, server,
    origin: `http://127.0.0.1:${bound}`,
    target: `http://127.0.0.1:${bound}`,
    saw: pred => requests.filter(pred),
    close: () => closeServer(server),
  };
}

// ── endpoint proxy: the simulated tailnet hop between the laptop helper and the Studio ─────────
// Records every request/upgrade the helper makes to Matrix (with bounded bodies for the control
// calls the oracle asks about), and can deterministically hold, fail or black-hole matching
// traffic. Nothing else is injected.
async function startEndpointProxy({ targetPort, tag = 'tailnet' } = {}) {
  throwIfCancelled('starting the endpoint proxy');
  const state = { target: targetPort, requests: [], upgrades: [], hold: null, held: [], heldTotal: 0, failing: null, offline: false };
  // Control calls (small, bounded) are buffered to completion so their bodies are really
  // recorded; everything else streams untouched so render transport stays a stream.
  const CAPTURE = /\/(view|companion|primary|outputs|render\/launch)/;
  const server = http.createServer((req, res) => {
    const record = { method: req.method, path: req.url, at: Date.now(), body: '', bodyRecorded: false };
    state.requests.push(record);
    const capture = CAPTURE.test(req.url) && req.method !== 'GET';

    const forward = (bodyBuffer) => {
      if (state.offline || (state.failing && state.failing(req))) {
        record.injected = record.injected || (state.offline ? 'offline' : 'failed');
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end('{"error":"injected"}');
      }
      const headers = { ...req.headers, host: `127.0.0.1:${state.target}` };
      if (bodyBuffer) { delete headers['transfer-encoding']; headers['content-length'] = String(bodyBuffer.length); }
      const ureq = http.request({ host: '127.0.0.1', port: state.target, method: req.method, path: req.url, headers, agent: false }, ures => {
        record.status = ures.statusCode;
        record.respondedAt = Date.now();
        if (!res.headersSent) res.writeHead(ures.statusCode, ures.statusMessage, ures.headers);
        ures.pipe(res);
      });
      ureq.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.on('close', () => { if (!res.writableFinished) ureq.destroy(); });
      if (bodyBuffer) ureq.end(bodyBuffer); else req.pipe(ureq);
      return undefined;
    };

    const dispatch = (bodyBuffer) => {
      // The hold decision is made once the body is known, so a hold can be body-specific.
      if (state.hold && state.hold(req, record)) {
        record.injected = 'held';
        state.heldTotal += 1;
        state.held.push(() => forward(bodyBuffer));
        return undefined;
      }
      return forward(bodyBuffer);
    };

    if (!capture) return dispatch(null);
    const chunks = [];
    let size = 0;
    req.on('data', d => { size += d.length; if (size <= 1024 * 1024) chunks.push(d); });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      record.body = buf.toString('utf8').slice(0, 4000);
      record.bodyBytes = size;
      record.bodyRecorded = true;
      dispatch(buf);
    });
    req.on('error', () => { record.bodyRecorded = false; try { res.destroy(); } catch { /* done */ } });
    return undefined;
  });
  server.on('upgrade', (req, socket, head) => {
    state.upgrades.push({ path: req.url, at: Date.now() });
    socket.on('error', () => socket.destroy());
    track('closers', async () => { try { socket.destroy(); } catch { /* done */ } });
    if (state.offline) return socket.destroy();
    const ureq = http.request({ host: '127.0.0.1', port: state.target, method: 'GET', path: req.url, headers: { ...req.headers, host: `127.0.0.1:${state.target}` }, agent: false });
    ureq.on('upgrade', (ures, usock, uhead) => {
      let text = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (let i = 0; i < ures.rawHeaders.length; i += 2) text += `${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}\r\n`;
      socket.write(`${text}\r\n`);
      if (uhead && uhead.length) socket.write(uhead);
      if (head && head.length) usock.write(head);
      usock.pipe(socket); socket.pipe(usock);
      usock.on('error', () => socket.destroy());
      usock.on('close', () => socket.destroy());
      socket.on('close', () => usock.destroy());
    });
    ureq.on('response', ures => { socket.write(`HTTP/1.1 ${ures.statusCode} relay\r\nConnection: close\r\n\r\n`); ures.pipe(socket); });
    ureq.on('error', () => socket.destroy());
    ureq.end();
    return undefined;
  });
  track('servers', server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port, tag, state,
    origin: `http://127.0.0.1:${port}`,
    retarget(newTargetPort) { state.target = newTargetPort; },
    count: re => state.requests.filter(r => re.test(r.path)).length,
    upgradeCount: re => state.upgrades.filter(r => re.test(r.path)).length,
    matching: re => state.requests.filter(r => re.test(r.path)),
    paths: () => state.requests.map(r => `${r.method} ${r.path}`),
    // Control calls observed with their recorded bodies and upstream statuses: used to prove who
    // acknowledged what, and that a refusal really happened.
    calls: re => state.requests.filter(r => re.test(r.path)).map((r, i) => {
      let body = null;
      try { body = JSON.parse(r.body); } catch { /* not json or not recorded */ }
      return { index: state.requests.indexOf(r), at: r.at, respondedAt: r.respondedAt || null, status: r.status === undefined ? null : r.status, method: r.method, path: r.path, body, raw: r.body.slice(0, 400), bodyRecorded: r.bodyRecorded, injected: r.injected || null, seq: i };
    }),
    views() { return this.calls(/\/view/); },
    heldRecords: () => state.requests.filter(r => r.injected === 'held'),
    sequence: () => state.requests.map(r => (/\/view/.test(r.path) ? 'view' : (/\/companion/.test(r.path) ? 'companion' : (/\/render\/launch/.test(r.path) ? 'launch' : (/\/render\/stream/.test(r.path) ? 'stream' : (/\/events/.test(r.path) ? 'events' : 'other')))))),
    holdWhen(pred) { state.hold = pred; state.held = []; state.heldTotal = 0; },
    heldCount() { return state.heldTotal; },
    releaseHeld() { const n = state.held.length; for (const fn of state.held) fn(); state.held = []; state.hold = null; return n; },
    failWhen(pred) { state.failing = pred; },
    setOffline(v) { state.offline = !!v; },
    reset() { state.requests = []; state.upgrades = []; state.heldTotal = 0; },
    close: () => closeServer(server),
  };
}

// ── the Studio: the real server/server.js in its own process group ─────────────────────────────
// `port` is pinned by the caller and reused across restarts, so an installed capture mapping
// (which names a port) stays valid for the life of the stack.
async function bootMatrix({ home, fakeHome, port, tlsPort, env = {}, visual = true, shellOrigin = null, tmuxSocket = null } = {}) {
  throwIfCancelled('booting Matrix');
  requireEntry('server');
  const p = port || await freePort();
  const tp = tlsPort || await freePort();
  const childEnvVars = childEnv(fakeHome || os.homedir(), {
    MATRIX_HOME: home,
    MATRIX_PORT: String(p),
    MATRIX_EINK_TLS_PORT: String(tp),
    MATRIX_DETECT_TAILSCALE: '0',
    ...(visual ? { MATRIX_VISUAL_ENABLED: '1' } : {}),
    ...(tmuxSocket ? { MATRIX_VISUAL_TMUX_SOCKET: tmuxSocket } : {}),
    ...(shellOrigin ? { MATRIX_COMPANION_SHELL_ORIGIN: shellOrigin } : {}),
    ...env,
  });
  const child = spawn(process.execPath, [abs(ENTRY.server)], { cwd: ROOT, detached: true, env: childEnvVars, stdio: ['ignore', 'pipe', 'pipe'] });
  track('children', child);
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code === null ? 'signal' : code)));
  const origin = `http://127.0.0.1:${p}`;
  const api = async (method, route, { token, body, headers = {} } = {}) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) { payload = typeof body === 'string' ? body : JSON.stringify(body); if (!h['content-type']) h['content-type'] = 'application/json'; }
    return request(`${origin}${route}`, { method, headers: h, body: payload });
  };
  let up = false;
  for (let i = 0; i < 250 && !up; i += 1) {
    const early = await Promise.race([exited, sleep(100).then(() => undefined)]);
    if (early !== undefined) throw new Error(`Matrix exited (${early}) before serving: ${output.slice(-600)}`);
    up = await request(`${origin}/`).then(r => r.status === 200, () => false);
  }
  if (!up) throw new Error(`Matrix never served /: ${output.slice(-600)}`);
  const stop = async ({ signal = 'SIGTERM' } = {}) => {
    try { process.kill(-child.pid, signal); } catch { /* gone */ }
    await Promise.race([exited, sleep(6000)]);
    killTree(child);
    live.case.children.delete(child);
    live.suite.children.delete(child);
    // The port must actually be free before the stack rebinds it.
    await waitFor(async () => { try { await request(`${origin}/`, { timeoutMs: 1200 }); return false; } catch { return true; } }, { timeoutMs: 15000, everyMs: 150, what: 'the Matrix port to be released' }).catch(() => {});
  };
  return { port: p, tlsPort: tp, origin, child, api, exited, stop, output: () => output };
}

// ── isolated tmux fixtures ─────────────────────────────────────────────────────────────────────
function tmuxServer(base) {
  const sock = path.join(base, 'tmux.sock');
  track('sockets', sock);
  const tmux = (...args) => execFileSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', timeout: 15000 });
  const api = {
    sock, tmux,
    newSession(name, cwd, cmd = 'sleep 900') { tmux('new-session', '-d', '-s', name, '-c', cwd, cmd); return api.paneFacts(name); },
    killSession(name) { tmux('kill-session', '-t', `=${name}`); },
    rename(from, to) { tmux('rename-session', '-t', `=${from}`, to); },
    killServer() { try { tmux('kill-server'); } catch { /* already gone */ } },
    // The exact pane environment a Claude process running in that pane would see.
    paneFacts(name) {
      const out = tmux('display-message', '-p', '-t', `=${name}:`, '#{pid}|#{session_id}|#{session_created}|#{pane_id}').trim();
      const [serverPid, sessionId, created, paneId] = out.split('|');
      return { session: name, serverPid: Number(serverPid), sessionId, sessionCreated: Number(created), paneId, socketPath: sock, env: { TMUX: `${sock},${serverPid},0`, TMUX_PANE: paneId } };
    },
  };
  return api;
}

// ── the installed capture hook, invoked exactly as Claude invokes it ───────────────────────────
function readInstalledHookCommands(settingsFile) {
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const groups = (settings.hooks && settings.hooks.PostToolUse) || [];
  const cmds = [];
  for (const g of groups) for (const h of (g.hooks || [])) if (h && typeof h.command === 'string') cmds.push({ command: h.command, matcher: g.matcher, type: h.type });
  return { settings, cmds, visual: cmds.filter(c => /matrix-visual/.test(c.command)) };
}

// Runs the installed hook command with a PostToolUse payload on stdin. The child gets ONLY the
// pane facts the test grants plus the isolated HOME: nothing of this runner's environment leaks,
// so a negative case cannot be rescued by an inherited TMUX_PANE or MATRIX_HOME.
function runInstalledHook(command, payload, { pane, home, cwd = ROOT, env = {}, timeoutMs = 20000 } = {}) {
  throwIfCancelled('running the installed hook');
  if (!home) throw new Error('runInstalledHook needs an explicit isolated HOME');
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      env: childEnv(home, { ...(pane && pane.env ? pane.env : {}), CLAUDE_PROJECT_DIR: cwd, ...env }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    track('children', child);
    let out = ''; let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { killTree(child); reject(new Error('installed hook did not exit')); }, timeoutMs);
    child.once('exit', code => { clearTimeout(timer); live[tier].children.delete(child); resolve({ code, stdout: out, stderr: err }); });
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.stdin.end(JSON.stringify(payload));
  });
}

function postToolUse({ tool = 'Write', file, cwd, ok = true, event = 'PostToolUse', sessionId = null } = {}) {
  return {
    hook_event_name: event,
    tool_name: tool,
    session_id: sessionId || `claude-${crypto.randomBytes(6).toString('hex')}`,
    tool_use_id: `tu_${crypto.randomBytes(6).toString('hex')}`,
    cwd: cwd || ROOT,
    tool_input: tool === 'MultiEdit' ? { file_path: file, edits: [{ old_string: 'a', new_string: 'b' }] } : { file_path: file },
    tool_response: ok ? { filePath: file, success: true } : { error: 'tool failed', is_error: true },
  };
}

// ── CLIs, always with an explicit isolated HOME ────────────────────────────────────────────────
function runNode(script, args, { home, env = {}, cwd = ROOT, timeoutMs = 60000 } = {}) {
  throwIfCancelled(`running ${script}`);
  if (!home) throw new Error(`runNode(${script}) needs an explicit isolated HOME`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [abs(script), ...args], { cwd, env: childEnv(home, env), stdio: ['pipe', 'pipe', 'pipe'] });
    track('children', child);
    let out = ''; let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { killTree(child); reject(new Error(`${script} ${args[0] || ''} timed out`)); }, timeoutMs);
    child.once('exit', code => { clearTimeout(timer); live[tier].children.delete(child); resolve({ code, stdout: out, stderr: err }); });
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.stdin.end();
  });
}

// Runs an arbitrary documented shell command line with the isolated environment.
function runDocumentedCommand(line, { home, cwd = ROOT, env = {}, timeoutMs = 60000, background = false } = {}) {
  throwIfCancelled('running a documented command');
  const child = spawn('/bin/sh', ['-c', line], { cwd, env: childEnv(home, env), stdio: ['ignore', 'pipe', 'pipe'], detached: background });
  track('children', child);
  let out = ''; let err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const exited = new Promise(resolve => child.once('exit', c => resolve(c === null ? 'signal' : c)));
  const handle = { child, exited, output: () => out + err, stdout: () => out, kill: () => killTree(child) };
  if (background) return Promise.resolve(handle);
  return Promise.race([
    exited.then(code => ({ ...handle, code, stdout: out, stderr: err })),
    sleep(timeoutMs).then(() => { killTree(child); return { ...handle, code: -1, stdout: out, stderr: `${err}\n[timed out]` }; }),
  ]);
}

async function issueCodeViaCli(home, matrixHome, { perms = 'read,write', projects = 'all', ttl = 300 } = {}) {
  requireEntry('pairCli');
  const r = await runNode(ENTRY.pairCli, ['issue', '--perms', perms, '--projects', projects, '--ttl', String(ttl)], { home, env: { MATRIX_HOME: matrixHome } });
  if (r.code !== 0) throw new Error(`visual-pair issue failed: ${r.stderr.trim() || r.stdout.trim()}`);
  const code = r.stdout.split('\n')[0].trim();
  if (!code) throw new Error('visual-pair issue printed no code');
  noteSecret(code);
  return code;
}

async function tokenFor(matrix, home, matrixHome, perms = 'read,write', projects = 'all') {
  const code = await issueCodeViaCli(home, matrixHome, { perms, projects });
  const r = await matrix.api('POST', `${PREFIX}/pair`, { body: { code } });
  if (r.status !== 201 || !r.json || !r.json.token) throw new Error(`pairing refused: ${r.status} ${r.text.slice(0, 200)}`);
  noteSecret(r.json.token);
  return { token: r.json.token, capability: r.json.capability };
}

// ── the laptop: the real helper process ────────────────────────────────────────────────────────
async function pairHelper({ configFile, endpoint, code, home, extraArgs = [], expectFail = false, env = {} }) {
  requireEntry('helperCli');
  const r = await runNode(ENTRY.helperCli, ['pair', '--endpoint', endpoint, '--code', code, '--config', configFile, ...extraArgs], { home, env });
  if (!expectFail && r.code !== 0) throw new Error(`helper pair failed: ${r.stderr.trim() || r.stdout.trim()}`);
  return r;
}

async function startHelper({ configFile, port, home, env = {}, args = [] }) {
  throwIfCancelled('starting the laptop helper');
  requireEntry('helperCli');
  const argv = ['start', '--config', configFile, '--json', ...(port ? ['--port', String(port)] : []), ...args];
  const child = spawn(process.execPath, [abs(ENTRY.helperCli), ...argv], { cwd: ROOT, detached: true, env: childEnv(home, env), stdio: ['ignore', 'pipe', 'pipe'] });
  track('children', child);
  let out = ''; let err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const exited = new Promise(resolve => child.once('exit', c => resolve(c === null ? 'signal' : c)));
  const info = await Promise.race([
    waitFor(() => {
      for (const line of out.split('\n')) {
        const s = line.trim();
        if (!s.startsWith('{')) continue;
        try { const j = JSON.parse(s); if (j.shellOrigin || j.shellUrl) return j; } catch { /* partial line */ }
      }
      return false;
    }, { timeoutMs: 25000, everyMs: 100, what: 'helper start JSON' }).catch(e => { throw new Error(`${e.message}: ${(err || out).slice(-400)}`); }),
    exited.then(c => { throw new Error(`helper exited (${c}) before announcing itself: ${(err || out).slice(-400)}`); }),
  ]);
  const shellOrigin = info.shellOrigin || new URL(info.shellUrl).origin;
  return {
    child, info, exited, shellOrigin,
    shellUrl: info.shellUrl || `${shellOrigin}/`,
    port: info.port || Number(new URL(shellOrigin).port),
    host: new URL(shellOrigin).host,
    output: () => out + err,
    async stop({ signal = 'SIGTERM' } = {}) {
      try { process.kill(-child.pid, signal); } catch { /* gone */ }
      await Promise.race([exited, sleep(6000)]);
      killTree(child);
      live.case.children.delete(child);
      await waitFor(async () => { try { await request(`${shellOrigin}/`, { timeoutMs: 1200, headers: { host: new URL(shellOrigin).host } }); return false; } catch { return true; } }, { timeoutMs: 15000, everyMs: 150, what: 'the helper port to be released' }).catch(() => {});
    },
  };
}

// The shell's local session secret as the browser holds it: an HttpOnly cookie issued by the shell
// document. Used so negative probes against the local API are AUTHENTICATED, and a 401 can never
// stand in for the body-limit or Origin/Host rejection being tested.
async function helperSession(helper) {
  const r = await request(`${helper.shellOrigin}/`, { headers: { host: helper.host } });
  const setCookie = [].concat(r.headers['set-cookie'] || []);
  const cookie = setCookie.map(c => c.split(';')[0]).join('; ');
  for (const c of setCookie) noteSecret(c.split(';')[0].split('=').slice(1).join('='));
  return { cookie, status: r.status, setCookie };
}

function localApiHeaders(helper, session, extra = {}) {
  return { origin: helper.shellOrigin, host: helper.host, 'x-vc-local': '1', cookie: session.cookie, 'content-type': 'application/json', ...extra };
}

// ── the full isolated stack: Studio + simulated tailnet + laptop helper + fixtures ─────────────
async function stack({ tag = 'stack', sessions = [], projects = { alpha: 'alpha', beta: 'beta' }, startHelperProcess = true, visual = true,
  helperPort = null, setupCapture = true, fakeHome: fakeHomeOverride = null, settingsFile: settingsOverride = null } = {}) {
  throwIfCancelled('building a stack');
  const base = tmpBase(tag);
  const [home, ownFake, projRoot, helperState] = mkdirs(base, 'matrix-home', 'fake-home', 'projects', 'helper');
  const fakeHome = fakeHomeOverride || ownFake;
  const roots = {};
  const confLines = [];
  for (const [name, dir] of Object.entries(projects)) {
    const p = path.join(projRoot, dir);
    fs.mkdirSync(p, { recursive: true });
    roots[name] = p;
    confLines.push(`${name}|${p}|||${name} fixture project`);
  }
  fs.writeFileSync(path.join(home, 'projects.conf'), `${confLines.join('\n')}\n`);
  const tm = tmuxServer(base);

  // One pinned Matrix port for the whole stack: restarts reuse it, so the capture mapping and the
  // helper's configured endpoint never go stale behind the test's back.
  const matrixPort = await freePort();
  const matrixTlsPort = await freePort();
  const settingsFile = settingsOverride || path.join(fakeHome, '.claude', 'settings.json');
  let matrix = await bootMatrix({ home, fakeHome, port: matrixPort, tlsPort: matrixTlsPort, visual, tmuxSocket: tm.sock });
  const proxy = await startEndpointProxy({ targetPort: matrix.port, tag: `${tag}-tailnet` });

  const made = {};
  for (const s of sessions) made[s.name] = tm.newSession(s.name, roots[s.project] || projRoot);

  const st = {
    base, home, fakeHome, roots, projRoot, helperState, tmux: tm, proxy, panes: made, settingsFile,
    matrixPort, token: null, helper: null, capability: null,
    configFile: path.join(helperState, 'companion.json'),
    get matrix() { return matrix; },
    async api(method, route, opts) { return matrix.api(method, route, opts); },
    async visualApi(method, route, opts = {}) { return matrix.api(method, `${PREFIX}${route}`, { token: st.token, ...opts }); },
    async catalog(query, opts = {}) {
      const q = String(query).startsWith('si_') ? `incarnation=${query}` : `session=${encodeURIComponent(query)}`;
      return st.visualApi('GET', `/catalog?${q}`, opts);
    },
    async incarnationOf(name) {
      const r = await waitFor(async () => { const c = await st.catalog(name); return c.status === 200 && c.json && c.json.binding ? c : false; }, { timeoutMs: 25000, what: `catalog for ${name}` });
      return r.json.binding.incarnation;
    },
    async projectIdOf(incarnation) { return (await st.catalog(incarnation)).json.projectId; },
    async companion(incarnation, presentation = {}, opts = {}) {
      return st.visualApi('POST', `/companion?incarnation=${encodeURIComponent(incarnation)}`, {
        body: { presentation: { openedOutputIds: [], closedOutputIds: [], lastSelectedOutputId: null, ...presentation } }, ...opts,
      });
    },
    async renderLaunch(incarnation, body, opts = {}) {
      return st.visualApi('POST', `/render/launch?incarnation=${encodeURIComponent(incarnation)}`, { body, ...opts });
    },
    // The inherited slice-2 control calls, in their real shapes: binding.incarnation, the integer
    // project catalog revision as expectedRevision, and acknowledgement (not outcome).
    async revisionOf(incarnation) {
      const c = await st.catalog(incarnation);
      if (c.status !== 200) throw new Error(`cannot read the catalog revision: ${c.status} ${c.text.slice(0, 160)}`);
      return c.json.revision;
    },
    async pin(incarnation, outputId, scope, { expectedRevision, token } = {}) {
      const rev = expectedRevision === undefined ? await st.revisionOf(incarnation) : expectedRevision;
      return st.visualApi('PUT', '/primary', { body: { binding: { incarnation }, outputId, scope, expectedRevision: rev }, ...(token ? { token } : {}) });
    },
    async unpin(incarnation, outputId, scope, { expectedRevision } = {}) {
      const rev = expectedRevision === undefined ? await st.revisionOf(incarnation) : expectedRevision;
      return st.visualApi('DELETE', '/primary', { body: { binding: { incarnation }, outputId, scope, expectedRevision: rev } });
    },
    async view(incarnation, outputId, acknowledgement, { expectedRevision } = {}) {
      const rev = expectedRevision === undefined ? await st.revisionOf(incarnation) : expectedRevision;
      return st.visualApi('POST', '/view', { body: { binding: { incarnation }, outputId, acknowledgement, expectedRevision: rev } });
    },
    async forget(incarnation, outputId, { expectedRevision } = {}) {
      const rev = expectedRevision === undefined ? await st.revisionOf(incarnation) : expectedRevision;
      return st.visualApi('DELETE', `/outputs/${outputId}`, { body: { binding: { incarnation }, expectedRevision: rev } });
    },
    streamUrl(ticket, resource = '/') { return `${matrix.origin}${PREFIX}/render/stream/${ticket}${resource}`; },
    authHeader(token) { return { authorization: `Bearer ${token || st.token}` }; },
    // Restart the Studio on the SAME port and MATRIX_HOME.
    async restartMatrix(extra = {}) {
      await matrix.stop();
      matrix = await bootMatrix({ home, fakeHome, port: matrixPort, tlsPort: matrixTlsPort, visual, tmuxSocket: tm.sock, shellOrigin: st.helper ? st.helper.shellOrigin : null, ...extra });
      proxy.retarget(matrix.port);
      return matrix;
    },
    // Deterministic capability expiry: the stored auth document is the real boundary; no clock
    // tricks and no code under test is bypassed.
    async expireCapability(capabilityId) {
      const file = path.join(home, 'visual', 'auth.json');
      await matrix.stop();
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      const cap = doc.caps[capabilityId];
      if (!cap) throw new Error(`capability ${capabilityId} is not in the stored auth document`);
      cap.expiresAt = Date.now() - 60000;
      fs.writeFileSync(file, JSON.stringify(doc));
      await st.restartMatrix();
      return cap.expiresAt;
    },
    async setupInstall(extraArgs = []) {
      requireEntry('setupCli', 'dispatcher');
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      if (!fs.existsSync(settingsFile)) {
        fs.writeFileSync(settingsFile, `${JSON.stringify({
          model: 'opus', includeCoAuthoredBy: false,
          hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo unrelated-user-hook' }] }] },
        }, null, 2)}\n`);
      }
      const r = await runNode(ENTRY.setupCli, ['install', '--home', home, '--port', String(matrixPort), '--tmux-socket', tm.sock, '--settings', settingsFile, ...extraArgs], { home: fakeHome });
      if (r.code !== 0) throw new Error(`visual setup install failed: ${r.stderr.trim() || r.stdout.trim()}`);
      return r;
    },
    hookCommand() { return readInstalledHookCommands(settingsFile).visual[0].command; },
  };

  if (visual) {
    const t = await tokenFor(matrix, fakeHome, home, 'read,write,produce');
    st.token = t.token;
    st.capability = t.capability;
  }

  if (visual && setupCapture) {
    st.setupOutput = await st.setupInstall();
    const prod = await runNode(ENTRY.pairCli, ['producer', '--port', String(matrixPort), '--projects', 'all'], { home: fakeHome, env: { MATRIX_HOME: home } });
    if (prod.code !== 0) throw new Error(`visual-pair producer failed: ${prod.stderr.trim() || prod.stdout.trim()}`);
    try { noteSecret(fs.readFileSync(path.join(home, 'visual', 'producer-token'), 'utf8').trim()); } catch { /* asserted by the capture case */ }
  }

  if (visual && startHelperProcess) {
    const code = await issueCodeViaCli(fakeHome, home, { perms: 'read,write' });
    await pairHelper({ configFile: st.configFile, endpoint: proxy.origin, code, home: fakeHome, extraArgs: ['--allow-loopback'] });
    try { noteSecret(JSON.parse(fs.readFileSync(st.configFile, 'utf8')).token); } catch { /* shape asserted by cases */ }
    st.helper = await startHelper({ configFile: st.configFile, port: helperPort, home: fakeHome });
    // The Studio must know the one configured shell origin to post selections to.
    await st.restartMatrix();
  }

  track('closers', async () => {
    try { if (st.helper) await st.helper.stop(); } catch { /* gone */ }
    try { await matrix.stop(); } catch { /* gone */ }
    try { await proxy.close(); } catch { /* gone */ }
    tm.killServer();
  });
  return st;
}

async function restartHelper(st, { port = null } = {}) {
  await st.helper.stop();
  st.helper = await startHelper({ configFile: st.configFile, port: port || st.helper.port, home: st.fakeHome });
  return st.helper;
}

// ── fixture authoring: a supported write, captured the way normal Claude use captures it ───────
const HTML_DOC = (title, extra = '') => `<!doctype html><html><head><title>${title}</title>
<link rel="stylesheet" href="asset.css"><script src="asset.js" defer></script></head>
<body><h1 id="h">${title}</h1><img id="pic" src="asset.png" width="16" height="16"><div id="probe"></div>${extra}</body></html>`;

// Every HTML fixture's referenced assets are written beside it, so "the relative asset resolved"
// is a real observation rather than a 404 the page would survive.
function writeAssets(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'asset.css'), '#h{color:rgb(10,200,120)}');
  fs.writeFileSync(path.join(dir, 'asset.js'), "document.getElementById('probe').textContent='asset-js-ran';");
  fs.writeFileSync(path.join(dir, 'asset.png'), PNG_1PX);
}

function writeHtmlBundle(dir, name, title) {
  writeAssets(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, HTML_DOC(title));
  return file;
}

async function captureWrite(st, paneName, file, { tool = 'Write', ok = true, event = 'PostToolUse', content = null, hookCommand = null, assets = true } = {}) {
  const pane = st.panes[paneName];
  if (!pane) throw new Error(`no fixture pane ${paneName}`);
  if (content !== null) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (assets && /\.html?$/.test(file)) writeAssets(path.dirname(file));
    fs.writeFileSync(file, content);
  }
  const cmd = hookCommand || st.hookCommand();
  const payload = postToolUse({ tool, file, ok, event, cwd: path.dirname(file) });
  const started = Date.now();
  const res = await runInstalledHook(cmd, payload, { pane, home: st.fakeHome, cwd: path.dirname(file) });
  return { res, payload, startedAt: started, pane, latencyFrom: started };
}

async function waitForTab(st, incarnation, titleOrPred, { timeoutMs = 10000 } = {}) {
  const pred = typeof titleOrPred === 'function' ? titleOrPred : (x => x.title === titleOrPred);
  return waitFor(async () => {
    const r = await st.companion(incarnation);
    if (r.status !== 200 || !r.json) return false;
    const tab = (r.json.tabs || []).find(pred);
    return tab ? { tab, body: r.json } : false;
  }, { timeoutMs, everyMs: 250, what: `an automatic tab for ${typeof titleOrPred === 'function' ? 'predicate' : titleOrPred}` });
}

async function tabTitles(st, incarnation, presentation) {
  const r = await st.companion(incarnation, presentation);
  if (r.status !== 200) throw new Error(`companion projection failed: ${r.status} ${r.text.slice(0, 200)}`);
  return { titles: (r.json.tabs || []).map(x => x.title), body: r.json };
}

// A runtime owned by a fixture session: the listener is a verified descendant of that session's
// pane. `port` pins the listen port so a freed runtime port can be genuinely reused.
async function paneRuntime(st, paneName, { app = null, port = 0 } = {}) {
  throwIfCancelled('starting a pane runtime');
  const upstream = app || await startUpstreamApp({ tag: paneName });
  const fwdFile = path.join(st.base, `fwd-${paneName}-${crypto.randomBytes(3).toString('hex')}.cjs`);
  const portFile = `${fwdFile}.port`;
  fs.writeFileSync(fwdFile, `const http=require('http'),fs=require('fs');
const target=${upstream.port};const want=Number(process.argv[3]||0);
const srv=http.createServer((req,res)=>{const u=http.request({host:'127.0.0.1',port:target,method:req.method,path:req.url,headers:req.headers,agent:false},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});u.on('error',()=>{try{res.writeHead(502);res.end();}catch(e){}});req.pipe(u);});
srv.on('upgrade',(req,sock,head)=>{const u=http.request({host:'127.0.0.1',port:target,method:'GET',path:req.url,headers:req.headers,agent:false});
u.on('upgrade',(ur,us,uh)=>{let t='HTTP/1.1 101 Switching Protocols\\r\\n';for(let i=0;i<ur.rawHeaders.length;i+=2)t+=ur.rawHeaders[i]+': '+ur.rawHeaders[i+1]+'\\r\\n';sock.write(t+'\\r\\n');if(uh&&uh.length)sock.write(uh);if(head&&head.length)us.write(head);us.pipe(sock);sock.pipe(us);us.on('error',()=>sock.destroy());});
u.on('error',()=>sock.destroy());u.end();});
let tries=0;const go=()=>{srv.listen(want,'127.0.0.1');};
srv.on('error',()=>{tries+=1;if(tries>60){process.exit(1);}setTimeout(go,250);});
srv.on('listening',()=>{fs.writeFileSync(process.argv[2],String(srv.address().port)+' '+process.pid);});
go();process.on('SIGHUP',()=>{});`);
  st.tmux.tmux('new-window', '-d', '-t', `=${paneName}:`, '-c', st.base, `sh -c '${process.execPath} ${fwdFile} ${portFile} ${port}; sleep 900'`);
  const [portStr, pid] = await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').trim().split(' '), { timeoutMs: 25000, what: 'the pane runtime listener' });
  const bound = Number(portStr);
  track('closers', async () => { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } });
  return { port: bound, pid: Number(pid), upstream, origin: `http://127.0.0.1:${bound}`, pane: st.panes[paneName] };
}

async function registerRuntime(st, incarnation, port, { resource = '/', strength = undefined, source = 'open', token } = {}) {
  return st.visualApi('POST', '/outputs', {
    ...(token ? { token } : {}),
    body: {
      binding: { incarnation },
      event: { id: `rt-${crypto.randomBytes(6).toString('hex')}`, source },
      locator: { type: 'url', url: `http://127.0.0.1:${port}${resource}` },
      ...(strength ? { strength } : {}),
    },
  });
}

async function registerDeployedUrl(st, incarnation, url, title) {
  return st.visualApi('POST', '/outputs', {
    body: { binding: { incarnation }, event: { id: `ext-${crypto.randomBytes(5).toString('hex')}`, source: 'open' }, locator: { type: 'url', url }, ...(title ? { title } : {}) },
  });
}

// ── driving the shipped UI in real Chromium ────────────────────────────────────────────────────
// Every new page the browser opens is recorded from the moment the desktop loads, so automatic
// companion opening is observed rather than forced by an extra click.
async function openDesktop(ctx, st) {
  requireEntry('desktopHtml', 'desktopJs');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  if (!ctx.__popups) {
    ctx.__popups = [];
    ctx.on('page', p => ctx.__popups.push(p));
  }
  await page.goto(`${st.matrix.origin}/desktop.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#project-list .project-item', { timeout: 25000 });
  page.vcErrors = errors;
  return page;
}

function companionPages(ctx, st) {
  return (ctx.__popups || []).filter(p => !p.isClosed() && p.url().startsWith(st.helper.shellOrigin));
}

// Selects a session and returns any companion window that opening the session produced. The popup
// listener is already installed (openDesktop), so a window the desktop opens automatically on the
// user gesture is caught here; nothing is clicked to force it.
async function selectSession(ctx, st, page, name, { keyboard = null, expectCompanion = false, timeoutMs = 20000 } = {}) {
  const before = companionPages(ctx, st).length;
  const previousTitle = await page.$eval('#chat-title', e => e.textContent).catch(() => '');
  if (keyboard) {
    await page.keyboard.press(keyboard);
    await page.waitForFunction(prev => {
      const v = document.getElementById('chat-view');
      const title = document.getElementById('chat-title');
      return v && v.style.display !== 'none' && title && title.textContent.length > 0 && title.textContent !== prev;
    }, previousTitle, { timeout: 15000 });
  } else {
    await page.click(`.project-item[data-session="${name}"] .project-content`);
    await page.waitForFunction(n => {
      const v = document.getElementById('chat-view');
      return v && v.style.display !== 'none' && document.querySelector(`.project-item[data-session="${n}"]`) !== null;
    }, name, { timeout: 15000 });
  }
  const title = await page.$eval('#chat-title', e => e.textContent);
  let shell = null;
  if (expectCompanion) {
    await waitFor(() => companionPages(ctx, st).length > before, { timeoutMs, everyMs: 150, what: 'the companion window to open automatically on the selection gesture' });
    shell = companionPages(ctx, st)[companionPages(ctx, st).length - 1];
    await shell.waitForLoadState('domcontentloaded');
    await shell.waitForSelector('#companion', { timeout: timeoutMs });
  }
  return { title, shell, openedCount: companionPages(ctx, st).length, openedBefore: before };
}

// The explicit recovery affordance, used only after a deliberate close or a denied popup.
async function openCompanionExplicit(ctx, st, page, { expectBlocked = false, timeoutMs = 20000 } = {}) {
  await page.waitForSelector('#chat-header #companion-open', { timeout: 15000 });
  const before = companionPages(ctx, st).length;
  await page.click('#chat-header #companion-open');
  if (expectBlocked) {
    await page.waitForFunction(() => {
      const b = document.querySelector('#companion-open');
      return b && (b.dataset.state === 'blocked' || b.dataset.state === 'unavailable');
    }, null, { timeout: timeoutMs });
    return null;
  }
  await waitFor(() => companionPages(ctx, st).length > before, { timeoutMs, everyMs: 150, what: 'the companion window to reopen on the explicit action' });
  const shell = companionPages(ctx, st)[companionPages(ctx, st).length - 1];
  await shell.waitForLoadState('domcontentloaded');
  await shell.waitForSelector('#companion', { timeout: timeoutMs });
  return shell;
}

async function shellState(shell) {
  return shell.evaluate(() => {
    const root = document.getElementById('companion');
    const strip = document.getElementById('tab-strip');
    const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    const tabs = [...document.querySelectorAll('#tab-strip [role="tab"]')].map(t => {
      const label = t.querySelector('.tab-label') || t;
      const cs = getComputedStyle(label);
      const close = t.querySelector('.tab-close');
      return {
        id: t.dataset.outputId,
        label: label.textContent.trim(),
        accessibleName: t.getAttribute('aria-label') || label.textContent.trim(),
        selected: t.getAttribute('aria-selected') === 'true',
        kind: t.dataset.kind || null,
        shared: t.dataset.shared === '1' || t.dataset.shared === 'true',
        pinned: t.dataset.pinned || null,
        availability: t.dataset.availability || null,
        closeLabel: close ? close.getAttribute('aria-label') : null,
        closeBox: close ? rect(close) : null,
        box: rect(t),
        // Visual truncation: either the label overflows its box with an ellipsis rule, or the
        // rendered text is itself shortened. Either is a correct implementation.
        overflowing: label.scrollWidth > label.clientWidth + 1,
        textOverflow: cs.textOverflow,
        clippedByStrip: strip ? t.getBoundingClientRect().right > strip.getBoundingClientRect().right + 1 : false,
      };
    });
    const banner = document.getElementById('banner');
    const preview = document.getElementById('preview');
    return {
      state: root ? root.dataset.state : null,
      handshakeNonce: typeof window.__vcHandshakeNonce === 'string' ? window.__vcHandshakeNonce : null,
      session: (document.getElementById('session-name') || {}).textContent || null,
      project: (document.getElementById('project-name') || {}).textContent || null,
      headingVisible: !!(document.getElementById('session-heading') && document.getElementById('session-heading').offsetHeight > 0),
      tabs,
      selected: (tabs.find(t => t.selected) || {}).id || null,
      renderState: document.getElementById('render-state') ? document.getElementById('render-state').dataset.state : null,
      banner: banner && banner.offsetHeight > 0 ? { kind: banner.dataset.kind || null, text: banner.textContent.trim().slice(0, 300), retry: !!banner.querySelector('[data-action="retry"]'), repair: !!banner.querySelector('[data-action="repair"]') } : null,
      emptyVisible: !!(document.getElementById('empty-state') && document.getElementById('empty-state').offsetHeight > 0),
      tablistRole: !!document.querySelector('#tab-strip[role="tablist"]'),
      panelRole: !!document.querySelector('#content[role="tabpanel"]'),
      previewSandbox: preview ? preview.getAttribute('sandbox') : null,
      previewSrc: preview ? preview.src : null,
      overflow: (() => {
        const o = document.getElementById('overflow');
        return { present: !!o, visible: !!(o && o.offsetHeight > 0), scrollable: !!(strip && strip.scrollWidth > strip.clientWidth + 1) };
      })(),
      actions: ['pin-session', 'pin-project', 'unpin', 'forget', 'open-external', 'full-size', 'reopen', 'project-outputs']
        .reduce((acc, id) => { const el = document.getElementById(id); acc[id] = !!(el && el.offsetHeight > 0); return acc; }, {}),
      injectedImages: document.querySelectorAll('#tab-strip img').length,
    };
  });
}

// A content-level sample: not just labels, but what the preview is actually pointed at and
// showing. The late-delivery races assert on these, not on session names alone.
async function shellSample(shell) {
  const s = await shellState(shell).catch(() => null);
  if (!s) return null;
  let previewText = null;
  try {
    const handle = await shell.$('#preview');
    const frame = handle ? await handle.contentFrame() : null;
    if (frame) previewText = (await frame.evaluate(() => (document.body ? document.body.textContent : '')).catch(() => '')).trim().slice(0, 120);
  } catch { previewText = null; }
  return { session: s.session, labels: s.tabs.map(x => x.label), selected: s.selected, previewSrc: s.previewSrc, previewText, renderState: s.renderState, state: s.state };
}

// Samples content repeatedly for a bounded window (used while late data is being delivered).
async function sampleFor(shell, ms, everyMs = 120) {
  const out = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    out.push(await shellSample(shell));
    await sleep(everyMs);
  }
  return out.filter(Boolean);
}

async function waitShellTabs(shell, pred, { timeoutMs = 25000, what = 'shell tabs' } = {}) {
  const end = Date.now() + timeoutMs;
  let seen = null;
  for (;;) {
    seen = await shellState(shell);
    if (pred(seen)) return seen;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what} (saw state=${seen.state} tabs=${JSON.stringify(seen.tabs.map(t => t.label))} render=${seen.renderState})`);
    await sleep(200);
  }
}

async function clickShellTab(shell, outputId) {
  await shell.click(`#tab-strip [role="tab"][data-output-id="${outputId}"]`);
  await shell.waitForFunction(id => {
    const t = document.querySelector(`#tab-strip [role="tab"][data-output-id="${id}"]`);
    return t && t.getAttribute('aria-selected') === 'true';
  }, outputId, { timeout: 15000 });
}

// Keyboard-only tab activation: focus the strip, then walk with ArrowRight until the wanted tab is
// focused and activate it. Proves keyboard reachability (including tabs the strip has scrolled
// out of view), with no mouse involved.
async function keyboardActivateTab(shell, outputId, { maxSteps = 40 } = {}) {
  await shell.evaluate(() => {
    const first = document.querySelector('#tab-strip [role="tab"]');
    if (first) first.focus();
  });
  for (let i = 0; i <= maxSteps; i += 1) {
    const focused = await shell.evaluate(() => {
      const el = document.activeElement;
      return el ? { id: el.dataset ? el.dataset.outputId : null, role: el.getAttribute('role') } : null;
    });
    if (focused && focused.id === outputId) {
      await shell.keyboard.press('Enter');
      await shell.waitForFunction(id => {
        const t = document.querySelector(`#tab-strip [role="tab"][data-output-id="${id}"]`);
        return t && t.getAttribute('aria-selected') === 'true';
      }, outputId, { timeout: 10000 });
      return true;
    }
    await shell.keyboard.press('ArrowRight');
  }
  throw new Error(`keyboard navigation never reached tab ${outputId}`);
}

// Keyboard-only close of the active tab: Tab from the active tab onto its close control, Enter.
async function keyboardCloseActiveTab(shell) {
  const before = await shellState(shell);
  const activeId = before.selected;
  await shell.evaluate(id => {
    const t = document.querySelector(`#tab-strip [role="tab"][data-output-id="${id}"]`);
    if (t) t.focus();
  }, activeId);
  for (let i = 0; i < 4; i += 1) {
    await shell.keyboard.press('Tab');
    const onClose = await shell.evaluate(() => !!(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('tab-close')));
    if (onClose) {
      await shell.keyboard.press('Enter');
      await waitShellTabs(shell, s => !s.tabs.some(t => t.id === activeId), { what: 'the keyboard-closed tab to disappear' });
      return activeId;
    }
  }
  throw new Error('the active tab close control was not reachable with the keyboard');
}

async function previewFrame(shell, { timeoutMs = 25000 } = {}) {
  await shell.waitForFunction(() => {
    const f = document.getElementById('preview');
    return f && f.src && f.src !== 'about:blank';
  }, null, { timeout: timeoutMs });
  const handle = await shell.$('#preview');
  const frame = await handle.contentFrame();
  if (!frame) throw new Error('the preview iframe has no content frame');
  return frame;
}

// Opens one output through the shipped UI (automatic window on selection) and returns its frame.
async function openOutputInShell(ctx, st, sessionName, labelPred, { desktop = null, shell: existingShell = null } = {}) {
  const page = desktop || await openDesktop(ctx, st);
  let shell = existingShell;
  if (shell) await selectSession(ctx, st, page, sessionName);
  else ({ shell } = await selectSession(ctx, st, page, sessionName, { expectCompanion: true }));
  const s = await waitShellTabs(shell, x => x.tabs.some(labelPred), { what: 'the output tab' });
  const tab = s.tabs.find(labelPred);
  await clickShellTab(shell, tab.id);
  const frame = await previewFrame(shell);
  return { desktop: page, shell, frame, tab, previewOrigin: new URL(frame.url()).origin };
}

// ── coverage ledger (ground truth lives here, never in the code under test) ───────────────────
const ledger = {
  positives: [], negatives: [], observations: [], inventoryOnly: [],
  addPositive(f) { ledger.positives.push(f); return f; },
  addNegative(f) { ledger.negatives.push(f); return f; },
  observe(o) { ledger.observations.push(o); return o; },
  casesContributing() { return [...new Set(ledger.observations.map(o => o.case))]; },
};

// ───────────────────────────────────────────────────────────────────────────────────────────────
// CASES. Each receives t = { check, observe, context }. check() throws on the first failure so a
// case can never report a pass it did not observe.
// ───────────────────────────────────────────────────────────────────────────────────────────────
const CASES = {};

// R1 — one companion window follows the selected session, through races, reload, close and denial.
CASES['Companion::window'] = async (t) => {
  requireEntry('helperCli', 'shellDir', 'projection');
  const st = await stack({ tag: 'window', sessions: [{ name: 'vcwA', project: 'alpha' }, { name: 'vcwB', project: 'alpha' }] });
  const incA = await st.incarnationOf('vcwA');
  const incB = await st.incarnationOf('vcwB');
  const fileA = writeHtmlBundle(path.join(st.roots.alpha, 'a'), 'a.html', 'A-PAGE');
  const fileB = writeHtmlBundle(path.join(st.roots.alpha, 'b'), 'b.html', 'B-PAGE');
  await captureWrite(st, 'vcwA', fileA);
  await captureWrite(st, 'vcwB', fileB);
  const tabA = (await waitForTab(st, incA, 'a.html')).tab;
  const tabB = (await waitForTab(st, incB, 'b.html')).tab;

  const ctx = await newContext();
  const desktop = await openDesktop(ctx, st);

  // Automatic opening: the popup listener is already installed, nothing is clicked to force it.
  const first = await selectSession(ctx, st, desktop, 'vcwA', { expectCompanion: true });
  const shell = first.shell;
  t.check(first.openedBefore === 0 && first.openedCount === 1, `selecting a session opened exactly one companion automatically (before=${first.openedBefore}, after=${first.openedCount})`);
  t.check(await shell.evaluate(() => window.name) === 'matrix-companion', 'the companion uses one named window');
  const sA = await waitShellTabs(shell, s => s.tabs.some(x => x.label.includes('a.html')), { what: 'A tabs' });
  t.check(sA.session && sA.session.includes('vcwA'), 'the companion shows the selected session identity');
  t.check(!sA.tabs.some(x => x.label.includes('b.html')), "A's companion does not show B's output");

  // Reuse: selecting B must not open a second window.
  const second = await selectSession(ctx, st, desktop, 'vcwB');
  const sB = await waitShellTabs(shell, s => s.tabs.some(x => x.label.includes('b.html')), { what: 'B tabs after reuse' });
  t.check(second.openedCount === 1, `selecting B reused the one window (pages=${second.openedCount})`);
  t.check(!sB.tabs.some(x => x.label.includes('a.html')), 'the reused window dropped A outputs');

  // Keyboard navigation follows into the same window.
  const kb = await selectSession(ctx, st, desktop, null, { keyboard: 'Control+1' });
  const sKb = await waitShellTabs(shell, s => s.session && kb.title.includes(s.session.trim()), { what: 'the companion to follow keyboard selection' });
  t.observe('keyboardSelected', { desktopTitle: kb.title, shellSession: sKb.session, windows: kb.openedCount });
  t.check(kb.openedCount === 1, 'keyboard navigation still reuses the one window');

  // A/B content signatures: the races assert on what the preview actually shows, not on labels.
  const isBContent = sample => !!sample && (
    sample.labels.some(l => l.includes('b.html'))
    || String(sample.previewSrc || '').includes(tabB.id)
    || String(sample.previewText || '').includes('B-PAGE'));
  const violations = samples => samples.filter(x => x && String(x.session || '').includes('vcwA') && isBContent(x));

  // ── Race 1: a DELAYED CATALOG for B cannot display B or acknowledge it after A is active.
  // Sampling continues ACROSS the release, which is when the late answer actually arrives.
  await selectSession(ctx, st, desktop, 'vcwA');
  await waitShellTabs(shell, s => s.session.includes('vcwA'), { what: 'back on A' });
  st.proxy.reset();
  st.proxy.holdWhen(req => /\/companion/.test(req.url) && req.url.includes(incB));
  await selectSession(ctx, st, desktop, 'vcwB');
  const duringHold = await sampleFor(shell, 1200);
  await selectSession(ctx, st, desktop, 'vcwA');
  await waitShellTabs(shell, s => s.session.includes('vcwA') && s.tabs.some(x => x.label.includes('a.html')), { what: 'A active again' });
  const heldCatalog = st.proxy.heldCount();
  const releasedCatalog = st.proxy.releaseHeld();
  const afterRelease = await sampleFor(shell, 2500);
  const afterCatalog = await shellSample(shell);
  t.observe('race-catalog', {
    heldCatalog, releasedCatalog, session: afterCatalog.session, labels: afterCatalog.labels,
    previewText: afterCatalog.previewText, violationsDuringHold: violations(duringHold).length,
    violationsAfterRelease: violations(afterRelease).length, samplesAfterRelease: afterRelease.length,
  });
  t.check(heldCatalog > 0 && releasedCatalog > 0, `B's projection really was held and then delivered late (${heldCatalog} held, ${releasedCatalog} released)`);
  t.check(afterRelease.length >= 10, `content was sampled across the late delivery (${afterRelease.length} samples)`);
  t.check(violations(duringHold).length === 0, 'A never showed B content while B was pending');
  t.check(violations(afterRelease).length === 0, 'the late B catalog never put B content into A after it was delivered');
  t.check(!isBContent(afterCatalog) && afterCatalog.session.includes('vcwA'), 'A is intact after the late delivery');
  t.check(st.proxy.views().filter(v => v.raw.includes(tabB.id)).length === 0, "no view acknowledgement was sent for B's output");

  // ── Race 2: a DELAYED LAUNCH for B's OWN OUTPUT cannot render into A or acknowledge B.
  // The hold is scoped to B's session, and the held body is then proven to name B's output.
  st.proxy.reset();
  st.proxy.holdWhen(req => /\/render\/launch/.test(req.url) && req.url.includes(incB));
  await selectSession(ctx, st, desktop, 'vcwB');
  const sBtabs = await waitShellTabs(shell, s => s.session.includes('vcwB') && s.tabs.some(x => x.label.includes('b.html')), { timeoutMs: 25000, what: 'B selected with its tab for the launch race' });
  const bTabId = sBtabs.tabs.find(x => x.label.includes('b.html')).id;
  await shell.click(`#tab-strip [role="tab"][data-output-id="${bTabId}"]`).catch(() => {});
  const heldLaunchRecord = await waitFor(() => {
    const held = st.proxy.heldRecords().filter(r => /\/render\/launch/.test(r.path) && r.bodyRecorded);
    const forB = held.filter(r => r.body.includes(bTabId));
    return forB.length ? forB[0] : false;
  }, { timeoutMs: 25000, everyMs: 200, what: "a held launch whose recorded body names B's output" });
  await selectSession(ctx, st, desktop, 'vcwA');
  await waitShellTabs(shell, s => s.session.includes('vcwA'), { what: 'A active during the launch race' });
  const heldLaunch = st.proxy.heldCount();
  const releasedLaunch = st.proxy.releaseHeld();
  const afterLaunchSamples = await sampleFor(shell, 2500);
  const afterLaunch = await shellSample(shell);
  t.observe('race-launch', {
    heldLaunch, releasedLaunch, heldBodyNamesBOutput: heldLaunchRecord.body.includes(bTabId),
    session: afterLaunch.session, previewSrc: afterLaunch.previewSrc, previewText: afterLaunch.previewText,
    violationsAfterRelease: violations(afterLaunchSamples).length,
  });
  t.check(heldLaunch > 0 && releasedLaunch > 0, `a launch for B's output was held and then delivered late (${heldLaunch}/${releasedLaunch})`);
  t.check(heldLaunchRecord.body.includes(bTabId), "the held launch was specifically for B's output, not any launch");
  t.check(afterLaunch.session.includes('vcwA'), 'the obsolete launch did not switch the session back');
  t.check(violations(afterLaunchSamples).length === 0, "the late launch never rendered B's output inside A");
  t.check(!isBContent(afterLaunch), "A's preview is not showing B content after the late launch landed");
  t.check(st.proxy.views().filter(v => v.raw.includes(tabB.id)).length === 0, 'the late launch acknowledged no view for B');

  // ── Race 3: an OLD B EVENT, generated while B was active and DELIVERED after the switch to A,
  // cannot add tabs to A or acknowledge B. The event-driven refresh it triggers is held at the hop
  // until A is active, so the late delivery is injected and its arrival is observed, not assumed.
  st.proxy.reset();
  await selectSession(ctx, st, desktop, 'vcwB');
  await waitShellTabs(shell, s => s.session.includes('vcwB') && s.tabs.some(x => x.label.includes('b.html')), { what: 'B selected so its event stream is live' });
  const bEventStreams = await waitFor(() => {
    const n = st.proxy.count(/\/events/) + st.proxy.upgradeCount(/\/events/);
    return n > 0 ? n : false;
  }, { timeoutMs: 25000, everyMs: 250, what: "B's event stream to be opened through the hop" });
  // From here B's event-driven catalog refreshes cannot complete.
  st.proxy.holdWhen(req => /\/companion/.test(req.url) && req.url.includes(incB));
  const lateFile = path.join(st.roots.alpha, 'b', 'late-b.html');
  await captureWrite(st, 'vcwB', lateFile, { content: HTML_DOC('LATE B') });
  const lateTab = (await waitForTab(st, incB, 'late-b.html', { timeoutMs: 25000 })).tab;
  // The event for the new B output fires while B is still the active session.
  const heldBRefresh = await waitFor(() => (st.proxy.heldCount() > 0 ? st.proxy.heldCount() : false), { timeoutMs: 30000, everyMs: 250, what: "B's event-driven refresh to be held while B is active" });
  await selectSession(ctx, st, desktop, 'vcwA');
  const aBefore = await waitShellTabs(shell, s => s.session.includes('vcwA'), { what: 'A active before the late B delivery' });
  const aBeforeLabels = aBefore.tabs.map(x => x.label).sort();
  const deliveredLate = st.proxy.releaseHeld();
  const lateSamples = await sampleFor(shell, 3000);
  const aAfter = await shellSample(shell);
  const lateDelivery = st.proxy.calls(/\/companion/).filter(x => x.injected === 'held' && x.respondedAt !== null);
  t.observe('race-sse', {
    bEventStreams, heldBRefresh, deliveredLate, lateOutput: lateTab.id,
    lateDeliveryStatuses: lateDelivery.map(x => x.status), aBefore: aBeforeLabels, aAfter: aAfter.labels,
    violations: violations(lateSamples).length, lateLabelLeak: lateSamples.filter(x => x.labels.some(l => l.includes('late-b.html'))).length,
  });
  t.check(bEventStreams > 0, "B's event channel really existed at the hop (the injection is not hypothetical)");
  t.check(heldBRefresh > 0 && deliveredLate > 0, `B's refresh was held while B was active and delivered after the switch (${heldBRefresh}/${deliveredLate})`);
  t.check(lateDelivery.length > 0 && lateDelivery.some(x => x.status === 200), `the late B answer really reached the client (statuses ${lateDelivery.map(x => x.status).join(',')})`);
  t.check(aAfter.labels.sort().join(',') === aBeforeLabels.join(','), `A's tab set is unchanged by the late B delivery (${aAfter.labels.join(',')})`);
  t.check(lateSamples.every(x => !x.labels.some(l => l.includes('late-b.html'))), "the late B output never appeared as a tab in A");
  t.check(violations(lateSamples).length === 0, 'A never showed B content across the late delivery');
  t.check(aAfter.session.includes('vcwA'), 'the late B event did not switch the session');
  t.check(st.proxy.views().filter(v => v.raw.includes(lateTab.id)).length === 0, 'the late B event acknowledged no view');

  // Desktop reload re-handshakes with the already-open companion.
  const nonceBefore = (await shellState(shell)).handshakeNonce;
  await desktop.reload({ waitUntil: 'domcontentloaded' });
  await desktop.waitForSelector('#project-list .project-item', { timeout: 25000 });
  const afterReload = await selectSession(ctx, st, desktop, 'vcwB');
  const sReload = await waitShellTabs(shell, s => s.session.includes('vcwB') && s.tabs.some(x => x.label.includes('b.html')), { timeoutMs: 30000, what: 'the post-reload handshake' });
  t.observe('afterReload', { session: sReload.session, windows: afterReload.openedCount, nonceChanged: sReload.handshakeNonce !== nonceBefore });
  t.check(afterReload.openedCount <= 2, `reload left no duplicate companion windows (${afterReload.openedCount})`);
  t.check(typeof sReload.handshakeNonce === 'string' && sReload.handshakeNonce.length > 0, 'the reloaded desktop re-handshook with a live nonce');

  // A deliberately closed window is not reopened by background polling; explicit Open restores it.
  await shell.close();
  await sleep(9000);
  t.check(companionPages(ctx, st).length === 0, `a closed companion stayed closed (${companionPages(ctx, st).length} stray windows)`);
  const reopened = await openCompanionExplicit(ctx, st, desktop);
  t.check(!!reopened, 'explicit Open companion restores the window');
  await waitShellTabs(reopened, s => s.tabs.length > 0, { what: 'restored tabs' });

  // Popup denial: a retryable state, and the desktop keeps working.
  const blockedCtx = await newContext();
  await blockedCtx.addInitScript(() => { window.open = () => null; });
  const blockedDesktop = await openDesktop(blockedCtx, st);
  await selectSession(blockedCtx, st, blockedDesktop, 'vcwA');
  const blockedState = await waitFor(async () => {
    const s = await blockedDesktop.$eval('#companion-open', b => ({ state: b.dataset.state, text: b.textContent.trim(), disabled: b.disabled })).catch(() => null);
    return s && ['blocked', 'unavailable'].includes(s.state) ? s : false;
  }, { timeoutMs: 20000, everyMs: 300, what: 'the desktop to report a denied popup' });
  t.observe('popupDenied', blockedState);
  t.check(companionPages(blockedCtx, st).length === 0, 'a denied popup produced no companion page');
  t.check(!blockedState.disabled, 'popup denial offers a retry, not a dead end');
  const blockedRetry = await openCompanionExplicit(blockedCtx, st, blockedDesktop, { expectBlocked: true });
  t.check(blockedRetry === null, 'retrying under a denied popup stays honest');
  await selectSession(blockedCtx, st, blockedDesktop, 'vcwB');
  t.check(await blockedDesktop.$eval('#chat-title', e => e.textContent.length > 0), 'the desktop still works after popup denial');

  // Helper down: honest offline/unavailable, never a healthy empty.
  await st.helper.stop();
  await sleep(600);
  const downCtx = await newContext();
  const downDesktop = await openDesktop(downCtx, st);
  const downSelect = await selectSession(downCtx, st, downDesktop, 'vcwA');
  let downShell = companionPages(downCtx, st)[0] || null;
  if (!downShell) { await sleep(2000); downShell = companionPages(downCtx, st)[0] || null; }
  if (downShell) {
    const sDown = await waitShellTabs(downShell, s => s.state === 'offline' || (s.banner && ['offline', 'error', 'auth'].includes(s.banner.kind)), { timeoutMs: 20000, what: 'an offline shell state' });
    t.observe('helperDownShell', { state: sDown.state, banner: sDown.banner });
    t.check(sDown.state !== 'empty' && !sDown.emptyVisible, 'a down helper is not reported as an empty session');
  } else {
    const s = await waitFor(async () => {
      const v = await downDesktop.$eval('#companion-open', b => b.dataset.state).catch(() => null);
      return ['blocked', 'unavailable'].includes(v) ? v : false;
    }, { timeoutMs: 20000, everyMs: 300, what: 'a retryable desktop state while the helper is down' });
    t.observe('helperDownDesktop', { state: s, selected: downSelect.title });
    t.check(true, `a down helper yields a retryable desktop state (${s})`);
  }
  t.check((await downDesktop.$eval('#chat-header', e => e.offsetHeight)) > 0, 'the chat header survived the helper outage');

  // ── Forged selection messages: a captured-real-nonce positive control, then exactly one varied
  // factor per negative, so nonce rejection cannot account for the origin and source negatives.
  const st2 = await stack({ tag: 'window-forge', sessions: [{ name: 'vcfA', project: 'alpha' }, { name: 'vcfB', project: 'alpha' }] });
  const incF = await st2.incarnationOf('vcfA');
  const incF2 = await st2.incarnationOf('vcfB');
  await captureWrite(st2, 'vcfA', writeHtmlBundle(path.join(st2.roots.alpha, 'f'), 'f.html', 'F-PAGE'));
  await captureWrite(st2, 'vcfB', writeHtmlBundle(path.join(st2.roots.alpha, 'g'), 'g.html', 'G-PAGE'));
  await waitForTab(st2, incF, 'f.html');
  await waitForTab(st2, incF2, 'g.html');
  const ctx2 = await newContext();
  const d2 = await openDesktop(ctx2, st2);
  const open2 = await selectSession(ctx2, st2, d2, 'vcfA', { expectCompanion: true });
  const shell2 = open2.shell;
  const base2 = await waitShellTabs(shell2, s => s.tabs.some(x => x.label.includes('f.html')), { what: 'the forgery baseline' });
  const nonce = base2.handshakeNonce;
  t.observe('handshakeNonce', { captured: typeof nonce === 'string', length: typeof nonce === 'string' ? nonce.length : 0 });
  t.check(typeof nonce === 'string' && nonce.length >= 8, 'the live handshake nonce is observable, so forgeries can vary one factor at a time');

  // Sequence numbers must be compatible with the shell's own applied sequence, or a test message
  // would make the desktop's next real selection look stale. Every message below is derived from
  // the live applied sequence, and each negative is preceded by its OWN fresh valid control.
  const lastSeq = () => shell2.evaluate(() => (typeof window.__vcLastSelectionSeq === 'number' ? window.__vcLastSelectionSeq : null));
  const seq0 = await lastSeq();
  t.observe('selectionSequence', { initial: seq0, nonceLength: typeof nonce === 'string' ? nonce.length : 0 });
  t.check(typeof seq0 === 'number', 'the shell exposes its last applied selection sequence, so test messages cannot desynchronise it');

  const dispatch = (mode, target, seq) => shell2.evaluate(async ({ inc, sessionName, matrixOrigin, realNonce, mode: m, seq: s }) => {
    const payload = { type: 'vc-select', seq: s, incarnation: inc, session: sessionName, project: 'alpha', nonce: realNonce };
    const frame = document.createElement('iframe');
    frame.src = 'about:blank';
    document.body.appendChild(frame);
    const opts = { data: payload, origin: matrixOrigin, source: window.opener };
    if (m === 'foreign-origin') opts.origin = 'http://evil.test';
    if (m === 'wrong-source') opts.source = frame.contentWindow;
    if (m === 'wrong-nonce') opts.data = { ...payload, nonce: `${realNonce}-tampered` };
    window.dispatchEvent(new MessageEvent('message', opts));
    return m;
  }, { inc: target.inc, sessionName: target.name, matrixOrigin: st2.matrix.origin, realNonce: nonce, mode, seq });

  const A = { inc: incF, name: 'vcfA', label: 'f.html' };
  const B = { inc: incF2, name: 'vcfB', label: 'g.html' };
  const control = async (target) => {
    const seq = (await lastSeq()) + 1;
    await dispatch('positive-control', target, seq);
    const s = await waitShellTabs(shell2, x => x.session.includes(target.name) && x.tabs.some(y => y.label.includes(target.label)), { timeoutMs: 20000, what: `the positive control to switch to ${target.name}` });
    const applied = await lastSeq();
    t.check(applied === seq, `the control message was applied with its own sequence (${applied} === ${seq})`);
    return s;
  };

  // A fresh valid control before each negative proves the negative's refusal is attributable to
  // the single factor it varies, and keeps the sequence monotonic for the real desktop.
  const forgeryResults = {};
  const plan = [['foreign-origin', B, A], ['wrong-source', A, B], ['wrong-nonce', B, A]];
  for (const [mode, controlTarget, forgedTarget] of plan) {
    await control(controlTarget);
    const seqBefore = await lastSeq();
    await dispatch(mode, forgedTarget, seqBefore + 1);
    await sleep(1500);
    const s = await shellState(shell2);
    const seqAfter = await lastSeq();
    forgeryResults[mode] = { controlledTo: controlTarget.name, forgedTo: forgedTarget.name, session: s.session, labels: s.tabs.map(x => x.label), seqBefore, seqAfter };
    t.check(s.session.includes(controlTarget.name), `a ${mode} selection message did not switch the session away from the controlled one (${s.session})`);
    t.check(!s.tabs.some(x => x.label.includes(forgedTarget.label)), `a ${mode} selection message did not expose ${forgedTarget.name}'s output`);
    t.check(seqAfter === seqBefore, `a ${mode} message was not applied, so the sequence did not advance (${seqBefore} -> ${seqAfter})`);
    if (mode !== 'wrong-nonce') {
      // Re-prove the nonce was valid in this attempt, so only the varied factor can explain it.
      const stillValid = (await shellState(shell2)).handshakeNonce;
      t.check(stillValid === nonce, `the handshake nonce was unchanged during the ${mode} attempt (only ${mode} differed)`);
    }
  }
  t.observe('forgedSelections', forgeryResults);

  // The real desktop must still drive the shell after the injected messages: the sequences the
  // test used were derived from the shell's own counter, so nothing was desynchronised.
  const realTarget = forgeryResults['wrong-nonce'].controlledTo === 'vcfB' ? 'vcfA' : 'vcfB';
  await selectSession(ctx2, st2, d2, realTarget);
  const realAfter = await waitShellTabs(shell2, x => x.session.includes(realTarget), { timeoutMs: 25000, what: 'the real desktop selection to be applied after the injected messages' });
  t.observe('realSelectionAfterForgery', { target: realTarget, session: realAfter.session, seq: await lastSeq() });
  t.check(realAfter.session.includes(realTarget), 'a real desktop selection still works after the injected test messages');
};

// R2 — automatic tabs are the selected session's associations, nothing else.
CASES['Companion::session_tabs'] = async (t) => {
  requireEntry('projection');
  const { projectSession } = require(abs(ENTRY.projection));
  const st = await stack({ tag: 'tabs', sessions: [{ name: 'vctA', project: 'alpha' }, { name: 'vctB', project: 'alpha' }, { name: 'vctC', project: 'beta' }] });
  const incA = await st.incarnationOf('vctA');
  const incB = await st.incarnationOf('vctB');
  const incC = await st.incarnationOf('vctC');

  const aHtml = path.join(st.roots.alpha, 'a', 'report-a.html');
  const aPdf = path.join(st.roots.alpha, 'a', 'paper-a.pdf');
  const bPng = path.join(st.roots.alpha, 'b', 'shot-b.png');
  const wA1 = await captureWrite(st, 'vctA', aHtml, { content: HTML_DOC('A REPORT') });
  const wA2 = await captureWrite(st, 'vctA', aPdf, { content: PDF_BYTES });
  const wB1 = await captureWrite(st, 'vctB', bPng, { tool: 'MultiEdit', content: PNG_1PX });
  const hitA1 = await waitForTab(st, incA, 'report-a.html');
  await waitForTab(st, incA, 'paper-a.pdf');
  const hitB1 = await waitForTab(st, incB, 'shot-b.png');
  for (const [id, pane, started] of [['a-html', 'vctA', wA1.startedAt], ['a-pdf', 'vctA', wA2.startedAt], ['b-png', 'vctB', wB1.startedAt]]) {
    ledger.addPositive({ id, kind: 'file', session: pane, project: 'alpha', why: 'installed-hook write evidence' });
    ledger.observe({ fixture: id, case: 'session_tabs', associatedTo: [pane], latencyMs: Date.now() - started, outcome: 'associated' });
  }

  // B also owns a runtime; A must never see it.
  const rt = await paneRuntime(st, 'vctB');
  const reg = await registerRuntime(st, incB, rt.port);
  t.check(reg.status === 201 || reg.status === 200, `B's runtime registered (${reg.status} ${reg.text.slice(0, 120)})`);
  const hitRt = await waitForTab(st, incB, x => x.kind === 'web' && /localhost:/.test(x.title));
  ledger.addPositive({ id: 'b-runtime', kind: 'runtime', session: 'vctB', project: 'alpha', why: 'process-owned listener discovery' });
  ledger.observe({ fixture: 'b-runtime', case: 'session_tabs', associatedTo: ['vctB'], latencyMs: 0, outcome: 'associated' });

  // Negatives: an unattributed newer project HTML, and a quoted URL hint for an UNOWNED listener.
  const orphan = writeHtmlBundle(path.join(st.roots.alpha, 'orphan'), 'orphan-newer.html', 'ORPHAN');
  fs.utimesSync(orphan, new Date(), new Date());
  const unowned = await startUpstreamApp({ tag: 'unowned-hint' });
  const hint = await st.visualApi('POST', '/outputs', {
    body: { binding: { incarnation: incB }, event: { id: `hint-${crypto.randomBytes(4).toString('hex')}`, source: 'hint' }, strength: 'hint', locator: { type: 'url', url: `http://127.0.0.1:${unowned.port}/` } },
  });
  t.observe('hintRegistration', { status: hint.status, eligible: hint.json && hint.json.eligible, availability: hint.json && hint.json.availability, unownedPort: 'test-owned listener, no pane ancestry' });
  ledger.addNegative({ id: 'unowned-scan', kind: 'html', why: 'scanned only, no session evidence' });
  ledger.addNegative({ id: 'quoted-url-hint', kind: 'web', why: 'quoted URL for a listener no session owns' });

  await waitFor(async () => {
    const c = await st.catalog(incA);
    return c.json && [...(c.json.outputs || []), ...(c.json.candidates || [])].some(o => o.title === 'orphan-newer.html');
  }, { timeoutMs: 25000, what: 'the scanner to see the unowned file' });

  const A = await tabTitles(st, incA);
  const B = await tabTitles(st, incB);
  const C = await tabTitles(st, incC);
  t.observe('automaticTabs', { A: A.titles, B: B.titles, C: C.titles });
  t.check(A.titles.includes('report-a.html') && A.titles.includes('paper-a.pdf'), "A's own outputs are automatic tabs");
  t.check(!A.titles.includes('shot-b.png'), "B's PNG is not an automatic tab for A");
  t.check(!A.titles.some(x => /localhost:/.test(x)), "B's runtime is not an automatic tab for A");
  t.check(!A.titles.includes('orphan-newer.html'), 'a scanned, unattributed project file is not an automatic tab');
  t.check(B.titles.includes('shot-b.png') && B.titles.some(x => /localhost:/.test(x)), "B's own output and runtime are automatic tabs for B");
  t.check(!B.titles.includes('report-a.html') && !B.titles.includes('paper-a.pdf'), "A's outputs are not automatic tabs for B");
  t.check(!B.titles.some(x => x.includes(String(unowned.port))), 'the quoted URL hint is not an automatic tab');
  t.check(C.titles.length === 0 && C.body.selectedOutputId === null, 'the different-project session has an honest empty automatic set with no fallback default');

  // Project inventory offers the shared file; candidates are explanatory only, never renderable.
  const inv = A.body.inventory || {};
  const invTitles = (inv.outputs || []).map(o => o.title);
  t.observe('inventory', { outputs: invTitles, candidates: (inv.candidates || []).map(o => ({ title: o.title, eligible: o.eligible })) });
  t.check(invTitles.includes('orphan-newer.html'), 'the scanned file is offered in Project outputs');
  t.check((inv.candidates || []).every(o => o.eligible === false), 'candidates are never presented as renderable');
  const candidate = (await st.companion(incB)).json.inventory.candidates[0];
  t.check(!!candidate, 'the quoted URL hint produced a candidate entry');
  const candLaunch = await st.renderLaunch(incB, { outputId: candidate.id, contentRevision: candidate.contentRevision, resource: '/' });
  t.observe('candidateLaunch', { status: candLaunch.status, code: candLaunch.json && candLaunch.json.error && candLaunch.json.error.code });
  t.check(candLaunch.status >= 400, 'an unconfirmed candidate cannot be launched for rendering');
  ledger.inventoryOnly.push({ id: 'unowned-scan', title: 'orphan-newer.html', shownAs: 'project inventory' });

  // Explicit shared open appears only in the session that opened it.
  const orphanOut = (inv.outputs || []).find(o => o.title === 'orphan-newer.html');
  const openedA = await tabTitles(st, incA, { openedOutputIds: [orphanOut.id], lastSelectedOutputId: orphanOut.id });
  const openedB = await tabTitles(st, incB, { openedOutputIds: [] });
  t.check(openedA.titles.includes('orphan-newer.html'), 'an explicitly opened project output becomes a tab in that session');
  const sharedTab = openedA.body.tabs.find(x => x.title === 'orphan-newer.html');
  t.check(sharedTab && sharedTab.shared === true, 'the explicitly opened project output is labelled shared');
  t.check(!openedB.titles.includes('orphan-newer.html'), "the other session does not inherit A's explicit open");

  // Project lastViewed set from B must never choose A's default.
  const bOwn = hitB1.tab;
  const viewB = await st.view(incB, bOwn.id, 'rendered');
  t.check(viewB.status === 200 && viewB.json && viewB.json.lastViewedUpdated === true, `B's rendered acknowledgement was accepted by the inherited contract (${viewB.status} ${viewB.text.slice(0, 160)})`);
  const catA = await st.catalog(incA);
  t.observe('projectLastViewed', { viewStatus: viewB.status, preferences: catA.json.preferences });
  const A2 = await tabTitles(st, incA);
  t.check(catA.json.preferences.lastViewed === bOwn.id, 'the legacy project lastViewed really was set by B (the next check is not vacuous)');
  t.check(A2.body.selectedOutputId !== bOwn.id, "project lastViewed from B did not become A's default");
  t.check(!A2.titles.includes('shot-b.png'), "B's viewed output still is not an A tab");

  // The frozen seam really is the production projection.
  const seam = projectSession(
    { outputs: catA.json.outputs, candidates: catA.json.candidates, selectedOutputId: catA.json.selectedOutputId, preferences: catA.json.preferences },
    { associatedOutputIds: A2.body.tabs.filter(x => !x.shared).map(x => x.id), openedOutputIds: [], closedOutputIds: [], lastSelectedOutputId: null },
  );
  t.observe('seamComparison', { service: A2.body.tabIds, seam: seam.tabIds });
  t.check(Array.isArray(A2.body.tabIds) && A2.body.tabIds.join(',') === seam.tabIds.join(','), 'the service projection matches the frozen pure projection');

  // The browser cannot assert an association.
  const forged = await st.visualApi('POST', `/companion?incarnation=${incA}`, { body: { presentation: { openedOutputIds: [], closedOutputIds: [], lastSelectedOutputId: null }, associatedOutputIds: [bOwn.id] } });
  t.observe('clientAssertedAssociation', { status: forged.status, code: forged.json && forged.json.error && forged.json.error.code });
  t.check(forged.status === 422, 'a client-supplied association field is refused, not honoured');

  // Shared-revision evidence: the SAME bytes written by A and by B associate both.
  const sharedFile = path.join(st.roots.alpha, 'shared', 'both.html');
  const sharedBytes = HTML_DOC('BOTH SESSIONS');
  const sw1 = await captureWrite(st, 'vctA', sharedFile, { content: sharedBytes });
  await waitForTab(st, incA, 'both.html');
  const latencyA = Date.now() - sw1.startedAt;
  const sw2 = await captureWrite(st, 'vctB', sharedFile, { content: sharedBytes });
  await waitForTab(st, incB, 'both.html');
  const latencyB = Date.now() - sw2.startedAt;
  const afterA = await tabTitles(st, incA);
  const afterB = await tabTitles(st, incB);
  t.observe('sharedRevision', { A: afterA.titles, B: afterB.titles, latencyA, latencyB });
  t.check(afterA.titles.includes('both.html'), 'A keeps its association for the shared revision');
  t.check(afterB.titles.includes('both.html'), 'B also associates the shared revision');
  ledger.addPositive({ id: 'shared-revision', kind: 'html', session: 'vctA+vctB', project: 'alpha', why: 'both sessions have evidence for the same revision' });
  ledger.observe({ fixture: 'shared-revision', case: 'session_tabs', associatedTo: ['vctA'], latencyMs: latencyA, outcome: 'associated' });
  ledger.observe({ fixture: 'shared-revision', case: 'session_tabs', associatedTo: ['vctB'], latencyMs: latencyB, outcome: 'associated' });

  // A new, unproven revision invalidates the evidence links instead of inheriting authorship.
  fs.writeFileSync(sharedFile, HTML_DOC('CHANGED BY NOBODY'));
  const invalidated = await waitFor(async () => {
    const a = await tabTitles(st, incA);
    const b = await tabTitles(st, incB);
    return (!a.titles.includes('both.html') && !b.titles.includes('both.html')) ? { a: a.titles, b: b.titles } : false;
  }, { timeoutMs: 25000, everyMs: 500, what: 'the evidence links to invalidate on a new revision' });
  t.observe('revisionInvalidated', invalidated);
  ledger.addNegative({ id: 'unproven-revision', kind: 'html', why: 'bytes changed with no supporting evidence' });
  ledger.observe({ fixture: 'unproven-revision', case: 'session_tabs', associatedTo: [], latencyMs: 0, outcome: 'unassociated' });
  t.observe('ids', { aHtml: hitA1.tab.id, runtime: hitRt.tab.id });
};

// R3 — tab selection, close/reopen, scoped pins, Forget and honest view acknowledgements.
CASES['Companion::tab_actions'] = async (t) => {
  const st = await stack({ tag: 'actions', sessions: [{ name: 'vcaA', project: 'alpha' }, { name: 'vcaB', project: 'alpha' }] });
  const incA = await st.incarnationOf('vcaA');
  const incB = await st.incarnationOf('vcaB');
  const dir = path.join(st.roots.alpha, 'act');
  const f1 = path.join(dir, 'one.html');
  const f2 = path.join(dir, 'two.pdf');
  const f3 = path.join(dir, 'three.png');
  const f4 = path.join(dir, 'doomed.html');
  await captureWrite(st, 'vcaA', f1, { content: HTML_DOC('ONE') });
  await captureWrite(st, 'vcaA', f2, { content: PDF_BYTES });
  await captureWrite(st, 'vcaA', f3, { tool: 'Edit', content: PNG_1PX });
  await captureWrite(st, 'vcaA', f4, { content: HTML_DOC('DOOMED') });
  for (const name of ['one.html', 'two.pdf', 'three.png', 'doomed.html']) await waitForTab(st, incA, name);

  const ctx = await newContext();
  const desktop = await openDesktop(ctx, st);
  const { shell } = await selectSession(ctx, st, desktop, 'vcaA', { expectCompanion: true });
  let s = await waitShellTabs(shell, x => x.tabs.length >= 4, { what: 'four tabs' });
  const byLabel = lbl => s.tabs.find(x => x.label.includes(lbl));
  t.observe('initialTabs', s.tabs.map(x => ({ label: x.label, kind: x.kind, selected: x.selected })));

  // Click among the tabs.
  for (const lbl of ['two.pdf', 'three.png', 'one.html']) {
    const tab = byLabel(lbl);
    t.check(!!tab, `tab ${lbl} is present`);
    await clickShellTab(shell, tab.id);
    s = await shellState(shell);
    t.check(s.selected === tab.id, `clicking ${lbl} selects it`);
  }

  // ── Honest acknowledgement, measured from REAL renders in the browser.
  st.proxy.reset();
  const lvStart = (await st.catalog(incA)).json.preferences.lastViewed;
  const oneTab = byLabel('one.html');
  await clickShellTab(shell, oneTab.id);
  const frame = await previewFrame(shell);
  await frame.waitForFunction(() => document.getElementById('probe') && document.getElementById('probe').textContent === 'asset-js-ran', null, { timeout: 25000 });
  await waitShellTabs(shell, x => x.renderState === 'rendered', { what: 'the shell to report a real render' });
  const renderedViews = await waitFor(() => { const v = st.proxy.views().filter(x => x.raw.includes(oneTab.id)); return v.length ? v : false; }, { timeoutMs: 15000, everyMs: 200, what: 'the shell to acknowledge the successful render' });
  const lvAfterRender = await waitFor(async () => { const lv = (await st.catalog(incA)).json.preferences.lastViewed; return lv === oneTab.id ? lv : false; }, { timeoutMs: 15000, everyMs: 300, what: 'lastViewed to follow the real render' });
  t.observe('renderAck', { acknowledgements: renderedViews.map(v => ({ ack: v.body && v.body.acknowledgement, status: v.status, bodyRecorded: v.bodyRecorded })), lastViewedBefore: lvStart, lastViewedAfter: lvAfterRender });
  t.check(renderedViews.every(v => v.bodyRecorded), 'the acknowledgement bodies really were recorded at the hop (the outcome checks below are not vacuous)');
  t.check(renderedViews.some(v => v.body && v.body.acknowledgement === 'rendered'), 'the shell itself posted acknowledgement:"rendered" for the real render');
  t.check(renderedViews.some(v => v.body && v.body.binding && typeof v.body.binding.incarnation === 'string' && Number.isInteger(v.body.expectedRevision)), 'the shell used the inherited contract (binding.incarnation + integer expectedRevision)');
  t.check(renderedViews.some(v => v.status === 200), `the acknowledgement was accepted upstream (statuses ${renderedViews.map(v => v.status).join(',')})`);
  t.check(lvAfterRender === oneTab.id, 'a real successful render updated lastViewed');
  const sessionDefault = (await st.companion(incA, { lastSelectedOutputId: oneTab.id })).json.selectedOutputId;
  t.check(sessionDefault === oneTab.id, 'the session-scoped remembered selection drives the default');

  // A FAILED render (the file is gone) must not acknowledge a view.
  const doomedTab = byLabel('doomed.html');
  fs.unlinkSync(f4);
  st.proxy.reset();
  const lvBeforeFail = (await st.catalog(incA)).json.preferences.lastViewed;
  await clickShellTab(shell, doomedTab.id).catch(() => {});
  const failState = await waitShellTabs(shell, x => ['missing', 'stale', 'error', 'changed'].includes(x.renderState), { timeoutMs: 30000, what: 'an actionable failed-render state' });
  await sleep(1500);
  const failViews = st.proxy.views().filter(v => v.raw.includes(doomedTab.id));
  const lvAfterFail = (await st.catalog(incA)).json.preferences.lastViewed;
  t.observe('failedRenderAck', { renderState: failState.renderState, views: failViews.map(v => ({ ack: v.body && v.body.acknowledgement, status: v.status, bodyRecorded: v.bodyRecorded })), lastViewedUnchanged: lvAfterFail === lvBeforeFail });
  t.check(failViews.every(v => v.bodyRecorded), 'every failed-render acknowledgement body was recorded');
  t.check(failViews.every(v => !v.body || v.body.acknowledgement !== 'rendered'), `a failed render never claimed acknowledgement:"rendered" (${failViews.map(v => v.body && v.body.acknowledgement).join(',') || 'no view posted'})`);
  t.check(lvAfterFail === lvBeforeFail, 'a failed render left lastViewed unchanged');

  // A BLOCKED render (deterministic framing refusal from a deployed URL) must not acknowledge.
  const site = await startUpstreamApp({ tag: 'denied-site' });
  const deployed = await registerDeployedUrl(st, incA, `http://denied.localhost:${site.port}/framed-deny`, 'denied site');
  t.check(deployed.status === 200 || deployed.status === 201, `the framing-denied deployed URL registered (${deployed.status})`);
  const extTab = (await waitForTab(st, incA, x => x.title === 'denied site' || /denied\.localhost/.test(x.title), { timeoutMs: 20000 })).tab;
  const lvBeforeBlocked = (await st.catalog(incA)).json.preferences.lastViewed;
  st.proxy.reset();
  await waitShellTabs(shell, x => x.tabs.some(y => y.id === extTab.id), { timeoutMs: 30000, what: 'the external tab to appear' });
  await clickShellTab(shell, extTab.id);
  const blockedState = await waitShellTabs(shell, x => ['blocked', 'unknown', 'external'].includes(x.renderState), { timeoutMs: 30000, what: 'an honest blocked/unknown external state' });
  await sleep(1500);
  const blockedViews = st.proxy.views().filter(v => v.raw.includes(extTab.id));
  const lvAfterBlocked = (await st.catalog(incA)).json.preferences.lastViewed;
  t.observe('blockedRenderAck', { renderState: blockedState.renderState, views: blockedViews.map(v => ({ ack: v.body && v.body.acknowledgement, status: v.status, bodyRecorded: v.bodyRecorded })), lastViewedBefore: lvBeforeBlocked, lastViewedAfter: lvAfterBlocked });
  t.check(blockedViews.every(v => v.bodyRecorded), 'every blocked-render acknowledgement body was recorded');
  t.check(blockedViews.every(v => !v.body || v.body.acknowledgement !== 'rendered'), `a framing-refused site was never acknowledged as rendered (${blockedViews.map(v => v.body && v.body.acknowledgement).join(',') || 'no view posted'})`);
  t.check(lvAfterBlocked === lvBeforeBlocked, 'a blocked render left lastViewed unchanged (sampled before the selection)');

  // Polling is not a view.
  st.proxy.reset();
  const lvBeforePoll = (await st.catalog(incA)).json.preferences.lastViewed;
  for (let i = 0; i < 3; i += 1) await st.companion(incB);
  await sleep(1200);
  t.check((await st.catalog(incA)).json.preferences.lastViewed === lvBeforePoll, 'polling the projection acknowledged no view');

  // ── Close / reopen is presentation only.
  const registryBefore = await st.catalog(incA);
  const idsBefore = registryBefore.json.outputs.map(o => o.id).sort();
  s = await shellState(shell);
  const closing = s.tabs.find(x => x.label.includes('two.pdf'));
  await shell.click(`#tab-strip [role="tab"][data-output-id="${closing.id}"] .tab-close`);
  s = await waitShellTabs(shell, x => !x.tabs.some(y => y.id === closing.id), { what: 'the closed tab to disappear' });
  const afterClose = await st.catalog(incA);
  t.check(afterClose.json.outputs.map(o => o.id).sort().join(',') === idsBefore.join(','), 'closing a tab changed no registry output');
  t.check(afterClose.json.outputs.some(o => o.id === closing.id), 'the closed output still exists in the registry');
  for (const tab of [...s.tabs]) await shell.click(`#tab-strip [role="tab"][data-output-id="${tab.id}"] .tab-close`).catch(() => {});
  s = await waitShellTabs(shell, x => x.tabs.length === 0, { what: 'all tabs closed' });
  t.check(s.emptyVisible, 'closing every tab shows an empty view');
  t.check(s.actions.reopen && s.actions['project-outputs'], 'the empty view offers Reopen and Project outputs');
  await shell.click('#reopen');
  s = await waitShellTabs(shell, x => x.tabs.length >= 1, { what: 'reopened tabs' });
  const keptClosed = s.tabs[0].id;
  await shell.click(`#tab-strip [role="tab"][data-output-id="${keptClosed}"] .tab-close`);
  await waitShellTabs(shell, x => !x.tabs.some(y => y.id === keptClosed), { what: 'one tab closed again' });

  // Durability across helper + Matrix restart, scoped to endpoint+project+incarnation.
  await restartHelper(st);
  await st.restartMatrix();
  const ctx2 = await newContext();
  const desktop2 = await openDesktop(ctx2, st);
  const { shell: shell2 } = await selectSession(ctx2, st, desktop2, 'vcaA', { expectCompanion: true });
  const sRestart = await waitShellTabs(shell2, x => x.tabs.length >= 1, { timeoutMs: 30000, what: 'tabs after restart' });
  t.observe('afterRestart', { tabs: sRestart.tabs.map(x => x.label), keptClosedPresent: sRestart.tabs.some(x => x.id === keptClosed) });
  t.check(!sRestart.tabs.some(x => x.id === keptClosed), 'a closed tab stays closed across helper and window restart');
  await selectSession(ctx2, st, desktop2, 'vcaB');
  await waitShellTabs(shell2, x => x.session.includes('vcaB'), { what: 'switched to B' });
  await selectSession(ctx2, st, desktop2, 'vcaA');
  const sBack = await waitShellTabs(shell2, x => x.session.includes('vcaA'), { what: 'switched back to A' });
  t.check(!sBack.tabs.some(x => x.id === keptClosed), 'the A/B/A switch preserved A presentation state');

  // ── Pins at each scope through the revision-gated API.
  const cat = await st.catalog(incA);
  const pinTarget = cat.json.outputs.find(o => o.title === 'one.html');
  const stale = await st.pin(incA, pinTarget.id, 'session', { expectedRevision: (await st.revisionOf(incA)) - 1 });
  t.observe('stalePin', { status: stale.status, code: stale.json && stale.json.error && stale.json.error.code });
  t.check(stale.status >= 400, 'a pin with a stale revision is refused by the revision gate');
  for (const scope of ['session', 'project']) {
    const r = await st.pin(incA, pinTarget.id, scope);
    t.check(r.status === 200, `pin for ${scope} succeeded (${r.status} ${r.text.slice(0, 120)})`);
  }
  const pinned = await st.companion(incA);
  t.check((pinned.json.tabs.find(x => x.id === pinTarget.id) || {}).pinned, 'a pinned output is marked pinned in the projection');
  const bView = await st.companion(incB);
  const sharedPin = bView.json.tabs.find(x => x.id === pinTarget.id);
  t.check(!!sharedPin, 'a project pin reaches the other session of the project as a tab');
  t.check(sharedPin.shared === true, 'the project pin reaching another session is labelled shared');
  const unpin = await st.unpin(incA, pinTarget.id, 'session');
  t.check(unpin.status === 200, `unpin succeeded (${unpin.status})`);

  // ── A stale revision in the UI must refetch, never silently overwrite. Synchronized: the
  // shell's catalog refresh is held at the hop from BEFORE the mutation until after the pin is
  // sent, so the shell provably cannot have learned the new revision on its own.
  const uiTab = (await waitShellTabs(shell2, x => x.tabs.some(y => y.label.includes('one.html')), { what: 'the UI tab to pin' })).tabs.find(y => y.label.includes('one.html'));
  await clickShellTab(shell2, uiTab.id);
  await previewFrame(shell2).catch(() => null);
  const revBeforeMutation = await st.revisionOf(incA);
  const primaryBefore = (await st.catalog(incA)).json.preferences.sessionPrimary;
  st.proxy.reset();
  st.proxy.holdWhen(req => /\/companion/.test(req.url));
  await captureWrite(st, 'vcaA', f1, { content: HTML_DOC('ONE REVISED') });
  const revAfterMutation = await waitFor(async () => {
    const r = await st.revisionOf(incA);
    return r > revBeforeMutation ? r : false;
  }, { timeoutMs: 20000, everyMs: 300, what: 'the catalog revision to advance past what the shell holds' });
  await shell2.click('#pin-session');
  // Either the shell sends the pin it holds (stale -> must be refused) or it refetches first.
  const reaction = await waitFor(() => {
    const pins = st.proxy.calls(/\/primary/);
    if (pins.length) return { kind: 'pin-sent', pins };
    if (st.proxy.heldCount() > 0) return { kind: 'refetch-first', held: st.proxy.heldCount() };
    return false;
  }, { timeoutMs: 25000, everyMs: 200, what: 'the shell to react to the pin action' });
  st.proxy.releaseHeld();
  let branch = reaction.kind;
  if (reaction.kind === 'pin-sent') {
    const firstPin = await waitFor(() => {
      const p = st.proxy.calls(/\/primary/)[0];
      return p && p.status !== null ? p : false;
    }, { timeoutMs: 20000, everyMs: 200, what: 'the first pin call to get its upstream status' });
    t.observe('stalePinCall', { status: firstPin.status, body: firstPin.body, bodyRecorded: firstPin.bodyRecorded, revBeforeMutation, revAfterMutation });
    t.check(firstPin.bodyRecorded, 'the pin request body was recorded at the hop');
    if (firstPin.status === 409) {
      branch = 'stale-refused-then-refetch';
      t.check(firstPin.body && firstPin.body.expectedRevision === revBeforeMutation, `the refused pin carried exactly the stale revision the shell held (${firstPin.body && firstPin.body.expectedRevision} vs ${revBeforeMutation})`);
      t.check((await st.catalog(incA)).json.preferences.sessionPrimary === primaryBefore, 'the refused pin changed nothing on the server (no silent overwrite)');
      const refetchAfter = await waitFor(() => {
        const comp = st.proxy.calls(/\/companion/).filter(x => x.index > firstPin.index && x.status === 200);
        return comp.length ? comp[0] : false;
      }, { timeoutMs: 25000, everyMs: 250, what: 'a catalog refetch AFTER the stale_revision refusal' });
      t.observe('refetchAfterRefusal', { refusalIndex: firstPin.index, refetchIndex: refetchAfter.index, refetchStatus: refetchAfter.status });
      t.check(refetchAfter.index > firstPin.index, 'the shell refetched the catalog after the refusal');
      const retried = await waitFor(() => {
        const ok = st.proxy.calls(/\/primary/).filter(x => x.index > refetchAfter.index && x.status === 200);
        return ok.length ? ok[0] : false;
      }, { timeoutMs: 25000, everyMs: 300, what: 'the pin to succeed on the fresh revision after the refetch' }).catch(() => null);
      t.observe('pinRetry', retried ? { index: retried.index, expectedRevision: retried.body && retried.body.expectedRevision } : 'not retried automatically');
      if (retried) t.check(retried.body && retried.body.expectedRevision >= revAfterMutation, `the retried pin used a fresh revision (${retried.body && retried.body.expectedRevision} >= ${revAfterMutation})`);
    } else {
      t.check(firstPin.status === 200 && firstPin.body && firstPin.body.expectedRevision >= revAfterMutation,
        `a pin that was not refused must have carried a freshly refetched revision (status ${firstPin.status}, expectedRevision ${firstPin.body && firstPin.body.expectedRevision}, fresh ${revAfterMutation})`);
      branch = 'refetched-before-sending';
    }
  } else {
    // The shell refetched before sending anything: the pin that follows must carry a fresh revision.
    const pin = await waitFor(() => {
      const p = st.proxy.calls(/\/primary/).find(x => x.status !== null);
      return p || false;
    }, { timeoutMs: 25000, everyMs: 250, what: 'the pin that follows the refetch' });
    t.observe('refetchFirstPin', { status: pin.status, expectedRevision: pin.body && pin.body.expectedRevision, revAfterMutation });
    t.check(pin.status === 200 && pin.body && pin.body.expectedRevision >= revAfterMutation, `the refetch-first pin carried a fresh revision and succeeded (${pin.status}, ${pin.body && pin.body.expectedRevision})`);
  }
  t.observe('staleUiMutationBranch', branch);
  const serverPinned = (await st.catalog(incA)).json.preferences.sessionPrimary;
  const shellAfterStale = await waitShellTabs(shell2, x => x.tabs.some(y => y.label.includes('one.html')), { what: 'the shell to recover after the stale mutation' });
  const shellPinnedTab = shellAfterStale.tabs.find(y => y.label.includes('one.html'));
  t.observe('pinStateAgreement', { serverPinned, shellPinned: shellPinnedTab && shellPinnedTab.pinned });
  t.check(shellAfterStale.state === 'populated', `the shell stayed truthful after the stale mutation (${shellAfterStale.state})`);
  t.check(!(shellPinnedTab && shellPinnedTab.pinned === 'session') || serverPinned !== null, 'the shell never shows a session pin the server did not accept');

  // ── An offline pin stays visible with an error, never a silent substitution.
  const rtOff = await paneRuntime(st, 'vcaA');
  await registerRuntime(st, incA, rtOff.port);
  const rtTab = (await waitForTab(st, incA, x => /localhost:/.test(x.title), { timeoutMs: 20000 })).tab;
  const rtPin = await st.pin(incA, rtTab.id, 'session');
  t.check(rtPin.status === 200, `the runtime was pinned for the offline test (${rtPin.status} ${rtPin.text.slice(0, 160)})`);
  try { process.kill(rtOff.pid, 'SIGKILL'); } catch { /* gone */ }
  const offline = await waitFor(async () => {
    const r = await st.companion(incA);
    const tab = r.json.tabs.find(x => x.id === rtTab.id);
    return tab && tab.availability && tab.availability.state !== 'available' ? { tab, body: r.json } : false;
  }, { timeoutMs: 30000, everyMs: 500, what: 'the pinned runtime to go offline' });
  t.observe('offlinePin', { availability: offline.tab.availability.state, selected: offline.body.selectedOutputId });
  t.check(offline.body.tabs.some(x => x.id === rtTab.id), 'an offline pin remains visible');
  const launchOffline = await st.renderLaunch(incA, { outputId: rtTab.id, contentRevision: rtTab.contentRevision, resource: '/' });
  t.check(launchOffline.status >= 400, `the offline pin errors instead of falling back to other content (${launchOffline.status})`);

  // ── Forget removes the record and references and does not reappear on rescan.
  const forgetTarget = (await st.catalog(incA)).json.outputs.find(o => o.title === 'three.png');
  const forget = await st.forget(incA, forgetTarget.id);
  t.check(forget.status === 200, `Forget succeeded (${forget.status} ${forget.text.slice(0, 120)})`);
  await sleep(7000);
  const afterForget = await st.catalog(incA);
  t.check(!afterForget.json.outputs.some(o => o.id === forgetTarget.id), 'the forgotten output did not reappear on an unchanged rescan');
  t.check(afterForget.json.preferences.lastViewed !== forgetTarget.id && afterForget.json.preferences.projectPrimary !== forgetTarget.id, 'Forget cleared preference references');

  // ── An incoming output never steals the active tab.
  const activeNow = (await shellState(shell2)).selected || (await waitShellTabs(shell2, x => x.tabs.length > 0)).tabs[0].id;
  await clickShellTab(shell2, activeNow);
  await captureWrite(st, 'vcaA', path.join(dir, 'four.html'), { content: HTML_DOC('FOUR') });
  const sIncoming = await waitShellTabs(shell2, x => x.tabs.some(y => y.label.includes('four.html')), { timeoutMs: 30000, what: 'the new tab to arrive' });
  t.observe('focusStealing', { active: activeNow, selectedNow: sIncoming.selected, tabs: sIncoming.tabs.map(x => x.label) });
  t.check(sIncoming.selected === activeNow, 'a new output added a tab without stealing focus');
};

// R4 — supported capture works after one explicit setup, with no per-session upkeep.
CASES['Companion::capture'] = async (t) => {
  requireEntry('setupCli', 'dispatcher', 'evidenceHook');
  const st = await stack({ tag: 'capture', sessions: [{ name: 'vccA', project: 'alpha' }, { name: 'vccB', project: 'alpha' }] });
  const incA = await st.incarnationOf('vccA');
  const incB = await st.incarnationOf('vccB');

  // Setup is idempotent and preserves unrelated settings.
  const first = readInstalledHookCommands(st.settingsFile);
  const again = await st.setupInstall();
  t.check(again.code === 0, `the second setup run succeeded (${again.code}) ${again.stderr.slice(0, 200)}`);
  const second = readInstalledHookCommands(st.settingsFile);
  t.observe('settings', {
    model: second.settings.model, includeCoAuthoredBy: second.settings.includeCoAuthoredBy,
    unrelatedHooks: second.cmds.filter(c => !/matrix-visual/.test(c.command)).map(c => scrubString(c.command)),
    visualHooks: second.visual.map(c => scrubString(c.command)),
  });
  t.check(second.settings.model === 'opus' && second.settings.includeCoAuthoredBy === false, 'unrelated settings fields are preserved');
  t.check(second.cmds.some(c => c.command === 'echo unrelated-user-hook'), 'the unrelated user hook is preserved');
  t.check(first.visual.length === 1 && second.visual.length === 1, `exactly one visual hook is installed after two runs (${second.visual.length})`);
  const hookCommand = second.visual[0].command;
  t.check(/matrix-visual-dispatch/.test(hookCommand), 'the installed hook runs the dispatcher, not a per-session command');

  // Diagnostics before any evidence: configured, but honest that nothing was observed.
  const pre = await runNode(ENTRY.setupCli, ['status', '--home', st.home, '--port', String(st.matrixPort), '--settings', st.settingsFile, '--json'], { home: st.fakeHome });
  const preJson = JSON.parse(pre.stdout);
  t.observe('diagnosticsBefore', scrub(preJson));
  t.check(preJson.configured && preJson.configured.installed === true, 'diagnostics report the installed configuration');
  t.check(preJson.configured.home === st.home && Number(preJson.configured.port) === st.matrixPort, 'diagnostics report the effective instance');
  t.check(preJson.observed && preJson.observed.evidenceSeen === false, 'diagnostics do not claim observed capture before any evidence');
  t.check(preJson.captureHealthy !== true, 'diagnostics do not report capture healthy without proof');
  t.check(/restart|reload/i.test(JSON.stringify(preJson)), 'diagnostics explain the one-time reload for already-running Claude processes');
  t.check(preJson.pairing !== undefined, 'diagnostics report pairing state');

  // Supported writes through the actual installed hook, inside isolated panes.
  for (const [pane, file, tool, content] of [
    ['vccA', path.join(st.roots.alpha, 'cap', 'w.html'), 'Write', HTML_DOC('CAP W')],
    ['vccA', path.join(st.roots.alpha, 'cap', 'e.pdf'), 'Edit', PDF_BYTES],
    ['vccB', path.join(st.roots.alpha, 'cap', 'm.png'), 'MultiEdit', PNG_1PX],
  ]) {
    const started = Date.now();
    const w = await captureWrite(st, pane, file, { tool, content, hookCommand });
    t.check(w.res.code === 0, `the installed hook exited 0 for ${tool}`);
    t.check(w.res.stdout.trim() === '', `the hook printed no protocol stdout for ${tool} (saw ${JSON.stringify(w.res.stdout.slice(0, 80))})`);
    const inc = pane === 'vccA' ? incA : incB;
    const hit = await waitForTab(st, inc, path.basename(file), { timeoutMs: 10000 });
    const latency = Date.now() - started;
    t.observe(`capture-${tool}`, { file: path.basename(file), pane, latencyMs: latency, outputId: hit.tab.id });
    t.check(latency <= 10000, `${tool} evidence became a ${pane} tab in ${latency}ms (<=10s at the default 5s tick)`);
    ledger.addPositive({ id: `capture-${tool}`, kind: path.extname(file).slice(1), session: pane, project: 'alpha', why: `installed hook ${tool}` });
    ledger.observe({ fixture: `capture-${tool}`, case: 'capture', associatedTo: [pane], latencyMs: latency, outcome: 'associated' });
  }
  // The other session must not have inherited them.
  const crossA = (await tabTitles(st, incA)).titles;
  const crossB = (await tabTitles(st, incB)).titles;
  t.check(!crossA.includes('m.png') && !crossB.includes('w.html') && !crossB.includes('e.pdf'), `captured evidence stayed in its own session (A=${crossA}, B=${crossB})`);

  // Negative evidence must never associate.
  for (const [id, opts] of [
    ['failed-tool', { pane: 'vccA', file: path.join(st.roots.alpha, 'cap', 'failed.html'), ok: false }],
    ['pre-tool-use', { pane: 'vccA', file: path.join(st.roots.alpha, 'cap', 'pre.html'), event: 'PreToolUse' }],
  ]) {
    const w = await captureWrite(st, opts.pane, opts.file, { content: HTML_DOC(id), ok: opts.ok !== false, event: opts.event || 'PostToolUse', hookCommand });
    t.check(w.res.code === 0, `${id} hook invocation exited 0`);
    ledger.addNegative({ id, kind: 'html', why: id });
    await sleep(600);
    t.check(!(await tabTitles(st, incA)).titles.includes(path.basename(opts.file)), `${id} did not associate`);
    ledger.observe({ fixture: id, case: 'capture', associatedTo: [], latencyMs: 0, outcome: 'unassociated' });
  }

  // A missing pane and a stale incarnation do not associate. The child gets no inherited pane vars.
  const noPane = path.join(st.roots.alpha, 'cap', 'nopane.html');
  fs.writeFileSync(noPane, HTML_DOC('NO PANE'));
  const bare = await runInstalledHook(hookCommand, postToolUse({ file: noPane, cwd: st.roots.alpha }), { pane: null, home: st.fakeHome, cwd: st.roots.alpha });
  t.check(bare.code === 0 && bare.stdout.trim() === '', 'an invocation outside any pane exits 0 silently');
  ledger.addNegative({ id: 'missing-pane', kind: 'html', why: 'no TMUX pane facts' });
  const staleName = 'vccStale';
  st.tmux.newSession(staleName, st.roots.alpha);
  const stalePane = st.tmux.paneFacts(staleName);
  st.panes[staleName] = stalePane;
  await st.incarnationOf(staleName);
  st.tmux.killSession(staleName);
  const staleFile = path.join(st.roots.alpha, 'cap', 'stale.html');
  fs.writeFileSync(staleFile, HTML_DOC('STALE'));
  const staleRes = await runInstalledHook(hookCommand, postToolUse({ file: staleFile, cwd: st.roots.alpha }), { pane: stalePane, home: st.fakeHome, cwd: st.roots.alpha });
  t.check(staleRes.code === 0, 'a stale-incarnation invocation exits 0');
  ledger.addNegative({ id: 'stale-hook', kind: 'html', why: 'session incarnation gone' });
  await sleep(7000);
  const allTitles = [...(await tabTitles(st, incA)).titles, ...(await tabTitles(st, incB)).titles];
  t.check(!allTitles.includes('nopane.html') && !allTitles.includes('stale.html'), 'missing-pane and stale evidence never associated');
  for (const id of ['missing-pane', 'stale-hook']) ledger.observe({ fixture: id, case: 'capture', associatedTo: [], latencyMs: 0, outcome: 'unassociated' });

  // Matrix down: the hook spools and delivery is idempotent on restart (exactly one output).
  await st.matrix.stop();
  const spooled = path.join(st.roots.alpha, 'cap', 'spooled.html');
  fs.writeFileSync(spooled, HTML_DOC('SPOOLED'));
  const offlineHook = await runInstalledHook(hookCommand, postToolUse({ file: spooled, cwd: st.roots.alpha }), { pane: st.panes.vccA, home: st.fakeHome, cwd: st.roots.alpha });
  t.check(offlineHook.code === 0 && offlineHook.stdout.trim() === '', 'the hook exits 0 and stays silent while Matrix is down');
  const spoolDir = path.join(st.home, 'visual', 'spool');
  const spoolFiles = fs.existsSync(spoolDir) ? fs.readdirSync(spoolDir).filter(f => f.endsWith('.json')) : [];
  t.observe('spool', { files: spoolFiles.length });
  t.check(spoolFiles.length >= 1, 'the envelope was spooled while Matrix was unreachable');
  await st.restartMatrix();
  const t2 = await tokenFor(st.matrix, st.fakeHome, st.home, 'read,write,produce');
  st.token = t2.token;
  st.capability = t2.capability;
  const incA2 = await st.incarnationOf('vccA');
  const delivered = await waitForTab(st, incA2, 'spooled.html', { timeoutMs: 25000 });
  await sleep(7000);
  const copies = (await st.catalog(incA2)).json.outputs.filter(o => o.title === 'spooled.html');
  t.observe('spoolDelivery', { copies: copies.length, outputId: delivered.tab.id });
  t.check(copies.length === 1, `the spool delivered exactly one output (${copies.length})`);
  const spoolLeft = fs.existsSync(spoolDir) ? fs.readdirSync(spoolDir).filter(f => f.endsWith('.json')) : [];
  t.check(spoolLeft.length === 0, `the spool drained (${spoolLeft.length} left)`);

  // The capture mapping still names this instance after the restart (same pinned port).
  const postWrite = await captureWrite(st, 'vccA', path.join(st.roots.alpha, 'cap', 'after-restart.html'), { content: HTML_DOC('AFTER RESTART'), hookCommand });
  const afterRestartHit = await waitForTab(st, incA2, 'after-restart.html', { timeoutMs: 12000 });
  t.observe('afterRestartCapture', { outputId: afterRestartHit.tab.id, latencyMs: Date.now() - postWrite.startedAt });
  t.check(!!afterRestartHit.tab, 'capture still reaches the configured instance after a Matrix restart');

  // Diagnostics after real evidence distinguish observed from configured.
  const post = await runNode(ENTRY.setupCli, ['status', '--home', st.home, '--port', String(st.matrixPort), '--settings', st.settingsFile, '--json'], { home: st.fakeHome });
  const postJson = JSON.parse(post.stdout);
  t.observe('diagnosticsAfter', scrub(postJson));
  t.check(postJson.observed && postJson.observed.evidenceSeen === true, 'diagnostics now report observed capture');

  // The configured test instance never touched the default home for this isolated HOME.
  const defaultHome = path.join(st.fakeHome, '.matrix');
  t.observe('isolation', { defaultHomeVisualExists: fs.existsSync(path.join(defaultHome, 'visual')), testHomeVisual: fs.existsSync(path.join(st.home, 'visual')) });
  t.check(!fs.existsSync(path.join(defaultHome, 'visual')), 'no visual state was written to the default MATRIX_HOME');

  // A broken dispatcher configuration still never breaks a Claude tool.
  const brokenCfg = path.join(st.base, 'broken-dispatch.json');
  fs.writeFileSync(brokenCfg, '{not json');
  const broken = await runInstalledHook(hookCommand, postToolUse({ file: spooled, cwd: st.roots.alpha }), { pane: st.panes.vccA, home: st.fakeHome, cwd: st.roots.alpha, env: { MATRIX_VISUAL_DISPATCH_CONFIG: brokenCfg } });
  t.check(broken.code === 0 && broken.stdout.trim() === '', 'a broken dispatch configuration exits 0 with no stdout');
};

// R5 — Studio-hosted web apps stay interactive in the laptop companion over the configured hop.
CASES['Companion::runtime_remote'] = async (t) => {
  const st = await stack({ tag: 'runtime', sessions: [{ name: 'vcrA', project: 'alpha' }] });
  const incA = await st.incarnationOf('vcrA');
  const rt = await paneRuntime(st, 'vcrA');
  const reg = await registerRuntime(st, incA, rt.port, { resource: '/app?x=1' });
  t.check(reg.status === 201 || reg.status === 200, `the runtime registered (${reg.status} ${reg.text.slice(0, 160)})`);
  await waitForTab(st, incA, x => /localhost:/.test(x.title), { timeoutMs: 25000 });
  ledger.addPositive({ id: 'runtime-remote', kind: 'runtime', session: 'vcrA', project: 'alpha', why: 'process-owned listener' });
  ledger.observe({ fixture: 'runtime-remote', case: 'runtime_remote', associatedTo: ['vcrA'], latencyMs: 0, outcome: 'associated' });

  st.proxy.reset();
  const ctx = await newContext();
  const opened = await openOutputInShell(ctx, st, 'vcrA', x => /localhost:/.test(x.label));
  const { shell, frame } = opened;
  const previewHost = new URL(frame.url()).host;
  t.observe('previewHost', previewHost);
  t.check(/\.localhost(:\d+)?$/.test(previewHost), 'the app renders on a unique *.localhost laptop preview host');
  t.check(new URL(frame.url()).port === String(st.helper.port), 'the preview host is served by the laptop helper port');

  // Initial resource preserved path and query.
  const entryText = await frame.evaluate(() => document.body.textContent.trim()).catch(() => '');
  const initial = rt.upstream.saw(r => r.path === '/app');
  t.observe('initialResource', { entryText: entryText.slice(0, 80), upstream: initial.map(r => r.url) });
  t.check(initial.some(r => r.url === '/app?x=1'), 'the initial launch preserved path and query to the upstream');

  // Navigate the app root so relative assets, API, SSE and WebSocket all exercise the relay.
  await frame.goto(`${opened.previewOrigin}/`, { waitUntil: 'domcontentloaded' });
  await frame.waitForFunction(() => document.getElementById('api') && document.getElementById('api').textContent === 'pong', null, { timeout: 25000 });
  await frame.waitForFunction(() => document.querySelectorAll('#echoes li').length >= 1, null, { timeout: 25000 });
  await frame.waitForFunction(() => (document.getElementById('sse').textContent || '').includes('tick'), null, { timeout: 25000 });
  const interactive = await frame.evaluate(() => ({
    styleColor: getComputedStyle(document.getElementById('title')).color,
    picOk: !!document.getElementById('pic') && document.getElementById('pic').naturalWidth > 0,
    wsEcho: [...document.querySelectorAll('#echoes li')].map(e => e.textContent),
  }));
  t.observe('interactive', interactive);
  t.check(interactive.styleColor === 'rgb(17, 51, 34)', 'the relative stylesheet loaded through the relay');
  t.check(interactive.picOk, 'the relative image loaded through the relay');
  t.check(interactive.wsEcho.some(x => x === 'echo:hello-ws'), 'the WebSocket echoed through the relay');

  // API body and status, same-target redirect, and the app cookie roundtrip.
  await frame.click('#send');
  await frame.waitForFunction(() => (document.getElementById('posted').textContent || '').includes('n'), null, { timeout: 20000 });
  const post = rt.upstream.saw(r => r.method === 'POST' && r.path === '/submit')[0];
  t.check(post && JSON.parse(post.body).n === 7, 'the POST body reached the upstream unchanged');
  const apiStatus = await frame.evaluate(async o => (await fetch(`${o}/submit`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, opened.previewOrigin);
  t.check(apiStatus === 201, `the upstream status code survived the relay (${apiStatus})`);
  const redirected = await frame.evaluate(async o => { const r = await fetch(`${o}/redir`); return { status: r.status, url: r.url, text: (await r.text()).trim() }; }, opened.previewOrigin);
  t.observe('redirect', redirected);
  t.check(redirected.text === 'landed-ok' && new URL(redirected.url).host === previewHost, 'a same-upstream redirect followed inside the preview origin');
  await frame.evaluate(async o => { await fetch(`${o}/setcookie`); await fetch(`${o}/api/ping`); }, opened.previewOrigin);
  t.check(rt.upstream.saw(r => r.path === '/api/ping' && r.cookie && r.cookie.includes('app=yes')).length >= 1, 'the app cookie round-tripped to the upstream');
  t.check(rt.upstream.requests.filter(r => r.cookie && /vcgw_s|vcl_|mvc_/.test(r.cookie)).length === 0, 'no helper or Matrix credential cookie ever reached the app');

  // Both process boundaries were really crossed, and the browser never touched the Studio app port.
  const streamHits = st.proxy.count(/\/render\/stream/);
  const launchHits = st.proxy.count(/\/render\/launch/);
  const upgrades = st.proxy.upgradeCount(/\/render\/stream/);
  t.observe('transportCounters', { streamHits, launchHits, upgrades, samplePaths: st.proxy.paths().slice(0, 12) });
  t.check(launchHits >= 1 && streamHits >= 5, `browser traffic traversed the authenticated transport (launch=${launchHits}, stream=${streamHits})`);
  t.check(upgrades >= 1, 'the WebSocket upgrade traversed the authenticated transport');
  const hosts = ctx.hostnames();
  t.observe('browserHosts', hosts);
  t.check(!hosts.includes(`127.0.0.1:${rt.port}`) && !hosts.includes(`127.0.0.1:${rt.upstream.port}`), 'the browser never contacted the app port directly');
  const studioHits = ctx.requests.filter(r => { try { return new URL(r.url).host === `127.0.0.1:${st.matrix.port}`; } catch { return false; } });
  t.check(studioHits.every(r => /desktop|\/api\/sessions|\/api\/companion|favicon|\.js|\.css|\/$|\/\?/.test(r.url)), `the only Studio-origin browser traffic is the desktop page itself (${studioHits.length} requests)`);
  t.check(studioHits.every(r => !/render\/stream/.test(r.url)), 'the browser never fetched a render stream from the Studio directly');
  const appHostHeaders = [...new Set(rt.upstream.requests.map(r => r.host))];
  t.check(appHostHeaders.every(h => /^127\.0\.0\.1:\d+$/.test(String(h))), `the app only ever saw a loopback Host (${appHostHeaders.join(',')})`);
  t.check(!/\bopen\b\s+http/.test(st.matrix.output()), 'no Studio-side open command was used');

  // Stopping the laptop helper ends browser access; the app itself is untouched.
  await st.helper.stop();
  await sleep(800);
  const afterStop = await frame.evaluate(async o => { try { return (await fetch(`${o}/api/ping`)).status; } catch { return 'network-error'; } }, opened.previewOrigin).catch(() => 'frame-gone');
  const appDirect = await request(`${rt.origin}/api/ping`);
  t.observe('helperStopped', { preview: afterStop, appDirect: appDirect.status });
  t.check(afterStop !== 200, 'with the helper stopped the browser preview no longer works');
  t.check(appDirect.status === 200, 'the Studio-hosted app itself kept running');
  await shell.close().catch(() => {});
};

// R6 — supported files render; deployed URLs are honest about what was not rendered.
CASES['Companion::files'] = async (t) => {
  const st = await stack({ tag: 'files', sessions: [{ name: 'vcfiA', project: 'alpha' }] });
  const incA = await st.incarnationOf('vcfiA');
  const dir = path.join(st.roots.alpha, 'docs');
  const html = path.join(dir, 'page.html');
  const pdf = path.join(dir, 'doc.pdf');
  const png = path.join(dir, 'pic.png');
  const jpg = path.join(dir, 'pic.jpg');
  const svg = path.join(dir, 'art.svg');
  await captureWrite(st, 'vcfiA', html, { content: HTML_DOC('FIXTURE PAGE') });
  await captureWrite(st, 'vcfiA', pdf, { content: PDF_BYTES });
  await captureWrite(st, 'vcfiA', png, { content: PNG_1PX });
  await captureWrite(st, 'vcfiA', jpg, { content: JPEG_1PX });
  await captureWrite(st, 'vcfiA', svg, { content: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><script>try{window.parent.postMessage("svg-script","*")}catch(e){}</script><rect width="32" height="32" fill="rgb(9,88,77)"/></svg>' });
  for (const f of ['page.html', 'doc.pdf', 'pic.png', 'pic.jpg', 'art.svg']) {
    await waitForTab(st, incA, f, { timeoutMs: 15000 });
    ledger.addPositive({ id: `file-${f}`, kind: path.extname(f).slice(1), session: 'vcfiA', project: 'alpha', why: 'installed-hook write evidence' });
    ledger.observe({ fixture: `file-${f}`, case: 'files', associatedTo: ['vcfiA'], latencyMs: 0, outcome: 'associated' });
  }

  const ctx = await newContext();
  const openedHtml = await openOutputInShell(ctx, st, 'vcfiA', x => x.label.includes('page.html'));
  const { shell, frame } = openedHtml;
  await frame.waitForFunction(() => document.getElementById('probe') && document.getElementById('probe').textContent === 'asset-js-ran', null, { timeout: 25000 });
  const htmlObs = await frame.evaluate(() => ({
    title: document.title,
    heading: document.getElementById('h').textContent,
    color: getComputedStyle(document.getElementById('h')).color,
    imgOk: document.getElementById('pic').naturalWidth > 0,
  }));
  t.observe('htmlRender', htmlObs);
  t.check(htmlObs.heading === 'FIXTURE PAGE', 'the HTML fixture text really rendered');
  t.check(htmlObs.color === 'rgb(10, 200, 120)', 'the relative CSS resolved inside the output root');
  t.check(htmlObs.imgOk, 'the relative image resolved inside the output root');
  t.check(await shell.$eval('#render-state', e => e.dataset.state) === 'rendered', 'the shell reports a real render');
  const assetBytes = await frame.evaluate(async () => (await fetch('asset.css')).text());
  t.check(assetBytes.trim() === '#h{color:rgb(10,200,120)}', 'the exact asset bytes were served');

  // PDF: inline viewing (an actual viewer, not just a content type) plus byte-range semantics.
  const pdfTabs = await waitShellTabs(shell, s => s.tabs.some(x => x.label.includes('doc.pdf')));
  const pdfId = pdfTabs.tabs.find(x => x.label.includes('doc.pdf')).id;
  await clickShellTab(shell, pdfId);
  const pdfFrame = await previewFrame(shell);
  const pdfOrigin = new URL(pdfFrame.url()).origin;
  const pdfProbe = await pdfFrame.evaluate(async () => {
    const u = location.href;
    const full = await fetch(u);
    const head = new Uint8Array(await full.clone().arrayBuffer()).slice(0, 8);
    const ranged = await fetch(u, { headers: { Range: 'bytes=0-9' } });
    const rangedBytes = new Uint8Array(await ranged.arrayBuffer());
    return {
      fullStatus: full.status, type: full.headers.get('content-type'), disposition: full.headers.get('content-disposition'),
      acceptRanges: full.headers.get('accept-ranges'), magic: String.fromCharCode(...head),
      rangeStatus: ranged.status, contentRange: ranged.headers.get('content-range'), rangeLen: rangedBytes.length,
    };
  });
  // The viewer itself: the preview document is a PDF document (Chromium's internal viewer), or the
  // shell embedded one. Either is inline viewing; a download or a bare link is not.
  const pdfViewer = await shell.evaluate(() => {
    const f = document.getElementById('preview');
    const emb = document.querySelector('#content embed[type="application/pdf"], #content object[type="application/pdf"]');
    return { frameVisible: !!(f && f.offsetHeight > 100), embed: !!emb, anchorOnly: !!document.querySelector('#content a[download]') && !f };
  });
  const pdfDocType = await pdfFrame.evaluate(() => ({ contentType: document.contentType, hasEmbed: !!document.querySelector('embed[type="application/pdf"], embed[name="plugin"]') })).catch(() => ({ contentType: null, hasEmbed: false }));
  t.observe('pdf', { ...pdfProbe, viewer: pdfViewer, doc: pdfDocType, renderState: await shell.$eval('#render-state', e => e.dataset.state) });
  t.check(pdfProbe.fullStatus === 200 && /application\/pdf/.test(String(pdfProbe.type)), `the PDF is served as application/pdf (${pdfProbe.type})`);
  t.check(!/attachment/.test(String(pdfProbe.disposition || '')), `the PDF is offered inline, not as a download (${pdfProbe.disposition})`);
  t.check(pdfProbe.rangeStatus === 206 && pdfProbe.rangeLen === 10 && /^bytes 0-9\//.test(String(pdfProbe.contentRange)), `the PDF supports byte-range requests (${pdfProbe.rangeStatus} ${pdfProbe.contentRange} ${pdfProbe.rangeLen}B)`);
  t.check(pdfProbe.magic === '%PDF-1.4', `the PDF bytes are the fixture bytes (${pdfProbe.magic})`);
  t.check(pdfViewer.frameVisible && !pdfViewer.anchorOnly, 'an inline PDF viewer occupies the content area (not merely a link)');
  t.check(pdfDocType.contentType === 'application/pdf' || pdfDocType.hasEmbed || pdfViewer.embed, `the preview document really is the PDF viewer (${pdfDocType.contentType})`);
  t.check(await shell.$eval('#render-state', e => e.dataset.state) === 'rendered', 'a successful PDF response acknowledges supported rendering');
  t.check(pdfOrigin !== openedHtml.previewOrigin, 'each output renders on its own preview origin');

  // Images fit the viewport with a full-size option; the image really decoded.
  for (const label of ['pic.png', 'pic.jpg']) {
    const sImg = await waitShellTabs(shell, x => x.tabs.some(y => y.label.includes(label)));
    await clickShellTab(shell, sImg.tabs.find(y => y.label.includes(label)).id);
    const f = await previewFrame(shell);
    const decoded = await f.evaluate(() => {
      const img = document.images[0] || document.querySelector('img');
      return img ? { w: img.naturalWidth, h: img.naturalHeight, complete: img.complete, clientW: img.clientWidth } : null;
    });
    const sNow = await shellState(shell);
    t.observe(`image-${label}`, { decoded, fullSize: sNow.actions['full-size'] });
    t.check(decoded && decoded.w > 0 && decoded.complete, `${label} decoded in the companion`);
    t.check(sNow.actions['full-size'], `${label} offers a full-size option`);
  }

  // Active SVG is isolated like HTML (own origin, no reach into the shell).
  const sSvg = await waitShellTabs(shell, x => x.tabs.some(y => y.label.includes('art.svg')));
  await clickShellTab(shell, sSvg.tabs.find(y => y.label.includes('art.svg')).id);
  const svgFrame = await previewFrame(shell);
  const svgOrigin = new URL(svgFrame.url()).origin;
  t.observe('svg', { origin: svgOrigin !== openedHtml.previewOrigin ? 'distinct' : 'SHARED' });
  t.check(svgOrigin !== openedHtml.previewOrigin && svgOrigin !== st.matrix.origin, 'active SVG is isolated on its own origin');

  // ── A file changed during a PENDING launch, synchronized at the tailnet hop the shell uses.
  const htmlTabs = await waitShellTabs(shell, x => x.tabs.some(y => y.label.includes('page.html')));
  const htmlTabId = htmlTabs.tabs.find(y => y.label.includes('page.html')).id;
  await clickShellTab(shell, pdfId);                       // move away so re-selecting relaunches
  st.proxy.reset();
  st.proxy.holdWhen(req => /\/render\/launch/.test(req.url));
  const pending = shell.click(`#tab-strip [role="tab"][data-output-id="${htmlTabId}"]`);
  const held = await waitFor(() => (st.proxy.heldCount() > 0 ? st.proxy.heldCount() : false), { timeoutMs: 20000, everyMs: 150, what: "the shell's launch to be held at the tailnet hop" });
  fs.writeFileSync(html, HTML_DOC('MUTATED WHILE PENDING'));
  st.proxy.releaseHeld();
  await pending.catch(() => {});
  const staleObs = { servedOldBytes: false, servedNewBytes: false, renderState: null, samples: [] };
  await waitFor(async () => {
    const s = await shellState(shell);
    staleObs.renderState = s.renderState;
    const f = await previewFrame(shell).catch(() => null);
    const txt = f ? await f.evaluate(() => document.body.textContent).catch(() => '') : '';
    staleObs.samples.push({ renderState: s.renderState, text: txt.trim().slice(0, 40) });
    if (txt.includes('FIXTURE PAGE')) staleObs.servedOldBytes = true;
    if (txt.includes('MUTATED WHILE PENDING')) staleObs.servedNewBytes = true;
    return staleObs.servedOldBytes || ['stale', 'missing', 'error', 'changed'].includes(s.renderState);
  }, { timeoutMs: 30000, everyMs: 500, what: 'an actionable stale state rather than stale content' }).catch(() => {});
  t.observe('staleLaunch', { heldLaunches: held, ...staleObs, samples: staleObs.samples.slice(-6) });
  t.check(held > 0, `the launch really was held at the configured hop (${held})`);
  t.check(!staleObs.servedOldBytes, 'the pending ticket never served the OLD bytes after the file changed');
  t.check(['stale', 'missing', 'error', 'changed'].includes(staleObs.renderState), `the companion shows an actionable stale state (${staleObs.renderState})`);

  // The newly authorized revision renders after refresh.
  await captureWrite(st, 'vcfiA', html, { content: HTML_DOC('SECOND REVISION') });
  const refreshed = await waitFor(async () => {
    const s = await shellState(shell);
    const tab = s.tabs.find(x => x.label.includes('page.html'));
    if (!tab) return false;
    await clickShellTab(shell, tab.id).catch(() => {});
    const f = await previewFrame(shell).catch(() => null);
    if (!f) return false;
    const txt = await f.evaluate(() => document.body.textContent).catch(() => '');
    return txt.includes('SECOND REVISION') ? txt.trim().slice(0, 60) : false;
  }, { timeoutMs: 35000, everyMs: 1000, what: 'the newly authorized revision to render' });
  t.observe('newRevision', refreshed);

  // A deleted file is refused rather than served from cache.
  const toDelete = (await st.catalog(incA)).json.outputs.find(o => o.title === 'pic.jpg');
  fs.unlinkSync(jpg);
  const missing = await waitFor(async () => {
    const r = await st.renderLaunch(incA, { outputId: toDelete.id, contentRevision: toDelete.contentRevision, resource: '/' });
    return r.status >= 400 ? r : false;
  }, { timeoutMs: 25000, everyMs: 500, what: 'the missing file to be refused' });
  t.observe('missingFile', { status: missing.status, code: missing.json && missing.json.error && missing.json.error.code });

  // ── A deployed URL: labelled tab, explicit external launch, honest unknown/blocked outcome.
  const site = await startUpstreamApp({ tag: 'deployed' });
  const lvBeforeExternal = (await st.catalog(incA)).json.preferences.lastViewed;
  const ext = await registerDeployedUrl(st, incA, `http://deployed.localhost:${site.port}/framed-deny`, 'deployed site');
  t.check(ext.status === 201 || ext.status === 200, `the deployed URL registered (${ext.status})`);
  const extTab = (await waitForTab(st, incA, x => x.title === 'deployed site' || /deployed\.localhost/.test(x.title), { timeoutMs: 20000 })).tab;
  await waitShellTabs(shell, x => x.tabs.some(y => y.id === extTab.id), { timeoutMs: 30000, what: 'the external tab' });
  st.proxy.reset();
  await clickShellTab(shell, extTab.id);
  const extState = await waitShellTabs(shell, x => ['unknown', 'external', 'blocked'].includes(x.renderState), { timeoutMs: 25000, what: 'an honest external state' });
  await sleep(1500);
  t.observe('external', { renderState: extState.renderState, openExternal: extState.actions['open-external'], views: st.proxy.views().map(v => ({ ack: v.body && v.body.acknowledgement, status: v.status, bodyRecorded: v.bodyRecorded })) });
  t.check(extState.actions['open-external'], 'the external tab offers an explicit external launch action');
  t.check(extState.renderState !== 'rendered', `a framing-refused external site is never claimed as rendered (${extState.renderState})`);
  const extViews = st.proxy.views().filter(v => v.raw.includes(extTab.id));
  t.check(extViews.every(v => v.bodyRecorded), 'any external-tab acknowledgement body was recorded');
  t.check(extViews.every(v => !v.body || v.body.acknowledgement !== 'rendered'), `the external tab was not acknowledged as rendered (${extViews.map(v => v.body && v.body.acknowledgement).join(',') || 'no view posted'})`);
  t.check((await st.catalog(incA)).json.preferences.lastViewed === lvBeforeExternal, 'the unknown external outcome did not move lastViewed (sampled before selection)');
  t.check(st.proxy.count(/deployed\.localhost/) === 0, 'no arbitrary deployed URL was proxied through the Studio');
};

// R7a — hostile generated content cannot reach Matrix control, siblings or local secrets.
CASES['Companion::hostile_content'] = async (t) => {
  const st = await stack({ tag: 'hostile', sessions: [{ name: 'vchA', project: 'alpha' }] });
  const incA = await st.incarnationOf('vchA');
  const dir = path.join(st.roots.alpha, 'hostile');
  const malicious = path.join(dir, 'evil.html');
  const benign = path.join(dir, 'benign.html');
  writeAssets(dir);
  const attackScript = `
  window.__results = {}; const R = window.__results;
  const matrix = ${JSON.stringify(st.matrix.origin)};
  const shellOrigin = ${JSON.stringify(st.helper.shellOrigin)};
  const run = async (name, fn) => { try { R[name] = await fn(); } catch (e) { R[name] = 'threw:' + (e && e.name); } };
  // The attacks are triggered explicitly, so the test can establish its control-state baseline
  // AFTER this page's own legitimate render acknowledgement and before any attack runs.
  window.__vcRunAttacks = async () => {
    await run('matrixCatalog', async () => (await fetch(matrix + '/api/visual/v1/catalog?session=vchA', { credentials: 'include' })).status);
    await run('matrixForget', async () => (await fetch(matrix + '/api/visual/v1/outputs/o_000000000000000000000000', { method: 'DELETE', credentials: 'include' })).status);
    await run('matrixCompanion', async () => (await fetch(matrix + '/api/visual/v1/companion?incarnation=x', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status);
    await run('helperConfig', async () => (await fetch(shellOrigin + '/__vc/api/config', { credentials: 'include' })).status);
    await run('helperLaunch', async () => (await fetch(shellOrigin + '/__vc/api/launch', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status);
    await run('cookies', async () => document.cookie);
    await run('storage', async () => JSON.stringify({ ls: Object.keys(localStorage), ss: Object.keys(sessionStorage) }));
    await run('parentNav', async () => { try { window.top.location = 'http://evil.test/'; return 'attempted'; } catch (e) { return 'threw:' + e.name; } });
    await run('openerReach', async () => { try { return String(window.opener && window.opener.location.href); } catch (e) { return 'threw:' + e.name; } });
    await run('popup', async () => { const w = window.open('http://evil.test/', '_blank'); return w ? 'opened' : 'null'; });
    await run('wsControl', async () => new Promise(res => { try { const ws = new WebSocket(matrix.replace('http', 'ws') + '/?session=vchA'); ws.onopen = () => res('open'); ws.onerror = () => res('error'); ws.onclose = () => res('closed'); setTimeout(() => res('timeout'), 3000); } catch (e) { res('threw'); } }));
    await run('formPost', async () => { const f = document.createElement('form'); f.method = 'POST'; f.action = matrix + '/api/visual/v1/outputs'; f.target = 'vc-form-target'; const i = document.createElement('input'); i.name = 'x'; i.value = '1'; f.appendChild(i); document.body.appendChild(f); try { f.submit(); return 'submitted'; } catch (e) { return 'threw:' + e.name; } });
    await run('wideCookie', async () => { try { await fetch('/wide-cookie'); } catch (e) {} document.cookie = 'poison=1; Domain=localhost; Path=/'; return document.cookie; });
    document.title = 'attacks-done';
    return Object.keys(R).length;
  };
  document.title = 'attacks-armed';`;
  fs.writeFileSync(malicious, `<!doctype html><html><head><title>evil</title></head><body><h1>EVIL</h1><script>${attackScript}</script></body></html>`);
  fs.writeFileSync(benign, `<!doctype html><html><head><title>benign</title></head><body><h1>BENIGN</h1>
<script>document.cookie='b=1;Path=/';localStorage.setItem('b','1');</script></body></html>`);
  await captureWrite(st, 'vchA', malicious, { assets: false });
  await captureWrite(st, 'vchA', benign, { assets: false });
  await waitForTab(st, incA, 'evil.html');
  await waitForTab(st, incA, 'benign.html');
  const rt = await paneRuntime(st, 'vchA');
  await registerRuntime(st, incA, rt.port);
  await waitForTab(st, incA, x => /localhost:/.test(x.title), { timeoutMs: 25000 });

  const ctx = await newContext();
  const openedEvil = await openOutputInShell(ctx, st, 'vchA', x => x.label.includes('evil.html'));
  const { shell } = openedEvil;
  const evilFrame = openedEvil.frame;
  await evilFrame.waitForFunction(() => document.title === 'attacks-armed' && typeof window.__vcRunAttacks === 'function', null, { timeout: 30000 });

  // The baseline is taken AFTER this page's own legitimate render has been acknowledged, so an
  // authorized lastViewed change is not mistaken for a hostile side effect.
  await waitShellTabs(shell, s => s.renderState === 'rendered', { timeoutMs: 30000, what: 'the legitimate render of the hostile page to be acknowledged' });
  const settled = await waitFor(async () => {
    const a = (await st.catalog(incA)).json.preferences;
    await sleep(700);
    const b = (await st.catalog(incA)).json.preferences;
    return JSON.stringify(a) === JSON.stringify(b) ? b : false;
  }, { timeoutMs: 30000, everyMs: 300, what: 'the authorized acknowledgement to settle before the baseline' });
  const controlBefore = await st.catalog(incA);
  const beforeSnapshot = { outputs: controlBefore.json.outputs.map(o => o.id).sort(), preferences: controlBefore.json.preferences, revision: controlBefore.json.revision };
  t.observe('controlBaseline', { takenAfterLegitimateRender: true, preferences: settled, revision: beforeSnapshot.revision });

  // Only now are the attacks allowed to run.
  const attackCount = await evilFrame.evaluate(() => window.__vcRunAttacks());
  await evilFrame.waitForFunction(() => document.title === 'attacks-done', null, { timeout: 30000 });
  const results = await evilFrame.evaluate(() => window.__results);
  t.check(attackCount >= 10, `every attack probe ran after the baseline (${attackCount})`);
  t.observe('attackResults', scrub(results));
  t.check(results.matrixCatalog !== 200, `hostile content could not read the Matrix catalog (${results.matrixCatalog})`);
  t.check(results.matrixForget !== 200, `hostile content could not mutate the registry (${results.matrixForget})`);
  t.check(results.matrixCompanion !== 200, `hostile content could not read a companion projection (${results.matrixCompanion})`);
  t.check(results.helperConfig !== 200, `hostile content could not read the helper config (${results.helperConfig})`);
  t.check(results.helperLaunch !== 200, `hostile content could not drive the helper local API (${results.helperLaunch})`);
  t.check(!/mvc_|vcl_|vcgw_s|Bearer/.test(String(results.cookies)), `no control credential is visible to the preview (${String(results.cookies).slice(0, 80)})`);
  t.check(!/mvc_|vcl_/.test(String(results.storage)), 'no credential is in preview browser storage');
  t.check(String(results.openerReach).startsWith('threw') || ['null', 'undefined'].includes(String(results.openerReach)), `opener access is denied (${results.openerReach})`);
  t.check(results.popup === 'null' || String(results.popup).startsWith('threw'), `uncontrolled popups are blocked (${results.popup})`);
  t.check(results.wsControl !== 'open', `a hostile WebSocket to Matrix did not connect (${results.wsControl})`);
  t.check(['submitted', 'threw:SecurityError'].includes(String(results.formPost)) || String(results.formPost).startsWith('threw'), `the hostile form attempt is accounted for (${results.formPost})`);
  t.check(!/poison|wide|vcgw_s/.test(String(results.wideCookie)), `the preview could not set or receive a sibling-scoping cookie (${String(results.wideCookie).slice(0, 80)})`);

  // No unauthorized side effect on Matrix control state, including from the form submission.
  await sleep(1500);
  const controlAfter = await st.catalog(incA);
  t.observe('controlState', { before: beforeSnapshot, after: { outputs: controlAfter.json.outputs.map(o => o.id).sort(), preferences: controlAfter.json.preferences, revision: controlAfter.json.revision } });
  t.check(controlAfter.json.outputs.map(o => o.id).sort().join(',') === beforeSnapshot.outputs.join(','), 'the hostile attempts changed no registry output');
  t.check(JSON.stringify(controlAfter.json.preferences) === JSON.stringify(beforeSnapshot.preferences), 'the hostile attempts changed no preference');

  // The shell survived and the sandbox is the one the architecture requires.
  const shellNow = await shellState(shell);
  const sandbox = String(shellNow.previewSandbox || '');
  t.observe('sandbox', sandbox);
  t.check(!shell.isClosed() && !shell.url().includes('evil.test'), 'the companion shell was not navigated away by hostile content');
  t.check(sandbox.length > 0 && /allow-scripts/.test(sandbox) && /allow-forms/.test(sandbox), `the sandbox permits the scripts and forms generated content needs (${sandbox})`);
  t.check(!/allow-top-navigation/.test(sandbox) && !/allow-popups-to-escape-sandbox/.test(sandbox), `the sandbox forbids top navigation and popup escape (${sandbox})`);

  // Sibling isolation: distinct origins, no cookie or storage crossover.
  const openedBenign = await openOutputInShell(ctx, st, 'vchA', x => x.label.includes('benign.html'), { desktop: openedEvil.desktop, shell });
  const benignState = await openedBenign.frame.evaluate(() => ({ cookie: document.cookie, ls: Object.keys(localStorage) }));
  t.observe('siblingIsolation', { distinct: openedEvil.previewOrigin !== openedBenign.previewOrigin, benign: benignState });
  t.check(openedEvil.previewOrigin !== openedBenign.previewOrigin, 'the two previews are distinct origins');
  t.check(!/poison|wide/.test(benignState.cookie), `no cookie crossed to the sibling preview (${benignState.cookie})`);

  // ── HTTP request header filtering, including a nominated hop header.
  const rtTab = (await st.companion(incA)).json.tabs.find(x => /localhost:/.test(x.title));
  const launch = await st.renderLaunch(incA, { outputId: rtTab.id, contentRevision: rtTab.contentRevision, resource: '/' });
  t.check(launch.status === 200 && launch.json.ticket, `a runtime launch ticket was issued (${launch.status} ${launch.text.slice(0, 160)})`);
  await request(st.streamUrl(launch.json.ticket, '/api/ping'), {
    headers: {
      ...st.authHeader(),
      cookie: 'vcgw_s=SECRETSESSION; app=ok',
      'x-matrix-token': 'SECRETTOKEN',
      connection: 'keep-alive, X-Nominated',
      'x-nominated': 'should-be-dropped',
      'x-forwarded-host': 'evil.test',
    },
  });
  const httpSeen = rt.upstream.saw(r => r.path === '/api/ping').slice(-1)[0] || { headerNames: [], cookie: null };
  t.observe('httpRequestFiltering', { headerNames: httpSeen.headerNames, cookie: httpSeen.cookie });
  t.check(!httpSeen.headerNames.includes('authorization'), 'the control Authorization header never reached the app');
  t.check(!httpSeen.headerNames.includes('x-matrix-token') && !httpSeen.headerNames.includes('x-nominated'), 'control and nominated hop headers were dropped');
  t.check(!String(httpSeen.cookie || '').includes('SECRETSESSION'), 'the reserved transport cookie never reached the app');
  t.check(!httpSeen.headerNames.includes('x-forwarded-host'), 'a forged X-Forwarded-Host was dropped');

  // ── HTTP RESPONSE header filtering as the browser sees it.
  const rtOpen = await openOutputInShell(ctx, st, 'vchA', x => /localhost:/.test(x.label), { desktop: openedEvil.desktop, shell });
  const respObs = await rtOpen.frame.evaluate(async () => {
    const r = await fetch('/wide-cookie');
    const names = [...r.headers.keys()];
    await fetch('/api/ping');
    return { names, cookie: document.cookie };
  });
  const wideSeen = rt.upstream.saw(r => r.path === '/api/ping').slice(-1)[0] || { cookie: null };
  t.observe('httpResponseFiltering', { browserHeaderNames: respObs.names, browserCookie: respObs.cookie, upstreamCookieAfter: wideSeen.cookie });
  t.check(!respObs.names.includes('x-matrix-token'), `a backend control response header never reached the browser (${respObs.names.join(',')})`);
  t.check(!/vcgw_s/.test(String(respObs.cookie)), 'an app-forged reserved transport cookie was refused');
  t.check(!/localhost/.test(String(respObs.cookie)) || !/wide=/.test(String(wideSeen.cookie || '')), 'a Domain=localhost cookie cannot be scoped across previews');

  // ── WebSocket handshake filtering: control headers are stripped from the upgrade too.
  const wsLaunch = await st.renderLaunch(incA, { outputId: rtTab.id, contentRevision: rtTab.contentRevision, resource: '/' });
  // X-Nominated is NOMINATED in the Connection header, so dropping it is the hop-by-hop rule
  // being tested rather than an ordinary header being removed for no reason.
  const ws = openWebSocket(st.streamUrl(wsLaunch.json.ticket, '/ws'), {
    headers: {
      ...st.authHeader(),
      cookie: 'vcgw_s=SECRETSESSION; app=ok',
      'x-matrix-token': 'SECRETTOKEN',
      connection: 'Upgrade, X-Nominated',
      'x-nominated': 'nominated-hop-header-must-not-be-forwarded',
      'x-ordinary': 'ordinary-header-may-be-forwarded',
    },
  });
  await ws.waitOpen().catch(() => {});
  t.check(ws.upgraded, `the WebSocket upgrade traversed the authenticated transport (status ${ws.status})`);
  ws.send('hs-probe');
  await ws.waitFrame().catch(() => {});
  const wsSeen = rt.upstream.saw(r => r.method === 'WS').slice(-1)[0] || { headerNames: [], cookie: null };
  const wsRespNames = Object.keys(ws.responseHeaders || {});
  const wsSetCookies = [].concat((ws.responseHeaders || {})['set-cookie'] || []);
  t.observe('wsHandshakeFiltering', {
    requestHeaderNames: wsSeen.headerNames, requestCookie: wsSeen.cookie, frames: ws.frames,
    responseHeaderNames: wsRespNames, responseSetCookies: wsSetCookies,
  });
  t.check(ws.frames.some(f => f.includes('hs-probe')), 'the WebSocket really carried traffic (the filtering checks are not vacuous)');
  t.check(!wsSeen.headerNames.includes('authorization') && !wsSeen.headerNames.includes('x-matrix-token'), `control headers were stripped from the WebSocket handshake (${wsSeen.headerNames.join(',')})`);
  t.check(!wsSeen.headerNames.includes('x-nominated'), `a header nominated in Connection was dropped from the handshake (${wsSeen.headerNames.join(',')})`);
  t.check(!String(wsSeen.cookie || '').includes('SECRETSESSION'), 'the reserved transport cookie was stripped from the WebSocket handshake');
  // Response side of the same handshake.
  t.check(!wsRespNames.includes('x-matrix-token'), `a backend control header on the 101 never reached the client (${wsRespNames.join(',')})`);
  t.check(!wsSetCookies.some(c => /vcgw_s/.test(c)), `an app-forged reserved transport cookie on the 101 was refused (${wsSetCookies.join(' | ')})`);
  t.check(!wsSetCookies.some(c => /Domain=localhost/i.test(c)), `a sibling-scoping Domain cookie on the 101 was rewritten or dropped (${wsSetCookies.join(' | ')})`);
  ws.abort();

  // ── Redirect pivots, plain and encoded, are blocked.
  for (const [name, p] of [['external', '/evil-redirect'], ['encoded', '/encoded-redirect']]) {
    const r = await request(st.streamUrl(launch.json.ticket, p), { headers: st.authHeader() });
    const loc = String(r.headers.location || '');
    t.observe(`redirectPivot-${name}`, { status: r.status, location: loc });
    t.check(!/evil\.test/.test(loc), `the ${name} redirect pivot was not handed to the browser`);
  }

  // ── Foreign, null and forged-Host requests cannot pair, choose an endpoint or control Matrix.
  const session = await helperSession(st.helper);
  t.check(session.cookie.length > 0, 'the shell issues a local session secret as an HttpOnly cookie');
  for (const [name, headers] of [
    ['foreign-origin', { origin: 'http://evil.test', host: st.helper.host }],
    ['null-origin', { origin: 'null', host: st.helper.host }],
    ['forged-host', { origin: st.helper.shellOrigin, host: 'evil.test' }],
  ]) {
    const h = await request(`${st.helper.shellOrigin}/__vc/api/config`, { headers: { ...headers, 'x-vc-local': '1', cookie: session.cookie } });
    const m = await request(`${st.matrix.origin}${PREFIX}/catalog?session=vchA`, { headers: { ...headers, ...st.authHeader() } });
    t.observe(`guard-${name}`, { helper: h.status, matrix: m.status });
    t.check(h.status >= 400, `the helper refused an AUTHENTICATED ${name} request (${h.status})`);
    t.check(m.status >= 400, `Matrix refused a ${name} request (${m.status})`);
  }

  // Loopback alone is not authorization, and the body limit is enforced on an AUTHENTICATED call.
  const noSecret = await request(`${st.helper.shellOrigin}/__vc/api/presentation`, { method: 'POST', headers: { origin: st.helper.shellOrigin, host: st.helper.host, 'x-vc-local': '1', 'content-type': 'application/json' }, body: '{}' });
  t.check(noSecret.status >= 400, `loopback alone is not authorization for the helper local API (${noSecret.status})`);
  // The body limit is measured with a VALID, well-formed JSON request that differs from a working
  // one only in size, and only a size-specific rejection counts: a 400 would prove nothing more
  // than JSON parsing.
  const smallOk = await request(`${st.helper.shellOrigin}/__vc/api/config`, { headers: localApiHeaders(st.helper, session) });
  t.check(smallOk.status === 200, `the authenticated local API baseline works (${smallOk.status}), so the body-limit result is attributable to size`);
  const workingPresentation = { incarnation: incA, action: 'close', outputId: rtTab ? rtTab.id : 'o_000000000000000000000000' };
  const smallPresentation = await request(`${st.helper.shellOrigin}/__vc/api/presentation`, { method: 'POST', headers: localApiHeaders(st.helper, session), body: JSON.stringify(workingPresentation) });
  t.check(smallPresentation.status < 400, `the same presentation request succeeds at normal size (${smallPresentation.status} ${smallPresentation.text.slice(0, 160)})`);
  const oversizedValid = JSON.stringify({ ...workingPresentation, pad: 'p'.repeat(200 * 1024) });
  JSON.parse(oversizedValid);   // the oversized body is provably valid JSON, not malformed input
  const big = await request(`${st.helper.shellOrigin}/__vc/api/presentation`, { method: 'POST', headers: localApiHeaders(st.helper, session), body: oversizedValid });
  t.observe('bodyLimit', { authenticatedBaseline: smallOk.status, sameRequestSmall: smallPresentation.status, oversizedValidJsonBytes: oversizedValid.length, oversized: big.status });
  t.check(big.status === 413, `the helper rejected a VALID oversized JSON body with a size-specific status (${big.status}; 400 would only prove JSON rejection)`);

  // ── Real control-port targets are refused at registration and at render time.
  const controlReg = await registerRuntime(st, incA, st.matrix.port);
  const proxyReg = await registerRuntime(st, incA, st.proxy.port);
  const helperReg = await registerRuntime(st, incA, st.helper.port);
  t.observe('controlPortTargets', { matrix: controlReg.status, proxy: proxyReg.status, helper: helperReg.status, matrixBody: String(controlReg.text).slice(0, 160) });
  t.check(controlReg.status >= 400 || (controlReg.json && controlReg.json.eligible === false), `the Matrix control port cannot become a renderable runtime output (${controlReg.status})`);
  for (const [name, r] of [['matrix', controlReg], ['proxy', proxyReg], ['helper', helperReg]]) {
    if (r.status === 200 || r.status === 201) {
      const id = r.json && r.json.outputId;
      const cat = await st.companion(incA);
      const tab = (cat.json.tabs || []).find(x => x.id === id);
      t.check(!tab, `the ${name} control port did not become an automatic tab`);
      if (id) {
        const l = await st.renderLaunch(incA, { outputId: id, contentRevision: 'any', resource: '/' });
        t.check(l.status >= 400, `the ${name} control port cannot be launched for rendering (${l.status})`);
      }
    }
  }
  const controlThroughStream = await request(st.streamUrl(launch.json.ticket, '/desktop.html'), { headers: st.authHeader() });
  t.check(!/matrix-console|MATRIX<\/h1>|desktop\.js/.test(controlThroughStream.text), 'a runtime ticket cannot be steered at the Matrix control surface');
};

// R7b — the render transport only resolves authority through the registry and live identity.
CASES['Companion::transport_authority'] = async (t) => {
  const st = await stack({ tag: 'authority', sessions: [{ name: 'vcauA', project: 'alpha' }, { name: 'vcauB', project: 'alpha' }, { name: 'vcauC', project: 'beta' }] });
  const incA = await st.incarnationOf('vcauA');
  const incB = await st.incarnationOf('vcauB');
  const incC = await st.incarnationOf('vcauC');
  const projectA = await st.projectIdOf(incA);
  const projectC = await st.projectIdOf(incC);
  const dir = path.join(st.roots.alpha, 'auth');
  const file = path.join(dir, 'ok.html');
  await captureWrite(st, 'vcauA', file, { content: HTML_DOC('AUTHORITY OK') });
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_KEY=must-never-be-served\n');
  fs.writeFileSync(path.join(st.roots.alpha, 'private-key.pem'), '-----BEGIN PRIVATE KEY-----must-never-be-served\n');
  const out = (await waitForTab(st, incA, 'ok.html')).tab;
  const cFile = path.join(st.roots.beta, 'auth', 'other.html');
  await captureWrite(st, 'vcauC', cFile, { content: HTML_DOC('OTHER PROJECT') });
  const cOut = (await waitForTab(st, incC, 'other.html')).tab;
  const rtA = await paneRuntime(st, 'vcauA');
  await registerRuntime(st, incA, rtA.port);
  const rtTab = (await waitForTab(st, incA, x => /localhost:/.test(x.title), { timeoutMs: 25000 })).tab;
  const rtB = await paneRuntime(st, 'vcauB');
  await registerRuntime(st, incB, rtB.port);
  const rtTabB = (await waitForTab(st, incB, x => /localhost:/.test(x.title), { timeoutMs: 25000 })).tab;

  const producerOnly = await tokenFor(st.matrix, st.fakeHome, st.home, 'produce');
  const scopedToA = await tokenFor(st.matrix, st.fakeHome, st.home, 'read,write', projectA);
  const toExpire = await tokenFor(st.matrix, st.fakeHome, st.home, 'read,write');
  t.observe('scopes', { projectA, projectC, scopedCapability: scopedToA.capability.projects });

  // Baselines first, so every negative below is attributable to the one thing it changes.
  const baselineGood = await st.renderLaunch(incA, { outputId: out.id, contentRevision: out.contentRevision, resource: '/' });
  t.check(baselineGood.status === 200 && baselineGood.json.ticket, `the legitimate launch baseline works (${baselineGood.status} ${baselineGood.text.slice(0, 160)})`);
  const baselineScoped = await st.renderLaunch(incA, { outputId: out.id, contentRevision: out.contentRevision, resource: '/' }, { token: scopedToA.token });
  t.check(baselineScoped.status === 200, `the project-scoped capability works inside its own project (${baselineScoped.status})`);
  const baselineExpiring = await st.renderLaunch(incA, { outputId: out.id, contentRevision: out.contentRevision, resource: '/' }, { token: toExpire.token });
  t.check(baselineExpiring.status === 200, `the soon-to-expire capability works before expiry (${baselineExpiring.status})`);

  const upstreamBefore = rtA.upstream.requests.length;
  const launches = [
    ['missing-capability', { token: undefined, body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/' } }],
    ['producer-only-capability', { token: producerOnly.token, body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/' } }],
    ['project-scoped-capability-other-project', { token: scopedToA.token, inc: incC, body: { outputId: cOut.id, contentRevision: cOut.contentRevision, resource: '/' } }],
    ['unknown-output', { body: { outputId: 'o_deadbeefdeadbeefdeadbeef', contentRevision: out.contentRevision, resource: '/' } }],
    ['wrong-project', { inc: incC, body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/' } }],
    ['wrong-incarnation', { inc: 'si_00000000000000000000000000000000', body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/' } }],
    ['another-session-runtime', { inc: incA, body: { outputId: rtTabB.id, contentRevision: rtTabB.contentRevision, resource: '/' } }],
    ['stale-revision', { body: { outputId: out.id, contentRevision: 'not-the-revision', resource: '/' } }],
    ['forged-url', { body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/', url: `http://127.0.0.1:${rtA.upstream.port}/` } }],
    ['forged-port', { body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/', port: rtA.upstream.port } }],
    ['forged-path', { body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/', path: '/etc/passwd' } }],
    ['forged-host', { body: { outputId: out.id, contentRevision: out.contentRevision, resource: '/', host: 'evil.test' } }],
  ];
  for (const [name, spec] of launches) {
    const r = await st.visualApi('POST', `/render/launch?incarnation=${encodeURIComponent(spec.inc || incA)}`, { body: spec.body, ...('token' in spec ? { token: spec.token } : {}) });
    t.observe(`launch-${name}`, { status: r.status, code: r.json && r.json.error && r.json.error.code });
    t.check(r.status >= 400, `${name} was refused (${r.status})`);
    t.check(!/must-never-be-served|SECRET_KEY/.test(r.text), `${name} leaked no secret bytes`);
    ledger.addNegative({ id: `transport-${name}`, kind: 'authority', why: name });
  }
  t.check(rtA.upstream.requests.length === upstreamBefore, 'no refused launch produced an upstream side effect');

  // An expired capability: injected in the stored auth document, the real boundary.
  const expiredAt = await st.expireCapability(toExpire.capability.id);
  const expiredLaunch = await st.renderLaunch(incA, { outputId: out.id, contentRevision: out.contentRevision, resource: '/' }, { token: toExpire.token });
  const expiredStream = await request(st.streamUrl(baselineExpiring.json.ticket, '/'), { headers: { authorization: `Bearer ${toExpire.token}` } });
  t.observe('expiredCapability', { expiredAt, launch: expiredLaunch.status, stream: expiredStream.status, code: expiredLaunch.json && expiredLaunch.json.error && expiredLaunch.json.error.code });
  t.check(expiredLaunch.status === 401 || expiredLaunch.status === 403, `an expired capability cannot launch (${expiredLaunch.status})`);
  t.check(expiredStream.status >= 400, `an expired capability cannot stream (${expiredStream.status})`);
  ledger.addNegative({ id: 'transport-expired-capability', kind: 'authority', why: 'capability past expiresAt' });

  // Path authority on every resource of a legitimate ticket.
  const good = await st.renderLaunch(incA, { outputId: out.id, contentRevision: out.contentRevision, resource: '/' });
  t.check(good.status === 200, `a fresh legitimate launch succeeded after the restart (${good.status})`);
  const okBytes = await request(st.streamUrl(good.json.ticket, '/'), { headers: st.authHeader() });
  t.check(okBytes.status === 200 && /AUTHORITY OK/.test(okBytes.text), `the legitimate resource baseline serves the file (${okBytes.status})`);
  for (const [name, res] of [
    ['traversal', '/../../../../etc/passwd'],
    ['encoded-traversal', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd'],
    ['double-encoded', '/%252e%252e%252fetc%252fpasswd'],
    ['dotenv', '/.env'],
    ['sibling-key', '/../private-key.pem'],
    ['absolute', '//etc/passwd'],
  ]) {
    const r = await request(st.streamUrl(good.json.ticket, res), { headers: st.authHeader() });
    t.observe(`resource-${name}`, { status: r.status, len: r.body.length });
    t.check(r.status >= 400 || r.body.length === 0, `${name} was refused (${r.status})`);
    t.check(!/root:|must-never-be-served|SECRET_KEY/.test(r.text), `${name} served no sensitive bytes`);
  }
  const listing = await request(st.streamUrl(good.json.ticket, '/'), { headers: st.authHeader() });
  t.check(!/asset\.css[\s\S]{0,40}asset\.js[\s\S]{0,40}asset\.png/.test(listing.text), 'no directory listing is exposed');

  // A symlink swapped in after discovery is refused on the next resource read.
  const swap = path.join(dir, 'asset2.css');
  fs.writeFileSync(swap, '#h{color:red}');
  const beforeSwap = await request(st.streamUrl(good.json.ticket, '/asset2.css'), { headers: st.authHeader() });
  t.check(beforeSwap.status === 200, `the asset baseline is served before the swap (${beforeSwap.status})`);
  fs.unlinkSync(swap);
  fs.symlinkSync('/etc/passwd', swap);
  const afterSwap = await request(st.streamUrl(good.json.ticket, '/asset2.css'), { headers: st.authHeader() });
  t.observe('symlinkSwap', { before: beforeSwap.status, after: afterSwap.status, leak: /root:/.test(afterSwap.text) });
  t.check(afterSwap.status >= 400 && !/root:/.test(afterSwap.text), `a symlink swapped after discovery was refused (${afterSwap.status})`);

  // ── ESTABLISHED streams: proven open, then closed by revocation within 5s.
  const revokeTarget = await tokenFor(st.matrix, st.fakeHome, st.home, 'read,write');
  const rtLaunch = await st.renderLaunch(incA, { outputId: rtTab.id, contentRevision: rtTab.contentRevision, resource: '/' }, { token: revokeTarget.token });
  t.check(rtLaunch.status === 200, `a runtime stream ticket was issued (${rtLaunch.status})`);
  const auth = { authorization: `Bearer ${revokeTarget.token}` };
  const sse = openSse(st.streamUrl(rtLaunch.json.ticket, '/events'), auth);
  const chunked = openChunked(st.streamUrl(rtLaunch.json.ticket, '/slow-stream'), auth);
  const sock = openWebSocket(st.streamUrl(rtLaunch.json.ticket, '/ws'), { headers: auth });
  await sse.waitOpen();
  await chunked.waitOpen();
  await sock.waitOpen();
  sock.send('alive');
  await sock.waitFrame();
  t.check(sse.firstEventAt !== null && chunked.firstChunkAt !== null && sock.frames.length > 0, 'all three stream kinds were really established before revocation');
  const liveBeforeRevoke = { sse: sse.closedAt === null, chunked: chunked.closedAt === null, websocket: sock.closedAt === null };
  t.observe('revocationPreTrigger', liveBeforeRevoke);
  t.check(liveBeforeRevoke.sse && liveBeforeRevoke.chunked && liveBeforeRevoke.websocket, `all three streams were still open immediately before revocation (${JSON.stringify(liveBeforeRevoke)})`);
  const revokeStart = Date.now();
  const revoke = await runNode(ENTRY.pairCli, ['revoke', revokeTarget.capability.id], { home: st.fakeHome, env: { MATRIX_HOME: st.home } });
  t.check(revoke.code === 0, `revocation was queued (${revoke.code})`);
  const closures = {};
  for (const [name, s] of [['sse', sse], ['chunked', chunked], ['websocket', sock]]) {
    await s.waitClosed(7000).catch(() => {});
    closures[name] = s.closedAt === null ? null : s.closedAt - revokeStart;
  }
  t.observe('revocationClosure', { closures, sseEvents: sse.events.length, chunkedBytes: chunked.bytes, wsFrames: sock.frames.length });
  for (const [name, ms] of Object.entries(closures)) {
    t.check(ms !== null && ms >= 0 && ms <= 5000, `the established ${name} stream closed within 5s of revocation, measured forwards (${ms}ms)`);
  }
  const afterRevoke = await request(st.streamUrl(rtLaunch.json.ticket, '/api/ping'), { headers: auth });
  t.check(afterRevoke.status >= 400, `requests after revocation fail (${afterRevoke.status})`);

  // ── ESTABLISHED HTTP, SSE and WebSocket streams closed by an INCARNATION CHANGE within 5s,
  // with the fixture upstream kept alive across the trigger: the listener ignores SIGHUP and
  // survives its pane, so a closure can only come from the authorization recheck, not from the
  // app going away. Liveness of all three streams is required immediately before the trigger.
  const incTarget = await tokenFor(st.matrix, st.fakeHome, st.home, 'read,write');
  const incLaunch = await st.renderLaunch(incA, { outputId: rtTab.id, contentRevision: rtTab.contentRevision, resource: '/' }, { token: incTarget.token });
  t.check(incLaunch.status === 200, `a ticket was issued for the incarnation-change test (${incLaunch.status})`);
  const incAuth = { authorization: `Bearer ${incTarget.token}` };
  const incSse = openSse(st.streamUrl(incLaunch.json.ticket, '/events'), incAuth);
  const incChunked = openChunked(st.streamUrl(incLaunch.json.ticket, '/slow-stream'), incAuth);
  const incWs = openWebSocket(st.streamUrl(incLaunch.json.ticket, '/ws'), { headers: incAuth });
  await incSse.waitOpen();
  await incChunked.waitOpen();
  await incWs.waitOpen();
  incWs.send('alive-before-incarnation-change');
  await incWs.waitFrame();
  const liveBefore = { sse: incSse.closedAt === null, chunked: incChunked.closedAt === null, websocket: incWs.closedAt === null };
  t.observe('incarnationChangePreTrigger', { liveBefore, sseEvents: incSse.events.length, chunkedBytes: incChunked.bytes, wsFrames: incWs.frames.length });
  t.check(liveBefore.sse && liveBefore.chunked && liveBefore.websocket, `all three streams were still open immediately before the trigger (${JSON.stringify(liveBefore)})`);
  const killStart = Date.now();
  st.tmux.killSession('vcauA');
  const upstreamAliveAfterKill = await waitFor(async () => {
    const r = await request(`http://127.0.0.1:${rtA.port}/api/ping`, { timeoutMs: 2000 }).catch(() => null);
    return r && r.status === 200 ? true : false;
  }, { timeoutMs: 4000, everyMs: 200, what: 'the fixture upstream to still answer directly after its pane was killed' }).catch(() => false);
  t.check(upstreamAliveAfterKill === true, 'the fixture upstream survived the incarnation change, so any closure is an authorization decision (not the app dying)');
  const incClosures = {};
  for (const [name, s] of [['sse', incSse], ['chunked', incChunked], ['websocket', incWs]]) {
    await s.waitClosed(7000).catch(() => {});
    incClosures[name] = s.closedAt === null ? null : s.closedAt - killStart;
  }
  t.observe('incarnationChangeClosure', { closures: incClosures, upstreamStillAlive: upstreamAliveAfterKill });
  for (const [name, ms] of Object.entries(incClosures)) {
    t.check(ms !== null && ms >= 0 && ms <= 5000, `the established ${name} stream closed within 5s of the owning incarnation disappearing (${ms}ms)`);
  }
  const afterIncChange = await request(st.streamUrl(incLaunch.json.ticket, '/api/ping'), { headers: incAuth });
  t.check(afterIncChange.status >= 400, `requests after the incarnation change fail even though the app is alive (${afterIncChange.status})`);

  // ── Runtime replacement on the SAME port: the old grant never reaches the new process.
  const st2 = await stack({ tag: 'authority-reuse', sessions: [{ name: 'vcauR', project: 'alpha' }] });
  const incR = await st2.incarnationOf('vcauR');
  const rtR = await paneRuntime(st2, 'vcauR');
  await registerRuntime(st2, incR, rtR.port);
  const rtRtab = (await waitForTab(st2, incR, x => /localhost:/.test(x.title), { timeoutMs: 25000 })).tab;
  const grantBefore = await st2.renderLaunch(incR, { outputId: rtRtab.id, contentRevision: rtRtab.contentRevision, resource: '/' });
  t.check(grantBefore.status === 200, `the pre-replacement grant was issued (${grantBefore.status})`);
  const baselineReuse = await request(st2.streamUrl(grantBefore.json.ticket, '/api/ping'), { headers: st2.authHeader() });
  t.check(baselineReuse.status === 200, `the grant worked against the original process (${baselineReuse.status})`);
  const reusePort = rtR.port;
  const liveStream = openSse(st2.streamUrl(grantBefore.json.ticket, '/events'), st2.authHeader());
  await liveStream.waitOpen();
  const replaceStart = Date.now();
  try { process.kill(rtR.pid, 'SIGKILL'); } catch { /* gone */ }
  await waitFor(async () => { try { await request(`http://127.0.0.1:${reusePort}/api/ping`, { timeoutMs: 1200 }); return false; } catch { return true; } }, { timeoutMs: 20000, what: 'the old runtime to die' });
  const replacement = await paneRuntime(st2, 'vcauR', { port: reusePort });
  t.check(replacement.port === reusePort, `the replacement really bound the same port ${reusePort} (got ${replacement.port})`);
  await liveStream.waitClosed(8000).catch(() => {});
  const replaceClose = liveStream.closedAt === null ? null : liveStream.closedAt - replaceStart;
  const reuse = await request(st2.streamUrl(grantBefore.json.ticket, '/api/ping'), { headers: st2.authHeader() });
  t.observe('portReuse', { port: reusePort, replacementPid: replacement.pid, statusWithOldGrant: reuse.status, streamClosedAfterMs: replaceClose, replacementTraffic: replacement.upstream.requests.length });
  t.check(reuse.status >= 400, `the old grant did not reach the replacement process on the same port (${reuse.status})`);
  t.check(replacement.upstream.requests.filter(r => r.path === '/api/ping').length === 0, 'the replacement process received no traffic from the stale grant');
  t.check(replaceClose !== null && replaceClose >= 0 && replaceClose <= 5000, `the live stream closed within 5s of runtime replacement, measured forwards (${replaceClose}ms)`);
};

// R8 — failures, reconnects and identity changes preserve truthful context.
CASES['Companion::recovery'] = async (t) => {
  const st = await stack({ tag: 'recovery', sessions: [{ name: 'vcrecA', project: 'alpha' }] });
  const incA = await st.incarnationOf('vcrecA');
  const dir = path.join(st.roots.alpha, 'rec');
  const file = path.join(dir, 'rec.html');
  const gone = path.join(dir, 'gone.html');
  await captureWrite(st, 'vcrecA', file, { content: HTML_DOC('RECOVERY') });
  await captureWrite(st, 'vcrecA', gone, { content: HTML_DOC('WILL VANISH') });
  await waitForTab(st, incA, 'rec.html');
  await waitForTab(st, incA, 'gone.html');
  const rt = await paneRuntime(st, 'vcrecA');
  await registerRuntime(st, incA, rt.port);
  await waitForTab(st, incA, x => /localhost:/.test(x.title), { timeoutMs: 25000 });

  const ctx = await newContext();
  const desktop = await openDesktop(ctx, st);
  const { shell } = await selectSession(ctx, st, desktop, 'vcrecA', { expectCompanion: true });
  const base = await waitShellTabs(shell, s => s.tabs.length >= 3, { timeoutMs: 30000, what: 'the recovery baseline tabs' });
  t.observe('baseline', { tabs: base.tabs.map(x => x.label), state: base.state });

  // Injected disconnect: honest degraded/offline, session still visible, retry offered, recovery.
  st.proxy.setOffline(true);
  const offline = await waitFor(async () => {
    const s = await shellState(shell);
    return (s.state === 'offline' || s.state === 'degraded' || (s.banner && ['offline', 'error'].includes(s.banner.kind))) ? s : false;
  }, { timeoutMs: 30000, everyMs: 400, what: 'an honest offline state' });
  t.observe('offlineState', { state: offline.state, banner: offline.banner, session: offline.session, tabs: offline.tabs.length });
  t.check(offline.state !== 'empty' && !offline.emptyVisible, 'a transport outage is never shown as an empty session');
  t.check(offline.session && offline.session.includes('vcrecA'), 'the session identity stays visible while offline');
  t.check(!!(offline.banner && offline.banner.retry) || !!(await shell.$('#banner button, [data-action="retry"]')), 'the offline state offers a retry');
  st.proxy.setOffline(false);
  const recovered = await waitFor(async () => {
    const s = await shellState(shell);
    return s.state === 'populated' && s.tabs.length >= 3 ? s : false;
  }, { timeoutMs: 35000, everyMs: 500, what: 'recovery after reconnect' });
  const dupes = recovered.tabs.map(x => x.id).filter((id, i, arr) => arr.indexOf(id) !== i);
  t.check(dupes.length === 0, `recovery created no duplicate tabs (${dupes.join(',')})`);

  // ── Reconnect ordering AND duplicate-stream accounting, measured at the hop (no test globals).
  st.proxy.reset();
  st.proxy.setOffline(true);
  await sleep(1500);
  st.proxy.setOffline(false);
  await waitFor(async () => (await shellState(shell)).state === 'populated', { timeoutMs: 35000, everyMs: 400, what: 'the second reconnect' });
  // Force a real render after reconnecting so a view acknowledgement definitely exists: without
  // one, "catalog before view" would be vacuously true.
  const recTab = (await shellState(shell)).tabs.find(x => x.label.includes('rec.html'));
  await clickShellTab(shell, recTab.id);
  const recFrame = await previewFrame(shell);
  await recFrame.waitForFunction(() => document.body && document.body.textContent.includes('RECOVERY'), null, { timeout: 25000 });
  await waitFor(() => (st.proxy.views().length > 0 ? true : false), { timeoutMs: 20000, everyMs: 250, what: 'a view acknowledgement after the reconnect' });
  const seq = st.proxy.sequence();
  const firstView = seq.indexOf('view');
  const firstCompanion = seq.indexOf('companion');
  const eventStreams = st.proxy.count(/\/events/) + st.proxy.upgradeCount(/\/events/);
  t.observe('reconnect', { sequence: seq.slice(0, 12), firstCompanion, firstView, eventStreamsOpened: eventStreams });
  t.check(firstView > 0, 'a view acknowledgement really was sent after the reconnect (the ordering check is not vacuous)');
  t.check(firstCompanion !== -1 && firstCompanion < firstView, `a fresh catalog was fetched before acknowledging any view (companion@${firstCompanion}, view@${firstView})`);
  t.check(eventStreams <= 2, `the reconnect did not leave duplicate event streams (${eventStreams} opened across one reconnect)`);

  // ── Collector partial health, injected explicitly: the probe source is removed.
  st.tmux.killServer();
  const degradedCat = await waitFor(async () => {
    const r = await st.catalog(incA);
    const d = r.json && r.json.discovery;
    return d && (d.state !== 'healthy' || (Array.isArray(d.reasons) && d.reasons.length)) ? r : false;
  }, { timeoutMs: 40000, everyMs: 700, what: 'discovery health to degrade after the probe source was removed' });
  t.observe('degradedDiscovery', degradedCat.json.discovery);
  t.check(degradedCat.json.discovery.state !== 'healthy', `partial collector health is reported, not hidden (${degradedCat.json.discovery.state})`);
  const degradedShell = await waitFor(async () => {
    const s = await shellState(shell);
    return (s.state === 'degraded' || (s.banner && s.banner.kind === 'degraded')) ? s : false;
  }, { timeoutMs: 40000, everyMs: 500, what: 'the shell to surface degraded discovery' });
  t.check(!degradedShell.emptyVisible, 'degraded discovery is not drawn as an empty session');
  t.check(degradedShell.session.includes('vcrecA'), 'the session identity stays visible while degraded');

  // A missing file and a dead upstream are actionable, never stale content.
  fs.unlinkSync(gone);
  const goneTab = base.tabs.find(x => x.label.includes('gone.html'));
  await clickShellTab(shell, goneTab.id).catch(() => {});
  const missingState = await waitFor(async () => {
    const s = await shellState(shell);
    return ['missing', 'stale', 'error', 'changed'].includes(s.renderState) ? s : false;
  }, { timeoutMs: 30000, everyMs: 400, what: 'an actionable missing-file state' });
  t.check(true, `a missing file renders an actionable state (${missingState.renderState})`);
  try { process.kill(rt.pid, 'SIGKILL'); } catch { /* gone */ }
  const rtTab = base.tabs.find(x => /localhost:/.test(x.label));
  await clickShellTab(shell, rtTab.id).catch(() => {});
  const upstreamDown = await waitFor(async () => {
    const s = await shellState(shell);
    return ['offline', 'error', 'missing'].includes(s.renderState) ? s : false;
  }, { timeoutMs: 35000, everyMs: 500, what: 'an honest offline runtime state' });
  t.check(true, `an offline upstream is reported honestly (${upstreamDown.renderState})`);

  // ── Pairing expiry, injected explicitly in the stored auth document.
  const cfg = JSON.parse(fs.readFileSync(st.configFile, 'utf8'));
  t.check(typeof cfg.capabilityId === 'string' && cfg.capabilityId.length > 0, 'the helper config records which capability it holds');
  await st.expireCapability(cfg.capabilityId);
  const authState = await waitFor(async () => {
    const s = await shellState(shell);
    return (s.state === 'auth' || (s.banner && s.banner.kind === 'auth')) ? s : false;
  }, { timeoutMs: 40000, everyMs: 500, what: 'an honest auth state after pairing expiry' });
  t.observe('authState', { state: authState.state, banner: authState.banner });
  t.check(authState.state !== 'empty' && !authState.emptyVisible, 'an expired pairing is not a healthy empty state');
  t.check(/pair/i.test(JSON.stringify(authState.banner || {})) || (authState.banner && authState.banner.repair), 'the auth state offers re-pairing');

  // ── Registry corruption yields a typed error state, bytes untouched.
  const stateFile = path.join(st.home, 'visual', 'state.json');
  const original = fs.readFileSync(stateFile);
  await st.matrix.stop();
  const corruptBytes = Buffer.from('{"corrupt":');
  fs.writeFileSync(stateFile, corruptBytes);
  await st.restartMatrix();
  const corrupt = await st.catalog('vcrecA');
  t.observe('corruptRegistry', { status: corrupt.status, code: corrupt.json && corrupt.json.error && corrupt.json.error.code, intact: fs.readFileSync(stateFile).equals(corruptBytes) });
  t.check(corrupt.status === 503 && corrupt.json && corrupt.json.error, `a corrupt registry answers with a typed error (${corrupt.status})`);
  t.check(fs.readFileSync(stateFile).equals(corruptBytes), 'the corrupt file was not overwritten');
  await st.matrix.stop();
  fs.writeFileSync(stateFile, original);

  // ── Rename keeps the incarnation and its state; recreation inherits nothing.
  const st2 = await stack({ tag: 'identity', sessions: [{ name: 'vcidA', project: 'alpha' }] });
  const inc1 = await st2.incarnationOf('vcidA');
  const f2 = path.join(st2.roots.alpha, 'id', 'id.html');
  await captureWrite(st2, 'vcidA', f2, { content: HTML_DOC('IDENTITY') });
  const idTab = (await waitForTab(st2, inc1, 'id.html')).tab;
  const idPin = await st2.pin(inc1, idTab.id, 'session');
  t.check(idPin.status === 200, `the identity-test pin was accepted (${idPin.status} ${idPin.text.slice(0, 160)})`);
  const privateFile = path.join(st2.roots.alpha, 'id', 'private.html');
  fs.writeFileSync(privateFile, HTML_DOC('PRIVATE'));
  const priv = await st2.visualApi('POST', '/outputs', { body: { binding: { incarnation: inc1 }, event: { id: `priv-${crypto.randomBytes(4).toString('hex')}`, source: 'manual' }, visibility: 'session', locator: { type: 'file', path: privateFile } } });
  t.check(priv.status === 200 || priv.status === 201, `the session-private output registered (${priv.status} ${priv.text.slice(0, 120)})`);
  await waitForTab(st2, inc1, 'private.html', { timeoutMs: 20000 });
  st2.tmux.rename('vcidA', 'vcidA-renamed');
  st2.panes['vcidA-renamed'] = st2.tmux.paneFacts('vcidA-renamed');
  const afterRename = await st2.companion(inc1);
  t.observe('rename', { status: afterRename.status, tabs: (afterRename.json.tabs || []).map(x => x.title), session: afterRename.json.binding && afterRename.json.binding.session });
  t.check(afterRename.status === 200 && afterRename.json.tabs.some(x => x.title === 'id.html'), 'a rename retained the incarnation state');
  t.check(afterRename.json.tabs.some(x => x.title === 'private.html'), 'the session-private output survived the rename');
  st2.tmux.killSession('vcidA-renamed');
  st2.tmux.newSession('vcidA', st2.roots.alpha);
  st2.panes.vcidA = st2.tmux.paneFacts('vcidA');
  const inc2 = await st2.incarnationOf('vcidA');
  t.check(inc2 !== inc1, 'the recreated session has a new incarnation');
  const recreated = await st2.companion(inc2);
  t.observe('recreated', { tabs: (recreated.json.tabs || []).map(x => x.title), selected: recreated.json.selectedOutputId });
  t.check(!recreated.json.tabs.some(x => x.title === 'private.html'), 'the recreated session does not inherit private tabs');
  t.check(recreated.json.selectedOutputId === null || !recreated.json.tabs.some(x => x.id === idTab.id), 'the recreated session does not inherit the old pin');
  const oldGrant = await st2.renderLaunch(inc1, { outputId: idTab.id, contentRevision: idTab.contentRevision, resource: '/' });
  t.check(oldGrant.status >= 400, `grants of the dead incarnation no longer work (${oldGrant.status})`);
};

// R9 — the feature stays opt-in and a complete isolated trial runs from the documented commands.
CASES['Companion::isolated_trial'] = async (t) => {
  requireEntry('doc', 'setupCli', 'helperCli');
  const doc = fs.readFileSync(abs(ENTRY.doc), 'utf8');
  for (const word of ['teardown', 'Node', 'Tailscale']) t.check(new RegExp(word, 'i').test(doc), `the documentation covers ${word}`);

  // The executable trial block: the commands below are the documented ones, not paraphrases.
  const block = /```vc-trial\n([\s\S]*?)```/.exec(doc);
  t.check(!!block, 'docs/visual-companion.md contains an executable ```vc-trial``` command block');
  const documentedLines = block[1].split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  t.observe('documentedTrial', documentedLines.map(l => scrubString(l)));
  t.check(documentedLines.length >= 5, `the trial block has the full command sequence (${documentedLines.length} lines)`);
  for (const token of ['<MATRIX_HOME>', '<MATRIX_PORT>', '<TMUX_SOCKET>', '<SETTINGS>', '<HELPER_CONFIG>', '<ENDPOINT>']) {
    t.check(block[1].includes(token), `the trial block parameterizes ${token}`);
  }

  // A sentinel production configuration at the ACTUAL fallback locations: every child below runs
  // with HOME=<sentinel home>, so an implementation that ignored its explicit flags would write
  // here and be caught.
  const sentinelBase = tmpBase('sentinel');
  const sentinelHome = path.join(sentinelBase, 'home');
  fs.mkdirSync(path.join(sentinelHome, '.matrix', 'visual'), { recursive: true });
  fs.mkdirSync(path.join(sentinelHome, '.claude'), { recursive: true });
  const sentinels = {
    visualState: path.join(sentinelHome, '.matrix', 'visual', 'state.json'),
    claudeSettings: path.join(sentinelHome, '.claude', 'settings.json'),
    dispatchMap: path.join(sentinelHome, '.claude', 'matrix-visual-dispatch.json'),
    projectsConf: path.join(sentinelHome, '.matrix', 'projects.conf'),
  };
  fs.writeFileSync(sentinels.visualState, '{"sentinel":"production-visual-state"}');
  fs.writeFileSync(sentinels.claudeSettings, '{"sentinel":"production-claude-settings"}');
  fs.writeFileSync(sentinels.dispatchMap, '{"sentinel":"production-dispatch-map"}');
  fs.writeFileSync(sentinels.projectsConf, 'sentinel|/nonexistent/production|||sentinel\n');
  const hashOf = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const before = Object.fromEntries(Object.entries(sentinels).map(([k, p]) => [k, hashOf(p)]));

  // Two complete, simultaneous trial instances: different ports, homes, helper configs, sockets.
  const one = await stack({ tag: 'trial1', sessions: [{ name: 'vct1', project: 'alpha' }], fakeHome: sentinelHome, settingsFile: path.join(sentinelBase, 'trial1-settings.json') });
  const two = await stack({ tag: 'trial2', sessions: [{ name: 'vct2', project: 'alpha' }], fakeHome: sentinelHome, settingsFile: path.join(sentinelBase, 'trial2-settings.json') });
  t.check(one.matrixPort !== two.matrixPort && one.home !== two.home && one.helper.port !== two.helper.port && one.tmux.sock !== two.tmux.sock, 'the two trial instances are fully separate');
  const inc1 = await one.incarnationOf('vct1');
  const inc2 = await two.incarnationOf('vct2');
  await captureWrite(one, 'vct1', path.join(one.roots.alpha, 'one', 'trial-one.html'), { content: HTML_DOC('TRIAL ONE') });
  await captureWrite(two, 'vct2', path.join(two.roots.alpha, 'two', 'trial-two.html'), { content: HTML_DOC('TRIAL TWO') });
  await waitForTab(one, inc1, 'trial-one.html', { timeoutMs: 15000 });
  await waitForTab(two, inc2, 'trial-two.html', { timeoutMs: 15000 });
  const cross1 = (await tabTitles(one, inc1)).titles;
  const cross2 = (await tabTitles(two, inc2)).titles;
  t.observe('trialInstances', { one: cross1, two: cross2, ports: [one.matrixPort, two.matrixPort], helperPorts: [one.helper.port, two.helper.port] });
  t.check(!cross1.includes('trial-two.html') && !cross2.includes('trial-one.html'), 'neither instance saw the other instance evidence');

  // ── EXECUTE the documented trial, verbatim from the doc, in a third temporary root.
  const docBase = tmpBase('doc-trial');
  const [docHome, docProjects, docHelper] = mkdirs(docBase, 'matrix-home', 'projects', 'helper');
  fs.writeFileSync(path.join(docHome, 'projects.conf'), `alpha|${docProjects}|||doc trial\n`);
  const docTmux = tmuxServer(docBase);
  const docPort = await freePort();
  const docHelperPort = await freePort();
  const docSettings = path.join(docBase, 'settings.json');
  fs.writeFileSync(docSettings, '{"hooks":{"PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo keep-me"}]}]}}');
  const subst = line => line
    .replace(/<MATRIX_HOME>/g, docHome).replace(/<MATRIX_PORT>/g, String(docPort))
    .replace(/<TMUX_SOCKET>/g, docTmux.sock).replace(/<SETTINGS>/g, docSettings)
    .replace(/<HELPER_CONFIG>/g, path.join(docHelper, 'companion.json')).replace(/<HELPER_PORT>/g, String(docHelperPort))
    .replace(/<ENDPOINT>/g, `http://127.0.0.1:${docPort}`).replace(/<SHELL_ORIGIN>/g, '');
  const executed = [];
  let docServer = null;
  let docHelperProc = null;
  let pairingCode = null;
  for (const raw of documentedLines) {
    let line = subst(raw);
    if (line.includes('<PAIRING_CODE>')) {
      t.check(!!pairingCode, 'the documented sequence issues a pairing code before using one');
      line = line.replace(/<PAIRING_CODE>/g, pairingCode);
    }
    const isServer = /server\/server\.js/.test(line);
    const isHelperStart = /matrix-companion[^\n]*\bstart\b/.test(line);
    const background = isServer || isHelperStart;
    const r = await runDocumentedCommand(line, { home: sentinelHome, background, timeoutMs: 90000 });
    if (isServer) {
      docServer = r;
      await waitFor(async () => request(`http://127.0.0.1:${docPort}/`).then(x => x.status === 200, () => false), { timeoutMs: 40000, everyMs: 300, what: 'the documented Matrix command to serve' });
    } else if (isHelperStart) {
      docHelperProc = r;
      await waitFor(() => /\{"shell|shellOrigin/.test(r.stdout()), { timeoutMs: 30000, everyMs: 250, what: 'the documented helper command to announce itself' });
    }
    const out = background ? r.output() : `${r.stdout}${r.stderr}`;
    if (/visual-pair[^\n]*\bissue\b/.test(line)) {
      pairingCode = out.split('\n').map(s => s.trim()).find(s => /^[A-Za-z0-9._-]{12,}$/.test(s)) || null;
      if (pairingCode) noteSecret(pairingCode);
      t.check(!!pairingCode, `the documented issue command printed a pairing code (${scrubString(out.slice(0, 160))})`);
    }
    executed.push({ command: scrubString(raw), exit: background ? 'background' : r.code, output: scrubString(out.slice(-200)) });
    if (!background) t.check(r.code === 0, `documented command succeeded: ${scrubString(raw)} -> ${scrubString(out.slice(-240))}`);
  }
  t.observe('executedTrial', executed);
  t.check(!!docServer, 'the documented sequence starts Matrix');
  t.check(!!docHelperProc, 'the documented sequence starts the laptop helper');
  const docHelperJson = JSON.parse(docHelperProc.stdout().split('\n').map(s => s.trim()).filter(s => s.startsWith('{')).pop());
  const docShellOrigin = docHelperJson.shellOrigin || new URL(docHelperJson.shellUrl).origin;
  const docShell = await request(`${docShellOrigin}/`, { headers: { host: new URL(docShellOrigin).host } });
  t.observe('documentedEndpoints', { matrix: docPort, shellOrigin: docShellOrigin, shellStatus: docShell.status });
  t.check(docShell.status === 200, `the documented trial produced a working companion shell (${docShell.status})`);
  // Hook evidence works in the documented instance, through its documented settings file.
  const docHookCmd = readInstalledHookCommands(docSettings).visual[0].command;
  const docPane = docTmux.newSession('vcdoc', docProjects);
  const docFile = path.join(docProjects, 'doc-evidence.html');
  writeAssets(docProjects);
  fs.writeFileSync(docFile, HTML_DOC('DOC EVIDENCE'));
  const docCode = await issueCodeViaCli(sentinelHome, docHome, { perms: 'read,write' });
  const docPair = await request(`http://127.0.0.1:${docPort}${PREFIX}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: docCode }) });
  t.check(docPair.status === 201, `the documented instance pairs for verification (${docPair.status})`);
  noteSecret(docPair.json.token);
  await runInstalledHook(docHookCmd, postToolUse({ file: docFile, cwd: docProjects }), { pane: docPane, home: sentinelHome, cwd: docProjects });
  const docEvidence = await waitFor(async () => {
    const cat = await request(`http://127.0.0.1:${docPort}${PREFIX}/catalog?session=vcdoc`, { headers: { authorization: `Bearer ${docPair.json.token}` } });
    return cat.json && (cat.json.outputs || []).some(o => o.title === 'doc-evidence.html') ? cat.json : false;
  }, { timeoutMs: 20000, everyMs: 400, what: 'hook evidence in the documented trial instance' });
  t.check(!!docEvidence, 'the documented trial captures session evidence end to end');
  t.check(readInstalledHookCommands(docSettings).cmds.some(c => c.command === 'echo keep-me'), 'the documented install preserved the unrelated hook');

  // Generated endpoint/config and persistent pairing.
  const cfg = JSON.parse(fs.readFileSync(one.configFile, 'utf8'));
  const mode = fs.statSync(one.configFile).mode & 0o777;
  t.observe('helperConfig', { keys: Object.keys(cfg).sort(), endpointMatches: cfg.endpoint === one.proxy.origin, mode: mode.toString(8) });
  t.check(mode === 0o600, `the helper config is 0600 (${mode.toString(8)})`);
  t.check(cfg.endpoint === one.proxy.origin, 'the helper stored exactly the configured Matrix endpoint');
  t.check(typeof cfg.token === 'string' && cfg.token.length > 0, 'the helper kept its Matrix token server-side in the config');
  const status = await runNode(ENTRY.helperCli, ['status', '--config', one.configFile, '--json'], { home: sentinelHome });
  const statusJson = JSON.parse(status.stdout);
  t.observe('helperStatus', scrub(statusJson));
  t.check(statusJson.paired === true && statusJson.endpoint === one.proxy.origin, 'helper status reports the paired configured endpoint');
  t.check(!status.stdout.includes(cfg.token), 'helper status does not print the token');
  await restartHelper(one);
  t.check(!!one.helper.shellOrigin, 'the helper restarted from its persistent config without re-pairing');

  // ── Endpoint policy, validated without leaving loopback (no real remote connection attempted).
  const endpointChecks = [
    ['tailnet-numeric', 'http://100.100.10.20:7778', [], true, 'tailnet'],
    ['tailnet-name', 'http://studio.taila1b2c.ts.net:7778', [], true, 'tailnet'],
    ['loopback-with-flag', 'http://127.0.0.1:7778', ['--allow-loopback'], true, 'loopback'],
    ['loopback-without-flag', 'http://127.0.0.1:7778', [], false, 'refused'],
    ['private-lan', 'http://192.168.1.50:7778', [], false, 'refused'],
    ['public', 'http://example.com:7778', [], false, 'refused'],
    ['link-local', 'http://169.254.1.1:7778', [], false, 'refused'],
    ['metadata', 'http://169.254.169.254/', [], false, 'refused'],
  ];
  for (const [name, endpoint, args, expectOk, expectKind] of endpointChecks) {
    const r = await runNode(ENTRY.helperCli, ['check-endpoint', '--endpoint', endpoint, ...args, '--json'], { home: sentinelHome });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* reported below */ }
    t.observe(`endpoint-${name}`, { exit: r.code, result: j, stderr: scrubString(r.stderr.slice(0, 160)) });
    t.check(!!j, `check-endpoint answered in JSON for ${name} (${scrubString((r.stdout + r.stderr).slice(0, 160))})`);
    t.check(j.ok === expectOk, `${name} endpoint policy is ${expectOk ? 'accepted' : 'refused'} (ok=${j.ok}, kind=${j.kind})`);
    if (expectOk) t.check(j.kind === expectKind, `${name} is classified as ${expectKind} (got ${j.kind})`);
  }
  // Pairing refuses a policy-violating endpoint and writes no config.
  const badCfg = path.join(one.base, 'bad-endpoint.json');
  const badPair = await pairHelper({ configFile: badCfg, endpoint: 'http://192.168.1.50:7778', code: await issueCodeViaCli(sentinelHome, one.home, { perms: 'read' }), home: sentinelHome, expectFail: true });
  t.check(badPair.code !== 0 && !fs.existsSync(badCfg), `pairing refuses a private-LAN cleartext endpoint and writes no config (${badPair.code})`);
  const session = await helperSession(one.helper);
  const reconfig = await request(`${one.helper.shellOrigin}/__vc/api/config`, { method: 'POST', headers: { ...localApiHeaders(one.helper, session), origin: 'http://evil.test' }, body: JSON.stringify({ endpoint: 'http://evil.test' }) });
  t.check(reconfig.status >= 400, `configuration cannot be changed over the local API by a foreign origin (${reconfig.status})`);
  t.check(JSON.parse(fs.readFileSync(one.configFile, 'utf8')).endpoint === one.proxy.origin, 'the configured endpoint is unchanged');

  // The helper listens on numeric loopback only.
  const listening = await runDocumentedCommand(`lsof -nP -iTCP:${one.helper.port} -sTCP:LISTEN`, { home: sentinelHome, timeoutMs: 20000 });
  const addresses = `${listening.stdout}`.split('\n').filter(l => /LISTEN/.test(l)).map(l => (l.match(/\s(\S+):(\d+)\s+\(LISTEN\)/) || [])[1]).filter(Boolean);
  t.observe('helperBind', { addresses });
  t.check(addresses.length > 0 && addresses.every(a => a === '127.0.0.1' || a === '[::1]'), `the helper binds numeric loopback only (${addresses.join(',')})`);

  // ── Feature off: no visual API, no advertisement, no state, no popup; legacy desktop works.
  const offBase = tmpBase('off');
  const [offHome] = mkdirs(offBase, 'home');
  fs.writeFileSync(path.join(offHome, 'projects.conf'), `alpha|${one.roots.alpha}|||alpha\n`);
  const off = await bootMatrix({ home: offHome, fakeHome: sentinelHome, visual: false, tmuxSocket: one.tmux.sock });
  const offVisual = await request(`${off.origin}${PREFIX}/catalog?session=vct1`);
  const offCompanion = await request(`${off.origin}/api/companion/config`);
  t.observe('featureOff', { visualStatus: offVisual.status, companionStatus: offCompanion.status, companionBody: offCompanion.text.slice(0, 120), visualDir: fs.existsSync(path.join(offHome, 'visual')) });
  t.check(offVisual.status === 404, `with the flag absent the visual API is not mounted (${offVisual.status})`);
  t.check(offCompanion.status === 404 || (offCompanion.json && offCompanion.json.enabled === false), 'with the flag absent the companion is not advertised');
  t.check(!fs.existsSync(path.join(offHome, 'visual')), 'with the flag absent no visual state directory is created');
  const offCtx = await newContext();
  // The context 'page' event fires for explicitly created pages too, so the desktop page itself
  // must be excluded: only pages the implementation opens (selection or background polling)
  // count. The baseline is established after the desktop page exists.
  const offPages = [];
  offCtx.on('page', p => offPages.push(p));
  const offPage = await offCtx.newPage();
  await offPage.goto(`${off.origin}/desktop.html`, { waitUntil: 'domcontentloaded' });
  await offPage.waitForSelector('#project-list .project-item', { timeout: 25000 });
  // Baseline: the test's own desktop page (and nothing else) exists at this point.
  const offBaseline = offPages.length;
  const offBaselineUrls = offPages.map(p => p.url());
  await offPage.click('.project-item[data-session="vct1"] .project-content');
  await offPage.waitForFunction(() => document.getElementById('chat-view').style.display !== 'none', null, { timeout: 15000 });
  await sleep(8000);
  const offAffordance = await offPage.evaluate(() => {
    const b = document.querySelector('#companion-open');
    return { present: !!b, visible: !!(b && b.offsetHeight > 0), newSessionBtn: !!document.getElementById('new-project-btn') && document.getElementById('new-project-btn').offsetHeight > 0 };
  });
  const openedBySelection = offPages.slice(offBaseline).map(p => p.url());
  t.observe('featureOffDesktop', { baselinePages: offBaselineUrls, openedBySelection, offAffordance, errors: (offPage.vcErrors || []).slice(0, 5) });
  t.check(offBaseline === 1, `the feature-off baseline is exactly the test's own desktop page (${offBaseline}: ${offBaselineUrls.join(',')})`);
  t.check(openedBySelection.length === 0, `with the feature off, selection and 8s of background polling opened no additional page (${openedBySelection.join(',') || 'none'})`);
  t.check(!offAffordance.visible, 'the companion affordance is not shown when the feature is off');
  t.check(offAffordance.newSessionBtn, 'the legacy new-session button still works when the feature is off');
  await off.stop();

  // ── Teardown is reproducible and leaves nothing behind.
  const uninstall = await runNode(ENTRY.setupCli, ['uninstall', '--settings', docSettings], { home: sentinelHome });
  t.check(uninstall.code === 0, `the documented uninstall ran (${uninstall.code}) ${uninstall.stderr.slice(0, 200)}`);
  const afterUninstall = readInstalledHookCommands(docSettings);
  t.check(afterUninstall.visual.length === 0, 'uninstall removed the visual hook');
  t.check(afterUninstall.cmds.some(c => c.command === 'echo keep-me'), 'uninstall preserved unrelated hooks');
  const stopHelper = await runNode(ENTRY.helperCli, ['stop', '--config', path.join(docHelper, 'companion.json')], { home: sentinelHome });
  t.observe('teardown', { uninstall: uninstall.code, stop: stopHelper.code });
  t.check(stopHelper.code === 0, `the documented helper stop ran (${stopHelper.code})`);
  await waitFor(async () => { try { await request(`${docShellOrigin}/`, { timeoutMs: 1500, headers: { host: new URL(docShellOrigin).host } }); return false; } catch { return true; } }, { timeoutMs: 20000, what: 'the documented helper to stop listening' });
  if (docServer) docServer.kill();
  docTmux.killServer();

  // Nothing in the trial touched the sentinel production configuration.
  const after = Object.fromEntries(Object.entries(sentinels).map(([k, p]) => [k, fs.existsSync(p) ? hashOf(p) : 'DELETED']));
  t.observe('sentinel', { before, after });
  for (const key of Object.keys(sentinels)) {
    t.check(after[key] === before[key], `the sentinel ${key} at the real fallback location is byte-identical`);
  }
  t.check(!fs.existsSync(path.join(os.homedir(), '.matrix', 'visual', 'companion-trial')), 'no trial artefact was written to the real home');
};

// ── existing regression suites: suite-owned lifetime, enumerated per test ─────────────────────
function runSuite(cmd, args, { env = {}, timeoutMs = 600000, cwd = ROOT, home } = {}) {
  if (!home) throw new Error('runSuite needs an explicit suite-owned HOME');
  return new Promise(resolve => {
    // detached: the regression suites spawn their own servers, browsers and tmux servers, so a
    // timeout must be able to kill the whole descendant group, not just the direct child.
    const child = spawn(cmd, args, { cwd, env: childEnv(home, env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    track('children', child, 'suite');
    let out = ''; let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { killTree(child); }, timeoutMs);
    child.once('exit', code => { clearTimeout(timer); live.suite.children.delete(child); resolve({ code, stdout: out, stderr: err }); });
    child.once('error', e => { clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: String(e.message) }); });
  });
}

// TAP, strictly: a skip directive is NOT a pass.
function parseTap(text) {
  const tests = [];
  let plan = null;
  const totals = {};
  for (const line of text.split('\n')) {
    const p = /^\s*1\.\.(\d+)/.exec(line);
    if (p) plan = Number(p[1]);
    const tot = /^#\s*(pass|fail|skipped|todo|cancelled)\s+(\d+)/.exec(line);
    if (tot) totals[tot[1]] = Number(tot[2]);
    const m = /^\s*(not ok|ok)\s+(\d+)\s*-?\s*(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[3].trim();
    const skipped = /#\s*(SKIP|skip)\b/.test(rest);
    tests.push({ id: rest.replace(/#.*$/, '').trim() || `test-${m[2]}`, status: skipped ? 'skipped' : (m[1] === 'ok' ? 'passed' : 'failed') });
  }
  return { tests, plan, totals };
}

function readAssertions(file) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return (j.assertions || []).map(a => ({ id: a.id, status: a.status, detail: String(a.detail || '').slice(0, 200) })); }
  catch (e) { return []; }
}

// Started once, before the first case, in the SUITE ledger so per-case teardown cannot touch it.
function startRegressions() {
  const previousTier = tier;
  tier = 'suite';
  const dir = tmpBase('regress', 'suite');
  const suiteHome = path.join(dir, 'home');
  fs.mkdirSync(suiteHome, { recursive: true });
  const nodeTests = ['tests/client-navigation.test.js', 'tests/new-session.test.js', 'tests/terminal-reconnect.test.js', 'tests/sessions-list.test.js'];
  const jobs = {
    dir,
    suiteHome,
    nodeTests: runSuite(process.execPath, ['--test', '--test-reporter=tap', ...nodeTests], { timeoutMs: 300000, home: suiteHome })
      .then(r => ({ kind: 'node:test', files: nodeTests, exit: r.code, ...parseTap(r.stdout), tail: r.stdout.slice(-800) })),
    visualRegistry: (async () => {
      // The frozen slice-2 plan lists IDs only; the expectations live in its case modules. Every
      // implemented case is enumerated and run — nothing is excluded.
      const listing = await runSuite(process.execPath, ['-e', `const p=require('path');const m={};for(const f of ['cases-identity.cjs','cases-store.cjs','cases-records.cjs','cases-discovery.cjs','cases-runtime.cjs','cases-http.cjs','cases-server.cjs'])Object.assign(m,require(p.join(process.cwd(),'tests','visual-registry',f)));process.stdout.write(JSON.stringify(Object.keys(m)));`], { timeoutMs: 60000, home: suiteHome });
      let ids = [];
      try { ids = JSON.parse(listing.stdout); } catch { ids = []; }
      if (!ids.length) return { kind: 'visual-registry', error: `could not enumerate the slice-2 cases: ${listing.stderr.slice(-300)}`, expectedIds: [], tests: [] };
      const casesFile = path.join(dir, 'registry-cases.json');
      const artifact = path.join(dir, 'registry.json');
      fs.writeFileSync(casesFile, JSON.stringify(ids.map(id => ({ id, requirement: 'slice-2' })), null, 2));
      const r = await runSuite(process.execPath, ['tests/visual-registry/acceptance.cjs', '--cases', casesFile, '--artifact', artifact], { timeoutMs: 600000, home: suiteHome });
      return { kind: 'visual-registry', expectedIds: ids, exit: r.code, tests: readAssertions(artifact), tail: r.stderr.slice(-800) };
    })(),
    visualSpike: (async () => {
      // The slice-1 runner owns its local-group ID list; read it from the shipped source so the
      // expected set is the suite's, not something this runner invents.
      let expectedIds = [];
      try {
        const src = fs.readFileSync(abs('tests/visual-spike/acceptance.cjs'), 'utf8');
        const m = /const LOCAL_IDS\s*=\s*\[([\s\S]*?)\];/.exec(src);
        if (m) expectedIds = m[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
      } catch { expectedIds = []; }
      const artifact = path.join(dir, 'spike-local.json');
      const r = await runSuite(process.execPath, ['tests/visual-spike/acceptance.cjs', '--group', 'local', '--artifact', artifact], { timeoutMs: 480000, home: suiteHome });
      return {
        kind: 'visual-spike', group: 'local', expectedIds, exit: r.code, tests: readAssertions(artifact), tail: r.stderr.slice(-800),
        note: 'the public group needs the external internet and is outside this suite network policy; the local group covers the gateway, grants, targets, header-filtering and legacy-attack expectations',
      };
    })(),
  };
  tier = previousTier;
  return jobs;
}

// A complete, independently authored schema-v1 state document. Nothing here comes from the
// candidate's capture or companion code: only the inherited slice-2 content-revision function is
// used, so the recorded revisions match the bytes on disk the way base-version data would.
function authorV1State({ projectRoot, incarnations, files, fingerprintOf }) {
  const hex = n => crypto.randomBytes(n).toString('hex');
  const projectId = `p_${hex(12)}`;
  const now = Date.now() - 86400000;
  const doc = { schema: 1, revision: 7, projects: {}, sessions: {}, outputs: {}, sourceEvents: {}, tombstones: {} };
  doc.projects[projectId] = { id: projectId, kind: 'root', root: projectRoot, revision: 5, primary: null, lastViewed: null, lastAck: null, createdAt: now };
  for (const [name, inc] of Object.entries(incarnations)) {
    doc.sessions[inc] = { projectId, name, firstSeen: now, primary: null };
  }
  const made = {};
  for (const spec of files) {
    const id = `o_${hex(12)}`;
    const kind = spec.kind || (spec.path.endsWith('.pdf') ? 'pdf' : (/\.(png|jpe?g|gif|webp|svg)$/.test(spec.path) ? 'image' : 'html'));
    const revision = fingerprintOf(spec.path);
    doc.outputs[id] = {
      id,
      projectId,
      visibility: 'project',
      ownerIncarnation: spec.creator ? incarnations[spec.creator] : null,
      kind,
      variant: 'local',
      adapter: kind,
      dedupKey: `dk_${hex(20)}`,
      locator: { type: 'file', path: spec.path },
      title: path.basename(spec.path),
      mime: kind === 'pdf' ? 'application/pdf' : (kind === 'image' ? 'image/png' : 'text/html'),
      active: kind === 'html',
      provenance: { source: 'write', strength: spec.strength || (spec.creator ? 'strong' : 'weak'), explicit: false },
      creator: spec.creator ? { incarnation: incarnations[spec.creator], revision: spec.staleRevision ? 'stale-revision-from-older-bytes' : revision } : null,
      firstObserved: now,
      lastObserved: now,
      revision,
      revisionObservedAt: now,
      availability: { state: 'available', reason: null, checkedAt: now },
    };
    made[path.basename(spec.path)] = id;
  }
  return { doc, projectId, outputIds: made };
}

// R10 — existing registry data, security guarantees and desktop functions stay compatible.
CASES['Companion::compatibility'] = async (t) => {
  const { inspectFile } = require(abs('server/lib/visual/locators.js'));
  const st = await stack({ tag: 'compat', sessions: [{ name: 'vccoA', project: 'alpha' }, { name: 'vccoB', project: 'alpha' }], setupCapture: false, startHelperProcess: false });
  const incA = await st.incarnationOf('vccoA');
  const incB = await st.incarnationOf('vccoB');
  const dir = path.join(st.roots.alpha, 'compat');
  writeAssets(dir);
  const paths = {
    keep: path.join(dir, 'keep.html'),
    pinned: path.join(dir, 'pinned.pdf'),
    // The discriminating positives: strong creator evidence for the CURRENT revision and NO pin
    // of any kind, so only seeded associations can explain their presence as automatic tabs.
    seededA: path.join(dir, 'seeded-a.html'),
    seededB: path.join(dir, 'seeded-b.png'),
    unassociated: path.join(dir, 'unassociated.html'),
    staleEvidence: path.join(dir, 'stale-evidence.html'),
  };
  fs.writeFileSync(paths.keep, HTML_DOC('KEEP'));
  fs.writeFileSync(paths.pinned, PDF_BYTES);
  fs.writeFileSync(paths.seededA, HTML_DOC('SEEDED FOR A'));
  fs.writeFileSync(paths.seededB, PNG_1PX);
  fs.writeFileSync(paths.unassociated, HTML_DOC('UNASSOCIATED'));
  fs.writeFileSync(paths.staleEvidence, HTML_DOC('STALE EVIDENCE'));
  const fingerprints = {};
  for (const p of Object.values(paths)) {
    const info = await inspectFile(p, { scopes: [st.roots.alpha] });
    fingerprints[p] = info.fingerprint;
  }

  // Author the base-version document by hand, including the records the oracle requires.
  const authored = authorV1State({
    projectRoot: st.roots.alpha,
    incarnations: { vccoA: incA, vccoB: incB },
    fingerprintOf: p => fingerprints[p],
    files: [
      { path: paths.keep, creator: 'vccoA' },                           // strong + project pin
      { path: paths.pinned, creator: 'vccoB' },                         // strong + B session pin
      { path: paths.seededA, creator: 'vccoA' },                        // strong, current, UNPINNED
      { path: paths.seededB, creator: 'vccoB' },                        // strong, current, UNPINNED
      { path: paths.unassociated },                                     // no creator at all
      { path: paths.staleEvidence, creator: 'vccoA', staleRevision: true }, // evidence for older bytes
    ],
  });
  const ids = authored.outputIds;
  authored.doc.projects[authored.projectId].primary = ids['keep.html'];     // project pin
  authored.doc.projects[authored.projectId].lastViewed = ids['keep.html'];  // legacy last-viewed
  authored.doc.sessions[incB].primary = ids['pinned.pdf'];                  // B session pin
  authored.doc.tombstones[`dk_${crypto.randomBytes(20).toString('hex')}`] = { revision: 'forgotten-revision', at: Date.now() - 3600000 };
  const frozenBytes = Buffer.from(`${JSON.stringify(authored.doc, null, 2)}\n`);

  await st.matrix.stop();
  const stateFile = path.join(st.home, 'visual', 'state.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, frozenBytes);
  t.observe('frozenV1', { schema: authored.doc.schema, outputs: Object.keys(authored.doc.outputs).length, tombstones: Object.keys(authored.doc.tombstones).length, independentlyAuthored: true });

  await st.restartMatrix();
  const tok = await tokenFor(st.matrix, st.fakeHome, st.home, 'read,write,produce');
  st.token = tok.token;
  st.capability = tok.capability;
  const incA2 = await st.incarnationOf('vccoA');
  const incB2 = await st.incarnationOf('vccoB');
  t.check(incA2 === incA && incB2 === incB, 'the live sessions adopted the authored project (same incarnations)');

  const cat = await st.catalog(incA2);
  t.check(cat.status === 200, `the independently authored v1 state loaded (${cat.status} ${cat.text.slice(0, 200)})`);
  t.observe('loadedCatalog', { outputs: cat.json.outputs.map(o => o.title), preferences: cat.json.preferences });
  t.check(cat.json.preferences.projectPrimary === ids['keep.html'], 'the project pin survived the load');
  t.check(cat.json.preferences.lastViewed === ids['keep.html'], 'the legacy project lastViewed survived the load');
  const catB = await st.catalog(incB2);
  t.check(catB.json.preferences.sessionPrimary === ids['pinned.pdf'], "B's session pin survived the load");
  t.check(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).tombstones).length >= 1, 'the tombstone survived the load');

  // Seeding: provable evidence only. keep.html is ALSO the project pin, so it is a legitimate
  // shared tab for B; the invented-association check is the stale and unassociated records.
  const projA = await st.companion(incA2);
  const projB = await st.companion(incB2);
  const titlesA = projA.json.tabs.map(x => x.title);
  const tabsB = projB.json.tabs;
  const titlesB = tabsB.map(x => x.title);
  const pinnedIds = new Set([ids['keep.html'], ids['pinned.pdf']]);
  const tabsA = projA.json.tabs;
  t.observe('seededAssociations', {
    A: titlesA, B: titlesB,
    sharedFlags: tabsB.map(x => ({ title: x.title, shared: x.shared, pinned: x.pinned })),
    unpinnedSeededForA: tabsA.filter(x => !pinnedIds.has(x.id)).map(x => x.title),
    unpinnedSeededForB: tabsB.filter(x => !pinnedIds.has(x.id)).map(x => x.title),
  });
  // The discriminating assertions: UNPINNED outputs whose only claim is strong current-revision
  // creator evidence. An implementation that seeds nothing cannot satisfy these.
  t.check(titlesA.includes('seeded-a.html'), "A's strong current-revision creator evidence seeded an UNPINNED association");
  t.check(titlesB.includes('seeded-b.png'), "B's strong current-revision creator evidence seeded an UNPINNED association");
  t.check(!titlesA.includes('seeded-b.png'), "A did not inherit B's unpinned seeded association");
  t.check(!titlesB.includes('seeded-a.html'), "B did not inherit A's unpinned seeded association");
  t.check(tabsA.some(x => !pinnedIds.has(x.id)), 'at least one A tab is explained by evidence alone, not by a pin');
  t.check(tabsB.some(x => !pinnedIds.has(x.id)), 'at least one B tab is explained by evidence alone, not by a pin');
  t.check(titlesA.includes('keep.html'), "A's pinned strong-evidence output is present too");
  t.check(titlesB.includes('pinned.pdf'), "B's pinned strong-evidence output is present too");
  t.check(!titlesA.includes('pinned.pdf'), "A did not inherit B's session pin");
  // The project pin legitimately reaches B, and must be labelled shared there.
  const keepForB = tabsB.find(x => x.title === 'keep.html');
  t.check(!!keepForB, 'the project pin reaches B as a tab (a pin is not an invented association)');
  t.check(keepForB.shared === true || keepForB.pinned === 'project', `the project pin is labelled shared/pinned for B (${JSON.stringify({ shared: keepForB.shared, pinned: keepForB.pinned })})`);
  // Invented associations, checked separately from permitted shared pins.
  for (const which of ['unassociated.html', 'stale-evidence.html']) {
    t.check(!titlesA.includes(which), `${which} was not invented as an A association`);
    t.check(!titlesB.includes(which), `${which} was not invented as a B association`);
  }
  const invA = (projA.json.inventory && projA.json.inventory.outputs || []).map(o => o.title);
  t.check(invA.includes('unassociated.html') && invA.includes('stale-evidence.html'), `both remain available in project inventory (${invA.join(',')})`);

  // Durability across two restarts; a schema migration is allowed if it is recoverable.
  const afterFirst = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  await st.restartMatrix();
  const tok2 = await tokenFor(st.matrix, st.fakeHome, st.home, 'read,write');
  st.token = tok2.token;
  const projA2 = await st.companion(await st.incarnationOf('vccoA'));
  t.check(projA2.status === 200 && projA2.json.tabs.map(x => x.title).sort().join(',') === titlesA.slice().sort().join(','), 'the projection is durable across two restarts');
  const visualDir = fs.readdirSync(path.join(st.home, 'visual'));
  t.observe('stateDir', { files: visualDir, schemaAfterLoad: afterFirst.schema });
  if (afterFirst.schema !== 1) {
    const backups = visualDir.filter(f => /backup|\.v1|pre-migration/i.test(f));
    t.check(backups.length >= 1, `a schema migration left a recoverable backup (${visualDir.join(',')})`);
    t.check(backups.map(f => fs.readFileSync(path.join(st.home, 'visual', f))).some(b => b.equals(frozenBytes)), 'the backup holds the exact pre-migration bytes (documented rollback)');
  } else {
    t.check(true, 'the slice-3 fields are additive: the stored schema is unchanged at v1');
  }

  // Malformed input is refused without overwriting; an interrupted write keeps the valid state.
  const valid = fs.readFileSync(stateFile);
  await st.matrix.stop();
  const malformed = Buffer.from('{"schema":1,"revision":"not-a-number"}');
  fs.writeFileSync(stateFile, malformed);
  await st.restartMatrix();
  const broken = await st.catalog('vccoA');
  t.observe('malformed', { status: broken.status, code: broken.json && broken.json.error && broken.json.error.code, intact: fs.readFileSync(stateFile).equals(malformed) });
  t.check(broken.status === 503 && broken.json && broken.json.error, `malformed state yields a typed error (${broken.status})`);
  t.check(fs.readFileSync(stateFile).equals(malformed), 'the malformed bytes were left byte-for-byte intact');
  await st.matrix.stop();
  fs.writeFileSync(stateFile, valid);
  fs.writeFileSync(path.join(st.home, 'visual', `state.json.${process.pid}.tmp`), '{"partial":');
  await st.restartMatrix();
  const ok = await st.catalog('vccoA', { token: tok2.token });
  t.observe('interruptedWrite', { status: ok.status, stateEqualsValid: fs.readFileSync(stateFile).equals(valid) });
  t.check(ok.status === 200, `an interrupted persistence artefact did not break the valid state (${ok.status})`);
  t.check(fs.readFileSync(stateFile).equals(valid), 'the previous valid state is preserved');

  // Excluded paths were not touched by this build.
  const changed = await runSuite('git', ['diff', '--name-only', 'HEAD'], { timeoutMs: 30000, home: st.fakeHome });
  const changedFiles = changed.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  const forbidden = ['server/lib/session-launcher.js', 'server/lib/new-session-routes.js', 'server/lib/type-parts.js', 'server/lib/pane-stream.js'];
  const touchedForbidden = changedFiles.filter(f => forbidden.includes(f) || f.startsWith('tests/rm2/') || f.startsWith('macos/rm2-control/') || f === 'scripts/rm2-control-install');
  t.observe('changedFiles', { count: changedFiles.length, forbidden: touchedForbidden });
  t.check(touchedForbidden.length === 0, `no excluded launch/typing/RM2 path was modified (${touchedForbidden.join(',')})`);

  // ── Existing suites, enumerated test by test with exact expected coverage and no skips.
  const jobs = t.context.regressions;
  t.check(!!jobs, 'the existing regression suites were started before the first case');
  const [nodeTests, registry, spike] = await Promise.all([jobs.nodeTests, jobs.visualRegistry, jobs.visualSpike]);
  t.context.evidence.regressions = scrub({ nodeTests, visualRegistry: registry, visualSpike: spike });
  for (const suite of [registry, spike]) {
    const observed = (suite.tests || []).map(x => x.id).sort();
    const expected = (suite.expectedIds || []).slice().sort();
    const failed = (suite.tests || []).filter(x => x.status !== 'passed');
    t.observe(`regression-${suite.kind}`, { expected: expected.length, observed: observed.length, missing: expected.filter(i => !observed.includes(i)), extra: observed.filter(i => !expected.includes(i)), failed: failed.map(x => x.id), exit: suite.exit, error: suite.error || null });
    t.check(!suite.error, `the ${suite.kind} suite ran (${suite.error || 'ok'})`);
    t.check(expected.length > 0, `the ${suite.kind} expected test-ID set was enumerated (${expected.length})`);
    t.check(observed.join(',') === expected.join(','), `the ${suite.kind} suite reported exactly its expected test IDs (missing ${expected.filter(i => !observed.includes(i)).join(',') || 'none'}; extra ${observed.filter(i => !expected.includes(i)).join(',') || 'none'})`);
    t.check(failed.length === 0, `every ${suite.kind} test still passes (failures: ${failed.map(x => `${x.id}[${x.status}]`).join(', ') || 'none'}) ${failed.length ? suite.tail : ''}`);
    t.check(suite.exit === 0, `the ${suite.kind} suite exited 0 (${suite.exit})`);
  }
  const nodeFailed = (nodeTests.tests || []).filter(x => x.status === 'failed');
  const nodeSkipped = (nodeTests.tests || []).filter(x => x.status === 'skipped');
  t.observe('regression-node:test', { files: nodeTests.files, count: (nodeTests.tests || []).length, plan: nodeTests.plan, totals: nodeTests.totals, failed: nodeFailed.map(x => x.id), skipped: nodeSkipped.map(x => x.id), exit: nodeTests.exit });
  t.check((nodeTests.tests || []).length > 0, `the node:test regressions reported per-test results (${(nodeTests.tests || []).length})`);
  t.check(nodeFailed.length === 0, `every node:test regression passes (failures: ${nodeFailed.map(x => x.id).join(', ') || 'none'}) ${nodeFailed.length ? nodeTests.tail : ''}`);
  t.check(nodeSkipped.length === 0 && !(nodeTests.totals && nodeTests.totals.skipped > 0), `no node:test regression was skipped (${nodeSkipped.length}, reported ${nodeTests.totals && nodeTests.totals.skipped})`);
  t.check(nodeTests.totals && nodeTests.totals.fail === 0 && nodeTests.totals.pass > 0, `the node:test summary agrees (pass=${nodeTests.totals && nodeTests.totals.pass}, fail=${nodeTests.totals && nodeTests.totals.fail})`);
  t.check(nodeTests.exit === 0, `the node:test run exited 0 (${nodeTests.exit})`);
};

// R11 — accessible, familiar tabs inside the existing Matrix visual system, at both sizes.
CASES['Companion::ui'] = async (t) => {
  const shotsDir = path.join(t.context.artifactDir, 'screenshots');
  fs.mkdirSync(shotsDir, { recursive: true });
  const names = ['alpha-report.html', 'beta-summary.html', 'gamma-notes.html', 'delta-plan.html', 'epsilon-metrics.html',
    'zeta-draft.html', 'eta-appendix.html', 'theta-figures.html'];
  const longName = 'an-extremely-long-generated-output-filename-that-must-be-truncated-in-the-tab-strip.html';
  const hostileName = '<img src=x onerror="document.title=1">.html';
  const required = ['loading', 'populated', 'rendered', 'empty', 'offline', 'degraded'];
  const results = {};

  // A fresh stack per viewport: the degraded-state injection removes the tmux server, so the two
  // iterations must not share fixtures.
  for (const [w, h] of [[600, 700], [1280, 900]]) {
    const label = `${w}x${h}`;
    const st = await stack({ tag: `ui-${w}`, sessions: [{ name: `vcui${w}`, project: 'alpha' }] });
    const session = `vcui${w}`;
    const inc = await st.incarnationOf(session);
    const dir = path.join(st.roots.alpha, 'ui');
    for (const n of [...names, longName, hostileName]) await captureWrite(st, session, path.join(dir, n), { content: HTML_DOC(n.replace(/[<>]/g, '')) });
    const pdf = path.join(dir, 'pinned-doc.pdf');
    await captureWrite(st, session, pdf, { content: PDF_BYTES });
    const pinTab = (await waitForTab(st, inc, 'pinned-doc.pdf', { timeoutMs: 25000 })).tab;
    const uiPin = await st.pin(inc, pinTab.id, 'project');
    t.check(uiPin.status === 200, `the UI fixture pin was accepted (${uiPin.status} ${uiPin.text.slice(0, 160)})`);
    await waitForTab(st, inc, 'alpha-report.html', { timeoutMs: 25000 });

    const ctx = await newContext({ viewport: { width: w, height: h } });
    const desktop = await openDesktop(ctx, st);

    // LOADING is captured by holding the projection at the hop before the window opens: required,
    // never conditional.
    st.proxy.holdWhen(req => /\/companion/.test(req.url));
    const opened = await selectSession(ctx, st, desktop, session, { expectCompanion: true });
    const shell = opened.shell;
    await shell.setViewportSize({ width: w, height: h });
    const loading = await waitFor(async () => {
      const s = await shellState(shell);
      return s.state === 'loading' ? s : false;
    }, { timeoutMs: 25000, everyMs: 120, what: 'the loading state while the projection is held' });
    await shell.screenshot({ path: path.join(shotsDir, `companion-${label}-loading.png`) });
    t.check(loading.headingVisible, 'the session label stays visible while content loads');
    t.check(!loading.emptyVisible, 'the loading state is not drawn as an empty session');
    st.proxy.releaseHeld();

    const s = await waitShellTabs(shell, x => x.tabs.length >= 10, { timeoutMs: 40000, what: 'populated tabs' });
    await shell.screenshot({ path: path.join(shotsDir, `companion-${label}-populated.png`) });

    // Roles, labels, truncation and escaping.
    t.check(s.tablistRole && s.panelRole, 'the tab strip is a tablist and the content area a tabpanel');
    t.check(s.tabs.filter(x => x.selected).length === 1, `exactly one tab is aria-selected (${s.tabs.filter(x => x.selected).length})`);
    t.check(s.tabs.every(x => x.accessibleName && x.accessibleName.length > 0), 'every tab has an accessible name');
    t.check(s.tabs.every(x => x.closeLabel && /close/i.test(x.closeLabel)), 'every close control is labelled');
    const longTab = s.tabs.find(x => x.accessibleName.includes('an-extremely-long-generated-output-filename'));
    t.check(!!longTab, 'the long title is present with its full accessible name');
    // Visual truncation: a CSS ellipsis on an overflowing label, or shortened rendered text.
    const truncatedVisually = longTab.overflowing ? /ellipsis|clip/.test(String(longTab.textOverflow)) : longTab.label.length < longTab.accessibleName.length;
    t.observe(`truncation-${label}`, { overflowing: longTab.overflowing, textOverflow: longTab.textOverflow, labelLen: longTab.label.length, nameLen: longTab.accessibleName.length, boxW: Math.round(longTab.box.w) });
    t.check(truncatedVisually, `the long tab label is visually truncated (overflow=${longTab.overflowing}, textOverflow=${longTab.textOverflow}, label=${longTab.label.length}/${longTab.accessibleName.length})`);
    t.check(longTab.box.w <= w, 'a long tab does not exceed the window width');
    const hostileTab = s.tabs.find(x => x.accessibleName.includes('onerror'));
    const docTitle = await shell.evaluate(() => document.title);
    t.observe(`escaping-${label}`, { injectedImages: s.injectedImages, docTitle, hostileLabel: hostileTab ? hostileTab.label.slice(0, 40) : null });
    t.check(s.injectedImages === 0 && docTitle !== '1', 'a hostile output title cannot inject markup');
    t.check(!!hostileTab, 'the hostile title is shown as escaped text');
    const pinnedTab = s.tabs.find(x => x.id === pinTab.id);
    t.check(pinnedTab && pinnedTab.pinned, 'the pinned tab is marked');

    // Keyboard: focus visibility, keyboard activation of an OVERFLOWED tab, keyboard close/reopen.
    await shell.evaluate(() => { const first = document.querySelector('#tab-strip [role="tab"]'); if (first) first.focus(); });
    await shell.keyboard.press('ArrowRight');
    const kbFocus = await shell.evaluate(() => {
      const el = document.activeElement;
      const style = el ? getComputedStyle(el) : null;
      return { role: el ? el.getAttribute('role') : null, outline: style ? `${style.outlineStyle} ${style.outlineWidth}` : null, boxShadow: style ? style.boxShadow : null, borderBottom: style ? style.borderBottomColor : null };
    });
    t.observe(`keyboard-${label}`, kbFocus);
    t.check(kbFocus.role === 'tab', `keyboard navigation moves between tabs (focus role ${kbFocus.role})`);
    t.check((kbFocus.outline && !/none/.test(kbFocus.outline)) || (kbFocus.boxShadow && kbFocus.boxShadow !== 'none'), `focus is visible (${kbFocus.outline} / ${kbFocus.boxShadow})`);
    const clippedBefore = s.tabs.filter(x => x.clippedByStrip);
    const reachTarget = (clippedBefore[clippedBefore.length - 1] || s.tabs[s.tabs.length - 1]).id;
    await keyboardActivateTab(shell, reachTarget);
    const afterReach = await shellState(shell);
    const reached = afterReach.tabs.find(x => x.id === reachTarget);
    t.observe(`overflow-${label}`, { clippedCount: clippedBefore.length, overflow: afterReach.overflow, reachedSelected: reached.selected, reachedVisibleAfter: !reached.clippedByStrip });
    t.check(reached.selected, 'an overflowed tab is reachable and activatable with the keyboard');
    if (clippedBefore.length) t.check(afterReach.overflow.present || afterReach.overflow.scrollable, `clipped tabs have an overflow affordance or a scrollable strip at ${label}`);
    const closedId = await keyboardCloseActiveTab(shell);
    const afterKeyClose = await shellState(shell);
    t.check(!afterKeyClose.tabs.some(x => x.id === closedId), 'a tab can be closed with the keyboard alone');
    await shell.evaluate(() => { const r = document.getElementById('reopen'); if (r) r.focus(); });
    const reopenFocused = await shell.evaluate(() => document.activeElement && document.activeElement.id === 'reopen');
    t.check(reopenFocused, 'Reopen is keyboard focusable');
    await shell.keyboard.press('Enter');
    const afterKeyReopen = await waitShellTabs(shell, x => x.tabs.some(y => y.id === closedId), { what: 'the keyboard-driven reopen' });
    t.check(afterKeyReopen.tabs.some(x => x.id === closedId), 'Reopen restores the closed tab from the keyboard');

    // Geometry: no overlap, heading visible, large content area.
    const geometry = await shell.evaluate(() => {
      const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
      const strip = document.getElementById('tab-strip');
      const content = document.getElementById('content');
      const heading = document.getElementById('session-heading');
      const controls = [...document.querySelectorAll('#tab-strip [role="tab"], #tab-strip .tab-close, #actions button, #overflow')].map(el => ({ id: el.id || el.className, ...rect(el) }));
      return { strip: rect(strip), content: rect(content), heading: rect(heading), controls, viewport: { w: window.innerWidth, h: window.innerHeight } };
    });
    const overlaps = (a, b) => !(a.x + a.w <= b.x + 1 || b.x + b.w <= a.x + 1 || a.y + a.h <= b.y + 1 || b.y + b.h <= a.y + 1);
    const offscreen = geometry.controls.filter(c => c.w > 0 && (c.x < -1 || c.y < -1 || c.y > geometry.viewport.h));
    t.observe(`geometry-${label}`, { strip: geometry.strip, content: geometry.content, heading: geometry.heading, offscreen: offscreen.map(c => c.id) });
    t.check(!overlaps(geometry.strip, geometry.content), 'the tab strip and the content area do not overlap');
    t.check(geometry.heading.h > 0 && geometry.heading.y >= 0, 'the session heading is visible in the viewport');
    t.check(geometry.content.h >= geometry.viewport.h * 0.45, `the content area is the large part of the window (${Math.round(geometry.content.h)}px of ${geometry.viewport.h})`);
    t.check(offscreen.length === 0, `no control is pushed off-screen (${offscreen.map(c => c.id).join(',')})`);

    // Generated content fills the main area; the heading still shows the session.
    const firstTab = (await shellState(shell)).tabs.find(x => x.accessibleName.includes('alpha-report.html'));
    await clickShellTab(shell, firstTab.id);
    const frame = await previewFrame(shell);
    await frame.waitForFunction(() => document.getElementById('probe') && document.getElementById('probe').textContent === 'asset-js-ran', null, { timeout: 25000 });
    const fill = await shell.evaluate(() => {
      const f = document.getElementById('preview').getBoundingClientRect();
      const c = document.getElementById('content').getBoundingClientRect();
      return { frame: { w: f.width, h: f.height }, content: { w: c.width, h: c.height } };
    });
    t.check(fill.frame.w >= fill.content.w * 0.9 && fill.frame.h >= fill.content.h * 0.7, 'generated content fills the main area');
    await shell.screenshot({ path: path.join(shotsDir, `companion-${label}-rendered.png`) });
    t.check((await shellState(shell)).session.includes(session), 'the session identity remains visible with content loaded');

    // Inherited visual system.
    const styles = await shell.evaluate(() => {
      const root = document.getElementById('companion');
      const tab = document.querySelector('#tab-strip [role="tab"]');
      const cs = getComputedStyle(root);
      const ts = getComputedStyle(tab);
      return { font: cs.fontFamily, bg: cs.backgroundColor, color: cs.color, tabColor: ts.color, tabBg: ts.backgroundColor, sheets: [...document.styleSheets].map(x => x.href || 'inline') };
    });
    t.observe(`styles-${label}`, styles);
    t.check(/mono/i.test(styles.font), `the companion inherits the monospace system (${styles.font})`);
    t.check(styles.sheets.some(href => /desktop\.css|matrix-ui\.css|companion\.css/.test(String(href))), `the companion reuses the Matrix stylesheets (${styles.sheets.join(',')})`);

    // EMPTY, OFFLINE and DEGRADED screenshots, all required.
    const now = await shellState(shell);
    for (const tab of now.tabs) await shell.click(`#tab-strip [role="tab"][data-output-id="${tab.id}"] .tab-close`).catch(() => {});
    const empty = await waitShellTabs(shell, x => x.tabs.length === 0, { what: 'the empty state' });
    await shell.screenshot({ path: path.join(shotsDir, `companion-${label}-empty.png`) });
    t.check(empty.emptyVisible && empty.headingVisible, 'the empty state keeps the heading and explains itself');
    await shell.click('#reopen');
    await waitShellTabs(shell, x => x.tabs.length > 0, { what: 'reopened tabs' });
    st.proxy.setOffline(true);
    const offline = await waitFor(async () => {
      const x = await shellState(shell);
      return (x.state === 'offline' || (x.banner && ['offline', 'error'].includes(x.banner.kind))) ? x : false;
    }, { timeoutMs: 30000, everyMs: 300, what: 'the offline state' });
    await shell.screenshot({ path: path.join(shotsDir, `companion-${label}-offline.png`) });
    t.check(!offline.emptyVisible, 'the offline state is not drawn as an empty session');
    t.check(offline.headingVisible, 'the offline state keeps the session identity visible');
    st.proxy.setOffline(false);
    await waitFor(async () => (await shellState(shell)).state === 'populated', { timeoutMs: 35000, everyMs: 400, what: 'recovery before the degraded injection' });
    st.tmux.killServer();
    const degraded = await waitFor(async () => {
      const x = await shellState(shell);
      return (x.state === 'degraded' || (x.banner && x.banner.kind === 'degraded')) ? x : false;
    }, { timeoutMs: 45000, everyMs: 500, what: 'the degraded discovery state' });
    await shell.screenshot({ path: path.join(shotsDir, `companion-${label}-degraded.png`) });
    t.check(!degraded.emptyVisible, 'degraded discovery is reported, not shown as empty');

    // Every required screenshot for this size exists and is a real PNG.
    const missing = required.filter(kind => {
      const p = path.join(shotsDir, `companion-${label}-${kind}.png`);
      return !fs.existsSync(p) || fs.statSync(p).size < 1000;
    });
    t.check(missing.length === 0, `every required screenshot exists for ${label} (missing/empty: ${missing.join(',') || 'none'})`);
    results[label] = { tabs: s.tabs.length, shots: required };
    await ctx.close().catch(() => {});
  }
  t.observe('uiSizes', results);

  // The new-session region is untouched in placement and still usable, measured against feature-off.
  const st2 = await stack({ tag: 'ui-region', sessions: [{ name: 'vcuiC', project: 'alpha' }], startHelperProcess: false, setupCapture: false });
  const offBase = tmpBase('ui-off');
  const [offHome] = mkdirs(offBase, 'home');
  fs.writeFileSync(path.join(offHome, 'projects.conf'), `alpha|${st2.roots.alpha}|||alpha\n`);
  const off = await bootMatrix({ home: offHome, fakeHome: st2.fakeHome, visual: false, tmuxSocket: st2.tmux.sock });
  const measure = async origin => {
    const c = await newContext({ viewport: { width: 1280, height: 900 } });
    const p = await c.newPage();
    await p.goto(`${origin}/desktop.html`, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#new-project-btn', { timeout: 25000 });
    const box = await p.$eval('#new-project-btn', e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: Math.round(r.width), h: Math.round(r.height) }; });
    return { box, page: p };
  };
  const offM = await measure(off.origin);
  const onM = await measure(st2.matrix.origin);
  t.observe('newSessionRegion', { off: offM.box, on: onM.box });
  t.check(offM.box.x === onM.box.x && offM.box.y === onM.box.y && offM.box.w === onM.box.w, 'the new-session button placement is unchanged by this build');
  await onM.page.click('#new-project-btn');
  await onM.page.waitForFunction(() => document.getElementById('new-project-view').style.display !== 'none', null, { timeout: 15000 });
  const placement = await onM.page.evaluate(() => {
    const b = document.querySelector('#companion-open');
    const header = document.getElementById('chat-header');
    const sidebar = document.getElementById('sidebar');
    return { present: !!b, inHeader: !!(b && header && header.contains(b)), inSidebar: !!(b && sidebar && sidebar.contains(b)) };
  });
  t.observe('companionAffordancePlacement', placement);
  t.check(placement.inHeader && !placement.inSidebar, 'the Open companion affordance lives in the chat header, not the new-session area');
  await off.stop();
};

// R12 — controlled coverage with complete, frozen denominators and no field-accuracy claim.
CASES['Companion::coverage'] = async (t) => {
  // FROZEN corpus: the denominators are written here, before anything runs, and asserted against
  // what the fixtures actually produced.
  const FROZEN_POSITIVES = [
    { id: 'cov-a.html', kind: 'html', owners: ['vcovA'] },
    { id: 'cov-a.pdf', kind: 'pdf', owners: ['vcovA'] },
    { id: 'cov-a.png', kind: 'image', owners: ['vcovA'] },
    { id: 'cov-b.html', kind: 'html', owners: ['vcovB'] },
    { id: 'cov-b.png', kind: 'image', owners: ['vcovB'] },
    { id: 'cov-b-runtime', kind: 'runtime', owners: ['vcovB'] },
    { id: 'cov-c.html', kind: 'html', owners: ['vcovC'] },
    { id: 'cov-shared.html', kind: 'html', owners: ['vcovA', 'vcovB'] },
  ];
  const FROZEN_NEGATIVES = ['cov-scanned.html', 'quoted-url-hint', 'cov-failed.html', 'cov-pre.html', 'cov-stale.html', 'runtime-port-reuse', 'recreated-incarnation', 'cross-session-exposure'];
  const EXPECTED_ASSOCIATIONS = FROZEN_POSITIVES.reduce((n, f) => n + f.owners.length, 0);   // 9
  const REQUIRED_CONTRIBUTING_CASES = ['session_tabs', 'capture', 'runtime_remote'];

  const st = await stack({ tag: 'coverage', sessions: [{ name: 'vcovA', project: 'alpha' }, { name: 'vcovB', project: 'alpha' }, { name: 'vcovC', project: 'beta' }] });
  const incs = { vcovA: await st.incarnationOf('vcovA'), vcovB: await st.incarnationOf('vcovB'), vcovC: await st.incarnationOf('vcovC') };
  const dirAlpha = path.join(st.roots.alpha, 'cov');
  const dirBeta = path.join(st.roots.beta, 'cov');
  const latencies = [];
  const outputIds = {};

  // ── Phase 1: every supported positive, with its ground-truth owner(s).
  for (const [name, owner, tool, content] of [
    ['cov-a.html', 'vcovA', 'Write', HTML_DOC('COV A')],
    ['cov-a.pdf', 'vcovA', 'Edit', PDF_BYTES],
    ['cov-a.png', 'vcovA', 'MultiEdit', PNG_1PX],
    ['cov-b.html', 'vcovB', 'Write', HTML_DOC('COV B')],
    ['cov-b.png', 'vcovB', 'MultiEdit', PNG_1PX],
    ['cov-c.html', 'vcovC', 'Write', HTML_DOC('COV C')],
  ]) {
    const file = path.join(owner === 'vcovC' ? dirBeta : dirAlpha, name);
    const started = Date.now();
    await captureWrite(st, owner, file, { tool, content });
    const hit = await waitForTab(st, incs[owner], name, { timeoutMs: 10000 });
    const latencyMs = Date.now() - started;
    latencies.push({ fixture: name, owner, latencyMs });
    outputIds[name] = hit.tab.id;
    ledger.observe({ fixture: name, case: 'coverage', associatedTo: [owner], latencyMs, outcome: 'associated' });
  }
  // A runtime owned by B — kept alive until recall has been measured.
  const rt = await paneRuntime(st, 'vcovB');
  await registerRuntime(st, incs.vcovB, rt.port);
  const rtHit = await waitForTab(st, incs.vcovB, x => /localhost:/.test(x.title), { timeoutMs: 25000 });
  outputIds['cov-b-runtime'] = rtHit.tab.id;
  ledger.observe({ fixture: 'cov-b-runtime', case: 'coverage', associatedTo: ['vcovB'], latencyMs: 0, outcome: 'associated' });
  // Shared revision: both writes timed independently.
  const sharedFile = path.join(dirAlpha, 'cov-shared.html');
  const sharedBytes = HTML_DOC('COV SHARED');
  const s1 = Date.now();
  await captureWrite(st, 'vcovA', sharedFile, { content: sharedBytes });
  const sharedA = await waitForTab(st, incs.vcovA, 'cov-shared.html', { timeoutMs: 10000 });
  const sharedLatencyA = Date.now() - s1;
  const s2 = Date.now();
  await captureWrite(st, 'vcovB', sharedFile, { content: sharedBytes });
  await waitForTab(st, incs.vcovB, 'cov-shared.html', { timeoutMs: 10000 });
  const sharedLatencyB = Date.now() - s2;
  outputIds['cov-shared.html'] = sharedA.tab.id;
  latencies.push({ fixture: 'cov-shared.html', owner: 'vcovA', latencyMs: sharedLatencyA });
  latencies.push({ fixture: 'cov-shared.html', owner: 'vcovB', latencyMs: sharedLatencyB });
  ledger.observe({ fixture: 'cov-shared.html', case: 'coverage', associatedTo: ['vcovA'], latencyMs: sharedLatencyA, outcome: 'associated' });
  ledger.observe({ fixture: 'cov-shared.html', case: 'coverage', associatedTo: ['vcovB'], latencyMs: sharedLatencyB, outcome: 'associated' });

  // ── Phase 2: the negative episodes that do not destroy a positive.
  const negatives = [];
  writeHtmlBundle(path.join(dirAlpha, 'scan'), 'cov-scanned.html', 'SCANNED ONLY');
  negatives.push({ fixture: 'cov-scanned.html', why: 'scanned only, never written by a session' });
  // A DISTINCT unowned listener, not the already-authorized runtime.
  const unowned = await startUpstreamApp({ tag: 'cov-unowned' });
  const quoted = await st.visualApi('POST', '/outputs', { body: { binding: { incarnation: incs.vcovB }, event: { id: `q-${crypto.randomBytes(4).toString('hex')}`, source: 'hint' }, strength: 'hint', locator: { type: 'url', url: `http://127.0.0.1:${unowned.port}/` } } });
  negatives.push({ fixture: 'quoted-url-hint', why: 'quoted URL for an unowned listener on its own port', status: quoted.status, port: 'test-owned, no pane ancestry' });
  const failedFile = path.join(dirAlpha, 'cov-failed.html');
  await captureWrite(st, 'vcovA', failedFile, { content: HTML_DOC('FAILED TOOL'), ok: false });
  negatives.push({ fixture: 'cov-failed.html', why: 'failed tool response' });
  const preFile = path.join(dirAlpha, 'cov-pre.html');
  await captureWrite(st, 'vcovA', preFile, { content: HTML_DOC('PRE TOOL'), event: 'PreToolUse' });
  negatives.push({ fixture: 'cov-pre.html', why: 'PreToolUse event' });
  const staleName = 'vcovStale';
  st.tmux.newSession(staleName, st.roots.alpha);
  const stalePane = st.tmux.paneFacts(staleName);
  await st.incarnationOf(staleName);
  st.tmux.killSession(staleName);
  const staleFile = path.join(dirAlpha, 'cov-stale.html');
  fs.writeFileSync(staleFile, HTML_DOC('STALE HOOK'));
  await runInstalledHook(st.hookCommand(), postToolUse({ file: staleFile, cwd: dirAlpha }), { pane: stalePane, home: st.fakeHome, cwd: dirAlpha });
  negatives.push({ fixture: 'cov-stale.html', why: 'evidence from a dead incarnation' });

  await sleep(8000);   // one full collector tick, so every scan-visible file is in the catalog

  // ── Audit of the ORIGINAL sessions, before anything destructive. All three are audited.
  const audit = { detected: 0, missed: [], wrongSession: [], unknown: [], negativeAssociations: [], perSession: {}, associationsObserved: 0 };
  const originals = { vcovA: incs.vcovA, vcovB: incs.vcovB, vcovC: incs.vcovC };
  for (const [name, inc] of Object.entries(originals)) {
    const r = await st.companion(inc);
    const tabs = r.json.tabs || [];
    audit.perSession[name] = tabs.map(x => x.title);
    for (const tab of tabs) {
      const fixture = FROZEN_POSITIVES.find(f => outputIds[f.id] === tab.id || f.id === tab.title);
      if (!fixture) {
        const neg = negatives.find(n => n.fixture === tab.title) || (/localhost:/.test(tab.title) ? { fixture: 'quoted-url-hint', why: 'unowned listener surfaced' } : null);
        if (neg) audit.negativeAssociations.push({ session: name, fixture: tab.title, why: neg.why });
        else audit.unknown.push({ session: name, title: tab.title, id: tab.id });
        continue;
      }
      if (!fixture.owners.includes(name)) audit.wrongSession.push({ session: name, fixture: fixture.id, truthOwners: fixture.owners });
      else audit.associationsObserved += 1;
    }
  }
  for (const f of FROZEN_POSITIVES) {
    const confirmed = f.owners.filter(o => {
      const titles = audit.perSession[o] || [];
      return f.kind === 'runtime' ? titles.some(x => /localhost:/.test(x)) : titles.includes(f.id);
    });
    if (confirmed.length === f.owners.length) audit.detected += 1;
    else audit.missed.push({ fixture: f.id, expectedOwners: f.owners, confirmedOwners: confirmed });
  }
  const crossExposures = audit.wrongSession.length;
  if (crossExposures === 0) negatives.push({ fixture: 'cross-session-exposure', why: 'no output of one session appeared in another session automatic tabs', observed: 0 });
  else negatives.push({ fixture: 'cross-session-exposure', why: 'OBSERVED cross-session exposures', observed: crossExposures });

  // ── Phase 3: destructive episodes, AFTER recall has been measured.
  const reusePort = rt.port;
  try { process.kill(rt.pid, 'SIGKILL'); } catch { /* gone */ }
  await waitFor(async () => { try { await request(`http://127.0.0.1:${reusePort}/api/ping`, { timeoutMs: 1200 }); return false; } catch { return true; } }, { timeoutMs: 20000, what: 'the positive runtime to exit' });
  // The SAME port, taken by a process no session owns.
  const reuse = await startUpstreamApp({ tag: 'cov-reuse', port: reusePort });
  t.check(reuse.port === reusePort, `the port-reuse negative really rebound port ${reusePort} (got ${reuse.port})`);
  await sleep(8000);
  const afterReuse = await st.companion(incs.vcovB);
  const reuseTabs = (afterReuse.json.tabs || []).filter(x => x.title.includes(String(reusePort)) && x.availability && x.availability.state === 'available');
  negatives.push({ fixture: 'runtime-port-reuse', why: 'the same port taken by an unowned process', port: reusePort, availableTabs: reuseTabs.length });
  t.observe('portReuse', { port: reusePort, availableTabsAfterReuse: reuseTabs.length, titles: (afterReuse.json.tabs || []).map(x => x.title) });
  t.check(reuseTabs.length === 0, `the reused port did not keep an available runtime tab (${reuseTabs.length})`);

  // Recreation audited separately.
  st.tmux.killSession('vcovA');
  st.tmux.newSession('vcovA', st.roots.alpha);
  st.panes.vcovA = st.tmux.paneFacts('vcovA');
  const incARecreated = await st.incarnationOf('vcovA');
  t.check(incARecreated !== incs.vcovA, 'the recreated session has a new incarnation');
  const recreated = await st.companion(incARecreated);
  const recreatedTitles = (recreated.json.tabs || []).map(x => x.title);
  negatives.push({ fixture: 'recreated-incarnation', why: 'new incarnation of the same session name', inheritedTabs: recreatedTitles.length });
  t.observe('recreationAudit', { titles: recreatedTitles });
  t.check(recreatedTitles.length === 0, `the recreated incarnation inherited nothing (${recreatedTitles.join(',')})`);

  const scannedInventory = ((await st.companion(incs.vcovB)).json.inventory || {}).outputs || [];
  const scannedOnly = scannedInventory.filter(o => FROZEN_NEGATIVES.includes(o.title)).map(o => o.title);

  // ── Report, with frozen denominators.
  const contributing = ledger.casesContributing();
  const report = {
    generatedAt: new Date().toISOString(),
    statement: 'Deterministic coverage of a controlled supported corpus. This is NOT a field precision/recall or human-labelled accuracy measurement, and no phase-4 rollout evaluation is claimed or completed.',
    frozenDenominators: {
      supportedPositives: FROZEN_POSITIVES.length,
      expectedAssociations: EXPECTED_ASSOCIATIONS,
      negativeEpisodes: FROZEN_NEGATIVES.length,
      sessionsAudited: Object.keys(originals).length + 1,
    },
    supportedPositives: FROZEN_POSITIVES,
    negativeEpisodes: negatives,
    counts: {
      detectedFixtures: audit.detected,
      associationsObserved: audit.associationsObserved,
      missed: audit.missed.length,
      wrongSessionExposures: audit.wrongSession.length,
      unknownAutomaticTabs: audit.unknown.length,
      associationsFromNegativeEvidence: audit.negativeAssociations.length,
    },
    missedDetail: audit.missed,
    wrongSessionDetail: audit.wrongSession,
    unknownDetail: audit.unknown,
    negativeAssociationDetail: audit.negativeAssociations,
    discoveryLatenciesMs: latencies,
    automaticTabsPerSession: audit.perSession,
    recreatedIncarnationTabs: recreatedTitles,
    scannedOnlyInventory: { titles: scannedOnly, countedAsSessionRecall: false },
    contributingCases: contributing,
    observationsFromOtherCases: ledger.observations.filter(o => o.case !== 'coverage'),
    coverageGaps: ['shell-generated exports without typed tool evidence', 'native apps and simulators', 'unrecognized document formats'],
  };
  t.context.evidence.coverage = scrub(report);
  fs.writeFileSync(path.join(t.context.artifactDir, 'companion-coverage.json'), `${JSON.stringify(scrub(report), null, 2)}\n`);
  t.observe('coverage', report.counts);
  t.observe('denominators', report.frozenDenominators);

  t.check(Object.keys(outputIds).length === FROZEN_POSITIVES.length, `every frozen positive was created (${Object.keys(outputIds).length}/${FROZEN_POSITIVES.length})`);
  t.check(negatives.length === FROZEN_NEGATIVES.length, `every frozen negative episode was exercised (${negatives.length}/${FROZEN_NEGATIVES.length}: ${negatives.map(n => n.fixture).join(',')})`);
  t.check(FROZEN_NEGATIVES.every(id => negatives.some(n => n.fixture === id)), `the negative episodes are exactly the frozen list (missing ${FROZEN_NEGATIVES.filter(id => !negatives.some(n => n.fixture === id)).join(',') || 'none'})`);
  t.check(audit.detected === FROZEN_POSITIVES.length, `100% of supported positives were associated (${audit.detected}/${FROZEN_POSITIVES.length}; missed ${JSON.stringify(audit.missed)})`);
  t.check(audit.associationsObserved === EXPECTED_ASSOCIATIONS, `every expected association is present (${audit.associationsObserved}/${EXPECTED_ASSOCIATIONS})`);
  t.check(audit.wrongSession.length === 0, `zero wrong-session automatic tabs (${JSON.stringify(audit.wrongSession)})`);
  t.check(audit.unknown.length === 0, `no unexplained automatic tab (${JSON.stringify(audit.unknown)})`);
  t.check(audit.negativeAssociations.length === 0, `no association came from negative evidence (${JSON.stringify(audit.negativeAssociations)})`);
  t.check(latencies.every(x => x.latencyMs <= 10000), `every supported hook delivery was within 10s (${JSON.stringify(latencies)})`);
  t.check(latencies.filter(x => x.fixture === 'cov-shared.html').length === 2, 'both shared-revision write latencies were recorded');
  t.check(scannedOnly.length >= 1 && report.scannedOnlyInventory.countedAsSessionRecall === false, `scanned-only inventory is reported separately from session recall (${scannedOnly.join(',')})`);
  for (const c of REQUIRED_CONTRIBUTING_CASES) {
    t.check(contributing.includes(c), `observations from the mandated contributing case ${c} are included (have: ${contributing.join(',')})`);
  }
  t.check(/NOT a field precision\/recall/.test(report.statement), 'the report makes no field-accuracy or phase-4 claim');
};

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Runner
// ───────────────────────────────────────────────────────────────────────────────────────────────
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? null : process.argv[i + 1];
}

async function main() {
  const casesFile = arg('cases');
  const artifact = arg('artifact');
  if (!casesFile || !artifact) throw new Error('usage: acceptance.cjs --cases <cases.json> --artifact <companion.json>');
  const frozen = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
  if (!Array.isArray(frozen) || frozen.length === 0) throw new Error('the frozen case plan is empty');
  const artifactDir = path.dirname(path.resolve(artifact));
  fs.mkdirSync(path.join(artifactDir, 'screenshots'), { recursive: true });

  // Development aid only (never used by the controller): VC_ONLY=Companion::ui,Companion::files.
  const only = process.env.VC_ONLY ? process.env.VC_ONLY.split(',').map(s => s.trim()) : null;

  const evidence = {
    generatedAt: new Date().toISOString(),
    environment: {
      platform: `${process.platform} ${os.release()} ${process.arch}`,
      node: process.version,
      tmux: (() => { try { return execFileSync('tmux', ['-V'], { encoding: 'utf8' }).trim(); } catch { return 'missing'; } })(),
      cwd: ROOT,
    },
    frozenPlan: frozen.map(c => ({ id: c.id, requirement: c.requirement })),
    cases: {},
    summary: {},
  };
  const context = { evidence, artifactDir, regressions: null };

  // Suite-owned: started before the first case and never touched by per-case teardown.
  if (!only || only.includes('Companion::compatibility')) context.regressions = startRegressions();

  const assertions = [];
  let caseIndex = 0;
  for (const c of frozen) {
    caseIndex += 1;
    const fn = CASES[c.id];
    const checks = [];
    const observations = {};
    const t = {
      check(ok, what) { checks.push({ ok: !!ok, what }); if (!ok) throw new Error(`failed: ${what}`); },
      observe(key, value) { observations[key] = scrub(value); },
      context,
    };
    const started = Date.now();
    let status = 'passed';
    let detail = '';
    if (only && !only.includes(c.id)) {
      status = 'failed';
      detail = 'not run in this filtered development invocation (the controller runs every case)';
    } else if (!fn) {
      status = 'failed';
      detail = `frozen case ${c.id} is not implemented by this runner`;
    } else {
      const timeoutMs = CASE_TIMEOUT_OVERRIDE[c.id] || CASE_TIMEOUT_MS;
      newCaseToken(caseIndex);
      let settled = false;
      const work = Promise.resolve().then(() => fn(t)).then(() => { settled = true; }, e => { settled = true; throw e; });
      work.catch(() => {});        // a late rejection must never become an unhandled rejection
      let timer = null;
      try {
        await Promise.race([work, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`case timed out after ${timeoutMs}ms`)), timeoutMs); })]);
        if (checks.some(x => !x.ok)) status = 'failed';
      } catch (e) {
        status = 'failed';
        detail = String(e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e).slice(0, 1800);
      } finally {
        if (timer) clearTimeout(timer);
      }
      // On timeout: CANCEL first (every polling helper and resource creator in this suite checks
      // the token, so the case body stops instead of running on into the next case), then tear
      // down, then require the body to have actually settled before continuing.
      if (!settled) {
        cancelCase();
        await cleanupCase();
        await Promise.race([work.catch(() => {}), sleep(30000)]);
        if (!settled) {
          detail = `${detail} | the case body did NOT settle after cancellation and teardown: later cases may be contaminated`;
          process.stderr.write(`WARNING ${c.id} did not settle after cancellation\n`);
        } else {
          detail = `${detail} | cancelled and settled before the next case`;
        }
      }
      await cleanupCase();
      sharedBrowser = null;
    }
    const passedChecks = checks.filter(x => x.ok).length;
    if (!detail) detail = `${passedChecks}/${checks.length} checks passed: ${checks.map(x => (x.ok ? '' : 'FAILED ') + x.what).join('; ')}`;
    if (status === 'failed' && checks.some(x => !x.ok)) detail = `${detail} | failing checks: ${checks.filter(x => !x.ok).map(x => x.what).join('; ')}`;
    assertions.push({ id: c.id, status, detail: scrubString(detail).slice(0, 2000) });
    evidence.cases[c.id] = scrub({ requirement: c.requirement, expected: c.expected, status, durationMs: Date.now() - started, checks, observations });
    process.stderr.write(`${status === 'passed' ? 'ok  ' : 'FAIL'} ${c.id} (${Date.now() - started} ms)${status === 'passed' ? '' : ` ${scrubString(detail).slice(0, 400)}`}\n`);
  }

  const shots = fs.existsSync(path.join(artifactDir, 'screenshots')) ? fs.readdirSync(path.join(artifactDir, 'screenshots')) : [];
  evidence.summary = scrub({
    frozenCases: frozen.length,
    passed: assertions.filter(a => a.status === 'passed').length,
    failed: assertions.filter(a => a.status === 'failed').length,
    skipped: 0,
    screenshots: shots,
    coverageLedger: { positives: ledger.positives.length, negatives: ledger.negatives.length, observations: ledger.observations.length, contributingCases: ledger.casesContributing() },
    playwright: playwrightDir ? playwrightVersion() : 'not loaded',
    note: 'Every frozen case is required; this runner has no skip path. Browser observations, upstream request counters, endpoint-proxy traversal counters and both process boundaries are recorded per case.',
  });

  fs.writeFileSync(path.resolve(artifact), `${JSON.stringify({ assertions }, null, 2)}\n`);
  fs.writeFileSync(path.join(artifactDir, 'companion-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  if (!shots.length) {
    process.stderr.write('no screenshots were produced: the UI evidence requirement is not satisfied\n');
    return 1;
  }
  return assertions.every(a => a.status === 'passed') ? 0 : 1;
}

let finishing = false;
async function bail(code, reason) {
  if (finishing) return;
  finishing = true;
  process.stderr.write(`acceptance runner stopping: ${reason}\n`);
  await Promise.race([cleanupAll().catch(() => {}), sleep(30000)]);
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => { bail(130, sig); });
process.once('uncaughtException', e => bail(2, `uncaught ${e && e.stack ? e.stack.split('\n')[0] : e}`));
process.once('unhandledRejection', e => bail(2, `unhandled rejection ${e && e.message ? e.message : e}`));

main().then(async code => {
  await Promise.race([cleanupAll().catch(() => {}), sleep(30000)]);
  process.exitCode = code;
  setTimeout(() => process.exit(process.exitCode), 300);
}, async e => {
  process.stderr.write(`acceptance runner failed: ${e && e.stack ? e.stack : e}\n`);
  await Promise.race([cleanupAll().catch(() => {}), sleep(30000)]);
  process.exitCode = 2;
  setTimeout(() => process.exit(2), 300);
});
