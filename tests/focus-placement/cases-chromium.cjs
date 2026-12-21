'use strict';
// Placement::chromium_flow - real Chromium, the SHIPPED unpacked extension (service worker, real
// chrome.windows / chrome.tabs / chrome.tabGroups), the real helper, shell and desktop-companion.js,
// the production Matrix stack and hooks. Fixture code creates tabs, windows and groups only during setup
// (and moves the companion window to a known rectangle to "move" it); the application under test may not.
// Honest limits: headless Chromium has no window manager, so this is NOT evidence of focus, Spaces or
// animation behaviour on macOS, and the Claude-in-Chrome extension itself is absent (no login).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { L, makeRig, recorder, sleep, ORIGIN, unhandled } = require('./lib.cjs');
const ui = require('../browser-reuse/cases-ui.cjs');

const FORBIDDEN_API = /chrome\.(tabs|windows|tabGroups|scripting)\.(create|move|group|ungroup|remove|reload|duplicate|discard|goBack|goForward|executeScript|insertCSS|registerContentScripts)\b|tabs\.update\(\s*[^,]+,\s*\{[^}]*url/;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function chromium_flow() {
  const r = recorder('Placement::chromium_flow');
  const rig = await makeRig({ tag: 'chromflow' });
  const diag = { snapshots: {}, notes: [] };
  try {
    const w = rig.w;
    await rig.addSession('A', { window: false }); await rig.addSession('B', { window: false });
    const pw = ui.loadPlaywright();
    const ext = path.join(L.ROOT, 'browser', 'matrix-focus');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-chromium-')); rig.cleanup.push(async () => fs.rmSync(profile, { recursive: true, force: true }));
    const site = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(`<title>${q.url}</title><h1>${q.url}</h1>`); });
    await new Promise(res => site.listen(0, '127.0.0.1', res)); rig.cleanup.push(() => new Promise(res => { site.closeAllConnections && site.closeAllConnections(); site.close(res); }));
    const base = `http://127.0.0.1:${site.address().port}`;
    const ctx = await pw.chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
    rig.cleanup.push(() => ctx.close());
    let sw = ctx.serviceWorkers()[0]; if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
    const extId = new URL(sw.url()).host;
    r.ok('the shipped unpacked extension loads under its pinned id', `chrome-extension://${extId}` === ORIGIN, extId);
    const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
    r.ok('manifest: still only tabs/storage/alarms, no content scripts, no windows or scripting permission, no broad hosts', same(manifest.permissions.slice().sort(), ['alarms', 'storage', 'tabGroups', 'tabs']) && !manifest.content_scripts && !(manifest.host_permissions || []).some(p => /<all_urls>|https?:\/\/\*\//.test(p)), JSON.stringify(manifest.permissions));
    const src = ['bridge-core.js', 'placement-core.js', 'background.js'].map(f => fs.readFileSync(path.join(ext, f), 'utf8')).join('\n');
    r.ok('extension source contains no create/move/group/ungroup/remove/reload/navigate/scripting call', !FORBIDDEN_API.test(src), (src.match(FORBIDDEN_API) || [''])[0]);

    // pair the extension (the same credential `init` installed the hooks for), through its own options page
    const opts = await ctx.newPage();
    await opts.goto(`chrome-extension://${extId}/options.html`);
    await opts.fill('#cfg', JSON.stringify(rig.cfg)); await opts.click('#save');
    await opts.waitForFunction(() => /Paired/.test(document.getElementById('msg').textContent)); await opts.close();
    await rig.until(() => { const b = w.state().browsers[rig.cfg.browserId]; return b && Date.now() - b.lastSeenAt < 5000 && (b.capabilities || []).includes('placement/1'); }, 'the extension says hello with the placement capability', 30000);
    r.ok('the real extension advertised placement/1 to Matrix', true);

    // the desktop page first, in the profile's own first window (a page opened later would land in a controlled window)
    await rig.openUi({ context: ctx });

    // fixture: two real windows, each with one real tab in a real tab group (setup only)
    const mk = async (path0, left) => sw.evaluate(async ([url, left0]) => {
      const win = await chrome.windows.create({ url, left: left0, top: 100, width: 700, height: 500 });
      const tabId = win.tabs[0].id; const gid = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: win.id } });
      return { winId: win.id, tabId, gid, url: win.tabs[0].url || url };
    }, [`${base}${path0}`, left]);
    const fa = await mk('/alpha', 60); const fb = await mk('/beta', 90);
    await sleep(500);
    // Record every Chrome API call the APPLICATION (the shipped extension) makes, inside its own service worker.
    // The fixture reaches Chrome through the saved originals below, so it never appears in this log.
    await sw.evaluate(() => {
      globalThis.__orig = {}; globalThis.__appCalls = [];
      for (const ns of ['tabs', 'windows', 'tabGroups', 'scripting']) {
        const api = chrome[ns]; if (!api) continue; globalThis.__orig[ns] = {};
        for (const k of Object.keys(api)) {
          if (typeof api[k] !== 'function' || /^on[A-Z]/.test(k)) continue;
          const orig = api[k].bind(api); globalThis.__orig[ns][k] = orig;
          api[k] = (...a) => { let args; try { args = JSON.parse(JSON.stringify(a)); } catch { args = String(a); } globalThis.__appCalls.push({ api: `${ns}.${k}`, args }); return orig(...a); };
        }
      }
    });
    const appCalls = () => sw.evaluate(() => globalThis.__appCalls || null);
    const tabsNow = () => sw.evaluate(async () => (await chrome.tabs.query({})).map(t => ({ id: t.id, windowId: t.windowId, groupId: t.groupId, url: t.url, active: t.active })));
    const winsNow = () => sw.evaluate(async () => (await chrome.windows.getAll()).map(x => ({ id: x.id, left: x.left, top: x.top, width: x.width, height: x.height, state: x.state, type: x.type, focused: x.focused })));
    const winOf = async id => (await winsNow()).find(x => x.id === id);
    const urlOf = async id => (await tabsNow()).find(t => t.id === id).url;
    fa.url = await urlOf(fa.tabId); fb.url = await urlOf(fb.tabId);
    r.ok('fixture: A and B are separate real windows with real tab groups', fa.winId !== fb.winId && fa.gid > 0 && fb.gid > 0 && fa.gid !== fb.gid, JSON.stringify([fa, fb]));
    // Matrix learns each group through the real hook path, carrying Chrome's own ids
    const observe = async (name, f) => {
      const s = rig.sessions[name];
      const content = JSON.stringify({ availableTabs: [{ tabId: f.tabId, title: name, url: f.url }], selectedTabId: f.tabId, tabGroupId: f.gid });
      await w.runHooks(s.pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: s.conv, tool_input: {}, tool_response: [{ type: 'text', text: content }] });
    };
    await observe('A', fa); await observe('B', fb);
    r.eq('Matrix holds two controlled references with Chrome\'s own tab ids', Object.values(w.state().refs).filter(x => x.kind === 'controlled').map(x => x.tabId).sort(), [fa.tabId, fb.tabId].sort());

    // the real desktop + helper + shell are already running in this same Chrome profile
    const before = (await tabsNow()).filter(t => !/vc-shell/.test(t.url) && !/127\.0\.0\.1:\d+\/$/.test(t.url) && t.url.startsWith(base)).map(t => [t.id, t.windowId, t.groupId, t.url]).sort((a, b) => a[0] - b[0]);
    diag.snapshots.before = { tabs: await tabsNow(), windows: await winsNow() };
    const popupP = ctx.waitForEvent('page');
    await rig.dpage.click('#selA');
    rig.shell = await popupP; await rig.shell.waitForSelector('#companion', { timeout: 20000 });
    const shell = rig.shell;
    const shellWin = async () => { const t = (await tabsNow()).find(x => x.url.startsWith(rig.helper.shellOrigin)); return t ? winOf(t.windowId) : null; };
    // fixture: put the companion at a known rectangle (a "moved" companion); the app must read it from Chrome
    const setCompanion = async nb => { const t = (await tabsNow()).find(x => x.url.startsWith(rig.helper.shellOrigin)); await sw.evaluate(([id, b]) => globalThis.__orig.windows.update(id, b), [t.windowId, nb]); await sleep(200); return winOf(t.windowId); };
    const bounds = x => ({ left: x.left, top: x.top, width: x.width, height: x.height });
    let comp = await setCompanion({ left: -120, top: 60, width: 900, height: 600 });
    r.eq('fixture: the companion popup is where the case put it (a negative left is valid)', bounds(comp), { left: -120, top: 60, width: 900, height: 600 });

    // the first selection already happened at the popup's initial size; explicit re-select B then A at the known rectangle
    await rig.until(() => rig.surface() && rig.surface().browserId === rig.cfg.browserId, 'the real extension found the real companion tab and claimed it', 40000);
    r.ok('the real extension claimed the surface after finding exactly one tab with its URL', rig.surface().boundGeneration === w.state().browsers[rig.cfg.browserId].generation);
    await rig.dpage.click('#selB');
    await rig.until(async () => { const x = await winOf(fb.winId); return x && same(bounds(x), bounds(comp)) && x.state === 'normal'; }, 'B placed over the companion by the real extension', 40000);
    const bW = await winOf(fb.winId); const aW = await winOf(fa.winId); const cW = await shellWin();
    r.eq('select B: the real B window is exactly at the companion\'s outer bounds', bounds(bW), bounds(comp));
    r.ok('select B: A (another session) is stacked at the same bounds in real Chrome, never minimized', aW.state === 'normal' && same(bounds(aW), bounds(comp)), JSON.stringify(aW));
    r.ok('select B: the companion window is still open, normal, unmoved', cW && same(bounds(cW), bounds(comp)) && cW.state === 'normal', JSON.stringify(cW));
    await rig.until(async () => { const x = await rig.status(); return x.state === 'browser' && x.settled; }, 'the selection to settle (the startup sweep may pull B in before the selection resolves)', 30000);
    const st1 = await rig.status();
    r.ok('Matrix, the shell and Chrome agree: settled, exact', st1.state === 'browser' && st1.settled && st1.result && st1.result.ok && st1.result.exact === true, JSON.stringify(st1));
    r.ok('B\'s selected tab is the active tab of its window', (await tabsNow()).find(t => t.id === fb.tabId).active === true);

    // move the companion: the next selection uses its new bounds
    comp = await setCompanion({ left: 40, top: 30, width: 760, height: 520 });
    await rig.dpage.click('#selA');
    await rig.until(async () => { const x = await winOf(fa.winId); return x && same(bounds(x), bounds(comp)) && x.state === 'normal'; }, 'A placed at the moved companion bounds', 40000);
    r.eq('select A after moving the companion: A follows its new bounds exactly (restored from minimized first)', bounds(await winOf(fa.winId)), { left: 40, top: 30, width: 760, height: 520 });
    await rig.until(async () => { const x = await winOf(fb.winId); return x.state === 'normal' && same(bounds(x), bounds(comp)); }, 'B stacked');
    r.ok('...and B is stacked at the same bounds behind it, never minimized', (await winOf(fb.winId)).state === 'normal');

    // documents: one click, no browser window moved, then one click back to the browser view
    const aBefore = bounds(await winOf(fa.winId)); const tabsBefore = JSON.stringify(await tabsNow());
    await rig.dpage.click('#companion-open');
    await rig.until(async () => (await rig.status()).mode === 'documents' && (await rig.status()).settled, 'documents mode settled');
    r.ok('Documents control: browser windows and tab identities are untouched; the shell still renders', same(bounds(await winOf(fa.winId)), aBefore) && JSON.stringify((await tabsNow()).filter(t => !t.url.startsWith('http://vc-shell'))) === JSON.stringify(JSON.parse(tabsBefore).filter(t => !t.url.startsWith('http://vc-shell'))) && (await shell.locator('#companion').count()) === 1);
    await sleep(4000);
    r.eq('...and nothing moves while documents mode idles through refreshes', bounds(await winOf(fa.winId)), aBefore);
    await shell.waitForSelector('#browser-list li[data-kind="controlled"]', { timeout: 20000 });
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 30000 });
    r.ok('Show controlled tab: back to the browser page at the companion bounds, exact', same(bounds(await winOf(fa.winId)), bounds(await shellWin())) && (await rig.status()).mode === 'browser');

    // identities: nothing the application could touch changed
    const after = (await tabsNow()).filter(t => !/vc-shell/.test(t.url) && !/127\.0\.0\.1:\d+\/$/.test(t.url) && t.url.startsWith(base)).map(t => [t.id, t.windowId, t.groupId, t.url]).sort((a, b) => a[0] - b[0]);
    diag.snapshots.after = { tabs: await tabsNow(), windows: await winsNow() };
    r.eq('real Chrome: every controlled tab keeps its id, window, group and URL across all of the above', after, before);
    const grouped = (await tabsNow()).filter(t => [fa.tabId, fb.tabId].includes(t.id)).map(t => [t.groupId, t.windowId]).sort();
    r.eq('real Chrome: the two tab groups are still in their own windows', grouped, [[fa.gid, fa.winId], [fb.gid, fb.winId]].sort());
    const cmds = rig.placementCommands();
    r.ok('the production bridge received signed placement commands and answered each with a result', cmds.length >= 4 && cmds.every(c => ['done', 'failed'].includes(c.state)) && cmds.some(c => c.state === 'done'), JSON.stringify(cmds.map(c => [c.state, c.wire.mode, c.wire.focus])));
    r.ok('...and no controlled page was created, closed or navigated by anything the application did (the fixture\'s own tabs are the only ones)', (await tabsNow()).filter(t => t.url.startsWith(base)).length === 2);
    diag.notes.push('headless Chromium: focus flags are not exclusive and there is no window manager; macOS Spaces/animation/focus are untested', `commands: ${cmds.length}`);
    const calls = await appCalls(); diag.appChromeCalls = calls;
    const okTabUpdate = c => c.api === 'tabs.update' && c.args.length === 2 && JSON.stringify(Object.keys(c.args[1] || {})) === '["active"]';
    const okWinUpdate = c => c.api === 'windows.update' && c.args.length === 2 && Object.keys(c.args[1] || {}).every(k => ['left', 'top', 'width', 'height', 'focused', 'state'].includes(k));
    const readOnly = c => ['tabs.query', 'tabs.get', 'windows.get', 'windows.getAll', 'windows.getCurrent', 'windows.getLastFocused'].includes(c.api);
    const forbiddenCalls = (calls || []).filter(c => !(readOnly(c) || okTabUpdate(c) || okWinUpdate(c)));
    r.ok('application Chrome API trace was recorded inside the real extension (windows.update calls present)', !!calls && calls.some(c => c.api === 'windows.update'), String((calls || []).length));
    r.ok('zero forbidden Chrome API calls by the application (no create/remove/move/group/ungroup/tabGroups/scripting; tabs.update only {active}; windows.update only geometry/focus/state)', forbiddenCalls.length === 0, JSON.stringify(forbiddenCalls).slice(0, 400));
    r.ok('no unhandled rejection in the harness', unhandled.length === 0, unhandled.join('|').slice(0, 200));
  } catch (e) {
    let extra = ''; try { extra = JSON.stringify({ surface: rig.surface(), cmds: rig.placementCommands().map(c => [c.state, c.wire.mode, c.wire.focus, c.result]), status: rig.shell && await rig.status() }).slice(0, 1500); } catch { /* best effort */ }
    process.stderr.write(`CHROMIUM-DEBUG ${extra}\n`); r.ok('case ran to completion', false, e.stack);
  } finally { await rig.close(); }
  return { ...r.result(), subs: r.subs, diag };
}

module.exports = { chromium_flow };
