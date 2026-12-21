'use strict';
// Handoff scenarios. The collision service, handoff state machine, note channel, hook and relay are
// all the shipped code: evidence comes from the real hook, typing goes through the real session
// relay into a spy at the pane boundary, the clock is injected, and the two clients run in Chromium.

const fs = require('fs');
const path = require('path');
const E = require('./env.cjs');
const U = require('./ui.cjs');

const { Lab, SESSIONS, makeRepo, agree } = E;
const CLIENT_NAMES = ['desktop', 'phone'];
const NOTE = 'Changed the CSV parser in src/a.js to decode as UTF-8 (naïve → 日本語) because the old code mangled non-ASCII.\nReason: preserve UTF-8.\nRemaining: run the parser tests and re-check src/b.js.';
const DEADLINE = 5 * 60 * 1000;

async function handoffLab(label, { files = ['src/a.js', 'src/b.js'], wrapRelay } = {}) {
  const lab = new Lab(label);
  lab.repo = makeRepo(lab.root, 'proj', ['src/a.js', 'src/b.js', 'src/c.js']);
  lab.session('A', { project: 'alpha', cwd: lab.repo }); lab.session('B', { project: 'beta', cwd: lab.repo });
  if (wrapRelay) lab.relay = lab.makeRelay(wrapRelay);
  for (const f of files) for (const n of ['A', 'B']) await lab.runHook('post', n, { file: f });
  lab.svc = lab.service();
  return lab;
}
const collisionOf = async lab => (await lab.svc.snapshot()).collisions[0];
async function ask(lab, keeper, svc = lab.svc) { const c = (await svc.snapshot()).collisions[0]; return svc.request({ id: c.id, keeper: SESSIONS[keeper].uuid, revision: c.revision }); }
const opsOf = lab => lab.store().readOps().ops;
const opFile = (lab, id) => JSON.parse(fs.readFileSync(path.join(lab.home, 'collisions', 'ops', `${id}.json`), 'utf8'));
const notePathOf = (lab, id) => lab.store().noteFile(id);
// The giver submits a note: it Writes the file, and the shipped hook sees the successful Write.
async function submit(lab, op, doc, { by = 'B', hook = true, raw } = {}) {
  const file = notePathOf(lab, op.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw !== undefined ? raw : JSON.stringify(doc));
  if (hook) await lab.runHook('post', by, { tool: 'Write', file, cwd: lab.repo });
  return file;
}
const validDoc = (op, note = NOTE) => ({ operationId: op.id, revision: op.revision, note });
const keeperMessages = (lab, keeper = 'A') => lab.typedTo(keeper).filter(t => t.text.startsWith('Matrix handoff h-'));

