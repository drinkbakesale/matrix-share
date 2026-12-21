'use strict';
// Storage-failure and API cases for tests/task-acceptance.cjs, against the production tracker,
// observer and routes.

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const express = require('express');
const { createTaskTracker } = require('../server/lib/task-tracker');
const routes = require('../server/lib/task-routes');
const F = require('./task-fixtures');
const { build, cycle } = require('./task-collector-cases');

const ev = (id, role, text, conversationId = 'conv-a', projectId = 'alpha') => ({ id, role, conversationId, projectId, text, at: Date.now() });

// A tracker with one awaiting-confirmation large task, one open task and one done task.
async function seeded(file, fsImpl) {
  const ids = {};
  const tracker = await createTaskTracker({ file, fsImpl, analyze: async e => {
    if (e.id === 'u1') return { requests: [{ title: 'Build the uploader', size: 'large' }] };
    if (e.id === 'u2') return { requests: [{ title: 'Rename a label', size: 'small' }] };
    if (e.id === 'u3') return { requests: [{ title: 'Fix spacing', size: 'small' }] };
    if (e.id === 'a1') return { requests: [], completions: [ids.big] };
    if (e.id === 'a2') return { requests: [], completions: [ids.label] };
    return { requests: [], completions: [] };
  } });
  await tracker.ingest(ev('u1', 'user', 'Build the uploader'));
  ids.big = (await tracker.snapshot()).tasks[0].id;
  await tracker.ingest(ev('a1', 'assistant', 'The uploader is built.'));
  await tracker.ingest(ev('u2', 'user', 'Rename a label', 'conv-b'));
  ids.label = (await tracker.snapshot()).tasks.find(t => t.title === 'Rename a label').id;
  await tracker.ingest(ev('a2', 'assistant', 'Renamed.', 'conv-b'));
  await tracker.ingest(ev('u3', 'user', 'Fix spacing', 'conv-c', 'beta'));
  ids.spacing = (await tracker.snapshot()).tasks.find(t => t.title === 'Fix spacing').id;
  return { tracker, ids };
}

