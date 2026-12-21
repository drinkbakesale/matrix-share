'use strict';
// Feeds the task tracker from Claude Code transcripts, in the background, whether or not any
// Matrix page is open.
//
// Which transcript: only the exact file a session-links record names (written by the
// matrix-project-tag hook), and only when its real path, symlinks resolved, lies inside the
// Claude transcript root and is named after the record's own conversation id — checked again at
// every read and bound to the opened file, never trusted for having once passed (openContained).
// A project's "newest transcript" is never guessed. A conversation, once seen, stays known after
// its pane closes, so what it already wrote still drains; a resumed conversation in another pane
// is the same conversation. Two conversations in reused tmux names are different conversations.
//
// How it reads: asynchronously (so a long history never holds Matrix's event loop),
// incrementally from a byte cursor, in bounded chunks, whole records only (an unfinished
// trailing record waits for its newline, so a multi-byte character split across reads is never
// decoded early). Every evidence record between two scans is read. The cursor is saved only
// after the tracker has durably captured the events before it, so a crash re-reads instead of
// losing (the tracker drops what it already has). A replaced or truncated file is re-read from
// the start and reported; nothing about it ever completes work.
//
// A record this build cannot read whole — too large to hold, a short read, or bytes it cannot
// decode or parse — is never consumed by the cursor as if it had been read: its exact position
// goes on a durable unread list, coverage stays degraded while it is there, and every later scan
// retries it, so it is captured exactly once if it ever becomes readable. Keeping it is the
// default: any line that did not become a record is kept, whatever its bytes look like. The one
// line passed over holds nothing at all (only spaces, tabs or carriage returns).
//
// First sight of a conversation: its whole available history is replayed, in order, once it has
// been read to the end (so a long transcript is read across several scans first). Each captured
// message costs one model call; `replayRecent` can limit first-sight capture to the most recent
// requests (tests and operators only). Interpretation runs separately (drain): at most two at a
// time, one per conversation, in capture order, with the tracker's durable retry schedule.

const fs = require('fs');
const path = require('path');
const { createJsonFile } = require('./task-store');
const { eventFromRecord, titleFromRecord } = require('./task-records');

const VERSION = 1;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHUNK_BYTES = 1024 * 1024;
const SCAN_BUDGET_BYTES = 16 * 1024 * 1024;
// A record of any size up to this is read whole, at its exact boundaries. A larger one is never
// dropped: its position goes on a durable unread list, coverage says so, and it is retried.
const MAX_RECORD_BYTES = 512 * 1024 * 1024;
const REPLAY_RECENT_REQUESTS = Infinity; // full available history
const MAX_CONCURRENT = 2;
const NEWLINE = 0x0a;
const BLANK = new Set([0x20, 0x09, 0x0d]); // space, tab, carriage return: a line of these holds nothing

