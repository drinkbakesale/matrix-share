'use strict';
// L5-1: records the observer cannot read are kept, never consumed.
//
// Three ways a complete record can defeat a read: it is larger than the observer may hold, the
// file system does not return all of its bytes, or its bytes cannot be decoded or parsed. In
// every case the record is there, so losing it would be losing a request. Each case must keep
// the record's exact position durably, leave coverage degraded while it is unread, survive a
// restart, and capture the record exactly once if it ever becomes readable.
//
// Called from tests/task-collector-cases.js (collector_all_records); `build` and `cycle` are
// passed in so these files do not require each other.

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { createTaskTracker, INLINE_TEXT } = require('../server/lib/task-tracker');
const { createTaskObserver } = require('../server/lib/task-observer');
const F = require('./task-fixtures');

const MiB = 1024 * 1024;
// A large record spends a scan's read budget, so reading finishes over a few scans.
const settle = async (sys, cycle, rounds = 6) => { for (let i = 0; i < rounds; i += 1) await cycle(sys); };
const degraded = (observer, id) => observer.health().problems.some(p => p.conversationId === id && p.status === 'degraded');
const unreadOf = (box, id) => (JSON.parse(fs.readFileSync(box.stateFile, 'utf8')).conversations[id].unread || []);

// A record larger than any chunk is read whole at its exact boundaries; one over the observer's
// ceiling is never dropped: it is kept on a durable unread list (coverage degraded, across
// restart) and captured exactly once when it can be read.
async function oversizedRecords({ build, cycle }) {
  const box = F.sandbox('oversized');
  const A = F.conversation(); const fa = box.transcript(A);
  const hugeText = `Request big: ${'x'.repeat(65 * MiB)}`;
  F.append(fa, F.user(hugeText), F.user('Request after big'));
  F.link(box, { tmux: '5', sessionId: A, transcriptPath: fa });
  assert(fs.statSync(fa).size > 64 * MiB, 'the record is over 64 MiB');
  const an = F.scriptedAnalyzer();
  let sys = await build(box, an.analyze);
  await settle(sys, cycle);
  let titles = (await sys.tracker.snapshot()).tasks.map(t => t.title).sort();
  assert.equal(titles.length, 2, 'both requests captured');
  assert(titles.includes('Request after big'), 'the record after the big one is intact');
  assert(fs.statSync(box.tasksFile).size < 2 * MiB, 'the huge text is kept beside the store, not inside it');
  const raw = path.join(path.dirname(box.tasksFile), 'raw');
  assert.equal(fs.readFileSync(path.join(raw, fs.readdirSync(raw)[0]), 'utf8'), hugeText, 'kept whole');
  const ids = (await sys.tracker.snapshot()).tasks.map(t => t.id).sort();
  sys = await build(box, an.analyze);
  await settle(sys, cycle);
  assert.deepEqual((await sys.tracker.snapshot()).tasks.map(t => t.id).sort(), ids, 'restart: same tasks');
  assert.equal(an.calls.length, 2, 'restart: nothing interpreted twice');

  // Over the ceiling: remembered, reported, and recovered exactly once when readable.
  const box2 = F.sandbox('ceiling');
  const B = F.conversation(); const fb = box2.transcript(B);
  F.append(fb, F.user('Before the big one'), F.user(`Too big for now: ${'y'.repeat(3 * MiB)}`), F.user('After the big one'));
  F.link(box2, { tmux: '6', sessionId: B, transcriptPath: fb });
  const an2 = F.scriptedAnalyzer();
  const withCeiling = async limit => {
    const tracker = await createTaskTracker({ file: box2.tasksFile, analyze: an2.analyze });
    const observer = createTaskObserver({ tracker, linksDir: box2.links, transcriptRoot: box2.root, stateFile: box2.stateFile, maxRecordBytes: limit, chunkBytes: 256 * 1024 });
    return { tracker, observer };
  };
  let lim = await withCeiling(2 * MiB);
  await settle(lim, cycle);
  titles = (await lim.tracker.snapshot()).tasks.map(t => t.title).sort();
  assert.deepEqual(titles, ['After the big one', 'Before the big one'], 'records around it are captured');
  assert(degraded(lim.observer, B), 'coverage is degraded while the record is unread');
  await settle(lim, cycle);
  assert(degraded(lim.observer, B), 'still degraded on the next scan');
  assert.equal(unreadOf(box2, B).length, 1, 'the unread record is stored durably');
  lim = await withCeiling(2 * MiB);
  assert(degraded(lim.observer, B), 'restart: still degraded before any scan');
  await settle(lim, cycle);
  assert.equal((await lim.tracker.snapshot()).tasks.length, 2, 'restart: no duplicates, still unread');
  lim = await withCeiling(8 * MiB); // the record can be read now
  await settle(lim, cycle);
  titles = (await lim.tracker.snapshot()).tasks.map(t => t.title);
  assert.equal(titles.length, 3, 'recovered');
  assert.equal(titles.filter(t => t.startsWith('Too big for now')).length, 1, 'captured exactly once');
  assert(!degraded(lim.observer, B), 'coverage recovers');
  await settle(lim, cycle);
  lim = await withCeiling(8 * MiB);
  await settle(lim, cycle);
  assert.equal((await lim.tracker.snapshot()).tasks.length, 3, 'no second capture after recovery');
  assert.equal(an2.calls.filter(c => c.event.text.startsWith('Too big for now')).length, 1);
  return '>64 MiB request and the next one captured once (text kept whole beside the store); over-ceiling record kept unread durably (degraded across scans and restart) then recovered exactly once';
}

