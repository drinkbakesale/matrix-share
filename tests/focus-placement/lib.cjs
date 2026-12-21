'use strict';
// Rig for the placement acceptance. REAL (production code, unmodified): the Matrix visual stack on
// loopback, the hook commands, the laptop helper process, the companion shell and desktop-companion.js
// running in Chromium, and the bridge core (bridge-core.js + placement-core.js). DOUBLED, and named as
// such: the Chrome windows/tabs API (chrome-double.cjs) and the Claude-in-Chrome tool transport
// (FakeChrome from tests/browser-reuse). The double's companion tab follows the REAL shell page's URL,
// so surface identity is exercised for real; its window bounds are what the case seeds.

const fs = require('fs');
const path = require('path');
const http = require('http');
const L = require('../browser-reuse/lib.cjs');
const ui = require('../browser-reuse/cases-ui.cjs');
const { bridgeOrigin } = require('../browser-reuse/cases-misc.cjs');
const { ChromeDouble } = require('./chrome-double.cjs');
const bridgeCore = require(path.join(L.ROOT, 'browser/matrix-focus/bridge-core.js'));

const ORIGIN = bridgeOrigin();
const C = { left: -1440, top: 40, width: 1200, height: 820 };       // the seeded companion rectangle (negative left: a second monitor)
const U = { A: 'https://alpha.test/dashboard?tab=1', B: 'https://beta.test/report', C: 'https://gamma.test/' };
const IDS = { A: { tab: 21, group: 7, win: 3 }, B: { tab: 51, group: 8, win: 4 }, C: { tab: 71, group: 9, win: 5 } };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const clone = v => JSON.parse(JSON.stringify(v));
const sleep = L.sleep;
const unhandled = [];
process.on('unhandledRejection', e => { unhandled.push(String(e && e.stack || e)); });

const rigs = new Set();
const evidence = [];
const takeEvidence = () => evidence.splice(0, evidence.length);
let sharedBrowser = null;
async function getBrowser() { if (!sharedBrowser) sharedBrowser = await ui.loadPlaywright().chromium.launch(); return sharedBrowser; }
async function closeAll() {
  for (const r of [...rigs]) { try { await r.close(); } catch { /* closing */ } }
  if (sharedBrowser) { try { await sharedBrowser.close(); } catch { /* closing */ } sharedBrowser = null; }
}

function desktopPage() {
  const js = fs.readFileSync(path.join(L.ROOT, 'server/public/desktop-companion.js'));
  return { js, html: `<!doctype html><title>desk</title><button id="companion-open"></button>
<button id="selA">A</button><button id="selB">B</button><button id="selC">C</button><button id="selN">N</button>
<script src="/desktop-companion.js"></script><script>
const map={selA:['sA','alpha'],selB:['sB','alpha'],selC:['sC','alpha'],selN:['sN','alpha']};
for(const id in map)document.getElementById(id).onclick=()=>MatrixCompanion.onSelect(...map[id]);</script>` };
}

