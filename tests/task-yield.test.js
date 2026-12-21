'use strict';
// Reading conversations must never hold Matrix's event loop. The observer runs in the
// background of a server that is also serving pages, so a long history has to be read in
// bounded pieces with the loop free in between: a scan that reads synchronously would stall
// every request, WebSocket frame and timer until it finished, however long that took.
//
// This measures the property itself rather than a duration: work queued by the rest of the
// process must get its turns *while* one scan is reading, so the test counts the turns taken
// before the scan resolves. It is therefore independent of how fast the machine is.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTaskTracker } = require('../server/lib/task-tracker');
const { createTaskObserver } = require('../server/lib/task-observer');
const F = require('./task-fixtures');

test('one scan leaves the event loop free while it reads', { timeout: 60000 }, async () => {
  const box = F.sandbox('yield');
  const conv = F.conversation();
  const file = box.transcript(conv);
  // Several chunks of real records: enough reads that a scan has somewhere to yield.
  const block = [];
  for (let i = 0; i < 400; i += 1) block.push(F.user(`request ${i}: ${'detail '.repeat(400)}`));
  for (let i = 0; i < 6; i += 1) F.append(file, ...block);
  assert(fs.statSync(file).size > 6 * 1024 * 1024, 'the transcript spans several chunks');
  F.link(box, { tmux: '5', sessionId: conv, transcriptPath: file });

  const tracker = await createTaskTracker({ file: box.tasksFile, analyze: async () => ({ requests: [], completions: [] }) });
  const observer = createTaskObserver({ tracker, linksDir: box.links, transcriptRoot: box.root, stateFile: box.stateFile });

  // Stand-in for everything else the process has to do: a turn of work queued over and over.
  let turns = 0;
  let running = true;
  const pump = () => { if (running) { turns += 1; setImmediate(pump); } };
  setImmediate(pump);
  await observer.scan();
  running = false;
  assert(turns >= 5, `the loop ran ${turns} time(s) during the scan; a scan that reads synchronously allows almost none`);
  assert.equal(observer.health().scanError, null, 'the scan itself succeeded');
  assert((await tracker.snapshot()).tasks.length > 0, 'and it captured what it read');
  fs.rmSync(path.dirname(box.tasksFile), { recursive: true, force: true });
});
