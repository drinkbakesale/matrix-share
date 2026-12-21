'use strict';
// A7-1: a transcript path is checked where its link is read, but the conversation remembers the
// resolved path and the kernel resolves that string again on every stat and open. So the question
// these cases ask is not "was this path valid once" but "is it valid now": after the link was
// accepted, the transcript file can become a symlink out of the Claude transcript folder, a
// folder above it can, the link can be gone entirely with only the state file left after a
// restart, and a remembered unread record can be retried through any of those. Nothing outside
// the folder may be read, the conversation's existing tasks must survive, the refusal must be
// visible, and the conversation must recover when its real transcript comes back.
//
// Called from tests/task-collector-cases.js (collector_provenance and collector_recovery);
// `build` and `cycle` are passed in so these files do not require each other. Every symlink here
// is created inside the test's own temporary sandbox.

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { createTaskTracker } = require('../server/lib/task-tracker');
const { createTaskObserver } = require('../server/lib/task-observer');
const F = require('./task-fixtures');

const PLANTED = 'Request planted outside the transcript folder';
const refused = (observer, id) => observer.health().problems.some(p => p.conversationId === id && p.status === 'rejected');
const titles = async tracker => (await tracker.snapshot()).tasks.map(t => t.title).sort();
const sawPlanted = an => an.calls.filter(c => String(c.event.text).includes(PLANTED)).length;

// A transcript, outside the transcript folder, named exactly like the conversation's own file so
// that only the containment check can refuse it.
function plant(box, id, where) {
  const dir = path.join(box.dir, where);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  F.append(file, F.user(PLANTED));
  return { dir, file };
}

// (a) the transcript file itself becomes a symlink out of the folder, and (e) recovery when the
// real one comes back: reading resumes from the saved cursor, with nothing read twice.
async function escapedFile({ build, cycle }) {
  const box = F.sandbox('escape-file');
  const A = F.conversation();
  const fa = box.transcript(A);
  F.append(fa, F.user('Genuine request in the transcript folder'));
  F.link(box, { tmux: '5', sessionId: A, transcriptPath: fa });
  const an = F.scriptedAnalyzer();
  const sys = await build(box, an.analyze);
  await cycle(sys);
  assert.deepEqual(await titles(sys.tracker), ['Genuine request in the transcript folder'], 'the genuine request became a task');
  const callsBefore = an.calls.length;

  // Swap the file for a symlink leading outside, keeping the real one aside (same inode) so the
  // recovery below resumes from the cursor rather than re-reading.
  const planted = plant(box, A, 'outside');
  const aside = path.join(box.dir, `kept-${A}.jsonl`);
  fs.renameSync(fa, aside);
  fs.symlinkSync(planted.file, fa);
  await cycle(sys);
  assert.equal(sawPlanted(an), 0, 'no record from outside the transcript folder reaches the analyzer');
  assert.equal(an.calls.length, callsBefore, 'nothing new was interpreted at all');
  assert.deepEqual(await titles(sys.tracker), ['Genuine request in the transcript folder'], 'the existing task survives and nothing outside becomes one');
  assert(refused(sys.observer, A), 'the refused path is reported in health');
  assert.equal(sys.observer.health().rejectedConversations, 1, 'and counted beside the rejected links');

  // (e) The real transcript returns and gains a record: reading resumes from the saved cursor.
  fs.unlinkSync(fa);
  fs.renameSync(aside, fa);
  F.append(fa, F.user('A request written after the escape was refused'));
  await cycle(sys);
  assert.deepEqual(await titles(sys.tracker),
    ['A request written after the escape was refused', 'Genuine request in the transcript folder'], 'reading resumed, nothing captured twice');
  assert.equal(sawPlanted(an), 0, 'and still nothing from outside');
  assert(!refused(sys.observer, A), 'health no longer reports a refusal');
  assert.equal(sys.observer.health().rejectedConversations, 0);
  return box;
}

