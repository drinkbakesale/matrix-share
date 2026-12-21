'use strict';
// Chromium::existing_destination, Chromium::reload, Chromium::fallback, Chromium::base_red.
// REAL: isolated headless Chromium (temporary profile), the SHIPPED unpacked extension (service worker, chrome.windows /
// tabs / tabGroups), the real Matrix visual stack, helper process, companion shell and hooks (tests/focus-placement/lib.cjs),
// authenticated reports through the real PostToolUse hook path, and a real chrome.runtime.reload().
// FIXTURE (not application): windows, tabs and tab groups are created/displaced/minimized through the worker's ORIGINAL
// chrome.* functions (globalThis.__orig), which the application-call recorder does not see. The recorder is reset right before the
// operation under test (in the worker that exists then), so `appCalls` are only what the extension itself did.
// RECORDER: the extension is loaded from a temporary COPY whose every shipped file is byte-identical (sha-256 checked, recorded in
// the observations) plus two harness files: harness-recorder.js, run before the shipped code in EVERY worker start (so a replacement
// worker after chrome.runtime.reload records from its first instruction, before any application code runs), and harness-boot.js, the
// manifest's service_worker, which only importScripts() the recorder and then the shipped background.js. Nothing is injected
// after the fact and nothing is ever reset after the reload.
// Honest limits: headless Chromium has no window manager; windows.update(focused) does not reorder a compositor, so this
// verifies Chrome's window state, geometry, the `focused` flag and the ORDER of the extension's focus calls, not macOS z-order,
// Spaces or animation. Window recency is learned from real onFocusChanged events.
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http'); const crypto = require('crypto');
const lib = require('../focus-placement/lib.cjs');
const { L, makeRig, sleep, ORIGIN } = lib;
const ui = require('../browser-reuse/cases-ui.cjs');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const FOCUS_KEYS = ['left', 'top', 'width', 'height'];
const rect = w => Object.fromEntries(FOCUS_KEYS.map(k => [k, w[k]]));
const EFFECT = /^(windows\.(update|create|remove)|tabs\.(move|update|create|remove|group|ungroup)|tabGroups\.(update|move))$/;
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const RECORDER_SRC = `// harness recorder: wraps chrome.tabs/windows/tabGroups/scripting BEFORE the extension code runs
(() => {
  if (globalThis.__orig) return;
  globalThis.__orig = {}; globalThis.__appCalls = [];
  globalThis.__recorder = { bootAt: Date.now(), origin: performance.timeOrigin, resets: 0 };
  for (const ns of ['tabs', 'windows', 'tabGroups', 'scripting']) {
    const api = chrome[ns]; if (!api) continue; globalThis.__orig[ns] = {};
    for (const k of Object.keys(api)) {
      if (typeof api[k] !== 'function' || /^on[A-Z]/.test(k)) continue;
      const o = api[k].bind(api); globalThis.__orig[ns][k] = o;
      api[k] = (...a) => { let args; try { args = JSON.parse(JSON.stringify(a)); } catch { args = String(a); } globalThis.__appCalls.push({ api: ns + '.' + k, args, t: Date.now(), w: globalThis.__recorder.origin }); return o(...a); };
    }
  }
  globalThis.__resetCalls = () => { globalThis.__recorder.resets += 1; globalThis.__appCalls = []; };
})();
`;
const BOOT_SRC = "importScripts('harness-recorder.js'); importScripts('background.js');\n";

