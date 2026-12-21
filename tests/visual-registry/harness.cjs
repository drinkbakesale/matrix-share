'use strict';
// Shared harness for the visual-registry acceptance suite.
//
// Every environment is real: an isolated tmux server on its own socket, real temporary project
// roots, the production modules composed exactly as server/server.js composes them (ingress guard
// first, then /api/visual/v1), real HTTP on an ephemeral loopback port and real ps/lsof probes.
// Injection is limited to nondeterministic OS/time/failure boundaries (a wrapped `system`, a
// clock offset, a faulty store io) and is always named by the case that uses it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(ROOT, 'server', 'lib', 'visual');
const { createVisual, PREFIX } = require(path.join(LIB, 'registry-mount.js'));
const { createSystem, parseLstart } = require(path.join(LIB, 'probes.js'));
const { createIngressGuard } = require(path.join(LIB, 'ingress-guard.js'));
const { issueCode } = require(path.join(LIB, 'auth.js'));
const LISTENER = path.join(__dirname, 'fixtures', 'listener.cjs');

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Exposure accounting is independent of the candidate's labels: ownership comes from what the
// tests themselves registered (binding + requested visibility, loopback runtimes are private) and
// from which tmux session each test pane listener was started in.
const shared = {
  exposures: 0, catalogsChecked: 0, outputsEvaluated: 0, outputsUnattributed: 0, exposureDetails: [],
  // paneOwners: port -> incarnation (for collector-discovered titles); paneEndpoints:
  // "<address> <port>" -> incarnation, because the same port on the other loopback family can
  // belong to an unrelated process.
  fixtures: new Map(), paneOwners: new Map(), paneEndpoints: new Map(), candidateReasons: {}, unconfirmedContexts: 0,
  envs: new Set(), children: new Set(),
};

function isLoopbackLocator(loc) {
  return !!(loc && loc.type === 'url' && /^http:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(String(loc.url)));
}

function recordFixture(body, json) {
  if (!json || !json.outputId || shared.fixtures.has(json.outputId) || !body || typeof body !== 'object') return;
  const owner = body.binding && body.binding.incarnation;
  if (!owner) return;
  // Private: explicitly session-visible, an explicit detached runtime, or a loopback URL served by a
  // listener the test itself started inside this binding's pane. A loopback URL of any other
  // listener (unrelated process, quoted URL, bare port) has no fixture owner: it is project-level.
  const u = isLoopbackLocator(body.locator) ? new URL(body.locator.url) : null;
  const endpoint = u ? `${u.hostname.replace(/^\[|\]$/g, '')} ${Number(u.port || 80)}` : null;
  const paneOwned = endpoint !== null && shared.paneEndpoints.get(endpoint) === owner && body.strength !== 'hint';
  shared.fixtures.set(json.outputId, { owner, private: body.visibility === 'session' || !!body.runtime || paneOwned });
}

function auditCatalog(cat) {
  shared.catalogsChecked += 1;
  const inc = cat.binding && cat.binding.incarnation;
  if (cat.identity && cat.identity.state === 'unconfirmed') shared.unconfirmedContexts += 1;
  for (const o of cat.candidates || []) {
    const reason = (o.availability && o.availability.reason) || 'none';
    shared.candidateReasons[reason] = (shared.candidateReasons[reason] || 0) + 1;
  }
  for (const o of [...(cat.outputs || []), ...(cat.candidates || [])]) {
    const f = shared.fixtures.get(o.id);
    const port = /^localhost:(\d+)/.exec(o.title || '');
    const paneOwner = port ? shared.paneOwners.get(Number(port[1])) : undefined;
    let owner = null;
    if (f) owner = f.private ? f.owner : null;
    else if (paneOwner) owner = paneOwner;
    else { shared.outputsUnattributed += 1; continue; }
    shared.outputsEvaluated += 1;
    if (owner !== null && owner !== inc) { shared.exposures += 1; shared.exposureDetails.push({ output: o.id, viewer: inc }); }
  }
}