// ── handoff_success: the whole flow, started and watched from each client; either session can be the keeper ──
async function handoff_success({ artifactDir }) {
  const browser = await U.launch();
  const runs = {};
  try {
    for (const [client, keeper] of [['desktop', 'A'], ['phone', 'B']]) {
      const giver = keeper === 'A' ? 'B' : 'A';
      const lab = await handoffLab(`hs-${client}`);
      const ui = await U.startUi({ lab, sessions: [{ name: 'sess-a', label: 'alpha' }, { name: 'sess-b', label: 'beta' }], service: lab.svc });
      const h = await U.openClient(browser, ui, client);
      try {
        await U.pick(h, 'sess-a');
        await h.page.evaluate(() => collisionUi.refresh());
        const keepers = await E.until(async () => { const k = await h.page.$$eval('.collision-keep', els => els.map(e => e.getAttribute('data-keeper'))); return k.length === 2 ? k : null; }, { what: 'keeper buttons' });
        await h.page.click(`.collision-keep[data-keeper="${SESSIONS[keeper].uuid}"]`);
        await E.until(() => opsOf(lab).length === 1, { what: 'operation created' });
        await lab.svc.whenIdle();
        const op1 = opsOf(lab)[0];
        const prompt = (lab.typedTo(giver)[0] || {}).text || '';
        await h.page.evaluate(() => collisionUi.refresh());
        const waiting = await E.until(async () => { const t = await h.page.evaluate(() => document.getElementById('collision-banner').textContent); return /Waiting for/.test(t) ? t : null; }, { what: 'waiting banner' });
        await submit(lab, op1, validDoc(op1), { by: giver });
        await h.page.evaluate(() => collisionUi.refresh());
        await E.until(() => opFile(lab, op1.id).state !== 'note_requested', { what: 'note consumed' });
        await lab.svc.whenIdle();
        await h.page.evaluate(() => collisionUi.refresh());
        const done = await E.until(async () => { const t = await h.page.evaluate(() => document.getElementById('collision-banner').textContent); return /Done: the note was typed into/.test(t) ? t : null; }, { what: 'done banner' });
        await h.page.screenshot({ path: path.join(artifactDir, `handoff-${client}-done.png`) });
        const final = opFile(lab, op1.id);
        const keeperMsgs = keeperMessages(lab, keeper);
        runs[client] = {
          keeper, buttons: keepers.sort().join() === [SESSIONS.A.uuid, SESSIONS.B.uuid].sort().join(),
          scoped: ['src/a.js', 'src/b.js'].every(f => prompt.includes(JSON.stringify(f))) && !prompt.includes('src/c.js') && prompt.includes(SESSIONS[keeper].tmux) && prompt.includes(op1.id) && prompt.includes(notePathOf(lab, op1.id))
            && /what you changed .* and why/.test(prompt) && /ONLY those files/.test(prompt) && prompt.includes(op1.revision),
          continues: /carry on with everything else/.test(prompt), intact: keeperMsgs.length === 1 && keeperMsgs[0].text.includes(NOTE) && keeperMsgs[0].text.includes(SESSIONS[giver].tmux) && keeperMsgs[0].text.includes(lab.repo) && keeperMsgs[0].text.includes('src/a.js'),
          keeperRight: keeperMsgs.length === 1, giverCalls: lab.typedTo(giver).length, keeperCalls: lab.typedTo(keeper).length, order: final.history.map(x => x.state), persisted: final.state === 'done',
          uiDone: /Done/.test(done) && /Waiting for/.test(waiting), onlyGiverAsked: lab.typed.filter(t => t.text.startsWith('Matrix handoff request')).length === 1,
        };
        fs.writeFileSync(path.join(artifactDir, `handoff-${client}.json`), JSON.stringify({ prompt, keeperMessage: keeperMsgs[0], history: final.history, banner: done }, null, 2));
      } finally { await h.context.close(); await ui.close(); }
    }
  } finally { await browser.close(); }
  const v = CLIENT_NAMES.map(n => runs[n]);
  return {
    giverPromptScoped: v.every(x => x.scoped), giverToldContinueOtherWork: v.every(x => x.continues), actualNoteDeliveredIntact: v.every(x => x.intact), keeperIsA: runs.desktop.keeper === 'A' && runs.desktop.keeperRight && runs.desktop.keeperCalls === 1,
    transitionOrder: agree(v, x => x.order), giverCalls: agree(v, x => x.giverCalls), keeperCalls: agree(v, x => x.keeperCalls), persistedDone: v.every(x => x.persisted),
    bothClientsCanChooseKeeper: v.every(x => x.buttons && x.keeperRight), uiDone: v.every(x => x.uiDone),
  };
}

// ── handoff_missing ──
async function handoff_missing({ artifactDir }) {
  const lab = await handoffLab('hm');
  const r = await ask(lab, 'A'); await lab.svc.whenIdle();
  const op = opsOf(lab)[0];
  lab.clock.advance(DEADLINE + 1000);
  await lab.svc.tick();
  const failed = opFile(lab, op.id);
  // a late, valid note for the expired operation
  await submit(lab, op, validDoc(op), { by: 'B' });
  await lab.svc.tick(); await lab.svc.whenIdle();
  const afterLate = opFile(lab, op.id);
  const noteEvents = lab.store().readEvents({ now: lab.clock.now() }).events.filter(e => e.kind === 'note');
  const restarted = lab.service(); await restarted.resume();
  const survived = opFile(lab, op.id);
  const browser = await U.launch(); const shown = {};
  try {
    const ui = await U.startUi({ lab, sessions: [{ name: 'sess-a', label: 'alpha' }, { name: 'sess-b', label: 'beta' }], service: restarted });
    try {
      for (const client of CLIENT_NAMES) {
        const h = await U.openClient(browser, ui, client);
        await U.pick(h, 'sess-b');
        shown[client] = await E.until(async () => { const t = await h.page.evaluate(() => document.getElementById('collision-banner').textContent); return /Handoff failed: no valid handoff note was submitted/.test(t) ? t : null; }, { what: `${client} failure banner` });
        await h.page.screenshot({ path: path.join(artifactDir, `missing-${client}.png`) });
        await h.context.close();
      }
    } finally { await ui.close(); }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(artifactDir, 'missing.json'), JSON.stringify({ failed, afterLate, noteEvents, shown }, null, 2));
  return { state: failed.state, reasonVisible: Boolean(failed.failure) && CLIENT_NAMES.every(c => shown[c].includes(failed.failure)), keeperCalls: lab.typedTo('A').length,
    lateNoteIgnored: afterLate.state === 'failed' && noteEvents.length === 0 && keeperMessages(lab).length === 0, failureSurvivesRestart: survived.state === 'failed' && survived.failure === failed.failure && r.status === 202 };
}

