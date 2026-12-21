'use strict';
// Private sidecar store for browser reuse state. A separate file from the strict schema-v1 output
// store (state.json), so browser references never touch output records.
//
// One small JSON document at <visual dir>/browser/state.json (dir 0700, file 0600), written
// atomically (tmp + rename) and mutated only inside update(), which holds a cross-process lock
// (mkdir). The server and the hook child processes both use it, so a decision made in one hook
// process is serialized with every other decision for the same binding.
//
// Everything stored is bounded: URLs 2048 chars, titles 200, tabs per inventory 100, bindings,
// references and commands are pruned. Only hashes of credentials are stored.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LIMITS = { bindings: 200, refs: 400, commands: 200, registrations: 200, surfaces: 20, opened: 100 };
const LOCK_STALE_MS = 15000;
const LOCK_WAIT_MS = 6000;

function blank() { return { schema: 1, rev: 0, browsers: {}, bindings: {}, refs: {}, commands: {}, registrations: {}, views: {}, surfaces: {}, choices: {}, opened: {}, surfaceRev: 0 }; }

function validate(doc) {
  const o = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  return o(doc) && doc.schema === 1 && ['browsers', 'bindings', 'refs', 'commands', 'registrations'].every(k => o(doc[k]));
}

const sleepSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } };

function createBrowserStore({ dir, now = Date.now }) {
  const root = path.join(dir, 'browser');
  const file = path.join(root, 'state.json');
  const lock = path.join(root, 'state.lock');

  function ensure() { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); }

  function read() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return blank(); throw e; }
    let doc;
    try { doc = JSON.parse(text); } catch { throw Object.assign(new Error('browser state is unreadable; it was left untouched'), { code: 'browser_state_corrupt' }); }
    if (!validate(doc)) throw Object.assign(new Error('browser state has an unsupported schema; it was left untouched'), { code: 'browser_state_corrupt' });
    // Older schema-1 files predate placement: the new ephemeral sections load empty, nothing else changes.
    for (const k of ['views', 'surfaces', 'choices', 'opened']) if (!doc[k] || typeof doc[k] !== 'object' || Array.isArray(doc[k])) doc[k] = {};
    if (!Number.isInteger(doc.surfaceRev)) doc.surfaceRev = 0;
    return doc;
  }

  function acquire() {
    ensure();
    const end = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try { fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, 'owner'), String(process.pid)); return; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let age = 0;
        try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
        if (age > LOCK_STALE_MS) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* raced */ } continue; }
        if (Date.now() > end) throw Object.assign(new Error('browser state is locked by another process'), { code: 'browser_state_busy' });
        sleepSync(15);
      }
    }
  }
  function release() { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* gone */ } }

  function prune(doc) {
    const trim = (map, max, key) => {
      const ids = Object.keys(map);
      if (ids.length <= max) return;
      ids.sort((a, b) => (map[a][key] || 0) - (map[b][key] || 0));
      for (const id of ids.slice(0, ids.length - max)) delete map[id];
    };
    trim(doc.bindings, LIMITS.bindings, 'updatedAt');
    trim(doc.refs, LIMITS.refs, 'updatedAt');
    trim(doc.commands, LIMITS.commands, 'createdAt');
    trim(doc.registrations, LIMITS.registrations, 'at');
    trim(doc.surfaces, LIMITS.surfaces, 'registeredAt');
    trim(doc.opened, LIMITS.opened, 'createdAt');
  }

  // fn(draft) -> any value. The draft is written back only when it changed. Throwing aborts.
  function update(fn) {
    acquire();
    try {
      const doc = read();
      const before = JSON.stringify(doc);
      const out = fn(doc, now());
      prune(doc);
      const after = JSON.stringify(doc);
      if (after !== before) {
        doc.rev += 1;
        const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
        fs.renameSync(tmp, file);
      }
      return out;
    } finally { release(); }
  }

  return { file, root, read, update, now };
}

const newId = prefix => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const bindingKey = b => `${b.incarnation}|${b.conversationId}|${b.browserId}`;

module.exports = { createBrowserStore, newId, sha256, bindingKey, blank, validate, LIMITS };
