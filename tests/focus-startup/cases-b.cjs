'use strict';
// Sweep::selection_order, Sweep::safety_races, Sweep::authority_compat, Sweep::new_window (deterministic).
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const { world, ID, SECRET, FOCUS, SHELL, tick, S, Snap, P, Store, root, track } = require('./world.cjs');

const settle = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };
// Run until the application stops making Chrome calls (commands and sweeps may be in flight concurrently).
async function quiet(w, b) {
  let last = -1; let same = 0;
  for (let i = 0; i < 400 && same < 4; i++) { await settle(3); if (b) await b.idle(); const n = w.c.trace.length; same = n === last ? same + 1 : 0; last = n; }
}
const raises = (w, m) => w.c.since(m).filter(e => e.op === 'windows.update' && e.args.focused === true && !e.error).map(e => e.args.id);
const geo = (w, m, id) => w.c.since(m).filter(e => e.op === 'windows.update' && e.args.id === id && 'left' in e.args && !e.error);
const mutations = (w, m) => w.c.since(m).filter(e => ['windows.update', 'windows.create', 'tabs.move', 'tabs.update'].includes(e.op) && !e.error);
const threeClaude = () => {
  const w = world(); w.focusWindow();
  w.claude(2, 7, 20, { state: 'minimized' }); w.claude(3, 8, 30, { left: -900, extraGroupTabs: [31] }); w.claude(4, 9, 40, { state: 'maximized' });
  return w;
};

async function selection_order({ ck, eq, sub }) {
  // recovery and a concurrently delivered placement command
  await sub('selection_order: recovery and a concurrently delivered placement command', async W => {
    const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge();
    w.server.commands.push(w.cmd({ revision: 1, target: w.target(30, 8) })); w.mint(); const m = c.mark();
    await b.pollOnce(0, { settle: false }); await quiet(w, b);
    ck('selected B and background A/C (minimized/offside) all end normal at the exact focus bounds', w.atFocus(2) && w.atFocus(3) && w.atFocus(4), [2, 3, 4].map(w.pos).join(' | '));
    const r = raises(w, m);
    ck('B was raised last and is the focused window', r.length > 0 && r[r.length - 1] === 3 && c.focusedId === 3, JSON.stringify(r));
    ck('nothing was minimized, created, or moved', !c.since(m).some(e => e.op === 'windows.update' && e.args.state === 'minimized') && c.created.length === 0 && c.violations.length === 0, c.violations.join(','));
    // an explicit later documents view raises the shell but does not minimize or relocate the stack
    const md = c.mark(); w.server.commands.push(w.cmd({ revision: 2, seq: 1, mode: 'documents', focus: true, target: null })); await b.pollOnce(0); await quiet(w, b);
    ck('documents view: the shell is raised, no Claude window is minimized or repositioned', raises(w, md).includes(1) && !c.since(md).some(e => e.op === 'windows.update' && [2, 3, 4].includes(e.args.id) && ('left' in e.args || e.args.state)) && w.atFocus(2) && w.atFocus(3) && w.atFocus(4));
  });
  // a newer selection supersedes the older work at an awaited barrier
  await sub('selection_order: a newer selection supersedes older work at an awaited barrier', async W => {
    const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge();
    const hold = c.hold('windows.update', a => a.id === 2 && 'left' in a);
    w.server.commands.push(w.cmd({ revision: 1, target: w.target(30, 8) })); w.mint();
    await b.pollOnce(0, { settle: false }); await hold.reachedP; await settle();
    const mAcc = c.mark();
    const newer = b.handleCommand(w.cmd({ revision: 2, seq: 1, target: w.target(20, 7) }));
    await settle(); hold.release(); await newer; await quiet(w, b);
    const r = raises(w, mAcc);
    ck('after the newer selection (A) was accepted, the older one (B) had no effect', !r.includes(3) && geo(w, mAcc, 3).filter(e => e.args.id === 3).length <= 1, JSON.stringify(r));
    ck('A is the last raised, focused window; all three normal at focus bounds', r[r.length - 1] === 2 && c.focusedId === 2 && w.atFocus(2) && w.atFocus(3) && w.atFocus(4), `${JSON.stringify(r)} ${c.focusedId}`);
  });
  // no selection: everything sweeps and the shell stays usable
  await sub('selection_order: no selection still sweeps everything', async W => {
    const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge(); w.mint(); await b.poll();
    ck('no selection: all three windows sweep, the focus window is the one raised', w.atFocus(2) && w.atFocus(3) && w.atFocus(4) && c.focusedId === 1, String(c.focusedId));
  });
  // the selected group survives the closure of its representative tab (other members resolve it)
  await sub('selection_order: the selected group survives the closure of its representative tab', async W => {
    const w = threeClaude(); W.watch(w); const c = w.c; let b = w.makeBridge(); w.mint(); w.server.commands.push(w.cmd({ revision: 1, target: w.target(30, 8) })); await b.poll();
    c.fx.closeTab(30); c.fx.setWin(2, { state: 'minimized' }); c.fx.setWin(3, { left: 777 }); c.fx.setWin(4, { state: 'maximized' });
    w.newGeneration(); w.mint(); b = w.restart({ keepSession: true }); const m = c.mark(); await b.poll(); await quiet(w, b);
    const r = raises(w, m);
    ck('representative tab closed: the selected group (via member 31) is still resolved and raised last after recovery', r.length > 0 && r[r.length - 1] === 3 && w.atFocus(2) && w.atFocus(3) && w.atFocus(4), `${JSON.stringify(r)} ${[2, 3, 4].map(w.pos)}`);
  });
  // a shared selected window cannot move before its user tabs leave
  await sub('selection_order: a shared selected window cannot move before evacuation', async W => {
    const w = world(); w.focusWindow(); W.watch(w); const c = w.c;
    w.claude(3, 8, 30, { left: -900, extra: [{ id: 35, url: 'https://user.test/mine' }] }); w.user(5, [{ id: 51, active: true, url: 'https://user.test/other' }]);
    const b = w.makeBridge(); w.server.commands.push(w.cmd({ revision: 1, target: w.target(30, 8) })); w.mint(); const m = c.mark();
    await b.pollOnce(0, { settle: false }); await quiet(w, b);
    const t = c.since(m); const mv = t.findIndex(e => e.op === 'tabs.move'); const g = t.findIndex(e => e.op === 'windows.update' && e.args.id === 3 && 'left' in e.args);
    ck('the user tab moved out before the selected shared window was moved or focused', mv >= 0 && g > mv && c.tabs.get(35).windowId === 5 && w.atFocus(3), `move@${mv} geo@${g}`);
    // and when no ownership list is known, a shared selected window is refused, not moved whole
    const x = world(); W.watch(x, 'no-snapshot world'); x.focusWindow(); x.claude(3, 8, 30, { left: -900, extra: [{ id: 35, url: 'https://user.test/mine' }] }); x.user(5, [{ id: 51, url: 'https://user.test/o' }]);
    const xb = x.makeBridge(); await xb.hello(); const mx = x.c.mark();
    const res = await xb.handleCommand(x.cmd({ revision: 1, target: x.target(30, 8) }));
    ck('with no signed ownership snapshot, placing a shared window is refused (window_shared) with no tab or geometry effect', res.ok === false && res.reason === 'window_shared' && mutations(x, mx).filter(e => e.op !== 'tabs.update').length === 0, JSON.stringify(res));
  });
}

