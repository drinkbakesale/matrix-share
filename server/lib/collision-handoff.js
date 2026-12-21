'use strict';
// A handoff: the user picks which of two colliding sessions keeps the contested files; the other
// (the giver) writes a note about what it changed and why, Matrix types that note into the keeper,
// and the giver is told to leave those files alone and carry on with its other work. Nothing is
// locked, merged or stopped.
//
//   requested -> note_requested -> note_ready -> delivered -> done          (or failed, with a reason)
//
// Every transition is written to <MATRIX_HOME>/collisions/ops before the next side effect, and a
// side effect (typing into a session) is announced by a `dispatch` marker first. A process that
// dies between the marker and the answer cannot know whether the text was typed, so on restart
// that operation becomes failed ("delivery unknown") and is never sent again on its own. `done`
// means the relay accepted the text for the keeper's pane, not that anyone read or merged anything.
//
// The note arrives through one channel only: a JSON file at a private path outside any repository,
// written by the giver with its Write tool. The collision hook records a note submission only for
// the verified giver session and the exact outstanding path; the file is then read as a bounded,
// regular, non-symlink file and validated against this operation before it can be delivered.

const crypto = require('crypto');
const fs = require('fs');
const prompts = require('./collision-prompts');

const MAX_NOTE_FILE_BYTES = 24 * 1024;
const TERMINAL = new Set(['done', 'failed']);
const KEYS = new Set(['operationId', 'revision', 'note']);

