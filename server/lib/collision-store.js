'use strict';
// Durable state of the same-file collision feature, under <MATRIX_HOME>/collisions (mode 0700,
// every file 0600). Nothing here is ever rewritten in place or truncated to recover parsing:
//
//   events/<YYYYMMDDHH>/e-<id>.json   one file per successful edit (or note submission), created
//                                     atomically and exclusively, so concurrent hooks cannot
//                                     overwrite each other and a replay of the same tool call
//                                     is recorded once. A file that does not parse is kept as it
//                                     is and counted.
//   ops/<id>.json                     one handoff operation (state machine, see collision-handoff.js)
//   notes/<id>.json                   where a giver writes its handoff note
//   reminders/r-<hash>.json           "you handed this file off" reminders for the giver
//   diag/d-*.json                     hook-side failures (identity, storage), shown as health
//   state.json                        dismissed collision revisions (the UI's own, not evidence)
//
// Hooks and the server both use this module; it depends on Node alone.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HOUR_MS = 3600 * 1000;
const WINDOW_MS = 30 * 60 * 1000;
const PARTIAL_AFTER_MS = 60 * 1000;      // an unfinished temp file older than this is a partial record
const MAX_DIAG_FILES = 400;
const EVENT_NAME = /^e-[0-9a-f]{40}\.json$/;
const sha1 = s => crypto.createHash('sha1').update(String(s)).digest('hex');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* not ours to change */ }
}

function bucketOf(ms) { return new Date(ms).toISOString().slice(0, 13).replace(/[-T]/g, ''); }

// Atomic create-or-replace of a small JSON file, private to this user.
function writeJson(file, value, { exclusive = false } = {}) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try {
    if (exclusive) fs.linkSync(tmp, file); else fs.renameSync(tmp, file);
  } finally {
    if (exclusive) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
  }
}

