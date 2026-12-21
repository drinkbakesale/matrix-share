'use strict';
// Placement::place_and_switch, ownership, new_inventory, documents.
const fs = require('fs');
const path = require('path');
const { L, makeRig, recorder, C, U, IDS, PNG, sleep } = require('./lib.cjs');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const winUpdates = (D, id) => D.trace.filter(e => e.op === 'windows.update' && e.args.id === id).map(e => e.args.props);
const forbiddenNone = (r, D, rig, name) => {
  r.eq(`${name}: zero forbidden Chrome calls (create/remove/move/group/ungroup/navigate/scripting)`, D.forbidden, []);
  r.eq(`${name}: no Chrome call was rejected by the double's state/bounds rules`, D.trace.filter(e => e.error || e.fault).map(e => `${e.op} ${e.error || e.fault}`), []);
  const ch = rig.w.chrome;
  r.eq(`${name}: no tab/window was created or navigated through Claude's transport`, [ch.count('tab.create'), ch.count('window.create'), ch.count('tab.navigate')], [0, 0, 0]);
};

async function place_and_switch() {
  const r = recorder('Placement::place_and_switch');
  const rig = await makeRig({ tag: 'pls' });
  try {
    const D = rig.double;
    await rig.addSession('A'); await rig.addSession('B');
    await rig.openUi();
    const br = rig.makeBridge(); await br.start();
    const A = IDS.A.win; const B = IDS.B.win;
    const before = D.snapshot();
    r.ok('fixture: A and B each own a separate controlled group/window; P, desktop and U exist', D.windows.has(A) && D.windows.has(B) && A !== B && D.windows.has(110) && D.windows.has(101) && D.windows.has(111));

    await rig.select('A'); await rig.quiesce();
    r.ok('the companion window is the real shell popup in the seeded rectangle', rig.shell && D.windows.has(100) && same(D.bounds(100), C), JSON.stringify(D.bounds(100)));
    r.eq('select A: A is exactly at the companion rectangle (negative left kept)', D.bounds(A), C);
    r.ok('select A: A is normal and focused', D.win(A).state === 'normal' && D.focusedWindowId === A, JSON.stringify(D.win(A)));
    r.eq('select A: B is stacked at the same rectangle behind A and never minimized', [D.win(B).state, same(D.bounds(B), C)], ['normal', true]);
    r.ok('select A: the companion window is still open, untouched (bounds, state, tab, no group)', rig.companionIntact() && same(D.bounds(100), C) && D.win(100).state === 'normal');
    r.ok('select A: A\'s selected tab was activated', D.tabs.get(IDS.A.tab).active === true);
    r.eq('select A: every tab id/window/group/url is unchanged', D.snapshot(), before);
    forbiddenNone(r, D, rig, 'select A');
    const st1 = await rig.status();
    r.ok('Matrix reports the placement as settled, exact and successful', st1.state === 'browser' && st1.settled && st1.result && st1.result.ok && st1.result.exact === true, JSON.stringify(st1));

    const n0 = D.trace.length;
    await rig.select('B'); await rig.quiesce();
    r.eq('select B: B is at the companion rectangle', D.bounds(B), C);
    r.ok('select B: B is normal and focused; A stays stacked at the rectangle (normal, not minimized)', D.win(B).state === 'normal' && D.focusedWindowId === B && D.win(A).state === 'normal' && same(D.bounds(A), C), JSON.stringify([D.win(B), D.win(A)]));
    const bUp = D.trace.slice(n0).filter(e => e.op === 'windows.update' && e.args.id === B).map(e => e.args.props);
    r.eq('select B: B is already stacked at the rectangle, so the only effect on it is the final raise', bUp, [{ focused: true }]);
    r.ok('select B: companion intact', rig.companionIntact() && !D.trace.some(e => e.op.startsWith('windows.update') && e.args.id === 100 && e.args.props.state === 'minimized'));
    r.eq('select B: tabs/groups/windows unchanged', D.snapshot(), before);
    forbiddenNone(r, D, rig, 'select B');

    // From every non-normal state the window is normalised first, then placed.
    for (const state of ['minimized', 'maximized', 'fullscreen']) {
      await rig.select('B'); await rig.quiesce();             // leave A tucked
      D.windows.get(A).state = state;                          // fixture: the user left A in this state
      const m = D.trace.length;
      await rig.select('A'); await rig.quiesce();
      const ups = D.trace.slice(m).filter(e => e.op === 'windows.update' && e.args.id === A).map(e => e.args.props);
      r.eq(`A starting ${state}: normalised, then exact geometry, then (last) the raise - never state with bounds`, ups.slice(0, 3), [{ state: 'normal' }, { ...C }, { focused: true }]);
      r.ok(`A starting ${state}: ends normal at the exact rectangle`, D.win(A).state === 'normal' && same(D.bounds(A), C) && D.focusedWindowId === A, JSON.stringify(D.win(A)));
    }
    r.eq('state permutations changed no tab identity', D.snapshot(), before);
    forbiddenNone(r, D, rig, 'all permutations');

    // The double itself refuses impossible combinations, so the passes above are not an artefact.
    const refuses = async p => { try { await D.chrome.windows.update(B, p); return false; } catch { return true; } };
    D.windows.get(B).state = 'normal';
    r.ok('double: bounds together with state:maximized is rejected', await refuses({ state: 'maximized', left: 0, top: 0, width: 400, height: 300 }));
    D.windows.get(B).state = 'minimized';
    r.ok('double: bounds on a minimized window and focusing a minimized window are rejected', await refuses({ left: 1, top: 1, width: 400, height: 300 }) && await refuses({ focused: true }));
    D.windows.get(B).state = 'normal';
    r.ok('double: nonfinite or nonpositive geometry is rejected', await refuses({ width: 0 }) && await refuses({ left: NaN }));
    r.ok('double: windows.remove and tabs.create/remove/group are unavailable and recorded (windows.create and tabs.move exist only for a user tab)', await (async () => { const n = D.forbidden.length; for (const f of [() => D.chrome.windows.remove(1), () => D.chrome.tabs.create({}), () => D.chrome.tabs.remove(1), () => D.chrome.tabs.group({})]) { try { await f(); } catch { /* expected */ } } return D.forbidden.length === n + 4; })());
    D.forbidden.length = 0;
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await rig.close(); }
  return { ...r.result(), subs: r.subs, trace: null };
}


