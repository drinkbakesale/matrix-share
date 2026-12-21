#!/usr/bin/env node
'use strict';
// Companion reliability acceptance.
//   node tests/companion-reliability/acceptance.cjs --cases <cases.json> --artifact <runtime.json> --evidence <dir>
//        [--only Companion::local_open,...] [--base-dir <exported base checkout>]
//
// Writes exactly {assertions:[{id,status,detail}]} (json_assertions) for the nine IDs in cases.json to --artifact, and
// evidence under --evidence: per-case screenshots, the independent observer's window/tab event log, Chrome tab/window
// snapshots, console/network diagnostics, fixture-operation logs, the redacted base audit report (base-report.json) and
// the redacted candidate report (candidate-report.json). A case that cannot run is reported FAILED, never skipped.
//
// REAL: the production companion config route, the shipped desktop UI/shell/helper processes, the Matrix visual stack,
// the hook commands, the shipped matrix-focus extension in real Chromium, an independent observer extension.
// SIMULATED, and named in every report: the Claude tool transport (synthetic tool envelopes), the remote Tailscale peer
// (a MagicDNS name mapped to loopback by Chromium / a Host header), popup denial where a case says so, new-browser-run
// id reuse (raw protocol calls). NOT TESTED: a signed-in Claude, macOS Spaces/display focus, a real tailnet, the installed services.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const flag = n => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };

// The checkout may have no node_modules (a build worktree): borrow the main checkout's through NODE_PATH and re-run once.
function ensureModules() {
  try { require.resolve('express', { paths: [ROOT] }); return; } catch { /* look further */ }
  if (process.env.CR_REEXEC) throw new Error('express is not resolvable and no main checkout node_modules was found');
  const common = spawnSync('git', ['-C', ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).stdout.trim();
  const candidates = [common && path.join(path.dirname(common), 'node_modules'), path.join(os.homedir(), 'Projects', 'matrix', 'node_modules')].filter(p => p && fs.existsSync(path.join(p, 'express')));
  if (!candidates.length) throw new Error('express is not resolvable (run npm ci in the checkout)');
  const r = spawnSync(process.execPath, [__filename, ...args], { stdio: 'inherit', env: { ...process.env, NODE_PATH: candidates[0], CR_REEXEC: '1' } });
  process.exit(r.status === null ? 1 : r.status);
}
ensureModules();

const casesFile = flag('cases') && path.resolve(flag('cases')); const artifact = flag('artifact') && path.resolve(flag('artifact')); const evidence = flag('evidence') && path.resolve(flag('evidence'));
if (!casesFile || !artifact || !evidence) { process.stderr.write('usage: node tests/companion-reliability/acceptance.cjs --cases <cases.json> --artifact <abs.json> --evidence <dir>\n'); process.exit(2); }
fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.mkdirSync(evidence, { recursive: true });

const spec = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
const REQUIRED = spec.cases.map(c => c.id);
const EXPECTED = ['base_audit', 'local_open', 'lifecycle', 'client_routing', 'helper_restart', 'live_inventory', 'companion_opened_tab', 'recovery', 'authority'].map(n => `Companion::${n}`);
if (JSON.stringify(REQUIRED) !== JSON.stringify(EXPECTED)) { process.stderr.write(`cases.json ids differ from the required set: ${REQUIRED.join(',')}\n`); process.exit(2); }
const only = flag('only') ? flag('only').split(',') : null;

const R = require('./rig.cjs');
const open = require('./cases-open.cjs'); const route = require('./cases-route.cjs'); const inv = require('./cases-inv.cjs');
const { L, ui } = R;

const redact = s => String(s)
  .replace(/mv[bc]_[0-9a-f]{12,16}(_[0-9a-f]{16,64})?/g, '[redacted-credential]').replace(/#vcs=[0-9a-f]+/g, '#vcs=[redacted]').replace(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/g, '[code]')
  .split(os.homedir()).join('~').replace(/\/private\/var\/folders\/[^"' ]+/g, '[tmp]').replace(/\/var\/folders\/[^"' ]+/g, '[tmp]');
const writeJson = (file, v) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, redact(JSON.stringify(v, null, 2))); };

const rigs = new Set();
const E = {
  evidence,
  async rig(tag, opts) { const c = await R.buildRig({ tag, ...(opts || {}) }); c.evidenceDir = evidence; rigs.add(c); const close = c.close; c.close = async () => { rigs.delete(c); await close(); }; return c; },
  // Mandatory evidence (Chrome window/tab event log, Chrome snapshot, screenshots) is never optional: a capture that fails is
  // recorded here and E.verify() fails the case on it (it is NOT written as an 'unavailable' placeholder).
  saved: {},
  async save(c, name) {
    const dir = path.join(evidence, name); fs.mkdirSync(dir, { recursive: true });
    const rec = (E.saved[name] = E.saved[name] || { obs: false, errors: [] });
    for (const e of c.captureErrors || []) rec.errors.push(e);
    const must = async (f, fn) => { try { writeJson(path.join(dir, f), await fn()); } catch (e) { rec.errors.push({ what: f, error: String(e && e.message || e).slice(0, 200) }); } };
    const safe = async (f, fn) => { try { writeJson(path.join(dir, f), await fn()); } catch (e) { writeJson(path.join(dir, f), { unavailable: String(e && e.message || e) }); } };
    if (c.obs) {
      rec.obs = true;
      await must('window-tab-events.json', () => c.events());
      await must('chrome-snapshot.json', async () => ({ windows: await c.chromeWindows(), tabs: await c.chromeTabs() }));
    }
    await safe('fixture-ops.json', async () => c.fixture);
    await safe('timeline.json', async () => c.timeline);
    await safe('console-network.json', async () => ({ console: c.log.console, network: c.log.network }));
    await safe('store-excerpt.json', async () => { const s = c.state(); return { refs: Object.values(s.refs).map(r => ({ kind: r.kind, tabId: r.tabId, status: r.status, reason: r.reason, url: r.url, title: r.title, gen: r.generation })), bindings: Object.values(s.bindings).map(b => ({ conv: b.conversationId, group: b.inventory && b.inventory.groupId, tabs: b.inventory && b.inventory.tabs.length, noGroup: b.noGroup, live: b.live })), opened: Object.values(s.opened || {}).map(o => ({ state: o.state, tabId: o.tabId, url: o.url })) }; });
    await safe('config-route.json', async () => ({ route: c.configRoute(), env: { MATRIX_VISUAL_ENABLED: c.cfgEnv.MATRIX_VISUAL_ENABLED, MATRIX_COMPANION_SHELL_ORIGIN: c.cfgEnv.MATRIX_COMPANION_SHELL_ORIGIN, MATRIX_COMPANION_CLIENTS: c.cfgEnv.MATRIX_COMPANION_CLIENTS || null } }));
  },
};
// Artifact completeness for one case: required files exist, parse and have content; screenshots exist and are non-empty.
E.verify = (name, res) => {
  const rec = E.saved[name]; const problems = [];
  if (!rec) problems.push('no evidence was captured for this case (E.save never ran)');
  else {
    for (const e of rec.errors) problems.push(`capture failed: ${e.what}: ${e.error}`);
    const dir = path.join(evidence, name);
    const read = f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { problems.push(`${f} missing or unparsable`); return null; } };
    const pngs = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.png')) : [];
    if (!pngs.length) problems.push('no screenshot was saved');
    for (const f of pngs) if (fs.statSync(path.join(dir, f)).size < 500) problems.push(`screenshot ${f} is empty`);
    for (const f of ['timeline.json', 'console-network.json', 'store-excerpt.json', 'config-route.json', 'fixture-ops.json']) { const j = read(f); if (j && j.unavailable) problems.push(`${f} is an unavailable placeholder: ${j.unavailable}`); }
    if (rec.obs) {
      const ev = read('window-tab-events.json'); if (ev && (!Array.isArray(ev) || !ev.length)) problems.push('window-tab-events.json has no recorded browser events');
      const sn = read('chrome-snapshot.json'); if (sn && !(Array.isArray(sn.windows) && sn.windows.length && Array.isArray(sn.tabs) && sn.tabs.length)) problems.push('chrome-snapshot.json has no windows/tabs');
    }
  }
  const subs = res.subs || (res.subs = []);
  subs.push({ name: 'mandatory evidence (screenshots, browser window/tab event log, Chrome snapshot, console/network, store) was captured completely', ok: problems.length === 0, detail: problems.join('; ') });
  if (problems.length) { res.status = 'failed'; res.detail = `${res.detail || ''} evidence incomplete: ${problems.join('; ')}`; }
  return res;
};
let finished = false;
async function bail(sig) { if (finished) return; finished = true; for (const c of [...rigs]) { try { await c.rig.close(); } catch { /* best effort */ } } try { await L.H.cleanupAll(); } catch { /* best effort */ } process.exit(sig === 'SIGINT' ? 130 : 143); }
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => bail(s));
process.on('uncaughtException', e => { process.stderr.write(`uncaught: ${e && e.stack}\n`); bail('SIGTERM'); });
process.on('unhandledRejection', e => { process.stderr.write(`unhandled: ${e && e.stack || e}\n`); });

// node_modules directory that provides express (the exported base has none of its own).
function modulesDir() { const p = require.resolve('express', { paths: [ROOT] }); return p.slice(0, p.lastIndexOf(`${path.sep}node_modules${path.sep}`) + '/node_modules'.length); }