// L5-1: a complete, newline-terminated record whose bytes cannot be parsed (a cut-off write) or
// decoded (a corrupted byte) is not "no record": the cursor may not be persisted past it as
// consumed, coverage stays degraded, a restart's retry keeps it rather than dropping it, and
// repairing those same bytes captures it exactly once.
async function unparseableRecords({ build, cycle }) {
  const box = F.sandbox('unparseable');
  const A = F.conversation(); const fa = box.transcript(A);
  const victim = F.user('Rewrite the importer');
  const whole = Buffer.from(F.line(victim));
  const cut = Buffer.concat([whole.subarray(0, whole.length - 6), Buffer.from('     \n')]); // same length, invalid JSON
  const encoded = Buffer.from(F.line(F.user('Fix the encoding')));
  const corrupt = Buffer.from(encoded);
  corrupt[corrupt.length - 8] = 0xff; // same length, not decodable as UTF-8

  F.append(fa, F.user('Before the broken records'));
  const cutAt = fs.statSync(fa).size;
  fs.appendFileSync(fa, cut);
  const corruptAt = fs.statSync(fa).size;
  fs.appendFileSync(fa, corrupt);
  F.append(fa, F.user('After the broken records'));
  F.link(box, { tmux: '5', sessionId: A, transcriptPath: fa });

  const an = F.scriptedAnalyzer();
  let sys = await build(box, an.analyze);
  await cycle(sys);
  assert.deepEqual((await sys.tracker.snapshot()).tasks.map(t => t.title).sort(),
    ['After the broken records', 'Before the broken records'], 'the records around the broken ones are captured');
  assert(degraded(sys.observer, A), 'a record that cannot be read leaves coverage degraded');
  assert.deepEqual(unreadOf(box, A).map(u => ({ offset: u.offset, length: u.length })),
    [{ offset: cutAt, length: cut.length }, { offset: corruptAt, length: corrupt.length }],
    'both unreadable records are kept at their exact positions, not consumed by the cursor');
  await cycle(sys);
  assert(degraded(sys.observer, A), 'still degraded on the next scan');
  assert.equal(unreadOf(box, A).length, 2, 'a retry that still cannot read them keeps them');

  // Restart: the retry path must keep what it cannot read instead of dropping it uncaptured.
  sys = await build(box, an.analyze);
  assert(degraded(sys.observer, A), 'restart: degraded before any scan');
  await cycle(sys);
  assert.equal(unreadOf(box, A).length, 2, 'restart: the retry path keeps them');
  assert.equal((await sys.tracker.snapshot()).tasks.length, 2, 'restart: no duplicates');

  // The very same bytes, repaired: captured exactly once, and coverage follows each record.
  const write = (bytes, at) => { const fd = fs.openSync(fa, 'r+'); fs.writeSync(fd, bytes, 0, bytes.length, at); fs.closeSync(fd); };
  write(whole, cutAt);
  await cycle(sys);
  assert.equal((await sys.tracker.snapshot()).tasks.filter(t => t.title === 'Rewrite the importer').length, 1,
    'the repaired record is captured exactly once');
  assert(degraded(sys.observer, A), 'the record still unreadable keeps coverage degraded');
  assert.equal(unreadOf(box, A).length, 1, 'only the repaired one left the list');
  await cycle(sys);
  assert.equal((await sys.tracker.snapshot()).tasks.filter(t => t.title === 'Rewrite the importer').length, 1, 'not captured twice');
  write(encoded, corruptAt);
  await cycle(sys);
  assert.equal((await sys.tracker.snapshot()).tasks.length, 4, 'both broken records recovered');
  assert(!degraded(sys.observer, A), 'coverage recovers once every record has been read');
  assert.equal(an.calls.filter(c => c.event.text === 'Rewrite the importer').length, 1, 'interpreted once');
  return 'unparseable and undecodable records kept at their exact offsets (degraded across scans and restart) and captured exactly once when repaired';
}

