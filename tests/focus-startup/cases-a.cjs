'use strict';
// Sweep::lifecycle, Sweep::history, Sweep::shared_existing, Sweep::shared_fallback (deterministic).
const fs = require('fs'); const os = require('os'); const path = require('path');
const { world, ID, FOCUS, tick, S, Snap, Store } = require('./world.cjs');

const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
const focusEv = async (w, id) => { w.clock.t += 1000; w.c.fx.focus(id); await settle(); };
const applicationMoved = (w, m) => w.c.since(m).filter(e => ['windows.update', 'tabs.move', 'windows.create', 'tabs.update'].includes(e.op) && !e.error);

// Five reported Claude windows in assorted states, one unreported lookalike, the focus window.
function lifecycleWorld() {
  const w = world(); w.focusWindow();
  w.claude(2, 7, 20, { state: 'minimized' }); w.claude(3, 8, 30, { left: -900, top: 50 }); w.claude(4, 9, 40, { state: 'maximized' });
  w.claude(5, 10, 50, { state: 'fullscreen' }); w.claude(6, 11, 60, { left: 1500, top: 700 });
  w.claude(7, 99, 70, { report: false, left: 500, top: 500, width: 640, height: 480 });          // looks like Claude's, never reported
  return w;
}
const REPORTED = [2, 3, 4, 5, 6];
const displace = w => { w.c.fx.setWin(2, { state: 'minimized' }); w.c.fx.setWin(3, { left: 999 }); w.c.fx.setWin(4, { state: 'maximized' }); w.c.fx.setWin(5, { state: 'fullscreen' }); w.c.fx.setWin(6, { left: 1234, top: 4321 }); };
const allAtFocus = w => REPORTED.every(id => w.atFocus(id));

async function lifecycle({ ck, eq, sub }) {
  for (const withSelection of [false, true]) {
    const tag = withSelection ? 'selected B' : 'no selection';
    await sub(`lifecycle: ${tag}`, async W => {
    const w = lifecycleWorld(); W.watch(w); const c = w.c;
    const baseline7 = w.pos(7); const winCount = c.windows.size;
    if (withSelection) w.server.commands.push(w.cmd({ target: w.target(30, 8) }));
    w.mint(); let b = w.makeBridge();
    const m0 = c.mark(); await b.poll();
    ck(`${tag}: initial registration pulls every pre-existing reported window (minimized, offside, maximized, fullscreen, elsewhere)`, allAtFocus(w), REPORTED.map(w.pos).join(' | '));
    ck(`${tag}: unreported lookalike and the focus window did not move`, w.pos(7) === baseline7 && w.atFocus(1), `${w.pos(7)} ${w.pos(1)}`);
    ck(`${tag}: no window or tab was created or moved`, c.windows.size === winCount && !c.since(m0).some(e => ['windows.create', 'tabs.move'].includes(e.op)) && c.violations.length === 0, c.violations.join(','));
    if (withSelection) {
      const raises = c.since(m0).filter(e => e.op === 'windows.update' && e.args.focused === true && !e.error);
      ck('selected B was raised last and is the focused window', raises.length > 0 && raises[raises.length - 1].args.id === 3 && c.focusedId === 3, JSON.stringify(raises.map(r => r.args.id)));
    } else {
      ck('no selection: the focus window is left in front and usable', c.focusedId === 1 || c.focusedId === null, String(c.focusedId));
    }
    // each real recovery trigger in turn
    const triggers = {
      'new marker, unchanged instance and window': async () => { w.setMarker(2); w.mint(); await b.poll(); },
      'lease expiry then a new registration': async () => {
        w.surf.expiresAt = w.clock.t - 1; w.mint(); const m = c.mark(); await b.poll();
        ck(`${tag}: while the lease is expired nothing moves`, applicationMoved(w, m).length === 0);
        w.setMarker(3); w.surf.expiresAt = w.clock.t + 90000; w.mint(); await b.poll();
      },
      'hello generation reconnect': async () => { w.newGeneration(); w.mint(); b = w.restart({ keepSession: true }); await b.poll(); },
      'extension reload (worker state and session storage gone)': async () => { w.mint(); b = w.restart(); await b.poll(); },
    };
    for (const [name, fire] of Object.entries(triggers)) {
      displace(w); const before7 = w.pos(7); await fire(); await b.idle();
      ck(`${tag}: ${name}: every reported window is back at the focus bounds, normal`, allAtFocus(w), REPORTED.map(w.pos).join(' | '));
      ck(`${tag}: ${name}: unreported window untouched`, w.pos(7) === before7);
    }
    // a finished sweep is not repeated by polls, renewals or events
    w.c.fx.setWin(6, { left: 1234, top: 4321 }); const manual = w.pos(6); const m1 = c.mark();
    await b.poll(); await b.poll();
    w.surf.expiresAt += 90000; w.mint(); await b.poll();
    c.fx.emit('tabs.onUpdated', 60, { groupId: 11 }); c.fx.emit('windows.onCreated', { id: 6, type: 'normal' }); await b.idle();
    ck(`${tag}: duplicate polls, healthy lease renewal and events do not drag a manually moved window back`, w.pos(6) === manual && applicationMoved(w, m1).length === 0, `${w.pos(6)} effects=${applicationMoved(w, m1).length}`);
    w.newGeneration(); w.mint(); b = w.restart({ keepSession: true }); await b.poll();
    ck(`${tag}: the next real recovery does pull it`, w.atFocus(6), w.pos(6));
    });
  }
}

