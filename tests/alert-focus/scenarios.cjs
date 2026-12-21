'use strict';
// The three Chromium scenarios of ChromiumAlert::{tab,file,same_session}. Each returns { setup, target, diag }:
// `setup` holds the preconditions (clickable session, two competing resources, real alert intake) and `target` the
// target-selection assertions. The SAME functions run against the pinned base (base_red) and the candidate: nothing
// here branches on which checkout it is running in.
const fs = require('fs');
const path = require('path');
const { openChrome, L, sleep } = require('./chrome.cjs');

const FOCUS = { left: 40, top: 30, width: 760, height: 520 };
const html = (title, marker) => `<!doctype html><html><head><title>${title}</title></head><body><h1 id="m">${marker}</h1></body></html>`;
const bounds = x => (x ? { left: x.left, top: x.top, width: x.width, height: x.height } : null);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const { FORBIDDEN, violations, focusCalls, finalFocusOk } = require('./predicates.cjs');

// Two sessions with real windows/groups; A is selected (real desktop click) with B focused. -> context
async function boot(tag, { files = false } = {}) {
  const c = await openChrome(tag);
  const { s, rig } = c;
  c.A = await s.addSession('sA'); c.B = await s.addSession('sB');
  c.fa = await c.makeGroup(['/a1', '/a2'], 60); c.fb = await c.makeGroup(['/b1', '/b2'], 90);
  await c.report('sA', c.fa, c.fa.tabIds[0]); await c.report('sB', c.fb, c.fb.tabIds[0]);
  if (files) {
    c.fileA = s.write('alpha.html', html('alpha', 'MARKER-ALPHA-7731')); c.fileB = s.write('beta.html', html('beta', 'MARKER-BETA-9154'));
    c.outA = await s.register('sA', c.fileA); c.outB = await s.register('sA', c.fileB);
    await s.pin('sA', c.outA);
  }
  await c.refreshSessions(); await c.waitRow('sA'); await c.waitRow('sB');
  await c.clickFirst('sA');
  const win = (await c.shellTab()).windowId;
  await c.fixtureBounds(win, FOCUS);
  await c.clickRow('sA');                       // re-place at the known companion rectangle
  await c.settle();
  await c.fixtureActivate(c.fa.tabIds[0]);
  await c.fixtureFocus(c.fb.winId);
  c.shellWin = win;
  await c.instrument();                          // application calls start here
  return c;
}

const shellState = async c => c.rig.shell.evaluate(() => ({
  selected: (document.querySelector('#tab-strip [role=tab][aria-selected=true]') || { dataset: {} }).dataset.outputId || null,
  render: (document.getElementById('render-state') || { dataset: {} }).dataset.state || null,
  tabs: [...document.querySelectorAll('#tab-strip [role=tab]')].map(t => ({ id: t.dataset.outputId, pinned: t.dataset.pinned, selected: t.getAttribute('aria-selected') })),
  banner: (document.getElementById('banner') || {}).textContent || '',
}));
const frameText = async (c, marker) => { for (const f of c.rig.shell.frames()) { try { if ((await f.evaluate(() => document.body ? document.body.textContent : '')).includes(marker)) return true; } catch { /* detached */ } } return false; };
const waitFor = (fn, what, ms = 30000) => L.H.waitFor(fn, { timeoutMs: ms, everyMs: 150, what });
const alertRaised = async (c, name) => { await waitFor(() => c.rig.dpage.evaluate(n => !!sessionAttention[n], name), 'the desktop to learn of the alert'); await sleep(300); };