// L5-1: damage at the *start* of a record, where a rule that decides "is this a record?" from
// the leading byte would conclude there was never a record to keep. Both read paths are covered:
// a short record inside a chunk, and one longer than a chunk that is read on its own. Neither may
// be passed over, and repairing the same bytes must still recover each of them.
async function damagedLeadingBytes({ cycle }) {
  const box = F.sandbox('leading');
  const A = F.conversation(); const fa = box.transcript(A);
  const small = Buffer.from(F.line(F.user('Rename the sidebar label')));
  const smallBroken = Buffer.from(small);
  smallBroken[0] = 0x58; // 'X' in place of '{': decodable, not JSON, no longer "looks like" a record
  const big = Buffer.from(F.line(F.user(`Import the backlog: ${'b'.repeat(400 * 1024)}`)));
  const bigBroken = Buffer.from(big);
  bigBroken[0] = 0xff; // not even decodable, and again at the very first byte

  F.append(fa, F.user('Before the damaged records'));
  const smallAt = fs.statSync(fa).size;
  fs.appendFileSync(fa, smallBroken);
  const bigAt = fs.statSync(fa).size;
  fs.appendFileSync(fa, bigBroken);
  F.append(fa, F.user('After the damaged records'));
  F.link(box, { tmux: '5', sessionId: A, transcriptPath: fa });

  const an = F.scriptedAnalyzer();
  // 128 KiB chunks: the small record is read inside a chunk, the 400 KiB one on its own.
  const open = async () => {
    const tracker = await createTaskTracker({ file: box.tasksFile, analyze: an.analyze });
    const observer = createTaskObserver({ tracker, linksDir: box.links, transcriptRoot: box.root, stateFile: box.stateFile, chunkBytes: 128 * 1024 });
    return { tracker, observer };
  };
  let sys = await open();
  await settle(sys, cycle, 4);
  assert.deepEqual((await sys.tracker.snapshot()).tasks.map(t => t.title).sort(),
    ['After the damaged records', 'Before the damaged records'], 'the records around the damaged ones are captured');
  assert(degraded(sys.observer, A), 'a record damaged at its first byte still leaves coverage degraded');
  assert.deepEqual(unreadOf(box, A).map(u => ({ offset: u.offset, length: u.length })),
    [{ offset: smallAt, length: smallBroken.length }, { offset: bigAt, length: bigBroken.length }],
    'both damaged records are kept at their exact positions, from both read paths');

  // Restart: still kept, nothing captured twice, the cursor is not past them as consumed.
  sys = await open();
  assert(degraded(sys.observer, A), 'restart: degraded before any scan');
  await settle(sys, cycle, 4);
  assert.equal(unreadOf(box, A).length, 2, 'restart: both kept');
  assert.equal((await sys.tracker.snapshot()).tasks.length, 2, 'restart: no duplicates');

  // Repaired in place: each is recovered exactly once, from the list and not from the cursor.
  const write = (bytes, at) => { const fd = fs.openSync(fa, 'r+'); fs.writeSync(fd, bytes, 0, bytes.length, at); fs.closeSync(fd); };
  write(small, smallAt);
  await settle(sys, cycle, 2);
  let titles = (await sys.tracker.snapshot()).tasks.map(t => t.title);
  assert.equal(titles.filter(t => t === 'Rename the sidebar label').length, 1, 'the repaired short record is captured exactly once');
  assert(degraded(sys.observer, A), 'the record still damaged keeps coverage degraded');
  write(big, bigAt);
  await settle(sys, cycle, 2);
  titles = (await sys.tracker.snapshot()).tasks.map(t => t.title);
  assert.equal(titles.filter(t => t.startsWith('Import the backlog')).length, 1, 'the repaired long record is captured exactly once');
  assert.equal(titles.length, 4, 'nothing was lost and nothing duplicated');
  assert(!degraded(sys.observer, A), 'coverage recovers once both have been read');
  await settle(sys, cycle, 2);
  assert.equal((await sys.tracker.snapshot()).tasks.length, 4, 'no second capture after recovery');
  return 'records damaged at their very first byte (chunked and whole-record paths) were kept at their exact offsets across scans and restart, then captured exactly once when repaired';
}