const sharedPair = () => {
  const w = world(); w.focusWindow(); const c = w.c;
  w.claude(2, 7, 20, { state: 'minimized', extra: [{ id: 21, pinned: true, url: 'https://user.test/p1' }, { id: 22, active: true, url: 'https://user.test/u1' }, { id: 24, url: 'https://user.test/u2' }] }); c.tabs.get(20).active = false; c.fx.setTab(21, { pinned: true }); c.reindex(2);
  w.claude(3, 8, 30, { left: -700, extra: [{ id: 32, active: true, url: 'https://user.test/u3' }] }); c.tabs.get(30).active = false;
  w.user(4, [{ id: 41, url: 'https://user.test/d1' }, { id: 42, active: true, url: 'https://user.test/d2' }]);
  w.user(5, [{ id: 51, url: 'https://user.test/e1' }, { id: 52, active: true, url: 'https://user.test/e2' }]);
  return w;
};

async function safety_races({ ck, eq, sub }) {
  // source closes during the membership read
  await sub('safety_races: a source closes during the membership read', async W => { const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge(); w.mint(); const h = c.hold('tabs.query', a => a.windowId === 2);
    const run = b.poll(); await h.reachedP; c.fx.closeWindow(2); h.release(); await run; await quiet(w, b);
    ck('a source closed mid-read gets no effect; the others sweep', geo(w, 0, 2).length === 0 && w.atFocus(3) && w.atFocus(4)); });
  // duplicate focus URL appears at the focus read
  await sub('safety_races: a duplicate focus URL appears at the focus read', async W => { const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge(); w.mint(); const h = c.hold('tabs.query', a => !('windowId' in a)); const m = c.mark();
    const run = b.poll(); await h.reachedP; c.fx.win(8, {}); c.fx.tab(11, 8, { url: w.surf.shellUrl }); h.release(); await run; await quiet(w, b);
    ck('a second tab showing the focus URL (ambiguous focus) means zero mutations', mutations(w, m).length === 0, String(mutations(w, m).length)); });
  // a tab joins a reported group while the transfer awaits its read
  await sub('safety_races: a tab joins a reported group while the transfer awaits its read', async W => { const w = sharedPair(); W.watch(w); const c = w.c; const b = w.makeBridge(); w.mint(); const h = c.hold('tabs.get', a => a.id === 24);
    const run = b.poll(); await h.reachedP; c.fx.setTab(24, { groupId: 7 }); h.release(); await run; await quiet(w, b);
    ck('a user tab that became Claude-owned meanwhile is excluded from the transfer', c.tabs.get(24).windowId === 2 && c.tabs.get(24).groupId === 7 && [21, 22].every(id => c.tabs.get(id).windowId !== 2) && c.violations.length === 0, `${c.tabs.get(24).windowId} ${c.violations}`); });
  // destination closes mid-transfer; reselect safely, never duplicate, never create
  await sub('safety_races: the destination closes mid-transfer', async W => { const w = sharedPair(); W.watch(w); const c = w.c; const b = w.makeBridge(); await b.hello();
    w.clock.t += 1; c.fx.focus(5); w.clock.t += 1000; c.fx.focus(4); await settle(); w.clock.t += 1000; c.fx.focus(1); await settle();
    w.mint(); const h = c.hold('tabs.move'); const run = b.poll(); await h.reachedP; c.fx.closeWindow(4); h.release(); await run;
    for (let i = 0; i < 4; i++) { w.advance(20000); await w.runTimers(b); await b.poll(); }
    const ids = [...c.tabs.values()].map(t => t.id); const user = [21, 22, 24, 32].filter(id => c.tabs.has(id));
    ck('destination closed mid-transfer: the remaining tabs went to the other eligible window, once, nothing created, Claude intact', new Set(ids).size === ids.length && user.every(id => c.tabs.get(id).windowId === 5) && c.created.length === 0 && c.tabs.get(20).windowId === 2 && w.atFocus(2) && w.atFocus(3), `${user.map(id => `${id}@${c.tabs.get(id).windowId}`)} created=${c.created}`); });
  // destination read barrier: the first destination read is held while the world changes under it
  await sub('safety_races: the destination changes at the destination read', async W => {
    const w = sharedPair(); W.watch(w); const c = w.c; const b = w.makeBridge(); await b.hello();
    w.clock.t += 1; c.fx.focus(5); w.clock.t += 1000; c.fx.focus(4); await settle(); w.clock.t += 1000; c.fx.focus(1); await settle();
    w.mint(); const h = c.hold('windows.getAll'); const run = b.poll(); await h.reachedP;
    ck('the barrier is reached at the destination read, before any user tab moved', c.trace.filter(e => e.op === 'tabs.move').length === 0);
    c.fx.closeWindow(4); h.release(); await run; await quiet(w, b);
    const ids = [...c.tabs.values()].map(t => t.id); const user = [21, 22, 24, 32].filter(id => c.tabs.has(id));
    ck('the window that was the most recent destination closed before it was chosen: tabs went to the other eligible window, once, nothing created', new Set(ids).size === ids.length && user.length === 4 && user.every(id => c.tabs.get(id).windowId === 5) && c.created.length === 0 && c.violations.length === 0, `${user.map(id => `${id}@${c.tabs.get(id).windowId}`)} created=${c.created}`);
  });
  await sub('safety_races: the planned destination is revalidated at the second source', async W => {
    const w = sharedPair(); W.watch(w); const c = w.c; const b = w.makeBridge(); await b.hello();
    w.clock.t += 1; c.fx.focus(5); w.clock.t += 1000; c.fx.focus(4); await settle(); w.clock.t += 1000; c.fx.focus(1); await settle();
    w.mint(); const h = c.hold('windows.get', a => a.id === 4); const run = b.poll(); await h.reachedP;
    c.fx.closeWindow(4); h.release(); await run; await quiet(w, b);
    const ids = [...c.tabs.values()].map(t => t.id); const user = [21, 22, 24, 32].filter(id => c.tabs.has(id));
    ck('the planned destination closed before the next source was evacuated: reselected safely, no duplicate, no creation', new Set(ids).size === ids.length && user.every(id => c.tabs.get(id).windowId === 5) && c.created.length === 0 && c.violations.length === 0 && w.userTabs(2).join() === '20', `${user.map(id => `${id}@${c.tabs.get(id).windowId}`)} created=${c.created}`);
  });
  // authority expires / generation changes / registration, pairing or selection replaced while an effect is in flight
  const midRun = async (label, disturb, W) => {
    const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge(); w.mint(); const h = c.hold('windows.update', a => a.id === 3 && 'left' in a);
    const run = b.poll(); await h.reachedP; await disturb(w, b); const m = c.mark(); h.release(); await run; await settle(); const after = geo(w, m, 4);
    ck(`${label}: no effect on later windows after the change`, after.length === 0 && !w.atFocus(4), `${after.length} ${w.pos(4)}`);
    return { w, b };
  };
  await sub('safety_races: the snapshot expires during the sweep', W => midRun('snapshot expires during the sweep', async w => { w.clock.t += 61000; }, W));
  await sub('safety_races: the connection generation changes during the sweep', W => midRun('connection generation changes during the sweep', async (w, b) => { w.newGeneration(); await b.hello(); }, W));
  await sub('safety_races: the focus registration is replaced during the sweep', async W => {
    const { w, b } = await midRun('the focus registration is replaced during the sweep', async w => { w.setMarker(2); }, W);
    w.mint(); await b.poll(); await quiet(w, b);
    ck('...and the new registration then sweeps the rest', w.atFocus(2) && w.atFocus(3) && w.atFocus(4), [2, 3, 4].map(w.pos).join(' | '));
  });
  await sub('safety_races: the pairing is replaced during the sweep', async W => {
    const { w, b } = await midRun('the pairing is replaced during the sweep', async (w, b) => {
      w.local.config = { ...w.local.config, token: `mvb_${ID}_${'9'.repeat(64)}` }; await b.loadConfig();
    }, W);
    const m = w.c.mark(); await b.poll(); await quiet(w, b);
    ck('...and the replaced pairing never inherits the old authority: the old snapshot (signed for the old token) authorizes nothing further', w.c.since(m).filter(e => ['windows.update', 'tabs.move', 'windows.create'].includes(e.op) && !e.error).length === 0 && !w.atFocus(4), `${w.pos(4)}`);
  });
  await sub('safety_races: a newer selection replaces the old one during a sweep', async W => {
    const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge(); w.mint();
    const h = c.hold('windows.update', a => a.id === 3 && 'left' in a); w.server.commands.push(w.cmd({ revision: 1, target: w.target(30, 8) }));
    const run = b.pollOnce(0, { settle: false }); await h.reachedP; await settle();
    const m = c.mark(); const newer = b.handleCommand(w.cmd({ revision: 2, seq: 1, target: w.target(20, 7) })); await settle(); h.release(); await newer; await run; await quiet(w, b);
    const r = raises(w, m);
    ck('the replaced selection (B) is never raised after the newer one (A) was accepted; A ends focused and last raised', !r.includes(3) && r[r.length - 1] === 2 && c.focusedId === 2 && w.atFocus(2) && w.atFocus(3) && w.atFocus(4), `${JSON.stringify(r)} ${c.focusedId}`);
  });
  // one-time failures converge; persistent failures are bounded and never reported as success
  await sub('safety_races: a one-time windows.update failure converges', async W => {
    const w = threeClaude(); W.watch(w); const c = w.c; const b = w.makeBridge(); c.fail('windows.update', a => a.id === 2 && 'left' in a, 'transient geometry failure'); w.mint(); await b.poll();
    ck('a transient windows.update failure leaves the sweep unfinished, not successful', !w.atFocus(2) && (b.snap.state().sweep || {}).ok !== true, JSON.stringify(b.snap.state().sweep));
    for (let i = 0; i < 3 && !w.atFocus(2); i++) { w.advance(20000); await w.runTimers(b); await b.poll(); }
    ck('...the bounded retry converges with no creations', w.atFocus(2) && c.created.length === 0, w.pos(2));
  });
  await sub('safety_races: a one-time tabs.move failure converges', async W => {
    const w = sharedPair(); W.watch(w); const c = w.c; const b = w.makeBridge(); c.fail('tabs.move', () => true, 'transient move failure'); w.mint(); await b.poll();
    for (let i = 0; i < 4; i++) { w.advance(20000); await w.runTimers(b); await b.poll(); }
    const all = [...c.tabs.values()].map(t => t.id); const user = [21, 22, 24, 32, 41, 42, 51, 52];
    ck('a transient tabs.move failure: retry converges with no duplicate or missing tab and no fallback window', new Set(all).size === all.length && user.every(id => c.tabs.has(id)) && c.created.length === 0 && w.userTabs(2).join() === '20' && w.atFocus(2) && w.atFocus(3), `${w.userTabs(2)} ${w.pos(2)}`);
  });
  await sub('safety_races: a persistent failure is bounded, reported as failure and retried by a later epoch', async W => {
    const w = threeClaude(); W.watch(w); const c = w.c; let b = w.makeBridge(); c.fail('windows.update', a => a.id === 2 && 'left' in a, 'persistent failure', { times: 99 }); w.mint(); await b.poll();
    for (let i = 0; i < 8; i++) { w.advance(30000); await w.runTimers(b); await b.poll(); }
    const st = b.snap.state();
    ck('a persistent failure terminates bounded work, reports failure (never success) and the healthy windows are done', st.sweep && st.sweep.ok === false && st.failed.includes(2) && w.atFocus(3) && w.atFocus(4), JSON.stringify(st.sweep));
    const nBefore = c.trace.length; for (let i = 0; i < 3; i++) { w.advance(30000); await b.poll(); } await quiet(w, b);
    ck('...and it is not retried forever inside the same epoch', c.trace.slice(nBefore).filter(e => e.op === 'windows.update' && e.args.id === 2 && !e.error).length === 0 && c.trace.slice(nBefore).filter(e => e.error).length === 0);
    c.clearFaults(); w.newGeneration(); w.mint(); b = w.restart({ keepSession: true }); await b.poll();
    ck('a later recovery epoch retries it and succeeds', w.atFocus(2) && (b.snap.state().sweep || {}).ok === true, JSON.stringify(b.snap.state().sweep));
  });
}

