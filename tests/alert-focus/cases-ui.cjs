'use strict';
// Alert::{selection_races, document_priority}: the real desktop page, helper and companion shell (and the shipped
// extension) with the helper/shell round trips delayed by the harness, so an older selection's resolution or render can
// finish AFTER a newer one. Effects are read from Chrome (the extension's own call log) and from the shell's DOM.
const fs = require('fs');
const { L, sleep } = require('./chrome.cjs');
const sc = require('./scenarios.cjs');
const { boot, shellState, frameText, waitFor, alertRaised, html } = sc;
const { violations, focusCalls: focusRecs } = require('./predicates.cjs');

// Hold every shell request to /__vc/api/<route> that `match(body)` accepts until release() is called.
function hold(page, route, match) {
  let open; const gate = new Promise(r => { open = r; }); let held = 0;
  const handler = async rt => {
    let body = {}; try { body = JSON.parse(rt.request().postData() || '{}'); } catch { /* none */ }
    if (match(body)) { held += 1; await gate; }
    try { await rt.continue(); } catch { /* page gone */ }
  };
  return page.route(`**/__vc/api/${route}`, handler).then(() => ({ release: () => open(), held: () => held, stop: () => page.unroute(`**/__vc/api/${route}`, handler).catch(() => {}) }));
}
const focusCalls = (calls, from = 0) => focusRecs(calls.slice(from));
const activeOf = async c => (await c.tabsNow()).filter(t => t.active).map(t => t.id);
const heading = c => c.rig.shell.evaluate(() => document.getElementById('session-name').textContent);

