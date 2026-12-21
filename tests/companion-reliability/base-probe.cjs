'use strict';
// Base audit probe. Run with the working directory/ROOT being an EXPORT of the frozen base commit (this file and rig.cjs
// are copied beside it; no base source is edited): node base-probe.cjs --out <report.json> --evidence <dir>
// It runs the shipped base desktop UI, base helper and base Matrix visual stack in real Chromium with the base extension,
// and writes a report that separates source observations, runtime observations, inferences and synthetic inputs.
// Nothing here asserts that the base FAILS: each defect is recorded as confirmed or not reproduced from what happened.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { buildRig, within, sleep, ROOT } = require('./rig.cjs');

const args = process.argv.slice(2);
const flag = n => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const out = path.resolve(flag('out')); const evidence = path.resolve(flag('evidence'));
fs.mkdirSync(evidence, { recursive: true });

const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const lineOf = (text, re) => { const i = text.search(re); return i < 0 ? null : text.slice(0, i).split('\n').length; };
function sourceFacts() {
  const server = read('server/server.js'); const desk = read('server/public/desktop-companion.js'); const cli = read('scripts/matrix-companion'); const relay = read('server/lib/session-relay.js');
  const a = server.indexOf("app.get('/api/companion/config'"); const handler = server.slice(a, server.indexOf('\n});', a) + 4);
  const f = [];
  const add = (file, id, claim, cond, re, text) => f.push({ file, id, kind: 'source observation', claim, holds: !!cond, line: cond ? lineOf(text, re) : null });
  add('server/server.js', 'S1', 'the config route returns one environment string to every requester (it never reads the request)', /MATRIX_COMPANION_SHELL_ORIGIN/.test(handler) && !/req\.(ip|headers|socket|query|hostname)/.test(handler), /app\.get\('\/api\/companion\/config'/, server);
  add('server/server.js', 'S2', 'the handler does not check the helper shell host shape (vc-shell-<10 hex>.localhost) or the port', !/vc-shell/.test(handler) && /u\.protocol === 'http:'/.test(handler), /u\.protocol === 'http:'/, server);
  add('server/public/desktop-companion.js', 'D1', 'onSelect opens a window whenever none exists and the user did not close it (including after a handshake timeout)', /if \(userClosed && state === 'idle'\) return;\s*\/\/[^\n]*\n\s*open\(\);/.test(desk), /userClosed && state === 'idle'/, desk);
  add('server/public/desktop-companion.js', 'D2', 'config resolution itself calls open() (outside the initial gesture) when a selection arrived first', /if \(cfg\.enabled && pendingOpen && current\) \{ pendingOpen = false; open\(\); \}/.test(desk), /pendingOpen = false; open\(\)/, desk);
  add('server/public/desktop-companion.js', 'D3', 'the vc-hello fallback timer is registered without retaining its handle, so it cannot be cancelled', /\n\s*if \(!blank && !navigating\) setTimeout\(/.test(desk), /if \(!blank && !navigating\) setTimeout/, desk);
  add('server/public/desktop-companion.js', 'D4', 'openExplicit starts another attempt while a previous one is still waiting (no in-flight guard)', /function openExplicit\(\) \{[\s\S]{0,400}?open\(\);\s*\}/.test(desk) && !/inflight|attempt/.test(desk), /function openExplicit/, desk);
  add('server/public/desktop-companion.js', 'D5', 'a timeout closes the current WindowProxy even when it was an existing reused window', /try \{ w\.close\(\); \}/.test(desk), /w\.close\(\)/, desk);
  add('scripts/matrix-companion', 'H1', 'the randomly chosen helper port is not persisted at startup', !/cfg\.port\s*=/.test(cli), /server\.listen\(\{ port: wantPort/, cli);
  add('scripts/matrix-companion', 'H2', 'an IPv4 bind failure is only logged while the ready line is still printed', /proxy4\.on\('error', e => process\.stderr\.write/.test(cli), /proxy4\.on\('error'/, cli);
  add('server/lib/session-relay.js', 'R1', 'session-relay is a tmux chat relay: it has no companion HTTP or browser-tab code', !/companion|browser\/references|tabs/i.test(relay.replace(/^\/\/.*$/gm, '')), /./, relay);
  const refsRoute = read('server/lib/visual/routes.js');
  add('server/lib/visual/browser-service.js', 'T1', 'inventories are written only by observe() from hook evidence; no code reads Chrome continuously', /async function observe\(cap, body\)/.test(read('server/lib/visual/browser-service.js')) && !/inventory/.test(read('browser/matrix-focus/bridge-core.js')), /async function observe/, read('server/lib/visual/browser-service.js'));
  add('server/lib/visual/routes.js', 'T2', 'the companion shell lists /browser/references from the persisted store only', /browser\/references/.test(refsRoute), /browser\/references/, refsRoute);
  return f;
}

const popupEvents = evs => evs.filter(e => e.type === 'window_created' && e.wtype === 'popup');
async function runtime() {
  const obs = []; const synthetic = []; const c = await buildRig({ tag: 'baseprobe' });
  c.evidenceDir = evidence;
  // Test hook: prove that a baseline capture failure fails the case (CR_INJECT_BASE_CAPTURE_FAILURE=1 breaks every screenshot).
  if (process.env.CR_INJECT_BASE_CAPTURE_FAILURE) { const orig = c.shot; c.shot = (p, cn, n) => orig({ screenshot: async () => { throw new Error('injected baseline capture failure'); } }, cn, n); }
  const snaps = {};
  // Chrome + UI snapshots are mandatory evidence: a failed capture is recorded in c.captureErrors, never swallowed.
  const snap = async (label, shellPage, deskPage) => {
    try {
      snaps[label] = { chrome: { windows: await c.chromeWindows(), tabs: await c.chromeTabs() }, ui: { shellRows: shellPage ? await c.shellList(shellPage) : null, desktopCompanionState: deskPage ? await deskPage.evaluate(() => MatrixCompanion.state()) : null, desktopButtonState: deskPage ? await deskPage.evaluate(() => document.getElementById('companion-open').dataset.state) : null } };
    } catch (e) { c.captureErrors.push({ what: `snapshot ${label}`, error: String(e && e.message || e).slice(0, 200) }); }
  };
  const note = (id, what, data) => obs.push({ id, kind: 'runtime observation', what, ...data });
  try {
    synthetic.push('Claude tool envelopes are synthetic: hook commands receive tabs_context_mcp envelopes built by the fixture', 'windows/groups/tabs in Chrome are created by the observer extension playing Claude\'s extension', `config route under test: ${c.configRoute()}`);
    await c.addSession('sA'); await c.addSession('sB');
    const fA = await c.makeGroup(['/sA-1', '/sA-2'], 60); const fB = await c.makeGroup(['/sB-1', '/sB-2'], 200);
    for (const [n, f] of [['sA', fA], ['sB', fB]]) await c.report(n, f.tabIds.map((id, i) => ({ tabId: id, url: f.urls[i], title: `${n}-${i + 1}` })), f.gid);

    // P4: config for a remote Host (observation of the routing defect)
    const get = (host) => new Promise(res => http.get({ host: '127.0.0.1', port: c.env.port, path: '/api/companion/config', headers: { host } }, rs => { let b = ''; rs.on('data', x => { b += x; }); rs.on('end', () => res({ status: rs.statusCode, cacheControl: rs.headers['cache-control'], json: JSON.parse(b) })); }));
    const local = await get(`127.0.0.1:${c.env.port}`); const remote = await get('macbook.example.ts.net:7778');
    note('P4', 'config for a loopback Host vs a remote MagicDNS Host (peer is loopback; Host header differs)', { local: local.json, remote: remote.json, identical: JSON.stringify(local.json) === JSON.stringify(remote.json) });

    // P1: healthy helper - click rows, press the button, observe >= 12 s
    const d = await c.openDesktop(); await c.rowReady(d, 'sA'); await c.rowReady(d, 'sB');
    const t0 = await c.mark('P1-start');
    const pop = c.ctx.waitForEvent('page'); await c.clickRow(d, 'sA'); const shell = await pop; await shell.waitForSelector('#companion', { timeout: 20000 });
    for (let i = 0; i < 3; i += 1) await d.click('#companion-open', { timeout: 3000 }).catch(() => {});
    for (const n of ['sB', 'sA', 'sB', 'sA']) { await c.clickRow(d, n); await sleep(300); }
    await sleep(Math.max(0, 12500 - (Date.now() - t0)));
    const ev1 = await c.eventsSince(t0);
    note('P1', 'healthy helper: first selection, three Open-companion presses, four alternating selections, observed 12.5 s', { popupsCreated: popupEvents(ev1).length, companionPages: c.companionPages().length, strayPages: c.strayPages().length, buttonState: await d.evaluate(() => document.getElementById('companion-open').dataset.state), listAfter: (await c.shellList(shell)).map(x => [x.url.replace(/^.*\//, ''), x.status]) });
    await c.shot(shell, 'base', 'P1-shell'); await c.shot(d, 'base', 'P1-desktop'); await snap('P1', shell, d);

    // P2: tab collection without a hook observation
    const tAdd = Date.now(); const added = await c.fixtureAddTab(fA, '/sA-3');
    await c.clickRow(d, 'sA'); await sleep(12000);
    const listP2 = await c.shellList(shell);
    note('P2', 'a tab added inside the owned Claude group in real Chrome, no further hook; selected session shown for 12 s', { chromeHasTab: (await c.chromeTabs()).some(t => t.id === added.id && t.groupId === fA.gid), shellShowsTab: listP2.some(x => x.url.includes('/sA-3')), shellRows: listP2.map(x => x.url.replace(/^.*\//, '')), waitedMs: Date.now() - tAdd });
    await c.shot(shell, 'base', 'P2-shell'); await snap('P2', shell, null);

    // P3: unreachable helper
    await c.helper.kill();
    const d2 = await c.openDesktop(); await c.rowReady(d2, 'sA');
    const tD = await c.mark('P3-start');
    const seen = []; const sampler = setInterval(() => { try { seen.push({ t: Date.now() - tD, pages: c.ctx.pages().map(p => p.url().slice(0, 60)) }); } catch { /* closing */ } }, 1000);
    await c.clickRow(d2, 'sA'); await sleep(8000);
    for (const n of ['sB', 'sA', 'sB', 'sA', 'sB', 'sA']) { await c.clickRow(d2, n); await sleep(1500); }
    await sleep(8000); clearInterval(sampler);
    const ev3 = await c.eventsSince(tD);
    note('P3', 'helper process killed; one selection then six more selections, observed ~25 s', { popupsCreated: popupEvents(ev3).length, windowsRemoved: ev3.filter(e => e.type === 'window_removed').length, finalState: await d2.evaluate(() => MatrixCompanion.state()), finalPages: c.newPages().map(p => p.url().slice(0, 60)), blankOrErrorPagesAtEnd: c.newPages().map(p => p.url()).filter(u => u === 'about:blank' || u.startsWith('chrome-error:')).length, pageSamples: seen.slice(0, 30) });
    await c.shot(d2, 'base', 'P3-desktop'); await snap('P3', null, d2);
    note('console', 'console/network failures captured during the probes', { console: c.log.console.slice(0, 40), network: c.log.network.slice(0, 40) });
    return { obs, synthetic, events: await c.events(), fixture: c.fixture, shots: c.shots, captureErrors: c.captureErrors, snaps, console: c.log, chromeVersion: c.version, configRoute: c.configRoute() };
  } finally { await c.close(); }
}

(async () => {
  const facts = sourceFacts();
  const rt = await runtime();
  const P = id => rt.obs.find(o => o.id === id);
  const defects = { confirmed: [], notReproduced: [], suspected: [] };
  const D = (cond, id, text) => (cond ? defects.confirmed : defects.notReproduced).push({ id, text });
  D(P('P4').identical && P('P4').remote.enabled, 'DEF-config', 'the config route returns the same Studio helper origin to a request that arrived with a remote Host (client-local routing is not modelled)');
  D(!P('P2').shellShowsTab && P('P2').chromeHasTab, 'DEF-tabs', 'a tab that exists in the owned Chrome group is not shown by the shell unless Claude reports it again through a hook');
  D(P('P3').popupsCreated > 1, 'DEF-respawn', 'with an unreachable helper the desktop kept spawning companion windows (more than one popup for one failure sequence)');
  D(P('P1').popupsCreated > 1 || P('P1').companionPages > 1, 'DEF-duplicates', 'healthy helper: more than one companion window after repeated clicks');
  D(P('P1').strayPages > 0 || P('P3').blankOrErrorPagesAtEnd > 0, 'DEF-blank', 'a blank (about:blank) or error page remained open after the unreachable-helper probe settled');
  defects.suspected.push({ id: 'SUS-persisted-state', text: 'unreliable state across sessions: partly inferred from the unpersisted helper port (H1) and persisted references being presentation history; not separately reproduced' });
  const report = {
    schema: 1, base: process.env.CR_BASE_COMMIT || 'bc429d09a1b99b0ff9c5bc92ced1728b06f013d6',
    boundary: 'Isolated Chromium + temporary HOME/profile; the exact frozen base source (exported, unedited) ran its shipped desktop UI, helper, visual stack and extension. Synthetic: Claude tool envelopes, Chrome group fixtures, remote Host header. NOT observed: the user\'s installed services, real tailnet, signed-in Claude, macOS Spaces.',
    filesAudited: ['server/public/desktop-companion.js', 'server/server.js', 'scripts/matrix-companion', 'server/lib/session-relay.js'].map(f => ({ file: f, facts: facts.filter(x => x.file === f) })),
    tabFlowTrace: ['hook (PostToolUse tabs_context_mcp) -> POST /browser/observe -> browser-service.observe -> browser-state.applyContext -> store.bindings[].inventory + refs', 'companion shell polls helper /__vc/api/browser every 3 s -> Matrix GET /browser/references -> browser-state.referencesFor (persisted store only)', 'bridge-core polls Matrix for signed commands; it does not publish tab contents'].map(t => ({ kind: 'source observation', text: t })),
    runtimeObservations: rt.obs, syntheticInputs: rt.synthetic, defects,
    inferences: [{ kind: 'inference', text: 'duplicate/blank windows on the user\'s machine are explained by D1/D2/D4 (re-open on selection and config arrival, no in-flight guard) combined with a helper origin that is dead on the viewing computer (S1)' }],
    chromeVersion: rt.chromeVersion, configRoute: rt.configRoute, windowTabEventCount: rt.events.length, captureErrors: rt.captureErrors, shotsTaken: rt.shots,
  };
  fs.writeFileSync(path.join(evidence, 'window-tab-events.json'), JSON.stringify(rt.events, null, 2));
  fs.writeFileSync(path.join(evidence, 'chrome-ui-snapshots.json'), JSON.stringify(rt.snaps, null, 2));
  fs.writeFileSync(path.join(evidence, 'console-network.json'), JSON.stringify({ console: rt.console.console, network: rt.console.network }, null, 2));
  fs.writeFileSync(path.join(evidence, 'fixture-ops.json'), JSON.stringify(rt.fixture, null, 2));
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  process.exit(0);
})().catch(e => { process.stderr.write(`${e && e.stack}\n`); process.exit(1); });
