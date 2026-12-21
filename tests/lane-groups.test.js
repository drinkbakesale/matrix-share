'use strict';
// Lanes nest under their coordinator without ever leaving the session list.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { annotate, upsertCodexLane } = require('../server/lib/lane-groups');

function registryFile(value) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-groups-'));
  const file = path.join(dir, 'lane-registry.json');
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

const lane = (role, run, tmux, extra = {}) => ({ role, run, tmux_session: tmux, status: 'active', wps: [], ...extra });
const REGISTRY = {
  '/p': {
    coord: lane('coordinator', 'r1', 'b--coord'),
    a: lane('builder', 'r1', 'b--a', { wps: ['WP-01'], wave: 1 }),
    b: lane('builder', 'r1', 'b--b', { wps: ['WP-02'], wave: 1, status: 'waiting' }),
    done: lane('builder', 'r1', 'b--done', { wps: ['WP-03'], wave: 1, status: 'done' }),
    other: lane('builder', 'r2', 'x--other', { wps: ['WP-09'] }),
  },
};
const live = (...names) => names.map(name => ({ name }));

test('lanes are linked to their coordinator and stay in the list', () => {
  const out = annotate(live('b--coord', 'b--a', 'b--b', 'plain'), { registryPath: registryFile(REGISTRY) });
  assert.deepEqual(out.map(s => s.name), ['b--coord', 'b--a', 'b--b', 'plain']);
  const [coord, a, b, plain] = out;
  assert.equal(coord.laneGroup.total, 3);
  assert.deepEqual(coord.laneGroup.lanes, ['b--a', 'b--b']);
  assert.deepEqual(coord.laneGroup.offline.map(l => l.id), ['done']);
  assert.equal(a.laneParent, 'b--coord');
  assert.deepEqual(a.lane, { id: 'a', wps: ['WP-01'], status: 'active', wave: 1 });
  assert.equal(b.lane.status, 'waiting');
  assert.equal(plain.laneParent, undefined);
});

test('a lane of another run is not grouped', () => {
  const [coord, other] = annotate(live('b--coord', 'x--other'), { registryPath: registryFile(REGISTRY) });
  assert.equal(other.laneParent, undefined);
  assert.ok(!coord.laneGroup.lanes.includes('x--other'));
});

test('without a live coordinator its lanes remain ordinary rows', () => {
  const out = annotate(live('b--a', 'b--b'), { registryPath: registryFile(REGISTRY) });
  assert.ok(out.every(s => s.laneParent === undefined));
});

test('a Matrix-native registry nests Codex lanes without replacing the Claude registry', () => {
  const claude = registryFile(REGISTRY);
  const codex = registryFile({ runs: { 'matrix-run': {
    architect: { provider: 'codex', role: 'coordinator', run: 'matrix-run', tmux_session: 'codex--architect', threadId: 'thread-a', status: 'active', wps: [] },
    terra: { provider: 'codex', role: 'builder', run: 'matrix-run', tmux_session: 'codex--terra', threadId: 'thread-b', status: 'working', wps: ['WP-01'], wave: 1 },
  } } });
  const rows = live('b--coord', 'b--a', 'codex--architect', 'codex--terra');
  rows[2] = { ...rows[2], provider: 'codex', codexThreadId: 'thread-a' };
  rows[3] = { ...rows[3], provider: 'codex', codexThreadId: 'thread-b' };
  const merged = annotate(rows, {
    registryPaths: [claude, codex],
  });
  const architect = merged.find(s => s.name === 'codex--architect');
  const terra = merged.find(s => s.name === 'codex--terra');
  assert.equal(merged.find(s => s.name === 'b--coord').laneGroup.total, 3);
  assert.equal(architect.laneGroup.total, 1);
  assert.deepEqual(architect.laneGroup.lanes, ['codex--terra']);
  assert.equal(terra.laneParent, 'codex--architect');
  assert.equal(terra.lane.status, 'working');
});

test('Codex launch metadata can be written in the provider-neutral lane schema', () => {
  const file = registryFile({ version: 1, runs: {} });
  upsertCodexLane({ run: 'r-codex', id: 'astra', role: 'coordinator', tmuxSession: 'codex--astra', threadId: 'thread-a' }, { file });
  upsertCodexLane({ run: 'r-codex', id: 'terra', role: 'lane', tmuxSession: 'codex--terra', threadId: 'thread-b', wps: ['WP-07'], status: 'working', wave: 2 }, { file });
  const [astra, terra] = annotate([
    { name: 'codex--astra', provider: 'codex', codexThreadId: 'thread-a' },
    { name: 'codex--terra', provider: 'codex', codexThreadId: 'thread-b' },
  ], { registryPath: file });
  assert.equal(astra.laneGroup.total, 1);
  assert.deepEqual(astra.laneGroup.lanes, ['codex--terra']);
  assert.deepEqual(terra.lane, { id: 'terra', wps: ['WP-07'], status: 'working', wave: 2 });
});

test('a reused tmux number cannot attach an unrelated session to a Codex lane group', () => {
  const file = registryFile({ runs: { r: {
    parent: { provider: 'codex', role: 'coordinator', run: 'r', tmux_session: '9', threadId: 'thread-parent' },
    child: { provider: 'codex', role: 'builder', run: 'r', tmux_session: '10', threadId: 'thread-child' },
  } } });
  const out = annotate([
    { name: '9', provider: 'codex', codexThreadId: 'thread-parent' },
    { name: '10', provider: 'claude', codexThreadId: null },
  ], { registryPath: file });
  assert.equal(out[0].laneGroup.total, 1);
  assert.deepEqual(out[0].laneGroup.lanes, []);
  assert.equal(out[1].laneParent, undefined);
});

test('no registry changes nothing', () => {
  const out = annotate(live('one'), { registryPath: path.join(os.tmpdir(), 'no-such-registry.json') });
  assert.deepEqual(out, [{ name: 'one' }]);
});

test('a malformed registry is reported, and no row is lost', () => {
  const original = console.error;
  console.error = () => {};
  try {
    const out = annotate(live('one', 'two'), { registryPath: registryFile('{broken') });
    assert.equal(out.length, 2);
    assert.match(out[0].laneRegistryError, /malformed/);
    assert.equal(out[0].laneParent, undefined);
  } finally {
    console.error = original;
  }
});

test('annotating does not change the objects it was given', () => {
  const input = live('b--coord', 'b--a');
  annotate(input, { registryPath: registryFile(REGISTRY) });
  assert.deepEqual(input, live('b--coord', 'b--a'));
});