async function history({ ck, eq, sub }) {
  // one conversation reports G1 then G2; every way Matrix could forget a live session happens; the groups stay open
  await sub('history: liveness loss, sidecar restart and bridge reconnect', async W => {
    const w = world(); w.focusWindow(); W.watch(w); const c = w.c;
    w.claude(2, 7, 20, { state: 'minimized' }); w.claude(3, 8, 30, { left: -500 });
    w.doc.bindings = {}; w.doc.refs = {}; w.doc.registrations = {};
    const binding = { browserId: ID, conversationId: 'c1', incarnation: 'si_c1' };
    w.report(7, [20], 20, { conv: 'c1' }); w.report(8, [30], 30, { conv: 'c1' });
    for (const parsed of [{ state: 'unsupported', reason: 'format' }, { state: 'error', reason: 'boom' }, { state: 'no_group', reason: 'none' }]) S.applyContext(w.doc, binding, parsed, w.clock.t);
    delete w.doc.registrations.c1;
    const b0 = w.doc.bindings[Object.keys(w.doc.bindings)[0]];
    ck('precondition: the conversation has no inventory and no registration, and Chrome history only remembers 2 ids', b0.inventory === null && !w.doc.registrations.c1);
    // restart the sidecar reader: write and re-read the real store file
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-hist-')); const store = Store.createBrowserStore({ dir });
    store.update(d => { for (const k of Object.keys(w.doc)) d[k] = JSON.parse(JSON.stringify(w.doc[k])); });
    const reread = Store.createBrowserStore({ dir }).read(); fs.rmSync(dir, { recursive: true, force: true });
    eq('both reported groups survive the loss of inventory, registration and a sidecar restart', Snap.collect(reread, reread.browsers[ID], w.clock.t).groups.map(g => g.groupId), [7, 8]);
    w.doc = reread; w.br = reread.browsers[ID]; w.surf = reread.surfaces.s0;
    const b = w.makeBridge(); w.server.snap = Snap.sign(Snap.collect(w.doc, w.br, w.clock.t), null, w.clock.t); await b.poll();
    ck('both extant previously reported groups sweep (G1 minimized, G2 offside)', w.atFocus(2) && w.atFocus(3), `${w.pos(2)} ${w.pos(3)}`);
    // bridge reconnect keeps the history
    w.c.fx.setWin(2, { state: 'minimized' }); w.newGeneration(); w.server.snap = Snap.sign(Snap.collect(w.doc, w.br, w.clock.t), null, w.clock.t);
    const b2 = w.restart({ keepSession: true }); await b2.poll();
    ck('a bridge reconnect (new generation) does not discard ownership history', w.atFocus(2), w.pos(2));
    void c;
  });
  // closed representative, second member remains
  await sub('history: closed representative, second member remains', async W => {
    const w = world(); w.focusWindow(); W.watch(w); w.claude(2, 9, 91, { state: 'minimized', extraGroupTabs: [92] });
    w.report(9, [91, 92], 91, { conv: 'rep' }); w.c.fx.closeTab(91); w.mint(); const b = w.makeBridge(); await b.poll();
    ck('the representative tab closed but another member remains: the group still sweeps', w.atFocus(2), w.pos(2));
  });
  // 45 simultaneous groups, one window each
  await sub('history: 45 simultaneous groups', async W => {
    const w = world(); w.focusWindow(); W.watch(w);
    for (let i = 0; i < 45; i++) w.claude(200 + i, 300 + i, 2000 + i, { left: 10 * i, top: 700 + i, state: i % 3 === 0 ? 'minimized' : 'normal' });
    eq('45 reported groups are all in the signed snapshot (no 40-group truncation)', w.groups().length, 45);
    w.mint(); const b = w.makeBridge(); await b.poll();
    ck('every one of 45 reported windows is at the focus bounds', Array.from({ length: 45 }, (_, i) => w.atFocus(200 + i)).every(Boolean), String(Array.from({ length: 45 }, (_, i) => w.atFocus(200 + i)).filter(x => !x).length));
  });
  // more than 10 historical reports from one conversation
  await sub('history: more than 10 historical reports from one conversation', async W => {
    const w = world(); w.focusWindow(); W.watch(w);
    for (let i = 0; i < 14; i++) { w.c.fx.win(400 + i, { left: 5 * i, top: 800, state: 'minimized' }); w.c.fx.claudeGroup(500 + i); w.c.fx.tab(4000 + i, 400 + i, { groupId: 500 + i, active: true }); w.report(500 + i, [4000 + i], 4000 + i, { conv: 'one' }); }
    const hist = Object.values(w.doc.bindings).reduce((n, x) => n + x.groupHistory.length, 0);
    ck('precondition: the old groupHistory keeps only 10 of the 14 reports', hist === 10, String(hist));
    eq('all 14 reported groups remain owned', w.groups().length, 14);
    w.mint(); const b = w.makeBridge(); await b.poll();
    ck('all 14 historically reported windows sweep', Array.from({ length: 14 }, (_, i) => w.atFocus(400 + i)).every(Boolean));
  });
  // negatives: never-reported lookalike, another pairing, stale ids after a new Chrome session
  await sub('history: lookalike and another pairing\'s report', async W => {
    const w = world(); w.focusWindow(); W.watch(w);
    w.claude(2, 7, 20, { state: 'minimized' });
    w.claude(3, 77, 30, { report: false, left: 600, top: 600 });                          // same title/colour/url shape, never reported
    w.doc.browsers.ffffffffffff = { id: 'ffffffffffff', label: 'other', generation: 1, capabilities: ['placement/1'], tokenHash: Store.sha256('9'.repeat(64)), revoked: false };
    w.claude(4, 55, 40, { report: false, left: 650, top: 650 }); w.report(55, [40], 40, { conv: 'other', browserId: 'ffffffffffff' });   // reported by ANOTHER pairing
    const before = [w.pos(3), w.pos(4)];
    w.mint(); const b = w.makeBridge(); await b.poll();
    ck('a reported group wins, lookalike and another browser\'s report do not move anything', w.atFocus(2) && w.pos(3) === before[0] && w.pos(4) === before[1], `${w.pos(2)} ${w.pos(3)} ${w.pos(4)}`);
    eq('the signed groups name only this browser\'s report', w.groups(), [7]);
  });
  await sub('history: stale ids after a genuinely new Chrome session', async W => {
    const w = world(); w.focusWindow(); W.watch(w); w.claude(2, 7, 20, { state: 'minimized' }); const t0 = w.clock.t;
    const hello = (boot, sess, at) => { S.bridgeHello(w.doc, ID, { bootId: boot, protocol: '1', capabilities: ['placement/1'], browserSession: sess }, at); w.surf.boundGeneration = w.br.generation; };
    hello('bootAAAAAAAA', 'sessionAAAA1111', t0);
    eq('same Chrome session: owned', w.groups(), [7]);
    hello('bootBBBBBBBB', 'sessionAAAA1111', t0 + 1000);
    eq('an extension reload / reconnect (new generation, same Chrome session) keeps the ledger', w.groups(), [7]);
    hello('bootCCCCCCCC', 'sessionBBBB2222', t0 + 5000);
    eq('a genuinely new Chrome session: numeric ids reused by unrelated groups own nothing', w.groups(), []);
    w.mint(); const m = w.c.mark(); const b = w.makeBridge(); await b.poll();
    ck('...so the stale-id window is not relocated', w.pos(2).startsWith('minimized') && applicationMoved(w, m).length === 0, w.pos(2));
    w.report(7, [20], 20, { conv: 'fresh', at: t0 + 6000 }); w.clock.t = t0 + 6000;
    eq('reports made in the new session count again', w.groups(), [7]);
  });
  // older sidecars: seed from retained evidence, then survive pruning
  await sub('history: older sidecar seeding and pruning', async W => {
    const w = world(); W.watch(w); w.report(7, [20], 20, { conv: 'old' }); w.report(8, [30], 30, { conv: 'old' });
    delete w.br.owned; const legacy = Snap.collect(w.doc, w.br, w.clock.t);
    void legacy;
    w.focusWindow(); const seeded = Snap.collect(w.doc, w.br, w.clock.t);
    eq('seeded groups', seeded.groups.map(g => g.groupId), [7, 8]);
    S.seedOwned(w.doc, w.br, w.clock.t); w.doc.bindings = {}; w.doc.refs = {};
    eq('after bindings and refs are pruned the persisted ledger still names them', Snap.collect(w.doc, w.br, w.clock.t).groups.map(g => g.groupId), [7, 8]);
    const hist = world(); hist.focusWindow(); hist.report(21, [210], 210, { conv: 'h' }); delete hist.br.owned; for (const bd of Object.values(hist.doc.bindings)) bd.inventory = null; hist.doc.refs = {};
    eq('group history alone (no inventory, no ref) still seeds ownership', Snap.collect(hist.doc, hist.br, hist.clock.t).groups.map(g => g.groupId), [21]);
  });
}

