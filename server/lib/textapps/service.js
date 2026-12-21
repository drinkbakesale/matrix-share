// The text apps service: Messages and Web for the RM2, behind the paired device
// capability. This file owns validation and the send ledger; the outside world
// (Messages database and Apple events, DNS/HTTP) is reached only through the
// `messages` and `web` providers it is given.
//
// Send rule: a reply is dispatched at most once per idempotency key. The intent
// is durable before the provider is called; whatever cannot be proven afterwards
// is reported as "uncertain" and is never sent again by this service.
const path = require('path');
const crypto = require('crypto');

const MAX_TEXT_BYTES = 32 * 1024; // one request must fit the travel gateway's 64 KiB body bound
const MAX_ID_CHARS = 512;
const MAX_QUERY_CHARS = 512;
const MAX_URL_CHARS = 4096;
const KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
const LEDGER = 'send-ledger.jsonl';
const LOCK = 'owner.lock';
const LOCK_MARK = 0x4d545841; // marks a lock file this service made

class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// One service per state directory in this process, and one process per directory.
const openDirs = new Set();

function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function providerError(app, err) {
  if (err instanceof AppError) return err;
  const status = Number.isInteger(err && err.status) && err.status >= 400 && err.status < 600 ? err.status : 503;
  const code = (err && typeof err.code === 'string' && err.code) || `${app}_unavailable`;
  return new AppError(status, code, (err && err.message) || `${app} is unavailable`, { app });
}

