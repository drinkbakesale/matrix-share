'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const {
  parseBuildInbox,
  runBuildInbox,
  buildInboxErrorStatus,
  buildInboxErrorResponse,
  originThreadForTask,
  MAX_ITEMS_PER_GROUP,
} = require('../server/lib/build-inbox');

const ARGS = Object.freeze(['inbox', '--json']);

const sample = {
  problems: [{ key: 'watchdog:missing', kind: 'watchdog off', message: 'x' }],
  needs_you: [{ task_id: 't-1', repo: 'voc-miner', state: 'BLOCKED', updated: '31m ago', reason: 'infrastructure_failure', detail: 'long' }],
  running: [{ task_id: 't-2', repo: 'matrix', state: 'BUILDING', updated: 'just now' }],
  finished: [{ task_id: 't-3', repo: 'angles-to-ads', state: 'CANCELLED', updated: '2h ago', report: '/secret/path' }],
};

test('parses the three inbox groups into the compact summary', () => {
  const r = parseBuildInbox(JSON.stringify(sample));
  assert.deepEqual(r.needsYou, [{ taskId: 't-1', project: 'voc-miner', updated: '31m ago', reason: 'infrastructure_failure', state: 'BLOCKED' }]);
  assert.deepEqual(r.running, [{ taskId: 't-2', project: 'matrix', updated: 'just now', stage: 'BUILDING' }]);
  assert.deepEqual(r.finished, [{ taskId: 't-3', project: 'angles-to-ads', updated: '2h ago', result: 'CANCELLED',
    outcome: { quality: 'unverified', delivery: 'none', disposition: 'cancelled' }, resultSummary: '' }]);
  assert.deepEqual(r.counts, { needsYou: 1, running: 1, finished: 1 });
});

test('preserves truthful verified and owner-accepted outcomes', () => {
  const r = parseBuildInbox(JSON.stringify({ needs_you: [], running: [], finished: [
    { task_id: 't-1', repo: 'matrix', state: 'ACCEPTED', result_summary: 'Owner accepted; verification incomplete',
      outcome: { quality: 'exception', delivery: 'candidate', disposition: 'active' } },
    { task_id: 't-2', repo: 'matrix', state: 'ACCEPTED', outcome: { quality: 'verified', delivery: 'observed', disposition: 'active' } },
  ] }));
  assert.equal(r.finished[0].outcome.quality, 'exception');
  assert.equal(r.finished[1].outcome.delivery, 'observed');
});

test('legacy accepted or stale outcome data fails closed as unverified', () => {
  const r = parseBuildInbox(JSON.stringify({ needs_you: [], running: [], finished: [
    { task_id: 't-1', repo: 'matrix', state: 'ACCEPTED' },
    { task_id: 't-2', repo: 'matrix', state: 'DONE', outcome: { quality: 'verified', delivery: 'bogus', disposition: 'bogus' } },
  ] }));
  assert.deepEqual(r.finished[0].outcome, { quality: 'unverified', delivery: 'none', disposition: 'active' });
  assert.deepEqual(r.finished[1].outcome, { quality: 'verified', delivery: 'none', disposition: 'active' });
  assert.match(r.finished[0].resultSummary, /unverified/);
});

test('preserves controller integration state and bounded error detail', () => {
  const r = parseBuildInbox(JSON.stringify({ needs_you: [], running: [], finished: [
    { task_id: 't-1', repo: 'matrix', state: 'ACCEPTED', outcome: {
      quality: 'unverified', delivery: 'candidate', disposition: 'active',
      integration: { state: 'FAILED', detail: 'destination CAS rejected', error_class: 'integration_failed' },
    } },
  ] }));
  assert.deepEqual(r.finished[0].outcome.integration, {
    state: 'FAILED', detail: 'destination CAS rejected', errorClass: 'integration_failed',
  });
});