async function tab() {
  const su = L.recorder('setup'); const tg = L.recorder('target'); const diag = {};
  const c = await boot('alert-tab');
  try {
    const { s, rig } = c;
    const aEntries = s.refs('sA'); const a2 = s.refOf('sA', c.fa.tabIds[1]);
    su.ok('two controlled references for each of A and B', aEntries.length === 2 && s.refs('sB').length === 2, JSON.stringify(aEntries.length));
    // Headless Chromium has no window manager, so getLastFocused is not a faithful "who is in front"; the fixture's own
    // ordered log shows B's focus was the last focusing step before the application acted.
    diag.lastFocusedBefore = await c.lastFocused();
    su.ok('A1 is the active tab of A and the fixture left B as the last window it focused', (await c.tabsNow()).find(t => t.id === c.fa.tabIds[0]).active && (c.fixture.filter(x => x.op === 'focus').pop() || {}).winId === c.fb.winId, JSON.stringify(c.fixture.slice(-2)));
    su.ok('the companion popup is open and a real shell', (await c.shellTab()) !== undefined);
    const before = await c.topology(); diag.before = { ...before, windows: await c.winsNow(), tabs: await c.tabsNow() };
    const r = await s.notify('sA', ['Claude needs the second tab', '--browser-ref', a2]);
    su.ok('the shipped producer exited 0 and Matrix recorded an alert for A', r.code === 0 && s.attention('sA'), JSON.stringify(r));
    await alertRaised(c, 'sA');
    su.ok('the desktop shows A as waiting', await rig.dpage.evaluate(() => !!sessionAttention.sA));
    const m = await c.mark();
    await c.clickRow('sA');
    await c.settle(); await sleep(800);
    const calls = await c.since(m); diag.calls = calls; diag.after = { windows: await c.winsNow(), tabs: await c.tabsNow() };
    const tabs = await c.tabsNow();
    tg.ok('A2 is the active tab of A\'s window', tabs.find(t => t.id === c.fa.tabIds[1]).active === true && tabs.find(t => t.id === c.fa.tabIds[0]).active === false, JSON.stringify(tabs.filter(t => t.windowId === c.fa.winId).map(t => [t.id, t.active])));
    tg.ok('the final focus request raised A\'s window and Chrome completed it successfully', finalFocusOk(calls, c.fa.winId), JSON.stringify(focusCalls(calls)));
    diag.lastFocusedAfter = await c.lastFocused();
    // getLastFocused is recorded for the reviewer but NOT asserted: headless Chromium has no window manager, so it does not track focus requests.
    tg.ok('A\'s window is a normal, non-minimised window on screen', ['normal', 'maximized', 'fullscreen'].includes((await c.winOf(c.fa.winId)).state), JSON.stringify(await c.winOf(c.fa.winId)));
    tg.ok('A\'s window sits at the focus (companion) bounds', same(bounds(await c.winOf(c.fa.winId)), bounds(await c.winOf(c.shellWin))), JSON.stringify([await c.winOf(c.fa.winId), await c.winOf(c.shellWin)]));
    tg.ok('A is still waiting after the click (attention kept)', s.attention('sA') && (await s.sessionRow('sA')).needsAttention === true);
    tg.ok('window, tab and group membership and counts are unchanged', same(await c.topology(), before), JSON.stringify([before, await c.topology()]).slice(0, 300));
    tg.ok('no window/group/tab was created, moved, split, closed or navigated by the application', violations(calls).length === 0, JSON.stringify(violations(calls)));
    diag.fixtureCalls = c.fixture;
  } catch (e) { su.ok('scenario ran to completion', false, e.stack); }
  finally { await c.close(); }
  return { setup: { ...su.result(), subs: su.subs }, target: { ...tg.result(), subs: tg.subs }, diag };
}

async function file() {
  const su = L.recorder('setup'); const tg = L.recorder('target'); const diag = {};
  const c = await boot('alert-file', { files: true });
  try {
    const { s, rig } = c;
    const st0 = await shellState(c);
    su.ok('A has two distinct eligible files and file A is pinned (the default)', !!c.outA && !!c.outB && c.outA !== c.outB && (await s.pins('sA')).sessionPrimary === c.outA, JSON.stringify(await s.pins('sA')));
    su.ok('the shell is in the browser view before the alert', (await c.placementStatus()).mode === 'browser', JSON.stringify(await c.placementStatus()));
    const r = await s.notify('sA', ['Claude wants you to read beta', '--document', c.outB]);
    su.ok('the shipped producer exited 0 and Matrix recorded an alert for A', r.code === 0 && s.attention('sA'), JSON.stringify(r));
    await alertRaised(c, 'sA');
    const m = await c.mark();
    await c.clickRow('sA');
    await waitFor(async () => (await shellState(c)).render === 'rendered' && (await shellState(c)).selected === c.outB, 'file B to be rendered and selected', 45000).catch(() => {});
    await c.settle();
    const st = await shellState(c); const ps = await c.placementStatus(); const calls = await c.since(m);
    diag.shell = st; diag.status = ps; diag.calls = calls; diag.before = st0;
    tg.ok('documents mode is shown', ps.mode === 'documents' && ps.state === 'documents', JSON.stringify(ps));
    tg.ok('file B is the aria-selected tab', st.selected === c.outB && st.tabs.some(t => t.id === c.outB && t.selected === 'true'), JSON.stringify(st));
    tg.ok('file B\'s own marker is rendered in the preview and file A\'s is not', await frameText(c, 'MARKER-BETA-9154') && !(await frameText(c, 'MARKER-ALPHA-7731')), 'marker');
    tg.ok('the render outcome for B is "rendered"', st.render === 'rendered', st.render);
    tg.ok('the shell (companion) window was raised last and Chrome completed the focus successfully', finalFocusOk(calls, c.shellWin), JSON.stringify(focusCalls(calls)));
    diag.lastFocusedAfter = await c.lastFocused();
    tg.ok('the shell window is a normal, non-minimised window on screen', ['normal', 'maximized', 'fullscreen'].includes((await c.winOf(c.shellWin)).state), JSON.stringify(await c.winOf(c.shellWin)));
    tg.ok('the pin still names file A and the alert is still pending', (await s.pins('sA')).sessionPrimary === c.outA && s.attention('sA'), JSON.stringify(await s.pins('sA')));
    tg.ok('no window/group/tab was created, moved, closed or navigated by the application', violations(calls).length === 0, JSON.stringify(violations(calls)));
    // The screenshot is part of the evidence: it is saved beside the report and failing to capture it fails the scenario.
    let shot = null;
    try {
      const dir = process.env.AF_SHOTS; if (!dir) throw new Error('AF_SHOTS (the artifact directory) is not set');
      fs.mkdirSync(dir, { recursive: true }); shot = path.join(dir, 'file-alert.png');
      await rig.shell.screenshot({ path: shot }); if (fs.statSync(shot).size < 500) throw new Error('screenshot is empty');
      diag.screenshot = shot;
    } catch (e) { diag.screenshotError = String(e && e.message || e); shot = null; }
    tg.ok('the shell screenshot of file B was captured and saved beside the report', !!shot, shot || diag.screenshotError);
  } catch (e) { su.ok('scenario ran to completion', false, e.stack); }
  finally { await c.close(); }
  return { setup: { ...su.result(), subs: su.subs }, target: { ...tg.result(), subs: tg.subs }, diag };
}

