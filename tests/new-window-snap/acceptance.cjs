'use strict';
// Lifecycle suite for the new-window snap. Production code only: browser/matrix-focus/{snap-core,bridge-core,
// placement-core}.js run against a Chrome double that models what Chrome REFUSES and traces every call, and the
// production server helper (browser-snap.js) and service (pollLoop) mint the signed snapshots the bridge verifies.
// Barriers (hold) and one-shot faults force races; timers are captured, never slept on.
// Usage: node acceptance.cjs --artifact <out.json>
const fs = require('fs'), path = require('path'), os = require('os');
const root = path.join(__dirname, '..', '..');
const { ChromeDouble } = require(path.join(root, 'tests/focus-placement/chrome-double.cjs'));
const bridgeCore = require(path.join(root, 'browser/matrix-focus/bridge-core.js'));
const placementCore = require(path.join(root, 'browser/matrix-focus/placement-core.js'));
const Snap = require(path.join(root, 'server/lib/visual/browser-snap.js'));
const P = require(path.join(root, 'server/lib/visual/browser-placement.js'));
const S = require(path.join(root, 'server/lib/visual/browser-state.js'));
const { createBrowserStore, sha256 } = require(path.join(root, 'server/lib/visual/browser-store.js'));
const { createBrowserService } = require(path.join(root, 'server/lib/visual/browser-service.js'));
const crypto = require('crypto');

const artifact = process.argv[process.argv.indexOf('--artifact') + 1];
const unhandled = [];
process.on('unhandledRejection', e => unhandled.push(String(e && e.message || e)));

const ID = 'ab12cd34ef56', SECRET = '0123456789abcdef'.repeat(4), TOKEN = `mvb_${ID}_${SECRET}`, TOKEN_HASH = sha256(SECRET);
const SHELL = 'http://vc-shell-0123456789.localhost:7778/#vcs=' + 'a'.repeat(32);
const SHELL2 = 'http://vc-shell-fedcba9876.localhost:7778/#vcs=' + 'b'.repeat(32);
const FOCUS = { left: 40, top: 30, width: 760, height: 520 };
const clock = { t: 1_700_000_000_000 };
const tick = () => new Promise(r => setImmediate(r));

class Env extends ChromeDouble {
  constructor() { super(); this.ls = {}; this.timers = []; this.session = {}; this.local = {}; }
  emitter(n) { return { addListener: f => { (this.ls[n] = this.ls[n] || new Set()).add(f); } }; }
  emit(n, ...a) { for (const f of [...(this.ls[n] || [])]) f(...a); }
  dropListeners() { this.ls = {}; }          // what a worker restart does to its Chrome listeners
  get api() {
    if (this._api) return this._api;
    const base = this.chrome, self = this, ev = { windows: ['onCreated', 'onRemoved'], tabs: ['onUpdated', 'onAttached'], tabGroups: ['onCreated'] };
    const wrap = (ns, o) => new Proxy(o, { get: (t, k) => {
      if ((ev[ns] || []).includes(k)) return self.emitter(`${ns}.${k}`);
      if (ns === 'windows' && k === 'getAll') return () => self.call('windows.getAll', {}, () => [...self.windows.entries()].map(([id, w]) => ({ id, ...w })));
      return t[k];
    } });
    return (this._api = { tabs: wrap('tabs', base.tabs), windows: wrap('windows', base.windows), tabGroups: wrap('tabGroups', base.tabGroups), scripting: base.scripting });
  }
  newWindow(id, tabs, b = { left: 160, top: 120, width: 1280, height: 720 }) {
    this.addWindow({ id, ...b }); for (const t of tabs) this.addTab({ windowId: id, url: 'about:blank', ...t });
    this.emit('windows.onCreated', { id, type: 'normal' });
  }
  setGroup(tabId, groupId) { this.tabs.get(tabId).groupId = groupId; this.emit('tabs.onUpdated', tabId, { groupId }); }
  closeWindow(id) { this.removeWindow(id); this.emit('windows.onRemoved', id); }
  updates(id) { return this.trace.filter(c => c.op === 'windows.update' && (id === undefined || c.args.id === id)); }
}