const touched = (D, ids, from = 0) => D.trace.slice(from).filter(e => (e.op === 'windows.update' && ids.includes(e.args.id)) || (e.op === 'tabs.update' && ids.includes(e.args.id))).length;
const boundsCalls = (D, id, from = 0) => D.trace.slice(from).filter(e => e.op === 'windows.update' && e.args.id === id && e.args.props.left !== undefined).length;
const focusCalls = (D, id, from = 0) => D.trace.slice(from).filter(e => e.op === 'windows.update' && e.args.id === id && e.args.props.focused === true).length;

async function ownership() {
  const r = recorder('Placement::ownership');
  const rig = await makeRig({ tag: 'own' });
  try {
    const D = rig.double; const A = IDS.A.win; const B = IDS.B.win;
    await rig.addSession('A'); await rig.addSession('B');
    await rig.openUi(); const br = rig.makeBridge(); await br.start();
    const before = D.snapshot();
    const bystanders = [110, 101, 111];            // personal P, desktop D, unrelated U (same title and URL as A)
    const bystanderTabs = [910, 901, 911];
    const lookAlike = D.tabView(D.tabs.get(911));
    r.ok('fixture: U has the same URL and title as A, in no controlled group', lookAlike.url === U.A && lookAlike.title === 'Alpha dashboard' && lookAlike.groupId === -1);

    await rig.select('A'); await rig.quiesce();
    r.ok('placing A: P, D and U are never touched (no window or tab update targets them)', touched(D, bystanders) + touched(D, bystanderTabs) === 0 && D.bounds(110) && D.win(110).state === 'normal' && D.win(101).state === 'normal' && D.win(111).state === 'normal');
    r.eq('placing A: only A and B windows were affected', [...new Set(D.effects().map(e => e.args.id))].sort(), [3, 4, 21, 100].sort());
    r.eq('A at the rectangle, B stacked behind it at the same rectangle (not minimized)', [D.bounds(A), D.win(B).state, same(D.bounds(B), C)], [C, 'normal', true]);

    // recycled tab id, wrong GROUP, in a tuck candidate: that window is not minimized
    await rig.select('B'); await rig.quiesce();                                // A tucked, B placed
    D.tabs.get(IDS.A.tab).groupId = 99;                                         // Chrome recycled A's recorded tab id into another group
    D.windows.get(A).state = 'normal';
    const n1 = D.trace.length;
    await rig.select('B'); // same session: no new selection, nothing happens
    await sleep(500);
    r.eq('repeating the same selection does nothing at all', D.trace.length, n1);
    await rig.select('A'); await rig.quiesce();                                 // select A: target tab 21 has the wrong group now
    const stA = await rig.status();
    r.ok('selected tab recycled into another group: refused with an actionable reason, window untouched', stA.state === 'failed' && stA.reason === 'group_changed' && boundsCalls(D, A, n1) === 0 && D.trace.slice(n1).filter(e => e.op === 'tabs.update' && e.args.id === IDS.A.tab).length === 0, JSON.stringify(stA));
    r.ok('...and nothing else was minimized or moved on its behalf', D.win(B).state === 'normal' && touched(D, bystanders, n1) === 0, JSON.stringify(D.win(B)));
    D.tabs.get(IDS.A.tab).groupId = IDS.A.group;
    // the selected tab moved to another page inside its group (user decision 2026-11-18: pages change
    // address as they are used; identity is tab id + controlled group + browser generation)
    D.tabs.get(IDS.B.tab).url = 'https://other.test/next-page';
    await rig.select('B'); await rig.quiesce();
    const stB = await rig.status();
    r.ok('selected tab that moved to another page in its group is still placed', stB.state !== 'failed' && same(D.bounds(B), C), JSON.stringify(stB));
    const n2 = D.trace.length;
    await rig.select('A'); await rig.quiesce();
    const lastA = rig.surface().last;
    r.ok('...and as a stacked candidate it is still handled (same group), not skipped', D.win(B).state === 'normal' && same(D.bounds(B), C) && !lastA.skipped.some(x => x.reason === 'candidate_changed'), JSON.stringify([D.win(B), lastA.skipped]));
    r.ok('...and the valid selected target was still placed', same(D.bounds(A), C) && boundsCalls(D, A, n2) <= 1);
    D.tabs.get(IDS.B.tab).url = U.B;
    D.win(B).state = 'normal';

    // shared / conflicting ownership in a tuck candidate window
    D.addTab({ id: 520, windowId: B, groupId: -1, url: 'https://personal.test/stray', title: 'stray' });
    await rig.select('B'); await rig.quiesce();
    r.ok('selected window that also holds a personal tab: the personal tab is moved to another user window first, then B is placed', D.tabs.get(520).windowId !== B && D.evacuations.some(e => e.tabId === 520 && e.op === 'tabs.move') && same(D.bounds(B), C), JSON.stringify([D.tabs.get(520), D.evacuations]));
    D.tabs.delete(520);
    await rig.select('A'); await rig.quiesce();
    D.addTab({ id: 520, windowId: B, groupId: -1, url: 'https://personal.test/stray', title: 'stray' });
    D.windows.get(B).state = 'normal';
    await rig.select('B'); await rig.select('A'); await rig.quiesce();
    r.ok('a stacked candidate window with a foreign tab: the foreign tab is moved out first, then the window is stacked at the rectangle', D.win(B).state === 'normal' && D.tabs.get(520).windowId !== B && same(D.bounds(B), C), JSON.stringify([D.tabs.get(520), D.bounds(B)]));
    const stShared = await rig.status();
    r.ok('the companion reports an ordinary placed browser view (nothing was skipped as unsafe)', stShared.state === 'browser' && !/could not be/.test(stShared.message || ''), stShared.message);
    D.tabs.delete(520);
    D.addTab({ id: 521, windowId: B, groupId: 12, url: 'https://elsewhere.test/', title: 'another session group' });
    D.windows.get(B).state = 'normal';
    await rig.select('B'); await rig.select('A'); await rig.quiesce();
    r.ok('a tab in a group NO session reported is the user\'s: it is moved out of the stacked window, which stays normal at the rectangle', D.win(B).state === 'normal' && D.tabs.get(521).windowId !== B && same(D.bounds(B), C), JSON.stringify(D.tabs.get(521)));
    D.tabs.delete(521);

    // duplicate inventory: another session's recorded group resolves to the SELECTED window (the same
    // Chrome group reported twice): that candidate is never tucked, the selected window stays up
    await rig.select('B'); await rig.quiesce();
    await rig.addSession('D', { window: false });
    rig.w.chrome.seed('convD', [{ id: IDS.A.tab, title: 'dup', url: U.A }], { groupId: IDS.A.group });
    await rig.observe('D');
    D.windows.get(B).state = 'normal';
    const m = D.trace.length;
    await rig.select('A'); await rig.quiesce();
    const aMin = D.trace.slice(m).filter(e => e.op === 'windows.update' && e.args.id === A && e.args.props.state === 'minimized').length;
    r.ok('selected window is never tucked even when a duplicate inventory candidate resolves to it (skipped as selected_window)', D.win(A).state === 'normal' && aMin === 0 && same(D.bounds(A), C) && rig.surface().last.skipped.some(x => x.reason === 'selected_window'), JSON.stringify([D.win(A), rig.surface().last.skipped]));

    // authority comes only from authorised inventories: arbitrary ids submitted by the page are ignored
    const n3 = D.trace.length;
    const probe = await rig.shell.evaluate(async () => {
      const r = await fetch('/__vc/api/placement', { method: 'POST', headers: { 'X-VC-Local': '1', 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ marker: window.__vcPlacement.marker(), incarnation: 'si_' + '0'.repeat(32), revision: 1, mode: 'browser', windowId: 110, tabId: 910, tuck: [{ tabId: 910, groupId: -1, url: 'https://personal.test/inbox' }] }) });
      return r.status;
    });
    r.ok('a page-submitted window/tab/tuck list is not part of any request the helper forwards', [409, 404, 422].includes(probe) && touched(D, bystanders.concat(bystanderTabs), n3) === 0, String(probe));
    const wires = rig.placementCommands().map(c => JSON.stringify(c.wire));
    r.ok('no recorded command ever named a personal, desktop or unrelated tab', wires.every(x => !/"tabId":(910|901|911)\b/.test(x)) && wires.length > 0);
    r.eq('tab ids/windows/groups never changed across all ownership cases', D.snapshot().filter(t => [21, 51, 901, 910, 911].includes(t[0])).map(t => t.slice(0, 3)), before.filter(t => [21, 51, 901, 910, 911].includes(t[0])).map(t => t.slice(0, 3)));
    forbiddenNone(r, D, rig, 'ownership');
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await rig.close(); }
  return { ...r.result(), subs: r.subs };
}

