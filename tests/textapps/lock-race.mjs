// Ownership of the send ledger across processes: concurrent first starts, a start that is held right after the
// lock file is created, a start that is held right after ownership is taken, and starts racing over a dead owner.
// Every scenario asserts one owner at a time and at most one dispatch for one idempotency key.
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const KEY = 'lock-race-key-0000000001';

// One service process. It reports through files in `root` and obeys files the test creates there:
//   <role>-paused / <role>-go     held at the chosen point until released
//   <role>-open | <role>-refused  how createService ended
//   <role>-send  → sends KEY, prints the status;  <role>-exit → closes and leaves
const CHILD = `
const fs = require('fs'), path = require('path');
const [svc, root, role, pauseAt, mode] = process.argv.slice(1);
const mark = (n, text = '') => { const f = path.join(root, role + '-' + n); fs.writeFileSync(f + '.part', text); fs.renameSync(f + '.part', f); }; // appears with its content
const wait = (n) => { const end = Date.now() + 30000; while (!fs.existsSync(path.join(root, role + '-' + n))) { if (Date.now() > end) throw new Error(role + ' waited too long for ' + n); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } };
let armed = true;
const hold = () => { if (!armed) return; armed = false; mark('paused'); wait('go'); };
const isLock = (f) => String(f).endsWith('owner.lock');
const wrapped = new Proxy(fs, { get(t, k) {
  // "created": the instant after the lock file comes into existence, whichever call makes it.
  if (pauseAt === 'created' && k === 'openSync') return (f, flags, ...r) => { const fd = t.openSync(f, flags, ...r); if (isLock(f) && flags === 'wx') hold(); return fd; };
  if (pauseAt === 'created' && k === 'linkSync') return (a, b) => { t.linkSync(a, b); if (isLock(b)) hold(); };
  // "locked": ownership is taken, the ledger has not been read yet.
  if (pauseAt === 'locked' && k === 'readFileSync') return (f, ...r) => { if (String(f).endsWith('send-ledger.jsonl')) hold(); return t.readFileSync(f, ...r); };
  return t[k];
} });
const messages = { async thread({ conversation_id }) { return { conversation_id, participants: [], items: [], next_cursor: null }; },
  async send(a) { fs.appendFileSync(path.join(root, 'dispatches'), role + ' ' + a.idempotency_key + '\\n'); if (mode === 'crash') process.kill(process.pid, 'SIGKILL'); return { status: 'submitted' }; } };
let s;
try { s = require(svc).createService({ dir: path.join(root, 'state'), messages, web: null, fs: wrapped }); } catch (e) { mark('refused', e.code + ' ' + e.message); process.exit(0); }
mark('open');
wait('send');
s.send({ conversation_id: 'chat-A', text: 'one message', idempotency_key: ${JSON.stringify(KEY)} }).then((r) => { mark('sent', r.status); wait('exit'); return s.close(); }).then(() => process.exit(0), (e) => { mark('sent', 'ERROR ' + e.message); process.exit(3); });
`;

