'use strict';
// Rig for the alert-focus acceptance. Everything the feature crosses is PRODUCTION code, unmodified: bin/matrix-notify
// (the shipped producer, run as a child process), the notify intake and attention modules, the session listing, the
// visual registry + browser service + alert authority, the laptop helper process, the companion shell, the real
// desktop.html/desktop.js/desktop-sidebar.js/desktop-companion.js served from server/public, and (Chromium mode) the
// shipped extension. FIXTURE code only creates sessions/files/tabs and supplies a tmux server on a private socket;
// it never selects a target, writes attention state or places a window.
//
// The ROOT comes from the browser-reuse lib, i.e. from the checkout this file lives in: a base run copies this
// directory over a pristine base checkout, so the same scenario exercises the base's production code.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { L, makeRig, sleep } = require('../focus-placement/lib.cjs');

const ROOT = L.ROOT;
const rootSrc = rel => path.join(ROOT, rel);
// The notify module reads MATRIX_HOME at load time: point it at a private directory first.
const PRIVATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'af-home-'));
process.env.MATRIX_HOME = PRIVATE_HOME;
process.on('exit', () => { try { fs.rmSync(PRIVATE_HOME, { recursive: true, force: true }); } catch { /* best effort */ } });
const express = require(require.resolve('express', { paths: [ROOT] }));
const notifyRoutes = require(rootSrc('server/lib/notify-routes'));
const sessionsLib = require(rootSrc('server/lib/sessions'));
const attention = require(rootSrc('server/lib/attention'));

// The legacy routes server.js composes, mounted on the visual test app (same modules, same handlers).
function mountLegacy(ref) {
  return (app) => {
    app.use(express.json());
    notifyRoutes.mount(app);
    app.get('/api/sessions', (req, res) => { sessionsLib.listLiveSessions().then(sessions => res.json({ sessions }), e => res.status(500).json({ error: e.message })); });
    app.get('/api/companion/config', (req, res) => { res.set('Cache-Control', 'no-store').json({ enabled: !!ref.shellOrigin, shellOrigin: ref.shellOrigin || null }); });
    app.get('/api/projects/inactive', (req, res) => res.json({ projects: [] }));
    app.use(express.static(rootSrc('server/public')));
    app.use('/api', (req, res) => res.status(404).json({ error: 'not in this harness' }));
  };
}

