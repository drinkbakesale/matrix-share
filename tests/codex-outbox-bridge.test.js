'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCodexOutboxBridge } = require('../server/lib/codex-outbox-bridge');

const parent = { bindingId: 'codex-11111111-1111-4111-8111-111111111111', provider: 'codex', threadId: '11111111-1111-4111-8111-111111111111', run: 'codex-11111111-1111-4111-8111-111111111111', project: 'project-ruth' };
const childId = 'codex-22222222-2222-4222-8222-222222222222';
const childThread = '22222222-2222-4222-8222-222222222222';
let serial = 0;
function id(n = ++serial) { return `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`; }
function root(name = 'matrix-codex-outbox-') { const cwd = fs.mkdtempSync(path.join(os.tmpdir(), name)); fs.mkdirSync(path.join(cwd, '.matrix', 'codex-outbox'), { recursive: true }); return cwd; }
function outbox(cwd) { return path.join(cwd, '.matrix', 'codex-outbox'); }
function write(cwd, messageId, value) { fs.writeFileSync(path.join(outbox(cwd), `${messageId}.json`), JSON.stringify(value)); }
function child(cwd, bindingId = childId) { return { bindingId, provider: 'codex', threadId: childThread, cwd, parentBindingId: parent.bindingId, run: parent.run, project: parent.project }; }
function registry(records) { const all = [parent, ...records]; return { all: () => records, get: key => all.find(record => record.bindingId === key) || null }; }
async function activate(cwd, records, queued = [], extra = {}) {
  const bridge = createCodexOutboxBridge({ registry: registry(records), queueMessage: async (...args) => queued.push(args), stateFile: path.join(cwd, 'state.json'), ...extra });
  await bridge.scan(); // migration inventory: it must never deliver pre-existing files
  return bridge;
}
function current(cwd, messageId = id(), text = 'finished safely', sender = childId) { write(cwd, messageId, { messageId, senderBindingId: sender, text }); return messageId; }
function state(cwd) { return JSON.parse(fs.readFileSync(path.join(cwd, 'state.json'), 'utf8')); }

test('migration inventories history and a fresh exact child report is admitted once', async () => {
  const cwd = root(); const record = child(cwd); const historical = current(cwd, id(), 'historic'); const queued = [];
  const bridge = await activate(cwd, [record], queued);
  assert.equal(queued.length, 0);
  assert.equal(Object.values(state(cwd).messages).find(item => item.messageId === historical).status, 'quarantined_historical');
  const fresh = current(cwd); await bridge.scan(); await bridge.scan();
  assert.deepEqual(queued, [[parent.threadId, `[Matrix child report from ${childId}]\n\nfinished safely`]]);
  assert.equal(Object.values(state(cwd).messages).find(item => item.messageId === fresh).status, 'acknowledged');
});