async function storageFailures() {
  const box = F.sandbox('store');
  let failRename = false;
  const fsImpl = F.faultyFs({ failRename: () => failRename });
  const { tracker, ids } = await seeded(box.tasksFile, fsImpl);
  const committed = fs.readFileSync(box.tasksFile, 'utf8');
  const big = (await tracker.snapshot()).tasks.find(t => t.id === ids.big);
  assert.equal(big.status, 'awaiting_confirmation');

  // A failed write is not a successful confirmation, on disk or in memory.
  failRename = true;
  await assert.rejects(tracker.confirm({ taskId: ids.big, accepted: true, revision: big.revision }), /could not be saved/);
  assert.equal(fs.readFileSync(box.tasksFile, 'utf8'), committed, 'file unchanged');
  assert.equal((await tracker.snapshot()).tasks.find(t => t.id === ids.big).status, 'awaiting_confirmation', 'memory unchanged');
  failRename = false;
  const restarted = await createTaskTracker({ file: box.tasksFile, analyze: async () => ({ requests: [] }) });
  assert.equal((await restarted.snapshot()).tasks.length, 3, 'restart keeps committed tasks');

  // Capture failure: the observer's cursor does not move, and the next scan captures once.
  const box2 = F.sandbox('store2');
  const A = F.conversation();
  F.append(box2.transcript(A), F.user('A request during a disk problem'));
  F.link(box2, { tmux: '5', sessionId: A, transcriptPath: box2.transcript(A) });
  let failTasks = true;
  const fs2 = F.faultyFs({ failRename: to => failTasks && to === box2.tasksFile });
  const an = F.scriptedAnalyzer();
  const sys = await build(box2, an.analyze, { fsImpl: fs2 });
  await cycle(sys);
  assert(!fs.existsSync(box2.stateFile), 'no cursor saved before capture succeeded');
  assert.match(String(sys.observer.health().error), /could not be saved/, 'health shows the failure');
  failTasks = false;
  await cycle(sys);
  assert.equal((await sys.tracker.snapshot()).tasks.length, 1);
  assert.equal(an.calls.length, 1);
  assert.equal(sys.observer.health().error, null, 'health recovers');

  // A1-3: the write itself failing (not only the rename) changes nothing either.
  const box3 = F.sandbox('store3');
  let failTaskWrite = false;
  const fs3 = F.faultyFs({ failWrite: f => failTaskWrite && path.basename(f).startsWith('.tasks.json') });
  const s3 = await seeded(box3.tasksFile, fs3);
  const before3 = fs.readFileSync(box3.tasksFile, 'utf8');
  const big3 = (await s3.tracker.snapshot()).tasks.find(t => t.id === s3.ids.big);
  failTaskWrite = true;
  await assert.rejects(s3.tracker.confirm({ taskId: big3.id, accepted: true, revision: big3.revision }), /could not be saved/);
  assert.equal(fs.readFileSync(box3.tasksFile, 'utf8'), before3);
  assert.equal((await s3.tracker.snapshot()).tasks.find(t => t.id === big3.id).status, 'awaiting_confirmation');
  assert(!fs.readdirSync(path.dirname(box3.tasksFile)).some(n => n.endsWith('.tmp')), 'no temporary left behind');
  failTaskWrite = false;

  // A1-3: capture succeeds but saving the observer's cursor fails (rename, then write). The
  // failure is visible, no cursor is committed, and a restart re-reads losslessly without
  // creating or interpreting anything twice.
  for (const fault of ['rename', 'write']) {
    const box4 = F.sandbox(`cursor-${fault}`);
    const C4 = F.conversation();
    F.append(box4.transcript(C4), F.user('First request'), F.user('Second request'));
    F.link(box4, { tmux: '5', sessionId: C4, transcriptPath: box4.transcript(C4) });
    const fs4 = fault === 'rename'
      ? F.faultyFs({ failRename: to => to === box4.stateFile })
      : F.faultyFs({ failWrite: f => path.basename(f).startsWith('.observer.json') });
    const an4 = F.scriptedAnalyzer();
    const sys4 = await build(box4, an4.analyze, { fsImpl: fs4 });
    await cycle(sys4);
    const ids4 = (await sys4.tracker.snapshot()).tasks.map(t => t.id).sort();
    assert.equal(ids4.length, 2, `${fault}: tasks were captured durably`);
    assert.match(String(sys4.observer.health().error), /could not be saved/, `${fault}: failure visible`);
    assert(!fs.existsSync(box4.stateFile), `${fault}: no cursor committed`);
    const restarted4 = await build(box4, an4.analyze);
    await cycle(restarted4);
    assert.deepEqual((await restarted4.tracker.snapshot()).tasks.map(t => t.id).sort(), ids4, `${fault}: same tasks after re-reading`);
    assert.equal(an4.calls.length, 2, `${fault}: nothing interpreted twice`);
    assert.equal(restarted4.observer.health().error, null);
    assert(fs.existsSync(box4.stateFile), `${fault}: cursor saved once storage works`);
  }

  // Corrupt or unsupported storage is reported, never replaced with an empty list.
  for (const bad of ['{"version":1,"tasks":', JSON.stringify({ version: 99, tasks: {} })]) {
    const file = path.join(box.dir, `bad-${bad.length}.json`);
    fs.writeFileSync(file, bad);
    const t = await createTaskTracker({ file, analyze: async () => ({ requests: [] }) });
    await assert.rejects(t.snapshot(), err => err.code === 'unavailable');
    await assert.rejects(t.ingest(ev('x', 'user', 'anything')), err => err.code === 'unavailable');
    assert.equal(fs.readFileSync(file, 'utf8'), bad, 'unusable storage left untouched');
    const res = await request(await serve({ tracker: t }), 'GET', '/api/tasks');
    assert.equal(res.status, 503);
    assert.equal(res.body.unavailable, true);
  }

  // Tasks of a conversation whose session is gone stay listed.
  const app = await serve({ tracker: restarted, observer: { sessions: () => [], health: () => ({}) } });
  const res = await request(app, 'GET', '/api/tasks');
  assert.equal(res.body.tasks.length, 3);
  assert(res.body.sessions.every(s => s.active === false), 'ended sessions are offered, marked inactive');
  return 'failed rename and failed write left file+memory unchanged; observer cursor waited for capture; cursor-save failure (rename and write) after capture visible, uncommitted, recovered on restart without duplicates; corrupt and unsupported files untouched with 503; ended-session tasks listed';
}

// An HTTP server with the production routes; returns its base URL.
async function serve({ tracker, observer = null, live = [] }) {
  const app = express();
  routes.mount(app, { ready: Promise.resolve({ tracker, observer }), liveSessions: async () => live });
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  server.unref();
  return `http://127.0.0.1:${server.address().port}`;
}

async function request(base, method, url, { body, headers = {} } = {}) {
  const res = await fetch(base + url, { method, headers, body });
  let parsed = null;
  try { parsed = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, body: parsed };
}