// (b) the path string is untouched; a folder above the transcript becomes the symlink.
async function escapedAncestor({ build, cycle }) {
  const box = F.sandbox('escape-ancestor');
  const B = F.conversation();
  const folder = '-Users-me-Projects-beta';
  const fb = box.transcript(B, folder);
  F.append(fb, F.user('Genuine beta request'));
  F.link(box, { tmux: '6', sessionId: B, transcriptPath: fb, project: 'beta' });
  const an = F.scriptedAnalyzer();
  const sys = await build(box, an.analyze);
  await cycle(sys);
  assert.deepEqual(await titles(sys.tracker), ['Genuine beta request']);
  const callsBefore = an.calls.length;

  const planted = plant(box, B, 'elsewhere');
  const dir = path.dirname(fb);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.symlinkSync(planted.dir, dir); // the transcript's own folder now leads outside the root
  assert.equal(fs.realpathSync(fb), fs.realpathSync(planted.file), 'the unchanged path now names the outside file');
  await cycle(sys);
  assert.equal(sawPlanted(an), 0, 'a swapped ancestor folder is refused too');
  assert.equal(an.calls.length, callsBefore, 'nothing new was interpreted');
  assert.deepEqual(await titles(sys.tracker), ['Genuine beta request'], 'the existing task survives');
  assert(refused(sys.observer, B), 'the refusal is reported');
}

// (d) a remembered unread record is not retried through an escaped path, and stays unread.
async function escapedUnreadRetry({ cycle }) {
  const KiB = 1024;
  const box = F.sandbox('escape-unread');
  const C = F.conversation();
  const fc = box.transcript(C);
  F.append(fc, F.user('Before the big one'), F.user(`Too big for now: ${'y'.repeat(128 * KiB)}`), F.user('After the big one'));
  F.link(box, { tmux: '7', sessionId: C, transcriptPath: fc });
  const an = F.scriptedAnalyzer();
  const withCeiling = async limit => {
    const tracker = await createTaskTracker({ file: box.tasksFile, analyze: an.analyze });
    const observer = createTaskObserver({ tracker, linksDir: box.links, transcriptRoot: box.root, stateFile: box.stateFile, maxRecordBytes: limit, chunkBytes: 32 * KiB });
    return { tracker, observer };
  };
  const settle = async sys => { for (let i = 0; i < 6; i += 1) await cycle(sys); };
  let sys = await withCeiling(64 * KiB);
  await settle(sys);
  const unread = () => (JSON.parse(fs.readFileSync(box.stateFile, 'utf8')).conversations[C].unread || []);
  assert.equal(unread().length, 1, 'the oversized record is remembered as unread');
  assert.deepEqual(await titles(sys.tracker), ['After the big one', 'Before the big one']);

  // The path escapes, and the ceiling rises so the record would otherwise be read now.
  const planted = plant(box, C, 'outside');
  fs.rmSync(fc);
  fs.symlinkSync(planted.file, fc);
  sys = await withCeiling(8 * 1024 * KiB);
  await settle(sys);
  assert.equal(sawPlanted(an), 0, 'the retry does not read through an escaped path');
  assert.equal(unread().length, 1, 'and the unread record stays on the list');
  assert.deepEqual(await titles(sys.tracker), ['After the big one', 'Before the big one'], 'no task from outside, none lost');
  assert(refused(sys.observer, C), 'the refusal is reported for the unread retry too');
}

// An fs whose promise API performs one swap at the exact moment `on` names, so the escape lands
// between the containment check and the read it guards rather than between two scans. 'realpath'
// fires once the check has resolved the conversation's path; 'stat' fires once a path has been
// stat'ed. Nothing else is faulty, and the swap only touches the test's own sandbox.
function swappingFs({ on, at, swap }) {
  const base = fs.promises;
  let fired = false;
  const fire = (hook, p) => { if (!fired && hook === on && p === at) { fired = true; swap(); } };
  return {
    ...fs,
    promises: {
      ...base,
      async realpath(p, ...rest) { const r = await base.realpath(p, ...rest); fire('realpath', p); return r; },
      async stat(p, ...rest) { const r = await base.stat(p, ...rest); fire('stat', p); return r; },
      async open(p, ...rest) {
        const handle = await base.open(p, ...rest);
        return {
          stat: (...a) => handle.stat(...a),
          read: (buf, offset, length, position) => handle.read(buf, offset, length, position),
          close: () => handle.close(),
        };
      },
    },
  };
}

