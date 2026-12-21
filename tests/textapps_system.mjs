// Runs the system cases of the frozen scenarios file. Each case is a function in
// tests/textapps/cases-*.mjs with the case's name; a case with no function fails.
// A case passes only if its function returns without throwing.
import fs from 'node:fs';
import path from 'node:path';
import { createLib } from './textapps/lib.mjs';
import * as server from './textapps/cases-server.mjs';
import * as webCases from './textapps/cases-web.mjs';
import * as tablet from './textapps/cases-tablet.mjs';
import * as tablet2 from './textapps/cases-tablet2.mjs';
import * as install from './textapps/cases-install.mjs';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const candidate = path.resolve(arg('candidate'));
const artifacts = path.resolve(arg('artifacts'));
const resultFile = path.resolve(arg('result'));
const scenarios = JSON.parse(fs.readFileSync(arg('cases'), 'utf8'));
const only = arg('only') ? arg('only').split(',') : null;
const cases = { ...server, ...webCases, ...tablet, ...tablet2, ...install };

const assertions = [];
for (const c of scenarios.cases) {
  const name = c.id.split('::')[1];
  if (only && !only.includes(name)) continue;
  const fn = cases[name];
  const dir = path.join(artifacts, name);
  fs.mkdirSync(dir, { recursive: true });
  const L = createLib({ candidate, artifacts: dir });
  const notes = [];
  const started = Date.now();
  let row;
  try {
    if (typeof fn !== 'function') throw new Error(`no test is materialized for ${c.id}`);
    await fn(L, { note: (s) => notes.push(String(s)), acceptance: c.acceptance });
    row = { id: c.id, status: 'passed', detail: notes.join(' | ').slice(0, 3800) || 'all assertions held' };
  } catch (err) {
    row = { id: c.id, status: 'failed', detail: `${err && err.message}`.slice(0, 3800) };
    fs.writeFileSync(path.join(dir, 'error.txt'), `${err && err.stack}\n\nnotes so far:\n${notes.join('\n')}\n`);
  }
  try { await L.cleanup(); } catch (err) { if (row.status === 'passed') row = { id: c.id, status: 'failed', detail: `cleanup failed: ${err.message}` }; }
  L.destroy();
  fs.writeFileSync(path.join(dir, 'notes.txt'), `${c.id} ${row.status} in ${Date.now() - started}ms\nacceptance: ${c.acceptance}\n\n${notes.join('\n')}\n`);
  assertions.push(row);
  console.log(`${row.status.toUpperCase()} ${c.id} (${Date.now() - started}ms)${row.status === 'failed' ? `\n  ${row.detail.slice(0, 600)}` : ''}`);
  fs.writeFileSync(resultFile, JSON.stringify({ assertions }, null, 1));
}
fs.writeFileSync(resultFile, JSON.stringify({ assertions }, null, 1));

// One index of everything the cases left behind, so a reviewer can go from a case to its raster frames
// (production renderer output: .pgm raw, .png for viewing), its touch/request traces, the fidelity
// denominators and the raw timing samples without searching the folders.
const kindOf = (rel) => {
  const base = path.basename(rel);
  if (/\.(pgm|png)$/.test(base)) return 'raster_frame';
  if (base === 'timing.json') return 'timing_samples';
  if (/fidelity/.test(base)) return 'fidelity_denominators';
  if (/trace/.test(base)) return 'trace';
  if (base === 'notes.txt' || base === 'error.txt') return 'case_notes';
  return 'evidence';
};
const walk = (dir, rel = '') => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), path.join(rel, e.name)) : [path.join(rel, e.name)]));
const index = { cases: {} };
for (const row of assertions) {
  const name = row.id.split('::')[1];
  const files = walk(path.join(artifacts, name)).map((rel) => ({ path: path.join(name, rel), kind: kindOf(rel), bytes: fs.statSync(path.join(artifacts, name, rel)).size }));
  const count = (k) => files.filter((f) => f.kind === k).length;
  index.cases[row.id] = { status: row.status, raster_frames: count('raster_frame'), traces: count('trace'), timing_samples: count('timing_samples'), fidelity_denominators: count('fidelity_denominators'), files };
}
fs.writeFileSync(path.join(artifacts, 'evidence-index.json'), JSON.stringify(index, null, 1));
process.exit(assertions.every((a) => a.status === 'passed') ? 0 : 1);
