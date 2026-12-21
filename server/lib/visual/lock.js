'use strict';
// Single-writer lock for the visual store: $MATRIX_HOME/visual/writer.lock.
//
//   * Creation is atomic with full content: a complete temp file is hard-linked to writer.lock,
//     which fails with EEXIST if any lock exists. A reader never sees a half-written lock.
//   * A lock whose holder (PID + process start time) is alive means "locked": fail closed.
//   * A stale lock (holder gone, or its PID now belongs to a different process) is replaced only
//     while holding an exclusive recovery mutex (mkdir writer.lock.recover). Under the mutex the
//     holder is re-read and re-checked, and the exact stale file is replaced by an atomic rename of
//     our own complete lock. Nothing ever unlinks another owner's lock, so two contenders cannot
//     both win: the loser re-reads, finds the winner alive and fails closed.
//   * Anything uncertain (unreadable lock, failed birth probe, a recovery mutex that does not clear)
//     fails closed with store_locked; an abandoned mutex needs an operator (docs/visual-registry.md).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LOCK_FILE = 'writer.lock';
const RECOVER_DIR = 'writer.lock.recover';

function createWriterLock({ dir, selfPid = process.pid, selfBirth, processBirth, recoverWaitMs = 2000, hooks = {}, makeError }) {
  const lockFile = path.join(dir, LOCK_FILE);
  const recoverDir = path.join(dir, RECOVER_DIR);
  const mine = JSON.stringify({ pid: selfPid, birth: selfBirth, token: crypto.randomBytes(8).toString('hex') });
  let owned = false;
  const locked = msg => makeError('store_locked', msg);

  function writeTemp() {
    const tmp = path.join(dir, `.writer.lock.${selfPid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, mine); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return tmp;
  }

  function tryCreate() {
    const tmp = writeTemp();
    try {
      fs.linkSync(tmp, lockFile);
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw makeError('store_unavailable', 'visual store lock could not be created');
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    }
  }

  // -> { raw, pid, birth } | 'absent' | 'unreadable'
  function readHolder() {
    let raw;
    try { raw = fs.readFileSync(lockFile, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? 'absent' : 'unreadable'; }
    try {
      const h = JSON.parse(raw);
      if (!Number.isInteger(h.pid) || typeof h.birth !== 'string') return 'unreadable';
      return { raw, pid: h.pid, birth: h.birth };
    } catch { return 'unreadable'; }
  }

  async function holderAlive(h) {
    const live = await processBirth(h.pid).catch(() => undefined);
    if (live === undefined) throw locked('visual store writer could not be checked');
    return live === h.birth;
  }

  function takeMutex() {
    try { fs.mkdirSync(recoverDir, { mode: 0o700 }); } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw locked('visual store lock recovery could not start');
    }
    try { fs.writeFileSync(path.join(recoverDir, 'owner'), mine, { mode: 0o600 }); } catch { /* the directory itself is the mutex */ }
    return true;
  }

  function releaseMutex() {
    try { fs.rmSync(recoverDir, { recursive: true, force: true }); } catch { /* reported by the next contender */ }
  }

  async function waitForMutex() {
    const end = Date.now() + recoverWaitMs;
    while (fs.existsSync(recoverDir)) {
      if (Date.now() > end) throw locked('visual store lock recovery is in progress or was abandoned');
      await new Promise(r => setTimeout(r, 25));
    }
  }

  async function acquire() {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (tryCreate()) { owned = true; return; }
      const h = readHolder();
      if (h === 'absent') continue;                 // released between our attempts
      if (h === 'unreadable') throw locked('visual store lock is unreadable');
      if (await holderAlive(h)) throw locked('another Matrix process owns the visual store');
      if (hooks.beforeRecover) await hooks.beforeRecover();
      if (!takeMutex()) { await waitForMutex(); continue; }
      try {
        const again = readHolder();
        if (again === 'absent') continue;
        if (again === 'unreadable') throw locked('visual store lock is unreadable');
        if (again.raw !== h.raw) continue;          // someone replaced it: evaluate the new holder
        if (await holderAlive(again)) throw locked('another Matrix process owns the visual store');
        const tmp = writeTemp();
        fs.renameSync(tmp, lockFile);                 // atomic replacement of exactly that stale lock
        const now = readHolder();
        if (now === 'absent' || now === 'unreadable' || now.raw !== mine) throw locked('visual store lock recovery lost a race');
        owned = true;
        return;
      } finally {
        releaseMutex();
      }
    }
    throw locked('visual store lock could not be acquired');
  }

  function owns() {
    if (!owned) return false;
    const h = readHolder();
    return h !== 'absent' && h !== 'unreadable' && h.raw === mine;
  }

  function release() {
    if (!owned) return;
    owned = false;
    const h = readHolder();
    if (h !== 'absent' && h !== 'unreadable' && h.raw === mine) { try { fs.unlinkSync(lockFile); } catch { /* already gone */ } }
  }

  return { acquire, release, owns, file: lockFile };
}

module.exports = { createWriterLock, LOCK_FILE, RECOVER_DIR };
