#!/usr/bin/env node
'use strict';
// Browser-reuse integration acceptance.   node tests/browser-reuse/acceptance.cjs --artifact <abs.json>
//
// Writes exactly {assertions:[{id,status,detail}]} (json_assertions) to --artifact, and, beside it,
// sanitized diagnostics (<artifact>.diagnostics.json: every sub-assertion with its effect checks),
// screenshots and the raw JUnit reports of the existing suites. Ten required IDs, no skips: a case
// that cannot run is reported failed, never omitted.
//
// What this does and does not prove (also in docs/browser-reuse.md):
//   * REAL: hook child processes executing the installed hook commands, the shipped CLIs, the Matrix
//     visual stack on loopback, a real tmux server, the real companion shell + helper process, real
//     Chromium for the UI and for the shipped unpacked bridge extension.
//   * SIMULATED: the Claude-in-Chrome tool transport (FakeChrome). Its output formats come from
//     reading the public extension 1.0.107 source; it is not the extension and no signed-in live
//     Claude/Chrome run was performed.

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const ai = args.indexOf('--artifact');
const artifact = ai === -1 ? null : path.resolve(args[ai + 1] || '');
if (!artifact || !path.isAbsolute(artifact)) { process.stderr.write('usage: node tests/browser-reuse/acceptance.cjs --artifact <absolute json path>\n'); process.exit(2); }
const dir = path.dirname(artifact);
fs.mkdirSync(dir, { recursive: true });
process.env.BR_SHOTS = path.join(dir, 'screenshots');

const L = require('./lib.cjs');
const gate = require('./cases-gate.cjs');
const misc = require('./cases-misc.cjs');
const bridge = require('./cases-bridge.cjs');
const ui = require('./cases-ui.cjs');

const REQUIRED = ['reuse_workflow', 'create_once', 'refresh_and_failure', 'isolation', 'protocol', 'focus_window', 'bridge', 'opener', 'setup', 'regression'].map(n => `Integration::${n}`);
const runners = {
  reuse_workflow: gate.reuse_workflow, create_once: gate.create_once, refresh_and_failure: gate.refresh_and_failure, isolation: gate.isolation,
  protocol: misc.protocol, focus_window: ui.focus_window, bridge: bridge.bridge, opener: misc.opener, setup: misc.setup,
  regression: () => misc.regression(path.join(dir, 'regression')),
};

const redact = s => String(s).replace(/mv[bc]_[0-9a-f]{12,16}(_[0-9a-f]{16,64})?/g, '[redacted-credential]').replace(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/g, '[code]');
let finished = false;
function bail(sig) { if (finished) return; finished = true; try { L.H.cleanupAll(); } catch { /* best effort */ } process.exit(sig === 'SIGINT' ? 130 : 143); }
process.on('SIGINT', () => bail('SIGINT')); process.on('SIGTERM', () => bail('SIGTERM'));

(async () => {
  const assertions = []; const diagnostics = [];
  const started = Date.now();
  for (const id of REQUIRED) {
    const name = id.split('::')[1];
    const t0 = Date.now();
    let res;
    try { res = await runners[name](); } catch (e) { res = { id, status: 'failed', detail: `case threw: ${e && e.stack}`, subs: [] }; }
    assertions.push({ id, status: res.status === 'passed' ? 'passed' : 'failed', detail: redact(res.detail).slice(0, 1800) });
    diagnostics.push({ id, status: res.status, ms: Date.now() - t0, subAssertions: (res.subs || []).map(s => ({ name: redact(s.name), ok: s.ok, detail: s.detail ? redact(s.detail) : undefined })) });
    process.stderr.write(`${res.status === 'passed' ? 'PASS' : 'FAIL'} ${id} (${res.subs ? res.subs.length : 0} sub-assertions, ${Date.now() - t0} ms)\n`);
    try { await L.H.cleanupAll(); } catch { /* next case builds its own world */ }
  }
  fs.writeFileSync(artifact, JSON.stringify({ assertions }));
  const total = diagnostics.reduce((n, d) => n + d.subAssertions.length, 0);
  fs.writeFileSync(`${artifact}.diagnostics.json`, JSON.stringify({
    generatedAt: new Date().toISOString(), durationMs: Date.now() - started, node: process.version, requiredIds: REQUIRED.length, subAssertionsTotal: total,
    fixture: 'synthetic URLs/tab/session IDs only; temporary homes; no user browser, account, settings or live Matrix',
    liveCompatibility: 'NOT performed: Claude-in-Chrome transport is simulated from public source reading (extension 1.0.107)',
    cases: diagnostics,
  }, null, 2));
  finished = true;
  process.exitCode = assertions.every(a => a.status === 'passed') && assertions.length === REQUIRED.length ? 0 : 1;
  process.exit(process.exitCode);
})().catch(e => { process.stderr.write(`${e && e.stack}\n`); process.exit(1); });
