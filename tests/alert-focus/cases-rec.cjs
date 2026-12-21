'use strict';
// Alert::recovery_and_history - the carried-over findings L1-1 (the recovery epoch always ends with the selected window
// in front) and L1-2 (no count-based loss of authenticated ownership). PRODUCTION server helpers and the PRODUCTION
// bridge over the Chrome double; the fixture only sets up topology and supplies reports.
const path = require('path');
const { L } = require('./chrome.cjs');
const { ROOT } = require('./stack.cjs');
const W = require(path.join(ROOT, 'tests/focus-startup/world.cjs'));
const { world, FOCUS, S, Snap } = W;
const core = require(path.join(ROOT, 'browser/matrix-focus/snap-core.js'));

const raisesOf = (w, m) => w.c.since(m).filter(e => e.op === 'windows.update' && e.args.focused === true && !e.error);
const topo = (w, m) => w.c.since(m).some(e => ['windows.create', 'tabs.move', 'tabs.group', 'tabs.ungroup', 'tabs.create', 'tabs.remove', 'windows.remove'].includes(e.op));

async function recovery_and_history() {
  const r = L.recorder('Alert::recovery_and_history');
  const sub = async (name, fn) => { try { await fn(); } catch (e) { r.ok(`${name}: ran to completion`, false, e.stack); } };

  await sub('aligned browser', async () => {
    const w = world(); w.focusWindow(); w.claude(2, 7, 20, FOCUS); w.claude(3, 8, 30, FOCUS);
    w.server.commands.push(w.cmd({ target: w.target(30, 8) })); w.mint(); const b = w.makeBridge(); await b.poll(); await b.idle();
    w.c.fx.focus(2); w.setMarker(2); w.mint(); const m = w.c.mark(); await b.poll(); await b.idle();
    r.ok('all windows at focus bounds, another focused: the selected browser window is raised last', w.c.focusedId === 3 && raisesOf(w, m).at(-1) && raisesOf(w, m).at(-1).args.id === 3, `focused ${w.c.focusedId}`);
    r.ok('...once per recovery epoch and with no topology change', raisesOf(w, m).filter(e => e.args.id === 3).length === 1 && !topo(w, m), JSON.stringify(raisesOf(w, m).map(e => e.args)));
    w.c.fx.focus(2); const m2 = w.c.mark(); await b.poll(); await b.idle();
    r.ok('an ordinary poll does not steal focus', !raisesOf(w, m2).length, JSON.stringify(raisesOf(w, m2)));
    w.advance(30000); w.c.fx.focus(2); const m3 = w.c.mark(); await b.poll(); await b.idle();
    r.ok('a healthy lease renewal (fresh snapshot, same marker) does not steal focus', !raisesOf(w, m3).length, JSON.stringify(raisesOf(w, m3)));
  });

  await sub('aligned documents', async () => {
    const w = world(); w.focusWindow(); w.claude(2, 7, 20, FOCUS); w.claude(3, 8, 30, FOCUS);
    w.server.commands.push(w.cmd({ mode: 'documents', target: null })); w.mint(); const b = w.makeBridge(); await b.poll(); await b.idle();
    w.c.fx.focus(2); w.setMarker(2); w.mint(); const m = w.c.mark(); await b.poll(); await b.idle();
    r.ok('documents selection, windows aligned, another window focused: the shell (focus window) is raised', w.c.focusedId === 1 && raisesOf(w, m).at(-1) && raisesOf(w, m).at(-1).args.id === 1, `focused ${w.c.focusedId}`);
    r.ok('...without any geometry or topology change', !topo(w, m) && !w.c.since(m).some(e => e.op === 'windows.update' && ('left' in e.args || 'width' in e.args)), JSON.stringify(w.c.since(m).filter(e => !e.read).map(e => [e.op, e.args])).slice(0, 300));
  });

  await sub('newest selection wins across rotation', async () => {
    const w = world(); w.focusWindow(); w.claude(2, 7, 20, FOCUS); w.claude(3, 8, 30, FOCUS);
    w.server.commands.push(w.cmd({ revision: 1, seq: 1, target: w.target(20, 7) })); w.mint(); const b = w.makeBridge(); await b.poll(); await b.idle();
    w.server.commands.push(w.cmd({ revision: 2, seq: 2, target: w.target(30, 8) })); await b.poll(); await b.idle();
    w.c.fx.focus(2); w.setMarker(3); w.mint(); const m = w.c.mark(); await b.poll(); await b.idle();
    r.ok('after marker rotation the newest selection (window 3) is raised last, not the older one', raisesOf(w, m).at(-1) && raisesOf(w, m).at(-1).args.id === 3, JSON.stringify(raisesOf(w, m).map(e => e.args)));
  });

  await sub('history over 2000', async () => {
    const w = world(); w.focusWindow();
    for (let i = 0; i < 2001; i++) w.report(10000 + i, [30000 + i], 30000 + i, { conv: 'one', at: w.clock.t + i });
    w.doc.bindings = {}; w.doc.refs = {}; w.doc.registrations = {};
    const reread = JSON.parse(JSON.stringify(w.doc));                    // a store reread
    r.eq('ownership is retained for all 2001 groups after bindings, refs and registrations are gone', S.ownedGroups(w.doc, w.br).length, 2001);
    r.eq('...and after the store is reread from its serialised form', S.ownedGroups(reread, reread.browsers[Object.keys(reread.browsers)[0]]).length, 2001);
    const snap = Snap.sign(Snap.collect(w.doc, w.br, w.clock.t), null, w.clock.t);
    r.ok('the signed snapshot carries every group and the bridge shape check accepts it', snap.groups.length === 2001 && core.shapeOk(snap) === true, String(snap.groups.length));
    // The oldest and the newest reported groups both qualify a window for recovery; an extension reload keeps authority.
    w.claude(2, 10000, 30000, { report: false }); w.claude(3, 12000, 32000, { report: false });
    w.mint(); let b = w.makeBridge(); await b.poll(); await b.idle();
    r.ok('the bridge accepted the complete authority (two groups from the ends of the history were both pulled)', w.atFocus(2) && w.atFocus(3), `${w.pos(2)} ${w.pos(3)}`);
    w.c.fx.win(4, { left: 900, top: 500, width: 800, height: 600 }); w.c.fx.claudeGroup(11111); w.c.fx.tab(41, 4, { groupId: 11111, active: true, url: 'https://claude.test/11111' }); w.c.reindex(4);
    b = w.restart(); w.setMarker(5); w.mint(); await b.poll(); await b.idle();
    r.ok('after an extension reload (worker state gone) the same authority still qualifies the group (window 4)', w.atFocus(4), w.pos(4));
  });

  await sub('new browser session', async () => {
    const w = world(); w.focusWindow();
    const t0 = w.clock.t;
    const hello = (boot, sess, at) => { S.bridgeHello(w.doc, W.ID, { bootId: boot, protocol: '1', capabilities: ['placement/1'], browserSession: sess }, at); w.surf.boundGeneration = w.br.generation; };
    hello('bootAAAAAAAA', 'sessionAAAA1111', t0); w.report(500, [501], 501, { conv: 'old', at: t0 + 1 });
    r.eq('ownership recorded in this browser session', S.ownedGroups(w.doc, w.br).map(g => g.groupId), [500]);
    hello('bootBBBBBBBB', 'sessionAAAA1111', t0 + 1000);
    r.eq('an extension reload (same browser session) keeps it', S.ownedGroups(w.doc, w.br).map(g => g.groupId), [500]);
    hello('bootCCCCCCCC', 'sessionBBBB2222', t0 + 5000);
    r.eq('a genuinely new browser session invalidates the earlier numeric group ids', S.ownedGroups(w.doc, w.br).map(g => g.groupId), []);
  });

  await sub('malformed, unsigned or stale authority', async () => {
    const kinds = ['unsigned', 'extra field', 'wrong browser', 'stale'];
    for (const name of kinds) {
      const w2 = world(); w2.focusWindow(); w2.claude(2, 7, 20, { left: 900 }); w2.report(7, [20], 20); const g2 = w2.mint();
      const bad = { unsigned: { ...g2, mac: '0'.repeat(64) }, 'extra field': { ...g2, extra: 1 }, 'wrong browser': { ...g2, browserId: 'ffffffffffff' } }[name];
      if (name === 'stale') w2.clock.t += 120000;
      w2.server.snap = bad || g2; const m = w2.c.mark(); const b = w2.makeBridge(); await b.poll(); await b.idle();
      r.ok(`${name} authority: no window moved or raised`, !w2.atFocus(2) && !w2.c.since(m).some(e => ['windows.update', 'tabs.update'].includes(e.op) && !e.error), w2.pos(2));
    }
  });

  await sub('bounded retries', async () => {
    const w = world(); w.focusWindow(); w.claude(2, 7, 20, { left: 900 }); w.report(7, [20], 20); w.mint();
    w.c.fail('windows.update', a => a.id === 2 && 'left' in a, 'refused', { times: 100 });
    const b = w.makeBridge(); const m = w.c.mark(); await b.poll(); await b.idle();
    for (let i = 0; i < 12; i++) await w.runTimers(b);
    const tries = w.c.since(m).filter(e => e.op === 'windows.update' && e.args.id === 2 && 'left' in e.args).length;
    r.ok(`a persistently refused window is attempted a bounded number of times (<= ${core.MAX_TRIES}), then left alone`, tries >= 1 && tries <= core.MAX_TRIES, String(tries));
  });

  await W.runCleanups();
  return { ...r.result(), subs: r.subs };
}

module.exports = { recovery_and_history };
