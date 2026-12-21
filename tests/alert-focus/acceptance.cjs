#!/usr/bin/env node
'use strict';
// Alert-focus acceptance (task t-20261121-93c52d29).
//
//   node tests/alert-focus/acceptance.cjs --mode deterministic --cases <cases.json> --base <base checkout> --artifact <abs.json>
//   node tests/alert-focus/acceptance.cjs --mode chromium      --cases <cases.json> --base <base checkout> --artifact <abs.json>
//   node tests/alert-focus/acceptance.cjs --mode scenario --scenarios tab,file --artifact <abs.json>     (internal: one checkout, raw results)
//
// Writes {assertions:[{id,status,detail}]} to --artifact and, beside it, <name>.diagnostics.json with every sub-assertion,
// observation, Chrome trace and the base-red record. Statuses are the actual outcome: missing setup, dependencies or
// sub-assertions FAIL, nothing is skipped. Exit 0 only when every enumerated case id passed.
//
// ChromiumAlert::base_red runs FIRST: the same tab and file scenarios against a temporary copy of the pinned base
// whose production files are byte-identical to --base (only tests/alert-focus and the three harness libraries it
// composes with are overlaid), requires that setup succeeded and the target-selection assertions failed, then (below) the
// same scenarios must pass on this candidate.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const mode = opt('mode');
const artifact = opt('artifact') ? path.resolve(opt('artifact')) : null;
const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..');
const diagFile = a => a.replace(/\.json$/, '') + '.diagnostics.json';
const DET_IDS = ['Alert::producer_roundtrip', 'Alert::lifecycle', 'Alert::target_safety', 'Alert::selection_races', 'Alert::document_priority', 'Alert::recovery_and_history'];
const CHR_IDS = ['ChromiumAlert::tab', 'ChromiumAlert::file', 'ChromiumAlert::same_session', 'ChromiumAlert::base_red'];

