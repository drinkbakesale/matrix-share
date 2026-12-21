'use strict';
// Companion::local_open and Companion::lifecycle - real Chromium, real desktop.html, real helper and shell, the shipped
// extension, and an independent observer extension that logs every window/group/tab event.
const R = require('./rig.cjs');
const { within, sleep } = R;

const SHELL_RE = /^http:\/\/vc-shell-[0-9a-f]{10}\.localhost:/;
const popupCount = events => new Set(events.filter(e => e.type === 'window_created' && e.wtype === 'popup').map(e => e.id)).size;
const topologyEvents = events => events.filter(e => ['group_created', 'group_removed', 'group_moved', 'tab_detached', 'tab_attached', 'tab_group_changed'].includes(e.type));
const state = page => page.evaluate(() => MatrixCompanion.state());
const label = page => page.evaluate(() => { const b = document.getElementById('companion-open'); return { text: b.textContent, state: b.dataset.state, hidden: b.hidden }; });

async function seed(c, names) {
  const out = {};
  let left = 60;
  for (const n of names) {
    await c.addSession(n);
    const f = await c.makeGroup([`/${n}-1`, `/${n}-2`], left); left += 140;
    await c.report(n, f.tabIds.map((id, i) => ({ tabId: id, url: f.urls[i], title: `${n}-${i + 1}` })), f.gid);
    out[n] = f;
  }
  return out;
}
const hasUrl = (list, frag) => list.some(x => (x.url || '').includes(frag));

async function local_open(E) {
  const r = R.recorder('Companion::local_open'); const c = await E.rig('local_open');
  try {
    // The desktop is opened BEFORE any Claude window exists, so it lives in the user's own window (a user tab that shares a
    // window with a Claude group is moved out by the shipped extension, which is its documented behaviour, not what this case measures).
    const d = await c.openDesktop();
    const F = await seed(c, ['sA', 'sB']);
    await c.rowReady(d, 'sA'); await c.rowReady(d, 'sB');
    r.ok('the production config route (not a canned reply) served this desktop', /companion-config|server\.js/.test(c.configRoute()), c.configRoute());
    const t0 = await c.mark('select-and-open');
    const popup = c.ctx.waitForEvent('page');
    const tClick = Date.now();
    await c.clickRow(d, 'sA');                                     // the first deliberate selection opens the one window
    for (let i = 0; i < 3; i += 1) { try { await d.click('#companion-open', { timeout: 3000 }); } catch { /* label may be Documents: still a click */ } }   // repeated Open companion presses while it connects
    const shell = await popup; await shell.waitForSelector('#companion', { timeout: 20000 });
    const populated = await within(async () => hasUrl(await c.shellList(shell), '/sA-1'), 10000, 'shell shows the selected session tabs');
    r.ok('exactly one companion shows rendered shell content with the selected session tabs within 10 s', populated.ok && Date.now() - tClick <= 10000, `ms=${Date.now() - tClick} ${populated.error || ''}`);
    await c.shot(shell, 'local_open', 'shell-populated');
    for (const n of ['sB', 'sA', 'sB', 'sA', 'sB', 'sA']) { await c.clickRow(d, n); await sleep(250); }       // alternate sessions six times
    await d.click('#companion-open').catch(() => {});
    await c.clickRow(d, 'sB');
    const showsB = await within(async () => { const l = await c.shellList(shell); return hasUrl(l, '/sB-1') && !hasUrl(l, '/sA-1'); }, 10000, 'shell follows the last selection');
    r.ok('the shell follows the latest selection (current session tabs only)', showsB.ok, showsB.error);
    await sleep(2500);
    const ev = await c.eventsSince(t0);
    const pages = c.newPages();
    r.eq('exactly one popup window was created by the whole sequence (observer log)', popupCount(ev), 1);
    r.eq('exactly one companion page exists at the end', c.companionPages().length, 1);
    r.eq('no blank or error localhost window remains (settled)', c.strayPages().length, 0);
    r.ok('no about:blank page remains', !pages.some(p => p.url() === 'about:blank'), pages.map(p => p.url()).join(', '));
    r.eq('no other window was created by the application', ev.filter(e => e.type === 'window_created').length, 1);
    const topo = topologyEvents(ev);
    r.eq('zero group/tab topology changes by the application', topo.length, 0);
    const tabs = await c.chromeTabs();
    r.ok('every controlled tab is still in its original group', Object.values(F).every(f => f.tabIds.every(id => (tabs.find(t => t.id === id) || {}).groupId === f.gid)), JSON.stringify(tabs.map(t => [t.id, t.groupId])));
    const lab = await label(d);
    r.ok('the ready window turns the button into Documents', lab.state === 'open' && /Documents/.test(lab.text), JSON.stringify(lab));
    const seq0 = await shell.evaluate(() => window.__vcLastSelectionSeq);
    await d.click('#companion-open'); await sleep(600);
    const seq1 = await shell.evaluate(() => window.__vcLastSelectionSeq);
    r.ok('pressing Documents on the ready window talks to the same window (no new window)', seq1 > seq0 && c.companionPages().length === 1, `${seq0}->${seq1}`);
    await c.shot(d, 'local_open', 'desktop-after');
    r.ok('console/page errors from the companion pages: none are page errors', !c.log.console.some(m => m.type === 'pageerror' && SHELL_RE.test(m.page)), JSON.stringify(c.log.console.filter(m => m.type === 'pageerror').slice(0, 3)));
  } finally { await E.save(c, 'local_open'); await c.close(); }
  return r.result();
}

