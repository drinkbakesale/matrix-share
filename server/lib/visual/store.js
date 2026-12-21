'use strict';
// Schema-v1 visual state: one JSON document under $MATRIX_HOME/visual/, one writer.
//
//   * Serialized transactions: read -> compare -> mutate a draft -> persist -> publish. Memory and
//     events change only after the new snapshot is durably renamed into place.
//   * Atomic publish: same-directory temp file, fsync, rename, directory fsync. A failed write or
//     rename leaves the previous committed snapshot untouched and the store retryable.
//   * Fail closed: malformed JSON, an unknown schema or dangling references put the store in a
//     sticky error state; the original bytes are never rewritten or replaced with defaults.
//     A missing file on first run is not corruption.
//   * One live writer: `writer.lock` records PID + process start time; a second process fails
//     closed while that writer lives, and a stale lock is replaced only after its birth is checked.

const fs = require('fs');
const path = require('path');

const SCHEMA = 1;
const STATE_FILE = 'state.json';
const LOCK_FILE = 'writer.lock';

class StoreError extends Error {
  constructor(code, message, status = 503) { super(message); this.name = 'StoreError'; this.code = code; this.status = status; }
}

function emptyState() {
  return { schema: SCHEMA, revision: 0, projects: {}, sessions: {}, outputs: {}, sourceEvents: {}, tombstones: {} };
}

const { validate } = require('./schema');
const { createWriterLock } = require('./lock');
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

const defaultIo = {
  writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, openSync: fs.openSync,
  fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, unlinkSync: fs.unlinkSync,
};

function atomicWrite(file, text, io = defaultIo) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    const fd = io.openSync(tmp, 'w', 0o600);
    try {
      io.writeFileSync(fd, text);
      io.fsyncSync(fd);
    } finally { io.closeSync(fd); }
    io.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never created or already gone */ }
    throw new StoreError('store_write_failed', 'visual state could not be saved');
  }
  try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* best effort on platforms without dir fsync */ }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

// processBirth(pid) -> Promise<string|null>; production asks `ps` (see registry-mount.js).
function createStore({ dir, io = defaultIo, processBirth, selfBirth, selfPid = process.pid, lockHooks, clone = v => JSON.parse(JSON.stringify(v)) }) {
  const file = path.join(dir, STATE_FILE);
  const lockFile = path.join(dir, LOCK_FILE);
  let state = null;
  let failure = null;     // sticky StoreError
  const lock = createWriterLock({ dir, selfPid, selfBirth, processBirth, hooks: lockHooks || {}, makeError: (code, msg) => new StoreError(code, msg) });
  let queue = Promise.resolve();

  async function acquireLock() {
    await lock.acquire();
  }

  async function open() {
    try {
      ensureDir(dir);
      await acquireLock();
      let raw;
      try { raw = fs.readFileSync(file); } catch (e) {
        if (e.code === 'ENOENT') { state = emptyState(); return status(); }
        throw new StoreError('store_unavailable', 'visual state could not be read');
      }
      let doc;
      try { doc = JSON.parse(raw.toString('utf8')); } catch {
        throw new StoreError('store_corrupt', 'visual state is not valid JSON; it was left untouched');
      }
      const reason = validate(doc);
      if (reason) {
        const code = isObj(doc) && doc.schema !== SCHEMA ? 'store_unsupported_schema' : 'store_corrupt';
        throw new StoreError(code, `visual state rejected (${reason}); it was left untouched`);
      }
      try { fs.chmodSync(file, 0o600); } catch { /* reported by the next write if it matters */ }
      state = doc;
    } catch (e) {
      failure = e instanceof StoreError ? e : new StoreError('store_unavailable', 'visual store failed to open');
      state = null;
    }
    return status();
  }

  function status() {
    return failure ? { ok: false, code: failure.code, message: failure.message } : { ok: true };
  }

  function current() {
    if (failure) throw failure;
    if (!state) throw new StoreError('store_unavailable', 'visual store is not open');
    return state;
  }

  // fn(draft) -> { result, commit: boolean }. Runs strictly one at a time.
  function transact(fn) {
    const job = queue.then(async () => {
      const base = current();
      const draft = clone(base);
      const out = await fn(draft);
      const commit = out ? out.commit !== false : true;
      if (!commit) return { result: out ? out.result : undefined, committed: false, revision: base.revision };
      draft.revision = base.revision + 1;
      const reason = validate(draft);
      if (reason) throw new StoreError('store_invariant', `refusing to save inconsistent visual state (${reason})`, 500);
      atomicWrite(file, JSON.stringify(draft), io);
      state = draft;
      return { result: out ? out.result : undefined, committed: true, revision: draft.revision };
    });
    queue = job.catch(() => {});
    return job;
  }

  function close() {
    lock.release();
  }

  return { open, status, current, transact, close, file, dir, validate };
}

module.exports = { createStore, StoreError, atomicWrite, ensureDir, emptyState, validate, SCHEMA, STATE_FILE, LOCK_FILE };