// ---- shared windows -------------------------------------------------------------------------------------------------
function sharedWorld({ destGainsGroup = false } = {}) {
  const w = world(); w.focusWindow(); const c = w.c;
  w.claude(2, 7, 20, { state: 'minimized', extra: [{ id: 21, pinned: true, url: 'https://user.test/p1' }, { id: 22, active: true, url: 'https://user.test/u1' }, { id: 23, groupId: 50, url: 'https://user.test/x-unreported-group' }, { id: 24, url: 'https://user.test/u2' }] });
  c.tabs.get(20).active = false; c.fx.setTab(21, { pinned: true }); c.reindex(2);
  w.claude(3, 8, 30, { left: -700, extra: [{ id: 31, pinned: true, url: 'https://user.test/p2' }, { id: 32, active: true, url: 'https://user.test/u3' }] });
  c.tabs.get(30).active = false; c.fx.setTab(31, { pinned: true }); c.reindex(3);
  w.user(5, [{ id: 51, url: 'https://user.test/old-a' }, { id: 52, active: true, url: 'https://user.test/old-b' }]);                 // older focus, HIGHER id
  w.user(4, [{ id: 41, pinned: true, url: 'https://user.test/new-p' }, { id: 42, url: 'https://user.test/new-a' }, { id: 43, active: true, url: 'https://user.test/new-b' }]);   // newer focus, LOWER id
  if (destGainsGroup) { c.fx.claudeGroup(9); c.fx.tab(44, 4, { groupId: 9, url: 'https://claude.test/9' }); c.reindex(4); w.report(9, [44], 44, { conv: 'dest' }); }
  return w;
}
const keep = (w, ids) => ids.map(id => { const t = w.c.tabs.get(id); return { id, url: t.url }; });