async function new_inventory() {
  const r = recorder('Placement::new_inventory');
  const rig = await makeRig({ tag: 'newinv' });
  try {
    const D = rig.double; const A = IDS.A.win; const B = IDS.B.win;
    await rig.addSession('A', { window: false }); await rig.addSession('B');
    await rig.openUi(); const br = rig.makeBridge(); await br.start();
    const before = D.snapshot();
    await rig.select('A'); await rig.quiesce();
    r.ok('A has no controlled window: the companion (documents) is shown and focused', focusCalls(D, 100) >= 1 && D.win(100).state === 'normal', JSON.stringify(D.trace.map(e => e.op + JSON.stringify(e.args.props || ''))));
    r.eq('...and the other session B was pulled onto the companion rectangle by the startup sweep (never minimized)', [D.win(B).state, same(D.bounds(B), C)], ['normal', true]);
    const st = await rig.status();
    r.ok('...with an honest state (no controlled window), not a placement claim', st.state === 'no_window' && /no controlled browser window/.test(st.message), JSON.stringify(st));
    r.eq('...and no browser was created', [rig.w.chrome.count('tab.create'), rig.w.chrome.count('window.create')], [0, 0]);
    r.eq('...and the only geometry update was that one sweep pull of B (nothing else moved)', D.trace.filter(e => e.op === 'windows.update' && e.args.props.left !== undefined).map(e => e.args.id), [B]);

    // The companion is hidden/covered: its own page must not be what notices a new window.
    await rig.shell.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
    const shellCalls = []; rig.shell.on('request', q => { if (/\/__vc\/api\/(placement|browser|session|companion)/.test(q.url())) shellCalls.push(q.url()); });
    await sleep(300);
    shellCalls.length = 0;
    rig.openWindow('A'); await rig.observe('A');                      // Claude's post-tool hook delivers a fresh authenticated inventory
    await rig.quiesce();
    r.eq('hidden shell: the NEW verified A window occupies the companion rectangle', D.bounds(A), C);
    r.ok('...focused and normal', D.win(A).state === 'normal' && D.focusedWindowId === A);
    r.eq('...placed once (one geometry call)', boundsCalls(D, A), 1);
    r.eq('...with no help from the covered page (it made no placement/browser/session requests)', shellCalls, []);
    r.eq('...no user reselection happened (still one accepted selection revision)', new Set(rig.placementCommands().map(c => c.revision)).size, 1);

    // identical and URL/title-only inventories cause no further effect
    const n = D.effects().length; const calls0 = D.trace.length;
    await rig.observe('A'); await rig.observe('A'); await rig.observe('A'); await rig.quiesce({ quietMs: 600 });
    r.eq('repeated identical inventories cause no repeated effect', D.effects().length, n);
    const g = rig.w.chrome.groups.get('convA'); g.tabs[0].url = 'https://alpha.test/dashboard?tab=2'; g.tabs[0].title = 'Alpha, renamed';
    D.setUrl(IDS.A.tab, 'https://alpha.test/dashboard?tab=2');
    await rig.observe('A'); await rig.quiesce({ quietMs: 600 });
    r.eq('an ordinary URL/title inventory refresh does not focus or move A again', D.effects().length, n);
    r.ok('...but the stored page data is current (the next placement would use the new URL)', Object.values(rig.state().refs).some(x => x.tabId === IDS.A.tab && x.confirmedUrl.endsWith('tab=2')));

    // a background session group appears while A is selected: tuck it, leave A alone
    await rig.addSession('C', { window: true, observe: false });
    const aBounds = boundsCalls(D, A); const aFocus = focusCalls(D, A);
    await rig.observe('C'); await rig.quiesce();
    r.eq('a new background session group is stacked at the rectangle once verified (never minimized)', [D.win(IDS.C.win).state, same(D.bounds(IDS.C.win), C)], ['normal', true]);
    r.ok('...without moving the selected window; A is only re-raised so it stays in front', boundsCalls(D, A) === aBounds && focusCalls(D, A) >= aFocus, JSON.stringify([boundsCalls(D, A), focusCalls(D, A), aBounds, aFocus]));
    r.ok('...and the companion stays put', rig.companionIntact() && same(D.bounds(100), C));

    // last tab closed through the supported flow, then a new group is observed
    const pane = rig.sessions.A.pane;
    D.removeWindow(A);                                                 // Chrome removes the empty group's window when its last tab closes
    rig.w.chrome.dropGroup('convA');
    await rig.w.runHooks(pane, 'PostToolUse', `${L.PREFIX}tabs_close_mcp`, { session_id: 'convA', tool_input: { tabId: IDS.A.tab }, tool_response: [{ type: 'text', text: `Closed tab ${IDS.A.tab}. Group is now empty (auto-removed).` }] });
    await rig.quiesce({ quietMs: 600 });
    const bIdx = rig.state().bindings; const bA = Object.values(bIdx).find(x => x.conversationId === 'convA');
    r.ok('the session\'s own close is recorded as tidying up (not a lost window)', bA && bA.groupLostAt === null && (bA.closedGroups || []).includes(IDS.A.group), JSON.stringify(bA && [bA.groupLostAt, bA.closedGroups]));
    const st2 = await rig.status();
    r.ok('nothing is placed for the closed group; documents are shown', st2.state === 'no_window', JSON.stringify(st2));
    const newIds = { tab: 31, group: 17, win: 30 };
    rig.openWindow('A', [{ id: 31, url: 'https://alpha.test/new', title: 'A again' }], newIds);
    const p0 = D.trace.length;
    await rig.observe('A'); await rig.quiesce();
    r.eq('a new group for the selected session is placed on its own, at the companion rectangle', D.bounds(30), C);
    r.ok('...once, with no recovery request', boundsCalls(D, 30, p0) === 1 && D.win(30).state === 'normal' && D.focusedWindowId === 30);
    r.eq('...and no browser was created by the application', [rig.w.chrome.count('tab.create'), rig.w.chrome.count('window.create'), rig.w.chrome.count('tab.navigate')], [0, 0, 0]);
    r.eq('no forbidden Chrome call at any point', D.forbidden, []);
    r.eq('no rejected Chrome call', D.trace.filter(e => e.error || e.fault).length, 0);
    r.ok('fixture tabs other than those the case itself created or closed are unchanged', before.filter(t => t[0] === 51).length === 1 && D.snapshot().some(t => t[0] === 51 && t[1] === B));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await rig.close(); }
  return { ...r.result(), subs: r.subs };
}

