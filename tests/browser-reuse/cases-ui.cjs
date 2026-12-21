'use strict';
// Integration::focus_window - the real companion shell (served by the real helper process), the real
// desktop-companion.js, the real Matrix routes, hooks and bridge core. The paired browser is the
// production bridge core against a recording Chrome double (the real-Chromium bridge run lives in
// Integration::bridge). Playwright drives a real Chromium.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const L = require('./lib.cjs');
const { bridgeOrigin } = require('./cases-misc.cjs');
const { chromeDouble } = require('./cases-bridge.cjs');

process.env.MATRIX_BROWSER_FOCUS_WAIT_MS = process.env.MATRIX_BROWSER_FOCUS_WAIT_MS || '1500';
const bridgeCore = require(path.join(L.ROOT, 'browser/matrix-focus/bridge-core.js'));
const ORIGIN = bridgeOrigin();
const UA = 'https://alpha.test/dashboard?tab=1';
const UB = 'https://beta.test/report';
const XSS = '<img src=x onerror=window.__xss=1>';

function loadPlaywright() {
  const { execFileSync } = require('child_process');
  for (const base of [path.join(L.ROOT, 'tests', 'acceptance'), L.ROOT]) { try { return require(require.resolve('playwright', { paths: [base] })); } catch { /* next */ } }
  return require(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'playwright'));
}

async function startHelper(w) {
  const { code } = L.H.issueCode(path.join(w.env.home, 'visual'), { perms: ['visual:read', 'visual:write'] });
  const cfg = path.join(w.tmpHome, 'helper', 'companion.json');
  const pair = await L.runNode(path.join(L.ROOT, 'scripts/matrix-companion'), ['pair', '--endpoint', w.env.origin, '--code', code, '--config', cfg, '--allow-loopback'], { env: { HOME: w.fakeHome } });
  if (pair.code !== 0) throw new Error(`helper pair failed: ${pair.stderr}`);
  const child = spawn(process.execPath, [path.join(L.ROOT, 'scripts/matrix-companion'), 'start', '--config', cfg, '--json'], { env: { ...process.env, HOME: w.fakeHome }, stdio: ['ignore', 'pipe', 'pipe'] });
  w.children.push(child);
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const info = await L.H.waitFor(() => { for (const line of out.split('\n')) { try { const j = JSON.parse(line); if (j.shellOrigin || j.shellUrl) return j; } catch { /* partial */ } } return false; }, { timeoutMs: 20000, what: 'helper start' });
  return { child, shellOrigin: info.shellOrigin || new URL(info.shellUrl).origin };
}