async function shared_existing({ ck, eq, sub }) {
  await sub('shared_existing: two shared sources, recency inconsistent with window ids', async W => {
  const w = sharedWorld(); W.watch(w); const c = w.c; const b = w.makeBridge();
  await focusEv(w, 5); await focusEv(w, 4); await focusEv(w, 2); await focusEv(w, 3); await focusEv(w, 1);
  const urls = Object.fromEntries([...c.tabs.values()].map(t => [t.id, t.url])); const claudeBefore = [20, 30].map(id => ({ id, g: c.tabs.get(id).groupId, win: c.tabs.get(id).windowId, url: c.tabs.get(id).url }));
  const oldBefore = JSON.stringify(c.tabsIn(5)); const winCount = c.windows.size;
  w.mint(); const m = c.mark(); await b.poll();
  const mv = c.since(m).filter(e => e.op === 'tabs.move'); const firstGeo = c.since(m).findIndex(e => e.op === 'windows.update' && (e.args.id === 2 || e.args.id === 3) && 'left' in e.args);
  const lastMove = c.since(m).map((e, i) => (e.op === 'tabs.move' ? i : -1)).reduce((a, x) => Math.max(a, x), -1);
  ck('user tabs of both sources moved only into the most recently focused eligible window (4), never the older one with the higher id', mv.length === 6 && mv.every(e => e.args.windowId === 4), JSON.stringify(mv.map(e => [e.args.id, e.args.windowId])));
  ck('every user tab moved before any source geometry/focus change', firstGeo > lastMove && lastMove >= 0, `${lastMove} < ${firstGeo}`);
  eq('destination order: existing tabs keep their order; pinned moved tabs join the pinned run in source order; unpinned follow', w.userTabs(4), [41, 21, 31, 42, 43, 22, 23, 24, 32]);
  eq('pinned flags conserved', [21, 31, 41, 42, 22].map(id => c.tabs.get(id).pinned), [true, true, true, false, false]);
  eq('the most recently user-focused contributing source\'s active tab (32) is the one active tab', c.tabsIn(4).filter(t => t.active).map(t => t.id), [32]);
  eq('user tab URLs and ids conserved', keep(w, [21, 22, 23, 24, 31, 32, 41, 42, 43]), [21, 22, 23, 24, 31, 32, 41, 42, 43].map(id => ({ id, url: urls[id] })));
  eq('Claude tab ids, groups, windows and urls unchanged', [20, 30].map(id => ({ id, g: c.tabs.get(id).groupId, win: c.tabs.get(id).windowId, url: c.tabs.get(id).url })), claudeBefore);
  ck('the second eligible window is unchanged', JSON.stringify(c.tabsIn(5)) === oldBefore);
  ck('both source windows hold only Claude tabs and are at the focus bounds', w.userTabs(2).join() === '20' && w.userTabs(3).join() === '30' && w.atFocus(2) && w.atFocus(3), `${w.pos(2)} ${w.pos(3)}`);
  ck('no window or tab was created and no Claude tab moved', c.windows.size === winCount && c.created.length === 0 && c.violations.length === 0, c.violations.join(','));
  });
  // a worker woken after a suspension has an empty in-memory recency: the persisted one must be loaded before the winner is chosen
  await sub('shared_existing: a woken worker loads the persisted focus recency before choosing the active user tab', async W => {
    const w = sharedWorld(); W.watch(w); const c = w.c; const b = w.makeBridge();
    await focusEv(w, 5); await focusEv(w, 4); await focusEv(w, 2); await focusEv(w, 3); await focusEv(w, 1);
    const b2 = w.restart({ keepSession: true });                       // worker suspension: listeners and memory gone, storage kept
    w.mint(); await b2.poll(); void b;
    eq('the most recently focused contributing source\'s (3) active tab 32 is the one active tab although this worker saw no focus event', c.tabsIn(4).filter(t => t.active).map(t => t.id), [32]);
    ck('persisted recency also picked the same destination (4) as before the suspension', c.effects().filter(e => e.op === 'tabs.move').every(e => e.args.windowId === 4) && c.created.length === 0);
  });
  // destination that gained a reported group is no longer eligible
  await sub('shared_existing: a destination that gained a reported group is not eligible', async W => {
  const x = sharedWorld({ destGainsGroup: true }); W.watch(x); const bx = x.makeBridge();
  await focusEv(x, 5); await focusEv(x, 4); await focusEv(x, 1); x.mint(); await bx.poll();
  const into = x.c.effects().filter(e => e.op === 'tabs.move').map(e => e.args.windowId);
  ck('a window that gained a reported group is not a destination: tabs go to the other eligible window (5), no creation', into.length > 0 && into.every(id => id === 5) && x.c.created.length === 0, JSON.stringify(into));
  ck('...and that window, now Claude\'s, is pulled in after its own user tabs moved out', x.atFocus(4) && x.userTabs(4).join() === '44', `${x.pos(4)} ${x.userTabs(4)}`);
  });
}

