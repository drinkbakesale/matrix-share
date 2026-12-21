'use strict';
// Real-stack rig for the companion reliability acceptance (and its base audit probe).
//
// REAL, production code, unmodified: the Matrix visual stack on loopback (registry, browser service/store, routes), the
// production /api/companion/config route (server/lib/companion-config.js mounted by the rig exactly as server.js does -
// for a base checkout, which has no such module, the BASE's own handler text is extracted from its server.js and run),
// the shipped desktop.html + desktop.js + desktop-companion.js served from server/public, the shipped helper
// (scripts/matrix-companion) as child processes, the companion shell, the hook commands run as child processes, and real
// Chromium running the shipped, unmodified matrix-focus extension beside a separate observer extension that records
// every window/group/tab event into chrome.storage.
// SIMULATED, and named as such: the Claude-in-Chrome tool transport (synthetic tool envelopes through the real hook
// commands; fixture code plays "Claude's extension" by creating windows/groups/tabs through the OBSERVER worker),
// a remote (Tailscale) peer (Chromium host-resolver mapping of a *.ts.net name onto loopback), and popup denial where a
// case says so. NOT tested: a signed-in Claude, macOS Spaces/display focus, a real tailnet.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { L, makeRig, sleep } = require('../focus-placement/lib.cjs');
const ui = require('../browser-reuse/cases-ui.cjs');

const ROOT = L.ROOT;
const PRIVATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-home-'));
process.env.MATRIX_HOME = PRIVATE_HOME;                       // the notify module reads MATRIX_HOME at load
process.on('exit', () => { try { fs.rmSync(PRIVATE_HOME, { recursive: true, force: true }); } catch { /* best effort */ } });
const express = require(require.resolve('express', { paths: [ROOT] }));
const notifyRoutes = require(path.join(ROOT, 'server/lib/notify-routes'));
const sessionsLib = require(path.join(ROOT, 'server/lib/sessions'));
const attention = require(path.join(ROOT, 'server/lib/attention'));

const OBSERVER_BG = `
globalThis.__chain = Promise.resolve();
globalThis.rec = (type, data) => { const e = { t: Date.now(), type, ...data }; globalThis.__chain = globalThis.__chain.then(async () => { const s = await chrome.storage.local.get('log'); const l = s.log || []; l.push(e); await chrome.storage.local.set({ log: l }); }).catch(() => {}); };
globalThis.getLog = async () => { await globalThis.__chain; return (await chrome.storage.local.get('log')).log || []; };
chrome.windows.onCreated.addListener(w => rec('window_created', { id: w.id, wtype: w.type }));
chrome.windows.onRemoved.addListener(id => rec('window_removed', { id }));
chrome.tabGroups.onCreated.addListener(g => rec('group_created', { id: g.id, windowId: g.windowId }));
chrome.tabGroups.onRemoved.addListener(g => rec('group_removed', { id: g.id }));
chrome.tabGroups.onMoved.addListener(g => rec('group_moved', { id: g.id, windowId: g.windowId }));
chrome.tabs.onCreated.addListener(t => rec('tab_created', { id: t.id, windowId: t.windowId, groupId: t.groupId, url: t.pendingUrl || t.url || '' }));
chrome.tabs.onAttached.addListener((id, i) => rec('tab_attached', { id, windowId: i.newWindowId }));
chrome.tabs.onDetached.addListener((id, i) => rec('tab_detached', { id, windowId: i.oldWindowId }));
chrome.tabs.onRemoved.addListener((id, i) => rec('tab_removed', { id, windowId: i.windowId, windowClosing: !!i.isWindowClosing }));
chrome.tabs.onUpdated.addListener((id, ch, t) => {
  if (ch.groupId !== undefined) rec('tab_group_changed', { id, groupId: ch.groupId });
  if (ch.url !== undefined || ch.title !== undefined) rec('tab_updated', { id, windowId: t.windowId, groupId: t.groupId, url: ch.url !== undefined ? ch.url : (t.url || ''), title: ch.title !== undefined ? ch.title : (t.title || '') });
});
`;
const OBSERVER_MANIFEST = { manifest_version: 3, name: 'companion-reliability observer (test only)', version: '1', permissions: ['tabs', 'tabGroups', 'storage'], background: { service_worker: 'obs-bg.js' } };

