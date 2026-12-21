'use strict';
// A local app whose OWN response forbids being framed (CSP frame-ancestors 'none', or X-Frame-Options: DENY) must keep that
// policy in the focus window and still be usable there: the shell hands the user to the existing controlled-browser
// placement path (a real Claude Chrome tab on the same app, placed over the companion). Real Chromium, the SHIPPED extension,
// the real helper + shell + registry; only Claude's own tool transport is synthetic (as in the snap regression).
//
// Observed per variant, always against what the browser really did (never header presence):
//   normal tab: the app works; focus frame: the app never ran (the policy held) and the shell says so; click "Show in
//   controlled browser tab": the SAME controlled tab/window (identity unchanged, no new window) lands at the companion's bounds
//   and its real button works exactly as in the normal tab. A non-denying app in the same session still renders (no handoff).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const I = require('./lib.cjs');
const { L } = I;
const F = require(path.join(I.ROOT, 'tests/focus-placement/lib.cjs'));
const ui = require(path.join(I.ROOT, 'tests/browser-reuse/cases-ui.cjs'));

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rect = w => ({ left: w.left, top: w.top, width: w.width, height: w.height });
const recOf = port => new Promise(res => http.get({ host: '127.0.0.1', port, path: '/__rec' }, r => { let b = ''; r.on('data', d => { b += d; }); r.on('end', () => res(JSON.parse(b))); }).on('error', () => res(null)));
const rec = (R, k, expected, actual, pass) => { R[k] = { expected, actual, pass: pass === undefined ? eq(expected, actual) : pass }; };