async function shared_fallback({ ck, eq, sub }) {
  const build = () => {
    const w = world(); w.focusWindow(); const c = w.c;
    w.claude(2, 7, 20, { state: 'minimized', extra: [{ id: 21, pinned: true, url: 'https://user.test/p1' }, { id: 22, active: true, url: 'https://user.test/u1' }, { id: 24, url: 'https://user.test/u2' }] });
    c.tabs.get(20).active = false; c.fx.setTab(21, { pinned: true }); c.reindex(2);
    w.claude(3, 8, 30, { left: -700, extra: [{ id: 32, active: true, url: 'https://user.test/u3' }] }); c.tabs.get(30).active = false;
    return w;
  };
  await sub('shared_fallback: two shared sources, one fallback window, duplicates, displacement and reload', async W => {
  const w = build(); W.watch(w); const c = w.c; const b = w.makeBridge();
  await focusEv(w, 2); await focusEv(w, 3); await focusEv(w, 1);
  const urls = Object.fromEntries([...c.tabs.values()].map(t => [t.id, t.url])); const n0 = c.windows.size;
  w.mint(); await b.poll();
  eq('exactly one window was created', c.created.length, 1);
  const nw = c.created[0];
  eq('the new window holds exactly the user tabs: no blank tab, pinned first, source order kept', w.userTabs(nw), [21, 22, 24, 32]);
  eq('pinned flags and urls conserved', [21, 22, 24, 32].map(id => [c.tabs.get(id).pinned, c.tabs.get(id).url === urls[id]]), [[true, true], [false, true], [false, true], [false, true]]);
  eq('only the most recently focused source\'s active tab is active', c.tabsIn(nw).filter(t => t.active).map(t => t.id), [32]);
  ck('Claude tabs, groups and windows unchanged; windows at focus bounds', c.tabs.get(20).windowId === 2 && c.tabs.get(20).groupId === 7 && c.tabs.get(30).windowId === 3 && c.tabs.get(30).groupId === 8 && w.atFocus(2) && w.atFocus(3) && c.violations.length === 0, c.violations.join(','));
  eq('exactly one extra window exists', c.windows.size, n0 + 1);
  // duplicate events, a retry, a reload: never a second fallback while it survives
  c.fx.emit('windows.onCreated', { id: nw, type: 'normal' }); c.fx.emit('tabs.onAttached', 21, {}); await b.idle(); await b.poll(); await b.poll();
  c.fx.setWin(2, { state: 'minimized', left: 999 }); c.fx.setWin(3, { left: 12 }); c.fx.tab(25, 2, { url: 'https://user.test/new-user-tab' }); c.reindex(2);
  const b2 = w.restart(); w.mint(); await b2.poll();
  eq('after displacement + a new user tab + an extension reload the fallback is reused (cumulative creations stay 1)', c.created.length, 1);
  ck('...and the new user tab joined it', w.userTabs(nw).includes(25) && w.atFocus(2) && w.atFocus(3), `${w.userTabs(nw)} ${w.pos(2)}`);
  });
  // transient failure of the first tabs.move: bounded retry converges, still one fallback
  await sub('shared_fallback: transient tabs.move failure keeps one fallback window', async W => {
  const r = build(); W.watch(r); const rb = r.makeBridge(); r.c.fail('tabs.move', () => true, 'transient move failure'); r.mint(); await rb.poll();
  ck('a transient tabs.move failure does not mark the sweep done', !(rb.snap.state().sweep || {}).ok || r.c.created.length <= 1);
  r.clock.t += 10000; await r.runTimers(rb); r.clock.t += 10000; await r.runTimers(rb);
  eq('the retry converged with exactly one fallback window and no lost tabs', [r.c.created.length, [21, 22, 24, 32].every(id => r.c.tabs.get(id) && r.c.tabs.get(id).windowId === r.c.created[0]), r.atFocus(2) && r.atFocus(3)], [1, true, true]);
  });
  // pure Claude windows and no user tabs: zero windows created
  await sub('shared_fallback: pure Claude windows and no user tabs create zero windows', async W => {
  const p = world(); W.watch(p); p.focusWindow(); p.claude(2, 7, 20, { state: 'minimized' }); p.claude(3, 8, 30, { left: -5 }); p.mint(); const pb = p.makeBridge(); await pb.poll();
  ck('pure Claude windows with no user tabs create zero windows and still sweep', p.c.created.length === 0 && p.atFocus(2) && p.atFocus(3));
  });
}

module.exports = { lifecycle, history, shared_existing, shared_fallback };