function createService({ dir, messages, web, fs = require('fs'), now = () => Date.now(), sqlite = () => require('node:sqlite') }) {
  if (typeof dir !== 'string' || !dir) throw new AppError(500, 'config', 'the text apps service needs a state directory');
  const real = path.resolve(dir);
  fs.mkdirSync(real, { recursive: true, mode: 0o700 });
  if (openDirs.has(real)) throw new AppError(500, 'state_in_use', `the text apps state directory ${real} is already open in this process`);
  const lock = takeLock();
  openDirs.add(real);
  let closed = false;
  let ledger;
  try {
    ledger = loadLedger();
  } catch (err) {
    release();
    throw err;
  }

  // Ownership is an operating-system lock on the lock file, held from here until close().
  // The kernel drops it when the owning process dies, so there is no stale owner to
  // recover from and nothing to take over: the file itself is never removed or rewritten.
  function takeLock() {
    const file = path.join(real, LOCK);
    const unavailable = (why) => new AppError(500, 'state_unavailable', `cannot take ownership of ${real}: ${why}`);
    let DatabaseSync;
    try { ({ DatabaseSync } = sqlite()); } catch (err) { throw unavailable(`this Node cannot lock files (${err.message})`); }
    if (!fs.existsSync(file)) {
      // The lock file appears complete or not at all: built aside, then linked into place.
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        const made = new DatabaseSync(tmp);
        try { made.exec(`PRAGMA application_id = ${LOCK_MARK}; CREATE TABLE owner_lock(note TEXT);`); } finally { made.close(); }
        fs.chmodSync(tmp, 0o600);
        try { fs.linkSync(tmp, file); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      } catch (err) {
        throw unavailable(err.message);
      } finally {
        try { fs.unlinkSync(tmp); } catch (err) { if (err.code !== 'ENOENT') throw unavailable(err.message); }
      }
    }
    let db;
    try { db = new DatabaseSync(file, { timeout: 0 }); } catch (err) { throw unavailable(err.message); }
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (err) {
      db.close();
      if (err.errcode === 5 || err.errcode === 6 || /locked|busy/i.test(err.message)) {
        throw new AppError(500, 'state_in_use', `the text apps state directory ${real} is in use by another running Matrix process; refusing to share the send ledger`);
      }
      throw unavailable(`${file} is not a valid lock file (${err.message}); refusing to send anything until it is inspected`);
    }
    let mark;
    try { mark = db.prepare('PRAGMA application_id').get().application_id; } catch (err) { mark = err; }
    if (mark !== LOCK_MARK) {
      db.close(); // this process never owned it; the file is left exactly as found
      throw unavailable(`${file} is not a valid lock file (${mark instanceof Error ? mark.message : 'empty or foreign content'}); refusing to send anything until it is inspected`);
    }
    return db;
  }

  function release() {
    openDirs.delete(real);
    lock.close(); // gives up this process's own lock only
  }

  // The ledger is an append-only journal; a key that was ever recorded stays recorded (nothing is pruned).
  function loadLedger() {
    const file = path.join(real, LEDGER);
    const map = new Map();
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return map;
      throw new AppError(500, 'ledger_unreadable', `the send ledger cannot be read: ${err.message}`);
    }
    const lines = text.split('\n');
    const torn = lines[lines.length - 1] !== ''; // no final newline: the last append was cut short
    lines.forEach((line, i) => {
      if (!line) return;
      let rec = null;
      try { rec = JSON.parse(line); } catch { /* handled below */ }
      const ok = isObject(rec) && typeof rec.key === 'string' && KEY_RE.test(rec.key) && typeof rec.payload === 'string' && ['pending', 'submitted', 'uncertain', 'failed'].includes(rec.state);
      if (!ok) {
        if (torn && i === lines.length - 1) return; // the interrupted append itself; dropped below
        throw new AppError(500, 'ledger_corrupt', `the send ledger is corrupt at line ${i + 1}; refusing to send anything until it is inspected (${file})`);
      }
      map.set(rec.key, rec);
    });
    if (torn) {
      // Remove the cut-short line so the next record starts on its own line.
      const kept = lines.slice(0, -1).filter(Boolean).map((l) => l + '\n').join('');
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        const fd = fs.openSync(tmp, 'w', 0o600);
        try { fs.writeSync(fd, kept); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
      } catch (err) {
        throw new AppError(500, 'ledger_unwritable', `the send ledger cannot be repaired: ${err.message}`);
      }
    }
    // A send that was recorded but never resolved may or may not have left this Mac.
    for (const rec of [...map.values()]) {
      if (rec.state === 'pending') {
        record({ ...rec, state: 'uncertain', at: now(), detail: `${STATUS_TEXT.uncertain} (the Mac service stopped before the result of this send was recorded)` }, map);
      }
    }
    return map;
  }

  function record(rec, map = ledger) {
    const file = path.join(real, LEDGER);
    try {
      const fd = fs.openSync(file, 'a', 0o600);
      try { fs.writeSync(fd, JSON.stringify(rec) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (err) {
      throw new AppError(500, 'not_saved', `the send was not saved (${err.message})`);
    }
    map.set(rec.key, rec);
    return rec;
  }

  const view = (rec) => ({
    status: rec.state,
    idempotency_key: rec.key,
    conversation_id: rec.conversation_id,
    at: rec.at,
    detail: rec.detail || STATUS_TEXT[rec.state],
  });

  function live() { if (closed) throw new AppError(503, 'closed', 'the text apps service is closed'); }
  function provider(p, app) {
    live();
    if (!p) throw new AppError(503, `${app}_not_configured`, `${app === 'messages' ? 'Messages' : 'Web'} is not set up on the Mac (see docs/TEXT_APPS.md)`, { app });
    return p;
  }
  const str = (v, name, max, { empty = false } = {}) => {
    if (typeof v !== 'string') throw new AppError(400, 'invalid', `${name} must be text`);
    if (!empty && v.length === 0) throw new AppError(400, 'invalid', `${name} is empty`);
    if (v.length > max) throw new AppError(400, 'invalid', `${name} is too long`);
    if (v.includes('\u0000')) throw new AppError(400, 'invalid', `${name} contains a NUL character`);
    return v;
  };
  const cursor = (v) => (v === undefined || v === null ? null : str(v, 'cursor', MAX_ID_CHARS));
  const args = (a) => { if (!isObject(a)) throw new AppError(400, 'invalid', 'the request body must be a JSON object'); return a; };

  async function conversations(a = {}) {
    const p = provider(messages, 'messages');
    const c = cursor(args(a).cursor);
    try { return await p.conversations({ cursor: c }); } catch (err) { throw providerError('messages', err); }
  }

  async function thread(a) {
    const p = provider(messages, 'messages');
    const id = str(args(a).conversation_id, 'conversation_id', MAX_ID_CHARS);
    const c = cursor(a.cursor);
    try { return await p.thread({ conversation_id: id, cursor: c }); } catch (err) { throw providerError('messages', err); }
  }

  // Everything up to the durable "pending" record runs one request at a time, so
  // two requests with the same key can never both reach the provider.
  let gate = Promise.resolve();
  function exclusive(fn) {
    const run = gate.then(fn, fn);
    gate = run.then(() => {}, () => {});
    return run;
  }

  async function send(a) {
    const p = provider(messages, 'messages');
    args(a);
    const key = a.idempotency_key;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new AppError(400, 'invalid', 'idempotency_key must be 16 to 128 letters, digits, - or _');
    const conversationId = str(a.conversation_id, 'conversation_id', MAX_ID_CHARS);
    const text = str(a.text, 'text', MAX_TEXT_BYTES);
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new AppError(400, 'invalid', 'text is too long');
    if (!text.trim()) throw new AppError(400, 'invalid', 'text is empty');
    const payload = crypto.createHash('sha256').update(JSON.stringify([conversationId, text])).digest('hex');

    const started = await exclusive(async () => {
      live();
      const known = ledger.get(key);
      if (known) {
        if (known.payload !== payload) throw new AppError(409, 'conflict', 'this send key was already used for a different message or conversation; nothing was sent');
        return { existing: known };
      }
      // The conversation must exist now, as read from Messages; a label is never a target.
      try { await p.thread({ conversation_id: conversationId, cursor: null }); } catch (err) { throw providerError('messages', err); }
      return { fresh: record({ key, payload, conversation_id: conversationId, state: 'pending', at: now() }) };
    });
    if (started.existing) return view(started.existing);

    let outcome;
    try {
      const res = await p.send({ conversation_id: conversationId, text, idempotency_key: key });
      if (!isObject(res) || res.status !== 'submitted') throw new Error('the Messages sender returned no confirmation');
      outcome = { state: 'submitted', detail: STATUS_TEXT.submitted };
    } catch (err) {
      // Only a failure the sender proves happened before anything left this Mac is "failed".
      outcome = err && err.definite === true
        ? { state: 'failed', detail: `Not sent: ${err.message}` }
        : { state: 'uncertain', detail: `${STATUS_TEXT.uncertain} (${(err && err.message) || 'no result'})` };
    }
    const rec = { ...started.fresh, ...outcome, at: now() };
    try { record(rec); } catch (err) {
      // The outcome is known to this process but not on disk; after a restart it will read as uncertain.
      ledger.set(key, rec);
      console.error(`[textapps] send ${key}: outcome ${rec.state} could not be saved: ${err.message}`);
    }
    return view(ledger.get(key));
  }

  async function sendStatus(a) {
    live();
    const key = args(a).idempotency_key;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new AppError(400, 'invalid', 'idempotency_key must be 16 to 128 letters, digits, - or _');
    const rec = ledger.get(key);
    if (!rec) throw new AppError(404, 'unknown_key', 'no send was recorded for this key: nothing was sent');
    return view(rec);
  }

  const { search, open } = webMethods(web, live);

  async function close() {
    if (closed) return;
    closed = true;
    await gate;
    release();
  }

  return { conversations, thread, send, sendStatus, search, open, close, dir: real };
}

// Web reading has no state of its own; `opts.signal` lets the caller abandon a request.
function webMethods(web, live = () => {}) {
  const need = () => {
    live();
    if (!web) throw new AppError(503, 'web_not_configured', 'Web is not set up on the Mac (see docs/TEXT_APPS.md)', { app: 'web' });
    return web;
  };
  const text = (v, name, max) => {
    if (typeof v !== 'string') throw new AppError(400, 'invalid', `${name} must be text`);
    if (!v.trim()) throw new AppError(400, 'invalid', `${name} is empty`);
    if (v.length > max) throw new AppError(400, 'invalid', `${name} is too long`);
    if (v.includes('\u0000')) throw new AppError(400, 'invalid', `${name} contains a NUL character`);
    return v;
  };
  const obj = (a) => { if (!isObject(a)) throw new AppError(400, 'invalid', 'the request body must be a JSON object'); return a; };
  async function search(a, opts = {}) {
    const p = need();
    const query = text(obj(a).query, 'query', MAX_QUERY_CHARS);
    try { return await p.search({ query, signal: opts.signal }); } catch (err) { throw providerError('web', err); }
  }
  async function open(a, opts = {}) {
    const p = need();
    const url = text(obj(a).url, 'url', MAX_URL_CHARS);
    try { return await p.open({ url, signal: opts.signal }); } catch (err) { throw providerError('web', err); }
  }
  return { search, open };
}

// When the send ledger cannot be opened safely, Messages is refused with the reason and Web keeps working.
function createWebOnly({ web, error }) {
  const refuse = async () => { throw new AppError(503, error.code || 'messages_state_unavailable', `Messages is unavailable on the Mac: ${error.message}`, { app: 'messages' }); };
  return { conversations: refuse, thread: refuse, send: refuse, sendStatus: refuse, ...webMethods(web), close: async () => {}, degraded: error };
}

const STATUS_TEXT = {
  pending: 'Sending: handed to the Mac, no result yet.',
  submitted: 'Handed to Messages on the Mac. This is not a delivery or read receipt.',
  uncertain: 'Delivery uncertain — check Messages before sending again',
  failed: 'Not sent.',
};

module.exports = { createService, createWebOnly, AppError, MAX_TEXT_BYTES, KEY_RE, STATUS_TEXT };