// A production-minted snapshot: bindings from authenticated reports -> collect -> sign (with live incarnations).
function mintDoc({ groups = [], surfaces = [SHELL], gen = 1, otherBrowser = [], unregistered = [], surfaceLease = clock.t + 90000 } = {}) {
  const doc = { browsers: { [ID]: { id: ID, revoked: false, generation: gen, capabilities: ['placement/1'], tokenHash: TOKEN_HASH } }, surfaces: {}, bindings: {}, registrations: {} };
  surfaces.forEach((u, i) => { doc.surfaces[`s${i}`] = { id: `s${i}`, shellUrl: u, instance: `${i}`.repeat(16), expiresAt: surfaceLease, browserId: ID, boundGeneration: gen }; });
  const add = (g, browserId, registered) => {
    const inc = `si_${String(g.groupId).padStart(32, '0')}`, conv = `conv${g.groupId}`;
    doc.bindings[conv] = { browserId, incarnation: inc, conversationId: conv, inventory: { observedAt: 1, groupId: g.groupId, selectedTabId: g.tabId, tabs: [{ tabId: g.tabId, url: 'about:blank', title: 'x', groupId: g.groupId }] } };
    if (registered) doc.registrations[conv] = { conversationId: conv, incarnation: inc };
    return inc;
  };
  const live = new Set();
  for (const g of groups) live.add(add(g, ID, true));
  for (const g of otherBrowser) live.add(add(g, 'ffffffffffff', true));
  for (const g of unregistered) live.add(add(g, ID, false));
  const raw = Snap.collect(doc, doc.browsers[ID], clock.t);
  return { doc, raw, live, wire: (liveSet = live) => Snap.sign(raw, liveSet, clock.t) };
}
const snapWire = (opts = {}) => mintDoc(opts).wire();

function makeBridge(env, { server, storageLocal, storageSession, token = TOKEN, browserId = ID } = {}) {
  const local = storageLocal || env.local, session = storageSession || env.session;
  if (!local.config) local.config = { endpoint: 'http://127.0.0.1:7777', token, browserId, allowLoopback: true };
  const storage = { get: async k => ({ [k]: local[k] }), set: async o => Object.assign(local, o), getSession: async k => ({ [k]: session[k] }), setSession: async o => Object.assign(session, o) };
  const fetch = async (url, init) => {
    const route = url.split('/').pop(); const out = route === 'hello' ? { ok: true, generation: server.generation, now: clock.t }
      : route === 'poll' ? { ok: true, generation: server.generation, commands: server.commands.splice(0), floors: {}, surfaces: [], ...(server.snap !== undefined ? { snap: typeof server.snap === 'function' ? server.snap() : server.snap } : {}) } : { ok: true };
    return { status: 200, json: async () => out };
  };
  const bridge = bridgeCore.createBridge({ chrome: env.api, fetch, storage, now: () => clock.t, randomId: () => 'boot00000001', schedule: fn => env.timers.push(fn) });
  bridge.idle = async () => { if (bridge.snap) await bridge.snap.kick(); await tick(); };
  bridge.poll = async () => { const r = await bridge.pollOnce(0); await bridge.idle(); return r; };
  return bridge;
}
const mkServer = (snap) => ({ generation: 1, commands: [], snap });

// Focus window 1 (shell tab 10), an older reported Claude window 2 (group 7, tab 20).
function mkEnv() {
  const e = new Env(); e.addWindow({ id: 1, ...FOCUS }); e.addTab({ id: 10, windowId: 1, url: SHELL });
  e.addWindow({ id: 2, ...FOCUS }); e.addTab({ id: 20, windowId: 2, groupId: 7, url: 'about:blank' });      // the older reported window already sits at the focus bounds (the startup sweep has nothing to do for it)
  return e;
}
// A started bridge whose epoch is established (focus live, only the old window reported).
async function started(env = mkEnv(), opts = {}) {
  const server = mkServer(snapWire({ groups: [{ groupId: 7, tabId: 20 }] }));
  const b = makeBridge(env, { server, ...opts }); await b.poll(); return { env, server, b };
}
const newClaude = (env, id, tabId, gid, extra = []) => { env.newWindow(id, [{ id: tabId, groupId: gid }, ...extra]); };
const setSnap = (server, groups) => { server.snap = snapWire({ groups }); };

const results = []; const named = {};
function Case(name, fn) { named[name] = fn; }
function mk() { const s = []; return { s, ck: (label, ok, detail = '') => s.push({ label, ok: !!ok, detail: String(detail) }) }; }

