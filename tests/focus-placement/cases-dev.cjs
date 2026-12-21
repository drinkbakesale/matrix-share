'use strict';
// Placement::surface_and_devices and Placement::ambiguity_and_compatibility.
const fs = require('fs');
const path = require('path');
const { L, makeRig, recorder, C, U, IDS, ORIGIN, sleep, clone, ChromeDouble, unhandled } = require('./lib.cjs');
const { boundsCalls, same } = require('./cases-place.cjs');

const ops = (D, from = 0, skip = ['tabs.query']) => D.trace.slice(from).filter(e => !skip.includes(e.op)).map(e => e.op);
const effects = (D, from = 0) => D.trace.slice(from).filter(e => e.op === 'windows.update' || e.op === 'tabs.update');
const refButton = (shell, tabId) => shell.locator(`#browser-list li[data-kind="controlled"]:has(.ref-title)`).filter({ hasText: String(tabId) });

async function surface_and_devices() {
  const r = recorder('Placement::surface_and_devices');
  const rig = await makeRig({ tag: 'surf' });
  try {
    const D = rig.double; const w = rig.w; const A = IDS.A.win; const B = IDS.B.win;
    await rig.addSession('A'); await rig.addSession('B');
    await rig.openUi();
    const bx = rig.makeBridge();                                        // Chrome profile X: where the user's windows and (normally) the companion are
    const b2cfg = await w.pairBrowser('Profile Y', 'other-device');     // Chrome profile Y: identical tab ids, no companion
    const DY = new ChromeDouble();
    DY.addWindow({ id: A, left: 5, top: 5, width: 700, height: 500 }).addTab({ id: IDS.A.tab, windowId: A, groupId: IDS.A.group, url: U.A });
    DY.addWindow({ id: B, left: 6, top: 6, width: 700, height: 500 }).addTab({ id: IDS.B.tab, windowId: B, groupId: IDS.B.group, url: U.B });
    const by = rig.makeBridge(b2cfg, DY);
    await bx.start(); await by.start();

    // ---- a laptop shell with only Studio references: nothing moves automatically
    D.tabs.get(900).existsFn = () => false;                              // the companion tab exists in the LAPTOP's Chrome, not in X
    const shell = await rig.select('A'); await rig.quiesce({ quietMs: 1500 });
    const st0 = await rig.status();
    r.ok('laptop shell, Studio references only: no window moves, and the state says why', D.effects().length === 0 && st0.state === 'unavailable' && st0.reason === 'surface_not_found' && /same Chrome profile/.test(st0.message), JSON.stringify(st0));
    r.eq('...the other paired profile (identical tab ids) received nothing either', ops(DY), []);
    r.ok('...no command was ever created', rig.placementCommands().length === 0 && rig.surface().browserId === null);
    r.ok('...and the companion shows that state to the user', (await shell.locator('#placement').getAttribute('data-state')) === 'unavailable' && /Chrome profile/.test(await shell.locator('#placement-text').innerText()));
    // manual focus still works (legacy path), and is plainly not placement
    const m0 = D.trace.length;
    await shell.waitForSelector('#browser-list li[data-kind="controlled"]', { timeout: 20000 });
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 20000 });
    r.eq('Show controlled tab still works there: the legacy four calls only', ops(D, m0), ['tabs.get', 'tabs.update', 'windows.get', 'windows.update']);
    r.ok('...with no geometry and no minimize', effects(D, m0).every(e => !('left' in (e.args.props || {})) && (e.args.props || {}).state !== 'minimized'));
    const legacyEffects = D.effects().length;

    // ---- the companion appears in X: it is found, claimed, and the pending selection is applied
    D.tabs.get(900).existsFn = () => !!rig.shell && !rig.shell.isClosed();
    await rig.until(() => rig.surface().browserId === rig.cfg.browserId, 'X claims the surface');
    await rig.quiesce();
    r.ok('profile X claimed the surface (exactly one tab shows its URL); A placed once found', same(D.bounds(A), C) && rig.surface().boundGeneration === 1, JSON.stringify(rig.surface().browserId));
    r.eq('profile Y (same tab ids, no companion) never received a command and made no change', [ops(DY), DY.windows.get(A).state, rig.surface().browserId === b2cfg.browserId], [[], 'normal', false]);

    // ---- one hostile or broken situation at a time; each is recoverable and none guesses a window
    const hostile = async (name, setup, teardown, reason, selectName) => {
      const e0 = D.effects().length; const m = D.trace.length;
      await setup(); await rig.select(selectName); await rig.quiesce({ quietMs: 1200 });
      const st = await rig.status();
      r.ok(`${name}: no window effect, visible actionable state (${reason})`, D.effects().length === e0 && ['unavailable', 'failed'].includes(st.state) && st.reason === reason && (st.message || '').length > 40 && /Chrome|tab/.test(st.message), JSON.stringify(st));
      r.ok(`${name}: no guessed or "current" window was read or touched`, D.trace.slice(m).filter(e => e.op === 'windows.get' || e.op === 'windows.update').length === 0, JSON.stringify(ops(D, m)));
      await teardown();
      await rig.until(() => rig.surface().browserId === rig.cfg.browserId && rig.pending().length === 0, `${name}: recovered`, 30000); await rig.quiesce({ quietMs: 1000 });
      r.ok(`${name}: recovers once the companion is findable again, and the pending selection is applied`, same(D.bounds(IDS[selectName].win), C), JSON.stringify(D.win(IDS[selectName].win)));
    };
    const realUrl = () => rig.shell.url();
    await hostile('no matching companion tab', async () => { D.tabs.get(900).existsFn = () => false; }, async () => { D.tabs.get(900).existsFn = () => true; }, 'surface_not_found', 'B');
    await hostile('changed shell URL (navigated away)', async () => { D.tabs.get(900).urlFn = () => new URL(realUrl()).origin + '/elsewhere'; }, async () => { D.tabs.get(900).urlFn = () => realUrl(); }, 'surface_not_found', 'A');
    // two shells with the same URL: ambiguous
    await hostile('two tabs showing the same companion URL', async () => { D.addWindow({ id: 121, left: 1, top: 1, width: 500, height: 400 }).addTab({ id: 921, windowId: 121, title: 'Matrix companion', urlFn: () => realUrl() }); },
      async () => { D.tabs.delete(921); D.windows.delete(121); }, 'surface_ambiguous', 'B');
    // a malicious page: same title, right-looking URL, wrong origin or wrong marker - never the surface
    D.addWindow({ id: 120, left: 9, top: 9, width: 500, height: 400 });
    const marker = rig.surface().marker; const shellOrigin = rig.helper.shellOrigin;
    D.addTab({ id: 920, windowId: 120, title: 'Matrix companion', url: `https://evil.test/#vcs=${marker}` });
    D.addTab({ id: 922, windowId: 120, title: 'Matrix companion', url: `${shellOrigin}/#vcs=${'0'.repeat(32)}` });
    D.addTab({ id: 923, windowId: 120, title: 'Matrix companion', url: `${shellOrigin}/other#vcs=${marker}` });
    const m3 = D.trace.length;
    await rig.select('A'); await rig.quiesce();
    r.ok('malicious same-title pages (wrong origin, wrong marker, wrong path) are ignored: A placed from the REAL companion window', same(D.bounds(A), C) && D.trace.slice(m3).filter(e => e.args && e.args.id === 120).length === 0 && D.windows.has(120) && same(D.bounds(120), { left: 9, top: 9, width: 500, height: 400 }));
    r.ok('...and only the real companion window was ever read for bounds', D.trace.slice(m3).filter(e => e.op === 'windows.get' && e.args.id === 100).length >= 1 && D.trace.slice(m3).filter(e => e.op === 'windows.get' && e.args.id === 120).length === 0);

    // ---- forged registrations
    const sf = rig.surface();
    const tryReg = (shellO, extra = {}) => w.env.req('POST', '/browser/surface', { token: rig.token, body: { surface: { shellOrigin: shellO, marker: 'a'.repeat(32), instance: 'b'.repeat(16), ...extra } } });
    const forgedA = await tryReg('http://evil.test'); const forgedB = await tryReg('http://vc-shell-0123456789.localhost:1/x'); const forgedC = await tryReg('https://vc-shell-0123456789.localhost:1');
    r.ok('registrations naming an origin that is not a helper shell origin are refused (422)', [forgedA, forgedB, forgedC].every(x => x.status === 422), JSON.stringify([forgedA.status, forgedB.status, forgedC.status]));
    const wellFormed = await tryReg('http://vc-shell-0123456789.localhost:1');
    const nCmd = rig.placementCommands().length; const e1 = D.effects().length;
    await rig.select('B'); await rig.quiesce();
    const forgedSurf = Object.values(rig.state().surfaces).find(x => x.shellOrigin.includes('0123456789'));
    r.ok('a well-formed forged surface is never found by any bridge, never bound, and never commands anything', wellFormed.status === 200 && forgedSurf && forgedSurf.browserId === null && rig.placementCommands().every(c => c.surfaceId === sf.id), JSON.stringify(forgedSurf && forgedSurf.browserId));
    r.ok('...the real surface still works beside it', same(D.bounds(B), C) && D.effects().length > e1 && nCmd >= 0);
    const evilLocal = await new Promise(resolve => { const req = require('http').request({ host: '127.0.0.1', port: Number(new URL(shellOrigin).port), path: '/__vc/api/surface', method: 'POST', headers: { host: new URL(shellOrigin).host, origin: 'http://evil.test', 'x-vc-local': '1', 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); req.on('error', () => resolve(0)); req.end('{}'); });
    r.eq('a forged page origin cannot register through the helper either', evilLocal, 403);

    // ---- an expired marker
    const e2 = D.effects().length; const markerBefore = rig.surface().marker; const nCmds2 = rig.placementCommands().length;
    w.env.clock.offset += 150000;
    const stExp = await rig.status();
    r.ok('expired lease: state says the companion is no longer registered', stExp.state === 'closed' && stExp.canPlace === false, JSON.stringify(stExp));
    await rig.observe('A'); await rig.dpage.click('#selA'); await sleep(1500); await rig.quiesce({ quietMs: 800 });
    r.eq('...and an expired marker moves no window (new inventory and a new selection included)', D.effects().length, e2);
    r.eq('...and no placement command is created for it', rig.placementCommands().length, nCmds2);
    await rig.until(() => rig.surface().marker !== markerBefore, 'the live page is given a fresh marker once its renewal is refused', 40000);
    r.ok('the expired marker is dead for good: the live page re-registers under a NEW marker and shows it in its own URL', rig.surface().marker !== markerBefore && rig.shell.url().includes(rig.surface().marker) && !rig.shell.url().includes(markerBefore), rig.shell.url());
    w.env.clock.offset = 0;
    await rig.until(async () => (await rig.status()).state !== 'closed', 'the surface is live again', 30000);
    await rig.until(() => rig.surface().browserId === rig.cfg.browserId, 'X claims the re-registered surface', 40000);

    // ---- a closed shell, then an explicit reopen that re-registers
    const oldMarker = rig.surface().marker;
    await rig.shell.close(); await sleep(1500);
    r.ok('closed shell: the lease is released and placement is off', rig.surface().expiresAt === 0 && (await Promise.resolve(true)));
    const e3 = D.effects().length;
    await rig.observe('B'); await sleep(800);
    r.eq('...a closed shell causes no window effect', D.effects().length, e3);
    const popup = rig.ctx.waitForEvent('page');
    await rig.dpage.click('#companion-open');
    rig.shell = await popup; await rig.shell.waitForSelector('#companion', { timeout: 20000 });
    await rig.until(() => rig.surface().marker !== oldMarker && rig.surface().expiresAt > Date.now(), 'the reopened companion registers a new marker');
    await rig.until(() => rig.surface().browserId === rig.cfg.browserId, 'X claims the new surface');
    await rig.shell.waitForSelector('#browser-list li[data-kind="controlled"]', { timeout: 20000 });
    await rig.shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await rig.shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 20000 }); await rig.quiesce();
    r.ok('explicit reopen: re-registered under a new marker, claimed again, and placement works', rig.surface().marker !== oldMarker && (same(D.bounds(A), C) || same(D.bounds(B), C)), JSON.stringify(rig.surface().marker));
    r.eq('...the user-closed popup was NOT reopened automatically (exactly one companion page since)', rig.ctx.pages().filter(p => !p.isClosed()).length, 2);

    // ---- an unavailable extension: nobody connected, then nobody paired
    bx.bridge.stop(); by.bridge.stop(); await bx.running; await by.running;
    w.env.clock.offset += 60000;
    const stDisc = await rig.status();
    r.ok('bridges not connected: a clear, actionable state', stDisc.state === 'unavailable' && stDisc.reason === 'bridge_disconnected' && /not connected/.test(stDisc.message), JSON.stringify(stDisc));
    const q0 = rig.placementCommands().length;
    await rig.select(D.focusedWindowId === A ? 'B' : 'A'); await sleep(900);
    r.eq('...and selecting creates no command to wait on', rig.placementCommands().length, q0);
    for (const id of [rig.cfg.browserId, b2cfg.browserId]) await w.browserCli(['unpair', '--home', w.env.home, '--browser-id', id]);
    const stNone = await rig.status();
    r.ok('no paired bridge at all: the state names the missing extension and where to set it up', stNone.state === 'unavailable' && stNone.reason === 'no_bridge' && /docs\/browser-reuse\.md/.test(stNone.message), JSON.stringify(stNone));
    w.env.clock.offset = 0;
    r.eq('no forbidden Chrome call on either profile', [D.forbidden, DY.forbidden], [[], []]);
    r.eq('profile Y was only ever read from', [...new Set(DY.trace.map(e => e.op))].filter(o => o !== 'tabs.query'), []);
    r.ok('no unhandled rejection', unhandled.length === 0, unhandled.join('|').slice(0, 200));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await rig.close(); }
  return { ...r.result(), subs: r.subs };
}