async function variant(kind, tmp, R) {
  let rig = null; let ctx = null;
  try {
    rig = await F.makeRig({ tag: `embed-${kind}` });
    await rig.addSession('A', { window: false });
    const sid = rig.sessions.A.sid;
    const denyApp = await I.startPaneApp(rig.w, `deny${kind}`, { inSession: sid, env: { FX_DENY: kind } });
    const okApp = await I.startPaneApp(rig.w, `ok${kind}`, { inSession: sid });
    const outputIdOf = port => Object.values(rig.w.env.state().outputs || {}).find(o => o.locator && o.locator.type === 'runtime' && o.locator.port === port).id;

    const observer = path.join(tmp, `observer-${kind}`); fs.mkdirSync(observer, { recursive: true });
    fs.writeFileSync(path.join(observer, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'embed observer', version: '1', permissions: ['tabs', 'tabGroups', 'storage'], background: { service_worker: 'observer.js' } }));
    fs.writeFileSync(path.join(observer, 'observer.js'), "globalThis.log=[]; chrome.windows.onCreated.addListener(w=>log.push({kind:'window',id:w.id})); chrome.tabs.onCreated.addListener(t=>log.push({kind:'tab',id:t.id}));");
    const ext = path.join(I.ROOT, 'browser/matrix-focus');
    ctx = await ui.loadPlaywright().chromium.launchPersistentContext(path.join(tmp, `profile-${kind}`), { channel: 'chromium', headless: true, args: ['--enable-unsafe-extension-debugging', `--disable-extensions-except=${ext},${observer}`] });
    const cdp = await ctx.browser().newBrowserCDPSession();
    await cdp.send('Extensions.loadUnpacked', { path: observer });
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: ext });
    await rig.until(() => ctx.serviceWorkers().find(s => s.url().endsWith('/background.js')), 'shipped worker');
    const obs = await rig.until(() => ctx.serviceWorkers().find(s => s.url().endsWith('/observer.js')), 'observer worker');
    const opts = await ctx.newPage(); await opts.goto(`chrome-extension://${loaded.id}/options.html`);
    await opts.fill('#cfg', JSON.stringify(rig.cfg)); await opts.click('#save');
    await opts.waitForFunction(() => /Paired/.test(document.getElementById('msg').textContent)); await opts.close();
    await rig.until(() => { const b = rig.w.state().browsers[rig.cfg.browserId]; return b && b.lastSeenAt > Date.now() - 5000; }, 'bridge live');

    // NORMAL TAB control: the very same app, opened directly in a plain tab of the same Chromium.
    const normal = await ctx.newPage(); await normal.goto(`${denyApp.url}/`);
    await normal.locator('#count-btn').click({ timeout: 8000 });
    const normalCount = (await normal.locator('#count').textContent()).trim();
    const normalHeaders = await normal.evaluate(async () => { const r = await fetch('/'); return { csp: r.headers.get('content-security-policy'), xfo: r.headers.get('x-frame-options') }; });
    rec(R, 'normal_tab.app_works', '1', normalCount);
    rec(R, 'normal_tab.app_really_forbids_framing', kind === 'csp' ? "frame-ancestors 'none'" : 'DENY', kind === 'csp' ? normalHeaders.csp : normalHeaders.xfo);
    await normal.close();

    // the controlled window: Claude's tab group on the app's own address
    const made = await obs.evaluate(async url => {
      const w = await chrome.windows.create({ url, left: 180, top: 160, width: 640, height: 480 });
      const t = w.tabs[0]; const gid = await chrome.tabs.group({ tabIds: [t.id], createProperties: { windowId: w.id } });
      await chrome.tabGroups.update(gid, { title: 'Claude (MCP)' });
      return { win: w.id, tab: t.id, gid };
    }, `${denyApp.url}/`);
    const sess = rig.sessions.A;
    await rig.w.runHooks(sess.pane, 'PostToolUse', `${F.L.PREFIX}tabs_context_mcp`, { session_id: sess.conv, tool_input: { createIfEmpty: false }, tool_use_id: `embed_${kind}_${Date.now()}`, tool_response: [{ type: 'text', text: JSON.stringify({ availableTabs: [{ tabId: made.tab, title: 'app', url: `${denyApp.url}/` }], selectedTabId: made.tab, tabGroupId: made.gid }) }] });
    await rig.until(() => Object.values(rig.w.state().bindings).some(b => b.inventory && b.inventory.groupId === made.gid), 'authenticated group report stored').catch(e => { throw new Error(`${e.message}; bindings=${JSON.stringify(Object.values(rig.w.state().bindings).map(b => ({ inv: b.inventory && b.inventory.groupId, noGroup: b.noGroup, intent: b.intent })))} hooks=${JSON.stringify((rig.w.hookOutputs || []).slice(-3)).slice(0, 600)}`); });

    await rig.openUi({ context: ctx });
    await rig.select('A');
    const shell = rig.shell;
    const stateOf = () => shell.evaluate(() => document.getElementById('render-state').dataset.state);
    const winBounds = id => obs.evaluate(async i => { const w = await chrome.windows.get(i); return { left: w.left, top: w.top, width: w.width, height: w.height, state: w.state }; }, id);
    const shellWin = () => obs.evaluate(async origin => { const t = (await chrome.tabs.query({})).find(x => (x.url || '').startsWith(origin)); const w = await chrome.windows.get(t.windowId); return { tab: t.id, win: t.windowId, url: t.url, left: w.left, top: w.top, width: w.width, height: w.height }; }, rig.helper.shellOrigin);
    // headless Chrome has a small screen: put the companion at a rectangle it can actually hold (as the snap regression does)
    await obs.evaluate(async origin => { const t = (await chrome.tabs.query({})).find(x => (x.url || '').startsWith(origin)); await chrome.windows.update(t.windowId, { left: 40, top: 30, width: 760, height: 520 }); }, rig.helper.shellOrigin);
    await new Promise(r => setTimeout(r, 800));
    const shellBefore = await shellWin();

    // the user picks the app's tab in the focus window
    await rig.until(() => { try { outputIdOf(denyApp.port); outputIdOf(okApp.port); return true; } catch { return false; } }, 'runtime outputs registered');
    const denyId = outputIdOf(denyApp.port);
    const appBefore = await recOf(denyApp.port);
    await shell.locator(`#tab-strip [data-output-id="${denyId}"]`).first().click({ timeout: 15000 });
    await shell.waitForFunction(() => ['blocked', 'rendered', 'error', 'unknown'].includes(document.getElementById('render-state').dataset.state), null, { timeout: 30000 }).catch(() => {});
    await shell.waitForFunction(() => document.getElementById('render-state').dataset.state === 'blocked', null, { timeout: 8000 }).catch(() => {});
    const st = await stateOf();
    const frame = await I.frameState(shell);
    const app = await recOf(denyApp.port);
    const reqsDuring = (app.reqs || []).length - appBefore.reqs.length;
    rec(R, 'focus.shell_reports_embedding_denied', 'blocked', st);
    rec(R, 'focus.app_did_not_run_in_the_frame', { upstreamAskedForTheDocument: true, appScriptsRan: false }, { upstreamAskedForTheDocument: reqsDuring > 0, appScriptsRan: app.sseOpen > appBefore.sseOpen }, reqsDuring > 0 && app.sseOpen === appBefore.sseOpen);
    rec(R, 'focus.frame_blank_and_strict', { src: 'about:blank', sandbox: 'allow-scripts allow-same-origin allow-forms allow-downloads', allow: null }, { src: frame.src, sandbox: frame.sandbox, allow: frame.allow });
    rec(R, 'focus.preview_frame_hidden_no_app_content', { hidden: true, appControls: 0 }, await shell.evaluate(() => { const p = document.getElementById('preview'); let n = -1; try { n = p.contentDocument ? p.contentDocument.querySelectorAll('#count-btn').length : -2; } catch { n = -3; } return { hidden: p.hidden, appControls: n === -3 ? 0 : n === -2 ? 0 : n }; }));

    const place = shell.locator('#embed-place');
    rec(R, 'focus.placement_button_offered_and_enabled', { visible: true, enabled: true }, { visible: await place.isVisible(), enabled: await place.isEnabled().catch(() => false) });

    // Make the controlled window demonstrably NOT at the companion, then use the shipped placement path by a real click.
    await obs.evaluate(async id => { await chrome.windows.update(id, { state: 'normal', left: 150, top: 250, width: 420, height: 280 }); }, made.win);
    const moved = await winBounds(made.win);
    const target = await shellWin();
    rec(R, 'placement.setup_window_not_at_companion', true, !eq(rect(moved), rect(target)), !eq(rect(moved), rect(target)));
    await obs.evaluate(() => { globalThis.log = []; });
    await place.click({ timeout: 8000 });
    let after = null; const t0 = Date.now();
    R['placement.diagnostic'] = { expected: 'informational', pass: true, informational: true, actual: null };
    while (Date.now() - t0 < 12000) { after = await winBounds(made.win); if (eq(rect(after), rect(await shellWin())) && after.state === 'normal') break; await new Promise(r => setTimeout(r, 150)); }
    const tgt = await shellWin();
    R['placement.diagnostic'].actual = { msg: await shell.locator('#embed-msg').textContent(), refMsg: await shell.locator('#browser-list .ref-msg').allTextContents(), commands: rig.placementCommands().map(c => ({ state: c.state, revision: c.revision, mode: c.wire && c.wire.mode, target: c.wire && c.wire.target })), surface: rig.surface() && { intent: rig.surface().intent, last: rig.surface().last, lastAttempt: rig.surface().lastAttempt } };
    const live = await obs.evaluate(async id => { const t = await chrome.tabs.get(id); return { windowId: t.windowId, groupId: t.groupId, url: t.url }; }, made.tab);
    const events = await obs.evaluate(() => globalThis.log);
    rec(R, 'placement.controlled_window_at_companion_bounds', rect(tgt), rect(after || {}), !!after && eq(rect(after), rect(tgt)) && after.state === 'normal');
    rec(R, 'placement.same_tab_window_group_no_new_window', { windowId: made.win, groupId: made.gid, newWindows: 0, newTabs: 0 }, { windowId: live.windowId, groupId: live.groupId, newWindows: events.filter(e => e.kind === 'window').length, newTabs: events.filter(e => e.kind === 'tab').length });
    const shellAfter = await shellWin();
    rec(R, 'placement.companion_window_intact', { tab: shellBefore.tab, win: shellBefore.win }, { tab: shellAfter.tab, win: shellAfter.win });

    // the real control in the placed (controlled) tab: same result as the normal tab
    const page = ctx.pages().find(p => p.url().startsWith(denyApp.url));
    let placedCount = 'no page';
    if (page) { await page.locator('#count-btn').click({ timeout: 8000 }); placedCount = (await page.locator('#count').textContent()).trim(); }
    rec(R, 'placed_tab.app_works_like_normal_tab', normalCount, placedCount);

    // a non-denying app in the same session is still framed and rendered (no spurious handoff)
    if (kind === 'csp') {
      const okId = outputIdOf(okApp.port);
      await shell.locator(`#tab-strip [data-output-id="${okId}"]`).first().click({ timeout: 15000 });
      await shell.waitForFunction(() => document.getElementById('render-state').dataset.state === 'rendered', null, { timeout: 30000 }).catch(() => {});
      const okFrame = await I.frameState(shell);
      const hidden = !(await place.isVisible());
      rec(R, 'control.non_denying_app_still_renders_in_frame', { state: 'rendered', placementButtonHidden: true, appControlInFrame: 1 }, { state: okFrame.state, placementButtonHidden: hidden, appControlInFrame: await shell.frameLocator('#preview').locator('#count-btn').count() });
    }
    return R;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    try { await F.closeAll(); } catch { /* closing */ }
  }
}

async function run(tmp) {
  const out = {};
  for (const kind of (process.env.EMBED_KINDS || 'csp,xfo').split(',')) {
    out[kind] = {};
    try { await variant(kind, tmp, out[kind]); } catch (e) { out[kind].setupError = { expected: 'setup completes', actual: String(e && e.stack).slice(0, 600), pass: false }; }
  }
  return out;
}

module.exports = { run };