// ── handoff_provenance ──
async function handoff_provenance({ artifactDir }) {
  const cases = {
    wrongGiver: async (lab, op) => submit(lab, op, validDoc(op), { by: 'A' }),
    wrongOperation: async (lab, op) => submit(lab, op, { ...validDoc(op), operationId: 'h-0000000000000000' }),
    staleRevision: async (lab, op) => submit(lab, op, { ...validDoc(op), revision: '0000000000000000' }),
    noGiverHook: async (lab, op) => { const f = await submit(lab, op, validDoc(op), { hook: false }); fs.chmodSync(f, 0); return f; },
    symlink: async (lab, op) => {
      const secret = path.join(lab.root, 'elsewhere-secret.json'); fs.writeFileSync(secret, JSON.stringify(validDoc(op, 'SECRET CONTENT FROM ANOTHER FILE')));
      fs.mkdirSync(path.dirname(notePathOf(lab, op.id)), { recursive: true }); fs.symlinkSync(secret, notePathOf(lab, op.id));
      await lab.runHook('post', 'B', { tool: 'Write', file: notePathOf(lab, op.id), cwd: lab.repo });
    },
    // the giver's genuine submission is overwritten afterwards by another session (with its hook) or by anything (no hook)
    replacedByNonGiver: async (lab, op) => { await submit(lab, op, validDoc(op, 'ORIGINAL GIVER NOTE'), { by: 'B' }); await submit(lab, op, validDoc(op, 'REPLACEMENT BY NON-GIVER'), { by: 'A' }); },
    replacedNoHook: async (lab, op) => { await submit(lab, op, validDoc(op, 'ORIGINAL GIVER NOTE'), { by: 'B' }); await submit(lab, op, validDoc(op, 'REPLACEMENT BY NON-GIVER'), { hook: false }); },
    empty: async (lab, op) => submit(lab, op, validDoc(op, '   ')),
    malformed: async (lab, op) => submit(lab, op, null, { raw: '{"operationId": ' }),
    control: async (lab, op) => submit(lab, op, validDoc(op, 'looks fine\u0007but is not')),
    tooLong: async (lab, op) => submit(lab, op, validDoc(op, 'z'.repeat(4001))),
  };
  const out = { invalidDelivered: 0, visible: true, read: false, details: {} };
  for (const [name, act] of Object.entries(cases)) {
    const lab = await handoffLab(`hp-${name}`, { files: ['src/a.js'] });
    await ask(lab, 'A'); await lab.svc.whenIdle();
    const op = opsOf(lab)[0];
    await act(lab, op);
    await lab.svc.tick(); await lab.svc.whenIdle();
    const mid = opFile(lab, op.id);
    lab.clock.advance(DEADLINE + 1000); await lab.svc.tick(); await lab.svc.whenIdle();
    const end = opFile(lab, op.id);
    out.invalidDelivered += keeperMessages(lab).length + lab.typed.filter(t => /SECRET CONTENT|REPLACEMENT BY NON-GIVER|ORIGINAL GIVER NOTE/.test(t.text)).length;
    const rejectionExpected = !['wrongGiver', 'noGiverHook'].includes(name);
    const visible = end.state === 'failed' && /no valid handoff note/.test(end.failure) && (!rejectionExpected || (mid.rejected.length >= 1 && Boolean(mid.rejected[0].reason)));
    out.visible = out.visible && visible;
    if (name === 'noGiverHook') out.read = mid.rejected.length > 0 || mid.seenNotes.length > 0;     // a read of the unreadable file would have been recorded as a problem
    out.details[name] = { mid: { state: mid.state, rejected: mid.rejected }, end: { state: end.state, failure: end.failure } };
  }
  // the positive control: a valid note of exactly the maximum length is delivered whole, once
  const lab = await handoffLab('hp-valid', { files: ['src/a.js'] });
  await ask(lab, 'A'); await lab.svc.whenIdle();
  const op = opsOf(lab)[0]; const full = 'y'.repeat(4000);
  await submit(lab, op, validDoc(op, full)); await lab.svc.tick(); await lab.svc.whenIdle();
  const msgs = keeperMessages(lab);
  fs.writeFileSync(path.join(artifactDir, 'provenance.json'), JSON.stringify(out, null, 2));
  return { invalidDeliveredCount: out.invalidDelivered, validDeliveredCount: msgs.length, invalidReasonOrPendingTimeoutVisible: out.visible, arbitraryFileRead: out.read, truncation: !(msgs.length === 1 && msgs[0].text.includes(full)) };
}

