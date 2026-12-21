#!/usr/bin/env node
'use strict';
// Focus-window placement acceptance.
//   node tests/focus-placement/acceptance.cjs --artifact <abs.json> --cases <cases.json>
//
// Writes {assertions:[{id,status,detail}]} (json_assertions) to --artifact and, beside it,
// <artifact minus .json>.diagnostics.json: every sub-assertion, the operation trace of every Chrome API
// call each case made (with before/after state where the case records it), and every signed command with
// its outcome. The ten IDs are the ones frozen in cases.json; a case that cannot run is reported failed,
// never omitted or skipped.
//
// REAL: the Matrix visual stack on loopback, the installed hook commands, the laptop helper process, the
// companion shell and desktop-companion.js in Chromium, the bridge core (bridge-core.js, placement-core.js)
// and - for chromium_flow - the shipped unpacked extension against real chrome.windows/tabs in Chromium.
// DOUBLED: the Chrome windows/tabs API in the nine non-Chromium cases (tests/focus-placement/chrome-double.cjs,
// which enforces Chrome's state/bounds restrictions) and Claude's own tab tool transport (FakeChrome).
// NOT TESTED: macOS focus/Spaces/animation, a signed-in Claude-in-Chrome, a laptop-to-Studio setup.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
const flag = n => { const i = args.indexOf(`--${n}`); return i === -1 ? null : path.resolve(args[i + 1] || ''); };
const artifact = flag('artifact'); const casesFile = flag('cases');
if (!artifact || !casesFile) { process.stderr.write('usage: node tests/focus-placement/acceptance.cjs --artifact <abs.json> --cases <cases.json>\n'); process.exit(2); }
fs.mkdirSync(path.dirname(artifact), { recursive: true });
process.env.PLACEMENT_ARTIFACT_DIR = path.dirname(artifact);
const diagFile = artifact.replace(/\.json$/, '') + '.diagnostics.json';

const lib = require('./lib.cjs');
const place = require('./cases-place.cjs');
const order = require('./cases-ordering.cjs');
const ctl = require('./cases-ctl.cjs');
const dev = require('./cases-dev.cjs');
const chromium = require('./cases-chromium.cjs');

const RUNNERS = {
  place_and_switch: place.place_and_switch, ownership: place.ownership, surface_and_devices: dev.surface_and_devices, new_inventory: place.new_inventory,
  documents: place.documents, ordering: order.ordering, authentication: ctl.authentication, failures_and_bounds: ctl.failures_and_bounds,
  ambiguity_and_compatibility: dev.ambiguity_and_compatibility, chromium_flow: chromium.chromium_flow,
};
const CASE_TIMEOUT_MS = 170000;
const redact = s => String(s).replace(/mv[bc]_[0-9a-f]{12,16}(_[0-9a-f]{16,64})?/g, '[redacted-credential]').replace(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/g, '[code]');

let finished = false;
async function bail(sig) { if (finished) return; finished = true; try { await lib.closeAll(); await lib.L.H.cleanupAll(); } catch { /* best effort */ } process.exit(sig === 'SIGINT' ? 130 : 143); }
process.on('SIGINT', () => bail('SIGINT')); process.on('SIGTERM', () => bail('SIGTERM'));

(async () => {
  const frozen = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
  const ids = frozen.cases.map(c => c.id);
  const mine = Object.keys(RUNNERS).map(n => `Placement::${n}`);
  const missing = ids.filter(i => !mine.includes(i)); const extra = mine.filter(i => !ids.includes(i));
  const assertions = []; const diagnostics = []; const started = Date.now();
  if (missing.length || extra.length) process.stderr.write(`case list mismatch: missing ${missing} extra ${extra}\n`);
  for (const spec of frozen.cases) {
    const name = spec.id.split('::')[1]; const t0 = Date.now();
    let res; let timer;
    try {
      if (!RUNNERS[name]) throw new Error('no runner for this frozen case');
      res = await Promise.race([RUNNERS[name](), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`case exceeded ${CASE_TIMEOUT_MS} ms`)), CASE_TIMEOUT_MS); })]);
    } catch (e) { res = { id: spec.id, status: 'failed', detail: `case threw: ${e && e.stack}`, subs: [] }; } finally { clearTimeout(timer); }
    try { await lib.closeAll(); await lib.L.H.cleanupAll(); } catch { /* next case builds its own world */ }
    const ev = lib.takeEvidence();
    assertions.push({ id: spec.id, status: res.status === 'passed' ? 'passed' : 'failed', detail: redact(res.detail).slice(0, 1800) });
    diagnostics.push({ id: spec.id, status: res.status, ms: Date.now() - t0, scenarioAndExpectedOutcome: spec.scenario_and_expected_outcome,
      subAssertions: (res.subs || []).map(s => ({ name: redact(s.name), ok: s.ok, detail: s.detail ? redact(s.detail) : undefined })), extra: res.diag || undefined, evidence: JSON.parse(redact(JSON.stringify(ev))) });
    process.stderr.write(`${res.status === 'passed' ? 'PASS' : 'FAIL'} ${spec.id} (${res.subs ? res.subs.length : 0} sub-assertions, ${Date.now() - t0} ms)\n`);
  }
  const allOk = assertions.length === ids.length && assertions.every(a => a.status === 'passed') && !missing.length && !extra.length;
  fs.writeFileSync(artifact, JSON.stringify({ assertions }));
  const total = diagnostics.reduce((n, d) => n + d.subAssertions.length, 0);
  const forbiddenCalls = diagnostics.reduce((n, d) => n + d.evidence.reduce((m, e) => m + e.chromeCalls.reduce((k, c) => k + c.forbidden.length, 0), 0), 0);
  fs.writeFileSync(diagFile, JSON.stringify({
    generatedAt: new Date().toISOString(), durationMs: Date.now() - started, node: process.version, requiredIds: ids.length, subAssertionsTotal: total,
    metrics: { scenarioIdsPassed: assertions.filter(a => a.status === 'passed').length, scenarioIdsTotal: ids.length, forbiddenTabMutationsRecorded: forbiddenCalls, unhandledRejections: lib.unhandled.length },
    fixture: 'synthetic sessions, URLs and tab/window ids; temporary homes and isolated Chromium profiles; no Claude account, no user browser, no GPU',
    simulatedBoundaries: 'Chrome windows/tabs API (chrome-double.cjs) in nine cases; Claude tool transport (FakeChrome) everywhere. chromium_flow uses real Chromium and the shipped extension.',
    notTested: 'macOS focus, Spaces and animation; a signed-in Claude-in-Chrome; the extension loaded in the user\'s own Chrome; a laptop talking to the Studio',
    cases: diagnostics,
  }, null, 2));
  finished = true;
  await lib.closeAll();
  process.exitCode = allOk ? 0 : 1;
  process.exit(process.exitCode);
})().catch(e => { process.stderr.write(`${e && e.stack}\n`); process.exit(1); });
