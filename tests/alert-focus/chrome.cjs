'use strict';
// Real isolated Chromium for the alert-focus acceptance: the SHIPPED unpacked extension (service worker, real
// chrome.windows/tabs/tabGroups), the real helper process, the real companion shell and the real desktop page served
// from server/public. Fixture code creates windows/tabs/groups during setup only (saved originals, logged separately);
// every Chrome call the extension makes afterwards is recorded in its own service worker.
// Limits: headless Chromium has no window manager - this is not evidence of macOS focus, Spaces or compositing.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { L, ORIGIN, sleep } = require('../focus-placement/lib.cjs');
const ui = require('../browser-reuse/cases-ui.cjs');
const { makeStack, ROOT } = require('./stack.cjs');

const GROUPS_PAGE = p => `<!doctype html><title>${p}</title><h1>${p}</h1>`;

async function openChrome(tag) {
  const s = await makeStack({ tag });
  const { rig, w } = s;
  const pw = ui.loadPlaywright();
  const ext = path.join(ROOT, 'browser', 'matrix-focus');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'af-chromium-'));
  rig.cleanup.push(async () => fs.rmSync(profile, { recursive: true, force: true }));
  const site = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end(GROUPS_PAGE(q.url)); });
  await new Promise(res => site.listen(0, '127.0.0.1', res));
  rig.cleanup.push(() => new Promise(res => { if (site.closeAllConnections) site.closeAllConnections(); site.close(res); }));
  const base = `http://127.0.0.1:${site.address().port}`;
  const ctx = await pw.chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  rig.cleanup.push(() => ctx.close());
  let sw = ctx.serviceWorkers()[0]; if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  const opts = await ctx.newPage();
  await opts.goto(`chrome-extension://${extId}/options.html`);
  await opts.fill('#cfg', JSON.stringify(rig.cfg)); await opts.click('#save');
  await opts.waitForFunction(() => /Paired/.test(document.getElementById('msg').textContent)); await opts.close();
  await rig.until(() => { const b = w.state().browsers[rig.cfg.browserId]; return b && Date.now() - b.lastSeenAt < 5000 && (b.capabilities || []).includes('placement/1'); }, 'the extension says hello with the placement capability', 30000);
  // The desktop: the REAL page. openUi starts the helper and a stub page; the stub is replaced by Matrix's own desktop.html.
  await rig.openUi({ context: ctx });
  s.ref.shellOrigin = rig.helper.shellOrigin;
  await rig.dpage.goto(`${s.env.origin}/desktop.html`);
  await rig.dpage.waitForFunction(() => typeof selectProject === 'function' && typeof MatrixCompanion !== 'undefined', null, { timeout: 20000 });
  await rig.dpage.waitForFunction(() => typeof MatrixCompanion.state === 'function' && MatrixCompanion.state() !== undefined && !document.getElementById('companion-open').hidden, null, { timeout: 20000 });

  const c = { s, rig, w, ctx, sw, base, extId, fixture: [], profile };
  c.ready = null;
  c.tabsNow = () => sw.evaluate(async () => (await chrome.tabs.query({})).map(t => ({ id: t.id, windowId: t.windowId, groupId: t.groupId, url: t.url, active: t.active, index: t.index })));
  c.winsNow = () => sw.evaluate(async () => (await chrome.windows.getAll()).map(x => ({ id: x.id, left: x.left, top: x.top, width: x.width, height: x.height, state: x.state, type: x.type, focused: x.focused })));
  c.lastFocused = () => sw.evaluate(async () => (await chrome.windows.getLastFocused()).id);
  c.winOf = async id => (await c.winsNow()).find(x => x.id === id);
  c.shellTab = async () => (await c.tabsNow()).find(t => t.url.startsWith(rig.helper.shellOrigin));
  c.topology = async () => ({ tabs: (await c.tabsNow()).map(t => [t.id, t.windowId, t.groupId]).sort((a, b) => a[0] - b[0]), windows: (await c.winsNow()).map(x => x.id).sort((a, b) => a - b) });
  // A real window with its tabs in one real tab group (setup only).
  c.makeGroup = async (paths, left) => {
    const r = await sw.evaluate(async ([urls, left0]) => {
      const O = globalThis.__orig;          // the saved originals: fixture setup is never counted as an application call
      const win = await O.windows.create({ url: urls[0], left: left0, top: 100, width: 700, height: 500 });
      const ids = [win.tabs[0].id];
      for (const u of urls.slice(1)) ids.push((await O.tabs.create({ windowId: win.id, url: u, active: false })).id);
      const gid = await O.tabs.group({ tabIds: ids, createProperties: { windowId: win.id } });
      return { winId: win.id, tabIds: ids, gid };
    }, [paths.map(p => `${base}${p}`), left]);
    c.fixture.push({ op: 'makeGroup', ...r });
    return { ...r, urls: paths.map(p => `${base}${p}`) };
  };
  c.fixtureFocus = async winId => { await sw.evaluate(id => globalThis.__orig.windows.update(id, { focused: true }), winId); c.fixture.push({ op: 'focus', winId }); await sleep(200); };
  c.fixtureActivate = async tabId => { await sw.evaluate(id => globalThis.__orig.tabs.update(id, { active: true }), tabId); c.fixture.push({ op: 'activate', tabId }); await sleep(200); };
  // Real membership disappearance in Chrome (setup only, through the saved originals: never counted as an application call).
  c.fixtureRemoveTab = async tabId => { await sw.evaluate(id => globalThis.__orig.tabs.remove(id), tabId); c.fixture.push({ op: 'removeTab', tabId }); await sleep(300); };
  c.fixtureRemoveWindow = async winId => { await sw.evaluate(id => globalThis.__orig.windows.remove(id), winId); c.fixture.push({ op: 'removeWindow', winId }); await sleep(300); };
  c.fixtureBounds =async (winId, b) => { await sw.evaluate(([id, bb]) => globalThis.__orig.windows.update(id, bb), [winId, b]); c.fixture.push({ op: 'bounds', winId, ...b }); await sleep(200); };
  c.instrument = async () => sw.evaluate(() => {
    if (globalThis.__orig) { globalThis.__appCalls = []; return; }
    globalThis.__orig = {}; globalThis.__appCalls = [];
    for (const ns of ['tabs', 'windows', 'tabGroups', 'scripting']) {
      const api = chrome[ns]; if (!api) continue; globalThis.__orig[ns] = {};
      for (const k of Object.keys(api)) {
        if (typeof api[k] !== 'function' || /^on[A-Z]/.test(k)) continue;
        const orig = api[k].bind(api); globalThis.__orig[ns][k] = orig;
        // Each record also keeps the call's COMPLETION: done/ok/error (promise or callback style), so an attempted but rejected
        // call (a focus Chrome refused, a navigation that failed) is distinguishable from one that took effect.
        api[k] = (...a) => {
          let args; try { args = JSON.parse(JSON.stringify(a)); } catch { args = String(a); }
          const rec = { api: `${ns}.${k}`, args, t: Date.now(), done: false, ok: null, error: null };
          globalThis.__appCalls.push(rec);
          const finish = (ok, err) => { rec.done = true; rec.ok = ok; rec.error = err ? String((err && err.message) || err) : null; rec.doneAt = Date.now(); };
          if (typeof a[a.length - 1] === 'function') {
            const cb = a[a.length - 1];
            a[a.length - 1] = (...r) => { const le = chrome.runtime.lastError; finish(!le, le); return cb(...r); };
            return orig(...a);
          }
          let ret;
          try { ret = orig(...a); } catch (e) { finish(false, e); throw e; }
          if (ret && typeof ret.then === 'function') return ret.then(v => { finish(true); return v; }, e => { finish(false, e); throw e; });
          finish(true); return ret;
        };
      }
    }
  });
  c.calls = () => sw.evaluate(() => globalThis.__appCalls || []);
  c.mark = async () => (await c.calls()).length;
  c.since = async m => (await c.calls()).slice(m);
  // The controlled group reports through the real hook path, carrying Chrome's own ids.
  c.report = (name, f, selectedTabId) => s.report(name, f.tabIds.map((id, i) => ({ tabId: id, url: f.urls[i], title: `${name}${i + 1}` })), f.gid, selectedTabId);
  // Desktop: wait until the real sidebar shows the session (and, optionally, its alert hint), then click the real row.
  c.waitRow = (name, alertToo) => rig.dpage.waitForFunction(([n, a]) => { const el = document.querySelector(`.project-item[data-session="${n}"]`); return !!el && (!a || (typeof alertHintFor === 'function' && !!alertHintFor(n))); }, [name, !!alertToo], { timeout: 20000 });
  c.refreshSessions = () => rig.dpage.evaluate(() => loadSessions());
  c.clickRow = async name => rig.dpage.click(`.project-item[data-session="${name}"] .project-content`);
  // First click opens the companion popup (the shell); later clicks reuse it.
  c.clickFirst = async name => {
    const popup = ctx.waitForEvent('page');
    await c.clickRow(name);
    rig.shell = await popup;
    await rig.shell.waitForSelector('#companion', { timeout: 20000 });
    return rig.shell;
  };
  c.placementStatus = () => rig.shell.evaluate(() => window.__vcPlacement.refresh());
  c.settle = async () => { await rig.quiesce({ quietMs: 1200, timeoutMs: 40000 }); };
  c.close = () => rig.close();
  await c.instrument();
  return c;
}

module.exports = { openChrome, L, sleep };