async function makeStack({ tag }) {
  const ref = { shellOrigin: null };
  const rig = await makeRig({ tag, envOptions: { mountApp: mountLegacy(ref) } });
  const { w } = rig;
  const env = w.env;
  const prevTmux = process.env.TMUX;
  process.env.TMUX = `${env.sock},1,0`;                       // production session listing targets the private tmux server
  sessionsLib.resetSessionCache();
  for (const k of ['pendingAttention', 'pendingAlerts', 'lastSeenQuestions', 'dismissedUntilChange']) for (const key of Object.keys(attention[k] || {})) delete attention[k][key];
  rig.cleanup.push(async () => { if (prevTmux === undefined) delete process.env.TMUX; else process.env.TMUX = prevTmux; sessionsLib.resetSessionCache(); });
  const s = { rig, w, env, ref, attention, sessionsLib, notifyRoutes, panes: {}, tokens: {} };

  s.token = async () => (s.tokens.rw = s.tokens.rw || await env.pair(['visual:read', 'visual:write', 'visual:produce']));
  s.url = p => `${env.origin}${p}`;
  s.get = async p => (await fetch(s.url(p))).json();
  s.post = async (p, body) => { const r = await fetch(s.url(p), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); let j = null; try { j = await r.json(); } catch { /* none */ } return { status: r.status, json: j }; };
  // Sessions list through the production route; `fresh` bypasses the 1.5 s listing cache.
  s.sessionRow = async name => { sessionsLib.resetSessionCache(); const j = await s.get('/api/sessions'); return (j.sessions || []).find(x => x.name === name) || null; };
  s.cachedRow = async name => { const j = await s.get('/api/sessions'); return (j.sessions || []).find(x => x.name === name) || null; };

  // A tmux session with a Claude conversation (hooks as installed), without any browser window.
  s.addSession = async (name, conv) => {
    const pane = w.session(name);
    const claude = w.claude(pane, conv || `conv_${name}`);
    await claude.sessionStart();
    const inc = await w.incarnation(name);
    return (s.panes[name] = { name, pane, claude, conv: conv || `conv_${name}`, inc });
  };
  s.inc = name => w.incarnation(name);

  // Controlled browser references this session reported (through the real PostToolUse hook path).
  s.report = async (name, tabs, gid, selectedTabId) => {
    const p = s.panes[name];
    const content = JSON.stringify({ availableTabs: tabs.map(t => ({ tabId: t.tabId, title: t.title || `t${t.tabId}`, url: t.url })), selectedTabId: selectedTabId === undefined ? tabs[0].tabId : selectedTabId, tabGroupId: gid });
    await w.runHooks(p.pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: p.conv, tool_input: {}, tool_response: [{ type: 'text', text: content }] });
  };
  s.refs = name => { const inc = s.panes[name].inc; return Object.values(w.state().refs).filter(r => r.incarnation === inc && r.kind === 'controlled').sort((a, b) => a.tabId - b.tabId); };
  s.refOf = (name, tabId) => (s.refs(name).find(r => r.tabId === tabId) || {}).id;

  // Registered files (the production /outputs route, evidenced by the session's own pane).
  s.write = (file, body) => { const p = path.join(w.proj, file); fs.writeFileSync(p, body); return p; };
  s.register = async (name, file, { visibility } = {}) => {
    const sess = (await env.registry.snapshot({ fresh: true })).sessions.find(x => x.name === name);
    const info = env.tmux('display-message', '-p', '-t', `=${name}:`, '#{pid}|#{session_id}|#{session_created}').trim().split('|');
    const token = await s.token();
    const r = await env.req('POST', '/outputs', { token, body: { evidence: { socketPath: env.sock, serverPid: Number(info[0]), serverBirth: L.H.birthOf(Number(info[0])), sessionId: info[1], sessionCreated: Number(info[2]), incarnation: sess.incarnation },
      event: { id: `af-${Math.random().toString(16).slice(2, 10)}`, source: 'write' }, locator: { type: 'file', path: file }, ...(visibility ? { visibility } : {}) } });
    if (r.status !== 200 && r.status !== 201) throw new Error(`register failed ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.output ? r.json.output.id : (r.json.outputId || r.json.id);
  };
  s.catalog = async name => (await env.req('GET', `/catalog?incarnation=${s.panes[name].inc}`, { token: await s.token() })).json;
  s.pin = async (name, outputId) => { const c = await s.catalog(name); return env.req('PUT', '/primary', { token: await s.token(), body: { binding: { incarnation: s.panes[name].inc }, outputId, scope: 'session', expectedRevision: c.revision } }); };
  s.pins = async name => (await s.catalog(name)).preferences;

  // The SHIPPED producer, as a Claude hook or the agent would run it. -> { code, stdout, stderr }
  s.notify = (name, args = [], { stdin = null, cwd = w.proj, extraEnv = {} } = {}) => new Promise(resolve => {
    const p = s.panes[name] || { pane: { env: {} } };
    const child = spawn('bash', [rootSrc('bin/matrix-notify'), ...args], { cwd, env: { PATH: process.env.PATH, HOME: w.fakeHome, MATRIX_HOME: w.tmpHome, MATRIX_PORT: String(env.port), ...p.pane.env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {}); if (stdin !== null) child.stdin.end(stdin); else child.stdin.end();
  });
  s.alert = name => attention.alertFor(name);
  s.attention = name => !!attention.pendingAttention[name];
  s.close = () => rig.close();
  return s;
}

module.exports = { makeStack, sleep, ROOT, attention, rootSrc };
