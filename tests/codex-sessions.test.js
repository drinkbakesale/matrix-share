'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
// The model list comes from Codex's own cache on a real Mac: give the tests a fixed one.
const modelCache = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-models-')), 'models_cache.json');
fs.writeFileSync(modelCache, JSON.stringify({ models: ['gpt-5.6-terra', 'gpt-6-astra', 'gpt-5.6-luna'].map((slug, i) => ({ slug, display_name: slug, visibility: 'list', priority: i })) }));
process.env.MATRIX_CODEX_MODELS_CACHE = modelCache;
const routes = require('../server/lib/codex-session-routes');
const { createCodexSessionLauncher } = require('../server/lib/codex-session-launcher');

const THREAD = '019d01b4-aaf1-7c31-98d1-5c7fb87f9ac4';

function fakeApp() {
  const handlers = {};
  return { post: (p, h) => { handlers[p] = h; }, call: async (p, body, request = {}) => {
    let status = 200; let json;
    await handlers[p]({ body, params: request.params || {}, socket: { remoteAddress: request.ip || '127.0.0.1' }, headers: { host: request.host || '127.0.0.1:7778' } }, {
      status(s) { status = s; return this; }, json(j) { json = j; return this; },
    });
    return { status, json };
  } };
}

test('Codex launcher creates a direct tmux command and tags the provider binding', async () => {
  const calls = [];
  const launcher = createCodexSessionLauncher({ exec: async (bin, args) => {
    calls.push([bin, ...args]);
    return args[0] === 'new-session' ? '44\t%4\n' : '';
  } });
  const result = await launcher.launch({ cwd: '/work', threadId: THREAD, request: null, model: 'gpt-5.6-terra', project: 'matrix' });
  assert.deepEqual(result, { session: '44', pane: '%4', threadId: THREAD });
  assert.deepEqual(calls[0], ['tmux', 'new-session', '-d', '-P', '-F', '#{session_name}\t#{pane_id}', '-c', '/work',
    'codex', '-c', 'check_for_update_on_startup=false', '--enable', 'multi_agent', 'resume', '--include-non-interactive', '--approve-for-me', '-m', 'gpt-5.6-terra', THREAD]);
  assert.deepEqual(calls.slice(1).map(c => c.slice(-2)), [['@matrix_provider', 'codex'], ['@matrix_model', 'gpt-5.6-terra'], ['@matrix_project', 'matrix'], ['@matrix_thread', THREAD], ['@matrix_lane', 'coordinator']]);
});

test('only the named Ruth browser-owner lane enables its Playwright MCP', async () => {
  const calls = [];
  const launcher = createCodexSessionLauncher({ exec: async (bin, args) => {
    calls.push([bin, ...args]);
    return args[0] === 'new-session' ? '45\t%5\n' : '';
  } });
  await launcher.launch({ cwd: '/work', threadId: THREAD, request: null, model: 'gpt-5.6-terra', project: 'project-ruth', lane: 'ruth-browser-owner' });
  assert.ok(calls[0].includes('mcp_servers.playwright-ruth.enabled=true'));
});

test('new Codex session records the exact app-server UUID and queue uses only it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-codex-'));
  const app = fakeApp(); const launched = []; const queued = []; const laneWrites = [];
  const registry = routes.createRegistry(path.join(dir, 'registry.json'));
  routes.mount(app, {
    registry,
    createThread: async ({ cwd, model }) => { assert.equal(cwd, dir); assert.equal(model, 'gpt-5.6-terra'); return { threadId: THREAD, model }; },
    launcher: { launch: async args => { launched.push(args); return { session: '44', pane: '%4', threadId: THREAD }; } },
    queueMessage: async (threadId, message) => queued.push({ threadId, message }),
    writeLane: entry => laneWrites.push(entry),
  });
  const started = await app.call('/api/codex-sessions/new', { cwd: dir, request: 'start lane', project: 'matrix', requestId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.equal(started.json.codexThreadId, THREAD);
  assert.equal(launched[0].threadId, THREAD);
  assert.equal(laneWrites[0].threadId, THREAD);
  const id = started.json.matrixBindingId;
  const relayed = await app.call('/api/codex-sessions/:bindingId/relay', { message: 'next task' }, { params: { bindingId: id } });
  assert.equal(relayed.status, 200);
  assert.match(queued[0].message, /Matrix binding: codex-/);
  assert.deepEqual(queued[1], { threadId: THREAD, message: 'next task' });
  assert.equal((await app.call('/api/codex-sessions/:bindingId/relay', { message: 'x' }, { params: { bindingId: 'codex-00000000-0000-0000-0000-000000000000' } })).status, 400);
  assert.equal((await app.call('/api/codex-sessions/:bindingId/relay', { message: 'x' }, { params: { bindingId: id }, ip: '10.0.0.2' })).status, 200);
  const records = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
  assert.equal(records[id].approval, 'auto_review');
  assert.match(records[id].fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(records[id].initialDispatch.state, 'acknowledged');

  const replay = await app.call('/api/codex-sessions/new', { cwd: dir, request: 'start lane', project: 'matrix', requestId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(launched.length, 1);

  const conflict = await app.call('/api/codex-sessions/new', { cwd: dir, request: 'different request', project: 'matrix', requestId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(conflict.status, 400);
  assert.match(conflict.json.error, /conflicts with an existing/);
  assert.equal(launched.length, 1);
});

test('only models this Codex account offers are accepted, and the first listed is the default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-codex-'));
  const app = fakeApp();
  routes.mount(app, { registry: routes.createRegistry(path.join(dir, 'r.json')), createThread: async ({ model }) => ({ threadId: THREAD, model }), launcher: { launch: async () => ({ session: '1', pane: '%1' }) } });
  const refused = await app.call('/api/codex-sessions/new', { cwd: dir, request: 'work', project: 'p', model: 'made-up', requestId: '33333333-3333-4333-8333-333333333333' });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /gpt-5\.6-terra, gpt-6-astra, gpt-5\.6-luna/, 'names the models that are offered');
});

test('concurrent identical launch requests share one durable launch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-codex-'));
  const app = fakeApp(); let threads = 0; let launches = 0;
  routes.mount(app, {
    registry: routes.createRegistry(path.join(dir, 'r.json')),
    createThread: async ({ model }) => {
      threads += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return { threadId: THREAD, model };
    },
    launcher: { launch: async () => { launches += 1; return { session: '99', pane: '%9', threadId: THREAD }; } },
    writeLane: () => {},
    queueMessage: async () => {},
  });
  const body = { cwd: dir, request: 'race safe', project: 'matrix', requestId: '44444444-4444-4444-8444-444444444444' };
  const [a, b] = await Promise.all([
    app.call('/api/codex-sessions/new', body), app.call('/api/codex-sessions/new', body),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(threads, 1);
  assert.equal(launches, 1);
  assert.equal(a.json.matrixBindingId, b.json.matrixBindingId);
  assert.notEqual(a.json.replayed, b.json.replayed);
});