export async function lockRaces(L, svcPath) {
  const { assert } = L;
  const live = new Set();
  const arena = (name) => {
    const root = L.tmp(name);
    const has = (f) => fs.existsSync(path.join(root, f));
    const touch = (f) => fs.writeFileSync(path.join(root, f), '');
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    const until = async (what, test) => { const end = Date.now() + 30000; while (!test()) { if (Date.now() > end) throw new Error(`${name}: timed out waiting for ${what}`); await L.wait(5); } };
    const start = (role, pauseAt = 'none', mode = 'normal') => {
      const c = spawn(process.execPath, ['-e', CHILD, svcPath, root, role, pauseAt, mode], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; c.stderr.on('data', (d) => { err += d; });
      live.add(c);
      const done = new Promise((resolve) => c.on('exit', (code, signal) => { live.delete(c); resolve({ role, code, signal, err }); }));
      return { role, done };
    };
    const settled = (role) => until(`${role} to open or be refused`, () => has(`${role}-open`) || has(`${role}-refused`));
    const outcome = (role) => (has(`${role}-open`) ? 'open' : `refused ${read(`${role}-refused`).split(' ')[0]}`);
    const send = async (role) => { touch(`${role}-send`); await until(`${role} to send`, () => has(`${role}-sent`)); return read(`${role}-sent`); };
    const dispatches = () => (has('dispatches') ? read('dispatches').trim().split('\n') : []);
    const lockFile = path.join(root, 'state', 'owner.lock');
    return { root, has, touch, read, until, start, settled, outcome, send, dispatches, lockFile };
  };
  const report = {};
  try {
    // 1. A is held the instant after it created the lock file; B starts in that window.
    {
      const a = arena('lock-created');
      const A = a.start('A', 'created'); await a.until('A to create the lock file', () => a.has('A-paused'));
      const B = a.start('B'); await a.settled('B');
      a.touch('A-go'); await a.settled('A');
      const got = { A: a.outcome('A'), B: a.outcome('B') };
      const owners = Object.keys(got).filter((r) => got[r] === 'open');
      assert.equal(owners.length, 1, `held after lock creation: exactly one owner (${JSON.stringify(got)})`);
      assert.ok(Object.values(got).every((v) => v === 'open' || v === 'refused state_in_use'), JSON.stringify(got));
      for (const r of owners) assert.equal(await a.send(r), 'submitted');
      assert.equal(a.dispatches().length, 1, 'one key, one dispatch');
      for (const r of ['A', 'B']) a.touch(`${r}-exit`);
      await Promise.all([A.done, B.done]);
      report.held_after_creation = { ...got, dispatches: a.dispatches() };
    }
    // 2. A is held right after it took ownership, before its ledger is loaded; B and C start meanwhile and later.
    {
      const a = arena('lock-taken');
      const A = a.start('A', 'locked'); await a.until('A to take ownership', () => a.has('A-paused'));
      const B = a.start('B'); await a.settled('B'); await B.done;
      assert.equal(a.outcome('B'), 'refused state_in_use', 'a start during the owner\'s initialization is refused');
      const lockBefore = fs.statSync(a.lockFile);
      a.touch('A-go'); await a.settled('A');
      const C = a.start('C'); await a.settled('C'); await C.done;
      assert.deepEqual([a.outcome('A'), a.outcome('C')], ['open', 'refused state_in_use']);
      // A refused start in this process leaves the owner's lock alone, and the owner still owns it.
      const { createService } = L.require(svcPath);
      assert.throws(() => createService({ dir: path.join(a.root, 'state'), messages: null, web: null }), (e) => e.code === 'state_in_use' && /in use by another running Matrix process/.test(e.message));
      const lockAfter = fs.statSync(a.lockFile);
      assert.deepEqual([lockAfter.ino, lockAfter.size], [lockBefore.ino, lockBefore.size], 'a refused start does not remove or rewrite the owner\'s lock');
      const D = a.start('D'); await a.settled('D'); await D.done;
      assert.equal(a.outcome('D'), 'refused state_in_use', 'still owned after the refused starts');
      assert.equal(await a.send('A'), 'submitted');
      assert.deepEqual(a.dispatches(), [`A ${KEY}`]);
      a.touch('A-exit'); await A.done;
      // After a clean close the file is still there and the next start owns it; the key stays closed.
      assert.ok(fs.existsSync(a.lockFile), 'closing releases the lock without deleting the file');
      const E = a.start('E'); await a.settled('E');
      assert.equal(a.outcome('E'), 'open'); assert.equal(await a.send('E'), 'submitted');
      assert.deepEqual(a.dispatches(), [`A ${KEY}`], 'the next owner does not send the key again');
      a.touch('E-exit'); await E.done;
      report.held_after_ownership = { B: a.outcome('B'), C: a.outcome('C'), D: a.outcome('D'), E: a.outcome('E'), dispatches: a.dispatches() };
    }
    // 3. The owner dies mid-send (its dispatch happened); two successors race over what it left.
    {
      const a = arena('lock-stale');
      const O = a.start('O', 'none', 'crash'); await a.settled('O'); a.touch('O-send');
      assert.equal((await O.done).signal, 'SIGKILL', 'the first owner really died holding the lock');
      assert.ok(fs.existsSync(a.lockFile), 'its lock file is still on disk');
      const A = a.start('A', 'locked'); await a.until('A to take over', () => a.has('A-paused'));
      const B = a.start('B'); await a.settled('B'); await B.done;
      assert.equal(a.outcome('B'), 'refused state_in_use', 'a second successor is refused while the first recovers');
      a.touch('A-go'); await a.settled('A');
      assert.equal(a.outcome('A'), 'open'); assert.equal(await a.send('A'), 'uncertain');
      a.touch('A-exit'); await A.done;
      const C = a.start('C'); await a.settled('C');
      assert.equal(a.outcome('C'), 'open'); assert.equal(await a.send('C'), 'uncertain');
      a.touch('C-exit'); await C.done;
      assert.deepEqual(a.dispatches(), [`O ${KEY}`], 'the dead owner\'s one dispatch is the only one');
      report.stale_recovery_held = { B: a.outcome('B'), A: 'open → uncertain', C: 'open → uncertain', dispatches: a.dispatches() };
    }
    // 4. Unsynchronised herds: eight first starts on a new directory, and eight over a dead owner.
    for (const kind of ['fresh', 'stale']) {
      const a = arena(`lock-herd-${kind}`);
      if (kind === 'stale') { const O = a.start('O', 'none', 'crash'); await a.settled('O'); a.touch('O-send'); assert.equal((await O.done).signal, 'SIGKILL'); }
      const roles = Array.from({ length: 8 }, (_, i) => `H${i}`);
      const procs = roles.map((r) => a.start(r));
      await Promise.all(roles.map((r) => a.settled(r)));
      const got = roles.map((r) => a.outcome(r));
      assert.deepEqual([got.filter((v) => v === 'open').length, got.filter((v) => v === 'refused state_in_use').length], [1, 7], `${kind} herd: one owner, seven refused (${got.join(', ')})`);
      const owner = roles[got.indexOf('open')];
      assert.equal(await a.send(owner), kind === 'fresh' ? 'submitted' : 'uncertain');
      assert.equal(a.dispatches().length, 1, `${kind} herd: one dispatch for the key`);
      for (const r of roles) a.touch(`${r}-exit`);
      await Promise.all(procs.map((p) => p.done));
      report[`herd_${kind}`] = { owners: 1, refused: 7, dispatches: a.dispatches() };
    }
    // 5. A lock file this service did not make is never adopted, repaired or removed.
    {
      const { createService } = L.require(svcPath);
      const { DatabaseSync } = L.require('node:sqlite');
      const foreign = path.join(L.tmp('lock-foreign-src'), 'x.db'); const db = new DatabaseSync(foreign); db.exec('CREATE TABLE t(a)'); db.close();
      const bad = { empty: Buffer.alloc(0), garbage: Buffer.from('4242\nnot a lock at all '.repeat(60)), 'another database': fs.readFileSync(foreign) };
      report.invalid_lock = {};
      for (const [name, bytes] of Object.entries(bad)) {
        const dir = L.tmp('lock-bad'); const file = path.join(dir, 'owner.lock');
        fs.writeFileSync(file, bytes);
        let sent = 0; let err = null;
        try { createService({ dir, messages: { async thread() { return {}; }, async send() { sent++; return { status: 'submitted' }; } }, web: null }); } catch (e) { err = e; }
        assert.ok(err && err.code === 'state_unavailable' && /not a valid lock file.*refusing to send/.test(err.message), `${name} lock file fails closed (${err && err.message})`);
        assert.ok(fs.readFileSync(file).equals(bytes), `${name} lock file is left exactly as found`);
        assert.equal(sent, 0);
        report.invalid_lock[name] = err.code;
      }
    }
  } finally {
    for (const c of live) c.kill('SIGKILL');
  }
  return report;
}