// L5-1: the sibling of the oversized case. The record is small enough to hold, but the read does
// not return all of its bytes, so this build did not read it: it must be kept and retried, not
// skipped with the cursor advanced past it.
async function shortWholeRecordRead({ cycle }) {
  const box = F.sandbox('shortread');
  const A = F.conversation(); const fa = box.transcript(A);
  const wide = `Needs one whole read: ${'z'.repeat(600 * 1024)}`;
  F.append(fa, F.user('Before the whole-record read'));
  const wideAt = fs.statSync(fa).size;
  F.append(fa, F.user(wide));
  const wideLength = fs.statSync(fa).size - wideAt;
  F.append(fa, F.user('After the whole-record read'));
  F.link(box, { tmux: '5', sessionId: A, transcriptPath: fa });
  const an = F.scriptedAnalyzer();
  let short = true;
  // Only the one read that asks for the whole record (the chunks are 256 KiB) comes back short.
  const fsImpl = F.shortReadFs({ when: length => short && length > 512 * 1024 });
  const open = async () => {
    const tracker = await createTaskTracker({ file: box.tasksFile, analyze: an.analyze, fsImpl });
    const observer = createTaskObserver({ tracker, linksDir: box.links, transcriptRoot: box.root, stateFile: box.stateFile, fsImpl, chunkBytes: 256 * 1024 });
    return { tracker, observer };
  };
  let sys = await open();
  await settle(sys, cycle, 4);
  const title = wide.slice(0, 150);
  let titles = (await sys.tracker.snapshot()).tasks.map(t => t.title);
  assert.deepEqual(titles.filter(t => t !== title).sort(), ['After the whole-record read', 'Before the whole-record read'],
    'the records around it are captured');
  assert.equal(titles.filter(t => t === title).length, 0, 'the record that was not read whole is not captured');
  assert(degraded(sys.observer, A), 'coverage is degraded while it is unread');
  assert.deepEqual(unreadOf(box, A).map(u => ({ offset: u.offset, length: u.length })), [{ offset: wideAt, length: wideLength }],
    'the record that could not be read whole is kept durably, at its exact position');

  // Restart while the read still fails: kept, and nothing is captured twice.
  sys = await open();
  assert(degraded(sys.observer, A), 'restart: still degraded before any scan');
  await settle(sys, cycle, 4);
  assert.equal(unreadOf(box, A).length, 1, 'restart: still kept');
  assert.equal((await sys.tracker.snapshot()).tasks.length, 2, 'restart: no duplicates');

  // The read works this time: the retry captures it exactly once and coverage recovers.
  short = false;
  await settle(sys, cycle, 4);
  titles = (await sys.tracker.snapshot()).tasks.map(t => t.title);
  assert.equal(titles.filter(t => t === title).length, 1, 'recovered exactly once');
  assert(!degraded(sys.observer, A), 'coverage recovers');
  assert.equal(unreadOf(box, A).length, 0, 'the unread list is empty again');
  await settle(sys, cycle, 2);
  assert.equal((await sys.tracker.snapshot()).tasks.length, 3, 'no second capture after recovery');
  assert.equal(an.calls.filter(c => c.event.text.startsWith('Needs one whole read')).length, 1, 'interpreted once');
  return 'a record held whole but not read whole was kept at its exact position (degraded across scans and restart) and captured exactly once when the read succeeded';
}

