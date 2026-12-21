'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const { readFile } = require('./client-sources');

function load() {
  const context = vm.createContext({ JSON, encodeURIComponent, Promise });
  context.window = context;
  vm.runInContext(readFile('matrix-provider.js'), context);
  return context.MatrixProvider;
}

test('Codex has an explicit native-queue capability boundary', () => {
  const provider = load();
  assert.deepEqual({ ...provider.capabilities({ provider: 'codex' }) }, {
    terminalInput: false, attachments: false, quickActions: false, claudeControls: false, browserControls: false,
  });
  assert.equal(provider.unsupported('/clear'), 'Claude slash commands are not available for Codex sessions in Matrix.');
  assert.equal(provider.unsupported('/Users/someuser/Projects/matrix fix this'), '');
  assert.equal(provider.unsupported('implement this'), '');
  assert.equal(provider.status({ provider: 'codex', model: 'gpt-5.6-terra', lane: 'coordinator' }), 'Codex · Terra · coordinator');
  assert.equal(provider.status({ provider: 'codex', model: 'gpt-5.6-terra', lane: { id: 'WP-07' } }), 'Codex · Terra · WP-07');
});

test('a Codex message uses the binding relay and never asks for terminal input', async () => {
  const provider = load();
  let call;
  const result = await provider.relay({ provider: 'codex', matrixBindingId: 'binding-42' }, 'ship it', async (url, options) => {
    call = { url, options };
    return { ok: true, json: async () => ({ ok: true, queued: true }) };
  });
  assert.equal(call.url, '/api/codex-sessions/binding-42/relay');
  assert.equal(call.options.method, 'POST');
  assert.deepEqual(JSON.parse(call.options.body), { message: 'ship it' });
  assert.deepEqual({ ...result }, { ok: true, queued: true });
});

test('a slash command is rejected before any Codex relay request', async () => {
  const provider = load();
  let called = false;
  await assert.rejects(() => provider.relay({ provider: 'codex', matrixBindingId: 'binding-42' }, '/clear', async () => {
    called = true;
  }), /slash commands/);
  assert.equal(called, false);
});

test('an unverified Codex row cannot fall back to terminal input', async () => {
  const provider = load();
  let called = false;
  await assert.rejects(() => provider.relay({ provider: 'codex', matrixBindingId: null }, 'continue', async () => {
    called = true;
  }), /verified Matrix binding/);
  assert.equal(called, false);
});