function createStore({ home }) {
  const root = path.join(home, 'collisions');
  const dirs = { events: path.join(root, 'events'), ops: path.join(root, 'ops'), notes: path.join(root, 'notes'),
    reminders: path.join(root, 'reminders'), diag: path.join(root, 'diag') };
  const stateFile = path.join(root, 'state.json');
  const prepare = d => { ensureDir(root); ensureDir(d); };

  // ── events ──
  function eventId(e) {
    return sha1([e.kind, e.sessionId, e.toolUseId || crypto.randomBytes(8).toString('hex'), e.kind === 'note' ? e.opId : ''].join('|'));
  }

  // Records one event. Returns 'recorded', or 'duplicate' for a replay of the same tool call.
  function appendEvent(event, { now = Date.now() } = {}) {
    const ts = Number.isFinite(event.ts) ? event.ts : now;
    const id = event.id || eventId(event);
    const record = { v: 1, ...event, id, ts: event.ts };
    const name = `e-${id}.json`;
    const bucket = bucketOf(ts);
    prepare(dirs.events);
    for (const b of [bucketOf(ts - HOUR_MS), bucket, bucketOf(ts + HOUR_MS)]) {
      if (fs.existsSync(path.join(dirs.events, b, name))) return 'duplicate';
    }
    const dir = path.join(dirs.events, bucket);
    ensureDir(dir);
    try { writeJson(path.join(dir, name), record, { exclusive: true }); } catch (err) {
      if (err.code === 'EEXIST') return 'duplicate';
      throw err;
    }
    return 'recorded';
  }

  // Every recent event, newest buckets included, plus what could not be used and why.
  function readEvents({ now = Date.now(), windowMs = WINDOW_MS } = {}) {
    const stats = { valid: 0, recent: 0, expired: 0, invalidTimestamp: 0, corrupt: 0, partial: 0 };
    const events = [];
    let buckets = [];
    try { buckets = fs.readdirSync(dirs.events); } catch { return { events, stats, unreadable: null }; }
    const first = bucketOf(now - windowMs - HOUR_MS);
    for (const b of buckets.filter(n => /^\d{10}$/.test(n) && n >= first).sort()) {
      let names;
      try { names = fs.readdirSync(path.join(dirs.events, b)); } catch { stats.corrupt += 1; continue; }
      for (const name of names) {
        const file = path.join(dirs.events, b, name);
        if (name.includes('.tmp-')) {
          let age = 0;
          try { age = now - fs.statSync(file).mtimeMs; } catch { continue; }
          if (age > PARTIAL_AFTER_MS) stats.partial += 1;
          continue;
        }
        let e;
        try {
          if (!EVENT_NAME.test(name)) throw new Error('not an event file');
          e = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (!e || e.v !== 1 || typeof e.sessionId !== 'string' || !e.sessionId || !['edit', 'note'].includes(e.kind)) throw new Error('not an event');
          if (e.kind === 'edit' && (typeof e.repoKey !== 'string' || typeof e.rel !== 'string' || typeof e.worktree !== 'string')) throw new Error('edit without identity');
        } catch { stats.corrupt += 1; continue; }
        stats.valid += 1;
        if (typeof e.ts !== 'number' || !Number.isFinite(e.ts) || e.ts > now || e.ts <= 0) { stats.invalidTimestamp += 1; continue; }
        if (now - e.ts >= windowMs) { stats.expired += 1; continue; }   // exactly at the cutoff is expired
        stats.recent += 1;
        events.push(e);
      }
    }
    return { events, stats };
  }

  // ── operations ──
  const opFile = id => path.join(dirs.ops, `${id}.json`);
  function writeOp(op) { prepare(dirs.ops); writeJson(opFile(op.id), op); }
  function readOps() {
    const ops = []; let invalid = 0;
    let names = [];
    try { names = fs.readdirSync(dirs.ops); } catch { return { ops, invalid }; }
    for (const name of names) {
      if (name.includes('.tmp-')) continue;
      try {
        const op = JSON.parse(fs.readFileSync(path.join(dirs.ops, name), 'utf8'));
        if (!op || typeof op.id !== 'string' || `${op.id}.json` !== name || typeof op.state !== 'string') throw new Error('bad op');
        ops.push(op);
      } catch { invalid += 1; }
    }
    return { ops, invalid };
  }

  function readOp(id) {
    if (!/^h-[0-9a-f]{16}$/.test(String(id))) return null;
    try { const op = JSON.parse(fs.readFileSync(opFile(id), 'utf8')); return op && op.id === id ? op : null; } catch { return null; }
  }

  // ── reminders ──
  function addReminder(r) {
    prepare(dirs.reminders);
    writeJson(path.join(dirs.reminders, `r-${sha1([r.giverSessionId, r.repoKey, r.rel].join('|'))}.json`), { v: 1, ...r });
  }
  function readReminders() {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(dirs.reminders); } catch { return out; }
    for (const name of names) {
      if (!/^r-[0-9a-f]{40}\.json$/.test(name)) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(dirs.reminders, name), 'utf8'));
        if (r && r.v === 1 && typeof r.giverSessionId === 'string' && typeof r.repoKey === 'string' && typeof r.rel === 'string') out.push(r);
      } catch { /* an unreadable reminder only means one reminder fewer */ }
    }
    return out;
  }

  // ── diagnostics ──
  // kind 'problem' (storage or tmux trouble: shown as a warning) or 'coverage' (an edit outside any
  // git work tree, which v1 cannot track: counted, not alarming).
  function recordDiag(source, message, { kind = 'problem', now = Date.now() } = {}) {
    try {
      prepare(dirs.diag);
      if (fs.readdirSync(dirs.diag).length >= MAX_DIAG_FILES) return false;
      writeJson(path.join(dirs.diag, `d-${now}-${crypto.randomBytes(3).toString('hex')}.json`), { v: 1, ts: now, source, kind, message: String(message).slice(0, 300) });
      return true;
    } catch { return false; }       // storage itself is broken: nothing more can be written
  }
  function readDiag({ now = Date.now(), sinceMs = HOUR_MS } = {}) {
    const items = [];
    let names = [];
    try { names = fs.readdirSync(dirs.diag); } catch { return items; }
    for (const name of names) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dirs.diag, name), 'utf8'));
        if (d && typeof d.ts === 'number' && now - d.ts < sinceMs) items.push(d);
      } catch { /* kept, not counted */ }
    }
    return items.sort((a, b) => a.ts - b.ts);
  }

  // ── dismissals ──
  function readState() {
    try { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); return { dismissed: (s && typeof s.dismissed === 'object' && s.dismissed) || {} }; } catch (err) {
      if (err.code === 'ENOENT') return { dismissed: {} };
      return { dismissed: {}, error: 'the dismissal list could not be read' };
    }
  }
  function writeState(s) { prepare(root); writeJson(stateFile, s); }

  return { root, dirs, appendEvent, readEvents, writeOp, readOp, readOps, addReminder, readReminders, recordDiag, readDiag, readState, writeState, noteFile: id => path.join(dirs.notes, `${id}.json`), prepare };
}

module.exports = { createStore, WINDOW_MS, bucketOf, writeJson, ensureDir };