test('registered parent may dispatch only to direct same-run and same-project child', async () => {
  const cwd = root(); const childCwd = root(); const coordinator = { ...parent, cwd }; const recipient = child(childCwd); const queued = [];
  const bridge = await activate(cwd, [coordinator, recipient], queued);
  const messageId = id(); write(cwd, messageId, { messageId, senderBindingId: parent.bindingId, recipientBindingId: childId, text: 'read only' });
  await bridge.scan();
  assert.deepEqual(queued, [[childThread, `[Matrix parent dispatch from ${parent.bindingId}]\n\nread only`]]);
  const sibling = { ...recipient, parentBindingId: 'codex-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
  const bad = root(); const badBridge = await activate(bad, [{ ...parent, cwd: bad }, sibling], []);
  const badId = id(); write(bad, badId, { messageId: badId, senderBindingId: parent.bindingId, recipientBindingId: childId, text: 'forged lateral dispatch' });
  await badBridge.scan();
  assert.match(JSON.parse(fs.readFileSync(path.join(outbox(bad), `${badId}.receipt.json`))).error, /not a direct child/);
});

test('wrong sender, malformed, symlink, oversize, expired and superseded payloads are quarantined without queueing', async (t) => {
  const cwd = root(); const record = child(cwd); const wrong = current(cwd, id(), 'forged', parent.bindingId);
  const malformed = id(); fs.writeFileSync(path.join(outbox(cwd), `${malformed}.json`), '{not json');
  const large = id(); fs.writeFileSync(path.join(outbox(cwd), `${large}.json`), 'x'.repeat(17 * 1024));
  const linked = id(); fs.symlinkSync(path.join(outbox(cwd), `${wrong}.json`), path.join(outbox(cwd), `${linked}.json`));
  const expired = id(); write(cwd, expired, { messageId: expired, senderBindingId: childId, text: 'expired', expiresAt: 0 });
  const superseded = id(); write(cwd, superseded, { messageId: superseded, senderBindingId: childId, text: 'superseded', supersededBy: id() });
  const queued = []; await activate(cwd, [record], queued);
  assert.equal(queued.length, 0);
  const statuses = Object.values(state(cwd).messages).map(item => item.status);
  assert.ok(statuses.includes('quarantined_wrong_sender')); assert.ok(statuses.includes('quarantined_malformed'));
  assert.ok(statuses.includes('quarantined_oversize')); assert.ok(statuses.includes('quarantined_unsafe_payload'));
  assert.ok(statuses.includes('quarantined_expired')); assert.ok(statuses.includes('quarantined_superseded'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
});

test('240-entry historical snapshot is fully classified and never replayed', async () => {
  const cwd = root(); const record = child(cwd); const queued = [];
  for (let n = 1; n <= 141; n += 1) { const messageId = id(); current(cwd, messageId, `old ${n}`); if (n <= 99) fs.writeFileSync(path.join(outbox(cwd), `${messageId}.receipt.json`), '{}'); }
  const bridge = await activate(cwd, [record], queued);
  assert.equal(queued.length, 0); assert.equal(Object.keys(state(cwd).messages).length, 141);
  const fresh = current(cwd); await bridge.scan();
  assert.equal(queued.length, 1); assert.equal(Object.values(state(cwd).messages).find(item => item.messageId === fresh).status, 'acknowledged');
});

test('invalid and acknowledged prefixes cannot permanently starve a later fresh UUID', async () => {
  const cwd = root(); const record = child(cwd); const queued = []; const bridge = await activate(cwd, [record], queued);
  const data = state(cwd);
  for (let n = 1; n <= 70; n += 1) { const messageId = id(); fs.writeFileSync(path.join(outbox(cwd), `${messageId}.json`), '{}'); }
  for (let n = 1; n <= 70; n += 1) {
    const messageId = id(); const payload = { messageId, senderBindingId: childId, text: `already admitted ${n}` };
    write(cwd, messageId, payload); data.messages[`${cwd}\0${messageId}`] = { messageId, cwd, hash: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex'), status: 'acknowledged' };
  }
  fs.writeFileSync(path.join(cwd, 'state.json'), JSON.stringify(data));
  const fresh = current(cwd, id(), 'beyond old prefix');
  await bridge.scan(); await bridge.scan(); await bridge.scan();
  assert.equal(queued.length, 1); assert.equal(Object.values(state(cwd).messages).find(item => item.messageId === fresh).status, 'acknowledged');
});

test('multi-root scan is fair and first observes every root before delivery', async () => {
  const first = root(); const second = root(); const firstId = 'codex-22222222-2222-4222-8222-222222222223';
  const records = [child(first), { ...child(second, firstId), threadId: '22222222-2222-4222-8222-222222222223' }]; const queued = [];
  const bridge = await activate(first, records, queued); current(first, id(), 'one', childId); current(second, id(), 'two', firstId);
  await bridge.scan(); assert.equal(queued.length, 2);
  assert.ok(state(first).migration.roots[first].complete); assert.ok(state(first).migration.roots[second].complete);
});

test('duplicated registered cwd is durably blocked and never selects a sender', async () => {
  const cwd = root(); const first = child(cwd); const duplicateId = 'codex-22222222-2222-4222-8222-222222222224';
  const second = { ...child(cwd, duplicateId), threadId: '22222222-2222-4222-8222-222222222224' }; const queued = [];
  const historical = current(cwd); const bridge = await activate(cwd, [first, second], queued);
  assert.equal(queued.length, 0); assert.equal(state(cwd).migration.roots[cwd].blocked, 'duplicate_registered_cwd');
  assert.equal(Object.values(state(cwd).messages).find(item => item.messageId === historical).status, 'quarantined_duplicate_cwd');
  current(cwd); await bridge.scan(); assert.equal(queued.length, 0);
});

test('restart preserves quarantine and acknowledged records are not requeued for missing receipts', async () => {
  const cwd = root(); const record = child(cwd); const historical = current(cwd); const queued = [];
  await activate(cwd, [record], queued); const reloaded = createCodexOutboxBridge({ registry: registry([record]), queueMessage: async (...args) => queued.push(args), stateFile: path.join(cwd, 'state.json') });
  await reloaded.scan(); assert.equal(queued.length, 0);
  const data = state(cwd); const key = Object.keys(data.messages).find(item => data.messages[item].messageId === historical); data.messages[key].status = 'acknowledged'; fs.writeFileSync(path.join(cwd, 'state.json'), JSON.stringify(data));
  fs.rmSync(path.join(outbox(cwd), `${historical}.receipt.json`), { force: true }); await reloaded.scan(); assert.equal(queued.length, 0);
});

test('migration persistence failure fails closed and every post-queue failure is never replayed', async () => {
  const cwd = root(); const record = child(cwd); current(cwd); const logs = []; const failingFs = { ...fs, writeFileSync: () => { throw new Error('disk full'); } };
  const blocked = createCodexOutboxBridge({ registry: registry([record]), queueMessage: async () => assert.fail('must not queue'), stateFile: path.join(cwd, 'state.json'), fsImpl: failingFs, log: entry => logs.push(entry) });
  await blocked.scan(); assert.equal(logs.length, 1);
  for (const boundary of ['acknowledgement-state', 'receipt']) {
    const clean = root(); const cleanRecord = child(clean); const stateFile = path.join(clean, 'state.json'); let calls = 0; let remainingStateWrites = null;
    const receiptPrefix = path.join(outbox(clean), '');
    const faultFs = { ...fs, writeFileSync: (file, value, options) => {
      if (boundary === 'acknowledgement-state' && String(file).startsWith(`${stateFile}.`) && remainingStateWrites !== null && --remainingStateWrites === 0) throw new Error('ack state disk full');
      if (boundary === 'receipt' && String(file).startsWith(receiptPrefix) && String(file).includes('.receipt.json.')) throw new Error('receipt disk full');
      return fs.writeFileSync(file, value, options);
    } };
    const bridge = await activate(clean, [cleanRecord], [], { fsImpl: faultFs, queueMessage: async () => { calls += 1; } });
    remainingStateWrites = 3; current(clean); await bridge.scan(); await bridge.scan();
    assert.equal(calls, 1, boundary);
    assert.equal(Object.values(state(clean).messages).find(item => item.status === 'outcome_unknown').reconciliationOwner, 'coordinator');
  }
});

test('a queue exception is outcome-unknown rather than a blind retry', async () => {
  const cwd = root(); const record = child(cwd); let calls = 0;
  const bridge = await activate(cwd, [record], [], { queueMessage: async () => { calls += 1; throw new Error('connection dropped'); } });
  current(cwd, id(), 'retry report'); await bridge.scan(); await bridge.scan();
  assert.equal(calls, 1); assert.equal(Object.values(state(cwd).messages).find(item => item.status === 'outcome_unknown').reconciliationOwner, 'coordinator');
});