async function startDesktop(shellOrigin) {
  const js = fs.readFileSync(path.join(L.ROOT, 'server/public/desktop-companion.js'));
  const page = `<!doctype html><title>desk</title><button id="companion-open"></button><button id="selA">A</button><button id="selB">B</button>
<script src="/desktop-companion.js"></script><script>document.getElementById('selA').onclick=()=>MatrixCompanion.onSelect('sA','alpha');document.getElementById('selB').onclick=()=>MatrixCompanion.onSelect('sB','alpha');</script>`;
  const server = http.createServer((q, s) => {
    if (q.url === '/api/companion/config') { s.writeHead(200, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ enabled: true, shellOrigin })); }
    if (q.url === '/desktop-companion.js') { s.writeHead(200, { 'content-type': 'text/javascript' }); return s.end(js); }
    s.writeHead(200, { 'content-type': 'text/html' }); return s.end(page);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

async function focus_window() {
  const r = L.recorder('Integration::focus_window');
  const w = await L.makeWorld({ tag: 'focuswin' });
  const cleanup = [];
  try {
    const b1 = await w.init();
    const b2 = await w.pairBrowser('Second profile', 'other-device');
    const tok = await w.env.pair(['visual:produce', 'visual:read', 'visual:write']);
    const pA = w.session('sA'); const pB = w.session('sB');
    const A = w.claude(pA, 'convA'); const B = w.claude(pB, 'convB');
    await A.sessionStart(); await B.sessionStart();
    const incA = await w.incarnation('sA'); const incB = await w.incarnation('sB');
    w.chrome.seed('convA', [{ id: 21, title: 'Alpha dashboard', url: UA }], { groupId: 7 });
    w.chrome.seed('convB', [{ id: 51, title: XSS, url: UB }], { groupId: 8 });
    await A.call('tabs_context_mcp', { createIfEmpty: false }); await B.call('tabs_context_mcp', { createIfEmpty: false });
    // a real output tab for A too: an HTML file written in the project (existing feature must keep working)
    const html = path.join(w.proj, 'page.html'); fs.writeFileSync(html, '<!doctype html><title>file tab</title><h1>from a file</h1>');
    const evA = await w.paneEvidence(pA);
    const reg = await w.env.req('POST', '/outputs', { token: tok, body: { evidence: evA, event: { id: 'file-1', source: 'write' }, locator: { type: 'file', path: html } } });
    r.ok('an ordinary file output is registered for A', reg.status === 201 || reg.status === 200, JSON.stringify(reg.json));

    // and a local runtime: a real listener owned by A's tmux pane, registered through the same route
    const rtFile = path.join(w.tmpHome, 'rt-app.cjs'); const rtPort = `${rtFile}.port`;
    fs.writeFileSync(rtFile, `const s=require('http').createServer((q,r)=>{r.writeHead(200,{'content-type':'text/html'});r.end('<title>rt</title><h1 id="rt-marker">runtime-ok-marker</h1>');});s.listen(0,'127.0.0.1',()=>require('fs').writeFileSync(process.argv[2],String(s.address().port)));process.on('SIGHUP',()=>{});`);
    w.env.tmux('new-window', '-d', '-t', '=sA:', '-c', w.proj, `sh -c '${process.execPath} ${rtFile} ${rtPort}; sleep 900'`);
    const runtimePort = Number(await L.H.waitFor(() => fs.existsSync(rtPort) && fs.readFileSync(rtPort, 'utf8'), { timeoutMs: 20000, what: 'pane runtime listener' }));
    const regRt = await w.env.req('POST', '/outputs', { token: tok, body: { evidence: evA, event: { id: 'rt-1', source: 'open' }, locator: { type: 'url', url: `http://127.0.0.1:${runtimePort}/app` } } });
    r.ok('a local runtime output (pane-owned listener) is registered for A', regRt.status === 201 || regRt.status === 200, JSON.stringify(regRt.json));

    // the paired browser: production bridge core, recording what it is asked to do
    const mkBridge = (cfg, tabs) => {
      const d = chromeDouble(tabs); const sess = {};
      // placement:false = a focus-only (legacy) bridge: this case asserts the original four-call Show controlled tab
      // behaviour; window placement has its own acceptance (tests/focus-placement).
      const br = bridgeCore.createBridge({ placement: false, chrome: d.chrome, fetch: (u, i) => fetch(u, { ...i, headers: { ...i.headers, Origin: ORIGIN } }),
        storage: { get: async () => ({ config: cfg }), set: async () => {}, getSession: async () => ({ bootId: sess.bootId }), setSession: async o => Object.assign(sess, o) } });
      return { d, br };
    };
    const bridgeA = mkBridge(b1, { 21: { id: 21, groupId: 7, url: UA, windowId: 3 } });
    const bridgeB = mkBridge(b1, { 51: { id: 51, groupId: 8, url: UB, windowId: 4 } });     // never started: same browser, only one process runs
    await bridgeA.br.hello();
    bridgeA.running = bridgeA.br.run({ waitMs: 3000 }); cleanup.push(async () => { bridgeA.br.stop(); });

    const helper = await startHelper(w); cleanup.push(async () => { try { helper.child.kill('SIGKILL'); } catch { /* gone */ } });
    const desk = await startDesktop(helper.shellOrigin); cleanup.push(() => new Promise(res => desk.server.close(res)));
    const pw = loadPlaywright();
    const browser = await pw.chromium.launch(); cleanup.push(() => browser.close());
    const ctx = await browser.newContext(); const dpage = await ctx.newPage();
    await dpage.goto(desk.url);
    const popupP = ctx.waitForEvent('page');
    await dpage.click('#selA');
    const shell = await popupP;
    await shell.waitForSelector('#browser-list li[data-kind="controlled"]', { timeout: 20000 });
    const shots = process.env.BR_SHOTS;
    const shot = async (name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await shell.screenshot({ path: path.join(shots, `${name}.png`) }); } };
    r.eq('the companion is ONE named window', await shell.evaluate(() => window.name), 'matrix-companion');
    const listText = () => shell.locator('#browser-list').innerText();
    const refsOf = () => shell.$$eval('#browser-list li', els => els.map(e => ({ id: e.dataset.refId, kind: e.dataset.kind, status: e.dataset.status })));
    let a1 = await refsOf();
    r.ok('A: exactly its own controlled reference is shown, with its URL', a1.length === 1 && a1[0].kind === 'controlled' && /alpha\.test/.test(await listText()) && !/beta\.test/.test(await listText()), JSON.stringify(a1));
    await shot('companion-session-A');
    await shell.waitForFunction(() => document.querySelectorAll('.tab').length >= 2, null, { timeout: 25000 });
    r.ok('file and local-runtime output tabs are both still present beside the browser references', (await shell.locator('.tab').count()) === 2, String(await shell.locator('.tab').count()));
    const labels = await shell.$$eval('.tab', els => els.map(e => e.textContent));
    const rtTab = shell.locator('.tab', { hasText: String(runtimePort) });
    r.ok('the runtime tab is labelled by its local listener', (await rtTab.count()) === 1, JSON.stringify(labels));
    await rtTab.first().click();
    const rtFrame = await L.H.waitFor(() => shell.frames().find(f => f !== shell.mainFrame() && /\.localhost/.test(f.url())), { timeoutMs: 25000, everyMs: 250, what: 'runtime preview frame' });
    await rtFrame.waitForSelector('#rt-marker', { timeout: 25000 });
    r.ok('the runtime renders in the preview through the helper (unique *.localhost host), not via _blank', /runtime-ok-marker/.test(await rtFrame.locator('#rt-marker').innerText()) && ctx.pages().length === 2, rtFrame.url());
    r.ok('a controlled reference is never framed: preview is not showing it and nothing claims "rendered" for it', !(await shell.locator('#browser-list iframe').count()) && !/browser/.test(await shell.locator('#preview').getAttribute('src') || ''), '');

    // switch to B: only B's references (and the page title is shown as inert text)
    await dpage.click('#selB');
    await shell.waitForFunction(() => /beta\.test/.test(document.getElementById('browser-list').textContent), null, { timeout: 15000 });
    r.ok('B: only B\'s references; none of A\'s', !/alpha\.test/.test(await listText()) && (await refsOf()).length === 1);
    r.ok('page titles render as text, never as HTML (no injected element, no script ran)', (await shell.locator('#browser-list img').count()) === 0 && (await shell.evaluate(() => window.__xss)) === undefined && /<img src=x/.test(await listText()));
    await shot('companion-session-B');
    // late reply: hold A's browser-list request, switch to B, release it
    await dpage.click('#selA');
    await shell.waitForFunction(() => /alpha\.test/.test(document.getElementById('browser-list').textContent), null, { timeout: 15000 });
    let release; const gate = new Promise(res => { release = res; });
    let held = 0; let hold = true;
    await shell.route('**/__vc/api/browser', async route => {
      const body = JSON.parse(route.request().postData() || '{}');
      if (hold && body.incarnation === incA) { held += 1; await gate; }
      await route.continue();
    });
    await L.H.waitFor(() => held > 0, { timeoutMs: 8000, everyMs: 100, what: 'a held A reply (poll)' });
    await dpage.click('#selB');
    await shell.waitForFunction(() => /beta\.test/.test(document.getElementById('browser-list').textContent), null, { timeout: 15000 });
    hold = false; release(); await L.sleep(800);
    r.ok('a late reply for A cannot alter B\'s view', /beta\.test/.test(await listText()) && !/alpha\.test/.test(await listText()), await listText());
    await shell.unroute('**/__vc/api/browser');
    await dpage.click('#selA');
    await shell.waitForFunction(() => /alpha\.test/.test(document.getElementById('browser-list').textContent), null, { timeout: 15000 });
    r.ok('returning to A restores A\'s references', /alpha\.test/.test(await listText()));

    // Show controlled tab: one scoped command, activation only
    const cmdCount = () => Object.keys(w.state().commands).length;
    const nativeBefore = [w.chrome.count('tab.create'), w.chrome.count('window.create'), w.chrome.count('tab.navigate')];
    await shell.evaluate(() => { window.__opened = 0; const o = window.open; window.open = (...a) => { window.__opened += 1; return o.apply(window, a); }; });
    const pagesBefore = ctx.pages().length;
    await shot('companion-before-show');
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 10000 });
    await shot('companion-after-show');
    r.eq('exactly one command reached the paired browser', [cmdCount(), Object.values(w.state().commands).filter(c => c.state === 'done').length], [1, 1]);
    r.eq('browser adapter calls: read, activate tab, read window, focus window', bridgeA.d.calls, ['tabs.get', 'tabs.update', 'windows.get', 'windows.update']);
    r.eq('zero move/group/close/create/navigate calls on the browser', bridgeA.d.bad, []);
    r.ok('no _blank/window.open fallback and no new page', (await shell.evaluate(() => window.__opened)) === 0 && ctx.pages().length === pagesBefore);
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForFunction(() => document.querySelector('.ref-msg[data-state="ok"]'), null, { timeout: 10000 });
    await L.sleep(300);
    r.eq('repeat click: a second command, and the browser still only activates', [cmdCount(), bridgeA.d.bad.length, bridgeA.d.calls.length], [2, 0, 8]);
    await shell.reload();
    await shell.waitForSelector('#browser-list li[data-kind="controlled"]', { timeout: 20000 });
    r.eq('reloading the companion creates no native tabs or windows', [w.chrome.count('tab.create'), w.chrome.count('window.create'), w.chrome.count('tab.navigate')], nativeBefore);
    r.eq('...and the window is still the one named shell', [await shell.evaluate(() => window.name), ctx.pages().length], ['matrix-companion', pagesBefore]);

    // existing output behaviour: pin, close, reopen
    await shell.click('#pin-session');
    await shell.waitForSelector('.tab[data-pinned="session"]', { timeout: 10000 });
    r.ok('pin to session still works', true);
    for (let i = 0; i < 4 && (await shell.locator('.tab').count()) > 0; i += 1) { const n = await shell.locator('.tab').count(); await shell.click('.tab .tab-close'); await shell.waitForFunction(k => document.querySelectorAll('.tab').length < k, n, { timeout: 10000 }); }
    await shell.waitForFunction(() => document.querySelectorAll('.tab').length === 0, null, { timeout: 10000 });
    await shell.click('#reopen');
    await shell.waitForSelector('.tab', { timeout: 10000 });
    r.ok('close and Reopen closed still work', (await shell.locator('.tab').count()) >= 1);
    // unavailable states: disconnected bridge, then a wrong-device bridge
    bridgeA.br.stop(); await bridgeA.running; w.env.clock.offset += 60000;
    const cmdsBefore = cmdCount();
    await shell.evaluate(() => { window.__opened = 0; const o = window.open; window.open = (...a) => { window.__opened += 1; return o.apply(window, a); }; });
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForSelector('.ref-msg[data-state="unavailable"]', { timeout: 10000 });
    const msg = await shell.locator('.ref-msg').innerText();
    r.ok('disconnected browser: actionable message naming the machine', /not connected/.test(msg) && /test-laptop/.test(msg), msg);
    r.ok('...no command queued, no _blank, no new page', cmdCount() === cmdsBefore && (await shell.evaluate(() => window.__opened)) === 0 && ctx.pages().length === pagesBefore);
    // another device's bridge is connected, but it is not this reference's browser
    const second = mkBridge(b2, { 21: { id: 21, groupId: 7, url: UA, windowId: 3 } });
    await second.br.hello(); second.running = second.br.run({ waitMs: 3000 }); cleanup.push(async () => second.br.stop());
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForFunction(() => /not connected/.test((document.querySelector('.ref-msg') || {}).textContent || ''), null, { timeout: 10000 });
    r.ok('wrong-device bridge never receives the command and never acts', second.d.calls.length === 0 && second.d.bad.length === 0);
    r.ok('the controlled reference never produced a window.open', (await shell.evaluate(() => window.__opened)) === 0);
    // external references are labelled and never claimed to be loaded
    const op = await w.cli(L.OPEN_CLI, ['--conversation', 'convA', 'https://elsewhere.test/page'], { env: pA.env });
    await shell.waitForSelector('#browser-list li[data-kind="external"]', { timeout: 15000 });
    const ext = await shell.locator('#browser-list li[data-kind="external"]').innerText();
    r.ok('an external reference is plainly labelled and not claimed loaded', op.code === 0 && /External page/.test(ext) && /not controlled, not opened, not known to be loaded/.test(ext), ext);
    // Hide removes only the reference
    const keep = JSON.stringify(w.chrome.calls.length);
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Hide")');
    await shell.waitForFunction(() => document.querySelectorAll('#browser-list li[data-kind="controlled"]').length === 0, null, { timeout: 10000 });
    r.ok('Hide removes the reference from this view and does not touch the browser', JSON.stringify(w.chrome.calls.length) === keep && bridgeA.d.bad.length === 0 && second.d.bad.length === 0);

    w.env.clock.offset = 0;
    r.eq('no native tab or window was created by anything in this case', [w.chrome.count('tab.create'), w.chrome.count('window.create'), w.chrome.count('tab.navigate')], nativeBefore);
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally {
    for (const f of cleanup.reverse()) { try { await f(); } catch { /* closing */ } }
    await w.close();
  }
  return { ...r.result(), subs: r.subs };
}

module.exports = { focus_window, startHelper, startDesktop, loadPlaywright };