async function documents() {
  const r = recorder('Placement::documents');
  const rig = await makeRig({ tag: 'docs' });
  try {
    const D = rig.double; const A = IDS.A.win; const B = IDS.B.win; const w = rig.w;
    await rig.addSession('A'); await rig.addSession('B');
    // a real file output and an image output for A (the existing companion feature must keep working)
    const html = path.join(w.proj, 'page.html'); fs.writeFileSync(html, '<!doctype html><title>file tab</title><h1 id="m">from a file</h1>');
    const img = path.join(w.proj, 'pic.png'); fs.writeFileSync(img, PNG);
    const ev = await w.paneEvidence(rig.sessions.A.pane);
    for (const [id, f] of [['file-1', html], ['img-1', img]]) {
      const reg = await w.env.req('POST', '/outputs', { token: rig.token, body: { evidence: ev, event: { id, source: 'write' }, locator: { type: 'file', path: f } } });
      r.ok(`output ${id} registered for A`, reg.status === 200 || reg.status === 201, JSON.stringify(reg.json));
    }
    await rig.openUi(); const br = rig.makeBridge(); await br.start();
    const shell = await rig.select('A'); await rig.quiesce();
    await shell.waitForFunction(() => document.querySelectorAll('.tab').length >= 2, null, { timeout: 25000 });
    r.eq('browser mode: A placed at the companion rectangle', D.bounds(A), C);
    r.eq('the companion still lists the file and image outputs beside the browser page', await shell.locator('.tab').count(), 2);
    const before = D.snapshot();
    const frameText = async () => { const f = shell.frames().find(x => x !== shell.mainFrame() && /\.localhost/.test(x.url())); return f ? f.evaluate(() => document.body.innerText).catch(() => '') : ''; };
    await shell.locator('.tab', { hasText: 'page.html' }).first().click().catch(() => shell.locator('.tab').first().click());
    await shell.waitForSelector('#render-state[data-state="rendered"]', { timeout: 25000 });
    const shownBefore = await frameText();

    const m = D.trace.length;
    await rig.dpage.click('#companion-open');
    await rig.until(async () => (await rig.status()).state === 'documents', 'documents mode');
    await rig.quiesce();
    r.eq('Documents control: the companion window is focused through the verified window path (once)', focusCalls(D, 100, m), 1);
    r.eq('...and no browser window was moved, placed or tucked by it', [boundsCalls(D, A, m), boundsCalls(D, B, m), touched(D, [A, B], m) - D.trace.slice(m).filter(e => e.op === 'windows.update' && [A, B].includes(e.args.id) && (e.args.props.state === 'minimized')).length], [0, 0, 0]);
    r.eq('...tab, group and window identities are unchanged', D.snapshot(), before);
    r.ok('...the selected file preview is still usable (rendered, same content)', (await shell.locator('#render-state').getAttribute('data-state')) === 'rendered' && (await frameText()) === shownBefore && /from a file/.test(shownBefore), shownBefore);
    r.eq('the companion reports documents mode', (await rig.status()).mode, 'documents');
    const effects0 = D.effects().length; const calls0 = D.trace.length;

    // repeated selection-message resend, reference refresh, inventory updates: no browser focus steal
    await rig.dpage.click('#selA'); await sleep(400); await rig.dpage.click('#selA');
    await rig.observe('A'); const g = w.chrome.groups.get('convA'); g.tabs[0].url = 'https://alpha.test/dashboard?tab=3'; D.setUrl(IDS.A.tab, g.tabs[0].url); await rig.observe('A');
    await sleep(4500);                                              // spans the 3 s browser-pages refresh and the resends
    await rig.quiesce({ quietMs: 800 });
    r.eq('resent selection, reference refresh and inventory updates cause no window effect at all', D.effects().length, effects0);
    r.eq('...and no Chrome call of any kind beyond reads', D.trace.slice(calls0).filter(e => e.op.endsWith('.update')).length, 0);
    r.eq('...the mode survived all of it', (await rig.status()).mode, 'documents');
    r.ok('...and the preview is still the same', (await frameText()) === shownBefore);

    // one click returns to the browser view at the companion bounds
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 20000 });
    await rig.quiesce();
    r.eq('Show controlled tab (once): A is back at the companion rectangle', D.bounds(A), C);
    r.eq('...with no geometry call at all (documents mode never moved it)', boundsCalls(D, A, calls0), 0);
    r.eq('...and the mode is browser again', (await rig.status()).mode, 'browser');
    // switching session resets the automatic browser choice and documents mode
    await rig.dpage.click('#companion-open'); await rig.until(async () => (await rig.status()).state === 'documents', 'documents again');
    await rig.select('B'); await rig.quiesce();
    r.ok('switching to another session returns to browser mode: B placed, A stacked behind it (not minimized)', same(D.bounds(B), C) && D.win(A).state === 'normal' && same(D.bounds(A), C) && (await rig.status()).mode === 'browser', JSON.stringify(await rig.status()));
    // the image output renders in the real UI; controlled pages are never framed
    await rig.select('A'); await rig.quiesce();
    await shell.waitForFunction(() => document.querySelectorAll('.tab').length >= 2, null, { timeout: 25000 });
    await shell.locator('.tab', { hasText: 'pic.png' }).first().click();
    await shell.waitForSelector('#render-state[data-state="rendered"]', { timeout: 25000 });
    r.ok('an image output still renders in the companion', true);
    const frameUrls = shell.frames().map(f => f.url());
    r.ok('no controlled third-party URL is framed in the companion', !frameUrls.some(u => /alpha\.test|beta\.test/.test(u)) && (await shell.locator('#browser-list iframe').count()) === 0, JSON.stringify(frameUrls));
    r.ok('...and nothing in the companion opened a new page', rig.ctx.pages().length === 2, String(rig.ctx.pages().length));
    r.eq('no forbidden Chrome call', D.forbidden, []);
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await rig.close(); }
  return { ...r.result(), subs: r.subs };
}

module.exports = { place_and_switch, ownership, new_inventory, documents, winUpdates, forbiddenNone, touched, boundsCalls, focusCalls, same };