// A temporary copy of the extension directory under test with the recorder wired in. Every original file is verified identical.
function instrumentedExtension(srcDir) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-ext-'));
  const files = fs.readdirSync(srcDir).filter(f => fs.statSync(path.join(srcDir, f)).isFile());
  for (const f of files) fs.copyFileSync(path.join(srcDir, f), path.join(dir, f));
  const man = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8')); const origWorker = man.background.service_worker;
  man.background = { ...man.background, service_worker: 'harness-boot.js' };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(man, null, 2));
  fs.writeFileSync(path.join(dir, 'harness-recorder.js'), RECORDER_SRC); fs.writeFileSync(path.join(dir, 'harness-boot.js'), BOOT_SRC.replace("'background.js'", `'${origWorker}'`));
  const identical = files.filter(f => f !== 'manifest.json').every(f => sha(path.join(srcDir, f)) === sha(path.join(dir, f)));
  const m2 = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); const diffKeys = Object.keys({ ...man, ...m2 }).filter(k => !same(m2[k], man[k]));
  const orig = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
  const manifestDiff = Object.keys({ ...orig, ...m2 }).filter(k => !same(orig[k], m2[k]));
  void diffKeys;
  return { dir, evidence: { files: files.length, shippedFilesByteIdentical: identical, manifestKeysChanged: manifestDiff, originalWorker: origWorker, keyUnchanged: orig.key === m2.key, version: orig.version } };
}

// Disposal registry shared with the signal path (closeAll): everything a scenario allocates is registered here the moment it exists,
// so SIGINT/SIGTERM/SIGHUP (which call closeAll and exit without unwinding the scenario's finally) release the extension copy, profile,
// loopback server and browser even while setup is still in progress. Idempotent; once cancelled, setup stops and late registrations
// are disposed immediately.
const pending = []; let cancelled = false;
const reg = f => { if (cancelled) { Promise.resolve().then(f).catch(() => {}); throw new Error('cancelled: the run was interrupted'); } pending.push(f); return f; };
const stillOn = () => { if (cancelled) throw new Error('cancelled: the run was interrupted'); };
async function runPending() { while (pending.length) { const f = pending.pop(); try { await f(); } catch { /* closing */ } } }
async function closeAll() { cancelled = true; await runPending(); await lib.closeAll(); }

