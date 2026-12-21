#!/usr/bin/env node
'use strict';
// Focus window outputs + published artifacts: acceptance suite for task t-20261118-667ebe2d.
//
//   node tests/focus-outputs/acceptance.cjs --cases <oracle/cases.json> --artifact <focus.raw.json> [--only <id-suffix>]
//
// Materializes the frozen 11-case plan against PRODUCTION components: the visual registry / routes /
// collector / ingest, the real laptop helper process, the shipped companion shell in a real Chromium,
// the installed hook commands and the real setup script. Expected outcomes live in the case modules
// (never read back from the implementation). The only simulated boundary is the native executor behind
// Open / Show in Finder: acceptance records its exact calls and never opens a user application.
//
// Writes {"assertions":[{id,status,detail}]} to --artifact, plus evidence.json and screenshots/
// (gallery-wide.png, gallery-narrow.png) beside it. There is no skip path.

const fs = require('fs');
const path = require('path');
const L = require('./lib.cjs');
const controls = require('./controls.cjs');

function arg(name) { const i = process.argv.indexOf(`--${name}`); return i === -1 ? null : process.argv[i + 1]; }

const MODULES = ['cases-files.cjs', 'cases-actions.cjs', 'cases-discovery.cjs', 'cases-artifacts.cjs'];
const CASE_TIMEOUT_MS = 150000;

function scrub(v) {
  return JSON.parse(JSON.stringify(v, (k, x) => (typeof x !== 'string' ? x
    : x.replace(/mvc_[0-9a-f]{16}_[0-9a-f]{64}/g, '<token>').replace(/\/(private\/)?var\/folders\/[^\s"']*/g, '<tmp>').replace(/\/tmp\/[^\s"']*/g, '<tmp>'))));
}

(async () => {
  const casesFile = arg('cases'); const artifact = arg('artifact'); const only = arg('only');
  if (!casesFile || !artifact) throw new Error('usage: acceptance.cjs --cases <file> --artifact <file>');
  const frozen = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
  const dir = path.dirname(artifact);
  fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true });
  const ctx = { artifactDir: dir, screenshots: path.join(dir, 'screenshots'), evidence: {} };
  const impl = {};
  for (const m of MODULES) Object.assign(impl, require(`./${m}`));
  // Offline enforcement comes first: guard this process and (via the inherited environment) every child, then
  // prove the guard detects and refuses each overload / the browser before any case is allowed to rely on it.
  const netLog = path.join(dir, 'net-guard.log'); fs.rmSync(netLog, { force: true });
  L.installNetGuard(netLog);
  const guardControls = await controls.selfTest(L);
  const evidence = { generatedAt: new Date().toISOString(), cases: {}, nonLoopbackConnections: [], offlineGuardControls: guardControls };
  const assertions = [];
  const stop = async () => { await L.cleanupAll(); process.exit(75); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);

  for (const c of frozen) {
    const key = c.id.split('::')[1];
    if (only && !c.id.endsWith(only)) { assertions.push({ id: c.id, status: 'failed', detail: 'not run (--only)' }); continue; }
    const started = Date.now(); const netBefore = L.netHits().length;
    let res;
    try {
      if (typeof impl[key] !== 'function') throw new Error(`no implementation for ${c.id}`);
      const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error(`case timed out after ${CASE_TIMEOUT_MS} ms`)), CASE_TIMEOUT_MS).unref());
      res = await Promise.race([impl[key](ctx, L), timeout]);
    } catch (e) { res = { status: 'failed', detail: `case threw: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`, subs: [] }; }
    finally { await L.cleanupAll(); }
    const attempts = L.netHits().slice(netBefore);
    if (attempts.length) res = { status: 'failed', detail: `external network connection attempted (${attempts.join(', ')}); ${res.detail}`, subs: res.subs };
    assertions.push({ id: c.id, status: res.status, detail: res.detail });
    evidence.cases[c.id] = scrub({ status: res.status, durationMs: Date.now() - started, subs: res.subs, observations: ctx.evidence[key] || null });
    process.stdout.write(`${res.status === 'passed' ? 'PASS' : 'FAIL'} ${c.id} (${Date.now() - started} ms) ${res.status === 'passed' ? '' : res.detail}\n`);
  }
  evidence.nonLoopbackConnections = L.netHits();
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify(evidence, null, 2));
  fs.writeFileSync(artifact, JSON.stringify({ assertions }, null, 2));
  process.exitCode = assertions.every(a => a.status === 'passed') ? 0 : 1;
})().catch(async e => {
  process.stderr.write(`acceptance runner failed: ${e && e.stack}\n`);
  await L.cleanupAll();
  process.exit(2);
}).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 300).unref());
