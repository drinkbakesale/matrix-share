#!/usr/bin/env node
'use strict';
// Visual registry acceptance suite: materializes the frozen 25-case plan
// (oracle integration-cases.json) against the production service, routes, store, auth, collector
// and the real server entry point.
//
//   node tests/visual-registry/acceptance.cjs --cases <integration-cases.json> --artifact <integration.json>
//
// Writes {"assertions":[{id,status,detail}]} to --artifact and sanitized per-case observations to
// integration-evidence.json beside it. Expected outcomes are written in the case files below,
// never read back from the implementation. Exit 0 only when every frozen case passed.

const fs = require('fs');
const path = require('path');

// Count production resolver calls: installed before any visual module loads, so records.js
// (which the catalog uses) binds to this wrapper. Proves the catalog runs the tested resolver.
const selectionPath = path.resolve(__dirname, '..', '..', 'server', 'lib', 'visual', 'selection.js');
const selection = require(selectionPath);
const realSelect = selection.selectDefault;
const spy = { calls: 0 };
selection.selectDefault = input => { spy.calls += 1; return realSelect(input); };

const { shared, cleanupAll } = require('./harness.cjs');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? null : process.argv[i + 1];
}

const MODULES = ['cases-identity.cjs', 'cases-store.cjs', 'cases-records.cjs', 'cases-discovery.cjs', 'cases-runtime.cjs', 'cases-http.cjs', 'cases-server.cjs'];
const CASE_TIMEOUT_MS = 120000;

function scrub(value) {
  // Evidence must not carry credentials or absolute temp paths.
  return JSON.parse(JSON.stringify(value, (k, v) => {
    if (typeof v !== 'string') return v;
    return v.replace(/mvc_[0-9a-f]{16}_[0-9a-f]{64}/g, '<token>').replace(/\/(private\/)?var\/folders\/[^\s"']*/g, '<tmp>').replace(/\/tmp\/[^\s"']*/g, '<tmp>');
  }));
}

async function main() {
  const casesFile = arg('cases');
  const artifact = arg('artifact');
  if (!casesFile || !artifact) throw new Error('usage: acceptance.cjs --cases <file> --artifact <file>');
  let frozen = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
  // Development aid only: VR_ONLY=Registry::a,Registry::b runs a subset (never used by the controller).
  if (process.env.VR_ONLY) frozen = frozen.filter(c => process.env.VR_ONLY.split(',').includes(c.id));
  const impl = {};
  for (const m of MODULES) Object.assign(impl, require(path.join(__dirname, m)));
  const evidence = { generatedAt: new Date().toISOString(), cases: {}, summary: {} };
  const assertions = [];
  const context = { evidence, spy, shared, results: {} };
  for (const c of frozen) {
    const fn = impl[c.id];
    const checks = [];
    const observations = {};
    const t = {
      check(ok, what) { checks.push({ ok: !!ok, what }); if (!ok) throw new Error(`failed: ${what}`); },
      soft(ok, what) { checks.push({ ok: !!ok, what }); },
      observe(key, value) { observations[key] = value; },
      context,
    };
    const started = Date.now();
    let status = 'passed';
    let detail = '';
    if (!fn) { status = 'failed'; detail = 'case not implemented'; }
    else {
      try {
        let timer;
        await Promise.race([fn(t), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('case timed out')), CASE_TIMEOUT_MS); })]).finally(() => clearTimeout(timer));
        if (checks.some(x => !x.ok)) { status = 'failed'; }
      } catch (e) {
        status = 'failed';
        detail = String(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e).slice(0, 1500);
      }
      await cleanupAll();
    }
    const passedChecks = checks.filter(x => x.ok).length;
    if (!detail) detail = `${passedChecks}/${checks.length} checks passed: ${checks.map(x => (x.ok ? '' : 'FAILED ') + x.what).join('; ')}`.slice(0, 2000);
    assertions.push({ id: c.id, status, detail: scrub(detail) });
    context.results[c.id] = { status, checks: checks.length, failed: checks.filter(x => !x.ok).map(x => x.what) };
    evidence.cases[c.id] = scrub({ requirement: c.requirement, status, durationMs: Date.now() - started, checks, observations });
    process.stderr.write(`${status === 'passed' ? 'ok  ' : 'FAIL'} ${c.id} (${Date.now() - started} ms)${status === 'passed' ? '' : ' ' + detail.slice(0, 400)}\n`);
  }
  evidence.summary = scrub({
    frozenCases: frozen.length,
    passed: assertions.filter(a => a.status === 'passed').length,
    failed: assertions.filter(a => a.status === 'failed').length,
    skipped: 0,
    resolverCalls: spy.calls,
    catalogsChecked: shared.catalogsChecked,
    wrongSessionExposures: shared.exposures,
    outputsEvaluatedAgainstFixtures: shared.outputsEvaluated,
  });
  fs.mkdirSync(path.dirname(path.resolve(artifact)), { recursive: true });
  fs.writeFileSync(artifact, JSON.stringify({ assertions }, null, 2) + '\n');
  fs.writeFileSync(path.join(path.dirname(path.resolve(artifact)), 'integration-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  return assertions.every(a => a.status === 'passed') ? 0 : 1;
}

main().then(code => { process.exitCode = code; }, async (e) => {
  process.stderr.write(`acceptance runner failed: ${e.stack || e}\n`);
  await cleanupAll().catch(() => {});
  process.exitCode = 2;
}).finally(() => setTimeout(() => process.exit(process.exitCode), 200));