// ---- base audit: run the probe against an unedited export of the frozen base commit ----------------------------------
async function base_audit() {
  const r = R.recorder('Companion::base_audit');
  const baseCommit = spec.base_commit;
  let baseDir = flag('base-dir') && path.resolve(flag('base-dir')); let tmp = null;
  if (!baseDir) {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-base-'));
    const ar = spawnSync('sh', ['-c', `git -C "${ROOT}" archive ${baseCommit} | tar -x -C "${tmp}"`], { encoding: 'utf8' });
    if (ar.status !== 0) { r.ok('the frozen base commit could be exported', false, ar.stderr); return r.result(); }
    baseDir = tmp;
  }
  try {
    const bdir = path.join(baseDir, 'tests', 'companion-reliability'); fs.mkdirSync(bdir, { recursive: true });
    for (const f of ['rig.cjs', 'base-probe.cjs']) fs.copyFileSync(path.join(__dirname, f), path.join(bdir, f));       // the probe is copied beside the base; the base source is untouched
    const reportFile = path.join(evidence, 'base', 'base-report.raw.json');
    const run = spawnSync(process.execPath, [path.join(bdir, 'base-probe.cjs'), '--out', reportFile, '--evidence', path.join(evidence, 'base')], { cwd: baseDir, encoding: 'utf8', timeout: 240000, env: { ...process.env, NODE_PATH: modulesDir(), CR_BASE_COMMIT: baseCommit } });
    r.ok('the base probe ran to completion against the exported base (exit 0)', run.status === 0, `${run.status} ${(run.stderr || '').slice(-600)}`);
    if (run.status !== 0 || !fs.existsSync(reportFile)) return r.result();
    const rep = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    writeJson(path.join(evidence, 'base-report.json'), rep); fs.rmSync(reportFile, { force: true });
    r.eq('the base report is for the frozen base commit', rep.base, baseCommit);
    const want = ['server/public/desktop-companion.js', 'server/server.js', 'scripts/matrix-companion', 'server/lib/session-relay.js'];
    r.eq('all four requested files are audited', rep.filesAudited.map(f => f.file).sort(), want.slice().sort());
    r.ok('every audited file has source observations with line references (or an explicit non-finding)', rep.filesAudited.every(f => f.facts.length > 0 && f.facts.every(x => typeof x.holds === 'boolean' && x.kind === 'source observation')), '');
    r.ok('the tab-collection flow is traced through hooks/bridge/store/shell', rep.tabFlowTrace.length >= 3 && /observe/.test(JSON.stringify(rep.tabFlowTrace)) && /bridge/.test(JSON.stringify(rep.tabFlowTrace)) && /references/.test(JSON.stringify(rep.tabFlowTrace)), '');
    const ids = rep.runtimeObservations.map(o => o.id);
    r.ok('runtime observations exist for healthy, tab-collection, unreachable-helper and remote-config probes', ['P1', 'P2', 'P3', 'P4'].every(i => ids.includes(i)), ids.join(','));
    r.ok('observations, inferences and synthetic inputs are separate sections', Array.isArray(rep.inferences) && rep.inferences.every(x => x.kind === 'inference') && rep.syntheticInputs.length >= 2 && rep.runtimeObservations.every(x => x.kind === 'runtime observation' || x.kind === undefined), '');
    r.ok('confirmed defects and non-reproductions are both recorded from what happened (no forced failure)', Array.isArray(rep.defects.confirmed) && Array.isArray(rep.defects.notReproduced) && rep.defects.confirmed.length + rep.defects.notReproduced.length >= 5, JSON.stringify(rep.defects).slice(0, 300));
    // Baseline artifact completeness: every intended screenshot non-empty, event log / diagnostics / Chrome+UI snapshots valid, no capture errors.
    const bev = path.join(evidence, 'base'); const problems = [];
    for (const e of rep.captureErrors || ['report has no captureErrors field']) problems.push(`capture failed: ${e.what || e}${e.error ? ': ' + e.error : ''}`);
    for (const n of ['P1-shell', 'P1-desktop', 'P2-shell', 'P3-desktop']) { const f = path.join(bev, 'base', `${n}.png`); if (!fs.existsSync(f) || fs.statSync(f).size < 500) problems.push(`screenshot ${n}.png missing or empty`); }
    const jread = f => { try { return JSON.parse(fs.readFileSync(path.join(bev, f), 'utf8')); } catch { problems.push(`${f} missing or unparsable`); return null; } };
    const evs = jread('window-tab-events.json'); if (evs && (!Array.isArray(evs) || !evs.length || !evs.some(e => e.type === 'window_created'))) problems.push('window-tab-events.json has no recorded window events');
    const cn = jread('console-network.json'); if (cn && !(Array.isArray(cn.console) && Array.isArray(cn.network))) problems.push('console-network.json malformed');
    const sn = jread('chrome-ui-snapshots.json');
    if (sn) for (const k of ['P1', 'P2', 'P3']) { const x = sn[k]; if (!x || !x.chrome || !x.chrome.windows.length || !x.chrome.tabs.length || !x.ui) problems.push(`Chrome/UI snapshot ${k} missing or empty`); }
    r.ok('baseline artifacts are complete: screenshots non-empty, event log, console/network, Chrome and UI snapshots valid, zero capture errors', problems.length === 0, problems.join('; '));
    r.ok('the base was exercised through its own config handler text, not a canned reply', /base inline handler|server\.js/.test(rep.configRoute), rep.configRoute);
    const changed = want.filter(f => { const now = fs.readFileSync(path.join(baseDir, f), 'utf8'); const was = spawnSync('git', ['-C', ROOT, 'show', `${baseCommit}:${f}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout; return now !== was; });
    r.eq('the four audited base source files are byte-identical to the frozen base commit after the run (only the probe was copied beside them)', changed, []);
    return r.result();
  } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
}

const RUNNERS = { base_audit, local_open: () => open.local_open(E), lifecycle: () => open.lifecycle(E), client_routing: () => route.client_routing(E), helper_restart: () => route.helper_restart(E), live_inventory: () => inv.live_inventory(E), companion_opened_tab: () => inv.companion_opened_tab(E), recovery: () => inv.recovery(E), authority: () => inv.authority(E) };

(async () => {
  const assertions = []; const report = []; const started = Date.now();
  for (const id of REQUIRED) {
    if (only && !only.includes(id)) continue;
    const name = id.split('::')[1]; const t0 = Date.now(); let res;
    try { res = await RUNNERS[name](); } catch (e) { res = { id, status: 'failed', detail: `case threw: ${e && e.stack}`, subs: [] }; }
    if (name !== 'base_audit') res = E.verify(name, res);
    assertions.push({ id, status: res.status === 'passed' ? 'passed' : 'failed', detail: redact(res.detail).slice(0, 1800) });
    report.push({ id, status: res.status, ms: Date.now() - t0, stimulus: (spec.cases.find(c => c.id === id) || {}).stimulus, expected: (spec.cases.find(c => c.id === id) || {}).expected, subAssertions: (res.subs || []).map(s => ({ name: s.name, ok: s.ok, detail: s.detail })) });
    process.stderr.write(`${res.status === 'passed' ? 'PASS' : 'FAIL'} ${id} (${res.subs ? res.subs.length : 0} sub-assertions, ${Date.now() - t0} ms)\n`);
    for (const s of (res.subs || []).filter(x => !x.ok)) process.stderr.write(`   x ${s.name}: ${s.detail}\n`);
    try { for (const c of [...rigs]) await c.rig.close(); await L.H.cleanupAll(); } catch { /* next case builds its own world */ }
    fs.writeFileSync(artifact, redact(JSON.stringify({ assertions })));            // progressive: a killed run still leaves what finished
  }
  writeJson(path.join(evidence, 'candidate-report.json'), {
    generatedAt: new Date().toISOString(), durationMs: Date.now() - started, node: process.version, baseCommit: spec.base_commit, boundary: spec.boundary,
    real: ['production /api/companion/config route (server/lib/companion-config.js)', 'shipped desktop.html/desktop.js/desktop-companion.js', 'shipped helper processes (scripts/matrix-companion)', 'companion shell', 'Matrix visual stack + browser service/store', 'hook commands as child processes', 'shipped matrix-focus extension in real Chromium', 'independent observer extension'],
    simulated: ['Claude tool transport (synthetic tool envelopes via real hooks)', 'remote Tailscale peer: *.ts.net Host mapped onto loopback by Chromium / Host header / a resolver-level 100.x peer; a real non-loopback peer is used only when this machine has a LAN address', 'popup denial (window.open returns null) in the blocked-popup subcase', 'new browser run reusing numeric ids: raw bridge-protocol calls with the test browser credential'],
    notTested: ['signed-in Claude / the real Claude-in-Chrome extension', 'macOS Spaces and physical display focus', 'a real tailnet', 'the installed Studio/MacBook services (nothing deployed)'],
    envNote: process.env.NODE_PATH ? 'dependencies resolved through NODE_PATH (checkout has no node_modules)' : 'dependencies resolved from the checkout', cases: report,
  });
  writeJson(path.join(evidence, 'index.json'), { files: fs.readdirSync(evidence, { recursive: true }).filter(f => /\.(json|png)$/.test(String(f))).sort() });
  fs.writeFileSync(artifact, redact(JSON.stringify({ assertions })));
  finished = true;
  process.exitCode = assertions.every(a => a.status === 'passed') && (only || assertions.length === REQUIRED.length) ? 0 : 1;
  process.exit(process.exitCode);
})().catch(e => { process.stderr.write(`${e && e.stack}\n`); process.exit(1); });