test('a failed initial Codex dispatch is persisted, recovered once, and never requeued after acknowledgement', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-codex-'));
  const app = fakeApp(); let threads = 0; let launches = 0; let queues = 0;
  let releaseRetry; const retryGate = new Promise(resolve => { releaseRetry = resolve; });
  routes.mount(app, {
    registry: routes.createRegistry(path.join(dir, 'r.json')),
    createThread: async ({ model }) => { threads += 1; return { threadId: THREAD, model }; },
    launcher: { launch: async () => { launches += 1; return { session: '77', pane: '%7', threadId: THREAD }; } },
    writeLane: () => {},
    queueMessage: async () => {
      queues += 1;
      if (queues === 1) throw new Error('queue temporarily unavailable');
      if (queues === 2) await retryGate;
      else assert.fail(`unexpected duplicate initial queue ${queues}`);
    },
  });
  const body = { cwd: dir, request: 'recover this exact task', project: 'matrix', requestId: '55555555-5555-4555-8555-555555555555' };
  const failed = await app.call('/api/codex-sessions/new', body);
  assert.equal(failed.status, 400);
  assert.match(failed.json.error, /temporarily unavailable/);
  assert.equal(threads, 1);
  assert.equal(launches, 1);
  const persisted = () => Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'r.json'), 'utf8')))[0];
  assert.equal(persisted().initialDispatch.state, 'failed');
  assert.equal(persisted().initialDispatch.attempts, 1);

  const firstRetry = app.call('/api/codex-sessions/new', body);
  const secondRetry = app.call('/api/codex-sessions/new', body);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queues, 2, 'concurrent retry shares one initial queue dispatch');
  releaseRetry();
  const [a, b] = await Promise.all([firstRetry, secondRetry]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.json.status, 'recovered');
  assert.equal(b.json.status, 'recovered');
  assert.equal(threads, 1);
  assert.equal(launches, 1);
  assert.equal(persisted().initialDispatch.state, 'acknowledged');
  assert.equal(persisted().initialDispatch.attempts, 2);

  const acknowledged = await app.call('/api/codex-sessions/new', body);
  assert.equal(acknowledged.status, 200);
  assert.equal(acknowledged.json.status, 'acknowledged');
  assert.equal(queues, 2, 'an acknowledged initial task is never dispatched again');

  const legacy = JSON.parse(fs.readFileSync(path.join(dir, 'r.json'), 'utf8'));
  delete legacy[acknowledged.json.bindingId].initialDispatch;
  fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify(legacy));
  const legacyReplay = await app.call('/api/codex-sessions/new', body);
  assert.equal(legacyReplay.status, 200);
  assert.equal(legacyReplay.json.status, 'acknowledged');
  assert.equal(queues, 2, 'pre-state bindings are conservatively never redelivered');
});

test('a Codex session can start with no request and sends nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-codex-'));
  const app = fakeApp();
  const queued = [];
  routes.mount(app, { registry: routes.createRegistry(path.join(dir, 'r.json')), createThread: async ({ model }) => ({ threadId: THREAD, model }),
    launcher: { launch: async () => ({ session: '5', pane: '%5', threadId: THREAD }) }, queueMessage: async (...a) => { queued.push(a); }, writeLane: () => {} });
  const res = await app.call('/api/codex-sessions/new', { cwd: dir, project: 'p', requestId: '44444444-4444-4444-8444-444444444444' });
  assert.equal(res.status, 200);
  assert.equal(res.json.model, 'gpt-5.6-terra', 'defaults to the first model Codex lists');
  assert.equal(queued.length, 0);
});

test('with no model list at all the route says what to do', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-codex-'));
  const app = fakeApp();
  routes.mount(app, { registry: routes.createRegistry(path.join(dir, 'r.json')), models: () => [], createThread: async () => { throw new Error('unreachable'); }, launcher: {} });
  const res = await app.call('/api/codex-sessions/new', { cwd: dir, project: 'p', requestId: '55555555-5555-4555-8555-555555555555' });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /codex login/);
});