async function sameSession() {
  const su = L.recorder('setup'); const tg = L.recorder('target'); const diag = {};
  const c = await boot('alert-same', { files: true });
  try {
    const { s, rig } = c;
    const a2 = s.refOf('sA', c.fa.tabIds[1]);
    // 1. A is already selected; an alert for its non-active tab, then click A again.
    await s.notify('sA', ['second tab please', '--browser-ref', a2]); await alertRaised(c, 'sA');
    su.ok('A is the selected session with A1 active before the second click', (await c.tabsNow()).find(t => t.id === c.fa.tabIds[0]).active === true);
    let m = await c.mark(); await c.clickRow('sA'); await c.settle(); await sleep(600);
    let calls = await c.since(m);
    tg.ok('same-session click: A2 active and A\'s window raised last, successfully', (await c.tabsNow()).find(t => t.id === c.fa.tabIds[1]).active === true && finalFocusOk(calls, c.fa.winId) && violations(calls).length === 0, JSON.stringify(focusCalls(calls)));
    // 2. A file alert in A, click again: the document replaces the browser view.
    await s.notify('sA', ['read beta', '--document', c.outB]); await sleep(500);
    await c.clickRow('sA');
    await waitFor(async () => (await shellState(c)).selected === c.outB && (await shellState(c)).render === 'rendered', 'beta rendered', 45000).catch(() => {});
    await c.settle();
    const st = await shellState(c);
    tg.ok('second click: documents mode, B selected and rendered', (await c.placementStatus()).mode === 'documents' && st.selected === c.outB && await frameText(c, 'MARKER-BETA-9154'), JSON.stringify(st));
    // 3. Manual choice, then replay / refresh must not override it.
    await rig.shell.click(`#tab-strip [role=tab][data-output-id="${c.outA}"]`);
    await waitFor(async () => (await shellState(c)).selected === c.outA, 'manual selection of A');
    await c.settle();
    m = await c.mark();
    await rig.dpage.evaluate(sh => { const w = window.open('', 'matrix-companion'); w.postMessage({ type: 'vc-hello' }, sh); }, rig.helper.shellOrigin);   // the desktop's own handshake replay
    await c.refreshSessions(); await sleep(4500); await c.refreshSessions(); await sleep(1500);
    calls = await c.since(m); const st3 = await shellState(c);
    tg.ok('handshake replay, refreshes and polls leave the manual selection alone and move nothing', st3.selected === c.outA && focusCalls(calls).length === 0 && !calls.some(x => x.api === 'tabs.update'), JSON.stringify([st3.selected, calls.map(x => x.api)]).slice(0, 300));
    tg.ok('no window, group or tab was created/split/navigated by any of it', violations(await c.calls()).length === 0);
    su.ok('both alerts were raised through the shipped producer', s.attention('sA'));
    diag.calls = await c.calls();
  } catch (e) { su.ok('scenario ran to completion', false, e.stack); }
  finally { await c.close(); }
  return { setup: { ...su.result(), subs: su.subs }, target: { ...tg.result(), subs: tg.subs }, diag };
}

module.exports = { tab, file, sameSession, boot, shellState, frameText, waitFor, alertRaised, FOCUS, FORBIDDEN, html };