// L7-1: one request written past the head that the document keeps inline. The text is kept whole
// beside the store at capture, so both readers have to read it back: the analyzer must be handed
// the message the person wrote (or a request past the head is handed to nobody and becomes no
// task), and the unread remainder shown in the panel must come from the same place.
async function requestsPastTheInlineHead({ cycle }) {
  const HEAD = 'Request A: rename the export button.';
  const TAIL = 'Request Z: also migrate the archive tables.';
  const text = `${HEAD}\n${'background detail '.repeat(Math.ceil((INLINE_TEXT + 8 * 1024) / 18))}\n${TAIL}`;
  const tailAt = text.indexOf(TAIL);
  assert(tailAt > INLINE_TEXT, 'the trailing request sits past the inline head');

  // An analyzer that reads a bounded part of what it is given, like the shipped adapter, and
  // records what that was.
  const seen = [];
  const readsTo = chars => async event => {
    seen.push(event.text);
    return { requests: [{ title: 'Rename the export button', size: 'small' }], completions: [], truncated: true, readChars: chars };
  };
  const open = async (box, analyze) => {
    const tracker = await createTaskTracker({ file: box.tasksFile, analyze });
    const observer = createTaskObserver({ tracker, linksDir: box.links, transcriptRoot: box.root, stateFile: box.stateFile });
    return { tracker, observer };
  };
  const seed = (label, tmux) => {
    const box = F.sandbox(label);
    const conv = F.conversation();
    F.append(box.transcript(conv), F.user(text));
    F.link(box, { tmux, sessionId: conv, transcriptPath: box.transcript(conv) });
    return box;
  };

  const box = seed('inline-head', '5');
  let sys = await open(box, readsTo(HEAD.length + 1));
  await settle(sys, cycle, 3);
  assert.equal(seen.length, 1, 'the request was interpreted once');
  assert.equal(seen[0].length, text.length, 'the analyzer is handed the whole request, not its inline head');
  assert(seen[0].includes(TAIL), 'including the request written past that head');
  let snap = await sys.tracker.snapshot();
  const read = snap.tasks.find(t => t.title === 'Rename the export button');
  const rest = snap.tasks.find(t => t.partial);
  assert(read && rest && read.id !== rest.id, 'the read request and the unresolved original are separate tasks');
  assert.equal(rest.status, 'open', 'the original stays unresolved while part of it is unread');
  assert.equal(rest.unread.chars, text.length - (HEAD.length + 1), 'every unread character is accounted for');
  const raw = path.join(path.dirname(box.tasksFile), 'raw');
  assert.equal(fs.readFileSync(path.join(raw, fs.readdirSync(raw)[0]), 'utf8'), text, 'the request is kept whole beside the store');

  // The preview comes from the kept text too. The shipped adapter reads far less than the inline
  // head, but the tracker must not depend on one analyzer's cap: with the unread window starting
  // past that head, the trailing request is exactly what the panel has to show.
  const box2 = seed('inline-preview', '6');
  sys = await open(box2, readsTo(tailAt));
  await settle(sys, cycle, 3);
  snap = await sys.tracker.snapshot();
  let tail = snap.tasks.find(t => t.partial);
  assert(tail.unread.preview.startsWith(TAIL), 'the panel shows the request written past the inline head');
  assert.equal(tail.unread.chars, text.length - tailAt);

  // Restart: nothing is excluded or duplicated, and the remainder is still readable.
  const ids = snap.tasks.map(t => t.id).sort();
  const restarted = await open(box2, readsTo(tailAt));
  snap = await restarted.tracker.snapshot();
  assert.deepEqual(snap.tasks.map(t => t.id).sort(), ids, 'restart: the same tasks, none excluded');
  tail = snap.tasks.find(t => t.partial);
  assert(tail.unread.preview.startsWith(TAIL), 'restart: the trailing request is still recoverable');
  assert.equal(tail.unread.chars, text.length - tailAt);
  assert.equal(seen.length, 2, 'restart: nothing interpreted again');

  // If the kept text cannot be read, the head is still never analysed as if it were the whole
  // message: that is a read failure, so the request stays open and visible and is retried.
  const box3 = F.sandbox('inline-missing');
  const t3 = await createTaskTracker({ file: box3.tasksFile, analyze: readsTo(10) });
  const [key] = await t3.capture([{ id: 'u1', role: 'user', conversationId: 'c', projectId: 'alpha', text, at: 1 }]);
  const raw3 = path.join(path.dirname(box3.tasksFile), 'raw');
  fs.rmSync(path.join(raw3, fs.readdirSync(raw3)[0]));
  const outcome = await t3.process(key);
  assert.equal(outcome.status, 'failed', 'an unreadable kept text is a failure, not a short message');
  assert.match(String(outcome.error), /could not be read/);
  const only = (await t3.snapshot()).tasks;
  assert.equal(only.length, 1);
  assert.equal(only[0].status, 'open', 'the request stays open and visible');
  assert.equal(only[0].analysis, 'failed');
  assert.equal(seen.length, 2, 'the head was never handed to the analyzer in its place');
  return 'a request written past the inline head reached the analyzer whole and stayed recoverable in the unread remainder, across a restart; an unreadable kept text fails visibly instead of passing off the head as the message';
}

async function unreadRecords(helpers) {
  const big = await oversizedRecords(helpers);
  const broken = await unparseableRecords(helpers);
  const leading = await damagedLeadingBytes(helpers);
  const partial = await shortWholeRecordRead(helpers);
  const inline = await requestsPastTheInlineHead(helpers);
  return `${big}; ${broken}; ${leading}; ${partial}; ${inline}`;
}

module.exports = {
  unreadRecords, oversizedRecords, unparseableRecords, damagedLeadingBytes, shortWholeRecordRead, requestsPastTheInlineHead,
};