// Run the config route the way server.js does. A checkout that predates server/lib/companion-config.js is mounted from
// ITS OWN server.js handler text, so a base run exercises the base's actual route, not a replica written here.
function mountConfigRoute(app, cfgEnv) {
  const mod = path.join(ROOT, 'server/lib/companion-config.js');
  if (fs.existsSync(mod)) { require(mod).mount(app, { env: cfgEnv }); return 'server/lib/companion-config.js'; }
  const src = fs.readFileSync(path.join(ROOT, 'server/server.js'), 'utf8');
  const a = src.indexOf("app.get('/api/companion/config'"); const b = src.indexOf('\n});', a);
  if (a < 0 || b < 0) throw new Error('base config handler not found in server.js');
  // eslint-disable-next-line no-new-func
  new Function('app', 'process', src.slice(a, b + 4))(app, { env: cfgEnv });
  return 'server/server.js (base inline handler, extracted verbatim)';
}

function mountLegacy(cfgEnv, info) {
  return app => {
    app.use(express.json());
    notifyRoutes.mount(app);
    app.get('/api/sessions', (req, res) => { sessionsLib.listLiveSessions().then(sessions => res.json({ sessions }), e => res.status(500).json({ error: e.message })); });
    info.configRoute = mountConfigRoute(app, cfgEnv);
    app.get('/api/projects/inactive', (req, res) => res.json({ projects: [] }));
    app.use(express.static(path.join(ROOT, 'server/public')));
    app.use('/api', (req, res) => res.status(404).json({ error: 'not in this harness' }));
  };
}

async function waitFor(fn, { timeoutMs = 10000, everyMs = 100, what = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch { v = false; }
    if (v) return { value: v, ms: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) { const e = new Error(`timed out after ${timeoutMs} ms waiting for ${what}`); e.timedOut = true; throw e; }
    await sleep(everyMs);
  }
}
// -> { ok, ms }, never throws on timeout (a case asserts on it).
async function within(fn, timeoutMs, what) { try { const r = await waitFor(fn, { timeoutMs, what }); return { ok: true, ms: r.ms, value: r.value }; } catch (e) { return { ok: false, ms: timeoutMs, error: e.message }; } }

async function startHelper(rig, name, { port = null, pairOnly = false, cfgFile = null } = {}) {
  const w = rig.w;
  const file = cfgFile || path.join(w.tmpHome, `helper-${name}`, 'companion.json');
  if (!fs.existsSync(file)) {
    const { code } = L.H.issueCode(path.join(w.env.home, 'visual'), { perms: ['visual:read', 'visual:write'] });
    const pair = await L.runNode(path.join(ROOT, 'scripts/matrix-companion'), ['pair', '--endpoint', w.env.origin, '--code', code, '--config', file, '--allow-loopback'], { env: { HOME: w.fakeHome } });
    if (pair.code !== 0) throw new Error(`helper pair failed: ${pair.stderr}`);
  }
  const h = { name, cfgFile: file, child: null, shellOrigin: null, stdout: '', stderr: '', exit: null };
  h.start = async (extra = []) => {
    h.stdout = ''; h.stderr = ''; h.exit = null;
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts/matrix-companion'), 'start', '--config', file, '--json', ...(port && !extra.includes('--port') ? ['--port', String(port)] : []), ...extra], { env: { ...process.env, HOME: w.fakeHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    h.child = child; w.children.push(child);
    child.stdout.on('data', d => { h.stdout += d; }); child.stderr.on('data', d => { h.stderr += d; });
    child.on('exit', (code, sig) => { h.exit = { code, sig }; });
    const got = await within(() => { if (h.exit) return 'exit'; for (const line of h.stdout.split('\n')) { try { const j = JSON.parse(line); if (j.shellOrigin) return j; } catch { /* partial */ } } return false; }, 20000, `helper ${name} start`);
    if (got.ok && got.value !== 'exit') { h.shellOrigin = got.value.shellOrigin; h.info = got.value; return { ok: true, info: got.value }; }
    return { ok: false, exit: h.exit, stderr: h.stderr };
  };
  h.stop = async () => {
    const c = h.child; if (!c || h.exit) return;
    c.kill('SIGTERM');
    await within(() => !!h.exit, 5000, 'helper exit'); if (!h.exit) { try { c.kill('SIGKILL'); } catch { /* gone */ } await within(() => !!h.exit, 3000, 'helper kill'); }
  };
  h.kill = async () => { const c = h.child; if (!c || h.exit) return; try { c.kill('SIGKILL'); } catch { /* gone */ } await within(() => !!h.exit, 3000, 'helper kill'); };
  rig.cleanup.push(async () => { try { await h.kill(); } catch { /* closing */ } });
  return h;
}