// ── handoff_delivery_failure ──
async function handoff_delivery_failure({ artifactDir }) {
  const results = {}; let coordinationLaunches = 0; let wrong = false;
  const note = async (lab, by = 'B') => { await lab.svc.whenIdle(); const op = opsOf(lab)[0]; await submit(lab, op, validDoc(op), { by }); await lab.svc.tick(); await lab.svc.whenIdle(); return op; };
  { const lab = await handoffLab('df-a'); lab.typeFail.set(SESSIONS.B.pane, 'tmux send-keys failed: no space'); await ask(lab, 'A'); await lab.svc.whenIdle(); results.giverRelay = opFile(lab, opsOf(lab)[0].id); coordinationLaunches += lab.launches.length; }
  { const lab = await handoffLab('df-b'); await ask(lab, 'A'); await lab.svc.whenIdle(); lab.typeFail.set(SESSIONS.A.pane, 'the chat is not at an empty input box'); const op = await note(lab); results.keeperRelay = opFile(lab, op.id); coordinationLaunches += lab.launches.length; wrong = wrong || keeperMessages(lab).length > 0; }
  { const lab = await handoffLab('df-c', { wrapRelay: real => ({ ...real, relayLive: async (req, opt) => { if (req.sessionId === SESSIONS.B.uuid) lab.end('B'); return real.relayLive(req, opt); } }) });
    await ask(lab, 'A'); await lab.svc.whenIdle(); results.giverEnded = opFile(lab, opsOf(lab)[0].id); coordinationLaunches += lab.launches.length; wrong = wrong || lab.typed.length > 0; }
  { const lab = await handoffLab('df-d', { wrapRelay: real => ({ ...real, relayLive: async (req, opt) => { if (req.sessionId === SESSIONS.B.uuid) { lab.end('B'); lab.session('F', { project: 'F', cwd: lab.repo, tmuxName: SESSIONS.B.tmux }); } return real.relayLive(req, opt); } }) });
    await ask(lab, 'A'); await lab.svc.whenIdle(); results.giverReused = opFile(lab, opsOf(lab)[0].id); coordinationLaunches += lab.launches.length; wrong = wrong || lab.typed.length > 0; }
  { const lab = await handoffLab('df-e', { wrapRelay: real => ({ ...real, relayLive: async (req, opt) => { if (req.sessionId === SESSIONS.A.uuid) lab.end('A'); return real.relayLive(req, opt); } }) });
    await ask(lab, 'A'); const op = await note(lab); results.keeperEnded = opFile(lab, op.id); coordinationLaunches += lab.launches.length; wrong = wrong || lab.typedTo('A').length > 0; }
  // existing callers keep their behaviour: a conversation that is not open is reopened with --resume
  const legacy = new Lab('df-legacy'); legacy.repo = legacy.root;
  const reopened = await legacy.relay.relay({ sessionId: SESSIONS.E.uuid, cwd: legacy.root, message: 'build question' });
  let liveOnlyRefused = false; try { await legacy.relay.relayLive({ sessionId: SESSIONS.E.uuid, cwd: legacy.root, message: 'x' }); } catch { liveOnlyRefused = true; }
  const legacyOk = reopened.delivered === 'reopened' && legacy.launches.length === 1 && legacy.launches[0].resume === SESSIONS.E.uuid && liveOnlyRefused;
  fs.writeFileSync(path.join(artifactDir, 'delivery-failures.json'), JSON.stringify({ results, legacyLaunches: legacy.launches, coordinationLaunches }, null, 2));
  const all = Object.values(results);
  return { failedStates: all.length === 5 && all.every(o => o.state === 'failed'), reasonsVisible: all.every(o => typeof o.failure === 'string' && o.failure.length > 10), silentDone: all.some(o => o.state === 'done' || o.history.some(h => h.state === 'done')),
    wrongConversationTyped: wrong, coordinationReopens: coordinationLaunches, legacyResumePreserved: legacyOk };
}