test('includes only a valid exact Codex origin thread for a task', () => {
  const thread = '01a2325b-6444-7970-a77b-e995eba6a115';
  const r = parseBuildInbox(JSON.stringify(sample), { originForTask: taskId => taskId === 't-2' ? thread : null });
  assert.equal(r.running[0].codexThreadId, thread);
  assert.equal(r.needsYou[0].codexThreadId, undefined);
  assert.throws(() => parseBuildInbox(JSON.stringify(sample), { originForTask: null }), e => e.code === 'malformed_output');
});

test('origin lookup is task-id constrained and fails closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-build-origin-'));
  const task = 't-20261201-e85b7673';
  const thread = '01a2325b-6444-7970-a77b-e995eba6a115';
  fs.mkdirSync(path.join(root, task));
  fs.writeFileSync(path.join(root, task, 'origin.json'), JSON.stringify({ codex_thread_id: thread }));
  assert.equal(originThreadForTask(task, { tasksRoot: root }), thread);
  assert.equal(originThreadForTask('../' + task, { tasksRoot: root }), null);
  fs.writeFileSync(path.join(root, task, 'origin.json'), JSON.stringify({ codex_thread_id: 'not-a-thread' }));
  assert.equal(originThreadForTask(task, { tasksRoot: root }), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects malformed output', () => {
  for (const bad of ['not json', '[]', 'null', '{"needs_you":[],"running":[]}', '{"needs_you":[1],"running":[],"finished":[]}',
    '{"needs_you":[{"repo":"x"}],"running":[],"finished":[]}']) {
    assert.throws(() => parseBuildInbox(bad), e => e.code === 'malformed_output', bad);
  }
});

test('bounds item counts and field lengths, keeps markup as inert text', () => {
  const many = Array.from({ length: MAX_ITEMS_PER_GROUP + 5 }, (_, i) => ({ task_id: `t-${i}`, repo: '<img src=x onerror=alert(1)>', state: 'x'.repeat(500) }));
  const r = parseBuildInbox(JSON.stringify({ needs_you: [], running: many, finished: [] }));
  assert.equal(r.running.length, MAX_ITEMS_PER_GROUP);
  assert.equal(r.counts.running, MAX_ITEMS_PER_GROUP + 5);
  assert.ok(r.running[0].stage.length <= 160);
  assert.equal(r.running[0].project, '<img src=x onerror=alert(1)>');
});

test('control characters in controller fields become spaces', () => {
  const nul = String.fromCharCode(0);
  const esc = String.fromCharCode(27);
  const r = parseBuildInbox(JSON.stringify({ needs_you: [], running: [{ task_id: 't-9', repo: `vo${nul}c${esc}[31m`, state: 'BUILDING' }], finished: [] }));
  assert.equal(r.running[0].project, 'vo c [31m');
});

function fakeBinary(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-buildctl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'buildctl');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

test('runs the binary with the fixed argument array', async (t) => {
  const bin = fakeBinary(t, `[ "$1" = inbox ] && [ "$2" = --json ] && [ $# -eq 2 ] || exit 9\ncat <<'EOF'\n${JSON.stringify(sample)}\nEOF`);
  const r = await runBuildInbox({ binary: bin, args: ARGS, execFile });
  assert.equal(r.running[0].taskId, 't-2');
});

test('rejects entries with no usable project identity', () => {
  const nul = String.fromCharCode(0);
  const cases = [
    { task_id: 't-1', state: 'BUILDING' },             // no repo/project at all
    { task_id: 't-1', repo: '', state: 'BUILDING' },    // empty string
    { task_id: 't-1', repo: '   ', state: 'BUILDING' }, // whitespace only
    { task_id: 't-1', repo: nul, state: 'BUILDING' },   // control characters only
    { task_id: 't-1', repo: {}, state: 'BUILDING' },    // unusable type
  ];
  for (const entry of cases) {
    assert.throws(
      () => parseBuildInbox(JSON.stringify({ needs_you: [entry], running: [], finished: [] })),
      e => e.code === 'malformed_output',
      JSON.stringify(entry));
  }
  // repo wins when usable; the alternative project key covers an empty repo.
  const ok = parseBuildInbox(JSON.stringify({
    needs_you: [],
    running: [
      { task_id: 't-8', repo: 'matrix', project: 'ignored', state: 'BUILDING' },
      { task_id: 't-9', repo: '', project: 'voc-miner', state: 'BUILDING' },
    ],
    finished: [],
  }));
  assert.deepEqual(ok.running.map(r => r.project), ['matrix', 'voc-miner']);
});