async function scenario({ tag, selected = true, reload = false, shared = true, sharedB = false, withDest = true, patience = 45000 }) {
  const obs = { tag, setupOk: false, errors: [], fixtureOps: [] };
  let rig = null;
  try {
    stillOn(); const pw = ui.loadPlaywright();
    const inst = instrumentedExtension(path.join(L.ROOT, 'browser', 'matrix-focus')); const ext = inst.dir; obs.instrumented = inst.evidence;
    reg(async () => fs.rmSync(ext, { recursive: true, force: true }));
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-chromium-')); reg(async () => fs.rmSync(profile, { recursive: true, force: true }));
    const site = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(`<title>${q.url}</title><h1>${q.url}</h1>`); });
    await new Promise(res => site.listen(0, '127.0.0.1', res)); reg(() => new Promise(res => { site.closeAllConnections && site.closeAllConnections(); site.close(res); }));
    const base = `http://127.0.0.1:${site.address().port}`;
    // The shipped extension is loaded with CDP Extensions.loadUnpacked: an extension given to --load-extension is left DISABLED by
    // chrome.runtime.reload() in headless Chromium, and this case needs a real reload.
    const ctx = await pw.chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, '--enable-unsafe-extension-debugging'] });
    reg(() => ctx.close());
    const swFirst = ctx.waitForEvent('serviceworker', { timeout: 30000 });
    const cdp = await ctx.browser().newBrowserCDPSession(); await cdp.send('Extensions.loadUnpacked', { path: ext });
    stillOn(); let sw = await swFirst; stillOn();
    // That start-up leaves two service-worker targets for the one extension (a harness artefact; a real browser has one). Both would
    // run the same code against the same storage (only the first one receives Chrome events), so only the first is kept.
    await sleep(1500);
    const extIdOf = x => new URL(x.url()).host;
    const swTargets = async () => (await cdp.send('Target.getTargets')).targetInfos.filter(x => x.type === 'service_worker' && x.url.includes(extIdOf(sw)));
    // Close the extra target(s) until exactly one worker is left and stays left (Chrome may start a replacement for a closed one).
    const closeExtras = async () => {
      const first = (await swTargets()).length; let left = first;
      for (let i = 0; i < 6; i++) {
        const t = await swTargets(); left = t.length; if (left <= 1 && i > 0) break;
        for (const x of t.slice(1)) await cdp.send('Target.closeTarget', { targetId: x.targetId }).catch(() => {});
        await sleep(2500);
      }
      obs.workerTargetsAfterClose = (await swTargets()).length;
      return first;
    };
    obs.workerTargetsAtStart = await closeExtras(); stillOn();
    sw = ctx.serviceWorkers().filter(x => x.url().includes(extIdOf(sw)))[0] || sw;
    const extId = new URL(sw.url()).host;
    obs.extension = { id: extId, pinnedId: `chrome-extension://${extId}` === ORIGIN, version: await sw.evaluate(() => chrome.runtime.getManifest().version), timeOrigin1: await sw.evaluate(() => performance.timeOrigin) };

    // ---- fixture (original chrome.* functions are kept so the recorder never sees them) --------------------------------------------
    const fx = (name, fn, arg) => { obs.fixtureOps.push(name); return sw.evaluate(fn, arg); };
    const orig = (ns, fnName, ...a) => sw.evaluate(([n, f, args]) => globalThis.__orig[n][f](...args), [ns, fnName, a]);
    const mkClaude = (name, o) => fx(`create Claude window ${name}`, async ([url, left, top, width, height]) => {
      const win = await chrome.windows.create({ url, left, top, width, height });
      const tabId = win.tabs[0].id; const gid = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: win.id } });
      return { winId: win.id, tabId, gid };
    }, [`${base}/${name}`, o.left, o.top, o.width || 500, o.height || 380]);
    const mkUser = (name, o) => fx(`create user window ${name}`, async ([urls, pinnedFirst]) => {
      const win = await chrome.windows.create({ url: urls[0], left: 80, top: 80, width: 640, height: 480 });
      if (pinnedFirst) await chrome.tabs.update(win.tabs[0].id, { pinned: true });
      for (const u of urls.slice(1)) await chrome.tabs.create({ windowId: win.id, url: u, active: false });
      const tabs = await chrome.tabs.query({ windowId: win.id });
      await chrome.tabs.update(tabs[tabs.length - 1].id, { active: true });
      return { winId: win.id };
    }, [o.urls.map(u => `${base}/${u}`), !!o.pinnedFirst]);
    // the user's own tabs inside a Claude window: a pinned one, an ordinary one, one in an unreported group, and the active one
    const addUserTabs = (winId, p, withGroup) => fx(`add user tabs to Claude window ${p}`, async ([wid, b, pre, grp]) => {
      const pinned = await chrome.tabs.create({ windowId: wid, url: `${b}/${pre}-pinned`, pinned: true, active: false });
      const u1 = await chrome.tabs.create({ windowId: wid, url: `${b}/${pre}-user-1`, active: false });
      const out = { pinned: pinned.id, u1: u1.id };
      if (grp) { const ug = await chrome.tabs.create({ windowId: wid, url: `${b}/${pre}-user-in-unreported-group`, active: false }); await chrome.tabs.group({ tabIds: [ug.id], createProperties: { windowId: wid } }); out.ug = ug.id; }
      const act = await chrome.tabs.create({ windowId: wid, url: `${b}/${pre}-user-active`, active: true }); out.act = act.id;
      return out;
    }, [winId, base, p, !!withGroup]);

    // ---- a Claude window that exists BEFORE Matrix does ----------------------------------------------------------------------------
    const firstWins = await sw.evaluate(async () => (await chrome.windows.getAll()).map(x => x.id)); obs.firstWindowId = firstWins[0];
    obs.tBeforeMatrix = Date.now(); const fa = await mkClaude('alpha', { left: 60, top: 90 }); obs.preMatrixWindowId = fa.winId;
    // A is minimized before Matrix exists; the profile's own first window stays the one new pages open in (the desktop page belongs there, not in A)
    await orig('windows', 'update', fa.winId, { state: 'minimized' }); await orig('windows', 'update', obs.firstWindowId, { focused: true }); obs.fixtureOps.push('minimize A (before Matrix), refocus the first window');

    stillOn(); rig = await makeRig({ tag }); stillOn(); const w = rig.w; obs.tMatrixStarted = Date.now();
    await rig.addSession('A', { window: false }); await rig.addSession('B', { window: false }); await rig.addSession('C', { window: false });
    const opts = await ctx.newPage(); await opts.goto(`chrome-extension://${extId}/options.html`);
    await opts.fill('#cfg', JSON.stringify(rig.cfg)); await opts.click('#save');
    await opts.waitForFunction(() => /Paired/.test(document.getElementById('msg').textContent)); await opts.close();
    await rig.until(() => { const b = w.state().browsers[rig.cfg.browserId]; return b && Date.now() - b.lastSeenAt < 5000 && (b.capabilities || []).includes('placement/1'); }, 'the extension says hello', 30000);
    // the desktop page first, in the profile's own first window
    await rig.openUi({ context: ctx });
    // Playwright opens the desktop page as a tab of the browser's last active window, which is now A: put the page where the user keeps it,
    // in the profile's own first window (harness furniture, a fixture move; the recorder has not been reset yet and is not involved).
    { const find = () => sw.evaluate(async () => (await chrome.tabs.query({})).map(t => ({ id: t.id, windowId: t.windowId, url: t.url }))).then(l => l.find(t => /127\.0\.0\.1:\d+\/$/.test(t.url || '') && !/vc-shell/.test(t.url)));
      let desk = await find();
      if (desk && desk.windowId !== obs.firstWindowId) { await fx('move the desktop page into the profile\'s first window', async ([id, win]) => { await chrome.tabs.move(id, { windowId: win, index: -1 }); }, [desk.id, obs.firstWindowId]); desk = await find(); }
      obs.desktopWindowOk = !!desk && desk.windowId === obs.firstWindowId; if (!obs.desktopWindowOk) obs.errors.push(`the desktop page is not in the profile's first window: ${JSON.stringify(desk)}`); }
    const fb = await mkClaude('beta', { left: -150, top: 40 }); const fc = await mkClaude('gamma', { left: 250, top: 180 });
    // same URL as A and a tab group, never reported. (Only when a destination exists: it is a user window and would itself be an
    // eligible destination, so the no-destination fixture must not contain it.)
    const lookalike = withDest ? await mkClaude('alpha', { left: 280, top: 200 }) : { winId: -1, tabId: -1, gid: -1 };
    let c = null; let cb = null;
    if (shared) c = await addUserTabs(fc.winId, 'c', true);                    // C is shared with the user's own tabs
    if (sharedB) cb = await addUserTabs(fb.winId, 'b', false);                 // a SECOND shared source
    let u1 = null; let u2 = null;
    if (withDest) {
      u1 = await mkUser('older user window', { urls: ['u1-a', 'u1-b'] });                          // an older eligible window
      u2 = await mkUser('destination', { urls: ['d-pinned', 'd-2', 'd-3'], pinnedFirst: true });  // created last = most recently focused
    } else {
      // no eligible user window: park the desktop page in a popup (never an eligible destination) and close the profile's first window
      await fx('move the desktop tab to a popup and close the first window', async () => {
        const desk = (await chrome.tabs.query({})).find(t => /127\.0\.0\.1:\d+\/$/.test(t.url || '') && !/vc-shell/.test(t.url));
        const firstWin = desk.windowId; await chrome.windows.create({ tabId: desk.id, type: 'popup', width: 400, height: 300 });
        const rest = await chrome.tabs.query({ windowId: firstWin }); if (rest.length === 0) return 'gone';
        await chrome.windows.remove(firstWin); return 'closed';
      });
    }
    await sleep(600);
    const tabsNow = () => sw.evaluate(async () => (await chrome.tabs.query({})).map(t => ({ id: t.id, windowId: t.windowId, groupId: t.groupId, url: t.url, active: t.active, pinned: t.pinned, index: t.index })));
    const winsNow = () => sw.evaluate(async () => (await chrome.windows.getAll()).map(x => ({ id: x.id, left: x.left, top: x.top, width: x.width, height: x.height, state: x.state, type: x.type, focused: x.focused })));
    // displace states: A minimized, B offside, lookalike normal
    await orig('windows', 'update', fa.winId, { state: 'minimized' });
    await orig('windows', 'update', fb.winId, { left: -150, top: 40, width: 500, height: 380 });
    // user focus history of the shared sources: B first, then C (C is the most recently focused of them)
    if (sharedB) { await orig('windows', 'update', fb.winId, { focused: true }); await sleep(200); await orig('windows', 'update', fc.winId, { focused: true }); obs.fixtureOps.push('focus B then C'); }
    await sleep(400);
    const tabIn = async id => (await tabsNow()).find(t => t.id === id);
    for (const f of [fa, fb, fc, ...(withDest ? [lookalike] : [])]) f.url = (await tabIn(f.tabId)).url;
    // Matrix learns A, B, C through the real hook path (the lookalike is never reported)
    const observe = async (name, f) => {
      const s = rig.sessions[name];
      const content = JSON.stringify({ availableTabs: [{ tabId: f.tabId, title: name, url: f.url }], selectedTabId: f.tabId, tabGroupId: f.gid });
      await w.runHooks(s.pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: s.conv, tool_input: {}, tool_response: [{ type: 'text', text: content }] });
    };
    await observe('A', fa); await observe('B', fb); await observe('C', fc);
    const reported = [fa, fb, fc];
    obs.ids = { A: fa, B: fb, C: fc, lookalike, u1, u2, userTabs: c, userTabsB: cb };
    obs.setupOk = reported.every(f => f.winId && f.gid > 0) && Object.values(w.state().refs).filter(r => r.kind === 'controlled').length === 3;

    // ---- the recorder (installed by the harness shim at the start of every worker) ----------------------------------------------------
    const workers = () => ctx.serviceWorkers().filter(x => x.url().includes(extId));
    const recorderFacts = () => Promise.all(workers().map(x => x.evaluate(() => ({ live: !!globalThis.__orig && Array.isArray(globalThis.__appCalls), ...(globalThis.__recorder || {}), calls: (globalThis.__appCalls || []).length, firstEffectAt: ((globalThis.__appCalls || []).find(y => /^(windows\.(update|create)|tabs\.(move|update))$/.test(y.api)) || {}).t || null })).catch(() => ({ live: false }))));
    const reset = () => Promise.all(workers().map(x => x.evaluate(() => { globalThis.__resetCalls(); }).catch(() => null)));
    // Loading an unpacked extension over CDP leaves TWO live workers for the one extension in headless Chromium (a harness artefact: a
    // real browser runs one) and both run the same bridge over the same Chrome state, racing each other. Before the operation under test
    // every worker but the oldest is made inert (bridge stopped, restart hook disabled): one worker acts, as in a real browser. Nothing is
    // dropped from the traces: `twinWorkerCalls` counts identical calls from different workers within 150 ms and must be zero.
    obs.twinWorkerCalls = 0;
    const appCalls = async () => {
      const all = (await Promise.all(workers().map(x => x.evaluate(() => globalThis.__appCalls || []).catch(() => [])))).flat().sort((p, q) => p.t - q.t);
      let twins = 0; for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length && all[j].t - all[i].t < 150; j++) if (all[j].w !== all[i].w && all[j].api === all[i].api && JSON.stringify(all[j].args) === JSON.stringify(all[i].args)) { twins += 1; break; }
      obs.twinWorkerCalls = twins; return all;
    };
    const neutralizeExtraWorkers = async () => {
      const ws = workers(); const facts = await recorderFacts(); const order = facts.map((f, i) => ({ f, w: ws[i] })).filter(x => x.f.live).sort((p, q) => p.f.bootAt - q.f.bootAt);
      for (const x of order.slice(1)) await x.w.evaluate(() => { bridge.stop(); start = () => {}; }).catch(() => {});
      obs.neutralizedWorkers = order.slice(1).map(x => x.f.origin); obs.primaryWorker = order[0] && order[0].f.origin; obs.fixtureOps.push('make all but the oldest worker inert (harness: one worker, as in a real browser)');
      await sleep(500);
    };
    const surfaceWin = async () => { const t = (await tabsNow()).find(x => rig.helper && x.url && x.url.startsWith(rig.helper.shellOrigin)); return t ? (await winsNow()).find(x => x.id === t.windowId) : null; };
    const effectsOf = calls => calls.filter(x => EFFECT.test(x.api));
    const converged = async () => {
      const sh = await surfaceWin(); if (!sh) return false;
      const ws = await winsNow(); const ts = await tabsNow();
      const atFocus = f => { const x = ws.find(y => y.id === f.winId); return !!x && x.state === 'normal' && same(rect(x), rect(sh)); };
      const clean = (f, user) => !user || ts.filter(t => t.windowId === f.winId).every(t => t.id === f.tabId);
      return reported.every(atFocus) && clean(fc, c) && clean(fb, cb);
    };
    const quiesce = async (ms = 2500) => {
      const end = Date.now() + 60000; let last = -1; let since = Date.now();
      while (Date.now() < end) { const n = effectsOf(await appCalls()).length; if (n !== last) { last = n; since = Date.now(); } if (Date.now() - since >= ms) return true; await sleep(300); }
      return false;
    };
    const waitConverged = async () => { const end = Date.now() + patience; while (Date.now() < end) { if (await converged()) return true; await sleep(400); } return false; };
    const snapshot = async () => ({ windows: await winsNow(), tabs: await tabsNow() });
    const lastFocusRaise = calls => { const r = calls.filter(x => x.api === 'windows.update' && x.args[1] && x.args[1].focused === true); return r.length ? r[r.length - 1].args[0] : null; };

    // ---- the operation under test: the focus window opens (with B selected, or with nothing selected) ----------------------------------------
    await neutralizeExtraWorkers();
    obs.recencyBefore = await sw.evaluate(async () => (await chrome.storage.local.get('focusRecency')).focusRecency || null);
    obs.before = await snapshot(); obs.preOpCalls = (await appCalls()).filter(x => EFFECT.test(x.api)); await reset();
    obs.recorderFacts0 = await recorderFacts(); obs.recorderLive = obs.recorderFacts0.length > 0 && obs.recorderFacts0.every(f => f.live && f.resets === 1 && f.calls === 0); obs.opStart = Date.now();
    const placeCompanion = async () => {       // the popup opens larger than headless Chromium's 800x600 screen allows; the fixture sets a reachable rectangle
      const end = Date.now() + 20000; let sh = null; while (Date.now() < end && !sh) { sh = await surfaceWin(); if (!sh) await sleep(100); }
      if (sh) { obs.fixtureOps.push('set the focus window rectangle'); await orig('windows', 'update', sh.id, { left: -120, top: 60, width: 900, height: 600 }); }
    };
    if (selected) {
      const popupP = ctx.waitForEvent('page'); await rig.dpage.click('#selB'); rig.shell = await popupP; await placeCompanion(); await rig.shell.waitForSelector('#companion', { timeout: 20000 });
    } else { const p = rig.openShell(); const q = placeCompanion(); await Promise.all([p, q]); }
    obs.startupConverged = await waitConverged(); await quiesce();
    obs.after = await snapshot(); obs.appCalls = await appCalls(); obs.shell = await surfaceWin();
    obs.recorderFacts1 = await recorderFacts(); obs.opEnd = Date.now(); obs.shellOrigin = rig.helper && rig.helper.shellOrigin;
    obs.lastRaise = lastFocusRaise(obs.appCalls); obs.focusedAfter = (obs.after.windows.find(x => x.focused) || {}).id || null;
    obs.generation1 = w.state().browsers[rig.cfg.browserId].generation;
    if (!obs.recorderLive) obs.errors.push('the application-call recorder was not live and empty at the start of the operation');

    if (reload) {
      // ---- displace again, add user tabs with fixture calls, then a REAL extension reload -------------------------------------
      await orig('windows', 'update', fa.winId, { state: 'minimized' });
      await orig('windows', 'update', fb.winId, { left: 5, top: 5, width: 500, height: 400 });
      await orig('windows', 'update', fc.winId, { state: 'normal' }); await orig('windows', 'update', fc.winId, { left: 300, top: 150, width: 480, height: 380 });
      if (shared) obs.newUserTab = (await sw.evaluate(async ([winId, b]) => (await globalThis.__orig.tabs.create({ windowId: winId, url: `${b}/c-added-before-reload`, active: false })).id, [fc.winId, base]));
      if (sharedB) obs.newUserTabB = (await sw.evaluate(async ([winId, b]) => (await globalThis.__orig.tabs.create({ windowId: winId, url: `${b}/b-added-before-reload`, active: false })).id, [fb.winId, base]));
      obs.fixtureOps.push('displace A, B, C; add user tabs to the shared sources');
      await sleep(500);
      obs.beforeReload = await snapshot(); obs.preReloadWorker = (await recorderFacts()).map(f => ({ origin: f.origin, calls: f.calls }));
      const swP = ctx.waitForEvent('serviceworker', { timeout: 30000 });
      obs.reloadAt = Date.now(); await sw.evaluate(() => { chrome.runtime.reload(); }).catch(() => {});
      sw = await swP;
      // NOTHING is reset or re-installed from here: the replacement worker's recorder was running before its application code.
      await sleep(600);
      obs.extension.timeOrigin2 = await sw.evaluate(() => performance.timeOrigin);
      obs.extension.version2 = await sw.evaluate(() => chrome.runtime.getManifest().version);
      obs.extension.id2 = new URL(sw.url()).host;
      obs.replacementWorkers = await recorderFacts();
      obs.extension.freshWorker = obs.replacementWorkers.length > 0 && obs.replacementWorkers.every(f => f.live && f.origin !== obs.extension.timeOrigin1 && f.resets === 0);
      await rig.until(() => w.state().browsers[rig.cfg.browserId].generation > obs.generation1, 'the reloaded extension reconnects with a new generation', 30000).catch(e => obs.errors.push(String(e.message)));
      obs.generation2 = w.state().browsers[rig.cfg.browserId].generation;
      obs.reloadConverged = await waitConverged(); await quiesce();
      obs.afterReload = await snapshot(); obs.appCallsReload = await appCalls();
      obs.replacementWorkersEnd = await recorderFacts();
      obs.lastRaiseReload = lastFocusRaise(obs.appCallsReload); obs.focusedAfterReload = (obs.afterReload.windows.find(x => x.focused) || {}).id || null;
      obs.shellAfterReload = await surfaceWin();
    }
    obs.placementCommands = rig.placementCommands().map(x => [x.state, x.wire.mode, x.wire.focus, x.result && x.result.reason]);
    obs.created = { windows: effectsOf(obs.appCalls.concat(obs.appCallsReload || [])).filter(x => x.api === 'windows.create').length };
    obs.base = base; obs.fc = fc;
  } catch (e) { obs.errors.push(String(e && e.stack || e)); }
  finally {
    if (rig) { try { await rig.close(); } catch { /* closing */ } }
    await runPending();
  }
  return obs;
}

module.exports = { scenario, instrumentedExtension, rect, same, EFFECT, closeAll };
