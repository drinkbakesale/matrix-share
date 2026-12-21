'use strict';
// Deterministic fixture: the PRODUCTION server helpers (browser-state.js reports/hello, browser-snap.js signed
// snapshots, browser-placement.js command MACs) and the PRODUCTION bridge (bridge-core/snap-core/sweep-core/
// placement-core) over the Chrome double. Nothing here reimplements application behaviour.
const path = require('path');
const root = path.join(__dirname, '..', '..');
const { Chrome } = require('./double.cjs');
const bridgeCore = require(path.join(root, 'browser/matrix-focus/bridge-core.js'));
const S = require(path.join(root, 'server/lib/visual/browser-state.js'));
const Snap = require(path.join(root, 'server/lib/visual/browser-snap.js'));
const P = require(path.join(root, 'server/lib/visual/browser-placement.js'));
const Store = require(path.join(root, 'server/lib/visual/browser-store.js'));

const ID = 'ab12cd34ef56'; const SECRET = '0123456789abcdef'.repeat(4); const TOKEN = `mvb_${ID}_${SECRET}`;
const MARKER = n => String(n).repeat(32).slice(0, 32);
const SHELL = m => `http://vc-shell-0123456789.localhost:7778/#vcs=${MARKER(m)}`;
const FOCUS = { left: 40, top: 30, width: 760, height: 520 };
const tick = () => new Promise(r => setImmediate(r));
const unhandled = [];
process.on('unhandledRejection', e => unhandled.push(String(e && e.stack || e)));

function world({ now = 1_700_000_000_000 } = {}) {
  const c = new Chrome(); const clock = { t: now }; c.now = () => clock.t;
  const doc = Store.blank();
  doc.browsers[ID] = { id: ID, label: 'test', generation: 1, capabilities: ['placement/1'], tokenHash: Store.sha256(SECRET), bootId: null, revoked: false };
  const surf = doc.surfaces.s0 = { id: 's0', shellUrl: SHELL(1), marker: MARKER(1), instance: '0'.repeat(16), expiresAt: now + 90000, browserId: ID, boundGeneration: 1, revision: 0, seq: 0, intent: null };
  const w = { c, clock, doc, surf, server: { snap: undefined, commands: [], status: 200 }, timers: [], local: { config: { endpoint: 'http://127.0.0.1:7777', token: TOKEN, browserId: ID, allowLoopback: true } }, session: {}, convs: 0, notes: [] };
  w.br = doc.browsers[ID];

  // ---- topology -------------------------------------------------------------------------------------------------
  w.focusWindow = (id = 1, shellTab = 10) => { c.fx.win(id, { ...FOCUS }); c.fx.tab(shellTab, id, { url: surf.shellUrl, active: true }); return id; };
  // A reported Claude window: group `gid`, one representative tab, extra tabs optional (user tabs have groupId -1).
  w.claude = (winId, gid, tabId, { extra = [], report = true, state = 'normal', left = 900, top = 500, width = 800, height = 600, extraGroupTabs = [] } = {}) => {
    c.fx.win(winId, { state, left, top, width, height }); c.fx.claudeGroup(gid);
    c.fx.tab(tabId, winId, { groupId: gid, active: true, url: `https://claude.test/${gid}` });
    for (const t of extraGroupTabs) c.fx.tab(t, winId, { groupId: gid, url: `https://claude.test/${gid}/${t}` });
    for (const t of extra) c.fx.tab(t.id, winId, t);
    c.reindex(winId);
    if (report) w.report(gid, [tabId, ...extraGroupTabs], tabId);
    return winId;
  };
  w.user = (winId, tabs, p = {}) => { c.fx.win(winId, { left: 300, top: 300, ...p }); tabs.forEach(t => c.fx.tab(t.id, winId, t)); c.reindex(winId); return winId; };

  // ---- server side ----------------------------------------------------------------------------------------------
  w.report = (gid, tabIds, selected, { conv = `conv${++w.convs}`, browserId = ID, at = clock.t } = {}) => {
    const inc = `si_${conv}`;
    S.registerConversation(doc, { conversationId: conv, incarnation: inc, paneId: '%1', socketPath: '/tmp/t' }, at);
    S.applyContext(doc, { browserId, conversationId: conv, incarnation: inc }, { state: 'inventory', groupId: gid, selectedTabId: selected, tabs: tabIds.map(t => ({ tabId: t, url: `https://claude.test/${gid}`, title: 'c' })) }, at);
    return { conv, inc };
  };
  w.mint = () => { w.server.snap = Snap.sign(Snap.collect(doc, doc.browsers[ID], clock.t), null, clock.t); return w.server.snap; };
  w.groups = () => Snap.collect(doc, doc.browsers[ID], clock.t).groups.map(g => g.groupId);
  w.cmd = ({ revision = 1, seq = 1, mode = 'browser', focus = true, target = null, tuck = [], id = `cmd_${revision}_${seq}_${Math.random().toString(16).slice(2, 8)}` } = {}) => {
    const fields = { v: 1, kind: 'placement', id, browserId: ID, generation: w.br.generation, expiresAt: clock.t + 20000, revision, seq, mode, focus,
      surface: { id: 's0', url: surf.shellUrl, instance: surf.instance, leaseExpiresAt: surf.expiresAt }, target, tuck };
    return { ...fields, mac: P.placementMac(w.br.tokenHash, fields) };
  };
  w.target = (tabId, groupId) => ({ tabId, groupId, url: `https://claude.test/${groupId}` });

  // ---- bridge ---------------------------------------------------------------------------------------------------
  const fetch = async url => {
    const route = url.split('/').pop();
    if (w.server.status !== 200) return { status: w.server.status, json: async () => ({ ok: false }) };
    const gen = w.br.generation;
    const out = route === 'hello' ? { ok: true, generation: gen, now: clock.t }
      : route === 'poll' ? { ok: true, generation: gen, commands: w.server.commands.splice(0), floors: {}, surfaces: [], ...(w.server.snap !== undefined ? { snap: w.server.snap } : {}) } : { ok: true };
    return { status: 200, json: async () => out };
  };
  w.makeBridge = ({ local = w.local, session = w.session, browserSession = null } = {}) => {
    const storage = { get: async k => ({ [k]: local[k] }), set: async o => Object.assign(local, o), getSession: async k => ({ [k]: session[k] === undefined ? undefined : JSON.parse(JSON.stringify(session[k])) }), setSession: async o => { for (const [k, v] of Object.entries(o)) session[k] = JSON.parse(JSON.stringify(v)); } };
    const b = bridgeCore.createBridge({ chrome: c.chrome, fetch, storage, now: () => clock.t, randomId: () => 'boot00000001', schedule: fn => w.timers.push(fn), browserSession });
    b.poll = async (waitMs = 0) => { const r = await b.pollOnce(waitMs); await b.snap.kick(); await tick(); return r; };
    b.idle = async () => { await b.snap.kick(); await tick(); };
    return b;
  };
  w.runTimers = async b => { const t = w.timers.splice(0); for (const f of t) f(); await tick(); if (b) await b.idle(); };
  // A worker restart / extension reload: listeners gone, in-memory state gone; `keepSession` is a suspension (session storage survives).
  w.restart = ({ keepSession = false } = {}) => { c.listeners = {}; if (!keepSession) w.session = {}; return w.makeBridge({ session: w.session }); };
  w.newGeneration = () => { w.br.generation += 1; w.br.bootId = `boot${w.br.generation}`; if (w.surf.boundGeneration !== null) w.surf.boundGeneration = w.br.generation; };
  w.setMarker = n => { surf.marker = MARKER(n); surf.shellUrl = SHELL(n); const t = [...c.tabs.values()].find(x => x.url && x.url.includes('vc-shell')); if (t) t.url = surf.shellUrl; };
  // Moves time forward, keeps the focus registration's lease healthy and mints a fresh snapshot (what a poll would carry).
  w.advance = ms => { w.clock.t += ms; w.surf.expiresAt = w.clock.t + 90000; w.mint(); };
  w.focusBounds = () => c.bounds(1);
  w.atFocus = id => { const x = c.windows.get(id); return !!x && x.state === 'normal' && ['left', 'top', 'width', 'height'].every(k => x[k] === FOCUS[k]); };
  w.pos = id => { const x = c.windows.get(id); return x ? `${x.state}@${x.left},${x.top},${x.width}x${x.height}` : 'gone'; };
  w.userTabs = wid => c.tabsIn(wid).map(t => t.id);
  return w;
}