// opts: { tag, chromium:true, extension:true }
async function buildRig({ tag, chromium = true, extension = true, hostMap = null, trustedHosts = null } = {}) {
  const info = {};
  const cfgEnv = { MATRIX_VISUAL_ENABLED: '1' };
  // A remote browser reaches Matrix by a MagicDNS name; production trusts such a name through MATRIX_TRUSTED_HOSTS (the
  // ingress guard reads it when the app is composed). Nothing else about the guard is changed.
  const prevTrusted = process.env.MATRIX_TRUSTED_HOSTS; if (trustedHosts) process.env.MATRIX_TRUSTED_HOSTS = trustedHosts;
  let rig; try { rig = await makeRig({ tag, envOptions: { mountApp: mountLegacy(cfgEnv, info) } }); } finally { if (prevTrusted === undefined) delete process.env.MATRIX_TRUSTED_HOSTS; else process.env.MATRIX_TRUSTED_HOSTS = prevTrusted; }
  const w = rig.w; const env = w.env;
  const prevTmux = process.env.TMUX;
  process.env.TMUX = `${env.sock},1,0`;
  sessionsLib.resetSessionCache();
  for (const k of ['pendingAttention', 'pendingAlerts', 'lastSeenQuestions', 'dismissedUntilChange']) for (const key of Object.keys(attention[k] || {})) delete attention[k][key];
  rig.cleanup.push(async () => { if (prevTmux === undefined) delete process.env.TMUX; else process.env.TMUX = prevTmux; sessionsLib.resetSessionCache(); });
  const c = { rig, w, env, cfgEnv, info, panes: {}, tokens: {}, log: { console: [], network: [], pages: [] }, shots: [], timeline: [], fixture: [] };
  c.configRoute = () => info.configRoute;
  // The observer worker is woken by Chrome events and can stamp them a few hundred ms late, so a mark first lets the
  // backlog drain: events stamped before the mark then really happened before it.
  c.mark = async label => { await sleep(900); const t = Date.now(); c.timeline.push({ t, label }); return t; };
  c.token = async () => (c.tokens.rw = c.tokens.rw || await env.pair(['visual:read', 'visual:write', 'visual:produce']));
  c.addSession = async (name, conv) => {
    const pane = w.session(name); const claude = w.claude(pane, conv || `conv_${name}`); await claude.sessionStart();
    return (c.panes[name] = { name, pane, claude, conv: conv || `conv_${name}`, inc: await w.incarnation(name) });
  };
  c.report = async (name, tabs, gid, selectedTabId) => {
    const p = c.panes[name];
    const content = JSON.stringify({ availableTabs: tabs.map(t => ({ tabId: t.tabId, title: t.title || `t${t.tabId}`, url: t.url })), selectedTabId: selectedTabId === undefined ? tabs[0].tabId : selectedTabId, tabGroupId: gid });
    await w.runHooks(p.pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: p.conv, tool_input: {}, tool_response: [{ type: 'text', text: content }] });
  };
  c.refs = (name, kind) => Object.values(w.state().refs).filter(r => r.incarnation === c.panes[name].inc && (!kind || r.kind === kind));
  c.state = () => w.state();
  c.until = (fn, what, timeoutMs = 20000) => waitFor(fn, { timeoutMs, what });
  c.within = within;

  // ---- the site Chrome loads (fixture pages; /redir redirects, /title?t= sets the title)
  const site = http.createServer((q, s) => {
    const u = new URL(q.url, 'http://x');
    if (u.pathname === '/redir') { s.writeHead(302, { location: '/final' }); return s.end(); }
    s.writeHead(200, { 'content-type': 'text/html' });
    s.end(`<!doctype html><title>${(u.searchParams.get('t') || u.pathname).replace(/[<>]/g, '')}</title><h1>${u.pathname}</h1>`);
  });
  await new Promise(res => site.listen(0, '127.0.0.1', res));
  rig.cleanup.push(() => new Promise(res => { if (site.closeAllConnections) site.closeAllConnections(); site.close(res); }));
  c.site = `http://127.0.0.1:${site.address().port}`;

  c.helper = await startHelper(rig, 'studio');
  const st = await c.helper.start();
  if (!st.ok) throw new Error(`studio helper failed to start: ${st.stderr}`);
  cfgEnv.MATRIX_COMPANION_SHELL_ORIGIN = c.helper.shellOrigin;

  if (!chromium) return c;
  const pw = ui.loadPlaywright(); c.pw = pw;
  const extDir = path.join(ROOT, 'browser', 'matrix-focus');
  const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-observer-'));
  rig.cleanup.push(async () => fs.rmSync(obsDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(obsDir, 'manifest.json'), JSON.stringify(OBSERVER_MANIFEST)); fs.writeFileSync(path.join(obsDir, 'obs-bg.js'), OBSERVER_BG);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-chromium-'));
  rig.cleanup.push(async () => fs.rmSync(profile, { recursive: true, force: true }));
  // Loaded with launch flags (one worker per extension). Extensions.loadUnpacked was tried first and leaves TWO live worker
  // targets for one extension (two bridges, two observers), which is a harness artifact the product does not have.
  const list = `${extension ? extDir + ',' : ''}${obsDir}`;
  const args = [`--disable-extensions-except=${list}`, `--load-extension=${list}`];
  if (hostMap) args.push(`--host-resolver-rules=${hostMap}`);
  const ctx = await pw.chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args });
  rig.cleanup.push(() => ctx.close());
  c.ctx = ctx; c.extDir = extDir;
  c.baseline = new Set(ctx.pages());               // the browser's own launch tab (about:blank) is furniture, not an application window
  c.newPages = () => ctx.pages().filter(p => !c.baseline.has(p));
  const findSw = async name => { const has = () => ctx.serviceWorkers().find(s => s.url().endsWith(name)); let s = has(); const end = Date.now() + 30000; while (!s && Date.now() < end) { await sleep(200); s = has(); } if (!s) throw new Error(`no service worker ${name}`); return s; };
  c.obs = await findSw('/obs-bg.js');
  c.sw = async () => findSw('/background.js');
  c.workerCount = async name => { const browserCdp = await ctx.browser().newBrowserCDPSession(); return (await browserCdp.send('Target.getTargets')).targetInfos.filter(x => x.type === 'service_worker' && x.url.endsWith(`/${name}`)).length; };
  // A suspended MV3 worker: its target is closed; Chrome starts it again for the next extension event (same browser run).
  c.suspendWorker = async name => { const browserCdp = await ctx.browser().newBrowserCDPSession(); const { targetInfos } = await browserCdp.send('Target.getTargets'); for (const t of targetInfos.filter(x => x.type === 'service_worker' && x.url.endsWith(`/${name}`))) await browserCdp.send('Target.closeTarget', { targetId: t.targetId }); };
  c.version = ctx.browser().version();

  // diagnostics for every page of the context
  const hook = p => {
    const tag2 = () => { try { return p.url(); } catch { return '?'; } };
    c.log.pages.push({ t: Date.now(), opened: true });
    p.on('console', m => { if (c.log.console.length < 400) c.log.console.push({ t: Date.now(), page: tag2(), type: m.type(), text: m.text().slice(0, 300) }); });
    p.on('pageerror', e => { if (c.log.console.length < 400) c.log.console.push({ t: Date.now(), page: tag2(), type: 'pageerror', text: String(e && e.message || e).slice(0, 300) }); });
    p.on('requestfailed', r => { if (c.log.network.length < 400) c.log.network.push({ t: Date.now(), url: r.url().slice(0, 200), failure: (r.failure() || {}).errorText }); });
    p.on('response', r => { if (r.status() >= 400 && c.log.network.length < 400) c.log.network.push({ t: Date.now(), url: r.url().slice(0, 200), status: r.status() }); });
  };
  ctx.on('page', hook); rig.cleanup.push(async () => { ctx.off('page', hook); });

  if (extension) {
    const sw = await c.sw();
    c.extId = new URL(sw.url()).host;
    const opts = await ctx.newPage();
    await opts.goto(`chrome-extension://${c.extId}/options.html`);
    await opts.fill('#cfg', JSON.stringify(rig.cfg)); await opts.click('#save');
    await opts.waitForFunction(() => /Paired/.test(document.getElementById('msg').textContent)); await opts.close();
    await c.until(() => { const b = w.state().browsers[rig.cfg.browserId]; return b && Date.now() - b.lastSeenAt < 5000 && (b.capabilities || []).includes('placement/1'); }, 'the shipped extension says hello', 30000);
  }

  // ---- Chrome-side helpers (read: independent of the application; write: fixture only, always logged)
  c.chromeTabs = () => c.obs.evaluate(async () => (await chrome.tabs.query({})).map(t => ({ id: t.id, windowId: t.windowId, groupId: t.groupId, url: t.url || t.pendingUrl || '', title: t.title || '', index: t.index })));
  c.chromeWindows = () => c.obs.evaluate(async () => (await chrome.windows.getAll({ populate: true })).map(x => ({ id: x.id, type: x.type, state: x.state, tabs: (x.tabs || []).map(t => t.id) })));
  // The observer can be loaded as two worker targets (see the focus harness notes): identical records are collapsed.
  c.events = async () => { const last = new Map(); return (await c.obs.evaluate(() => globalThis.getLog())).sort((x, y) => x.t - y.t).filter(e => { const k = `${e.type}|${e.id}|${e.groupId}|${e.windowId}|${e.url || ''}|${e.title || ''}`; const p = last.get(k); last.set(k, e.t); return !(p !== undefined && e.t - p < 300); }); };
  c.eventsSince = async t => (await c.events()).filter(e => e.t >= t);
  c.makeGroup = async (paths, left) => {
    const urls = paths.map(p => `${c.site}${p}`);
    const r = await c.obs.evaluate(async ([us, left0]) => {
      const win = await chrome.windows.create({ url: us[0], left: left0, top: 100, width: 700, height: 500 });
      const ids = [win.tabs[0].id];
      for (const u of us.slice(1)) ids.push((await chrome.tabs.create({ windowId: win.id, url: u, active: false })).id);
      const gid = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId: win.id } });
      await chrome.tabGroups.update(gid, { title: 'Claude (MCP)' });
      return { winId: win.id, tabIds: ids, gid };
    }, [urls, left]);
    c.fixture.push({ t: Date.now(), op: 'makeGroup', ...r });
    return { ...r, urls };
  };
  c.fixtureAddTab = async (f, p) => { const url = `${c.site}${p}`; const id = await c.obs.evaluate(async ([g, win, u]) => { const t = await chrome.tabs.create({ windowId: win, url: u, active: false }); await chrome.tabs.group({ tabIds: [t.id], groupId: g }); return t.id; }, [f.gid, f.winId, url]); c.fixture.push({ t: Date.now(), op: 'addTabToGroup', tabId: id }); return { id, url }; };
  c.fixtureNavigate = async (tabId, p) => { await c.obs.evaluate(([id, u]) => chrome.tabs.update(id, { url: u }), [tabId, `${c.site}${p}`]); c.fixture.push({ t: Date.now(), op: 'navigate', tabId, p }); };
  c.fixtureRemove = async tabId => { await c.obs.evaluate(id => chrome.tabs.remove(id), tabId); c.fixture.push({ t: Date.now(), op: 'removeTab', tabId }); };
  c.fixturePersonalTab = async p => { const url = p.startsWith('http') ? p : `${c.site}${p}`; const w2 = await c.obs.evaluate(async u => { const win = await chrome.windows.create({ url: u, left: 300, top: 150, width: 400, height: 300 }); return { winId: win.id, tabId: win.tabs[0].id }; }, url); c.fixture.push({ t: Date.now(), op: 'personalTab', ...w2 }); return { ...w2, url }; };

  // ---- the desktop (real desktop.html) and the shell
  c.openDesktop = async (url = null, { ctx: useCtx = ctx } = {}) => {
    const page = await useCtx.newPage();
    await page.goto(url || `${env.origin}/desktop.html`);
    await page.waitForFunction(() => typeof selectProject === 'function' && typeof MatrixCompanion !== 'undefined', null, { timeout: 20000 });
    return page;
  };
  c.rowReady = (page, name) => page.waitForFunction(n => !!document.querySelector(`.project-item[data-session="${n}"]`), name, { timeout: 20000 });
  c.clickRow = (page, name) => page.click(`.project-item[data-session="${name}"] .project-content`);
  c.companionPages = (shellOrigin = c.helper.shellOrigin) => ctx.pages().filter(p => { try { return p.url().startsWith(shellOrigin); } catch { return false; } });
  c.strayPages = (shellOrigin = c.helper.shellOrigin) => c.newPages().filter(p => { let u = ''; try { u = p.url(); } catch { return false; } return /^http:\/\/vc-[a-z0-9-]+\.localhost/.test(u) ? !u.startsWith(shellOrigin) : (u === '' || u.startsWith('chrome-error:')); });
  c.shell = (shellOrigin = c.helper.shellOrigin) => c.companionPages(shellOrigin)[0] || null;
  c.shellList = page => page.evaluate(() => [...document.querySelectorAll('#browser-list li')].map(li => ({ id: li.dataset.refId, kind: li.dataset.kind, status: li.dataset.status, fresh: li.dataset.freshness, title: (li.querySelector('.ref-title') || {}).textContent, url: (li.querySelector('.ref-url') || {}).textContent, text: li.textContent })));
  // A mandatory screenshot that cannot be taken is a FAILURE of the case (recorded here; the runner fails the case on it).
  c.captureErrors = [];
  c.shot = async (page, caseName, name) => {
    const dir = path.join(c.evidenceDir || os.tmpdir(), caseName); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${name}.png`);
    try { await page.screenshot({ path: f }); if (!fs.existsSync(f) || fs.statSync(f).size < 500) throw new Error('empty screenshot file'); c.shots.push(path.relative(c.evidenceDir || os.tmpdir(), f)); }
    catch (e) { c.captureErrors.push({ what: `screenshot ${caseName}/${name}`, error: String(e && e.message || e).slice(0, 200) }); }
  };
  // The selected session's controlled tabs as the SHELL shows them, with the Chrome tab id Matrix recorded for each row,
  // against the real Chrome tabs of the group (read independently through the observer extension).
  c.uiTabs = async shell => { const st = c.state(); return (await c.shellList(shell)).filter(x => x.kind === 'controlled' && x.status === 'observed').map(x => ({ tabId: (st.refs[x.id] || {}).tabId, url: x.url, title: x.title })).sort((a, b) => a.tabId - b.tabId); };
  c.chromeGroupTabs = async gid => (await c.chromeTabs()).filter(t => t.groupId === gid).map(t => ({ tabId: t.id, url: t.url, title: t.title })).sort((a, b) => a.tabId - b.tabId);
  c.uiMatchesChrome = async (shell, gid) => { const ui = await c.uiTabs(shell); const chrome = await c.chromeGroupTabs(gid); return { ok: JSON.stringify(ui) === JSON.stringify(chrome), ui, chrome }; };
  c.windowCount = async () => (await c.chromeWindows()).length;
  c.close = () => rig.close();
  return c;
}

function recorder(id) {
  const rec = L.recorder(id); const orig = rec.result; rec.result = () => ({ ...orig(), subs: rec.subs });
  if (process.env.CR_VERBOSE) for (const k of ['ok', 'eq', 'has']) { const f = rec[k]; rec[k] = (...a) => { const v = f(...a); const s = rec.subs[rec.subs.length - 1]; process.stderr.write(`  ${s.ok ? '.' : 'x'} ${s.name}${s.ok ? '' : ': ' + s.detail}\n`); return v; }; }
  return rec;
}

module.exports = { recorder, buildRig, startHelper, waitFor, within, sleep, ROOT, L, ui, OBSERVER_BG, mountConfigRoute };