async function selection_races() {
  const r = L.recorder('Alert::selection_races');
  const c = await boot('alert-races', { files: true });
  try {
    const { s, rig } = c;
    c.outBown = await s.register('sB', s.write('bown.html', html('bown', 'MARKER-BOWN-3302')));
    const a2 = s.refOf('sA', c.fa.tabIds[1]); const b2 = s.refOf('sB', c.fb.tabIds[1]);
    await c.refreshSessions();
    // (1) resolution race: A's click is held at the session lookup, then B is clicked and applied, then A is released.
    await s.notify('sA', ['A wants tab 2', '--browser-ref', a2]); await s.notify('sB', ['B wants tab 2', '--browser-ref', b2]);
    await waitFor(() => rig.dpage.evaluate(() => !!sessionAttention.sA && !!sessionAttention.sB), 'both alerts seen by the desktop'); await sleep(300);
    const h = await hold(rig.shell, 'session', b => b.session === 'sA');
    let m = await c.mark();
    await c.clickRow('sA'); await waitFor(() => h.held() > 0, 'A\'s lookup to be held', 15000);
    await c.clickRow('sB'); await waitFor(async () => (await c.tabsNow()).find(t => t.id === c.fb.tabIds[1]).active, 'B2 to be applied', 30000).catch(() => {});
    await c.settle();
    const mAfterB = await c.mark(); const labelB = await heading(c);
    h.release(); await sleep(2500); await c.settle(); await h.stop();
    const calls1 = await c.since(m); const late = focusCalls(calls1, mAfterB - m);
    r.ok('A\'s lookup really was in flight when B was applied', h.held() > 0 && labelB === 'sB', `${h.held()} ${labelB}`);
    r.ok('delayed resolution of A: no late A focus after B was applied, and A\'s tab 2 was never activated', !late.length && !calls1.some(x => x.api === 'tabs.update' && x.args[0] === c.fa.tabIds[1]) && (await c.tabsNow()).find(t => t.id === c.fa.tabIds[0]).active, JSON.stringify(late.map(x => x.args)));
    r.ok('...the shell still shows B (label and tabs), not A', (await heading(c)) === 'sB', await heading(c));
    // (2) the alert is replaced while A's click is in flight: the captured (old) target must not apply, and the new one must not appear unsolicited.
    await rig.dpage.evaluate(() => { sessionAttention.sA = true; });
    await s.notify('sA', ['first alert for A', '--browser-ref', a2]); await sleep(600);
    const h2 = await hold(rig.shell, 'session', b => b.session === 'sA'); m = await c.mark();
    await c.clickRow('sA'); await waitFor(() => h2.held() > 0, 'A\'s lookup held again', 15000);
    r.ok('replacement race setup: A\'s click really was held at the session lookup before the alert was replaced', h2.held() > 0, String(h2.held()));
    await s.notify('sA', ['replacement alert for A', '--document', c.outB]); await sleep(500);
    h2.release(); await sleep(2500); await c.settle(); await h2.stop();
    const st2 = await shellState(c); const calls2 = await c.since(m);
    r.ok('replaced alert: the captured old browser target did not apply (A2 not activated) and the new document target was not applied unsolicited', !calls2.some(x => x.api === 'tabs.update' && x.args[0] === c.fa.tabIds[1]) && st2.selected !== c.outB, JSON.stringify([st2.selected, calls2.filter(x => x.api === 'tabs.update').map(x => x.args)]));
    // (3) same-session deliberate click applies the newly raised target.
    await sleep(300);
    await c.clickRow('sA'); await waitFor(async () => (await shellState(c)).selected === c.outB && (await shellState(c)).render === 'rendered', 'B document rendered', 45000).catch(() => {});
    r.ok('a deliberate same-session click then applies the newly raised document target', (await shellState(c)).selected === c.outB && await frameText(c, 'MARKER-BETA-9154'), JSON.stringify(await shellState(c)));
    // (4) replay, duplicate sequence, wrong nonce, wrong source
    await rig.shell.evaluate(() => { window.__seen = []; window.__meta = []; window.addEventListener('message', e => { if (e.data && e.data.type === 'vc-select') { window.__seen.push(e.data); window.__meta.push({ origin: e.origin, fromOpener: e.source === window.opener }); } }); });
    await c.clickRow('sA'); await waitFor(() => rig.shell.evaluate(() => window.__seen.length > 0), 'the desktop\'s selection message');
    await c.settle();
    const real = await rig.shell.evaluate(() => window.__seen.at(-1)); const nonce = await rig.shell.evaluate(() => window.__vcHandshakeNonce); const seq = await rig.shell.evaluate(() => window.__vcLastSelectionSeq);
    const before = { sel: (await shellState(c)).selected, label: await heading(c), status: await c.placementStatus() };
    m = await c.mark();
    const post = (msg, from) => (from === 'desktop' ? rig.dpage.evaluate(([mm, sh]) => { window.open('', 'matrix-companion').postMessage(mm, sh); }, [msg, rig.helper.shellOrigin])
      : from === 'desktop-frame' ? rig.dpage.evaluate(([mm, sh]) => {
        // A same-origin frame of the desktop: right origin and nonce, but the message source is the frame, not the shell's opener.
        const w = window.open('', 'matrix-companion'); if (!w) throw new Error('no companion window');
        const f = document.createElement('iframe'); f.style.display = 'none'; document.body.appendChild(f);
        f.contentWindow.__w = w; f.contentWindow.__m = JSON.stringify(mm); f.contentWindow.__o = sh;
        f.contentWindow.eval('__w.postMessage(JSON.parse(__m), __o)');
      }, [msg, rig.helper.shellOrigin])
      : rig.shell.evaluate(mm => window.postMessage(mm, '*'), msg));
    const snap = async () => ({ sel: (await shellState(c)).selected, label: await heading(c), status: await c.placementStatus() });
    // Each hostile message is delivered ALONE and its effect checked on its own, so one rejection cannot mask another.
    const effectFree = async (label, fn, delivered = true) => {
      const n0 = await rig.shell.evaluate(() => window.__seen.length); const b = await snap(); const mk = await c.mark(); await fn(); await sleep(1500); await c.settle();
      const a = await snap(); const cl = await c.since(mk);
      const n1 = await rig.shell.evaluate(() => window.__seen.length);
      r.ok(label, (!delivered || n1 === n0 + 1) && a.sel === b.sel && a.label === b.label && a.status.revision === b.status.revision && focusCalls(cl).length === 0 && !cl.some(x => x.api === 'tabs.update'), JSON.stringify([b.label, a.label, b.status.revision, a.status.revision, cl.map(x => x.api), c.ctx.pages().length]).slice(0, 300));
    };
    await effectFree('duplicate message sequence number: no effect', () => post({ ...real }, 'desktop'));
    await effectFree('replayed gesture token at a fresh sequence: no effect', () => post({ ...real, seq: seq + 3 }, 'desktop'));
    await effectFree('wrong nonce (right source and origin): no effect', () => post({ ...real, seq: seq + 4, nonce: 'f'.repeat(32), session: 'sB', gesture: 'g_' + '1'.repeat(16) }, 'desktop'));
    await effectFree('wrong source (a same-origin frame of the desktop, not the shell\'s opener), right nonce: no effect', () => post({ ...real, seq: seq + 6, nonce, session: 'sB', gesture: 'g_' + '3'.repeat(16) }, 'desktop-frame'));
    await effectFree('a handshake replay, a refresh and a poll re-apply nothing', async () => {
      await rig.dpage.evaluate(sh => { const w = window.open('', 'matrix-companion'); w.postMessage({ type: 'vc-hello' }, sh); }, rig.helper.shellOrigin);
      await c.refreshSessions(); await sleep(4500);
    }, false);
    // (5) render race: A's file alert render is held, B is clicked, A's render is released: no late A content.
    // File B is still the shown document from step 3; show A by hand first so that B's alert click has to launch B (render) again.
    await rig.shell.click(`#tab-strip [role=tab][data-output-id="${c.outA}"]`); await waitFor(async () => (await shellState(c)).selected === c.outA && (await shellState(c)).render === 'rendered', 'file A shown by hand', 45000); await c.settle();
    await s.notify('sA', ['render race', '--document', c.outB]); await c.refreshSessions(); await sleep(600);
    const h3 = await hold(rig.shell, 'launch', b => b.outputId === c.outB);
    await c.clickRow('sA');
    await waitFor(() => h3.held() > 0, 'A\'s render held', 20000).catch(async e => { throw new Error(`${e.message} :: ${JSON.stringify([(await shellState(c)).selected.slice(-4), c.outB.slice(-4)])} :: ${JSON.stringify(await rig.dpage.evaluate(() => (typeof alertHintFor === 'function' ? alertHintFor('sA') : null)))} :: alert=${JSON.stringify(s.alert('sA'))} :: seen=${JSON.stringify(await rig.shell.evaluate(() => [window.__seen.map(m => [m.seq, m.session, !!m.gesture, m.nonce.slice(0, 3)]), window.__vcLastSelectionSeq]))} :: held=${h3.held()}`); });
    await c.clickRow('sB'); await waitFor(async () => (await heading(c)) === 'sB', 'B shown', 20000).catch(() => {});
    await c.settle(); h3.release(); await sleep(3000); await h3.stop();
    const st5 = await shellState(c);
    r.ok('delayed render of A\'s file: no late A content, label or tab after B was selected', h3.held() > 0 && (await heading(c)) === 'sB' && !(await frameText(c, 'MARKER-BETA-9154')) && !st5.tabs.some(t => [c.outA, c.outB].includes(t.id)), JSON.stringify([h3.held(), st5]).slice(0, 300));
    // (6) wrong ORIGIN with everything else valid: the message's source IS the shell's opener window (the expected source),
    // the nonce is the live one, the sequence is fresh and the gesture token is unused. Only the origin differs: the opener
    // window is navigated to another origin (the harness's loopback site) and posts from there. If the shell's origin guard
    // were removed this message would be accepted and select session A.
    const seq6 = await rig.shell.evaluate(() => window.__vcLastSelectionSeq); const desktopUrl = `${s.env.origin}/desktop.html`;
    const metaN = await rig.shell.evaluate(() => window.__meta.length);
    const desktopOrigin = new URL(desktopUrl).origin;
    await effectFree('wrong origin (valid opener source, live nonce, fresh sequence and unused gesture; only the origin differs): no effect', async () => {
      await rig.dpage.goto(`${c.base}/other-origin`);
      await rig.dpage.evaluate(([mm, sh]) => { const w = window.open('', 'matrix-companion'); if (!w) throw new Error('no companion window'); w.postMessage(mm, sh); }, [{ ...real, seq: seq6 + 7, nonce, session: 'sA', gesture: 'g_' + '2'.repeat(16) }, rig.helper.shellOrigin]);
      await sleep(500);
    });
    const meta6 = await rig.shell.evaluate(n => window.__meta.slice(n), metaN);
    r.ok('the wrong-origin message was delivered from the shell\'s opener window at a different origin than the desktop\'s (so only the origin guard can have rejected it)', meta6.length === 1 && meta6[0].fromOpener === true && meta6[0].origin !== desktopOrigin && meta6[0].origin === new URL(c.base).origin, JSON.stringify(meta6));
    await rig.dpage.goto(desktopUrl).catch(() => {});
    r.ok('none of the above created, split, moved or closed a window, group or tab', violations(await c.calls()).length === 0);
  } catch (e) { r.ok('case ran to completion', false, e.stack); }
  finally { await c.close(); }
  return { ...r.result(), subs: r.subs };
}