const base = () => { const w = world(); w.focusWindow(); w.claude(2, 7, 20, { state: 'minimized' }); return w; };
const MAC = (w, fields) => Snap.snapMac(w.br.tokenHash, fields);

async function authority_compat({ ck, eq, sub }) {
  const zero = (label, mutate, { setup } = {}) => sub(`authority_compat: ${label}`, async W => {
    const w = base(); W.watch(w); if (setup) setup(w); w.mint(); mutate(w); const b = w.makeBridge(); const m = w.c.mark(); let threw = null;
    try { await b.poll(); } catch (e) { threw = e; }
    ck(`${label}: zero mutations, no crash`, !threw && mutations(w, m).length === 0 && !w.atFocus(2), threw ? String(threw) : String(mutations(w, m).length));
  });
  await zero('forged mac', w => { w.server.snap.mac = 'f'.repeat(64); });
  await zero('tampered group list', w => { w.server.snap.groups.push({ groupId: 99, tabId: 1 }); });
  await zero('tampered group representative', w => { w.server.snap.groups[0].tabId = 21; });
  await zero('tampered surface url', w => { w.server.snap.surfaces[0].url += 'x'; });
  await zero('tampered lease', w => { w.server.snap.surfaces[0].leaseExpiresAt += 1; });
  await zero('wrong browser', w => { w.server.snap.browserId = 'ffffffffffff'; });
  await zero('wrong generation', w => { w.server.snap.generation = 9; });
  await zero('extended expiry', w => { w.server.snap.expiresAt += 100000; });
  await zero('extra unsigned key', w => { w.server.snap.selected = { groupId: 7 }; });
  await zero('unknown snapshot version (validly signed)', w => { const { mac, ...f } = w.server.snap; f.v = 2; w.server.snap = { ...f, mac: MAC(w, f) }; });
  await zero('expired snapshot (validly signed)', w => { const { mac, ...f } = w.server.snap; f.expiresAt = w.clock.t - 1; w.server.snap = { ...f, mac: MAC(w, f) }; });
  await zero('an old server that sends no snapshot', w => { w.server.snap = undefined; });
  for (const junk of ['garbage', 42, null, { v: 3 }, []]) await zero(`unknown snapshot value ${JSON.stringify(junk)}`, w => { w.server.snap = junk; });
  await zero('missing focus window', w => { w.c.fx.closeWindow(1); });
  await zero('ambiguous focus (two tabs show it)', w => { w.c.fx.win(8, {}); w.c.fx.tab(11, 8, { url: w.surf.shellUrl }); });
  await zero('expired focus lease', w => { w.surf.expiresAt = w.clock.t - 1; w.mint(); });
  await zero('revoked pairing (401)', w => { w.server.status = 401; });
  // never by look-alike; a reported group with a redirected URL still counts
  await sub('authority_compat: lookalike never counts, redirected reported group still eligible', async W => { const w = base(); W.watch(w); w.claude(3, 66, 30, { report: false, left: 500, top: 500 }); w.c.fx.setTab(30, { url: 'https://claude.test/7', title: 'c' }); w.c.fx.setTab(20, { url: 'https://redirected.test/elsewhere' }); w.mint(); const b = w.makeBridge(); await b.poll();
    ck('URL/title lookalike never counts; the reported group with a redirected URL is still pulled', w.atFocus(2) && w.pos(3) === 'normal@500,500,800x600', `${w.pos(2)} ${w.pos(3)}`); });
  // legacy focus and placement authentication and ordering still hold
  await sub('authority_compat: legacy focus and placement authentication and ordering', async W => { const w = base(); W.watch(w); const b = w.makeBridge(); await b.hello(); const t = w.clock.t + 20000; const fields = { id: 'cmd_legacy1', browserId: ID, generation: w.br.generation, tabId: 20, groupId: 7, expectedUrl: 'https://claude.test/7', expiresAt: t };
    const good = { ...fields, mac: S.macOf(w.br.tokenHash, fields) };
    eq('a forged legacy focus command is refused', (await b.handleCommand({ ...good, mac: '0'.repeat(64) })).reason, 'forged_command');
    eq('a tampered legacy focus command is refused', (await b.handleCommand({ ...good, tabId: 21 })).reason, 'forged_command');
    ck('a valid legacy focus command still focuses', (await b.handleCommand(good)).ok === true && w.c.focusedId === 2);
    const p1 = w.cmd({ revision: 5, seq: 1, target: w.target(20, 7) }); const p0 = w.cmd({ revision: 4, seq: 1, target: w.target(20, 7) });
    ck('a placement command still places when valid', (await b.handleCommand(p1)).ok === true);
    eq('an older placement revision is refused', (await b.handleCommand(p0)).reason, 'stale_revision');
    eq('a forged placement command is refused', (await b.handleCommand({ ...w.cmd({ revision: 9, target: w.target(20, 7) }), mac: 'a'.repeat(64) })).reason, 'forged_command'); });
  // shipped extension facts
  await sub('authority_compat: shipped extension facts (permissions, key, version, call sites)', async W => {
  const man = JSON.parse(fs.readFileSync(path.join(root, 'browser/matrix-focus/manifest.json'), 'utf8'));
  W.note('manifest', { version: man.version, permissions: man.permissions, host_permissions: man.host_permissions, description: man.description });
  eq('permissions unchanged (tabs, tabGroups, storage, alarms); no content scripts, no scripting or broad hosts', [man.permissions, !!man.content_scripts, man.host_permissions, man.optional_host_permissions], [['tabs', 'tabGroups', 'storage', 'alarms'], false, ['http://127.0.0.1/*', 'http://localhost/*'], ['https://*.ts.net/*', 'http://*.ts.net/*']]);
  eq('the pinned extension key is unchanged', man.key, 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjkjJJmXWZ3380yeUrxdXdWhi9rWhP+SdOWX9o5/1WxuYFKiNdb4+PZNwT33yrNKdVgIUnPKT+IDTxi0NcgUalFcqNTZYvTX9HH+VX9XvU3EXQDzevaPQaWLNk4xCUWRPRDLkhpH2eXkG5tv2ktJokOmW4Cy8HZYuj0fu56kEQdM5rTfUJruWpK0j9MqclDS0oBpsZCf1sgwBT1pgYGMXgK7SDBZBAyVl7Ni9DamAN2Xjm0yNVdldyO4+L+7Q8/+Q/w9BhFk8OeofjnmWMV2JPzkxxS763os9m2GbcBSJX4OnddQDKqSf8iEYmKHi7qdNl8lAc0Xq6cU5fdiZ0GZNVQIDAQAB');
  ck('manifest version differs from 1.5.0 and is higher', man.version !== '1.5.0' && man.version.split('.').map(Number).reduce((a, n, i) => a || Math.sign(n - [1, 5, 0][i]), 0) > 0, man.version);
  ck('the manifest description distinguishes user-tab evacuation from the Claude-tab invariants', /moves only those non-Claude tabs/.test(man.description) && !/never moves any tabs/i.test(man.description), man.description.slice(0, 120));
  const dir = path.join(root, 'browser/matrix-focus'); const src = Object.fromEntries(['bridge-core.js', 'placement-core.js', 'snap-core.js', 'sweep-core.js', 'background.js'].map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  const code = s => s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const all = Object.values(src).map(code).join('\n');
  ck('no tab group/ungroup/remove/create, window remove, scripting or navigation call exists in the extension', !/chrome\.(tabs|windows|tabGroups|scripting)\.(group|ungroup|remove|reload|duplicate|discard|goBack|goForward|executeScript|insertCSS|registerContentScripts|update\(\s*[^,)]+,\s*\{[^}]*url)\b/.test(all) && !/chrome\.tabs\.create\b/.test(all) && !/tabGroups\.(update|move)/.test(all));
  const movers = Object.entries(src).filter(([, s]) => /chrome\.tabs\.move\b|chrome\.windows\.create\b/.test(code(s))).map(([f]) => f);
  eq('tabs.move and windows.create exist only in sweep-core.js (user-tab evacuation)', movers, ['sweep-core.js']);
  ck('the worker imports sweep-core before snap-core and the bridge', /importScripts\([^)]*'sweep-core\.js'[^)]*'snap-core\.js'[^)]*'bridge-core\.js'/.test(src['background.js']));
  ck('the extension source comments state the authorized user-tab moves', /user's own tabs/i.test(src['background.js']) && /are never created, moved, grouped/.test(src['bridge-core.js'].replace(/\n\/\/\s*/g, ' ')));
  });
}

async function new_window({ ck, eq, sub }) {
  const settled = async W => { const w = world(); w.focusWindow(); const c = w.c; w.claude(2, 7, 20, { state: 'minimized' }); w.user(5, [{ id: 51, active: true, url: 'https://user.test/u' }]); const b = w.makeBridge(); w.mint(); W.watch(w); await b.poll(); await quiet(w, b); return { w, c, b }; };
  const dup = async (w, b, id) => { w.c.fx.emit('windows.onCreated', { id, type: 'normal' }); w.c.fx.emit('tabGroups.onCreated', {}); w.c.fx.emit('tabs.onUpdated', 90, { groupId: 12 }); w.c.fx.emit('tabs.onAttached', 90, {}); await b.poll(); await b.poll(); await quiet(w, b); };
  // window -> group -> report
  await sub('new_window: window, then group, then report', async W => { const { w, c, b } = await settled(W); const m = c.mark();
    c.fx.newWindow(9, [{ id: 90, url: 'about:blank' }], { left: 300, top: 300 }); await b.poll();
    ck('window alone: no effect', geo(w, m, 9).length === 0);
    c.fx.claudeGroup(12); c.fx.setTab(90, { groupId: 12 }); c.fx.emit('tabs.onUpdated', 90, { groupId: 12 }); await b.poll();
    ck('grouped but not yet reported: no effect', geo(w, m, 9).length === 0);
    w.report(12, [90], 90, { conv: 'nw1' }); w.mint(); await b.poll(); await quiet(w, b);
    ck('the report makes it snap: exactly one geometry update, at the focus bounds', geo(w, m, 9).length === 1 && w.atFocus(9), `${geo(w, m, 9).length} ${w.pos(9)}`);
    await dup(w, b, 9); w.surf.expiresAt += 90000; w.mint(); await b.poll(); await quiet(w, b);
    ck('duplicate creation/group/report events and renewals: still one update; other windows were not moved again', geo(w, m, 9).length === 1 && geo(w, m, 2).length === 0 && geo(w, m, 5).length === 0, `${geo(w, m, 9).length}/${geo(w, m, 2).length}`); });
  // report -> window (with its group)
  await sub('new_window: report, then window with its group', async W => { const { w, c, b } = await settled(W); const m = c.mark();
    w.report(13, [130], 130, { conv: 'nw2' }); w.mint(); await b.poll(); c.fx.claudeGroup(13);
    ck('a report for a group that has no window yet: no effect', geo(w, m, 10).length === 0 && mutations(w, m).length === 0);
    c.fx.newWindow(10, [{ id: 130, groupId: 13 }], { left: 5, top: 5 }); await b.poll(); await quiet(w, b);
    ck('the window appears with the reported group: snapped once', geo(w, m, 10).length === 1 && w.atFocus(10), w.pos(10)); });
  // window with group -> report later
  await sub('new_window: window with group, report later', async W => { const { w, c, b } = await settled(W); const m = c.mark(); c.fx.claudeGroup(14);
    c.fx.newWindow(11, [{ id: 140, groupId: 14 }], { left: 7, top: 7 }); await b.poll(); await dup(w, b, 11);
    ck('a grouped window whose group is not reported yet is left alone', geo(w, m, 11).length === 0);
    w.report(14, [140], 140, { conv: 'nw3' }); w.mint(); await b.poll(); await quiet(w, b);
    ck('late report: snapped exactly once', geo(w, m, 11).length === 1 && w.atFocus(11)); });
  // a shared new window evacuates first
  await sub('new_window: a shared new window evacuates user tabs before placement', async W => { const { w, c, b } = await settled(W); c.fx.claudeGroup(15); w.report(15, [150], 150, { conv: 'nw4' }); w.mint(); const m = c.mark();
    c.fx.newWindow(12, [{ id: 150, groupId: 15 }, { id: 151, url: 'https://user.test/shared', active: false }], { left: 9, top: 9 }); await b.poll(); await quiet(w, b);
    const t = c.since(m); const mv = t.findIndex(e => e.op === 'tabs.move'); const g = t.findIndex(e => e.op === 'windows.update' && e.args.id === 12 && 'left' in e.args);
    ck('a shared new window: its user tab moved to the existing window first, then it snapped; no creation', mv >= 0 && g > mv && c.tabs.get(151).windowId === 5 && w.atFocus(12) && c.created.length === 0, `move@${mv} geo@${g}`); });
  // the PRODUCTION create/navigation gate (installed hooks, real Matrix service, fake Chrome tool backend)
  await sub('new_window: the production gate: first window once, immediate navigation, lifetime limit, no recovery window', async W => {
    const L = require('../browser-reuse/lib.cjs'); const U = 'https://example.test/gate-first';
    const w = await L.makeWorld({ tag: 'fs-gate' }); const untrack = track(() => w.close());
    try {
      await w.init();
      const pane = w.session('gA'); const A = w.claude(pane, 'convGate'); await A.sessionStart();
      const ctx = () => A.call('tabs_context_mcp', { createIfEmpty: false });
      await ctx(); await A.request(U);
      const boot = await A.call('tabs_context_mcp', { createIfEmpty: true });
      ck('the first bootstrap is allowed and creates exactly one window', boot.denied === false && w.chrome.count('window.create') === 1, JSON.stringify(boot));
      // immediately after the creation: NO further inventory call; the blank tab is navigated at once
      const blankId = w.chrome.groups.get('convGate').tabs[0].id;
      const nav = await A.call('navigate', { url: U, tabId: blankId });
      ck('navigation right after the create is permitted without another inventory (no tabs_context_mcp in between)', nav.denied === false && w.chrome.count('tab.navigate') === 1, JSON.stringify(nav));
      const nc = w.chrome.calls.find(c => c.kind === 'tab.navigate');
      ck('...and it targeted the created tab with the requested URL', !!nc && nc.tabId === blankId && nc.url === U, JSON.stringify(nc));
      // the lifetime limit
      const again = await A.call('tabs_context_mcp', { createIfEmpty: true });
      ck('a second bootstrap while the group lives is refused', again.denied === true && w.chrome.count('window.create') === 1, JSON.stringify(again));
      w.chrome.dropGroup('convGate'); await ctx(); await A.request('https://example.test/gate-second');
      const replacement = await A.call('tabs_context_mcp', { createIfEmpty: true });
      ck('after the group vanishes no replacement window is allowed (one window per conversation for its lifetime)', replacement.denied === true && /gone/.test(replacement.reason || '') && w.chrome.count('window.create') === 1, JSON.stringify(replacement));
      const rec = await A.request('https://example.test/gate-third', ['--recover']);
      await ctx(); const recAttempt = await A.call('tabs_context_mcp', { createIfEmpty: true });
      ck('--recover cannot buy a replacement window either', rec.code !== 0 && recAttempt.denied === true && w.chrome.count('window.create') === 1, `${rec.code} ${JSON.stringify(recAttempt)}`);
      // the same gate: a create inside an existing group, then an immediate navigation of the created tab
      const pc = w.session('gC'); const C = w.claude(pc, 'convGateC'); w.chrome.seed('convGateC', [{ id: 31, url: 'https://other.test/' }], { groupId: 9 });
      await C.call('tabs_context_mcp', { createIfEmpty: false }); await C.request('https://example.test/in-group');
      await C.call('tabs_context_mcp', { createIfEmpty: false });
      const created = await C.call('tabs_create_mcp', {});
      const blank = w.chrome.groups.get('convGateC').tabs.find(t => /newtab/.test(t.url));
      const nav2 = blank ? await C.call('navigate', { url: 'https://example.test/in-group', tabId: blank.id }) : { denied: true, reason: 'no created tab' };
      ck('a tab created in an existing group is navigated immediately, with no extra inventory, and no window is created', created.denied === false && nav2.denied === false && w.chrome.count('window.create') === 1, `${JSON.stringify(created).slice(0, 120)} ${JSON.stringify(nav2).slice(0, 160)}`);
    } finally { W.note('fake Chrome tool backend: every call, in order', w.chrome.calls); W.note('hook outputs (denials and allowances)', w.hookOutputs.map(h => ({ event: h.event, tool: h.tool, code: h.code, stdout: String(h.stdout).slice(0, 400) }))); untrack(); await w.close(); }
  });
  // reserved operations resolve at the state level (L-008)
  await sub('new_window: redirected and vanished reserved operations resolve (L-008)', async W => {
    const t = 1_700_000_000_000; const doc = Store.blank(); doc.browsers[ID] = { id: ID, generation: 1, capabilities: ['placement/1'], tokenHash: Store.sha256(SECRET), revoked: false };
    const binding = { browserId: ID, conversationId: 'gate', incarnation: 'si_gate' };
    const rec = S.declareIntent(doc, binding, 'https://a.test/x', { recovery: true }, t);
    eq('recovery never arranges a replacement window', [rec.ok, rec.code], [false, 'recovery_unavailable']);
    const d = S.declareIntent(doc, binding, 'https://a.test/x', {}, t);
    d.intent.op = { kind: 'navigate', state: 'reserved', url: 'https://a.test/x', tabId: 5, groupId: 3, createdBy: true, toolUseId: 'tu1' };
    const r = S.applyContext(doc, binding, { state: 'inventory', groupId: 3, selectedTabId: 5, tabs: [{ tabId: 5, url: 'https://a.test/signed-in', title: 'r' }] }, t + 1);
    ck('a redirected navigation resolves the reservation as confirmed (no wait for the exact URL)', r.reconciled === 'navigate_redirected' && d.intent.op.state === 'confirmed', r.reconciled);
    d.intent.op = { kind: 'create', state: 'reserved', beforeTabIds: [], groupId: 3 };
    const g = S.applyContext(doc, binding, { state: 'no_group', reason: 'gone' }, t + 2);
    ck('a vanished group resolves a reserved create as failed', g.reconciled === 'create_group_gone' && d.intent.op.state === 'failed', g.reconciled);
    d.intent.op = { kind: 'navigate', state: 'reserved', url: 'https://a.test/x', tabId: 7, groupId: 3, toolUseId: 'tu2' };
    const v = S.applyContext(doc, binding, { state: 'inventory', groupId: 3, selectedTabId: 8, tabs: [{ tabId: 8, url: 'https://a.test/y', title: 'r' }] }, t + 3);
    ck('a vanished tab resolves a reserved navigation as failed', v.reconciled === 'navigate_tab_gone' && d.intent.op.state === 'failed', v.reconciled);
    W.note('final binding intent after each observation', { intent: d.intent, owned: doc.browsers[ID].owned || null });
    ck('reports recorded ownership beside observation handling', Object.keys(doc.browsers[ID].owned || {}).length >= 1);
  });
}

module.exports = { selection_order, safety_races, authority_compat, new_window };