test('invalid entries past the display cap are still rejected', () => {
  const valid = i => ({ task_id: `t-${i}`, repo: 'matrix', state: 'BUILDING' });
  for (const broken of [{ task_id: 't-bad', state: 'BUILDING' }, { repo: 'matrix', state: 'BUILDING' }, 'not-an-object']) {
    const many = Array.from({ length: MAX_ITEMS_PER_GROUP + 10 }, (_, i) => valid(i));
    many[MAX_ITEMS_PER_GROUP + 5] = broken; // beyond the 50-item display cap
    assert.throws(
      () => parseBuildInbox(JSON.stringify({ needs_you: [], running: many, finished: [] })),
      e => e.code === 'malformed_output',
      JSON.stringify(broken));
  }
  // A well-formed oversized group still parses and reports the untruncated total.
  const all = Array.from({ length: MAX_ITEMS_PER_GROUP + 10 }, (_, i) => valid(i));
  const r = parseBuildInbox(JSON.stringify({ needs_you: [], running: all, finished: [] }));
  assert.equal(r.running.length, MAX_ITEMS_PER_GROUP);
  assert.equal(r.counts.running, MAX_ITEMS_PER_GROUP + 10);
  assert.ok(r.running.every(item => item.project === 'matrix' && item.taskId));
});

test('malformed output reaches the client as a safe structured error', () => {
  let thrown;
  try {
    parseBuildInbox(JSON.stringify({ needs_you: [{ task_id: 't-1', state: 'BLOCKED' }], running: [], finished: [] }));
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown.code, 'malformed_output');
  const { status, body } = buildInboxErrorResponse(thrown);
  assert.equal(status, 502);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'malformed_output');
  assert.match(body.message, /not a valid summary/);

  // An unexpected non-inbox error must not leak its message to the client.
  const opaque = buildInboxErrorResponse(new Error('ENOENT /Users/secret/path'));
  assert.deepEqual(opaque, { status: 502, body: { ok: false, error: 'failed', message: 'Build inbox unavailable' } });
});

test('the endpoint builds its failure response from the shared helper', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server/server.js'), 'utf8');
  const handler = server.slice(server.indexOf("app.get('/api/build-inbox'"));
  const body = handler.slice(0, handler.indexOf('\n});'));
  assert.match(body, /buildInboxErrorResponse\(err\)/);
  assert.doesNotMatch(body, /ok:\s*false/, 'the endpoint must not hand-roll its own error body');
});

test('maps failures to structured errors', async (t) => {
  const cases = [
    [{ binary: 'buildctl' }, 'not_configured', 503],
    [{ binary: '/nonexistent/buildctl' }, 'unavailable', 503],
    [{ binary: fakeBinary(t, 'exit 3') }, 'failed', 502],
    [{ binary: fakeBinary(t, 'echo not-json') }, 'malformed_output', 502],
    [{ binary: fakeBinary(t, 'exec sleep 5'), timeoutMs: 200 }, 'timeout', 504],
    [{ binary: fakeBinary(t, 'head -c 5000 /dev/zero | tr "\\0" a'), maxBuffer: 1024 }, 'output_too_large', 502],
  ];
  for (const [opts, code, status] of cases) {
    await assert.rejects(runBuildInbox({ args: ARGS, execFile, ...opts }), err => {
      assert.equal(err.code, code, JSON.stringify(opts));
      assert.equal(buildInboxErrorStatus(err), status);
      return true;
    });
  }
});