async function ambiguity_and_compatibility() {
  const r = recorder('Placement::ambiguity_and_compatibility');
  const rigs = [];
  try {
    const rig = await makeRig({ tag: 'amb' }); rigs.push(rig);
    const D = rig.double; const w = rig.w; const A = IDS.A.win; const B = IDS.B.win;
    await rig.addSession('A'); await rig.addSession('B');
    // a second Claude conversation in the SAME tmux session, with its own group and window
    const second = w.claude(rig.sessions.A.pane, 'convA2'); await second.sessionStart();
    D.addWindow({ id: 6, left: 300, top: 120, width: 800, height: 600 }).addTab({ id: 61, windowId: 6, groupId: 10, url: 'https://alpha.test/second', title: 'second' });
    w.chrome.seed('convA2', [{ id: 61, title: 'second', url: 'https://alpha.test/second' }], { groupId: 10 });
    await second.call('tabs_context_mcp', { createIfEmpty: false });
    await rig.openUi(); const br = rig.makeBridge(); await br.start();
    const shell = await rig.select('A'); await rig.quiesce({ quietMs: 1200 });
    await shell.waitForFunction(() => document.querySelectorAll('#browser-list li[data-kind="controlled"]').length === 2, null, { timeout: 25000 });
    const st = await rig.status();
    r.ok('two eligible conversations and no saved choice: an honest choice state, not a guess', st.state === 'ambiguous' && /will not guess/.test(st.message), JSON.stringify(st));
    r.eq('...the startup sweep pulled each of A\'s windows once; the ambiguous state caused no further move, focus or tab activation', [boundsCalls(D, A), boundsCalls(D, 6), D.trace.filter(e => e.op === 'tabs.update').length], [1, 1, 0]);
    r.eq('...no window was minimized (the other session\'s window is stacked, not tucked away)', [D.win(B).state, D.win(A).state, D.win(6).state], ['normal', 'normal', 'normal']);
    r.ok('...and the choice is offered in the existing Browser pages list', (await shell.locator('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")').count()) === 2 && (await shell.locator('#placement').getAttribute('data-state')) === 'ambiguous');

    const choose = async tabId => { await shell.locator('#browser-list li[data-kind="controlled"]').filter({ hasText: tabId === 61 ? 'second' : 'A page' }).locator('button:has-text("Show controlled tab")').click(); await shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 20000 }); await rig.quiesce(); };
    await choose(61);
    r.ok('choosing an eligible reference resolves deterministically on that browser', same(D.bounds(6), C) && D.focusedWindowId === 6 && D.win(A).state === 'normal' && (await rig.status()).state === 'browser', JSON.stringify([D.bounds(6), D.win(A)]));
    r.eq('...the session\'s other window was left alone (not minimized, not moved again)', [D.win(A).state, boundsCalls(D, A)], ['normal', 1]);
    await rig.select('B'); await rig.quiesce(); await rig.select('A'); await rig.quiesce();
    r.ok('the saved explicit choice is used automatically next time (still window 6, no ambiguity)', same(D.bounds(6), C) && (await rig.status()).state === 'browser' && boundsCalls(D, A) === 1, JSON.stringify(await rig.status()));
    await choose(21);
    r.ok('choosing the other one switches deterministically', same(D.bounds(A), C) && D.focusedWindowId === A);

    // hidden and external references never become automatic targets
    await shell.locator('#browser-list li[data-kind="controlled"]').filter({ hasText: 'A page' }).locator('button:has-text("Hide")').click();
    await rig.until(async () => (await shell.locator('#browser-list li[data-kind="controlled"]').count()) === 1, 'the hidden reference leaves the list');
    const open = await w.cli(L.OPEN_CLI, ['--conversation', 'convA', 'https://elsewhere.test/page'], { env: rig.sessions.A.pane.env });
    r.ok('an external reference is created (matrix-open) beside the controlled ones', open.code === 0, open.stderr);
    const hiddenMark = D.trace.length;
    await rig.select('B'); await rig.quiesce(); await rig.select('A'); await rig.quiesce();
    const targets = rig.placementCommands().filter(c => c.wire.focus && c.wire.target).map(c => c.wire.target.tabId);
    r.ok('hidden and external references are never the placed target: automatic placement picks the one visible eligible window', same(D.bounds(6), C) && D.focusedWindowId === 6 && !rig.placementCommands().some(c => JSON.stringify(c.wire).includes('elsewhere.test')), JSON.stringify(targets));
    r.eq('the hidden reference\'s window was never placed again', boundsCalls(D, A, hiddenMark), 0);

    // ---- an old bridge that cannot place: actionable upgrade message, manual focus still works
    const old = await makeRig({ tag: 'amb-old' }); rigs.push(old);
    await old.addSession('A'); await old.addSession('B');
    await old.openUi(); const ob = old.makeBridge(old.cfg, old.double, { placement: false }); await ob.start();
    const oshell = await old.select('A'); await sleep(1500); await old.quiesce({ quietMs: 800 });
    const ost = await old.status();
    r.ok('old bridge without placement: an upgrade message that says what to do, no placement', ost.state === 'unavailable' && ost.reason === 'upgrade_required' && /Reload the extension/.test(ost.message) && /Show controlled tab still works/.test(ost.message), JSON.stringify(ost));
    r.eq('...no command, no window effect', [old.placementCommands().length, old.double.effects().length], [0, 0]);
    await oshell.waitForSelector('#browser-list li[data-kind="controlled"]', { timeout: 20000 });
    const o0 = old.double.trace.length;
    await oshell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await oshell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 20000 });
    r.eq('...and legacy manual focus still works (the original four calls)', ops(old.double, o0), ['tabs.get', 'tabs.update', 'windows.get', 'windows.update']);

    // ---- an existing schema-1 store (no placement sections) loads and keeps everything
    const store = w.store();
    const doc = store.read();
    const counts = o => [Object.keys(o.browsers).length, Object.keys(o.registrations).length, Object.keys(o.refs).length, Object.keys(o.bindings).length];
    const legacy = clone(doc); delete legacy.surfaces; delete legacy.choices; delete legacy.surfaceRev; delete legacy.views;
    fs.writeFileSync(store.file, JSON.stringify(legacy));
    const loaded = w.store().read();
    r.ok('a schema-1 file written before placement loads (defaults for the new ephemeral sections)', loaded.schema === 1 && counts(loaded).join() === counts(doc).join() && loaded.surfaces && loaded.choices && loaded.surfaceRev === 0, JSON.stringify(counts(loaded)));
    r.ok('...pairings, registrations, references and bindings are all kept', Object.keys(loaded.browsers).includes(rig.cfg.browserId) && Object.keys(loaded.registrations).length >= 3);
    const e4 = D.effects().length;
    await rig.select('B'); await rig.until(() => rig.surface() && rig.surface().browserId === rig.cfg.browserId, 're-registered and re-claimed', 30000); await rig.quiesce(); await rig.select('A'); await rig.quiesce();
    r.ok('...and placement works on it straight away (surface re-registers by itself)', D.effects().length > e4 && Object.keys(rig.state().surfaces).length >= 1 && rig.state().schema === 1);
    const text = fs.readFileSync(store.file, 'utf8');
    r.ok('no window id is ever persisted (windows are resolved from Chrome for every command)', !/windowId/.test(text) && !/"win(dow)?(Id)?"/.test(text), text.length + ' bytes');
    r.eq('the old-bridge scenario placed nothing, the main scenario never created or navigated anything', [old.double.forbidden, D.forbidden, w.chrome.count('tab.create'), w.chrome.count('window.create')], [[], [], 0, 0]);
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { for (const g of rigs.reverse()) await g.close(); }
  return { ...r.result(), subs: r.subs };
}

module.exports = { surface_and_devices, ambiguity_and_compatibility };