function createHandoffManager({ store, relay, linksDir, now, noteDeadlineMs, collisions, log }) {
  const locks = new Map();        // per key: one transition at a time
  const inflight = new Set();     // background dispatches, so tests and shutdown can wait for them
  const lock = (key, work) => {
    const next = (locks.get(key) || Promise.resolve()).catch(() => {}).then(work);
    locks.set(key, next);
    next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => {});
    return next;
  };
  const background = promise => { inflight.add(promise); promise.finally(() => inflight.delete(promise)).catch(() => {}); return promise; };

  const isTerminal = op => TERMINAL.has(op.state);
  function publicOp(op) {
    const { note, ...rest } = op;
    return { ...rest, noteChars: typeof note === 'string' ? [...note].length : 0, notePath: undefined };
  }

  function transition(op, state, extra = {}) {
    const at = now();
    Object.assign(op, extra, { state, updatedAt: at });
    op.history.push({ state, at, ...(extra.failure ? { reason: extra.failure } : {}) });
    store.writeOp(op);
  }
  const fail = (op, reason) => transition(op, 'failed', { failure: reason, dispatch: null });

  const involves = (op, id) => op.giver.sessionId === id || op.keeper.sessionId === id;
  function conflictsWith(op, giverId, keeperId, repoKey, files) {
    if (isTerminal(op) || op.repoKey !== repoKey) return false;
    const sameSessions = [giverId, keeperId].some(id => involves(op, id));
    return sameSessions && op.files.some(f => files.includes(f));
  }

  // ── asking for a handoff ──
  async function request({ id, keeper, revision }) {
    return lock(`collision:${id}`, async () => {
      const c = (await collisions()).find(x => x.id === id);
      if (!c) return { status: 404, body: { ok: false, error: 'no such collision (it may have ended)' } };
      if (c.revision !== revision) return { status: 409, body: { ok: false, error: 'the collision changed since it was shown; reload and choose again', revision: c.revision } };
      const keep = c.participants.find(p => p.conversationId === keeper);
      const give = c.participants.find(p => p.conversationId !== keeper);
      if (!keep || !give) return { status: 400, body: { ok: false, error: 'the keeper must be one of the two sessions in this collision' } };
      const { ops } = store.readOps();
      const files = c.files.map(f => f.rel);
      const same = ops.find(o => !isTerminal(o) && o.collisionId === c.id);
      if (same && same.revision === revision && same.keeper.sessionId === keeper) return { status: 200, body: { ok: true, duplicate: true, operation: publicOp(same) } };
      if (same || ops.some(o => conflictsWith(o, give.conversationId, keep.conversationId, c.repoKey, files))) {
        return { status: 409, body: { ok: false, error: 'another handoff already covers these sessions or files; let it finish first' } };
      }
      const at = now();
      const opId = `h-${crypto.randomBytes(8).toString('hex')}`;
      const who = p => ({ sessionId: p.conversationId, tmuxSession: p.tmuxSession, paneId: p.paneId, cwd: p.cwd, worktree: p.worktree });
      const op = { v: 1, id: opId, collisionId: c.id, repoKey: c.repoKey, revision, createdAt: at, updatedAt: at, deadlineAt: at + noteDeadlineMs,
        state: 'requested', history: [{ state: 'requested', at }], giver: who(give), keeper: who(keep), files, notePath: store.noteFile(opId),
        dispatch: { target: 'giver', at }, failure: null, rejected: [], seenNotes: [], warnings: [] };
      const ask = prompts.giverPrompt(op, { deadlineMs: noteDeadlineMs });
      // The longest keeper message this handoff could ever need must fit too, or it fails now, visibly, with no file dropped.
      const worst = prompts.keeperMessage(op, 'x'.repeat(prompts.MAX_NOTE_CHARS));
      const tooBig = !prompts.fits(ask) ? 'the request to the giver' : (!prompts.fits(worst) ? 'the note for the keeper' : '');
      if (tooBig) {
        op.dispatch = null;
        op.state = 'failed'; op.failure = `too many contested files for one message (${tooBig} would exceed the relay limit); nothing was sent`;
        op.history.push({ state: 'failed', at, reason: op.failure });
        try { store.writeOp(op); } catch (err) { return { status: 500, body: { ok: false, error: `the handoff could not be recorded: ${err.message}` } }; }
        return { status: 202, body: { ok: true, operation: publicOp(op) } };
      }
      try { store.prepare(store.dirs.notes); store.writeOp(op); } catch (err) {
        return { status: 500, body: { ok: false, error: `the handoff could not be recorded: ${err.message}` } };
      }
      background(dispatchGiver(op, ask));
      return { status: 202, body: { ok: true, operation: publicOp(op) } };
    });
  }

  // ── the two typings ──
  function dispatchGiver(op, message) {
    return lock(`op:${op.id}`, async () => {
      try {
        await relay.relayLive({ sessionId: op.giver.sessionId, cwd: op.giver.cwd, message }, { expectPane: op.giver.paneId || undefined });
      } catch (err) { fail(op, `could not ask ${op.giver.tmuxSession || 'the giver'} for a note: ${err.message}`); return; }
      try { transition(op, 'note_requested', { dispatch: null }); } catch (err) { log(`[collisions] ${op.id}: ${err.message}`); }
    });
  }

  function dispatchKeeper(op) {
    return lock(`op:${op.id}`, async () => {
      const message = prompts.keeperMessage(op, op.note);
      try {
        await relay.relayLive({ sessionId: op.keeper.sessionId, cwd: op.keeper.cwd, message }, { expectPane: op.keeper.paneId || undefined });
      } catch (err) { fail(op, `could not deliver the note to ${op.keeper.tmuxSession || 'the keeper'}: ${err.message}; nothing was delivered`); return; }
      transition(op, 'delivered', { dispatch: null });
      for (const rel of op.files) {
        try {
          store.addReminder({ giverSessionId: op.giver.sessionId, keeperSessionId: op.keeper.sessionId, keeperTmux: op.keeper.tmuxSession, repoKey: op.repoKey, rel, opId: op.id, ts: now() });
        } catch (err) { op.warnings.push(`the reminder for ${rel} could not be saved: ${err.message}`); }
      }
      transition(op, 'done', {});
    });
  }

  // ── the note ──
  function readNote(op, expectedSha) {
    const file = store.noteFile(op.id);
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (err) {
      return { reason: err.code === 'ELOOP' ? 'the note path is a symbolic link; it was not read' : `the note file could not be opened (${err.code || err.message})` };
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return { reason: 'the note path is not a regular file' };
      if (st.size > MAX_NOTE_FILE_BYTES) return { reason: `the note file is over ${MAX_NOTE_FILE_BYTES} bytes; it was not read` };
      const buf = Buffer.alloc(st.size);
      fs.readSync(fd, buf, 0, st.size, 0);
      if (!expectedSha || crypto.createHash('sha256').update(buf).digest('hex') !== expectedSha) {
        return { reason: 'the note file no longer matches what the giver submitted (it was changed or replaced after its Write); it was not delivered' };
      }
      let doc;
      try { doc = JSON.parse(buf.toString('utf8')); } catch { return { reason: 'the note is not valid JSON' }; }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc) || Object.keys(doc).some(k => !KEYS.has(k))) return { reason: 'the note must be a JSON object with operationId, revision and note only' };
      if (doc.operationId !== op.id) return { reason: 'the note names a different operation' };
      if (doc.revision !== op.revision) return { reason: 'the note was written for an earlier revision of the collision' };
      if (typeof doc.note !== 'string' || !doc.note.trim()) return { reason: 'the note is empty' };
      if ([...doc.note].length > prompts.MAX_NOTE_CHARS) return { reason: `the note is over ${prompts.MAX_NOTE_CHARS} characters; it was not shortened` };
      if (prompts.NOTE_CONTROL.test(doc.note)) return { reason: 'the note contains control characters' };
      return { note: doc.note };
    } finally { fs.closeSync(fd); }
  }

  function settle(listed) {
    return lock(`op:${listed.id}`, async () => {
      const op = store.readOp(listed.id);     // the operation as it is now, not as it was when listed
      if (!op || op.state !== 'note_requested') return;
      const t = now();
      const { events } = store.readEvents({ now: t, windowMs: Math.max(noteDeadlineMs * 2, 60 * 60 * 1000) });
      const submissions = events.filter(e => e.kind === 'note' && e.opId === op.id && e.sessionId === op.giver.sessionId
        && !op.seenNotes.includes(e.id) && e.ts >= op.createdAt && e.ts < op.deadlineAt).sort((a, b) => a.ts - b.ts);
      for (const e of submissions) {
        op.seenNotes.push(e.id);
        const got = readNote(op, typeof e.sha256 === 'string' ? e.sha256 : null);
        if (got.note !== undefined) {
          op.note = got.note;
          // The dispatch marker is written with the state, before the keeper is typed into.
          transition(op, 'note_ready', { dispatch: { target: 'keeper', at: now() } });
          background(dispatchKeeper(op));
          return;
        }
        op.rejected.push({ at: t, reason: got.reason });
        op.rejected = op.rejected.slice(-5);
        store.writeOp(op);
      }
      if (t >= op.deadlineAt) fail(op, `no valid handoff note was submitted within ${Math.round(noteDeadlineMs / 60000)} minutes; nothing was sent to ${op.keeper.tmuxSession || 'the keeper'}${op.rejected.length ? ` (last problem: ${op.rejected[op.rejected.length - 1].reason})` : ''}`);
    });
  }

  async function tick() {
    const { ops } = store.readOps();
    await Promise.all(ops.filter(o => o.state === 'note_requested').map(settle));
  }

  // On start: anything that was in the middle of typing into a session is failed (it may or may not
  // have been typed); an operation waiting for a note keeps waiting against its original deadline.
  async function resume() {
    for (const listed of store.readOps().ops) {
      await lock(`op:${listed.id}`, async () => {
        const op = store.readOp(listed.id);
        if (!op) return;
        if (op.dispatch && !isTerminal(op)) {
          fail(op, `delivery unknown: Matrix restarted while it was typing to the ${op.dispatch.target === 'giver' ? 'giver' : 'keeper'}; it was not sent again, so check that session and ask again if needed`);
        } else if (op.state === 'delivered') {
          transition(op, 'done', {});
        }
      });
    }
    await tick();
  }

  const whenIdle = async () => { while (inflight.size) await Promise.allSettled([...inflight]); };
  return { request, tick, resume, whenIdle, isTerminal, publicOp };
}

module.exports = { createHandoffManager };