async function waitFor(fn, { timeoutMs = 10000, everyMs = 100, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function birthOf(pid) {
  const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8' });
  return `${pid}@${parseLstart(out.trim())}`;
}

function tmpBase(tag) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `vr${tag || ''}-`)));
}

// Starts a loopback HTTP listener. `inPane` false: a child of this test process (never a pane
// descendant). Returns { pid, port, kill }.
// `hosts` is a comma list of loopback addresses sharing the port (default 127.0.0.1).
async function startListener(dir, { port = 0, hitsFile, cwd, hosts = '127.0.0.1' } = {}) {
  const portFile = path.join(dir, `port-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const child = spawn(process.execPath, [LISTENER, portFile, String(port), hosts], { stdio: 'ignore', cwd: cwd || dir, env: { ...process.env, HITS_FILE: hitsFile || '' } });
  shared.children.add(child);
  const [p] = (await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split(' '), { what: 'listener port' }));
  return { pid: child.pid, port: Number(p), kill: async () => { child.kill('SIGKILL'); shared.children.delete(child); await waitFor(() => child.exitCode !== null || child.signalCode !== null, { what: 'listener exit' }); } };
}

async function makeEnv(opts = {}) {
  const base = tmpBase(opts.tag);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const sock = path.join(base, 'tmux.sock');
  const clock = { offset: 0, now: () => Date.now() + clock.offset };
  const logs = [];
  const tmux = (...args) => execFileSync('tmux', ['-S', sock, ...args], { encoding: 'utf8' });
  const rootList = opts.roots || [];
  let realSystem = createSystem({ tmuxArgs: ['-S', sock], ...(opts.systemOptions || {}) });
  const system = opts.wrapSystem ? opts.wrapSystem(realSystem) : realSystem;
  const guard = createIngressGuard({ detectTailscale: false, log: line => logs.push(line) });

  // One running instance: an express app composed like server.js, its listener and a visual.
  async function boot(extra = {}) {
    const app = express();
    app.use(guard.middleware);
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, opts.bindAll ? '0.0.0.0' : '127.0.0.1', r));
    const port = server.address().port;
    const visual = createVisual({
      home, port, originAllowed: guard.originAllowed, system,
      roots: typeof rootList === 'function' ? rootList : () => rootList, outputDirs: opts.outputDirs || [],
      now: clock.now, collectorIntervalMs: opts.intervalMs || 5000, heartbeatMs: opts.heartbeatMs || 2000,
      scanLimits: { minPassIntervalMs: 0, ...(opts.scanLimits || {}) }, log: line => logs.push(line),
      startCollector: !!opts.collector, storeIo: opts.storeIo, eventBufferBytes: opts.eventBufferBytes, maxSubscribers: opts.maxSubscribers,
      ...extra,
    });
    app.use(PREFIX, visual.router);
    // Optional: a suite that also needs the legacy routes (notify, sessions, desktop assets) composes them here.
    if (opts.mountApp) opts.mountApp(app, visual, { port });
    await visual.ready;
    return {
      app, server, port, visual,
      async stop() {
        try { await visual.close(); } catch { /* reported by the case */ }
        if (server.closeAllConnections) server.closeAllConnections();
        await new Promise(r => server.close(r));
      },
    };
  }
  let inst = await boot();

  const env = {
    base, home, sock, clock, logs, system, realSystem, tmux,
    get port() { return inst.port; },
    get origin() { return `http://127.0.0.1:${inst.port}`; },
    get visual() { return inst.visual; },
    get registry() { return inst.visual.registry; },
    get collector() { return inst.visual.collector; },
    state() { return inst.visual.registry.store.current(); },
    // Close this instance and start a fresh one on the same MATRIX_HOME and tmux server.
    async restart(extra, between) { await inst.stop(); if (between) await between(); inst = await boot(extra); return env; },
    // A second, concurrent instance on the same MATRIX_HOME (the caller stops it).
    second(extra) { return boot(extra); },
    newSession(name, cwd, cmd = 'sleep 600') { tmux('new-session', '-d', '-s', name, '-c', cwd, cmd); },
    killSession(name) { tmux('kill-session', '-t', `=${name}`); },
    tick() { return inst.visual.collector.tick(); },
    async req(method, p, { token, body, headers = {}, raw, statusOnly, ...opts2 } = {}) {
      const h = { ...headers };
      if (token) h.authorization = `Bearer ${token}`;
      let payload;
      if (raw !== undefined) payload = raw;
      else if (body !== undefined) payload = JSON.stringify(body);
      if (payload !== undefined && !h['content-type']) h['content-type'] = 'application/json';
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${opts2.port || inst.port}${PREFIX}${p}`, { method, headers: h, body: payload, signal: ac.signal });
      // A stream that opened would never end; callers probing only the status get it and close.
      if (statusOnly && res.status === 200) { ac.abort(); return { status: res.status, json: null, text: '', headers: res.headers }; }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      if (method === 'POST' && p === '/outputs' && (res.status === 200 || res.status === 201)) recordFixture(body, json);
      if (method === 'GET' && p.startsWith('/catalog') && res.status === 200 && json) auditCatalog(json);
      return { status: res.status, json, text, headers: res.headers };
    },
    // Header-authenticated fetch stream; parsed events accumulate in `events`.
    async subscribe(token, incarnation) {
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${inst.port}${PREFIX}/events?incarnation=${incarnation}`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
      const sub = { status: res.status, events: [], closed: false, close: () => { ac.abort(); sub.closed = true; } };
      if (res.status !== 200) { sub.body = await res.text(); return sub; }
      (async () => {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let at;
            while ((at = buf.indexOf('\n\n')) !== -1) {
              const block = buf.slice(0, at); buf = buf.slice(at + 2);
              const ev = /^event: (.*)$/m.exec(block);
              const data = /^data: (.*)$/m.exec(block);
              if (ev) sub.events.push({ event: ev[1], data: data ? JSON.parse(data[1]) : null, at: Date.now() });
            }
          }
        } catch { /* aborted */ }
        sub.closed = true;
      })();
      return sub;
    },
    async pair(perms = ['visual:read', 'visual:write', 'visual:produce'], projects = '*', extra = {}) {
      const { code } = issueCode(path.join(home, 'visual'), { perms, projects, ...extra });
      const r = await env.req('POST', '/pair', { body: { code } });
      if (r.status !== 201) throw new Error(`pairing failed ${r.status} ${r.text}`);
      return r.json.token;
    },
    // Every successful catalog response passes through auditCatalog (in req) for the report.
    async catalog(token, query) {
      const q = query.startsWith('si_') ? `incarnation=${query}` : `session=${encodeURIComponent(query)}`;
      return env.req('GET', `/catalog?${q}`, { token });
    },
    panePids: new Set(),
    async close() {
      // Pane listeners ignore SIGHUP (to test orphaning), so end them explicitly.
      for (const pid of env.panePids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      await inst.stop();
      try { tmux('kill-server'); } catch { /* no server */ }
      shared.envs.delete(env);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
  shared.envs.add(env);
  return env;
}

// A pane whose shell starts a loopback listener as its child (a verified pane descendant).
async function paneListener(env, name, cwd, { port = 0, hosts = '127.0.0.1' } = {}) {
  const portFile = path.join(env.base, `pane-port-${name}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  env.tmux('new-session', '-d', '-s', name, '-c', cwd, `sh -c '${process.execPath} ${LISTENER} ${portFile} ${port} ${hosts}; sleep 600'`);
  const [p, pid] = await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split(' '), { what: 'pane listener' });
  // Fixture ownership of this listener: the incarnation of the session it was started in.
  const snap = await env.registry.snapshot();
  const owner = snap.sessions.find(x => x.name === name);
  if (owner) { shared.paneOwners.set(Number(p), owner.incarnation); for (const h of hosts.split(',')) shared.paneEndpoints.set(`${h} ${Number(p)}`, owner.incarnation); }
  env.panePids.add(Number(pid));
  return { port: Number(p), pid: Number(pid) };
}

// A listener started in a NEW WINDOW of an existing session (so the session outlives the pane).
// Returns { port, pid, windowId, panePid }.
async function windowListener(env, session, cwd) {
  const portFile = path.join(env.base, `win-port-${session}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const ids = env.tmux('new-window', '-d', '-P', '-F', '#{window_id} #{pane_pid}', '-t', `=${session}:`, '-c', cwd, `sh -c '${process.execPath} ${LISTENER} ${portFile} 0; sleep 600'`).trim().split(' ');
  const [p, pid] = await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split(' '), { what: 'window listener' });
  const snap = await env.registry.snapshot({ fresh: true });
  const owner = snap.sessions.find(x => x.name === session);
  if (owner) { shared.paneOwners.set(Number(p), owner.incarnation); shared.paneEndpoints.set(`127.0.0.1 ${Number(p)}`, owner.incarnation); }
  env.panePids.add(Number(pid));
  return { port: Number(p), pid: Number(pid), windowId: ids[0], panePid: Number(ids[1]) };
}

// Closes a window and waits until its pane process is gone (its listener child stays orphaned).
async function closeWindow(env, w) {
  env.tmux('kill-window', '-t', w.windowId);
  await waitFor(() => { try { process.kill(w.panePid, 0); return false; } catch { return true; } }, { what: 'pane exit' });
}

function mkdirs(base, ...names) {
  return names.map(n => { const d = path.join(base, n); fs.mkdirSync(d, { recursive: true }); return d; });
}

const HTML = n => `<!doctype html><html><head><title>${n}</title></head><body>${n}</body></html>`;
const PDF = n => `%PDF-1.4\n% ${n}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`;
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');


// Boots the real server/server.js (its own process group, throwaway MATRIX_HOME, spare ports),
// exactly like tests/server-startup.test.js. `env` adds variables (e.g. MATRIX_VISUAL_ENABLED).
async function bootServer({ home, env = {} }) {
  const net = require('net');
  const freePort = () => new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
  const port = await freePort();
  const tlsPort = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    cwd: ROOT, detached: true,
    env: { ...process.env, MATRIX_HOME: home, MATRIX_PORT: String(port), MATRIX_EINK_TLS_PORT: String(tlsPort), MATRIX_DETECT_TAILSCALE: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  const get = async (p, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text };
  };
  let up = false;
  for (let i = 0; i < 150 && !up; i += 1) {
    const early = await Promise.race([exited, sleep(100).then(() => undefined)]);
    if (early !== undefined) throw new Error(`server exited (${early}) before serving: ${output.slice(-800)}`);
    up = await get('/').then(r => r.status === 200, () => false);
  }
  if (!up) throw new Error(`server never served /: ${output.slice(-800)}`);
  return {
    port, child, pgid: child.pid, get, output: () => output, exited,
    async post(p, body, headers = {}) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: r.status, json, text };
    },
    async stop({ group = true } = {}) {
      try { process.kill(group ? -child.pid : child.pid, 'SIGTERM'); } catch { /* gone */ }
      await Promise.race([exited, sleep(4000)]);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    },
  };
}

async function cleanupAll() {
  for (const c of shared.children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  for (const e of [...shared.envs]) await e.close().catch(() => {});
}

module.exports = { windowListener, closeWindow, bootServer, ROOT, LIB, PREFIX, makeEnv, paneListener, startListener, waitFor, sleep, birthOf, tmpBase, mkdirs, HTML, PDF, PNG, shared, cleanupAll, issueCode };