// ── handoff_restart_duplicate ──
async function handoff_restart_duplicate({ artifactDir }) {
  const f = {};
  const hang = which => real => ({ ...real, relayLive: (req, opt) => (which(req) ? new Promise(() => {}) : real.relayLive(req, opt)) });
  { // duplicates, a restart while waiting, a newer contested file, a conflicting handoff
    const lab = await handoffLab('rd-main', { files: ['src/a.js'] });
    const c = await collisionOf(lab);
    const both = await Promise.all([1, 2].map(() => lab.svc.request({ id: c.id, keeper: SESSIONS.A.uuid, revision: c.revision })));
    await lab.svc.whenIdle();
    const again = await lab.svc.request({ id: c.id, keeper: SESSIONS.A.uuid, revision: c.revision });
    f.oneOp = opsOf(lab).length === 1 && both.every(r => r.body.operation.id === opsOf(lab)[0].id) && again.body.duplicate === true;
    f.noDup = lab.typedTo('B').length === 1;
    const op = opsOf(lab)[0];
    for (const n of ['A', 'B']) await lab.runHook('post', n, { file: 'src/c.js' });       // a NEWER contested file after the snapshot
    const c2 = await collisionOf(lab);
    const conflicting = await lab.svc.request({ id: c2.id, keeper: SESSIONS.B.uuid, revision: c2.revision });   // the reverse handoff, at the same time
    await lab.svc.whenIdle();
    f.contradictory = lab.typedTo('A').filter(t => t.text.startsWith('Matrix handoff request')).length + (conflicting.status === 409 ? 0 : 1);
    const svc2 = lab.service(); await svc2.resume();                                                      // restart while the note is awaited
    const waiting = opFile(lab, op.id).state === 'note_requested';
    await submit(lab, op, validDoc(op)); await svc2.tick(); await svc2.whenIdle();
    const fin = opFile(lab, op.id);
    f.resumed = waiting && fin.state === 'done' && keeperMessages(lab).length === 1;
    const msg = keeperMessages(lab)[0] ? keeperMessages(lab)[0].text : '';
    f.snapshot = JSON.stringify(fin.files) === JSON.stringify(['src/a.js']) && !msg.includes('src/c.js') && !lab.typedTo('B')[0].text.includes('src/c.js')
      && lab.store().readReminders().map(r => r.rel).join() === 'src/a.js';
  }
  { // a restart while the giver was being asked: nobody knows if it was typed
    const lab = await handoffLab('rd-giver', { files: ['src/a.js'], wrapRelay: hang(r => r.sessionId === SESSIONS.B.uuid) });
    await ask(lab, 'A');
    const before = lab.typed.length;
    lab.relay = lab.makeRelay(); const svc2 = lab.service(); await svc2.resume(); await svc2.tick(); await svc2.whenIdle();
    const op = opsOf(lab)[0];
    f.giverAmbiguous = op.state === 'failed' && /delivery unknown/.test(op.failure) && op.history[0].state === 'requested'; f.resendGiver = lab.typed.length - before;
  }
  { // a restart while the keeper was being told: same
    const lab = await handoffLab('rd-keeper', { files: ['src/a.js'], wrapRelay: hang(r => r.sessionId === SESSIONS.A.uuid) });
    await ask(lab, 'A'); await lab.svc.whenIdle();
    const op = opsOf(lab)[0];
    await submit(lab, op, validDoc(op)); await lab.svc.tick();
    const persisted = opFile(lab, op.id);
    const before = lab.typed.length;
    lab.relay = lab.makeRelay(); const svc2 = lab.service(); await svc2.resume(); await svc2.tick(); await svc2.whenIdle();
    const fin = opFile(lab, op.id);
    f.keeperAmbiguous = persisted.state === 'note_ready' && persisted.dispatch && persisted.dispatch.target === 'keeper' && fin.state === 'failed' && /delivery unknown/.test(fin.failure); f.resendKeeper = lab.typed.length - before;
  }
  { // restarted after the deadline
    const lab = await handoffLab('rd-expired', { files: ['src/a.js'] });
    await ask(lab, 'A'); await lab.svc.whenIdle();
    lab.clock.advance(DEADLINE + 5000); const svc2 = lab.service(); await svc2.resume(); await svc2.whenIdle();
    const op = opsOf(lab)[0]; f.expired = op.state === 'failed' && /within 5 minutes/.test(op.failure) && keeperMessages(lab).length === 0;
  }
  fs.writeFileSync(path.join(artifactDir, 'restart-duplicate.json'), JSON.stringify(f, null, 2));
  return { oneOperationForDuplicate: f.oneOp, noDuplicateRelay: f.noDup, unambiguousWaitResumed: f.resumed, ambiguousDispatchFailedVisible: f.giverAmbiguous && f.keeperAmbiguous,
    ambiguousAutoResends: f.resendGiver + f.resendKeeper, expiredFails: f.expired, snapshotNotExpanded: f.snapshot, contradictoryConcurrentPrompts: f.contradictory };
}

