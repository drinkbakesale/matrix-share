#!/usr/bin/env node
'use strict';
// Focus startup / recovery sweep acceptance.
//   node tests/focus-startup/acceptance.cjs --mode deterministic --cases <cases.json> --artifact <abs.json>
//   node tests/focus-startup/acceptance.cjs --mode chromium --base <base checkout> --cases <cases.json> --artifact <abs.json>
//
// Writes {assertions:[{id,status,detail}]} (json_assertions) to --artifact and, beside it,
// <artifact minus .json>.diagnostics.json: every sub-assertion with its detail, plus the Chrome API trace and
// before/after snapshots each case recorded. Every case id in cases.json that belongs to the selected mode must have a
// runner; a case that cannot run is reported failed, never omitted or skipped.
//
// deterministic: the PRODUCTION server helpers and the PRODUCTION extension cores over a Chrome double that models what
//   Chrome refuses (tests/focus-startup/double.cjs). Fixture mutations are untraced; application calls are traced.
// chromium: real isolated Chromium, the SHIPPED unpacked extension, the real Matrix visual stack/helper/shell/hooks
//   (tests/focus-placement/lib.cjs), real chrome.windows/tabs/tabGroups. Honest limit: headless Chromium has no window
//   manager, so macOS compositor z-order, Spaces and animation are NOT tested (focused state and the order of focus
//   calls are).
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const mode = opt('mode');
const redact = s => String(s).replace(/mv[bc]_[0-9a-f]{12,16}(_[0-9a-f]{16,64})?/g, '[redacted-credential]');
let cleanup = async () => {}; let finished = false;
// Signal handlers are installed BEFORE any mode runs (the internal scenario mode included) and dispose every browser, server,
// profile, child process and fixture the run registered.
async function bail(sig) { if (finished) return; finished = true; try { await cleanup(); } catch { /* best effort */ } process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143); }
for (const sg of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sg, () => bail(sg));
if (mode === 'scenario') {          // internal: the Chromium scenario alone, run inside a base overlay; writes raw observations
  const c = require('./chromium-cases.cjs'); cleanup = c.closeAll;
  c.scenarioMain(opt('variant'), path.resolve(opt('out'))).then(() => { finished = true; return c.closeAll(); }).then(() => process.exit(0)).catch(async e => { process.stderr.write(`${e.stack}\n`); finished = true; try { await c.closeAll(); } catch { /* done */ } process.exit(1); });
  return;
}
const artifact = opt('artifact') && path.resolve(opt('artifact')); const casesFile = opt('cases') && path.resolve(opt('cases')); const base = opt('base') && path.resolve(opt('base'));
if (!['deterministic', 'chromium'].includes(mode) || !artifact || !casesFile || (mode === 'chromium' && !base)) {
  process.stderr.write('usage: acceptance.cjs --mode deterministic|chromium --cases <cases.json> --artifact <abs.json> [--base <checkout>]\n'); process.exit(2);
}
fs.mkdirSync(path.dirname(artifact), { recursive: true });
const diagFile = artifact.replace(/\.json$/, '') + '.diagnostics.json';
const CASE_TIMEOUT_MS = mode === 'chromium' ? 420000 : 120000;
let RUNNERS;
if (mode === 'deterministic') {
  const a = require('./cases-a.cjs'); const b = require('./cases-b.cjs');
  RUNNERS = { 'Sweep::lifecycle': a.lifecycle, 'Sweep::history': a.history, 'Sweep::shared_existing': a.shared_existing, 'Sweep::shared_fallback': a.shared_fallback,
    'Sweep::selection_order': b.selection_order, 'Sweep::safety_races': b.safety_races, 'Sweep::authority_compat': b.authority_compat, 'Sweep::new_window': b.new_window };
} else {
  const c = require('./chromium-cases.cjs');
  RUNNERS = { 'Chromium::existing_destination': c.existing_destination, 'Chromium::reload': c.reload, 'Chromium::fallback': c.fallback, 'Chromium::base_red': c.base_red };
  cleanup = c.closeAll;
}
const { recorder, unhandled, runCleanups } = require('./world.cjs');
const baseCleanup = cleanup; cleanup = async () => { await runCleanups(); await baseCleanup(); };
const COVERAGE = require('./coverage.cjs');