function write(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 1)); }
const fail = (id, detail) => ({ id, status: 'failed', detail: String(detail).slice(0, 4000) });
const withDeadline = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} exceeded ${ms / 1000}s`)), ms).unref())]);

let closers = [];
async function cleanupAll() { try { const l = require('../focus-placement/lib.cjs'); await l.closeAll(); } catch { /* nothing open */ } for (const f of closers.splice(0)) { try { await f(); } catch { /* best effort */ } } }
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { cleanupAll().finally(() => process.exit(130)); });

function digestTree(root, dirs) {
  const h = crypto.createHash('sha256'); const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); } else if (e.isFile()) files.push(p); } };
  for (const d of dirs) { const p = path.join(root, d); if (!fs.existsSync(p)) continue; if (fs.statSync(p).isDirectory()) walk(p); else files.push(p); }
  for (const f of files) { h.update(path.relative(root, f)); h.update(fs.readFileSync(f)); }
  return { digest: h.digest('hex'), files: files.length };
}
const PRODUCTION = ['server', 'bin', 'browser', 'scripts', 'hooks', 'config', 'install.sh'];
const HARNESS = ['tests/alert-focus', 'tests/visual-registry/harness.cjs', 'tests/browser-reuse/lib.cjs', 'tests/focus-placement/lib.cjs'];

async function runDeterministic(casesFile) {
  const frozen = JSON.parse(fs.readFileSync(casesFile, 'utf8')).cases.map(c => c.id);
  const out = []; const diag = { mode, node: process.version, cases: {} };
  const missing = DET_IDS.filter(id => !frozen.includes(id));
  if (missing.length) out.push(fail('Alert::frozen_cases', `frozen cases.json lacks ${missing.join(', ')}`));
  const run = {
    'Alert::producer_roundtrip': () => require('./cases-det.cjs').producer_roundtrip(),
    'Alert::lifecycle': () => require('./cases-det.cjs').lifecycle(),
    // target_safety = intake/catalog half (deterministic) + deliberate-selection half (real Chromium, helper, shell, extension)
    'Alert::target_safety': async () => {
      const a = await require('./cases-det.cjs').target_safety();
      let b; try { b = await withDeadline(require('./cases-ui.cjs').target_safety_selection(), 600000, 'target_safety_selection'); } catch (e) { b = { status: 'failed', detail: `selection half aborted: ${e.stack || e}`, subs: [] }; await cleanupAll(); }
      return { status: a.status === 'passed' && b.status === 'passed' ? 'passed' : 'failed', detail: `intake: ${a.detail} || selection: ${b.detail}`, subs: [...(a.subs || []), ...(b.subs || [])] };
    },
    'Alert::selection_races': () => require('./cases-ui.cjs').selection_races(),
    'Alert::document_priority': () => require('./cases-ui.cjs').document_priority(),
    'Alert::recovery_and_history': () => require('./cases-rec.cjs').recovery_and_history(),
  };
  for (const id of DET_IDS) {
    let res;
    try { res = await withDeadline(run[id](), 900000, id); } catch (e) { res = { status: 'failed', detail: `case aborted: ${e.stack || e}`, subs: [] }; await cleanupAll(); }
    out.push({ id, status: res.status === 'passed' ? 'passed' : 'failed', detail: res.detail });
    diag.cases[id] = { status: res.status, subassertions: res.subs || [] };
  }
  for (const f of frozen) if (!DET_IDS.includes(f) && !CHR_IDS.includes(f)) out.push(fail(f, 'a frozen case id this runner does not implement'));
  return { out, diag };
}

// ---- base-red: the same scenarios, pinned base production code ------------------------------------------------------------------------
async function baseRed(base, tmpRoot) {
  const rec = { base: path.resolve(base), ran: [], note: 'identical scenario functions; only harness files differ from the pinned base' };
  const pin = digestTree(base, PRODUCTION);
  const overlay = path.join(tmpRoot, 'base-overlay');
  fs.cpSync(base, overlay, { recursive: true, filter: p => !/(^|\/)node_modules(\/|$)/.test(p) });
  spawnSync('chmod', ['-R', 'u+w', overlay]);                    // the pinned snapshot may be read-only; the copy is ours
  for (const rel of HARNESS) { fs.cpSync(path.join(ROOT, rel), path.join(overlay, rel), { recursive: true }); }
  const nm = fs.existsSync(path.join(ROOT, 'node_modules')) ? fs.realpathSync(path.join(ROOT, 'node_modules')) : null;
  if (nm && !fs.existsSync(path.join(overlay, 'node_modules'))) fs.symlinkSync(nm, path.join(overlay, 'node_modules'));
  const ov = digestTree(overlay, PRODUCTION);
  rec.productionDigest = { base: pin.digest, overlay: ov.digest, files: pin.files, identical: pin.digest === ov.digest };
  let commit = null; try { const g = spawnSync('git', ['-C', base, 'rev-parse', 'HEAD'], { encoding: 'utf8' }); if (g.status === 0) commit = g.stdout.trim(); } catch { /* not a repo */ }
  rec.baseCommit = commit || process.env.AF_BASE_COMMIT || null;
  const outFile = path.join(tmpRoot, 'base-scenarios.json');
  const child = spawn(process.execPath, [path.join(overlay, 'tests/alert-focus/acceptance.cjs'), '--mode', 'scenario', '--scenarios', 'tab,file', '--artifact', outFile], { cwd: overlay, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AF_SHOTS: path.join(tmpRoot, 'base-shots') } });
  let stderr = ''; child.stdout.on('data', () => {}); child.stderr.on('data', d => { stderr += d; });
  closers.push(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const code = await new Promise(res => child.on('close', res));
  rec.exitCode = code; rec.stderrTail = stderr.slice(-1500);
  let results = {}; try { results = JSON.parse(fs.readFileSync(outFile, 'utf8')).results || {}; } catch { /* reported below */ }
  rec.results = results;
  for (const k of ['tab', 'file']) {
    const x = results[k]; const setupOk = !!x && x.setup.status === 'passed'; const targetFailed = !!x && x.target.status === 'failed' && (x.target.subs || []).some(s => !s.ok);
    rec.ran.push({ scenario: k, setupSucceeded: setupOk, targetAssertionsFailedOnBase: targetFailed, setup: x && x.setup.detail, expectedVsObserved: x ? (x.target.subs || []).filter(s => !s.ok).map(s => ({ expected: s.name, observed: s.detail })) : [] });
  }
  rec.ok = rec.productionDigest.identical && rec.ran.every(r => r.setupSucceeded && r.targetAssertionsFailedOnBase);
  return rec;
}

async function runChromium(casesFile, base) {
  const frozen = JSON.parse(fs.readFileSync(casesFile, 'utf8')).cases.map(c => c.id);
  let head = null; try { const g = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }); if (g.status === 0) head = g.stdout.trim(); } catch { /* not a repo */ }
  const out = []; const diag = { mode, node: process.version, candidate: { root: ROOT, head, production: digestTree(ROOT, PRODUCTION) }, scenarios: {} };
  const missing = CHR_IDS.filter(id => !frozen.includes(id));
  if (missing.length) out.push(fail('ChromiumAlert::frozen_cases', `frozen cases.json lacks ${missing.join(', ')}`));
  process.env.AF_SHOTS = path.dirname(artifact);      // the file-alert screenshot is saved beside the report
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'af-run-')); closers.push(async () => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  // 1. base-red first
  let red;
  try { red = await withDeadline(baseRed(base, tmpRoot), 900000, 'base_red'); } catch (e) { red = { ok: false, error: String(e.stack || e), ran: [] }; await cleanupAll(); }
  diag.baseRed = red;
  // 2. candidate scenarios
  const S = require('./scenarios.cjs'); const results = {};
  for (const [k, fn] of [['tab', S.tab], ['file', S.file], ['same_session', S.sameSession]]) {
    try { results[k] = await withDeadline(fn(), 600000, `scenario ${k}`); } catch (e) { results[k] = { setup: { status: 'failed', detail: `aborted: ${e.stack || e}`, subs: [] }, target: { status: 'failed', detail: 'not reached', subs: [] }, diag: {} }; await cleanupAll(); }
    diag.scenarios[k] = results[k];
  }
  const pass = x => x && x.setup.status === 'passed' && x.target.status === 'passed';
  const detail = x => `setup: ${x.setup.detail} || target: ${x.target.detail}`;
  for (const [id, k] of [['ChromiumAlert::tab', 'tab'], ['ChromiumAlert::file', 'file'], ['ChromiumAlert::same_session', 'same_session']]) out.push({ id, status: pass(results[k]) ? 'passed' : 'failed', detail: detail(results[k]) });
  const redOk = !!red.ok && pass(results.tab) && pass(results.file);
  out.push({ id: 'ChromiumAlert::base_red', status: redOk ? 'passed' : 'failed',
    detail: redOk ? `base ${red.baseCommit || red.productionDigest.base.slice(0, 12)}: both fixtures reached a clickable session with valid competing resources and real alert intake (setup passed), then failed target selection (${red.ran.map(r => `${r.scenario}: ${r.expectedVsObserved.length} assertion(s) failed`).join('; ')}); the same scenarios pass on the candidate`
      : `base-red not established: ${JSON.stringify({ digestIdentical: red.productionDigest && red.productionDigest.identical, ran: red.ran, error: red.error, exit: red.exitCode, stderr: red.stderrTail, candidateTab: pass(results.tab), candidateFile: pass(results.file) }).slice(0, 3000)}` });
  for (const f of frozen) if (!DET_IDS.includes(f) && !CHR_IDS.includes(f)) out.push(fail(f, 'a frozen case id this runner does not implement'));
  return { out, diag };
}

async function runScenarios(list) {
  const S = require('./scenarios.cjs'); const map = { tab: S.tab, file: S.file, same_session: S.sameSession }; const results = {};
  for (const k of list) {
    try { results[k] = await withDeadline(map[k](), 600000, `scenario ${k}`); } catch (e) { results[k] = { setup: { status: 'failed', detail: `aborted: ${e.stack || e}`, subs: [] }, target: { status: 'failed', detail: 'not reached', subs: [] } }; await cleanupAll(); }
  }
  return results;
}

(async () => {
  if (!artifact || !['deterministic', 'chromium', 'scenario'].includes(mode)) { process.stderr.write('usage: acceptance.cjs --mode deterministic|chromium|scenario --cases <cases.json> --base <dir> --artifact <abs.json>\n'); process.exit(2); }
  let code = 1;
  try {
    if (mode === 'scenario') { write(artifact, { results: await runScenarios((opt('scenarios') || 'tab,file').split(',')) }); code = 0; }
    else {
      const casesFile = opt('cases'); const base = opt('base');
      if (!casesFile || !fs.existsSync(casesFile)) throw new Error('--cases <cases.json> is required');
      if (mode === 'chromium' && (!base || !fs.existsSync(path.join(base, 'server')))) throw new Error('--base <pinned base checkout> is required for base-red');
      const { out, diag } = mode === 'deterministic' ? await runDeterministic(casesFile) : await runChromium(casesFile, base);
      write(artifact, { assertions: out }); write(diagFile(artifact), diag);
      for (const a of out) process.stdout.write(`${a.status === 'passed' ? 'PASS' : 'FAIL'} ${a.id}: ${a.detail.slice(0, 160)}\n`);
      code = out.length && out.every(a => a.status === 'passed') ? 0 : 1;
    }
  } catch (e) { process.stderr.write(`${e.stack || e}\n`); }
  await cleanupAll();
  process.exit(code);
})();