async function lifecycle(E) {
  const r = R.recorder('Companion::lifecycle'); const c = await E.rig('lifecycle');
  const stray = () => c.strayPages().length;
  try {
    const F = await seed(c, ['sA', 'sB']);
    const rows = ['sA', 'sB', 'sA', 'sB', 'sA', 'sB'];
    const six = async d => { for (const n of rows) { await c.clickRow(d, n); await sleep(150); } };
    let d = await c.openDesktop(); await c.rowReady(d, 'sA'); await c.rowReady(d, 'sB');

    // 1. double/triple click during a DELAYED handshake -> one window
    let t = await c.mark('delayed-handshake');
    const delayed = async route => { await sleep(2500); try { await route.continue(); } catch { /* page gone */ } };
    await c.ctx.route(SHELL_RE, delayed);
    const pop1 = c.ctx.waitForEvent('page');
    await c.clickRow(d, 'sA');
    for (let i = 0; i < 2; i += 1) await d.click('#companion-open', { timeout: 3000 }).catch(() => {});
    const sh1 = await pop1; await sh1.waitForSelector('#companion', { timeout: 20000 });
    await c.ctx.unroute(SHELL_RE, delayed);
    await sleep(1000);
    r.eq('triple click during a delayed handshake created one window', popupCount(await c.eventsSince(t)), 1);
    r.eq('and one companion page', c.companionPages().length, 1);

    // 2. close it deliberately; selections afterwards open nothing
    await sh1.close(); await sleep(2200);
    t = await c.mark('after-user-close');
    await six(d);
    await sleep(800);
    r.eq('after the user closed the companion, six selections created no window', popupCount(await c.eventsSince(t)), 0);
    r.ok('and the button offers an explicit Open companion', /Open companion/.test((await label(d)).text), JSON.stringify(await label(d)));
    // 3. explicit retry reopens exactly one
    const pop2 = c.ctx.waitForEvent('page'); await d.click('#companion-open'); const sh2 = await pop2; await sh2.waitForSelector('#companion', { timeout: 20000 });
    r.eq('an explicit click reopens exactly one window', c.companionPages().length, 1);
    await sh2.close(); await sleep(2200);
    await d.close();

    // 4. config arrives AFTER the selection: no window opens until a click
    d = await c.ctx.newPage();
    const slowCfg = async route => { await sleep(3000); try { await route.continue(); } catch { /* gone */ } };
    await d.route('**/api/companion/config', slowCfg);
    await d.goto(`${c.env.origin}/desktop.html`); await c.rowReady(d, 'sA');
    t = await c.mark('config-delayed');
    await c.clickRow(d, 'sA');
    await sleep(4500);
    r.eq('config completion after a selection opened no window', popupCount(await c.eventsSince(t)), 0);
    const pend = await label(d);
    r.ok('it shows a click-to-continue control instead', pend.state === 'pending' && !pend.hidden, JSON.stringify(pend));
    const pop4 = c.ctx.waitForEvent('page'); await d.click('#companion-open'); const sh4 = await pop4; await sh4.waitForSelector('#companion', { timeout: 20000 });
    r.eq('the click then opens exactly one window', c.companionPages().length, 1);
    await sh4.close(); await sleep(2200); await d.close();

    // 5. popup denied (window.open returns null): blocked state, no windows, explicit retry only
    d = await c.ctx.newPage();
    await d.addInitScript(() => { const o = window.open; window.__deny = true; window.open = (...a) => (window.__deny && a[1] === 'matrix-companion' ? null : o.apply(window, a)); });
    await d.goto(`${c.env.origin}/desktop.html`); await c.rowReady(d, 'sA');
    t = await c.mark('popup-denied');
    await c.clickRow(d, 'sA'); await sleep(500);
    const blocked = await label(d);
    await six(d); await sleep(500);
    r.ok('a denied popup shows Allow popup: retry (simulated: window.open returns null)', blocked.state === 'blocked', JSON.stringify(blocked));
    r.eq('six more selections after the denial created no window', popupCount(await c.eventsSince(t)), 0);
    await d.evaluate(() => { window.__deny = false; });
    const pop5 = c.ctx.waitForEvent('page'); await d.click('#companion-open'); const sh5 = await pop5; await sh5.waitForSelector('#companion', { timeout: 20000 });
    r.eq('retry after allowing opens one window', c.companionPages().length, 1);
    await sh5.close(); await sleep(2200); await d.close();

    // 6. helper stopped during startup -> bounded failure, no leftover window, no respawn from selections
    await c.helper.kill();
    d = await c.openDesktop(); await c.rowReady(d, 'sA');
    t = await c.mark('helper-down');
    await c.clickRow(d, 'sA');
    const failed = await within(async () => (await state(d)) === 'unavailable', 12000, 'bounded failure');
    r.ok('a dead helper ends in Companion unreachable: retry within the handshake bound', failed.ok, failed.error);
    await sleep(800);
    r.eq('the failed attempt left no window behind (blank/error localhost windows)', stray() + c.companionPages().length, 0);
    const tFail = await c.mark('after-failure');
    await six(d); await sleep(800);
    r.eq('six selections after the failure created no window', popupCount(await c.eventsSince(tFail)), 0);
    await c.shot(d, 'lifecycle', 'unavailable-state');

    // 7. handshake TIMEOUT with the helper up but the shell never answering, then retry once the helper really works
    const stHelper = await c.helper.start();
    r.ok('the helper restarts on the same persisted origin', stHelper.ok && c.helper.shellOrigin === c.cfgEnv.MATRIX_COMPANION_SHELL_ORIGIN, `${c.helper.shellOrigin} vs ${c.cfgEnv.MATRIX_COMPANION_SHELL_ORIGIN} ${stHelper.stderr || ''}`);
    let n = 0;
    const slowFirst = async route => { n += 1; if (n === 1) await sleep(8000); try { await route.continue(); } catch { /* page closed by the bounded timeout: expected */ } };
    await c.ctx.route(SHELL_RE, slowFirst);
    const tOpen = await c.mark('slow-first-attempt');
    await d.click('#companion-open');                             // attempt 1: the shell does not answer within 6 s
    const timedOut = await within(async () => (await state(d)) === 'unavailable', 11000, 'handshake timeout');
    r.ok('an unanswered handshake times out into the retry state', timedOut.ok, timedOut.error);
    r.eq('the timed-out attempt cleaned up the window it created', c.companionPages().length + stray(), 0);
    const pop7 = c.ctx.waitForEvent('page');
    await d.click('#companion-open');                             // explicit retry while attempt 1's slow reply is still in flight
    const sh7 = await pop7; await sh7.waitForSelector('#companion', { timeout: 20000 });
    const popu = await within(async () => hasUrl(await c.shellList(sh7), '/sA-1') || hasUrl(await c.shellList(sh7), '/sB-1'), 10000, 'recovered shell populated');
    r.ok('the retry recovers one populated shell within 10 s', popu.ok, popu.error);
    await sleep(9000);                                              // the old attempt's timers and its late reply all fire in this window
    r.eq('the old attempt\'s late timers/replies did not close or navigate the recovered window', c.companionPages().length, 1);
    r.ok('and the recovered shell is still populated', hasUrl(await c.shellList(c.shell()), '/sA-1') || hasUrl(await c.shellList(c.shell()), '/sB-1'), '');
    await c.ctx.unroute(SHELL_RE, slowFirst);
    const stale = await d.evaluate(() => { window.postMessage({ type: 'vc-shell-ready', nonce: 'zzzzzzzzzzzz', seq: 1 }, '*'); return MatrixCompanion.state(); });
    r.ok('a late "ready" message from a source that is not the companion window changes nothing', stale === 'open', stale);
    r.eq('exactly two windows were created since the failing attempt began: that attempt\'s own (cleaned up) and the retry\'s', popupCount(await c.eventsSince(tOpen)), 2);

    // 8. a reused healthy window whose probe fails is not destroyed; an explicit click recovers it
    await d.reload(); await c.rowReady(d, 'sA');
    const live = c.shell();
    // A shell that never answers the hello: its opener reference no longer matches the sender (its handshake handler ignores everything).
    await live.evaluate(() => { Object.defineProperty(window, 'opener', { configurable: true, value: {} }); });
    const tR = await c.mark('reuse-with-failed-probe');
    await c.clickRow(d, 'sA');
    const probeFail = await within(async () => (await state(d)) === 'unavailable', 12000, 'probe failure');
    r.ok('an unanswered hello to a reused window ends in the retry state', probeFail.ok, `${probeFail.error} state=${await state(d)} info=${JSON.stringify(await d.evaluate(() => MatrixCompanion.info()))} pages=${c.ctx.pages().map(p => p.url().slice(0, 50)).join(' | ')}`);
    r.ok('the reused window was not closed or replaced by the failed probe', !live.isClosed() && await live.evaluate(() => !!document.getElementById('companion')), 'closed=' + live.isClosed());
    r.eq('and no window was created', popupCount(await c.eventsSince(tR)), 0);
    await d.click('#companion-open');                               // explicit retry: now it may navigate the stale window
    const back = await within(async () => (await state(d)) === 'open', 12000, 'explicit recovery of reused window');
    r.ok('an explicit retry recovers the reused window without a duplicate', back.ok && c.companionPages().length === 1, back.error);
    await c.shot(c.shell(), 'lifecycle', 'recovered-shell');
  } finally { await E.save(c, 'lifecycle'); await c.close(); }
  return r.result();
}

module.exports = { local_open, lifecycle };