(async () => {
  const frozen = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
  const want = frozen.cases.map(c => c.id).filter(id => (mode === 'chromium' ? id.startsWith('Chromium::') : id.startsWith('Sweep::')));
  const missing = want.filter(id => !RUNNERS[id]); const extra = Object.keys(RUNNERS).filter(id => !want.includes(id));
  const assertions = []; const diagnostics = []; const t00 = Date.now();
  if (missing.length || extra.length) process.stderr.write(`case list mismatch: missing ${missing} extra ${extra}\n`);
  for (const id of want) {
    if (finished) return;                      // a signal arrived: cleanup is running, the process exits with the signal's code
    const t0 = Date.now(); let res = null; let timer; let err = null;
    const rec = recorder(); const diag = {};
    try {
      if (!RUNNERS[id]) throw new Error('no runner materialized for this case');
      await Promise.race([RUNNERS[id]({ ...rec, diag, base, casesFile }), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`case deadline ${CASE_TIMEOUT_MS} ms exceeded`)), CASE_TIMEOUT_MS); })]);
    } catch (e) { err = e; } finally { clearTimeout(timer); }
    if (err && /^case deadline/.test(err.message)) { try { await cleanup(); } catch { /* best effort */ } }   // the abandoned case must not keep browsers, servers or children alive
    rec.flush();
    // every scenario the frozen case lists must have actually run, finished, made assertions, and made the assertions it exists for
    const cov = COVERAGE.check(id, rec.scenarios, rec.s);
    for (const m of cov) rec.s.push({ label: `coverage: ${m}`, ok: false, detail: m });
    const bad = rec.s.filter(x => !x.ok);
    const ok = !err && bad.length === 0 && rec.s.length > 0;
    res = { id, status: ok ? 'passed' : 'failed',
      detail: redact(err ? `exception: ${err.stack}` : bad.length ? `${bad.length}/${rec.s.length} failed: ${bad.map(x => `${x.label} ${x.detail}`).join('; ')}` : rec.s.length === 0 ? 'no sub-assertions ran' : `${rec.s.length} sub-assertions: ${rec.s.map(x => x.label).join(' | ')}`).slice(0, 6000) };
    assertions.push(res); diagnostics.push({ id, ms: Date.now() - t0, coverageProblems: cov, scenarios: rec.scenarios.map(sc => ({ name: sc.name, assertions: sc.assertions, failed: sc.failed, error: sc.error, captures: sc.captures, notes: sc.notes })), subs: rec.s.map(x => ({ ...x, detail: redact(x.detail) })), ...diag });
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} (${rec.s.length} sub-assertions, ${Date.now() - t0} ms)${ok ? '' : `\n  ${res.detail.slice(0, 1500)}`}\n`);
  }
  if (finished) return;
  const strays = unhandled.length ? [`unhandled rejections: ${unhandled.join(' | ').slice(0, 500)}`] : [];
  if (strays.length && assertions.length) { assertions.forEach(a => { a.status = 'failed'; a.detail += ` ; ${strays[0]}`; }); }
  fs.writeFileSync(artifact, JSON.stringify({ assertions }, null, 2));
  fs.writeFileSync(diagFile, JSON.stringify({ mode, startedAt: new Date(t00).toISOString(), ms: Date.now() - t00, missing, extra, strays, cases: diagnostics }, null, 2));
  try { await cleanup(); } catch { /* best effort */ }
  finished = true;
  process.exit(assertions.length === want.length && want.length > 0 && !missing.length && !extra.length && assertions.every(a => a.status === 'passed') ? 0 : 1);
})().catch(async e => { process.stderr.write(`${e.stack}\n`); try { await cleanup(); } catch { /* done */ } process.exit(1); });