// ── handoff_reminder ──
async function handoff_reminder({ artifactDir }) {
  const lab = await handoffLab('hr', { files: ['src/a.js'] });
  await ask(lab, 'A'); await lab.svc.whenIdle();
  const op = opsOf(lab)[0];
  await submit(lab, op, validDoc(op)); await lab.svc.tick(); await lab.svc.whenIdle();
  if (opFile(lab, op.id).state !== 'done') throw new Error('the handoff did not complete, so the reminder cannot be tested');
  const restarted = lab.service(); await restarted.resume();                                                // service restart; every hook is a fresh process anyway
  const other = makeRepo(path.join(lab.root, 'elsewhere'), 'proj');
  const remind = out => /handoff reminder/i.test(out.context);
  const same = await lab.runHook('pre', 'B', { file: 'src/a.js' });
  const unrelated = await lab.runHook('pre', 'B', { file: 'src/c.js' });
  const otherRepo = await lab.runHook('pre', 'B', { file: 'src/a.js', cwd: other });
  const keeper = await lab.runHook('pre', 'A', { file: 'src/a.js' });
  const snap = await restarted.snapshot();
  const c = snap.collisions[0];
  const dismissed = await restarted.dismiss({ id: c.id, revision: c.revision });
  const after = await lab.runHook('pre', 'B', { file: 'src/a.js' });
  const outs = [same, unrelated, otherRepo, keeper, after];
  const blocked = outs.some(o => o.code !== 0 || /"(permissionDecision|decision|continue|stopReason|updatedInput)"/.test(o.stdout));
  fs.writeFileSync(path.join(artifactDir, 'reminder.json'), JSON.stringify({ same: same.context, unrelated: unrelated.context, otherRepo: otherRepo.context, keeper: keeper.context, dismissed, after: after.context }, null, 2));
  return { giverSameFileReminded: remind(same) && same.context.includes(SESSIONS.A.tmux) && same.context.includes(SESSIONS.A.uuid), unrelatedFileReminded: remind(unrelated), otherRepoReminded: remind(otherRepo), keeperWronglyReminded: remind(keeper),
    editBlocked: blocked, dismissDoesNotEraseReminder: dismissed.status === 200 && snap.collisions.length === 1 && remind(after) };
}

module.exports = { handoff_success, handoff_missing, handoff_provenance, handoff_delivery_failure, handoff_restart_duplicate, handoff_reminder };