// Alert::target_safety, selection half: a deliberate click on A after A's alert names something stale, reused, foreign or
// ineligible, through the real desktop, helper, shell and shipped extension. Safe fallback only: nothing foreign is
// rendered or activated, nothing is created, closed, moved or navigated by the application, and attention is kept.
async function target_safety_selection() {
  const r = L.recorder('Alert::target_safety');
  const c = await boot('alert-stale', { files: true });
  try {
    const { s, rig } = c;
    const tok = await s.token(); const fa = c.fa; const fb = c.fb;
    const marker = 'MARKER-FOREIGN-6611';
    const outPriv = await s.register('sB', s.write('bprivate.html', html('bp', marker)), { visibility: 'session' });
    const hint = await s.env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: s.panes.sA.inc }, event: { id: 'af-hint-sel', source: 'hint' }, strength: 'hint', locator: { type: 'url', url: 'https://example.test/hint' } } });
    const hintId = hint.json && (hint.json.outputId || (hint.json.output && hint.json.output.id));
    r.ok('setup: a hint-only (ineligible) output and another session\'s private file exist', !!hintId && hint.json.eligible === false && !!outPriv, JSON.stringify(hint.json).slice(0, 160));
    const lookupA = async () => (await s.env.req('GET', '/catalog?session=sA', { token: tok })).json.alert;
    const removed = new Set(); const foreignTabs = [...fb.tabIds];
    const topologyNow = async () => (await c.topology());
    // Run one deliberate click and check only safe-fallback outcomes.
    const click = async (label, { notifyArgs, rawTarget, expectState, pending = false }) => {
      if (pending) r.ok(`${label}: the alert raised earlier (with its target) is still pending`, s.attention('sA') && !!s.alert('sA') && !!s.alert('sA').target, JSON.stringify(s.alert('sA')));
      else if (notifyArgs) { const x = await s.notify('sA', notifyArgs); r.ok(`${label}: the shipped producer delivered the alert`, x.code === 0 && s.attention('sA'), JSON.stringify(x)); }
      else { const x = await s.post('/api/notify', { message: `${label} ${Math.random()}`, session: 'sA', project: 'sA', tmuxSession: 'sA', target: rawTarget }); r.ok(`${label}: the notification was delivered with no usable target`, x.status === 200 && x.json.ok === true && s.attention('sA') && s.alert('sA').target === null, JSON.stringify(x.json)); }
      await c.refreshSessions(); await sleep(700);
      const before = await topologyNow(); const m = await c.mark();
      await c.clickRow('sA'); await c.settle(); await sleep(900);
      const calls = await c.since(m); const st = await shellState(c); const after = await topologyNow();
      const expectTabs = before.tabs.filter(t => !removed.has(t[0])); const expectWins = before.windows;
      r.ok(`${label}: no window, group or tab was created, moved, closed or navigated by the application`, violations(calls).length === 0, JSON.stringify(violations(calls)));
      r.ok(`${label}: no other session's tab was activated and no other session's window was raised`, !calls.some(x => x.api === 'tabs.update' && foreignTabs.includes(x.args[0]) && (x.args[1] || {}).active === true) && !focusCalls(calls).some(x => x.args[0] === fb.winId), JSON.stringify(calls.filter(x => x.api === 'tabs.update' || x.api === 'windows.update').map(x => [x.api, x.args])).slice(0, 300));
      r.ok(`${label}: Chrome's own window/tab/group membership is exactly what the fixture left (nothing recreated)`, JSON.stringify(after.tabs) === JSON.stringify(expectTabs) && JSON.stringify(after.windows) === JSON.stringify(expectWins), JSON.stringify([expectTabs, after.tabs, expectWins, after.windows]).slice(0, 300));
      r.ok(`${label}: no foreign or ineligible file is selected or rendered; the shell still shows session A; attention is kept`, ![outPriv, hintId].includes(st.selected) && !st.tabs.some(t => [outPriv, hintId].includes(t.id)) && !(await frameText(c, marker)) && (await heading(c)) === 'sA' && s.attention('sA'), JSON.stringify([st.selected, st.tabs.map(t => t.id), await heading(c)]).slice(0, 300));
      if (expectState) { const a = await lookupA(); r.ok(`${label}: the helper's lookup reports the association as ${expectState} with no id to select`, a && a.state === expectState && !a.referenceId && !a.outputId, JSON.stringify(a)); }
      return { calls, st };
    };
    // 1. ineligible and foreign documents named at intake: alert lands targetless, click falls back
    await click('ineligible (unconfirmed candidate) document', { rawTarget: { kind: 'document', outputId: hintId } });
    await click('another session\'s private document', { rawTarget: { kind: 'document', outputId: outPriv } });
    // 2. a file that is forgotten after the alert was raised (stale at use)
    const x2 = await s.notify('sA', ['read beta soon', '--document', c.outB]);
    const cat = await s.catalog('sA'); const fg = await s.env.req('DELETE', `/outputs/${c.outB}`, { token: tok, body: { binding: { incarnation: s.panes.sA.inc }, expectedRevision: cat.revision } });
    r.ok('setup: the alert named file B, then B was forgotten', x2.code === 0 && fg.status === 200, JSON.stringify([x2.code, fg.status]));
    await c.refreshSessions(); await sleep(700);
    let m = await c.mark(); const before2 = await topologyNow();
    await c.clickRow('sA'); await c.settle(); await sleep(900);
    const st2 = await shellState(c); const calls2 = await c.since(m);
    r.ok('forgotten file: the click renders nothing of B (not selected, marker absent), the lookup says stale, nothing was created or navigated', st2.selected !== c.outB && !(await frameText(c, 'MARKER-BETA-9154')) && (await lookupA()).state === 'stale' && violations(calls2).length === 0 && JSON.stringify(await topologyNow()) === JSON.stringify(before2), JSON.stringify([st2.selected, await lookupA()]));
    // 3. the registry claims a numeric tab id that Chrome keeps in ANOTHER session's window and group (a reused id): the
    //    alert's reference is valid as far as Matrix's reported context goes, but the extension's live membership check refuses.
    const aTabs = fa.tabIds.map((id, i) => ({ tabId: id, url: fa.urls[i], title: `sA${i + 1}` }));
    await s.report('sA', [...aTabs, { tabId: fb.tabIds[1], url: fb.urls[1], title: 'reused-id' }], fa.gid, fa.tabIds[0]);
    const reusedRef = s.refOf('sA', fb.tabIds[1]);
    r.ok('setup: A\'s reported context now holds a reference for the numeric id that Chrome keeps in B\'s group', !!reusedRef, String(reusedRef));
    await click('reused numeric tab id (live in another group in Chrome)', { notifyArgs: ['look at the reused tab', '--browser-ref', reusedRef] });
    const bAct = (await c.tabsNow()).filter(t => t.windowId === fb.winId).map(t => [t.id, t.active]);
    r.ok('...B\'s own active tab is unchanged', bAct.find(t => t[0] === fb.tabIds[0])[1] === true && bAct.find(t => t[0] === fb.tabIds[1])[1] === false, JSON.stringify(bAct));
    await s.report('sA', aTabs, fa.gid, fa.tabIds[0]);
    // 4. a tab that really disappears from Chrome while its alert is pending (the registry is NOT told)
    const refA2 = s.refOf('sA', fa.tabIds[1]);
    await s.notify('sA', ['look at the second tab', '--browser-ref', refA2]);
    await c.fixtureRemoveTab(fa.tabIds[1]); removed.add(fa.tabIds[1]);
    r.ok('setup: Chrome no longer has the alert\'s tab', !(await c.tabsNow()).some(t => t.id === fa.tabIds[1]));
    await click('tab closed in Chrome after the alert was raised', { pending: true });
    // 5. the whole group/window closes, and the registry then reports a NEW group that reuses the old numeric id
    await s.report('sA', [{ tabId: fa.tabIds[0], url: fa.urls[0], title: 'sA1' }], fa.gid, fa.tabIds[0]);
    const refA1 = s.refOf('sA', fa.tabIds[0]);
    await s.notify('sA', ['look at the first tab', '--browser-ref', refA1]);
    for (const id of fa.tabIds) removed.add(id);
    await c.fixtureRemoveWindow(fa.winId);
    const wins0 = (await c.winsNow()).map(x => x.id);
    r.ok('setup: A\'s window and group are gone from Chrome', !wins0.includes(fa.winId) && !(await c.tabsNow()).some(t => fa.tabIds.includes(t.id)), JSON.stringify(wins0));
    await s.report('sA', [{ tabId: fa.tabIds[0], url: `${c.base}/reused`, title: 'reused' }], fa.gid + 1000, fa.tabIds[0]);
    await click('closed group whose numeric tab id a new group reuses', { pending: true, expectState: 'stale' });
    const winsEnd = (await c.winsNow()).map(x => x.id);
    r.ok('Chrome still has exactly the windows it had after the fixture closed A\'s: no replacement window was created', JSON.stringify(winsEnd) === JSON.stringify(wins0), JSON.stringify([wins0, winsEnd]));
    r.ok('across all of the above the application never created, closed, moved or navigated anything', violations(await c.calls()).length === 0);
  } catch (e) { r.ok('case ran to completion', false, e.stack); }
  finally { await c.close(); }
  return { ...r.result(), subs: r.subs };
}