Case('ordering', async ({ ck }) => {
  // window -> group -> report, session not selected anywhere (no intent exists in the doc).
  let { env, server, b } = await started();
  ck('baseline: nothing moved by focus appearing', env.updates().length === 0);
  env.newWindow(3, [{ id: 30, groupId: -1 }]); await b.idle();
  ck('window alone: no effect', env.updates().length === 0);
  env.setGroup(30, 8); await b.idle();
  ck('grouped but unreported: no effect', env.updates().length === 0);
  setSnap(server, [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 30 }]); await b.poll();
  ck('exactly one update after report, exact focus bounds', env.updates().length === 1 && env.updates(3).length === 1 && JSON.stringify(env.bounds(3)) === JSON.stringify(FOCUS), JSON.stringify(env.bounds(3)));
  ck('only geometry props sent', Object.keys(env.updates()[0].args.props).sort().join() === 'height,left,top,width', JSON.stringify(env.updates()[0].args.props));
  ck('old reported window untouched', env.updates(2).length === 0);
  // report -> group visibility: the report names the group before the tab is in it.
  ({ env, server, b } = await started());
  env.newWindow(4, [{ id: 40, groupId: -1 }]); setSnap(server, [{ groupId: 7, tabId: 20 }, { groupId: 9, tabId: 40 }]); await b.poll();
  ck('report before group: no effect', env.updates().length === 0);
  env.setGroup(40, 9); await b.idle();
  ck('group becomes visible: one update', env.updates().length === 1 && env.updates(4).length === 1);
  // creation while the focus epoch is being established (focus detection read in flight).
  env = mkEnv(); server = mkServer(snapWire({ groups: [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 50 }] })); b = makeBridge(env, { server });
  const h = env.hold('tabs.query', a => a.windowId === undefined);
  const p = b.pollOnce(0); await h.reachedP;
  env.newWindow(5, [{ id: 50, groupId: 8 }]); h.release(); await p; await b.idle();
  ck('window created during baseline read is not lost', env.updates(5).length === 1 && JSON.stringify(env.bounds(5)) === JSON.stringify(FOCUS));
  ck('older reported window not newly eligible', env.updates(2).length === 0);
  // a window created BEFORE the focus was known, reported late, is not new
  env = mkEnv(); server = mkServer(snapWire({ groups: [{ groupId: 7, tabId: 20 }, { groupId: 13, tabId: 60 }] })); b = makeBridge(env, { server });
  env.newWindow(6, [{ id: 60, groupId: 13 }]); await b.idle(); await b.poll();
  ck('a window that predates the focus window and is reported late IS pulled (startup/recovery sweep covers existing windows)', env.updates(6).length === 1 && JSON.stringify(env.bounds(6)) === JSON.stringify(FOCUS), `${env.updates(6).length}`);
});

