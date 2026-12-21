'use strict';
// V2 integration acceptance for Matrix task lists. Usage:
//   node tests/task-acceptance.cjs <output.json>
// Writes {"assertions":[{id,status,detail}]} to <output.json>; artifacts (screenshots, semantic
// mapping, regression TAP) go next to it. Every assertion exercises the production modules
// (observer, tracker, analyzer adapter, routes, panel); only the model, tmux and Matrix's
// unrelated endpoints are replaced. No network and no model calls.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const output = process.argv[2];
if (!output) { console.error('usage: node tests/task-acceptance.cjs <output.json>'); process.exit(2); }
const artifactDir = path.dirname(path.resolve(output));
fs.mkdirSync(artifactDir, { recursive: true });

const results = [];
async function run(id, fn) {
  try {
    const detail = await fn();
    results.push({ id: `TaskIntegration::${id}`, status: 'passed', detail: detail || 'all assertions passed' });
  } catch (err) {
    results.push({ id: `TaskIntegration::${id}`, status: 'failed', detail: String((err && err.stack) || err) });
  }
}

const REGRESSION_FILES = [
  'tests/session-identity.test.js', 'tests/session-relay.test.js', 'tests/row-goals.test.js', 'tests/brief-binding.test.js',
  'tests/client-navigation.test.js', 'tests/new-session.test.js', 'tests/server-startup.test.js', 'tests/sw-routing.test.js',
];

// The observer has to leave the event loop free while it reads, or a long history would stall
// everything Matrix serves. That has its own test file; it is run here so the collector
// assertion covers it too.
function yieldGuard() {
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'tests/task-yield.test.js'],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 120000 });
  const tap = `${done.stdout || ''}\n${done.stderr || ''}`;
  fs.writeFileSync(path.join(artifactDir, 'task-yield.tap'), tap);
  if (done.status !== 0) throw new Error(`tests/task-yield.test.js failed: exit ${done.status} (see task-yield.tap)`);
  return 'the event loop stayed free during a multi-chunk scan (task-yield.tap)';
}

function regressions() {
  const root = path.join(__dirname, '..');
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...REGRESSION_FILES], { cwd: root, encoding: 'utf8', timeout: 300000 });
  const tap = `${done.stdout || ''}\n${done.stderr || ''}`;
  fs.writeFileSync(path.join(artifactDir, 'task-regressions.tap'), tap);
  const count = name => { const m = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(tap); return m ? Number(m[1]) : null; };
  const tests = count('tests'); const pass = count('pass'); const fail = count('fail'); const skipped = count('skipped'); const todo = count('todo');
  if (done.status !== 0 || !tests || fail !== 0 || skipped !== 0 || todo !== 0 || pass !== tests) {
    throw new Error(`regressions: exit ${done.status}, tests ${tests}, pass ${pass}, fail ${fail}, skipped ${skipped}, todo ${todo} (see task-regressions.tap)`);
  }
  return `${REGRESSION_FILES.length} unchanged files: ${tests} tests, ${pass} passed, 0 failed, 0 skipped (task-regressions.tap)`;
}

(async () => {
  const collector = require('./task-collector-cases');
  const api = require('./task-api-cases');
  const semantic = require('./task-semantic-cases');
  const browser = require('./task-browser-cases');
  await run('collector_all_records', async () => `${await collector.allRecords()}; ${yieldGuard()}`);
  await run('collector_provenance', collector.provenance);
  await run('collector_recovery', collector.recovery);
  await run('storage_failures', api.storageFailures);
  await run('api_security', api.apiSecurity);
  await run('browser_workflow', () => browser.browserWorkflow(artifactDir));
  await run('analyzer_validation', () => semantic.analyzerValidation(artifactDir));
  await run('regressions', regressions);
  fs.writeFileSync(output, JSON.stringify({ assertions: results }, null, 1));
  for (const r of results) console.log(`${r.status === 'passed' ? 'ok    ' : 'FAILED'} ${r.id}${r.status === 'passed' ? '' : `\n${r.detail}`}`);
  process.exit(results.every(r => r.status === 'passed') ? 0 : 1);
})().catch(err => { console.error(err); process.exit(1); });
