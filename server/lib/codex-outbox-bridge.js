'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;
const MAX_FILE = 16 * 1024;
const MAX_TEXT = 6000;
const SCAN_BUDGET = 128;
const OUTBOX = path.join('.matrix', 'codex-outbox');

function safeChildPath(cwd, messageId) {
  const root = path.resolve(cwd);
  const outbox = path.resolve(root, OUTBOX);
  const file = path.resolve(outbox, `${messageId}.json`);
  if (!outbox.startsWith(root + path.sep) || !file.startsWith(outbox + path.sep)) throw new Error('outbox path is invalid');
  return { outbox, file, receipt: path.resolve(outbox, `${messageId}.receipt.json`) };
}
function readState(file, fsImpl) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? { ...parsed, messages: parsed.messages && typeof parsed.messages === 'object' ? parsed.messages : {} } : { messages: {} };
  } catch (err) { if (err.code === 'ENOENT') return { messages: {} }; throw err; }
}
function writeJson(file, value, fsImpl) {
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fsImpl.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fsImpl.renameSync(temp, file);
}
function validMessage(value) {
  if (!value || typeof value !== 'object' || !UUID.test(value.messageId || '') || typeof value.senderBindingId !== 'string' || typeof value.text !== 'string') return null;
  if (value.text.length === 0 || value.text.length > MAX_TEXT || value.text.includes('\0')) return null;
  const message = { messageId: value.messageId, senderBindingId: value.senderBindingId, text: value.text };
  if (Object.hasOwn(value, 'recipientBindingId')) {
    if (typeof value.recipientBindingId !== 'string' || !/^codex-[0-9a-f-]{36}$/i.test(value.recipientBindingId)) return null;
    message.recipientBindingId = value.recipientBindingId;
  }
  return message;
}
function usableRecord(record) { return record && record.provider === 'codex' && UUID.test(record.threadId || ''); }
function resolveRecipient(record, message, registry) {
  if (!message.recipientBindingId) {
    const parent = record.parentBindingId && registry.get(record.parentBindingId);
    if (!usableRecord(parent)) return { error: 'registered parent is unavailable' };
    return { recipient: parent, direction: 'up' };
  }
  const child = registry.get(message.recipientBindingId);
  if (!usableRecord(child)) return { error: 'registered recipient is unavailable' };
  if (child.parentBindingId !== record.bindingId || child.run !== record.run || child.project !== record.project) return { error: 'recipient is not a direct child in the same Matrix run and project' };
  return { recipient: child, direction: 'down' };
}
function stateKey(cwd, messageId) { return `${path.resolve(cwd)}\0${messageId}`; }
function hashBytes(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function payloadNames(names) { return names.map(name => UUID_FILE.exec(name)).filter(Boolean).map(match => match[1]).sort(); }

function createCodexOutboxBridge({ registry, queueMessage, stateFile, log = () => {}, now = Date.now, fsImpl = fs } = {}) {
  if (!registry || typeof registry.all !== 'function' || typeof registry.get !== 'function' || typeof queueMessage !== 'function' || !stateFile) throw new Error('Codex outbox bridge needs registry, queueMessage and stateFile');
  let scanning = null;
  function senderRecords() {
    const roots = new Map();
    for (const record of registry.all()) {
      if (!usableRecord(record) || typeof record.cwd !== 'string' || !path.isAbsolute(record.cwd)) continue;
      const cwd = path.resolve(record.cwd);
      const entries = roots.get(cwd) || [];
      entries.push(record); roots.set(cwd, entries);
    }
    const records = []; const duplicates = [];
    for (const [cwd, entries] of roots) {
      if (entries.length === 1) records.push({ ...entries[0], cwd });
      else duplicates.push({ cwd, records: entries.map(record => ({ ...record, cwd })) });
    }
    return { records, duplicates };
  }
  function inspect(record, messageId) {
    const paths = safeChildPath(record.cwd, messageId);
    let dir, stat, bytes;
    try {
      dir = fsImpl.lstatSync(paths.outbox); stat = fsImpl.lstatSync(paths.file);
      if (!dir.isDirectory() || dir.isSymbolicLink()) return { ...paths, status: 'unsafe_outbox' };
      if (!stat.isFile() || stat.isSymbolicLink()) return { ...paths, status: 'unsafe_payload' };
      if (stat.size > MAX_FILE) return { ...paths, status: 'oversize' };
      bytes = fsImpl.readFileSync(paths.file, 'utf8');
    } catch { return { ...paths, status: 'unreadable' }; }
    let raw; let message; try { raw = JSON.parse(bytes); message = validMessage(raw); } catch { message = null; }
    if (!message) return { ...paths, status: 'malformed', hash: hashBytes(bytes) };
    if (message.senderBindingId !== record.bindingId) return { ...paths, status: 'wrong_sender', hash: hashBytes(bytes) };
    if (typeof raw.expiresAt === 'number' && raw.expiresAt <= now()) return { ...paths, status: 'expired', hash: hashBytes(bytes) };
    if (typeof raw.supersededBy === 'string' && raw.supersededBy.length > 0) return { ...paths, status: 'superseded', hash: hashBytes(bytes) };
    return { ...paths, status: 'valid', hash: hashBytes(bytes), message };
  }
  function metadata(record, messageId, inspected, status, prior) {
    return { messageId, cwd: record.cwd, hash: inspected.hash || (prior && prior.hash) || null, status, reconciliationOwner: status === 'acknowledged' ? undefined : 'coordinator', observedAt: now() };
  }
  function normalizeState(state) {
    if (!state.migration || typeof state.migration !== 'object') state.migration = { version: 1, roots: {} };
    if (!state.migration.roots || typeof state.migration.roots !== 'object') state.migration.roots = {};
    if (!state.messages || typeof state.messages !== 'object') state.messages = {};
  }
  function migrate(records, duplicates, state) {
    normalizeState(state); let changed = false;
    for (const duplicate of duplicates) {
      let names;
      try { names = fsImpl.readdirSync(safeChildPath(duplicate.cwd, '00000000-0000-0000-0000-000000000000').outbox); } catch (err) { if (err.code === 'ENOENT') names = []; else throw err; }
      for (const messageId of payloadNames(names)) {
        const record = duplicate.records[0]; const key = stateKey(duplicate.cwd, messageId); const prior = state.messages[key] || state.messages[messageId];
        const inspected = inspect(record, messageId);
        state.messages[key] = { ...metadata(record, messageId, inspected, 'quarantined_duplicate_cwd', prior), bindingIds: duplicate.records.map(item => item.bindingId) };
        changed = true;
      }
      state.migration.roots[duplicate.cwd] = { complete: true, blocked: 'duplicate_registered_cwd', bindingIds: duplicate.records.map(item => item.bindingId), inventoriedAt: now(), cursor: null };
      changed = true;
    }
    for (const record of records) {
      const root = state.migration.roots[record.cwd];
      if (root && root.complete) continue;
      let names;
      try { names = fsImpl.readdirSync(safeChildPath(record.cwd, '00000000-0000-0000-0000-000000000000').outbox); } catch (err) { if (err.code === 'ENOENT') names = []; else throw err; }
      for (const messageId of payloadNames(names)) {
        const key = stateKey(record.cwd, messageId);
        const prior = state.messages[key] || state.messages[messageId];
        const inspected = inspect(record, messageId);
        let status = inspected.status === 'valid' ? 'quarantined_historical' : `quarantined_${inspected.status}`;
        if (prior && prior.status === 'acknowledged') status = 'acknowledged';
        state.messages[key] = metadata(record, messageId, inspected, status, prior); changed = true;
      }
      state.migration.roots[record.cwd] = { complete: true, inventoriedAt: now(), cursor: null }; changed = true;
    }
    const allRoots = [...records.map(record => record.cwd), ...duplicates.map(duplicate => duplicate.cwd)];
    if (!state.migration.complete && allRoots.every(cwd => state.migration.roots[cwd] && state.migration.roots[cwd].complete)) { state.migration.complete = true; state.migration.completedAt = now(); changed = true; }
    if (changed) writeJson(stateFile, state, fsImpl);
  }
  function receipt(file, payload) { try { writeJson(file, payload, fsImpl); return true; } catch (err) { log(`codex outbox receipt: ${err.message}`); return false; } }
  async function process(record, messageId, state) {
    const key = stateKey(record.cwd, messageId); const prior = state.messages[key] || state.messages[messageId]; const inspected = inspect(record, messageId);
    if (inspected.status !== 'valid') { if (!prior) { state.messages[key] = metadata(record, messageId, inspected, `quarantined_${inspected.status}`); writeJson(stateFile, state, fsImpl); } return; }
    if (prior && prior.hash && prior.hash !== inspected.hash) { await receipt(inspected.receipt, { ok: false, messageId, error: 'message id conflicts with prior outbox content' }); return; }
    if (prior && prior.status === 'acknowledged') return;
    if (prior && (prior.status === 'dispatching' || String(prior.status || '').startsWith('quarantined') || prior.status === 'outcome_unknown')) return;
    if (prior && prior.status === 'retrying' && prior.nextAttemptAt > now()) return;
    const target = resolveRecipient(record, inspected.message, registry);
    if (target.error) { await receipt(inspected.receipt, { ok: false, messageId, error: target.error }); return; }
    const { recipient, direction } = target;
    state.messages[key] = { ...metadata(record, messageId, inspected, 'dispatching', prior), senderBindingId: record.bindingId, recipientBindingId: recipient.bindingId, recipientThreadId: recipient.threadId, direction, dispatchedAt: now() };
    writeJson(stateFile, state, fsImpl);
    let queueInvoked = false;
    try {
      const label = direction === 'up' ? 'Matrix child report' : 'Matrix parent dispatch';
      queueInvoked = true;
      await queueMessage(recipient.threadId, `[${label} from ${record.bindingId}]\n\n${inspected.message.text}`);
      state.messages[key] = { ...state.messages[key], status: 'acknowledged', acknowledgedAt: now() }; writeJson(stateFile, state, fsImpl);
      const payload = { ok: true, messageId, recipientBindingId: recipient.bindingId, recipientThreadId: recipient.threadId, direction, acknowledgedAt: now() };
      if (direction === 'up') payload.parentBindingId = recipient.bindingId;
      if (!receipt(inspected.receipt, payload)) throw new Error('receipt persistence failed');
    } catch (err) {
      const previous = state.messages[key];
      // Once queueMessage has been invoked we cannot know whether the receiver admitted work.
      // This includes acknowledgement and receipt persistence failures: never convert them to retry.
      if (!queueInvoked) throw err;
      state.messages[key] = { ...previous, status: 'outcome_unknown', reconciliationOwner: 'coordinator' };
      try { writeJson(stateFile, state, fsImpl); } catch (persistErr) { log(`codex outbox outcome persistence: ${persistErr.message}`); }
      receipt(inspected.receipt, { ok: false, messageId, retrying: false, error: 'queue outcome requires reconciliation' });
    }
  }
  async function scan() {
    if (scanning) return scanning;
    scanning = (async () => {
      const state = readState(stateFile, fsImpl); const { records, duplicates } = senderRecords(); migrate(records, duplicates, state);
      const candidates = [];
      for (const record of records) {
        let names = []; try { names = fsImpl.readdirSync(safeChildPath(record.cwd, '00000000-0000-0000-0000-000000000000').outbox); } catch { continue; }
        const ids = payloadNames(names); const root = state.migration.roots[record.cwd];
        candidates.push({ record, ids: root.cursor ? ids.filter(id => id > root.cursor).concat(ids.filter(id => id <= root.cursor)) : ids });
      }
      let used = 0;
      while (used < SCAN_BUDGET && candidates.some(item => item.ids.length)) for (const item of candidates) {
        if (used >= SCAN_BUDGET) break; const messageId = item.ids.shift(); if (!messageId) continue;
        state.migration.roots[item.record.cwd].cursor = messageId; writeJson(stateFile, state, fsImpl); await process(item.record, messageId, state); used += 1;
      }
    })().catch(err => log(`codex outbox scan: ${err.message}`)).finally(() => { scanning = null; });
    return scanning;
  }
  return { scan };
}
module.exports = { createCodexOutboxBridge, OUTBOX };