// The window the between-scan cases cannot see: the check says yes, and what the path leads to
// changes before the bytes are read. Both ends of that window are covered — a swap that lands
// before the file is opened, and one that lands after it has been identified — and in both the
// bytes that arrive must be the ones the check approved, or none at all.
async function escapedBetweenCheckAndRead({ build, cycle }) {
  const genuine = `A genuine later request, ${'padding '.repeat(10)}done`; // longer than the planted line
  for (const on of ['realpath', 'stat']) {
    const box = F.sandbox(`escape-race-${on}`);
    const C = F.conversation();
    const fc = box.transcript(C);
    F.append(fc, F.user('Genuine first request'));
    const link = F.link(box, { tmux: '9', sessionId: C, transcriptPath: fc });
    const an = F.scriptedAnalyzer();
    let sys = await build(box, an.analyze);
    await cycle(sys);
    assert.deepEqual(await titles(sys.tracker), ['Genuine first request'], `${on}: the genuine request became a task`);
    const real = fs.realpathSync(fc);

    // The outside file keeps the same prefix, so the saved cursor lands on a record boundary in
    // it too: whichever end of the window leaks, a whole planted record is what gets read.
    const outside = path.join(box.dir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const planted = path.join(outside, `${C}.jsonl`);
    fs.copyFileSync(fc, planted);
    F.append(planted, F.user(PLANTED));
    fs.unlinkSync(link); // only the remembered path is left, so the only realpath is the check's
    F.append(fc, F.user(genuine)); // the genuine file grew, so there is something to read
    const swap = () => { fs.rmSync(fc); fs.symlinkSync(planted, fc); };
    sys = await build(box, an.analyze, { fsImpl: swappingFs({ on, at: real, swap }) });
    await cycle(sys);

    assert.equal(sawPlanted(an), 0, `${on}: a swap inside the check-to-read window is never read`);
    const after = await titles(sys.tracker);
    assert(!after.some(t => t.includes(PLANTED)), `${on}: nothing planted became a task`);
    assert(after.includes('Genuine first request'), `${on}: the existing task survives`);
    if (on === 'realpath') assert(refused(sys.observer, C), 'realpath: the refusal is reported');
    // A swap that lands after the file is identified cannot reach the handle, so the genuine
    // record that was already there is still captured from it.
    else assert(after.includes(genuine), 'stat: reading the identified file is unaffected');
  }
  return 'refused a swap landing between the containment check and the open, and read only the identified file when one landed after it';
}

async function escapedAfterValidation(helpers) {
  await escapedFile(helpers);
  await escapedAncestor(helpers);
  await escapedUnreadRetry(helpers);
  const race = await escapedBetweenCheckAndRead(helpers);
  return `refused an escaped transcript file, an escaped ancestor folder and an escaped unread retry without reading or interpreting a byte of them, kept existing tasks, reported each refusal, and resumed from the cursor when the real transcript returned; ${race}`;
}

// (c) restart: the escape is already in place and the link is gone, so the conversation is known
// only from the persisted state. Restored state is not trusted because it was once validated.
async function escapedAcrossRestart({ build, cycle }) {
  const box = F.sandbox('escape-restart');
  const D = F.conversation();
  const fd = box.transcript(D);
  F.append(fd, F.user('Genuine request before the restart'));
  const link = F.link(box, { tmux: '8', sessionId: D, transcriptPath: fd });
  const an = F.scriptedAnalyzer();
  let sys = await build(box, an.analyze);
  await cycle(sys);
  const before = (await sys.tracker.snapshot()).tasks.map(t => t.id).sort();
  assert.equal(before.length, 1, 'the genuine request became a task before the restart');
  const cursorOf = () => JSON.parse(fs.readFileSync(box.stateFile, 'utf8')).conversations[D];
  const cursor = cursorOf();

  const planted = plant(box, D, 'outside');
  fs.rmSync(fd);
  fs.symlinkSync(planted.file, fd);
  fs.unlinkSync(link); // no link record at all: only the state file knows this conversation

  sys = await build(box, an.analyze); // a new tracker and observer, reading the persisted state
  assert(!refused(sys.observer, D), 'nothing is refused before a scan has looked');
  await cycle(sys);
  assert.equal(sawPlanted(an), 0, 'a conversation restored from the state file is checked before its first read');
  assert.deepEqual((await sys.tracker.snapshot()).tasks.map(t => t.id).sort(), before, 'the tasks captured before the restart are still there');
  assert(refused(sys.observer, D), 'the refusal is reported after the restart');
  const now = cursorOf();
  assert.deepEqual({ offset: now.offset, ino: now.ino, generation: now.generation },
    { offset: cursor.offset, ino: cursor.ino, generation: cursor.generation }, 'the cursor did not move over an unread escape');
  return 'a conversation known only from the state file was checked before its first read after a restart, so nothing outside the transcript folder was read, and its tasks survived';
}

module.exports = {
  escapedAfterValidation, escapedAcrossRestart, escapedFile, escapedAncestor, escapedUnreadRetry, escapedBetweenCheckAndRead,
};