async function makeRig(opts = {}) {
  const w = await L.makeWorld({ tag: opts.tag || 'placement', envOptions: opts.envOptions });
  const rig = { w, cleanup: [], double: new ChromeDouble(), sessions: {}, shell: null, ctx: null, dpage: null, helper: null, desktop: null, bridges: [], sessionStore: {} };
  rigs.add(rig);
  rig.close = async () => {
    rigs.delete(rig);
    evidence.push({ rig: opts.tag || 'placement', chromeCalls: rig.bridges.map(b => ({ browser: b.cfg.browserId.slice(0, 4), forbidden: b.double.forbidden, trace: b.double.trace.map(e => ({ n: e.n, op: e.op, args: e.args, ...(e.error ? { error: e.error } : {}), ...(e.fault ? { fault: e.fault } : {}) })) })),
      commands: Object.values((() => { try { return w.state().commands; } catch { return {}; } })()).filter(c => c.kind === 'placement').map(c => ({ id: c.id, state: c.state, revision: c.revision, seq: c.seq, mode: c.wire.mode, focus: c.wire.focus, target: c.wire.target, tuck: c.wire.tuck.map(t => t.key.slice(-12)), result: c.result })) });
    for (const f of rig.cleanup.reverse()) { try { await f(); } catch { /* closing */ } }
    rig.cleanup = [];
    await w.close();
  };
  try {
    rig.cfg = await w.init();
    rig.token = await w.env.pair(['visual:produce', 'visual:read', 'visual:write']);
    const D = rig.double;
    // The fixed furniture of the user's Chrome: the desktop window, a personal window, and an unrelated
    // window whose tab looks exactly like A's (same title and URL, but in no controlled group).
    D.addWindow({ id: 101, left: 0, top: 0, width: 1500, height: 900 }).addTab({ id: 901, windowId: 101, url: 'http://desktop.test/desktop.html', title: 'Matrix' });
    D.addWindow({ id: 110, left: 30, top: 30, width: 900, height: 700 }).addTab({ id: 910, windowId: 110, url: 'https://personal.test/inbox', title: 'Inbox' });
    D.addWindow({ id: 111, left: 60, top: 60, width: 900, height: 700 }).addTab({ id: 911, windowId: 111, url: U.A, title: 'Alpha dashboard' });
    rig.baseline = D.snapshot();

    // ---- sessions: a tmux session, a Claude conversation, and (optionally) its controlled window
    rig.addSession = async (name, { window = true, tabs = null, observe = true } = {}) => {
      const sid = `s${name}`; const conv = `conv${name}`; const id = IDS[name] || IDS.A;
      const pane = w.session(sid); const claude = w.claude(pane, conv); await claude.sessionStart();
      const s = { name, sid, conv, pane, claude, inc: await w.incarnation(sid), ids: id, url: U[name] };
      rig.sessions[name] = s;
      if (window) rig.openWindow(name, tabs);
      if (window && observe) await rig.observe(name);
      return s;
    };
    // A controlled group in its own window, in BOTH the Chrome double and Claude's tool transport.
    rig.openWindow = (name, tabs = null, ids = null) => {
      const s = rig.sessions[name]; const id = ids || s.ids;
      const list = tabs || [{ id: id.tab, url: s.url, title: `${name} page` }];
      D.addWindow({ id: id.win, left: 100 + id.win * 10, top: 100, width: 800, height: 600 });
      for (const t of list) D.addTab({ id: t.id, windowId: id.win, groupId: id.group, url: t.url, title: t.title || 'page' });
      w.chrome.seed(s.conv, list.map(t => ({ id: t.id, title: t.title || 'page', url: t.url })), { groupId: id.group });
    };
    rig.observe = name => rig.sessions[name].claude.call('tabs_context_mcp', { createIfEmpty: false });

    // ---- the bridge (production core) over a Chrome double, for a paired browser
    rig.makeBridge = (cfg = rig.cfg, double = D, { placement = true, sessionStore } = {}) => {
      const sess = sessionStore || (rig.sessionStore[cfg.browserId] = rig.sessionStore[cfg.browserId] || {});
      const storage = { get: async () => ({ config: cfg }), set: async () => {},
        getSession: async k => (sess[k] === undefined ? {} : { [k]: clone(sess[k]) }), setSession: async o => { for (const [k, v] of Object.entries(o)) sess[k] = clone(v); } };
      const bridge = bridgeCore.createBridge({ placement, chrome: double.chrome, fetch: (u, i) => fetch(u, { ...i, headers: { ...i.headers, Origin: ORIGIN } }), storage, now: () => Date.now() + w.env.clock.offset });
      const b = { bridge, double, cfg, sess, running: null };
      rig.bridges.push(b);
      b.start = async () => { await bridge.hello(); b.running = bridge.run({ waitMs: 1500 }); rig.cleanup.push(async () => { bridge.stop(); await b.running; }); };
      return b;
    };

    // ---- the real helper, desktop page and Chromium (only when the case wants the UI)
    rig.openUi = async ({ scopeSessions = null, context = null } = {}) => {
      const { code } = L.H.issueCode(path.join(w.env.home, 'visual'), { perms: ['visual:read', 'visual:write'], ...(scopeSessions ? { sessions: scopeSessions } : {}) });
      const cfgFile = path.join(w.tmpHome, 'helper', 'companion.json');
      const pair = await L.runNode(path.join(L.ROOT, 'scripts/matrix-companion'), ['pair', '--endpoint', w.env.origin, '--code', code, '--config', cfgFile, '--allow-loopback'], { env: { HOME: w.fakeHome } });
      if (pair.code !== 0) throw new Error(`helper pair failed: ${pair.stderr}`);
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, [path.join(L.ROOT, 'scripts/matrix-companion'), 'start', '--config', cfgFile, '--json'], { env: { ...process.env, HOME: w.fakeHome }, stdio: ['ignore', 'pipe', 'pipe'] });
      w.children.push(child); rig.cleanup.push(async () => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      const info = await L.H.waitFor(() => { for (const line of out.split('\n')) { try { const j = JSON.parse(line); if (j.shellOrigin || j.shellUrl) return j; } catch { /* partial */ } } return false; }, { timeoutMs: 20000, what: 'helper start' });
      rig.helper = { child, cfgFile, shellOrigin: info.shellOrigin || new URL(info.shellUrl).origin };
      const dp = desktopPage();
      const server = http.createServer((q, s) => {
        if (q.url === '/api/companion/config') { s.writeHead(200, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ enabled: true, shellOrigin: rig.helper.shellOrigin })); }
        if (q.url === '/desktop-companion.js') { s.writeHead(200, { 'content-type': 'text/javascript' }); return s.end(dp.js); }
        s.writeHead(200, { 'content-type': 'text/html' }); return s.end(dp.html);
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      rig.desktop = { server, url: `http://127.0.0.1:${server.address().port}/` };
      rig.cleanup.push(() => new Promise(res => { server.closeAllConnections && server.closeAllConnections(); server.close(res); }));
      if (context) { rig.ctx = context; }
      else { const browser = await getBrowser(); rig.ctx = await browser.newContext(); rig.cleanup.push(() => rig.ctx.close()); }
      rig.dpage = await rig.ctx.newPage();
      await rig.dpage.goto(rig.desktop.url);
      if (context) return;                                   // real Chrome: there is no double to describe the windows
      // The companion window is in the user's Chrome: the double tracks the REAL shell page's URL.
      D.addWindow({ id: 100, ...C, type: 'popup' });
      D.ignoreIds.add(900);                       // its URL is the real page's; its window/group identity is asserted separately
      D.addTab({ id: 900, windowId: 100, url: '', title: 'Matrix companion', urlFn: () => (rig.shell && !rig.shell.isClosed() ? rig.shell.url() : 'about:blank'), existsFn: () => !!rig.shell && !rig.shell.isClosed() });
    };
    // Select a session in the DESKTOP (opens the companion popup the first time) and return the shell page.
    rig.select = async name => {
      const first = !rig.shell || rig.shell.isClosed();
      const popup = first ? rig.ctx.waitForEvent('page') : null;
      await rig.dpage.click(`#sel${name}`);
      if (first) {
        rig.shell = await popup;
        await rig.shell.waitForSelector('#companion', { timeout: 20000 });
        rig.shell.on('close', () => {});
      }
      // Return only once Matrix has ACCEPTED this selection (a slow session lookup must not look like "settled").
      const want = rig.sessions[name] && rig.sessions[name].inc;
      if (want) await rig.until(() => { const s = rig.surface(); return !!(s && s.intent && s.intent.incarnation === want); }, `Matrix to receive the selection of ${name}`, 30000);
      return rig.shell;
    };

    // Open the companion from the Documents control WITHOUT selecting anything (a shell with no selection).
    rig.openShell = async () => {
      const popup = rig.ctx.waitForEvent('page');
      await rig.dpage.waitForSelector('#companion-open:not([hidden])', { timeout: 15000 });
      await rig.dpage.click('#companion-open');
      rig.shell = await popup;
      await rig.shell.waitForSelector('#companion', { timeout: 20000 });
      await rig.shell.waitForFunction(() => !!(window.__vcPlacement && window.__vcPlacement.marker()), null, { timeout: 20000 });
      await rig.until(() => rig.surface() && rig.surface().expiresAt > Date.now(), 'surface registered');
      return rig.shell;
    };
    // Let one bridge see its hints (claims the surface when it finds the tab); no selection involved.
    rig.claim = async (b = rig.bridges[0]) => { await b.bridge.pollOnce(300); return rig.surface(); };

    // ---- state, settling and the raw bridge wire
    rig.state = () => w.state();
    rig.surface = () => Object.values(w.state().surfaces || {})[0] || null;
    rig.pending = () => Object.values(w.state().commands).filter(c => c.kind === 'placement' && ['queued', 'delivered'].includes(c.state));
    rig.placementCommands = () => Object.values(w.state().commands).filter(c => c.kind === 'placement');
    // Settled = no placement command in flight and no new Chrome call for a quiet interval. Bounded.
    rig.quiesce = async ({ quietMs = 900, timeoutMs = 30000, what = 'placement to settle' } = {}) => {
      const end = Date.now() + timeoutMs; let lastN = -1; let since = Date.now();
      for (;;) {
        // Reads (a bridge looking for the companion every poll) are not activity; effects and commands are.
        const n = rig.bridges.reduce((a, b) => a + b.double.effects().length + b.double.forbidden.length, 0) + rig.placementCommands().length + rig.pending().length * 1000;
        if (n !== lastN) { lastN = n; since = Date.now(); }
        if (!rig.pending().length && Date.now() - since >= quietMs) return;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(100);
      }
    };
    rig.until = (fn, what, timeoutMs = 25000) => L.H.waitFor(fn, { timeoutMs, everyMs: 100, what });
    rig.poll = async (cfg = rig.cfg, { waitMs = 0 } = {}) => {
      const st = w.state().browsers[cfg.browserId];
      return w.env.req('POST', '/browser/bridge/poll', { headers: { authorization: `Bearer ${cfg.token}`, origin: ORIGIN }, body: { generation: st.generation, waitMs } });
    };
    // The state the shell itself shows (helper -> Matrix status route), not a test-side recomputation.
    // Hand one command to a bridge core and report the outcome to Matrix exactly like pollOnce does.
    rig.deliver = async (b, cmd) => {
      const result = await b.bridge.handleCommand(cmd);
      await w.env.req('POST', '/browser/bridge/result', { headers: { authorization: `Bearer ${b.cfg.token}`, origin: ORIGIN }, body: { commandId: cmd.id, result } });
      return result;
    };
    rig.status = () => rig.shell.evaluate(() => window.__vcPlacement.refresh());
    rig.companionIntact = () => { const t = D.tabs.get(900); return !!t && t.windowId === 100 && t.groupId === -1 && D.windows.has(100); };
    return rig;
  } catch (e) { await rig.close(); throw e; }
}

function recorder(id) { return L.recorder(id); }

module.exports = { L, makeRig, desktopPage, unhandled, takeEvidence, closeAll, recorder, ChromeDouble, C, U, IDS, PNG, ORIGIN, sleep, clone, bridgeCore, getBrowser };