async function document_priority() {
  const r = L.recorder('Alert::document_priority');
  const c = await boot('alert-docpri', { files: true });
  try {
    const { s, rig } = c;
    c.fileC = s.write('gamma.html', html('gamma', 'MARKER-GAMMA-4410')); c.outC = await s.register('sA', c.fileC);
    c.fileGone = s.write('gone.html', html('gone', 'MARKER-GONE-1')); c.outGone = await s.register('sA', c.fileGone); fs.unlinkSync(c.fileGone);
    await c.refreshSessions();
    // no alert: today's default (the pin) holds
    await c.clickRow('sA'); await waitFor(async () => (await shellState(c)).tabs.length >= 3, 'tabs listed').catch(() => {}); await c.settle();
    r.ok('no alert: the pinned file A is the selection (default/pin rules unchanged)', (await shellState(c)).selected === c.outA, JSON.stringify(await shellState(c)).slice(0, 300));
    // remembered C
    await rig.shell.click(`#tab-strip [role=tab][data-output-id="${c.outC}"]`); await waitFor(async () => (await shellState(c)).selected === c.outC, 'C selected by hand'); await c.settle();
    await s.notify('sA', ['read beta', '--document', c.outB]); await alertRaised(c, 'sA');
    await c.clickRow('sA'); await waitFor(async () => (await shellState(c)).selected === c.outB && (await shellState(c)).render === 'rendered', 'B selected and rendered', 45000).catch(() => {}); await c.settle();
    const st = await shellState(c); const ps = await c.placementStatus();
    r.ok('the alert\'s file B is selected over pinned A and remembered C, in documents mode, and B\'s marker is rendered', st.selected === c.outB && ps.mode === 'documents' && await frameText(c, 'MARKER-BETA-9154'), JSON.stringify([st.selected, ps.mode]));
    r.ok('pin metadata is unchanged (still A) and the alert is still pending', (await s.pins('sA')).sessionPrimary === c.outA && st.tabs.find(t => t.id === c.outA).pinned === 'session' && s.attention('sA'), JSON.stringify(await s.pins('sA')));
    // reopen a closed B
    await rig.shell.click(`#tab-strip [role=tab][data-output-id="${c.outB}"] .tab-close`); await waitFor(async () => !(await shellState(c)).tabs.some(t => t.id === c.outB), 'B closed'); await c.settle();
    await s.notify('sA', ['read beta again', '--document', c.outB]); await alertRaised(c, 'sA');
    await c.clickRow('sA'); await waitFor(async () => (await shellState(c)).selected === c.outB && (await shellState(c)).render === 'rendered', 'B reopened and rendered', 45000).catch(() => {}); await c.settle();
    r.ok('a previously closed target is reopened by the deliberate alert click and rendered', (await shellState(c)).selected === c.outB && await frameText(c, 'MARKER-BETA-9154'), JSON.stringify(await shellState(c)).slice(0, 300));
    // registered but not renderable (its file is gone): selected, with a truthful unavailable state
    await s.notify('sA', ['the missing one', '--document', c.outGone]); await alertRaised(c, 'sA');
    await c.clickRow('sA'); await waitFor(async () => (await shellState(c)).selected === c.outGone, 'unavailable file selected', 30000).catch(() => {}); await sleep(1500);
    const stG = await shellState(c);
    r.ok('a registered file that cannot be shown stays selected with the current unavailable state (never "rendered")', stG.selected === c.outGone && ['missing', 'error', 'offline', 'stale', 'unknown'].includes(stG.render), JSON.stringify([stG.selected, stG.render]));
    // a generic alert and no alert keep default rules
    await s.notify('sA', ['generic alert']); await sleep(500);
    await c.clickRow('sA'); await sleep(2500); await c.settle();
    r.ok('a targetless alert keeps the default rules (pinned A, not B or the remembered file)', (await shellState(c)).selected === c.outA, JSON.stringify((await shellState(c)).selected));
    r.ok('no window, group or tab was created, split or navigated by any of it', violations(await c.calls()).length === 0);
  } catch (e) { r.ok('case ran to completion', false, e.stack); }
  finally { await c.close(); }
  return { ...r.result(), subs: r.subs };
}

module.exports = { selection_races, document_priority, target_safety_selection };