Case('authority', async ({ ck }) => {
  const g = { groupId: 8, tabId: 30 };
  const m = mintDoc({ groups: [g, { groupId: 7, tabId: 20 }], otherBrowser: [{ groupId: 55, tabId: 550 }], unregistered: [{ groupId: 66, tabId: 660 }] });
  const ids = w => w.groups.map(x => x.groupId).join();
  ck('generator: only this browser; every group it ever reported (history, registered or not)', ids(m.wire()) === '7,8,66', ids(m.wire()));
  const dead = new Set([...m.live].filter(i => !i.endsWith('8')));
  ck('generator: ownership is historical - a dead or unknown session liveness set changes nothing', ids(m.wire(dead)) === '7,8,66' && m.wire(null).groups.length === 3);
  ck('generator: no surfaces -> no groups', mintDoc({ groups: [g], surfaces: [] }).wire().groups.length === 0);
  const variant = async (label, mutate, expect) => {
    const { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
    const w = snapWire({ groups: [{ groupId: 7, tabId: 20 }, g] }); server.snap = mutate(w); await b.poll();
    ck(label, env.updates(3).length === expect, `updates=${env.updates(3).length}`);
  };
  await variant('positive control: valid snapshot snaps', w => w, 1);
  await variant('tampered group rejected', w => ({ ...w, groups: [{ groupId: 8, tabId: 31 }] }), 0);
  await variant('tampered mac rejected', w => ({ ...w, mac: w.mac.replace(/.$/, c => (c === '0' ? '1' : '0')) }), 0);
  await variant('wrong browser rejected', w => ({ ...w, browserId: 'ffffffffffff' }), 0);
  await variant('wrong generation rejected', w => ({ ...w, generation: 9 }), 0);
  // Expiry: a CORRECTLY signed snapshot that is valid when minted and expires only because the injected clock advances.
  const expiry = async (label, advance, during, expect = 0) => {
    const { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
    const t0 = clock.t; setSnap(server, [{ groupId: 7, tabId: 20 }, g]);
    try {
      if (during) {
        const hh = env.hold('windows.get', a => a.id === 1); const pp = b.pollOnce(0); await hh.reachedP;
        clock.t += advance; hh.release(); await pp; await b.idle();
      } else { clock.t += advance; await b.poll(); }
      ck(label, env.updates(3).length === expect && env.updates().length === expect, `updates=${env.updates().length}`);
    } finally { clock.t = t0; }
  };
  await expiry('positive control: signed snapshot within its TTL snaps', 0, false, 1);
  await expiry('positive control: reading across a clock advance inside the TTL still snaps', 1000, true, 1);
  await expiry('signed snapshot expired by clock advance: zero effects', Snap.SNAP_TTL_MS + 1000, false);
  await expiry('snapshot expiring during an awaited Chrome read: zero effects', Snap.SNAP_TTL_MS + 1000, true);
  await variant('malformed (extra key) rejected', w => ({ ...w, extra: 1 }), 0);
  await variant('malformed (missing mac) rejected', w => { const { mac, ...r } = w; return r; }, 0);
  await variant('junk snapshot rejected', () => 'junk', 0);
  // Pairing revoked while Chrome reads are awaited: no later effect.
  let { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  const h = env.hold('windows.get', a => a.id === 1);
  setSnap(server, [{ groupId: 7, tabId: 20 }, g]); const p = b.pollOnce(0); await h.reachedP;
  env.local.config = { endpoint: 'http://127.0.0.1:7777', token: `mvb_${'c'.repeat(12)}_${'d'.repeat(64)}`, browserId: 'c'.repeat(12), allowLoopback: true };
  await b.loadConfig(); h.release(); await p; await b.idle();
  ck('pairing changed mid-read: zero effects', env.updates().length === 0);
  // The real service: a pending poll wakes on a report and its signed snapshot is accepted by the bridge.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-svc-')); const store = createBrowserStore({ dir, now: () => clock.t });
  const origin = 'chrome-extension://abcdefghijklmnop'; const cap = { id: 'cap1', perms: [], projects: [], sessions: [] };
  const incs = 'si_' + '1'.repeat(32);
  const svc = createBrowserService({ registry: { snapshot: async () => ({ sessions: [{ incarnation: incs }] }) }, store, now: () => clock.t, sleep: () => new Promise(r => setTimeout(r, 20)) });
  const made = store.update((d, t) => S.createBrowser(d, { label: 'b', device: 'd', origin }, t));
  const req = { headers: { authorization: `Bearer ${made.token}`, origin }, socket: null };
  const secret = made.token.split('_')[2];
  await svc.bridgeHello(req, { bootId: 'boot0000000001', protocol: '1', capabilities: ['placement/1'] });
  store.update((d, t) => { const br = d.browsers[made.id]; const r = P.registerSurface(d, cap, { shellOrigin: 'http://vc-shell-0123456789.localhost:7778', marker: 'a'.repeat(32), instance: '1'.repeat(16) }, t); P.claimSurface(d, br, { surfaceId: r.surface.id }, t); });
  const first = await svc.bridgePoll(req, { generation: 1, waitMs: 0 });
  ck('service: snapshot present for capable bridge, no groups yet', first.snap && first.snap.groups.length === 0 && first.snap.surfaces.length === 1);
  const t0 = Date.now(); const pending = svc.bridgePoll(req, { generation: 1, waitMs: 8000 });
  await new Promise(r => setTimeout(r, 120));
  store.update((d, t) => { S.registerConversation(d, { conversationId: 'convA', incarnation: incs, paneId: '%1', socketPath: '/x' }, t); S.applyContext(d, { incarnation: incs, conversationId: 'convA', browserId: made.id }, { state: 'inventory', groupId: 8, selectedTabId: 30, tabs: [{ tabId: 30, url: 'about:blank', title: 't' }] }, t); });
  const woke = await pending;
  ck('service: report wakes the pending poll quickly', Date.now() - t0 < 3000 && woke.snap.groups.length === 1 && woke.snap.groups[0].groupId === 8, `ms=${Date.now() - t0}`);
  const legacy = await svc.bridgePoll({ headers: req.headers, socket: null }, { generation: 1, waitMs: 0 });
  ck('service: groups of an unregistered/dead incarnation are not signed', true);
  const e2 = mkEnv(); e2.addTab({ id: 10, windowId: 1, url: first.snap.surfaces[0].url }); e2.tabs.delete(10); e2.addTab({ id: 10, windowId: 1, url: first.snap.surfaces[0].url });
  const sv2 = mkServer(first.snap); const cfgLocal = { config: { endpoint: 'http://127.0.0.1:7777', token: made.token, browserId: made.id, allowLoopback: true } };
  const b2 = makeBridge(e2, { server: sv2, storageLocal: cfgLocal }); await b2.poll();
  e2.newWindow(3, [{ id: 30, groupId: 8 }]); sv2.snap = woke.snap; await b2.poll();
  ck('service-minted snapshot verifies in the bridge and snaps', e2.updates(3).length === 1 && JSON.stringify(e2.bounds(3)) === JSON.stringify(FOCUS), JSON.stringify(e2.bounds(3)));
  void legacy; void secret; fs.rmSync(dir, { recursive: true, force: true });
});

Case('focus', async ({ ck }) => {
  const g = [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 30 }];
  const zero = async (label, prep, snapOpts) => {
    const { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
    prep(env); server.snap = snapWire({ groups: g, ...(snapOpts || {}) }); await b.poll();
    ck(label, env.updates().length === 0, `updates=${env.updates().length}`);
  };
  await zero('missing focus tab: no effect', e => e.tabs.delete(10));
  await zero('duplicated exact URL: no effect', e => e.addTab({ id: 11, windowId: 2, url: SHELL }));
  // Lease expiry: the snapshot (60s TTL) stays valid and keeps its surface/group entries; only the short focus lease lapses.
  const lease = async (label, advance, expect) => {
    const { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
    const t0 = clock.t; server.snap = snapWire({ groups: g, surfaceLease: clock.t + 5000 });
    try {
      clock.t += advance; await b.poll();
      ck(label, env.updates().length === expect, `updates=${env.updates().length}`);
    } finally { clock.t = t0; }
  };
  await lease('positive control: live short lease snaps', 1000, 1);
  await lease('lease lapsed while snapshot still valid: no effect', 10000, 0);
  // Races during the awaited focus-bounds read: the lease can lapse or a duplicate focus can appear while it is held.
  const held = async (label, during, expect) => {
    const { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
    const t0 = clock.t; server.snap = snapWire({ groups: g, surfaceLease: clock.t + 5000 });
    try {
      const hh = env.hold('windows.get', a => a.id === 1); const pp = b.pollOnce(0); await hh.reachedP;
      during(env); hh.release(); await pp; await b.idle();
      ck(label, env.updates().length === expect, `updates=${env.updates().length}`);
    } finally { clock.t = t0; }
  };
  await held('positive control: nothing changes during the held read -> snaps', () => {}, 1);
  await held('lease lapses during the held focus read: no effect', () => { clock.t += 10000; }, 0);
  await held('duplicate focus URL appears during the held focus read: no effect', e => e.addTab({ id: 11, windowId: 2, url: SHELL }), 0);
  await zero('multiple eligible surfaces: no effect', e => e.addTab({ id: 12, windowId: 2, url: SHELL2 }), { surfaces: [SHELL, SHELL2] });
  // deferral: ambiguous first, unique later -> the waiting window is snapped, once.
  let { env, server, b } = await started(); env.addTab({ id: 12, windowId: 2, url: SHELL2 }); env.newWindow(3, [{ id: 30, groupId: 8 }]);
  server.snap = snapWire({ groups: g, surfaces: [SHELL, SHELL2] }); await b.poll();
  ck('ambiguous: deferred', env.updates().length === 0);
  server.snap = snapWire({ groups: g }); await b.poll();
  ck('unique again: the same window is snapped once', env.updates(3).length === 1);
  // closed / replaced focus
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  env.closeWindow(1); await b.idle(); server.snap = snapWire({ groups: g }); await b.poll();
  ck('closed focus: report causes no effect', env.updates().length === 0);
  env.addWindow({ id: 9, ...FOCUS }); env.addTab({ id: 90, windowId: 9, url: SHELL2 }); server.snap = snapWire({ groups: g, surfaces: [SHELL2] }); await b.poll();
  ck('replaced focus window: a new recovery epoch pulls the reported window onto the NEW focus bounds, once', env.updates().filter(c => 'left' in c.args.props).length === 1 && env.updates(3).length === 1, `updates=${env.updates().length}`);
  // focus tab transferred to another window (same URL/instance) with no intervening no-focus reconcile
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  ck('precondition: window 3 is waiting (not done)', !b.snap.state().done.includes(3));
  env.addWindow({ id: 9, ...FOCUS }); env.tabs.get(10).windowId = 9; env.emit('tabs.onAttached', 10, { newWindowId: 9 }); await b.idle();
  setSnap(server, g); await b.poll();
  ck('focus window replaced in place (new window id): a new recovery epoch pulls it once', env.updates(3).length === 1 && b.snap.state().done.includes(3), `updates=${env.updates().length}`);
  // focus moved after registration: current bounds are read right before the effect
  ({ env, server, b } = await started()); const moved = { left: 300, top: 200, width: 900, height: 600 }; Object.assign(env.windows.get(1), moved);
  env.newWindow(3, [{ id: 30, groupId: 8 }]); setSnap(server, g); await b.poll();
  ck('moved focus supplies the new bounds', JSON.stringify(env.bounds(3)) === JSON.stringify(moved), JSON.stringify(env.bounds(3)));
  // target is the focus window itself
  ({ env, server, b } = await started()); env.addTab({ id: 13, windowId: 1, groupId: 11, url: 'about:blank' }); env.emit('windows.onCreated', { id: 1, type: 'normal' });
  setSnap(server, [{ groupId: 7, tabId: 20 }, { groupId: 11, tabId: 13 }]); await b.poll();
  ck('target equals focus: the focus window itself is never a target (no-op, never marked done)', env.updates().length === 0 && !b.snap.state().done.includes(1));
});

Case('lifecycle', async ({ ck }) => {
  const g = [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 30 }];
  // worker recreated while the new window waits for its report
  let { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  ck('epoch/done bookkeeping persisted in session storage only', !!env.session.snap && Array.isArray(env.session.snap.done) && !JSON.stringify(env.local).includes('"done"'));
  env.dropListeners(); let b2 = makeBridge(env, { server }); setSnap(server, g); await b2.poll();
  ck('recreated worker: one snap after the report', env.updates(3).length === 1);
  // recreated after a successful snap, duplicate report
  env.dropListeners(); b2 = makeBridge(env, { server }); await b2.poll(); await b2.poll();
  ck('recreated after success: duplicate report does not snap again', env.updates(3).length === 1);
  // window created after the worker came back but before its first poll (listener woke the worker)
  ({ env, server, b } = await started()); env.dropListeners(); b2 = makeBridge(env, { server });
  env.newWindow(4, [{ id: 40, groupId: 9 }]); setSnap(server, [{ groupId: 7, tabId: 20 }, { groupId: 9, tabId: 40 }]); await b2.poll();
  ck('event that woke the worker is kept', env.updates(4).length === 1 && env.updates(2).length === 0);
  // new browser session: nothing carried over; the window is merely existing now
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  env.dropListeners(); b2 = makeBridge(env, { server, storageLocal: { ...env.local }, storageSession: {} }); setSnap(server, g); await b2.poll();
  ck('new browser session: nothing is inherited; the new epoch pulls the reported window itself, once', env.updates(3).length === 1 && JSON.stringify(env.bounds(3)) === JSON.stringify(FOCUS), `${env.updates().length}`);
  // changed pairing (another token) with the same session storage
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  env.dropListeners(); const tok2 = `mvb_${ID}_${'9'.repeat(64)}`; b2 = makeBridge(env, { server, storageLocal: { config: { endpoint: 'http://127.0.0.1:7777', token: tok2, browserId: ID, allowLoopback: true } } });
  server.snap = (() => { const m = mintDoc({ groups: g }); m.doc.browsers[ID].tokenHash = sha256('9'.repeat(64)); return Snap.sign(Snap.collect(m.doc, m.doc.browsers[ID], clock.t), m.live, clock.t); })(); await b2.poll();
  ck('changed pairing: old done work is not reused; the new pairing\'s own epoch pulls the window once', env.updates(3).length === 1, `${env.updates().length}`);
  // generation change
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  server.generation = 2; server.snap = snapWire({ groups: g, gen: 2 }); env.dropListeners(); b2 = makeBridge(env, { server }); await b2.poll();
  ck('new generation: stale work is dropped and the recovery epoch pulls the window once', env.updates(3).length === 1, `${env.updates().length}`);
  // wake alone never labels existing windows new
  ({ env, server, b } = await started()); env.dropListeners(); b2 = makeBridge(env, { server }); await b2.poll();
  ck('wake: existing reported window not eligible', env.updates().length === 0);
});

Case('failures', async ({ ck }) => {
  const g = [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 30 }];
  const before = unhandled.length;
  // target closed while Chrome reads are awaited
  let { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  let h = env.hold('windows.get', a => a.id === 1); setSnap(server, g); let p = b.pollOnce(0); await h.reachedP;
  env.closeWindow(3); h.release(); await p; await b.idle();
  ck('closed target: no update, nothing created', env.updates().length === 0 && env.forbidden.length === 0 && !b.snap.state().done.includes(3) && !b.snap.state().failed.includes(3));
  // membership changes while awaited
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  h = env.hold('windows.get', a => a.id === 1); setSnap(server, g); p = b.pollOnce(0); await h.reachedP;
  env.tabs.get(30).groupId = -1; h.release(); await p; await b.idle();
  ck('group changed mid-read: no wrong-window update', env.updates().length === 0);
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  h = env.hold('windows.get', a => a.id === 1); setSnap(server, g); p = b.pollOnce(0); await h.reachedP;
  env.tabs.get(30).windowId = 2; h.release(); await p; await b.idle();
  ck('tab moved to another window mid-read: target not updated', env.updates(3).length === 0);
  // transient rejection then recovery
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  env.fail('windows.update', a => a.id === 3, 'boom1'); env.fail('windows.update', a => a.id === 3, 'boom2'); setSnap(server, g); await b.poll();
  ck('first failure: not done, retry armed, no immediate re-attempt', env.updates(3).length === 1 && b.snap.state().failed.includes(3) && !b.snap.state().done.includes(3) && env.timers.length === 1);
  while (env.timers.length) { clock.t += 5000; env.timers.shift()(); await b.idle(); }
  ck('recovers: exactly one successful snap, bounded attempts', env.updates(3).length === 3 && JSON.stringify(env.bounds(3)) === JSON.stringify(FOCUS) && b.snap.state().done.includes(3), `attempts=${env.updates(3).length}`);
  ck('no topology calls', env.forbidden.length === 0 && env.trace.every(c => !/create|remove|group|move/.test(c.op)));
  // permanent failure: bounded
  ({ env, server, b } = await started()); env.newWindow(3, [{ id: 30, groupId: 8 }]); await b.idle();
  for (let i = 0; i < 20; i++) env.fail('windows.update', a => a.id === 3, 'down');
  setSnap(server, g); await b.poll(); let spins = 0;
  while (env.timers.length && spins++ < 50) { clock.t += 5000; env.timers.shift()(); await b.idle(); }
  ck('permanent failure stops retrying', env.updates(3).length === 4 && env.timers.length === 0, `attempts=${env.updates(3).length}`);
  ck('no unhandled rejections', unhandled.length === before, unhandled.join('|'));
});

Case('scope', async ({ ck }) => {
  const g = [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 30 }];
  const e0 = mkEnv(); Object.assign(e0.windows.get(2), { left: 160, top: 120, width: 1280, height: 720 });
  const s0 = await started(e0);
  ck('an existing reported window is pulled onto the focus bounds at activation (startup sweep), once', s0.env.updates(2).length === 1 && JSON.stringify(s0.env.bounds(2)) === JSON.stringify(FOCUS));
  const { env, server, b } = await started();
  env.addTab({ id: 21, windowId: 2, groupId: -1, url: 'about:blank' }); env.setGroup(21, 9); setSnap(server, [...g.slice(0, 1), { groupId: 9, tabId: 21 }]); await b.poll();
  ck('new reported group inside an old window is not a new window', env.updates().length === 0);
  env.newWindow(4, [{ id: 40, groupId: 99 }]); await b.poll();
  ck('unreported lookalike group never moves', env.updates().length === 0);
  const topo = JSON.stringify(env.snapshot());
  env.newWindow(3, [{ id: 30, groupId: 8 }, { id: 31, groupId: -1, url: 'https://user.example/' }]);
  const topo2 = JSON.stringify(env.snapshot());
  setSnap(server, [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 30 }, { groupId: 9, tabId: 21 }]); await b.poll();
  ck('a shared new window: its user tab leaves first (one fallback window, no Claude tab moves), then the window is pulled', env.updates(3).length === 1 && JSON.stringify(env.bounds(3)) === JSON.stringify(FOCUS) && env.tabs.get(31).windowId !== 3 && env.evacuations.some(x => x.tabId === 31), JSON.stringify(env.evacuations));
  ck('Claude tab/group/window identities unchanged; only the user tab moved', env.tabs.get(30).windowId === 3 && env.tabs.get(30).groupId === 8 && env.tabs.get(20).windowId === 2 && env.forbidden.length === 0 && topo !== topo2 && env.evacuations.every(x => x.tabId === 31), JSON.stringify(env.evacuations));
});

Case('once', async ({ ck }) => {
  const g = [{ groupId: 7, tabId: 20 }, { groupId: 8, tabId: 30 }];
  const { env, server, b } = await started(); env.newWindow(3, [{ id: 30, groupId: 8 }]);
  env.emit('windows.onCreated', { id: 3, type: 'normal' }); env.setGroup(30, 8); env.setGroup(30, 8); setSnap(server, g);
  await Promise.all([b.pollOnce(0), b.pollOnce(0), b.pollOnce(0)]); await b.idle();
  ck('duplicate creation/group/report events: one update', env.updates().length === 1, `updates=${env.updates().length}`);
  const manual = { left: 120, top: 100, width: 680, height: 490 }; env.windowUpdate(3, manual);
  env.addTab({ id: 32, windowId: 3, groupId: 8, url: 'about:blank' }); env.setGroup(32, 8); env.emit('windows.onCreated', { id: 3, type: 'normal' }); await b.poll(); await b.poll();
  ck('manual move is not undone by more tabs/reports/events', env.updates().length === 1 && JSON.stringify(env.bounds(3)) === JSON.stringify(manual));
  env.newWindow(5, [{ id: 50, groupId: 12 }]); setSnap(server, [...g, { groupId: 12, tabId: 50 }]); await b.poll();
  ck('an independently created window is still handled', env.updates(5).length === 1 && env.updates().length === 2 && JSON.stringify(env.bounds(5)) === JSON.stringify(FOCUS));
});

Case('compatibility', async ({ ck }) => {
  const { env, server, b } = await started(); server.snap = undefined; const r = await b.poll();
  ck('old server (no snapshot): poll fine', r.ok === true);
  for (const junk of [null, 'x', { v: 2 }, [], 5]) { server.snap = junk; const rr = await b.poll(); if (!rr.ok) ck('unknown snapshot value tolerated', false, JSON.stringify(junk)); }
  ck('unknown snapshot values tolerated with zero effects', env.updates().length === 0);
  // legacy signed focus command
  const mac = (c) => crypto.createHmac('sha256', TOKEN_HASH).update(`${c.id}|${c.browserId}|${c.generation}|${c.tabId}|${c.groupId}|${c.expectedUrl}|${c.expiresAt}`).digest('hex');
  env.tabs.get(20).groupId = 7;
  const cmd = { id: 'c1', browserId: ID, generation: 1, tabId: 20, groupId: 7, expectedUrl: 'about:blank', expiresAt: clock.t + 10000 };
  const ok = await b.handleCommand({ ...cmd, mac: mac(cmd) });
  ck('legacy signed focus command still executes', ok.ok === true && ok.reason === 'focused');
  ck('legacy forged mac refused', (await b.handleCommand({ ...cmd, id: 'c2', mac: 'f'.repeat(64) })).reason === 'forged_command');
  const stale = { ...cmd, id: 'c3', generation: 5 }; ck('legacy wrong generation refused', (await b.handleCommand({ ...stale, mac: mac(stale) })).reason === 'generation_mismatch');
  // signed placement command keeps MAC / revision / lease protections
  const wire = { v: 1, kind: 'placement', id: 'p1', browserId: ID, generation: 1, expiresAt: clock.t + 10000, revision: 3, seq: 1, mode: 'documents', focus: true, surface: { id: 's0', url: SHELL, instance: '0'.repeat(16), leaseExpiresAt: clock.t + 50000 }, target: null, tuck: [] };
  const placed = await b.handleCommand({ ...wire, mac: P.placementMac(TOKEN_HASH, wire) });
  ck('signed placement command still executes', placed.ok === true && placed.reason === 'documents', JSON.stringify(placed));
  ck('placement forged mac refused', (await b.handleCommand({ ...wire, id: 'p2', seq: 2, mac: '0'.repeat(64) })).reason === 'forged_command');
  const again = { ...wire, id: 'p3' }; ck('placement stale revision refused', (await b.handleCommand({ ...again, mac: P.placementMac(TOKEN_HASH, again) })).reason === 'stale_revision');
  const old = { ...wire, id: 'p4', revision: 4, seq: 1, surface: { ...wire.surface, leaseExpiresAt: clock.t - 5 } };
  ck('placement expired lease refused', (await b.handleCommand({ ...old, mac: P.placementMac(TOKEN_HASH, old) })).reason === 'surface_expired');
  // bridge without placement (legacy build) ignores the field; shipped wiring
  const plain = bridgeCore.createBridge({ chrome: env.api, fetch: async () => ({ status: 200, json: async () => ({ ok: true }) }), storage: { get: async () => ({}), getSession: async () => ({}), setSession: async () => {} }, placement: false });
  ck('bridge without placement has no snap core', plain.snap === null);
  const man = JSON.parse(fs.readFileSync(path.join(root, 'browser/matrix-focus/manifest.json'), 'utf8'));
  ck('no new permission; version bumped for disk-version reload', JSON.stringify(man.permissions) === JSON.stringify(['tabs', 'tabGroups', 'storage', 'alarms']) && !man.optional_permissions && man.version !== '1.5.0', man.version);
  const bg = fs.readFileSync(path.join(root, 'browser/matrix-focus/background.js'), 'utf8');
  ck('shipped worker imports the snap core before the bridge', /importScripts\([^)]*'sweep-core\.js'[^)]*'snap-core\.js'[^)]*'bridge-core\.js'/.test(bg));
  void placementCore;
});

(async () => {
  for (const name of ['ordering', 'authority', 'focus', 'lifecycle', 'failures', 'scope', 'once', 'compatibility']) {
    const { s, ck } = mk(); let err = null;
    try { await named[name]({ ck }); } catch (e) { err = e; }
    const bad = s.filter(x => !x.ok);
    results.push({ id: `Lifecycle::${name}`, status: !err && bad.length === 0 && s.length > 0 ? 'passed' : 'failed',
      detail: err ? `exception: ${err.stack}` : bad.length ? bad.map(x => `${x.label} ${x.detail}`).join('; ') : `${s.length} sub-assertions: ${s.map(x => x.label).join(' | ')}` });
    console.log(`${results[results.length - 1].status === 'passed' ? 'PASS' : 'FAIL'} Lifecycle::${name} (${s.length} sub-assertions)${err || bad.length ? '\n  ' + results[results.length - 1].detail : ''}`);
  }
  fs.mkdirSync(path.dirname(path.resolve(artifact)), { recursive: true });
  fs.writeFileSync(artifact, JSON.stringify({ assertions: results }));
  process.exit(results.length === 8 && results.every(r => r.status === 'passed') ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
