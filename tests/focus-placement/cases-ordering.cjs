'use strict';
// Placement::ordering - newest accepted selection wins at every asynchronous boundary. Every race is
// forced with a barrier (a held Chrome call, a held HTTP reply, a command delivered by hand), never
// with sleeps standing in for ordering.
const { L, makeRig, recorder, C, IDS, sleep } = require('./lib.cjs');
const { boundsCalls, focusCalls, same } = require('./cases-place.cjs');

const win = (D, id, from = 0) => D.trace.slice(from).filter(e => e.op === 'windows.update' && e.args.id === id).map(e => e.args.props);
const effectsOn = (D, ids, from = 0) => D.trace.slice(from).filter(e => (e.op === 'windows.update' || e.op === 'tabs.update') && ids.includes(e.args.id)).length;

async function ordering() {
  const r = recorder('Placement::ordering');
  const rig = await makeRig({ tag: 'order' });
  try {
    const D = rig.double; const A = IDS.A.win; const B = IDS.B.win;
    await rig.addSession('A'); await rig.addSession('B');
    await rig.openUi();
    const br = rig.makeBridge();                       // NOT running: commands are delivered by hand, in the order the case chooses
    await br.bridge.hello();
    const shell = await rig.openShell();
    await rig.claim(br);
    r.ok('the surface is bound to this browser/generation by the bridge itself', rig.surface().browserId === rig.cfg.browserId && rig.surface().boundGeneration === 1);
    const take = async () => (await rig.poll()).json.commands;
    const wait = async (fn, what) => rig.until(fn, what, 15000);
    const incOf = n => rig.sessions[n].inc;

    // ---- 1. a delayed session-resolution response for A arrives after B
    let gate; const held = new Promise(res => { gate = res; }); let aHeld = 0;
    await shell.route('**/__vc/api/session', async route => {
      const body = JSON.parse(route.request().postData() || '{}');
      if (body.session === 'sA') { aHeld += 1; await held; }
      await route.continue();
    });
    await rig.dpage.click('#selA');
    await wait(() => aHeld === 1, 'A session resolution held');
    await rig.dpage.click('#selB');
    await wait(() => rig.surface().intent && rig.surface().intent.incarnation === incOf('B'), 'B accepted');
    const cmdsB1 = await wait(async () => { const c = await take(); return c.length ? c : false; }, 'B command');
    gate(); await sleep(600); await shell.unroute('**/__vc/api/session');
    for (const c of cmdsB1) await rig.deliver(br, c);
    await rig.quiesce({ quietMs: 600 });
    r.eq('delayed A resolution: the settled intent is B', rig.surface().intent.incarnation, incOf('B'));
    r.eq('...B is placed at the companion rectangle and A (eligible) is stacked behind it, normal', [D.bounds(B), D.win(A).state, same(D.bounds(A), C)], [C, 'normal', true]);
    r.ok('...the stale A reply never produced an A command or an A effect', !rig.placementCommands().some(c => c.wire.target && c.wire.target.tabId === IDS.A.tab && c.wire.focus) && boundsCalls(D, A) <= 1);
    r.eq('...the shell shows B (a late A callback set no UI state)', await shell.locator('#session-name').innerText(), 'sB');

    // ---- 2. a delayed A command arriving after B's
    await rig.dpage.click('#selA');
    const cmdA = await wait(async () => { const c = await take(); return c.length ? c : false; }, 'A command');
    await rig.dpage.click('#selB');
    const cmdB = await wait(async () => { const c = await take(); return c.length ? c : false; }, 'B command (2)');
    const rev = c => c[0].revision;
    r.ok('server: B\'s revision is newer than A\'s', rev(cmdB) > rev(cmdA));
    r.eq('server: the delivered older A command was cancelled when B was accepted', rig.placementCommands().find(c => c.id === cmdA[0].id).state, 'failed');
    const n0 = D.trace.length;
    const resB = await rig.deliver(br, cmdB[0]);
    const nB = D.trace.length;
    const resAlate = await br.bridge.handleCommand(cmdA[0]);               // A's command shows up late
    r.ok('B runs; the late A command is refused as stale with no Chrome call at all', resB.ok === true && resAlate.ok === false && resAlate.reason === 'stale_revision' && D.trace.length === nB, JSON.stringify([resB.reason, resAlate]));
    r.eq('settled: B at the rectangle, A stacked behind it (normal)', [D.bounds(B), D.win(A).state, same(D.bounds(A), C)], [C, 'normal', true]);
    r.eq('...A got no placement effect after B\'s', effectsOn(D, [A, IDS.A.tab], nB), 0);

    // ---- 3. an A Chrome read awaiting when B arrives
    await rig.dpage.click('#selA');
    const cmdA3 = await wait(async () => { const c = await take(); return c.length ? c : false; }, 'A command (3)');
    const hold = D.hold('tabs.get', a => a.id === IDS.A.tab);
    const aP = br.bridge.handleCommand(cmdA3[0]);
    await hold.reachedP;                                                   // A is now blocked inside its Chrome read of A's tab
    await rig.dpage.click('#selB');
    const cmdB3 = await wait(async () => { const c = await take(); return c.length ? c : false; }, 'B command (3)');
    const n3 = D.trace.length;
    const bP = rig.deliver(br, cmdB3[0]);                           // B is accepted by the guard now, queued behind A
    await sleep(300);
    r.eq('B has not run yet: effects are serialised behind A', D.trace.length, n3);
    hold.release();
    const [resA3, resB3] = await Promise.all([aP, bP]);
    r.ok('the awaiting A operation noticed supersession after its read and did nothing', resA3.ok === false && resA3.reason === 'superseded' && effectsOn(D, [A, IDS.A.tab], n3 - 1) === 0, JSON.stringify(resA3));
    r.ok('B then ran to completion', resB3.ok === true && same(D.bounds(B), C) && D.win(A).state === 'normal', JSON.stringify([resB3.reason, D.win(A)]));
    await rig.quiesce({ quietMs: 400 });
    const stale = rig.placementCommands().find(c => c.id === cmdA3[0].id);
    r.ok('Matrix did not record a superseded A as applied state', stale && stale.state === 'failed' && rig.surface().applied.selectionKey !== null && rig.surface().last.revision === cmdB3[0].revision, JSON.stringify(stale && stale.result));

    // ---- 4. a newer documents intent queued during A's placement: settled state is documents
    D.windows.get(A).left = 10;                                            // fixture: A was moved away, so placing it needs a geometry call
    await rig.dpage.click('#selA');
    const cmdA4 = await wait(async () => { const c = await take(); return c.length ? c : false; }, 'A command (4)');
    const holdW = D.hold('windows.update', a => a.id === A && a.props.left !== undefined);
    const a4P = br.bridge.handleCommand(cmdA4[0]);
    await holdW.reachedP;                                                  // A's geometry update is in flight
    await rig.dpage.click('#companion-open');                              // the Documents control
    const cmdDoc = await wait(async () => { const c = await take(); return c.length ? c : false; }, 'documents command');
    r.ok('the documents command is a newer revision in documents mode', cmdDoc[0].revision > cmdA4[0].revision && cmdDoc[0].mode === 'documents' && cmdDoc[0].target === null, JSON.stringify(cmdDoc[0]).slice(0, 200));
    const docP = rig.deliver(br, cmdDoc[0]);
    // barrier: the guard has accepted the documents revision (persisted) while A's call is still held
    await wait(() => br.sess.placement && br.sess.placement.surfaces[rig.surface().id].revision === cmdDoc[0].revision, 'documents revision accepted by the bridge guard');
    holdW.release();
    const [res4, resDoc] = await Promise.all([a4P, docP]);
    r.ok('the older A operation stopped after its in-flight call; documents ran after it', res4.ok === false && res4.reason === 'superseded' && resDoc.ok === true, JSON.stringify([res4.reason, resDoc.reason]));
    await rig.quiesce({ quietMs: 400 });
    const st4 = await rig.status();
    r.ok('settled state is documents: companion in front, mode documents', st4.mode === 'documents' && st4.state === 'documents' && D.focusedWindowId === 100, JSON.stringify(st4));

    // ---- 5. replay after recreating the MV3 core over the same session storage
    const effectsBefore = D.effects().length; const traceBefore = D.trace.length;
    const reborn = rig.makeBridge(rig.cfg, D, { sessionStore: br.sess });
    await reborn.bridge.hello();
    r.eq('the recreated core keeps the same connection generation (same boot id in session storage)', reborn.bridge.state().generation, br.bridge.state().generation);
    const reB = await reborn.bridge.handleCommand(cmdB3[0]);
    const reA = await reborn.bridge.handleCommand(cmdA[0]);
    const reDoc = await reborn.bridge.handleCommand(cmdDoc[0]);
    r.ok('re-delivering a completed placement does nothing new', reDoc.duplicate === true && reDoc.ok === true, JSON.stringify(reDoc));
    r.ok('re-delivering the completed B placement and the old A revision does nothing new', reB.duplicate === true && reA.ok === false && reA.reason === 'stale_revision', JSON.stringify([reB, reA.reason]));
    r.eq('zero new Chrome calls of any kind from the replays', D.trace.length, traceBefore);
    r.eq('zero new effects', D.effects().length, effectsBefore);
    r.ok('the ordering state lives in the browser-session store', !!br.sess.placement && !!br.sess.placement.surfaces[rig.surface().id]);

    // ---- 6. a new browser generation invalidates the surface and every tab id
    const saved = JSON.stringify(rig.surface().boundGeneration);
    rig.sessionStore[rig.cfg.browserId] = {};                                // a browser restart clears chrome.storage.session
    const restarted = rig.makeBridge(rig.cfg, D, { sessionStore: rig.sessionStore[rig.cfg.browserId] });
    await restarted.bridge.hello();
    r.eq('hello after restart: generation advanced', [saved, restarted.bridge.state().generation], ['1', 2]);
    const st6 = await rig.status();
    r.ok('the old surface binding is void until the new generation finds the tab again', st6.canPlace === false && st6.reason === 'surface_not_found', JSON.stringify(st6));
    const tr6 = D.trace.length;
    const oldCmd = await restarted.bridge.handleCommand(cmdB3[0]);
    r.ok('an old-generation command is refused before any Chrome access', oldCmd.ok === false && oldCmd.reason === 'generation_mismatch' && D.trace.length === tr6, JSON.stringify(oldCmd));
    await rig.observe('A');                                                  // refs from generation 1 are stale: a fresh observation repairs them
    await restarted.bridge.pollOnce(300);                                    // sees the hint, finds the tab, claims under generation 2
    r.ok('the surface is claimed again under the new generation', rig.surface().boundGeneration === 2 && rig.surface().browserId === rig.cfg.browserId, JSON.stringify([rig.surface().boundGeneration]));
    const st7 = await rig.status();
    r.ok('and the companion reports its mode again (documents survives a generation change)', st7.mode === 'documents', JSON.stringify(st7));
    r.eq('no forbidden Chrome call in any ordering scenario', D.forbidden, []);
    r.eq('no Chrome call was rejected by the double', D.trace.filter(e => e.error || e.fault).length, 0);
    r.ok('no unhandled promise rejection anywhere', require('./lib.cjs').unhandled.length === 0, require('./lib.cjs').unhandled.join('|').slice(0, 300));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await rig.close(); }
  return { ...r.result(), subs: r.subs };
}

module.exports = { ordering };