function createTaskObserver({
  tracker, linksDir, transcriptRoot, stateFile, fsImpl = fs, now = Date.now,
  replayRecent = REPLAY_RECENT_REQUESTS, chunkBytes = CHUNK_BYTES, scanBudget = SCAN_BUDGET_BYTES,
  maxConcurrent = MAX_CONCURRENT, maxRecordBytes = MAX_RECORD_BYTES, log = () => {},
}) {
  const store = createJsonFile({ file: stateFile, version: VERSION, fsImpl });
  const loaded = store.load();
  const stateError = loaded.error || null;
  const state = loaded.data || { version: VERSION, conversations: {} };
  const catching = new Map(); // conversationId -> events collected during a first-sight catch-up
  const catchCursor = new Map(); // conversationId -> how far that catch-up has read (memory only)
  const catchUnread = new Map(); // conversationId -> unread records found during that catch-up
  const coverage = new Map(); // conversationId -> { status, detail }
  const links = new Map();    // conversationId -> latest link { tmuxSession, project, updatedAt }
  const rejectedPaths = new Map(); // conversationId -> why its remembered path may not be read now
  let rejectedLinks = [];
  let lastScanAt = null;
  let scanError = null;
  let scanning = null;
  const running = new Set();  // conversation ids being interpreted right now
  let drainError = null;
  const utf8 = new TextDecoder('utf-8', { fatal: true });

  // Reading is asynchronous, so no transcript — however long — holds the event loop while
  // Matrix is serving pages. An injected fs without a promise API (tests) is used through its
  // synchronous calls instead, with the same semantics. Writes stay synchronous: the store
  // owns them, and they are small, atomic and already serialized.
  const asyncFs = fsImpl && fsImpl.promises ? fsImpl.promises : null;
  function attempt(fn) { return new Promise((resolve, reject) => { try { resolve(fn()); } catch (err) { reject(err); } }); }
  const io = {
    stat: p => (asyncFs ? asyncFs.stat(p) : attempt(() => fsImpl.statSync(p))),
    readdir: p => (asyncFs ? asyncFs.readdir(p) : attempt(() => fsImpl.readdirSync(p))),
    realpath: p => (asyncFs ? asyncFs.realpath(p) : attempt(() => fsImpl.realpathSync(p))),
    readFile: (p, enc) => (asyncFs ? asyncFs.readFile(p, enc) : attempt(() => fsImpl.readFileSync(p, enc))),
    // One open file, read at explicit positions and always closed by its caller. `stat` asks the
    // handle what it holds, which no later change to any name can alter.
    async open(p) {
      if (asyncFs) {
        const handle = await asyncFs.open(p, 'r');
        return {
          stat: () => handle.stat(),
          read: (buf, offset, length, position) => handle.read(buf, offset, length, position).then(r => r.bytesRead),
          close: () => handle.close().catch(() => {}),
        };
      }
      const fd = fsImpl.openSync(p, 'r');
      return {
        stat: () => attempt(() => fsImpl.fstatSync(fd)),
        read: (buf, offset, length, position) => attempt(() => fsImpl.readSync(fd, buf, offset, length, position)),
        close: () => attempt(() => { try { fsImpl.closeSync(fd); } catch { /* already closed */ } }),
      };
    },
  };

  async function realRoot() {
    try { return await io.realpath(transcriptRoot); } catch { return null; }
  }

  // A name is never trusted for having once been valid: the kernel resolves it afresh every
  // time, so after its link was checked the transcript — or any folder above it — can become a
  // symlink leading out of the Claude transcript folder, and a conversation restored from the
  // state file has no link behind it at all. Null means nothing may be read: the conversation,
  // its tasks, its unread records and its cursor stay as they are, recovering on a later scan.
  async function containedPath(conv, root) {
    if (!root) return null;
    let real;
    try { real = await io.realpath(conv.path); } catch (err) {
      coverage.set(conv.id, { status: err.code === 'ENOENT' ? 'missing' : 'unreadable', detail: err.code || err.message });
      return null;
    }
    if (!real.startsWith(root + path.sep)) return refusePath(conv.id, 'transcript is outside the Claude transcript folder');
    if (path.basename(real) !== `${conv.id}.jsonl`) return refusePath(conv.id, 'transcript does not belong to the linked conversation');
    rejectedPaths.delete(conv.id);
    return real;
  }

  function refusePath(id, reason) {
    rejectedPaths.set(id, reason);
    coverage.set(id, { status: 'rejected', detail: reason });
    return null;
  }

  // The only way a transcript is ever read. Checking a name and then reading that name again are
  // two questions, and between them what the name leads to can be swapped — a swap seen by a
  // separate stat even looks like a replaced transcript, which would replay a whole outside file
  // into this conversation's tasks. So the bytes are bound to the check: the handle is asked what
  // it holds, the name is checked once more, and what it leads to now must be that same object.
  // Anything else is refused, closed unread. Later reads use the handle, which cannot be swapped.
  async function openContained(conv, root) {
    const real = await containedPath(conv, root);
    if (!real) return null;
    let file = null;
    try {
      file = await io.open(real);
      const held = await file.stat();
      const again = await containedPath(conv, root);
      const named = again === real ? await io.stat(real) : null;
      if (!named || named.ino !== held.ino || named.dev !== held.dev) {
        refusePath(conv.id, 'the transcript changed while it was being opened');
        await file.close();
        return null;
      }
      return { file, st: held };
    } catch (err) {
      if (file) await file.close();
      coverage.set(conv.id, { status: err.code === 'ENOENT' ? 'missing' : 'unreadable', detail: err.code || err.message });
      return null;
    }
  }

  // Valid links by conversation; rejected ones are reported, never read.
  async function readLinks(root) {
    const found = new Map();
    const rejected = [];
    let names = [];
    try { names = await io.readdir(linksDir); } catch { return { found, rejected }; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let link;
      try { link = JSON.parse(await io.readFile(path.join(linksDir, name), 'utf8')); } catch { continue; }
      if (!link || !SESSION_ID.test(link.sessionId || '') || typeof link.transcriptPath !== 'string') continue;
      let real;
      try { real = await io.realpath(link.transcriptPath); } catch {
        if (!state.conversations[link.sessionId]) coverage.set(link.sessionId, { status: 'missing', detail: 'transcript file not found yet' });
        continue;
      }
      if (!root || !real.startsWith(root + path.sep)) { rejected.push({ link: name, reason: 'transcript is outside the Claude transcript folder' }); continue; }
      if (path.basename(real) !== `${link.sessionId}.jsonl`) { rejected.push({ link: name, reason: 'transcript does not belong to the linked conversation' }); continue; }
      const prev = found.get(link.sessionId);
      if (!prev || (link.updatedAt || 0) > (prev.updatedAt || 0)) found.set(link.sessionId, { ...link, real });
    }
    return { found, rejected };
  }

  // Reads what the file gained since the cursor, up to `budget` bytes. Returns the events of
  // complete records, the cursor after them, and the bytes spent.
  async function readNew(conv, budget, root) {
    const opened = await openContained(conv, root);
    if (!opened) return null;
    const { file, st } = opened;
    // A catch-up in progress continues from memory; the saved cursor stays where capture last succeeded.
    const cursor = { ...(catchCursor.get(conv.id) || { ino: conv.ino, offset: conv.offset, generation: conv.generation }) };
    let reset = null;
    if (cursor.ino !== null && st.ino !== cursor.ino) reset = 'transcript was replaced; re-read from the start';
    else if (st.size < cursor.offset) reset = 'transcript was truncated; re-read from the start';
    if (reset) { cursor.offset = 0; cursor.generation += 1; catching.delete(conv.id); catchCursor.delete(conv.id); }
    cursor.ino = st.ino;
    if (!reset && cursor.offset === st.size) {
      await file.close();
      return { events: [], unread: [], cursor, title: null, spent: 0, reset: null, atEnd: true };
    }
    const events = [];
    const unread = [];
    let title = null;
    let spent = 0;
    // One complete, readable record's evidence.
    const take = rec => {
      const t = titleFromRecord(rec.rec);
      if (t) title = t;
      const ev = eventFromRecord(rec.rec, rec.line, now());
      if (ev) events.push(ev);
    };
    // A record that is there but could not be read: kept at its exact position, so the cursor
    // may pass over it without it counting as read, and every later scan retries it.
    const keep = (offset, length, reason) => unread.push({ offset, length, generation: cursor.generation, reason });
    try {
      while (cursor.offset < st.size && spent < budget) {
        const want = Math.min(chunkBytes, st.size - cursor.offset);
        const buf = Buffer.alloc(want);
        const n = await file.read(buf, 0, want, cursor.offset);
        const last = buf.subarray(0, n).lastIndexOf(NEWLINE);
        if (last === -1 && cursor.offset + n < st.size) {
          // One record longer than a chunk: find where it ends, then read exactly that record.
          const end = await findNewline(file, cursor.offset + n, st.size);
          if (end === -1) break; // the unfinished last record waits for its newline
          const length = end - cursor.offset + 1;
          const tooLarge = length > maxRecordBytes;
          const whole = tooLarge ? null : await readWhole(file, cursor.offset, length);
          const rec = whole && parseRecord(whole);
          if (rec) take(rec);
          // Nothing else is read: whatever the bytes are, this read produced no record, so the
          // line is kept rather than judged by how it looks.
          else if (tooLarge || whole === null || !isBlank(whole)) keep(cursor.offset, length, tooLarge ? 'too_large' : 'unreadable');
          cursor.offset += length;
          spent += length;
          continue;
        }
        if (last === -1) break; // only an unfinished record remains
        let start = 0;
        const data = buf.subarray(0, last + 1);
        for (let nl = data.indexOf(NEWLINE); nl !== -1; nl = data.indexOf(NEWLINE, start)) {
          const from = start;
          const bytes = data.subarray(from, nl);
          start = nl + 1;
          if (!bytes.length) continue;
          const parsed = parseRecord(bytes);
          if (parsed) { take(parsed); continue; }
          // A line that did not become a record is evidence this build could not read, not
          // evidence that was not there — a request whose first byte is damaged is still a
          // request — so it is kept exactly like an oversized one. Only a line that holds
          // nothing at all has nothing to keep.
          if (!isBlank(bytes)) keep(cursor.offset + from, nl - from + 1, 'unreadable');
        }
        cursor.offset += last + 1;
        spent += last + 1;
      }
    } catch (err) {
      coverage.set(conv.id, { status: 'unreadable', detail: err.code || err.message });
      return null;
    } finally {
      await file.close();
    }
    const atEnd = cursor.offset >= st.size || spent < budget;
    return { events, unread, cursor, title, spent, reset, atEnd };
  }

  function parseRecord(bytes) {
    try { const line = utf8.decode(bytes); return { line, rec: JSON.parse(line) }; } catch { return null; }
  }

  // Whether a line holds nothing at all — the only thing decided from the bytes themselves, since
  // guessing from a line's shape whether a record "was really there" is how a damaged request
  // gets thrown away. Returns on the first byte with content, so it is cheap on huge lines.
  function isBlank(bytes) {
    for (const b of bytes) if (!BLANK.has(b)) return false;
    return true;
  }

  // One record read whole at its exact boundaries, newline excluded. Null when this build could
  // not hold it or did not get all of its bytes — which is never the same as an absent record.
  async function readWhole(file, offset, length) {
    let buf;
    try { buf = Buffer.alloc(length); } catch { return null; } // more than this process can hold
    const n = await file.read(buf, 0, length, offset);
    if (n !== length || buf[length - 1] !== NEWLINE) return null;
    return buf.subarray(0, length - 1);
  }

  // Offset of the next newline at or after `from`, scanning in chunks without holding the record.
  async function findNewline(file, from, size) {
    const buf = Buffer.alloc(chunkBytes);
    for (let pos = from; pos < size;) {
      const n = await file.read(buf, 0, Math.min(chunkBytes, size - pos), pos);
      if (n <= 0) return -1;
      const i = buf.subarray(0, n).indexOf(NEWLINE);
      if (i !== -1) return pos + i;
      pos += n;
    }
    return -1;
  }

  // Retries this conversation's remembered unread records; returns the events of those that can
  // now be read and the entries that still cannot. An entry only leaves the list once it has
  // been read whole: one that is still unreadable stays, rather than being dropped uncaptured.
  async function retryUnread(conv, root) {
    const events = [];
    const still = [];
    // Opened through the same containment binding: a record remembered from an earlier scan is
    // retried only from the object a contained name still leads to, never from a swapped one.
    const opened = await openContained(conv, root);
    if (!opened) return { events: [], still: conv.unread };
    const file = opened.file;
    try {
      for (const entry of conv.unread) {
        if (entry.length > maxRecordBytes) { still.push(entry); continue; }
        const whole = await readWhole(file, entry.offset, entry.length);
        const parsed = whole && parseRecord(whole);
        if (!parsed) { still.push(entry); continue; }
        const ev = eventFromRecord(parsed.rec, parsed.line, now());
        if (ev) events.push(ev); // a record that is not evidence is resolved by having been read
      }
    } catch {
      return { events: [], still: conv.unread };
    } finally {
      await file.close();
    }
    return { events, still };
  }

  // Coverage of one conversation: unread records are durable, so they outrank this scan's status.
  function statusFor(conv) {
    const unread = conv.unread || [];
    if (unread.length) {
      const big = unread.filter(u => u.length > maxRecordBytes).length;
      const why = big === unread.length ? 'too large to read' : (big ? 'unreadable or too large' : 'unreadable');
      const mb = Math.ceil(Math.max(...unread.map(u => u.length)) / (1024 * 1024));
      return { status: 'degraded', detail: `${unread.length} transcript record(s) ${why} (up to ${mb} MB); kept and retried` };
    }
    return coverage.get(conv.id) || { status: 'ok', detail: '' };
  }

  // A first-sight history, limited to the last `replayRecent` prompts and what follows when set.
  function recentTail(events) {
    let seen = 0;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i].role === 'user') { seen += 1; if (seen === replayRecent) return events.slice(i); }
    }
    return events;
  }

  async function scanOnce() {
    if (stateError) throw stateError;
    const root = await realRoot();
    if (!root) throw new Error('the Claude transcript folder is missing');
    const { found, rejected } = await readLinks(root);
    rejectedLinks = rejected;
    for (const [id, link] of found) {
      links.set(id, { tmuxSession: link.tmuxSession || '', project: link.project || '', updatedAt: link.updatedAt || 0 });
      const known = state.conversations[id];
      if (!known) {
        state.conversations[id] = { id, path: link.real, projectId: link.project || null, ino: null, offset: 0, generation: 0, replayed: false, title: null, firstSeenAt: now() };
        coverage.set(id, { status: 'catching_up', detail: 'reading recent history' });
      } else {
        known.path = link.real; // the same conversation, possibly resumed elsewhere
        if (link.project) known.projectId = link.project; // new tasks belong to where it works now
      }
    }
    let budget = scanBudget;
    const captured = [];
    const updates = [];
    for (const conv of Object.values(state.conversations)) {
      if (budget <= 0) break;
      // Every remembered conversation goes through the same containment binding — unlinked ones
      // and ones restored from the state file included — because readNew and retryUnread read
      // only through openContained, which refuses before a byte is read.
      const read = await readNew(conv, budget, root);
      if (!read) continue;
      budget -= read.spent;
      const stamp = ev => ({ ...ev, conversationId: conv.id, projectId: conv.projectId });
      let ready = read.events.map(stamp);
      const firstSight = !conv.replayed || Boolean(read.reset) || catchCursor.has(conv.id);
      if (firstSight) {
        const held = (catching.get(conv.id) || []).concat(ready);
        const heldUnread = (catchUnread.get(conv.id) || []).concat(read.unread);
        if (!read.atEnd) {
          catching.set(conv.id, held); catchCursor.set(conv.id, read.cursor); catchUnread.set(conv.id, heldUnread);
          updates.push({ conv, read, hold: true });
          continue;
        }
        catching.delete(conv.id);
        catchCursor.delete(conv.id);
        catchUnread.delete(conv.id);
        ready = recentTail(held);
        read.unread = heldUnread;
      }
      // Records left unread before may be readable now (a raised limit, a read that works this
      // time): retried every scan, and kept until one of them succeeds.
      let retried = null;
      if (!read.reset && conv.unread && conv.unread.length) {
        retried = await retryUnread(conv, root);
        ready = ready.concat(retried.events.map(stamp));
      }
      captured.push(...ready);
      updates.push({ conv, read, hold: false, retried });
      coverage.set(conv.id, read.reset
        ? { status: 'reset', detail: read.reset }
        : { status: 'ok', detail: '' });
    }
    // Durable capture first; only then may any cursor move.
    if (captured.length) await tracker.capture(captured);
    let changed = false;
    for (const { conv, read, hold, retried } of updates) {
      if (read.title && read.title !== conv.title) { conv.title = read.title; changed = true; }
      if (hold) continue;
      // The unread list moves with the cursor: a reset starts it again, retries shrink it.
      const before = JSON.stringify(conv.unread || []);
      const kept = read.reset ? [] : (retried ? retried.still : (conv.unread || []));
      conv.unread = kept.concat(read.unread);
      if (JSON.stringify(conv.unread) !== before) changed = true;
      if (conv.offset !== read.cursor.offset || conv.ino !== read.cursor.ino || conv.generation !== read.cursor.generation || !conv.replayed) changed = true;
      conv.offset = read.cursor.offset;
      conv.ino = read.cursor.ino;
      conv.generation = read.cursor.generation;
      conv.replayed = true;
    }
    if (changed) store.write(state);
    lastScanAt = now();
    return { captured: captured.length };
  }

  // One scan at a time; a call while one runs waits for it.
  function scan() {
    if (!scanning) {
      scanning = scanOnce()
        .then(r => { scanError = null; return r; },
          err => { scanError = String(err.message || err).slice(0, 300); log(`[tasks] scan: ${scanError}`); return { captured: 0, error: scanError }; })
        .finally(() => { scanning = null; });
    }
    return scanning;
  }

  // Starts interpretation for due events: at most `maxConcurrent` at once, one per
  // conversation, oldest first. Returns the promises it started (tests await them).
  function drain() {
    const started = [];
    let due;
    try { due = tracker.due(); } catch (err) { drainError = String(err.message || err); return started; }
    for (const item of due) {
      if (running.size >= maxConcurrent) break;
      if (running.has(item.conversationId)) continue;
      // A conversation's events are interpreted in order: skip any after an earlier one in flight.
      running.add(item.conversationId);
      const job = tracker.process(item.key)
        .then(r => { drainError = null; return r; },
          err => { drainError = String(err.message || err).slice(0, 300); log(`[tasks] interpret: ${drainError}`); })
        .finally(() => running.delete(item.conversationId));
      started.push(job);
    }
    return started;
  }

  function health() {
    const counts = {};
    const problems = [];
    for (const conv of Object.values(state.conversations)) {
      const c = statusFor(conv);
      counts[c.status] = (counts[c.status] || 0) + 1;
      if (!['ok', 'catching_up'].includes(c.status)) problems.push({ conversationId: conv.id, status: c.status, detail: c.detail });
    }
    for (const [id, c] of coverage) { // links whose transcript is not known yet
      if (!state.conversations[id] && !['ok', 'catching_up'].includes(c.status)) problems.push({ conversationId: id, status: c.status, detail: c.detail });
    }
    // A refused path is always reported, even for a conversation whose durable unread records
    // make its coverage degraded: being unable to read a transcript safely is its own problem.
    for (const [id, reason] of rejectedPaths) {
      if (!problems.some(p => p.conversationId === id && p.status === 'rejected')) problems.push({ conversationId: id, status: 'rejected', detail: reason });
    }
    return {
      conversations: Object.keys(state.conversations).length,
      coverage: counts,
      problems: problems.slice(0, 20),
      rejectedLinks: rejectedLinks.length,
      rejectedConversations: rejectedPaths.size,
      lastScanAt, scanError, interpreting: running.size,
      error: stateError ? stateError.message : (scanError || drainError),
    };
  }

  // Session choices for the panel: every known conversation, live or ended.
  function sessions() {
    return Object.values(state.conversations).map(c => {
      const link = links.get(c.id);
      return { conversationId: c.id, projectId: c.projectId, title: c.title, tmuxSession: link ? link.tmuxSession : null };
    });
  }

  return { scan, drain, health, sessions, get stateError() { return stateError; } };
}

module.exports = { createTaskObserver, REPLAY_RECENT_REQUESTS };