// Assertion recorder. `sub(name, fn)` runs one named sub-scenario: every assertion made inside it is tagged with the name, every
// world handed to S.watch(w) gets a before snapshot at that moment and, when the sub-scenario ends (normally OR by throwing), an
// after snapshot plus the complete application API trace (reads, effects and the injected failures). A throw is recorded as a
// failed assertion with its trace, never lost. acceptance.cjs requires the declared scenarios to have run.
// Fixtures that need disposal (servers, tmux, temp dirs): registered here so errors, deadlines and SIGINT/SIGTERM/SIGHUP all clean up.
const cleanups = new Set();
const track = fn => { cleanups.add(fn); return () => cleanups.delete(fn); };
async function runCleanups() { for (const f of [...cleanups]) { cleanups.delete(f); try { await f(); } catch { /* best effort */ } } }

function recorder() {
  const s = []; const scenarios = []; let cur = null;
  const ck = (label, ok, detail = '') => s.push({ label, ok: !!ok, detail: String(detail), scenario: cur ? cur.name : null });
  const eq = (label, got, want) => ck(label, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got) === JSON.stringify(want) ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  async function sub(name, fn) {
    const sc = { name, n0: s.length, watched: [], error: null }; cur = sc; scenarios.push(sc);
    sc.notes = [];
    const S = { watch: (w, tag = 'world') => { sc.watched.push({ tag, w, before: w.c.snapshot() }); return w; }, note: (tag, data) => { sc.notes.push({ tag, data: JSON.parse(JSON.stringify(data === undefined ? null : data)) }); } };
    try { await fn(S); } catch (e) { sc.error = String(e && e.stack || e); s.push({ label: `${name}: the scenario ran to completion`, ok: false, detail: String(e && e.message || e), scenario: name }); }
    finally {
      cur = null; finish(sc);
    }
  }
  function finish(sc) {
    if (sc.done) return; sc.done = true; sc.assertions = s.length - sc.n0; sc.failed = s.slice(sc.n0).filter(x => !x.ok).length;
    sc.captures = sc.watched.map(x => ({ tag: x.tag, before: x.before, after: x.w.c.snapshot(), trace: x.w.c.trace.map(e => ({ n: e.n, op: e.op, args: e.args, read: e.read, ...(e.error ? { error: e.error } : {}) })), created: x.w.c.created.slice(), violations: x.w.c.violations.slice() }));
    delete sc.watched;
  }
  // a case that hit its deadline leaves a scenario open: capture what it had so far instead of losing the trace
  const flush = () => { for (const sc of scenarios) if (!sc.done) { sc.error = sc.error || 'the scenario did not finish (deadline or abort)'; finish(sc); } };
  return { s, ck, eq, sub, scenarios, flush };
}

module.exports = { world, recorder, track, runCleanups, ID, SECRET, TOKEN, FOCUS, SHELL, MARKER, tick, unhandled, S, Snap, P, Store, bridgeCore, root };
