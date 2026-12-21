'use strict';
// Test fixture: one OS process contending for the visual store's writer lock.
// argv: <visualDir> <holdMs> <commits>. Prints one JSON line {pid, status} after open(); when it
// won, performs <commits> real transactions, holds the lock for <holdMs>, prints {pid, committed,
// stillOwner} and releases. Uses the production store with real ps-based process birth.
const path = require('path');
const lib = path.join(__dirname, '..', '..', '..', 'server', 'lib', 'visual');
const { createStore } = require(path.join(lib, 'store.js'));
const { createSystem } = require(path.join(lib, 'probes.js'));

const [dir, holdMs, commits] = process.argv.slice(2);
const system = createSystem();
const birthOf = pid => system.processTable().then(t => (t.get(pid) ? t.get(pid).birth : null));

(async () => {
  const selfBirth = await birthOf(process.pid);
  const store = createStore({ dir, processBirth: birthOf, selfBirth });
  const status = await store.open();
  process.stdout.write(`${JSON.stringify({ pid: process.pid, status })}\n`);
  if (!status.ok) return;
  let committed = 0;
  for (let i = 0; i < Number(commits); i += 1) {
    const r = await store.transact(draft => { draft.sourceEvents[`contender-${process.pid}-${i}`] = { outputId: null, at: Date.now() }; return { commit: true }; });
    if (r.committed) committed += 1;
  }
  await new Promise(r => setTimeout(r, Number(holdMs)));
  const lock = JSON.parse(require('fs').readFileSync(path.join(dir, 'writer.lock'), 'utf8'));
  process.stdout.write(`${JSON.stringify({ pid: process.pid, committed, stillOwner: lock.pid === process.pid })}\n`);
  store.close();
})().catch(e => { process.stdout.write(`${JSON.stringify({ pid: process.pid, error: e.message })}\n`); });