async function apiSecurity() {
  const box = F.sandbox('api');
  const { tracker, ids } = await seeded(box.tasksFile);
  const observer = { sessions: () => [
    { conversationId: 'conv-a', projectId: 'alpha', title: 'Uploader', tmuxSession: '5' },
    { conversationId: 'conv-b', projectId: 'alpha', title: 'Labels', tmuxSession: '6' },
  ], health: () => ({ conversations: 2 }) };
  const base = await serve({ tracker, observer, live: ['5'] });
  const origin = base;
  const json = (body, extra = {}) => ({ body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: origin, ...extra } });

  let res = await request(base, 'GET', '/api/tasks');
  assert.equal(res.status, 200);
  assert.equal(res.body.tasks.length, 3);
  assert.deepEqual(res.body.projects, ['alpha', 'beta']);
  const sess = Object.fromEntries(res.body.sessions.map(s => [s.conversationId, s]));
  assert.equal(sess['conv-a'].active, true);
  assert.equal(sess['conv-b'].active, false, 'tmux 6 is not live');
  assert.equal(sess['conv-c'].active, false, 'a conversation known only from its tasks is listed as ended');
  res = await request(base, 'GET', '/api/tasks?project=alpha');
  assert.deepEqual(res.body.tasks.map(t => t.conversationId).sort(), ['conv-a', 'conv-b']);
  res = await request(base, 'GET', '/api/tasks?conversation=conv-c');
  assert.deepEqual(res.body.tasks.map(t => t.title), ['Fix spacing']);

  const big = () => request(base, 'GET', '/api/tasks').then(r => r.body.tasks.find(t => t.id === ids.big));
  const rev = (await big()).revision;
  const before = fs.readFileSync(box.tasksFile, 'utf8');
  const refused = [
    ['foreign Origin', 403, json({ taskId: ids.big, accepted: true, revision: rev }, { Origin: 'http://evil.example' })],
    ['no Origin', 403, { body: JSON.stringify({ taskId: ids.big, accepted: true, revision: rev }), headers: { 'Content-Type': 'application/json' } }],
    ['cross-site fetch', 403, json({ taskId: ids.big, accepted: true, revision: rev }, { 'Sec-Fetch-Site': 'cross-site' })],
    ['same host, other scheme (L1-1)', 403, json({ taskId: ids.big, accepted: true, revision: rev }, { Origin: origin.replace('http://', 'https://') })],
    ['same host, other port', 403, json({ taskId: ids.big, accepted: true, revision: rev }, { Origin: origin.replace(/:(\d+)$/, (m, p) => `:${Number(p) + 1}`) })],
    ['not JSON', 415, { body: `taskId=${ids.big}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin } }],
    ['malformed JSON', 400, { body: '{"taskId":', headers: { 'Content-Type': 'application/json', Origin: origin } }],
    ['too large', 413, json({ taskId: ids.big, accepted: true, revision: rev, pad: 'x'.repeat(4000) })],
    ['assigns a project', 400, json({ taskId: ids.big, accepted: true, revision: rev, projectId: 'beta' })],
    ['sets a status', 400, json({ taskId: ids.big, accepted: true, revision: rev, status: 'done' })],
    ['accepted not boolean', 400, json({ taskId: ids.big, accepted: 'yes', revision: rev })],
    ['stale revision', 409, json({ taskId: ids.big, accepted: true, revision: rev - 1 })],
    ['unknown task', 409, json({ taskId: 't_nope', accepted: true, revision: 1 })],
    ['open task marked done', 409, json({ taskId: ids.spacing, accepted: true, revision: 1 })],
  ];
  for (const [label, status, opts] of refused) {
    res = await request(base, 'POST', '/api/tasks/confirm', opts);
    assert.equal(res.status, status, `${label}: expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(res.body && res.body.ok, false, `${label} answers JSON`);
  }
  assert.equal(fs.readFileSync(box.tasksFile, 'utf8'), before, 'refused requests changed nothing');
  // Behind a proxy on this Mac that terminated HTTPS, the https origin is the page's own: the
  // origin check passes (this stale revision then fails on its own merits).
  res = await request(base, 'POST', '/api/tasks/confirm', json({ taskId: ids.big, accepted: true, revision: rev - 1 }, { Origin: origin.replace('http://', 'https://'), 'X-Forwarded-Proto': 'https' }));
  assert.equal(res.status, 409, 'forwarded https from this Mac passes the origin check');
  assert.equal((await big()).status, 'awaiting_confirmation');

  res = await request(base, 'POST', '/api/tasks/confirm', json({ taskId: ids.big, accepted: false, revision: rev }));
  assert.equal(res.status, 200);
  assert.equal(res.body.task.status, 'open', 'Not yet reopens');
  res = await request(base, 'POST', '/api/tasks/confirm', json({ taskId: ids.big, accepted: true, revision: rev + 1 }));
  assert.equal(res.status, 409, 'an open task cannot be confirmed done from the browser');
  return `GET filters by project/conversation, marks live/ended sessions; ${refused.length} refused confirmations left storage unchanged; Not yet reopened; done only via awaiting revision`;
}

module.exports = { storageFailures, apiSecurity, serve, request, seeded };
