'use strict';
// Companion::live_inventory, companion_opened_tab, recovery, authority - real Chromium running the shipped extension,
// an independent observer, the real helper/shell/Matrix. Raw bridge-protocol calls (authority/recovery) use the paired
// bridge credential of the test browser and say so; the shipped worker is stopped first so it cannot compete.
const crypto = require('crypto');
const path = require('path');
const R = require('./rig.cjs');
const { within, sleep, ROOT } = R;
const ui = require('../browser-reuse/cases-ui.cjs');
const { bridgeOrigin } = require('../browser-reuse/cases-misc.cjs');

const ORIGIN = bridgeOrigin();
const BOUND_MS = 10000;
const find = (list, frag, pred = () => true) => list.find(x => (x.url || '').includes(frag) && pred(x));
const live = x => x && x.status === 'observed' && x.fresh === 'live';
const actionable = x => x && x.status === 'observed';

async function seed(c, names) {
  const out = {}; let left = 60;
  for (const n of names) {
    await c.addSession(n);
    const f = await c.makeGroup([`/${n}-1`, `/${n}-2`], left); left += 150;
    await c.report(n, f.tabIds.map((id, i) => ({ tabId: id, url: f.urls[i], title: `${n}-${i + 1}` })), f.gid);
    out[n] = f;
  }
  return out;
}
async function openShell(c, d, name) {
  const pop = c.ctx.waitForEvent('page'); await c.clickRow(d, name); const shell = await pop; await shell.waitForSelector('#companion', { timeout: 20000 });
  return shell;
}
// Takes the bridge OFFLINE the way a real outage would: its stored credential stops being valid (storage.local survives
// worker restarts, unlike bridge.stop(), which any Chrome event that wakes the worker undoes). Proven by the server-side
// lastSeenAt standing still. bridgeRestore puts the real credential back.
const bridgeBreak = async c => {
  const id = c.rig.cfg.browserId; const sw = await c.sw();
  c.savedBridgeCfg = await sw.evaluate(async () => (await chrome.storage.local.get('config')).config);
  await sw.evaluate(async cfg => chrome.storage.local.set({ config: { ...cfg, token: cfg.token.replace(/_[0-9a-f]{64}$/, `_${'0'.repeat(64)}`) } }), c.savedBridgeCfg);
  let last = -1; let still = 0;
  for (let i = 0; i < 40 && still < 6; i += 1) { await sleep(500); const cur = c.state().browsers[id].lastSeenAt; if (cur === last) still += 1; else { still = 0; last = cur; } }
  if (still < 6) throw new Error('the bridge could not be taken offline (lastSeenAt keeps moving)');
};
const bridgeRestore = async c => { const sw = await c.sw(); await sw.evaluate(async cfg => chrome.storage.local.set({ config: cfg }), c.savedBridgeCfg); };
const bridgeCall = (c, route, body, { token = c.rig.cfg.token, origin = ORIGIN } = {}) => fetch(`${c.env.origin}/api/visual/v1/browser/bridge/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, json: await r.json().catch(() => null) }));
const digest = c => { const s = c.state(); return crypto.createHash('sha256').update(JSON.stringify({ refs: s.refs, bindings: Object.values(s.bindings).map(b => [b.key, b.inventory, b.noGroup, b.live, b.failure]) })).digest('hex'); };
async function nextInventoryRequest(c, gen, { token, waitMs = 9000 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    const p = await bridgeCall(c, 'poll', { generation: gen, waitMs: 0 }, token ? { token } : {});
    if (p.status === 200 && p.json && p.json.inventory) return p.json.inventory;
    await sleep(250);
  }
  return null;
}

async function live_inventory(E) {
  const r = R.recorder('Companion::live_inventory'); const c = await E.rig('live_inventory');
  try {
    const F = await seed(c, ['sA', 'sB']);
    const personal = await c.fixturePersonalTab(F.sA.urls[0]);               // identical URL and title, in no controlled group
    const d = await c.openDesktop(); await c.rowReady(d, 'sA'); await c.rowReady(d, 'sB');
    const shell = await openShell(c, d, 'sA');
    const t0 = await c.mark('inventory-start');
    const first = await within(async () => { const l = await c.shellList(shell); return l.length === 2 && l.every(live); }, BOUND_MS, 'two live tabs');
    const dbgBr = c.state().browsers[c.rig.cfg.browserId];
    r.ok('the selected session shows its two tabs labelled live (authenticated Chrome reconciliation)', first.ok, first.error + JSON.stringify(await c.shellList(shell)).slice(0, 300) + ' BR=' + JSON.stringify({ gen: dbgBr.generation, boot: dbgBr.bootId, invSeq: dbgBr.invSeq, applied: dbgBr.invApplied, refs: Object.values(c.state().refs).map(x => [x.tabId, x.generation, x.status]), log: await (await c.sw()).evaluate(() => bridge.state().log.slice(-6)) }));
    await c.shot(shell, 'live_inventory', '1-initial');

    const measure = async (name, mutate, ready) => {
      const t = Date.now(); await mutate();
      const res = await within(ready, BOUND_MS, name);
      r.ok(`${name} converges to Chrome within ${BOUND_MS / 1000} s (took ${Date.now() - t} ms)`, res.ok, res.error + ' ' + JSON.stringify(await c.shellList(shell)).slice(0, 400));
      return res;
    };
    const idA1 = F.sA.tabIds[0]; const idA2 = F.sA.tabIds[1];
    let added;
    await measure('a tab added inside the owned group (no hook observation)', async () => { added = await c.fixtureAddTab(F.sA, '/sA-3'); }, async () => live(find(await c.shellList(shell), '/sA-3')));
    // After every mutation the selected session's UI rows are compared with the REAL Chrome tabs of its group: tab id (the id
    // Matrix recorded for the row), URL and title, one for one.
    const sameAsChrome = async what => { await within(async () => (await c.uiMatchesChrome(shell, F.sA.gid)).ok, BOUND_MS, 'UI equals Chrome'); const m = await c.uiMatchesChrome(shell, F.sA.gid); r.ok(`the UI matches Chrome tab-for-tab (id, URL, title) ${what}`, m.ok && m.chrome.length > 0, JSON.stringify(m).slice(0, 700)); return m; };
    const m3 = await sameAsChrome('after a tab was added');
    r.ok('and that is three tabs including the new one', m3.chrome.length === 3 && m3.ui.some(x => x.tabId === added.id), JSON.stringify(m3.ui.map(x => x.tabId)));
    await measure('a title change', () => c.fixtureNavigate(idA1, '/sA-1?t=Renamed'), async () => { const x = find(await c.shellList(shell), '/sA-1?t=Renamed'); return x && x.title === 'Renamed'; });
    const mT = await sameAsChrome('after a title change'); r.ok('the renamed tab is the very Chrome tab that was renamed', mT.ui.some(x => x.tabId === idA1 && x.title === 'Renamed') && mT.chrome.some(x => x.tabId === idA1 && x.title === 'Renamed'), JSON.stringify(mT.ui));
    await measure('a redirected navigation (lands on /final)', () => c.fixtureNavigate(idA2, '/redir'), async () => live(find(await c.shellList(shell), '/final')));
    const mR = await sameAsChrome('after a redirected navigation'); r.ok('the redirected tab shows the URL Chrome landed on, not the requested one', mR.ui.some(x => x.tabId === idA2 && x.url.endsWith('/final')) && !mR.ui.some(x => x.url.includes('/redir')), JSON.stringify(mR.ui));
    await measure('one tab closed', () => c.fixtureRemove(added.id), async () => { const x = find(await c.shellList(shell), '/sA-3'); return !x || !actionable(x); });
    const mC = await sameAsChrome('after a tab was closed'); r.ok('the closed tab id is in neither Chrome nor the actionable UI list', !mC.ui.some(x => x.tabId === added.id) && !mC.chrome.some(x => x.tabId === added.id) && mC.chrome.length === 2, JSON.stringify(mC.ui.map(x => x.tabId)));
    const afterClose = await c.shellList(shell);
    r.ok('the closed tab is absent or not actionable', !find(afterClose, '/sA-3', actionable), JSON.stringify(afterClose.map(x => [x.url, x.status])));
    await c.shot(shell, 'live_inventory', '2-after-mutations');

    // a personal tab with the same URL/title is never collected or modified
    const tabs = await c.chromeTabs();
    const refs = c.refs('sA', 'controlled').filter(x => x.status === 'observed');
    r.ok('the same-URL personal tab is not among the session references', !refs.some(x => x.tabId === personal.tabId), JSON.stringify(refs.map(x => x.tabId)));
    const pt = tabs.find(t => t.id === personal.tabId);
    r.ok('and it is unmodified: still ungrouped in its own window', pt && pt.groupId === -1 && pt.windowId === personal.winId, JSON.stringify(pt));
    r.ok('no other session tab was collected into sA (sB tabs absent)', !(await c.shellList(shell)).some(x => /sB-/.test(x.url)), '');

    // selecting the other session during a delayed response: the late reply must not replace the current UI
    let held = 0; const heldSeen = [];
    await shell.route('**/__vc/api/browser', async route => { held += 1; if (held === 1) { heldSeen.push(Date.now()); await sleep(4500); } try { await route.continue(); } catch { /* page closed */ } });
    await within(async () => held >= 1, 6000, 'a delayed A request in flight');
    await c.clickRow(d, 'sB');
    const showsB = await within(async () => { const l = await c.shellList(shell); return l.length >= 1 && l.every(x => /sB-/.test(x.url)); }, BOUND_MS, 'B shown');
    await sleep(5000);                                             // the delayed A reply arrives now
    const lateList = await c.shellList(shell);
    r.ok('after selecting B during a delayed A response, the UI shows only B (late A reply ignored)', showsB.ok && lateList.length >= 1 && lateList.every(x => /sB-/.test(x.url)), JSON.stringify(lateList.map(x => x.url)));
    await shell.unroute('**/__vc/api/browser');

    // closing the final tab / the group clears the live inventory
    const tB = Date.now();
    for (const id of F.sB.tabIds) await c.fixtureRemove(id);
    const cleared = await within(async () => { const l = await c.shellList(shell); return !l.some(actionable); }, BOUND_MS, 'B cleared');
    r.ok(`closing the final tab and its group clears live inventory (took ${Date.now() - tB} ms)`, cleared.ok, cleared.error + JSON.stringify(await c.shellList(shell)));
    const bKey = Object.values(c.state().bindings).find(b => b.conversationId === 'conv_sB');
    r.ok('Matrix recorded an explicit empty inventory (group gone), not a missing one', bKey && !bKey.inventory && bKey.noGroup && bKey.noGroup.reason === 'group_gone', JSON.stringify(bKey && bKey.noGroup));
    r.ok('the controlled tabs of the other session sA were not touched by that', (await c.chromeTabs()).filter(t => F.sA.tabIds.includes(t.id) || t.id === added.id).every(t => t.groupId === F.sA.gid || t.id === added.id), '');

    // disconnected: no false "live"/controlled claim
    await c.clickRow(d, 'sA'); await within(async () => (await c.shellList(shell)).some(live), BOUND_MS, 'A live again');
    await bridgeBreak(c); c.env.clock.offset += 90000;
    const dis = await within(async () => { const l = await c.shellList(shell); return l.length > 0 && !l.some(x => x.fresh === 'live') && !l.some(actionable); }, BOUND_MS, 'no false live');
    r.ok('with the bridge gone nothing is labelled live or actionable (references shown as stale)', dis.ok, dis.error + JSON.stringify(await c.shellList(shell)).slice(0, 300));
    await c.shot(shell, 'live_inventory', '3-bridge-disconnected');
    c.env.clock.offset -= 90000; await bridgeRestore(c);
    const back = await within(async () => (await c.shellList(shell)).some(live), BOUND_MS + 5000, 'live again');
    r.ok('reconnecting restores live inventory', back.ok, back.error);
    const evs = await c.eventsSince(t0);
    r.eq('the application made zero group/tab topology changes during the whole case (fixture ops are logged separately)', evs.filter(e => ['group_created', 'group_removed', 'group_moved'].includes(e.type) && !c.fixture.some(f => Math.abs(f.t - e.t) < 800)).length, 0);
  } finally { await E.save(c, 'live_inventory'); await c.close(); }
  return r.result();
}

async function companion_opened_tab(E) {
  const r = R.recorder('Companion::companion_opened_tab'); process.env.MATRIX_BROWSER_OPEN_WAIT_MS = '2500';
  const c = await E.rig('opened_tab');
  try {
    const F = await seed(c, ['sA']);
    const inc = c.panes.sA.inc; const token = await c.token();
    const extSite = c.site.replace('127.0.0.1', 'localhost');          // another ORIGIN than the controlled tabs, so Matrix records an external reference
    const url = `${extSite}/external?t=ExternalPage`;
    const personal = await c.fixturePersonalTab(url);                          // a personal tab with the very same URL
    const d = await c.openDesktop(); await c.rowReady(d, 'sA');
    const shell = await openShell(c, d, 'sA');
    const ext = await c.w.env.req('POST', '/browser/open', { token, body: { binding: { incarnation: inc }, urls: [url] } });
    r.ok('an external (uncontrolled) reference exists for that URL', ext.status === 200 && ext.json.results[0].action === 'external_reference', JSON.stringify(ext.json).slice(0, 200));
    const trackBtn = shell.locator('#browser-list li[data-kind="external"] button', { hasText: 'Open and track' });
    const btn = await within(async () => (await trackBtn.count()) > 0, BOUND_MS, 'Open and track control');
    r.ok('with a connected bridge the control says "Open and track" and no tracking-unavailable text', btn.ok && (await shell.locator('[data-tracking="unavailable"]').count()) === 0, btn.error);
    await c.shot(shell, 'companion_opened_tab', '1-external-reference');
    const tClick = await c.mark('open-click');
    const before = (await c.chromeTabs()).filter(t => t.url.startsWith(url));
    await trackBtn.first().click();
    const tracked = await within(async () => find(await c.shellList(shell), '/external', x => x.kind === 'opened' && x.status === 'observed'), BOUND_MS, 'tracked opened tab shown');
    r.ok(`the tab is displayed as opened-and-tracked within ${BOUND_MS / 1000} s (took ${Date.now() - tClick} ms)`, tracked.ok, tracked.error + JSON.stringify(await c.shellList(shell)).slice(0, 300));
    await sleep(1500);
    const tabs = await c.chromeTabs(); const mine = tabs.filter(t => t.url.startsWith(url));
    r.eq('exactly one NEW tab with the requested page exists (plus the personal one)', mine.length - before.length, 1);
    const opened = c.refs('sA', 'opened')[0];
    const chromeTab = mine.find(t => t.id === (opened && opened.tabId));
    r.ok('the recorded identity is that exact Chrome tab, scoped to the session, and it is neither the personal tab nor grouped', !!opened && !!chromeTab && opened.tabId !== personal.tabId && chromeTab.groupId === -1 && opened.incarnation === inc, JSON.stringify({ opened, chromeTab }));
    r.ok('the opened page is nonblank (real URL and title)', chromeTab && chromeTab.url.startsWith(url) && chromeTab.title === 'ExternalPage', JSON.stringify(chromeTab));
    r.ok('the personal tab with the same URL is untouched and not adopted', tabs.some(t => t.id === personal.tabId && t.groupId === -1 && t.windowId === personal.winId), '');
    const created = (await c.eventsSince(tClick)).filter(e => e.type === 'tab_created' && e.url.startsWith(url));
    r.eq('the observer saw exactly one tab_created for the action', created.length, 1);
    r.eq('no window or group topology change was caused by it', (await c.eventsSince(tClick)).filter(e => ['window_created', 'group_created', 'group_removed', 'group_moved', 'tab_attached', 'tab_detached'].includes(e.type)).length, 0);
    await c.shot(shell, 'companion_opened_tab', '2-tracked');

    // duplicate delivery of the same signed open command, and a repeated request for the same page
    // The delivered envelope is rebuilt from Matrix's own record with the production signer (deterministic), then handed to the
    // real worker a second time.
    const S = require(path.join(ROOT, 'server/lib/visual/browser-state.js'));
    const stored = Object.values(c.state().commands).filter(x => x.kind === 'open');
    r.eq('exactly one open command was minted and it completed', stored.map(x => x.state), ['done']);
    const wire = S.openWire(stored[0]); const cmd = { ...wire, mac: S.openMac(c.state().browsers[c.rig.cfg.browserId].tokenHash, wire) };
    const sw = await c.sw();
    const dup = await sw.evaluate(cmd2 => bridge.handleCommand(cmd2), cmd);
    r.ok('re-delivering the same signed command is recognised as a duplicate (same tab id)', dup && dup.ok === true && dup.reason === 'duplicate' && dup.tabId === opened.tabId, JSON.stringify(dup));
    const again = await shell.evaluate(async ([i, u]) => { const r1 = await fetch('/__vc/api/browser-open', { method: 'POST', headers: { 'content-type': 'application/json', 'X-VC-Local': '1' }, body: JSON.stringify({ incarnation: i, url: u, key: 'k_second_click_000001' }) }); return { s: r1.status, j: await r1.json() }; }, [inc, url]);
    r.ok('a second request for the same page (new click) returns the existing tracked tab', again.s === 200 && again.j.repeated === true && again.j.tabId === opened.tabId, JSON.stringify(again));
    await sleep(1200);
    r.eq('and still only one new tab exists', (await c.chromeTabs()).filter(t => t.url.startsWith(url)).length - before.length, 1);

    // navigate, then close, the resulting tab
    const tNav = Date.now(); await c.fixtureNavigate(opened.tabId, '/moved?t=Moved');
    const nav = await within(async () => find(await c.shellList(shell), '/moved', x => x.kind === 'opened' && x.status === 'observed'), BOUND_MS, 'navigation tracked');
    r.ok(`navigation of the opened tab is tracked (took ${Date.now() - tNav} ms)`, nav.ok, nav.error);
    const tClose = Date.now(); await c.fixtureRemove(opened.tabId);
    const closed = await within(async () => !find(await c.shellList(shell), '/moved', x => x.kind === 'opened' && x.status === 'observed'), BOUND_MS, 'close tracked');
    r.ok(`closing the opened tab is tracked (took ${Date.now() - tClose} ms)`, closed.ok, closed.error);

    // bridge unavailable: stated before the action, nothing opened, nothing falsely tracked, no repeat on unknown completion
    const ops0 = Object.keys(c.state().opened || {}).length; const tabs0 = (await c.chromeTabs()).length;
    await bridgeBreak(c); c.env.clock.offset += 90000;
    const ext2 = await c.w.env.req('POST', '/browser/open', { token, body: { binding: { incarnation: inc }, urls: [`${extSite}/other?t=Other`] } });
    const na = await within(async () => (await shell.locator('[data-tracking="unavailable"]').count()) > 0, BOUND_MS, 'tracking unavailable text');
    const extTexts = await shell.locator('#browser-list li[data-kind="external"]').allTextContents();
    r.ok('with the bridge unavailable the UI says tracking is unavailable BEFORE the action (no Open and track control, untracked link labelled)', na.ok && (await trackBtn.count()) === 0 && extTexts.length > 0 && extTexts.every(t => /not tracked/.test(t)), `${na.error || ''} ${JSON.stringify(extTexts).slice(0, 300)}`);
    await c.shot(shell, 'companion_opened_tab', '3-tracking-unavailable');
    const refused = await shell.evaluate(async ([i, u]) => { const r1 = await fetch('/__vc/api/browser-open', { method: 'POST', headers: { 'content-type': 'application/json', 'X-VC-Local': '1' }, body: JSON.stringify({ incarnation: i, url: u, key: 'k_offline_0000001' }) }); return { s: r1.status, j: await r1.json() }; }, [inc, `${extSite}/other?t=Other`]);
    r.ok('a direct attempt is refused as tracking_unavailable', refused.s === 409 && refused.j.error && refused.j.error.code === 'tracking_unavailable', JSON.stringify(refused));
    r.ok('no operation was recorded and no tab was created', Object.keys(c.state().opened || {}).length === ops0 && (await c.chromeTabs()).length === tabs0, '');
    r.ok('the unobserved page is not claimed as open or controlled', !(await c.shellList(shell)).some(x => /other/.test(x.url) && x.kind !== 'external'), '');
    c.env.clock.offset -= 90000;

    // unknown completion: delivered but never answered -> never repeated automatically
    const hello = await bridgeCall(c, 'hello', { bootId: 'rawbootid0001', protocol: '1', capabilities: ['placement/1', 'inventory/1', 'open/1'] });
    const gen = hello.json.generation;
    await within(async () => (await bridgeCall(c, 'poll', { generation: gen, waitMs: 0 })).status === 200, 3000, 'raw poll');
    const kick = shell.evaluate(async ([i, u]) => { const r1 = await fetch('/__vc/api/browser-open', { method: 'POST', headers: { 'content-type': 'application/json', 'X-VC-Local': '1' }, body: JSON.stringify({ incarnation: i, url: u, key: 'k_unknown_000001' }) }); return { s: r1.status, j: await r1.json() }; }, [inc, `${extSite}/unknown?t=Unknown`]);
    const polled = await within(async () => { const p = await bridgeCall(c, 'poll', { generation: gen, waitMs: 0 }); return (p.json && (p.json.commands || []).find(x => x.kind === 'open')) || false; }, 8000, 'raw delivery');
    const pend = await kick;
    r.ok('the first request is delivered once and reported pending (no answer yet)', polled.ok && pend.s === 200 && pend.j.state === 'pending', JSON.stringify(pend));
    c.env.clock.offset += 30000; await bridgeCall(c, 'poll', { generation: gen, waitMs: 0 });
    const cmdCount = () => Object.values(c.state().commands).filter(x => x.kind === 'open').length;
    const cmds1 = cmdCount();
    const retry = await shell.evaluate(async ([i, u]) => { const r1 = await fetch('/__vc/api/browser-open', { method: 'POST', headers: { 'content-type': 'application/json', 'X-VC-Local': '1' }, body: JSON.stringify({ incarnation: i, url: u, key: 'k_unknown_000002' }) }); return { s: r1.status, j: await r1.json() }; }, [inc, `${extSite}/unknown?t=Unknown`]);
    r.ok('after unknown completion a retry reports it unconfirmed and creates no second command', retry.s === 409 && retry.j.error.code === 'open_unconfirmed' && cmdCount() === cmds1, JSON.stringify(retry));
    r.ok('and no tab for that page exists', !(await c.chromeTabs()).some(t => t.url.includes('/unknown')), '');
  } finally { delete process.env.MATRIX_BROWSER_OPEN_WAIT_MS; await E.save(c, 'companion_opened_tab'); await c.close(); }
  return r.result();
}

async function recovery(E) {
  const r = R.recorder('Companion::recovery'); const c = await E.rig('recovery');
  try {
    const F = await seed(c, ['sA', 'sB']);
    const d = await c.openDesktop(); await c.rowReady(d, 'sA');
    const shell = await openShell(c, d, 'sA');
    const hasOnce = async frag => (await c.shellList(shell)).filter(x => x.url.includes(frag) && x.status === 'observed').length === 1;
    r.ok('populated and live before any disruption', (await within(async () => (await c.shellList(shell)).length === 2 && (await c.shellList(shell)).every(live), BOUND_MS, 'live')).ok, '');
    const sessionBefore = c.state().browsers[c.rig.cfg.browserId].session;

    // (a) bridge disconnect / reconnect
    await bridgeBreak(c);
    await c.fixtureAddTab(F.sA, '/sA-gap');
    await sleep(4500);
    r.ok('while disconnected the new tab is not invented (no false live)', !(await c.shellList(shell)).some(x => x.url.includes('/sA-gap') && live(x)), '');
    await bridgeRestore(c);
    const a = await within(() => hasOnce('/sA-gap'), BOUND_MS + 5000, 'reconnect recovery');
    r.ok('reconnect restores accurate inventory exactly once (no duplicates)', a.ok && (await c.shellList(shell)).length === 3, a.error + JSON.stringify((await c.shellList(shell)).map(x => x.url)));

    // (b) the MV3 worker is suspended (its process is terminated) and Chrome restarts it for the next event, same browser run
    r.eq('exactly one bridge worker and one observer worker run (no duplicate bridges)', [await c.workerCount('background.js'), await c.workerCount('obs-bg.js')], [1, 1]);
    await c.suspendWorker('background.js'); await sleep(1500);
    await c.fixtureAddTab(F.sA, '/sA-after-reload');
    const b = await within(() => hasOnce('/sA-after-reload'), BOUND_MS + 8000, 'worker suspension recovery');
    r.ok('after the extension worker is suspended and restarted, inventory recovers with no duplicates', b.ok && (await c.shellList(shell)).length === 4, b.error + JSON.stringify((await c.shellList(shell)).map(x => x.url)));
    r.eq('the same browser run is recognised (browserSession unchanged)', c.state().browsers[c.rig.cfg.browserId].session, sessionBefore);
    await c.shot(shell, 'recovery', '1-after-worker-reload');

    // (c) hide / show the shell after changing tabs
    await shell.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    await c.fixtureAddTab(F.sA, '/sA-hidden');
    await sleep(6000);
    const hiddenSeen = (await c.shellList(shell)).some(x => x.url.includes('/sA-hidden'));
    const tShow = Date.now();
    await shell.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); });
    const shown = await within(() => hasOnce('/sA-hidden'), BOUND_MS, 'refresh on visibility');
    r.ok(`a hidden shell does not poll, and on becoming visible it refreshes within ${BOUND_MS / 1000} s (took ${Date.now() - tShow} ms)`, !hiddenSeen && shown.ok, `hiddenSeen=${hiddenSeen} ${shown.error || ''}`);

    // (d) helper disconnect: stale and visibly so, never an empty list; then reconnect on the same origin
    await c.helper.kill();
    const stale = await within(async () => (await shell.getAttribute('#browser-panel', 'data-stale')) === '1', BOUND_MS, 'stale marker');
    const listDuring = await c.shellList(shell);
    r.ok('with the helper gone the list is marked stale and keeps the last known tabs (not a silent empty list)', stale.ok && listDuring.length >= 4, `${stale.error || ''} n=${listDuring.length}`);
    await c.shot(shell, 'recovery', '2-helper-down-stale');
    const hs = await c.helper.start();
    r.ok('the helper comes back on the same origin', hs.ok && c.helper.shellOrigin === c.cfgEnv.MATRIX_COMPANION_SHELL_ORIGIN, c.helper.shellOrigin);
    await shell.reload(); await shell.waitForSelector('#companion', { timeout: 20000 });
    await c.clickRow(d, 'sB'); await sleep(500); await c.clickRow(d, 'sA');
    const reborn = await within(async () => (await c.shellList(shell)).filter(live).length >= 4, BOUND_MS + 5000, 'recovered after helper restart');
    r.ok('after the helper returns the shell shows live inventory again', reborn.ok, reborn.error + JSON.stringify(await c.shellList(shell)).slice(0, 300));

    // (e) desktop reload: no duplicate companion
    const tR = Date.now(); await d.reload(); await c.rowReady(d, 'sA'); await c.clickRow(d, 'sA'); await sleep(2500);
    r.ok('reloading the desktop reuses the one companion window (no duplicates)', c.companionPages().length === 1 && (await c.eventsSince(tR)).filter(e => e.type === 'window_created' && e.wtype === 'popup').length === 0, `pages=${c.companionPages().length}`);

    // (f) a NEW browser run reusing old numeric ids (protocol level; the shipped worker is stopped first)
    await bridgeBreak(c);
    const refsBefore = c.refs('sA', 'controlled').filter(x => x.status === 'observed');
    const hello = await bridgeCall(c, 'hello', { bootId: 'newrunboot001', protocol: '1', capabilities: ['placement/1', 'inventory/1', 'open/1'], browserSession: 'newrunsession1' });
    const gen2 = hello.json.generation;
    r.ok('a new browser session/boot starts a new generation', gen2 > 1, String(gen2));
    const view = await c.w.env.req('GET', `/browser/references?incarnation=${c.panes.sA.inc}`, { token: await c.token() });
    r.ok('old numeric tab ids are not actionable under the new run (stale: browser_reconnected)', view.json.references.length > 0 && view.json.references.every(x => x.status === 'stale' && x.reason === 'browser_reconnected'), JSON.stringify(view.json.references.map(x => [x.tabId, x.status, x.reason])));
    const focus = await c.w.env.req('POST', '/browser/focus', { token: await c.token(), body: { binding: { incarnation: c.panes.sA.inc }, referenceId: refsBefore[0].id } });
    r.ok('a show/focus request against a reused id is refused', focus.status === 409 && focus.json.error.code === 'stale_reference', JSON.stringify(focus.json));
    const p = await bridgeCall(c, 'poll', { generation: gen2, waitMs: 0 }); await sleep(2300); const p2 = await bridgeCall(c, 'poll', { generation: gen2, waitMs: 0 });
    r.ok('and Matrix asks the new run to reconcile nothing until a fresh authorized observation exists', !p.json.inventory && !p2.json.inventory, JSON.stringify([p.json, p2.json].map(x => Object.keys(x))));
    await c.report('sA', F.sA.tabIds.map((id, i) => ({ tabId: id, url: F.sA.urls[i], title: `fresh-${i}` })), F.sA.gid);
    const view2 = await c.w.env.req('GET', `/browser/references?incarnation=${c.panes.sA.inc}`, { token: await c.token() });
    r.ok('a fresh authorized hook observation makes references observable again under the new generation', view2.json.references.some(x => x.status === 'observed'), JSON.stringify(view2.json.references.map(x => [x.tabId, x.status])));
    const oldSeq = await nextInventoryRequest(c, gen2);
    const lateOld = await bridgeCall(c, 'inventory', { generation: gen2 - 1, seq: oldSeq ? oldSeq.seq : 1, groups: [], opened: [] });
    r.ok('a reply stamped with the old generation has no effect (409)', lateOld.status === 409, JSON.stringify(lateOld));

    // (g) restart the Matrix process (new instance on the same MATRIX_HOME): persisted state readable, nothing falsely live
    c.env.clock.offset += 90000;
    await c.env.restart();
    const tok2 = await c.env.pair(['visual:read', 'visual:write', 'visual:produce']);
    const post = await c.env.req('GET', `/browser/references?incarnation=${c.panes.sA.inc}`, { token: tok2 });
    r.ok('after a Matrix restart the persisted references are readable but none is labelled live', post.status === 200 && post.json.references.length > 0 && !post.json.references.some(x => x.freshness === 'live' || x.status === 'observed'), JSON.stringify(post.json.references ? post.json.references.map(x => [x.status, x.freshness]) : post.json).slice(0, 300));
    const replay = await bridgeCall(c, 'inventory', { generation: gen2, seq: oldSeq ? oldSeq.seq : 1, groups: [], opened: [] });
    r.ok('a replayed inventory report after the restart cannot erase anything (stale/refused)', replay.status !== 200 || (replay.json && replay.json.applied === false), JSON.stringify(replay));
    r.ok('presentation state stayed within its scope (no cross-session leak)', (await c.shellList(shell).catch(() => [])).every(x => !/sB-/.test(x.url)), '');
  } finally { await E.save(c, 'recovery'); await c.close(); }
  return r.result();
}

async function authority(E) {
  const r = R.recorder('Companion::authority'); const c = await E.rig('authority');
  try {
    const F = await seed(c, ['sA', 'sB']);
    const d = await c.openDesktop(); await c.rowReady(d, 'sA'); await c.rowReady(d, 'sB');
    const shell = await openShell(c, d, 'sA');
    await within(async () => (await c.shellList(shell)).every(live) && (await c.shellList(shell)).length === 2, BOUND_MS, 'live');
    await bridgeBreak(c);
    const hello = await bridgeCall(c, 'hello', { bootId: c.state().browsers[c.rig.cfg.browserId].bootId, protocol: '1', capabilities: ['placement/1', 'inventory/1', 'open/1'] });
    const gen = hello.json.generation;
    const reqA = await nextInventoryRequest(c, gen);
    r.ok('Matrix issues a signed inventory request naming only the two owned groups', reqA && reqA.groups.length === 2 && /^[0-9a-f]{64}$/.test(reqA.mac) && reqA.groups.every(g => [F.sA.gid, F.sB.gid].includes(g.groupId)), JSON.stringify(reqA));
    const base = digest(c);
    const tab = (id, url, title) => ({ tabId: id, url, title });
    const ok1 = (name, res, status, code) => r.ok(name, res.status === status && (!code || (res.json && res.json.error && res.json.error.code === code)) && digest(c) === base, `${JSON.stringify(res).slice(0, 220)} unchanged=${digest(c) === base}`);
    ok1('a forged group id is rejected with no side effects', await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: [{ groupId: 987654, state: 'tabs', tabs: [tab(1, 'http://x/', 'x')] }], opened: [] }), 422, 'forged_group');
    ok1('a forged opened-tab claim is rejected with no side effects', await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: [], opened: [{ opId: 'opn_forged', tabId: 5, state: 'tab', url: 'http://x/', title: 'x' }] }), 422, 'forged_tab');
    ok1('a wrong generation is rejected', await bridgeCall(c, 'inventory', { generation: gen + 5, seq: reqA.seq, groups: [], opened: [] }), 409, 'generation_mismatch');
    ok1('a report with the wrong credential is unauthenticated', await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: [], opened: [] }, { token: `mvb_${c.rig.cfg.browserId}_${'0'.repeat(64)}` }), 401);
    ok1('a report with the wrong Origin is refused', await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: [], opened: [] }, { origin: 'http://evil.example' }), 403);
    const big = n => Array.from({ length: n }, (_, i) => ({ groupId: 1000 + i, state: 'tabs', tabs: [] }));
    ok1('21 groups (over the declared batch limit) are rejected, not truncated', await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: big(21), opened: [] }), 422, 'inventory_too_large');
    ok1('101 tabs in one group are rejected, not truncated', await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: [{ groupId: F.sA.gid, state: 'tabs', tabs: Array.from({ length: 101 }, (_, i) => tab(5000 + i, 'http://x/', 't')) }], opened: [] }), 422, 'inventory_too_large');
    // a second paired browser cannot report the first one's groups
    const b2 = await c.w.pairBrowser('Other profile', 'other-device');
    const h2 = await bridgeCall(c, 'hello', { bootId: 'otherbrowser01', protocol: '1', capabilities: ['inventory/1'] }, { token: b2.token });
    const cross = await bridgeCall(c, 'inventory', { generation: h2.json.generation, seq: reqA.seq, groups: [{ groupId: F.sA.gid, state: 'tabs', tabs: [] }], opened: [] }, { token: b2.token, origin: ORIGIN });
    r.ok('a different paired browser reporting this browser\'s group is a no-op', cross.status === 200 && cross.json.applied === false && digest(c) === base, JSON.stringify(cross));
    const p2 = await bridgeCall(c, 'poll', { generation: h2.json.generation, waitMs: 0 }, { token: b2.token });
    r.ok('and that browser is never asked to reconcile the first one\'s groups', p2.status === 200 && !p2.json.inventory, JSON.stringify(Object.keys(p2.json || {})));

    // a failed read is NOT an empty inventory
    const bBefore = Object.values(c.state().bindings).find(b => b.conversationId === 'conv_sA');
    const rU = await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: [{ groupId: F.sA.gid, state: 'unavailable', reason: 'query_failed' }], opened: [] });
    const bAfterU = Object.values(c.state().bindings).find(b => b.conversationId === 'conv_sA');
    r.ok('an unavailable read keeps the known history (tabs, refs) and marks live unavailable', rU.status === 200 && rU.json.applied && bAfterU.inventory && bAfterU.inventory.tabs.length === bBefore.inventory.tabs.length && bAfterU.live.state === 'unavailable' && c.refs('sA', 'controlled').every(x => x.status === 'observed'), JSON.stringify(rU));
    const viewU = await c.w.env.req('GET', `/browser/references?incarnation=${c.panes.sA.inc}`, { token: await c.token() });
    r.ok('the references view then shows them not-live and not actionable', viewU.json.references.every(x => x.freshness === 'unavailable' && x.status !== 'observed'), JSON.stringify(viewU.json.references.map(x => [x.freshness, x.status])));
    const replay = await bridgeCall(c, 'inventory', { generation: gen, seq: reqA.seq, groups: [{ groupId: F.sA.gid, state: 'tabs', tabs: [] }], opened: [] });
    r.ok('re-sending the same sequence number (duplicate/out-of-order) changes nothing', replay.status === 200 && replay.json.applied === false && c.refs('sA', 'controlled').every(x => x.status === 'observed'), JSON.stringify(replay));

    // hostile titles are text
    const reqB = await nextInventoryRequest(c, gen);
    const hostile = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>';
    const rH = await bridgeCall(c, 'inventory', { generation: gen, seq: reqB.seq, groups: [{ groupId: F.sA.gid, state: 'tabs', tabs: [tab(F.sA.tabIds[0], F.sA.urls[0], hostile), tab(F.sA.tabIds[1], F.sA.urls[1], 'ok')] }, { groupId: F.sB.gid, state: 'tabs', tabs: [tab(F.sB.tabIds[0], F.sB.urls[0], 'b'), tab(F.sB.tabIds[1], F.sB.urls[1], 'b2')] }], opened: [] });
    r.ok('a hostile-title report from the authorized browser is applied', rH.status === 200 && rH.json.applied === true, JSON.stringify(rH));
    await c.clickRow(d, 'sB'); await c.clickRow(d, 'sA');
    const shown = await within(async () => (await c.shellList(shell)).some(x => (x.title || '').includes('<img')), BOUND_MS, 'hostile title shown');
    const dom = await shell.evaluate(() => ({ imgs: document.querySelectorAll('#browser-list img, #browser-list script').length, pwned: window.__pwned === undefined }));
    r.ok('the title renders as inert text (no element created, no script ran)', shown.ok && dom.imgs === 0 && dom.pwned, JSON.stringify(dom));
    await c.shot(shell, 'authority', 'hostile-title-as-text');

    // explicit empty removes only the authorized group's references
    const reqC = await nextInventoryRequest(c, gen);
    const sBBefore = c.refs('sB', 'controlled').filter(x => x.status === 'observed').length;
    const rE = await bridgeCall(c, 'inventory', { generation: gen, seq: reqC.seq, groups: [{ groupId: F.sA.gid, state: 'tabs', tabs: [] }], opened: [] });
    const aKey = Object.values(c.state().bindings).find(b => b.conversationId === 'conv_sA');
    r.ok('an explicit empty inventory clears exactly the reported (authorized, current-generation) group', rE.status === 200 && !aKey.inventory && aKey.noGroup && c.refs('sA', 'controlled').every(x => x.status !== 'observed') && c.refs('sB', 'controlled').filter(x => x.status === 'observed').length === sBBefore, JSON.stringify(rE));

    // cross-incarnation: a request that legitimately named sB's group was issued; THEN the conversation is re-registered under a
    // new session incarnation (same conversation id, a new tmux pane). A report that is otherwise fully valid (credential, Origin,
    // generation, an unexpired requested sequence, a requested group id) and that would be destructive (explicit empty) must not
    // apply to the superseded incarnation.
    const reqD = await nextInventoryRequest(c, gen);
    r.ok('a signed request naming the sB group (current incarnation) was issued before the supersession', !!reqD && reqD.groups.some(g => g.groupId === F.sB.gid && g.incarnation === c.panes.sB.inc), JSON.stringify(reqD));
    await c.addSession('sB2', 'conv_sB');
    r.ok('the same conversation now belongs to a different (new) session incarnation', c.panes.sB2.inc !== c.panes.sB.inc, `${c.panes.sB.inc} -> ${c.panes.sB2.inc}`);
    const baseX = digest(c); const sBRefsBefore = c.refs('sB', 'controlled').filter(x => x.status === 'observed').length;
    const sBChromeBefore = (await c.chromeTabs()).filter(t => F.sB.tabIds.includes(t.id) && t.groupId === F.sB.gid).length;
    const rX = await bridgeCall(c, 'inventory', { generation: gen, seq: reqD.seq, groups: [{ groupId: F.sB.gid, state: 'tabs', tabs: [] }], opened: [] });
    r.ok('a valid-looking explicit-empty report for the superseded incarnation is ignored: nothing cleared, nothing recorded', rX.status === 200 && rX.json.ignored === 1 && rX.json.cleared === 0 && digest(c) === baseX && c.refs('sB', 'controlled').filter(x => x.status === 'observed').length === sBRefsBefore && sBRefsBefore > 0, `${JSON.stringify(rX)} unchanged=${digest(c) === baseX}`);
    r.ok('and Chrome kept every sB tab in its group (no tab or group side effect)', sBChromeBefore === F.sB.tabIds.length && (await c.chromeTabs()).filter(t => F.sB.tabIds.includes(t.id) && t.groupId === F.sB.gid).length === F.sB.tabIds.length, '');

    // legacy bridge: no capabilities -> never asked, never labelled live
    const legacy = await bridgeCall(c, 'hello', { bootId: c.state().browsers[c.rig.cfg.browserId].bootId, protocol: '1' });
    await sleep(2300); const lp = await bridgeCall(c, 'poll', { generation: legacy.json.generation, waitMs: 0 });
    r.ok('a legacy (focus-only) bridge is never sent an inventory request', lp.status === 200 && !lp.json.inventory && Array.isArray(lp.json.commands), JSON.stringify(Object.keys(lp.json || {})));
    const viewL = await c.w.env.req('GET', `/browser/references?incarnation=${c.panes.sB.inc}`, { token: await c.token() });
    r.ok('and its references are honestly "unknown" freshness, never live', viewL.json.references.length > 0 && viewL.json.references.every(x => x.freshness === 'unknown'), JSON.stringify(viewL.json.references.map(x => [x.freshness, x.status])));

    // ---- postMessage forgeries: each factor (source, origin, nonce) is wrong ALONE, the other two valid, and a control message
    // with all three valid is applied. A spy in the receiving page proves each forged message was DELIVERED (so the rejection
    // is the receiver's guard, not a dropped message) and records what the receiver saw as source/origin.
    const shellOrigin = c.helper.shellOrigin; const deskOrigin = c.env.origin; const shellUrl = shell.url();
    const nonceS = await shell.evaluate(() => window.__vcHandshakeNonce);
    const lastSeq = () => shell.evaluate(() => window.__vcLastSelectionSeq);
    const seqBase = (await lastSeq()) || 0;
    await shell.evaluate(() => { window.__spy = []; window.addEventListener('message', ev => window.__spy.push({ fromOpener: ev.source === window.opener, origin: ev.origin, type: ev.data && ev.data.type, seq: ev.data && ev.data.seq })); });
    const spy = () => shell.evaluate(() => window.__spy);
    const sel = (seq, extra = {}) => ({ type: 'vc-select', nonce: nonceS, seq, session: 'sA', project: 'sA', ...extra });
    const fromOpener = (page, msg) => page.evaluate(([m, so]) => { const w = window.open('', 'matrix-companion'); w.postMessage(m, so); return !!w; }, [msg, shellOrigin]);
    const settle = () => sleep(900);
    await fromOpener(d, sel(seqBase + 10));
    const ctl = await within(async () => (await lastSeq()) === seqBase + 10, 5000, 'control applied');
    r.ok('control: a vc-select with valid source (opener), origin (desktop) and nonce IS applied', ctl.ok && (await spy()).some(x => x.seq === seqBase + 10 && x.fromOpener && x.origin === deskOrigin), `${await lastSeq()} ${JSON.stringify(await spy())}`);
    await fromOpener(d, sel(seqBase + 20, { nonce: 'wrong-nonce-0000' })); await settle();
    r.ok('wrong NONCE alone (opener source, desktop origin, higher seq) is delivered and ignored', (await lastSeq()) === seqBase + 10 && (await spy()).some(x => x.seq === seqBase + 20 && x.fromOpener && x.origin === deskOrigin), `${await lastSeq()} ${JSON.stringify(await spy())}`);
    await d.evaluate(([m, so]) => { const f = document.createElement('iframe'); document.body.appendChild(f); const send = f.contentWindow.eval('(function (w, m, o) { w.postMessage(m, o); })'); send(window.open('', 'matrix-companion'), m, so); f.remove(); }, [sel(seqBase + 30), shellOrigin]); await settle();
    r.ok('wrong SOURCE alone (a frame of the desktop origin, right nonce, higher seq) is delivered and ignored', (await lastSeq()) === seqBase + 10 && (await spy()).some(x => x.seq === seqBase + 30 && !x.fromOpener && x.origin === deskOrigin), `${await lastSeq()} ${JSON.stringify(await spy())}`);
    const foreign = `${c.site}/origin-probe`;
    await d.goto(foreign);
    await fromOpener(d, sel(seqBase + 40)); await settle();
    r.ok('wrong ORIGIN alone (the opener itself, now at another origin, right nonce, higher seq) is delivered and ignored', (await lastSeq()) === seqBase + 10 && (await spy()).some(x => x.seq === seqBase + 40 && x.fromOpener && x.origin === new URL(foreign).origin), `${await lastSeq()} ${JSON.stringify(await spy())}`);
    await d.goto(`${deskOrigin}/desktop.html`); await d.waitForFunction(() => typeof MatrixCompanion !== 'undefined', null, { timeout: 20000 }); await c.rowReady(d, 'sA'); await c.rowReady(d, 'sB');
    await c.clickRow(d, 'sA'); await within(async () => (await d.evaluate(() => MatrixCompanion.state())) === 'open', 8000, 'desktop re-attached');

    // desktop side: the same factor-by-factor design against vc-applied/vc-shell-ready (acceptance of a forged vc-applied
    // would move the desktop's sequence counter, which the next real selection then carries to the shell).
    const seqAfterClick = async name => { await c.clickRow(d, name); await sleep(1200); return lastSeq(); };
    await shell.evaluate(() => window.opener.postMessage({ type: 'vc-applied', nonce: 'wrongnonce0001', seq: 900000 }, '*')); await settle();
    const s1 = await seqAfterClick('sB');
    r.ok('desktop: a vc-applied with a wrong nonce alone (real shell window and origin) does not move its sequence', s1 > seqBase + 10 && s1 < 100000, String(s1));
    const imp = d.evaluate(([u]) => !!window.open(u, 'cr-impostor', 'popup,width=300,height=300'), [`${shellOrigin}/`]);
    await imp; const impostor = await within(async () => c.ctx.pages().find(p => { try { return p !== shell && p.url().startsWith(shellOrigin); } catch { return false; } }), 15000, 'a second shell-origin window');
    r.ok('a second window of the shell origin (valid origin, NOT the window the desktop opened) exists', impostor.ok, impostor.error);
    if (impostor.ok) await impostor.value.waitForSelector('#companion', { timeout: 15000 }).catch(() => {});
    await sleep(800);
    const s2 = await seqAfterClick('sA');
    const impSeq = impostor.ok ? await impostor.value.evaluate(() => window.__vcLastSelectionSeq).catch(() => 'n/a') : 'n/a';
    r.ok('desktop: a vc-shell-ready from that other window (source wrong, origin and format right) is ignored: the real shell still gets every selection and the impostor none', s2 > s1 && s2 < 100000 && (impSeq === undefined || impSeq === null), `${s1} -> ${s2}, impostor seq=${impSeq}`);
    if (impostor.ok) await impostor.value.close().catch(() => {});
    const nonceNow = await shell.evaluate(() => window.__vcHandshakeNonce);
    // renderer-initiated navigation: a browser-initiated cross-site goto would start a new browsing instance and sever the opener
    await shell.evaluate(u => { location.href = u; }, `${c.site}/foreign-shell`); await shell.waitForURL(`${c.site}/foreign-shell`);
    r.ok('the real shell window, now at a foreign origin, still has the desktop as its opener (source stays valid)', await shell.evaluate(() => !!window.opener), '');
    await shell.evaluate(n => window.opener.postMessage({ type: 'vc-applied', nonce: n, seq: 900000 }, '*'), nonceNow); await settle();
    await shell.evaluate(u => { location.href = u; }, shellUrl); await shell.waitForURL(shellUrl); await shell.waitForSelector('#companion', { timeout: 20000 });
    await within(async () => (await d.evaluate(() => MatrixCompanion.state())) === 'open', 8000, 'handshake after the shell returned');
    await shell.evaluate(() => { window.__spy = []; });
    const s3 = await seqAfterClick('sB');
    r.ok('desktop: a vc-applied with the right nonce and the real shell window but from a foreign ORIGIN alone does not move its sequence', s3 < 100000, String(s3));
    const nonceBack = await shell.evaluate(() => window.__vcHandshakeNonce);
    await shell.evaluate(n => window.opener.postMessage({ type: 'vc-applied', nonce: n, seq: 300000 }, '*'), nonceBack); await settle();
    const s4 = await seqAfterClick('sA');
    r.ok('control: a vc-applied with valid source, origin and nonce IS honoured (the next selection continues after it)', s4 > 300000, String(s4));
    await c.shot(shell, 'authority', 'after-forged-messages');

    // ---- direct helper requests: EVERY other prerequisite (Host, Origin, X-VC-Local, session cookie) is valid and exactly one
    // is wrong per request; a control request with all of them valid is answered 200.
    const hp = new URL(shellOrigin).port; const hostOk = new URL(shellOrigin).host;
    const cookie = (await c.ctx.cookies(shellOrigin)).map(x => `${x.name}=${x.value}`).join('; ');
    r.ok('the shell holds exactly one helper session cookie to replay', cookie.split(';').length === 1 && cookie.length > 10, cookie.split(';').length);
    const http = require('http');
    const hreq = (method, pth, headers) => new Promise(res => { const rq = http.request({ host: '127.0.0.1', port: hp, path: pth, method, headers }, rs => { let b = ''; rs.on('data', x => { b += x; }); rs.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { /* not json */ } res({ status: rs.statusCode, body: b, code: j && j.error && j.error.code }); }); }); rq.on('error', e => res({ error: e.code })); rq.end(method === 'POST' ? '{}' : undefined); });
    const good = { host: hostOk, cookie, 'x-vc-local': '1' };
    const withH = (extra, drop = []) => { const h = { ...good, ...extra }; for (const k of drop) delete h[k]; return h; };
    const rej = (name, res, status, code) => r.ok(name, res.status === status && res.code === code && !/mv[bc]_|token/.test(res.body || ''), JSON.stringify(res).slice(0, 220));
    const ctlH = await hreq('GET', '/__vc/api/config', withH({ origin: shellOrigin }));
    r.ok('control: Host, Origin, X-VC-Local and the session cookie all valid -> 200', ctlH.status === 200, JSON.stringify(ctlH).slice(0, 200));
    const wh = await hreq('GET', '/__vc/api/config', withH({ host: 'evil.example', origin: shellOrigin }));
    r.ok('wrong Host alone (valid cookie, Origin, header) is refused by the host router (404 unknown_host) with no data or credential', (wh.status === 404 && wh.code === 'unknown_host') && !/mv[bc]_|token/.test(wh.body || ''), JSON.stringify(wh).slice(0, 220));
    rej('wrong Origin alone (valid Host, cookie, header) -> 403 origin_refused', await hreq('GET', '/__vc/api/config', withH({ origin: 'http://evil.example' })), 403, 'origin_refused');
    rej('a cross-site fetch with no Origin (valid Host, cookie, header) -> 403 origin_refused', await hreq('GET', '/__vc/api/config', withH({ 'sec-fetch-site': 'cross-site' })), 403, 'origin_refused');
    rej('a cross-origin POST (valid Host, cookie, header) -> 403 origin_refused', await hreq('POST', '/__vc/api/browser', withH({ origin: 'http://evil.example', 'content-type': 'application/json' })), 403, 'origin_refused');
    rej('a POST with no Origin at all (valid Host, cookie, header) -> 403 origin_refused', await hreq('POST', '/__vc/api/browser', withH({ 'content-type': 'application/json' })), 403, 'origin_refused');
    rej('missing X-VC-Local alone (valid Host, Origin, cookie) -> 403 header_required', await hreq('GET', '/__vc/api/config', withH({ origin: shellOrigin }, ['x-vc-local'])), 403, 'header_required');
    rej('missing session cookie alone (valid Host, Origin, header) -> 401 no_local_session', await hreq('GET', '/__vc/api/config', withH({ origin: shellOrigin }, ['cookie'])), 401, 'no_local_session');
    rej('an unknown session cookie value alone -> 401 no_local_session', await hreq('GET', '/__vc/api/config', withH({ origin: shellOrigin, cookie: cookie.replace(/=.*/, `=${'0'.repeat(48)}`) })), 401, 'no_local_session');
    r.ok('no stray companion/blank windows were left by these probes', c.strayPages().length === 0 && c.companionPages().length === 1, `${c.strayPages().map(p => p.url())} ${c.companionPages().length}`);
    const dump = JSON.stringify([c.log.console, c.log.network]);
    r.ok('no bridge or capability credential appears in captured console/network diagnostics', !/mv[bc]_[0-9a-f]{12}_/.test(dump), '');
  } finally { await E.save(c, 'authority'); await c.close(); }
  return r.result();
}

module.exports = { live_inventory, companion_opened_tab, recovery, authority };
