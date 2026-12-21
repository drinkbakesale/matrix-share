'use strict';
// Production-boundary adapter for the frozen coordination oracle (oracle/check.py).
//   node tests/coordination-driver.cjs --artifact-dir <dir>   with {"id","setup"} JSON on stdin
// It runs ONE scenario against the shipped code and prints only the facts it observed, as JSON.
// Nothing is decided here: scenarios spawn the shipped hook, call the shipped modules and routes,
// and load the shipped pages in a real browser; the frozen cases.json holds every expectation.
// Fixtures (temp folders, real git, a fake tmux executable, a typing spy under the real relay,
// scripted task data) sit at the process and network boundaries only.

const fs = require('fs');
const path = require('path');
const env = require('./coordination/env.cjs');

const SCENARIOS = {
  ...require('./coordination/hook-scenarios.cjs'),
  ...require('./coordination/task-scenarios.cjs'),
  ...require('./coordination/collision-scenarios.cjs'),
  ...require('./coordination/handoff-scenarios.cjs'),
};

function readStdin() {
  return new Promise(resolve => { let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => { s += c; }); process.stdin.on('end', () => resolve(s)); });
}

(async () => {
  const at = process.argv.indexOf('--artifact-dir');
  const artifactDir = path.resolve(at >= 0 ? process.argv[at + 1] : path.join(require('os').tmpdir(), 'coordination-artifacts'));
  fs.mkdirSync(artifactDir, { recursive: true });
  const { id } = JSON.parse(await readStdin());
  const scenario = SCENARIOS[id];
  if (!scenario) { process.stderr.write(`no scenario named ${id}\n`); process.exit(2); }
  let facts;
  try { facts = await scenario({ artifactDir }); } finally { env.cleanup(); }
  fs.writeFileSync(path.join(artifactDir, 'facts.json'), JSON.stringify(facts, null, 2));
  process.stdout.write(JSON.stringify(facts));
  process.exit(0);
})().catch(err => { process.stderr.write(`${(err && err.stack) || err}\n`); env.cleanup(); process.exit(1); });
