'use strict';
// Hook-level scenarios: the shipped hook is spawned as a real process (stdin JSON, exit status,
// stdout) against real git repositories and worktrees, with a fake tmux executable and temporary
// MATRIX_HOME and HOME. The journal, identity and conflict facts are read back through the shipped
// store, core and collision service.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const E = require('./env.cjs');

const { Lab, SESSIONS, makeRepo, addWorktree, nameOf } = E;
const identity = () => require(path.join(E.REPO, 'server/lib/collision-identity'));
const core = () => require(path.join(E.REPO, 'server/lib/collision-core'));

function freshLab(label, names = ['A', 'B']) {
  const lab = new Lab(label);
  lab.repo = makeRepo(lab.root);
  for (const n of names) lab.session(n, { project: n, cwd: lab.repo });
  return lab;
}
const warns = out => /Matrix collision notice/.test(out.context);
const BLOCKING = ['permissionDecision', 'permissionDecisionReason', 'decision', 'continue', 'stopReason', 'updatedInput', 'suppressOutput', 'systemMessage'];
function advisoryOnly(out) {
  if (!out.json) return true;
  const top = Object.keys(out.json);
  const inner = Object.keys(out.json.hookSpecificOutput || {});
  return top.every(k => k === 'hookSpecificOutput') && inner.every(k => k === 'hookEventName' || k === 'additionalContext')
    && !BLOCKING.some(k => out.stdout.includes(`"${k}"`));
}
const countEvents = lab => lab.store().readEvents({ now: Date.now() }).events.length;

// ── same_file ──
async function same_file({ artifactDir }) {
  const lab = freshLab('same');
  const cases = [['Edit', 'src/a.js'], ['Write', 'src/new-file.js'], ['MultiEdit', 'src/b.js'], ['NotebookEdit', 'notebooks/n.ipynb']];
  const warned = []; let allNamed = true; let noOverride = true; let allExit0 = true; let applied = true;
  for (const [tool, file] of cases) {
    await lab.edit('A', file, { tool });                         // A's successful edit
    const pre = await lab.runHook('pre', 'B', { tool, file });   // B is about to edit the same file
    const abs = path.join(lab.repo, file);
    const before = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.appendFileSync(abs, '// edit by B\n');   // the tool runs: the hook did not stop it
    applied = applied && fs.readFileSync(abs, 'utf8') !== before;
    const post = await lab.runHook('post', 'B', { tool, file });
    allExit0 = allExit0 && pre.code === 0 && post.code === 0;
    noOverride = noOverride && advisoryOnly(pre) && advisoryOnly(post) && pre.json && pre.json.hookSpecificOutput.hookEventName === 'PreToolUse';
    const named = warns(pre) && pre.context.includes(SESSIONS.A.uuid) && pre.context.includes(SESSIONS.A.tmux) && pre.context.includes(JSON.stringify(file));
    allNamed = allNamed && Boolean(named) && !pre.context.includes(SESSIONS.B.uuid);
    if (named) warned.push(tool);
  }
  const snap = await lab.service().snapshot();
  const result = {
    warnedTools: warned.sort(), contextNamesOtherAndFile: allNamed, permissionDecisionPresent: !noOverride, stopOrUpdatedInputPresent: !noOverride,
    hookExit: allExit0 ? 0 : 1, editApplied: applied,
    collisionParticipants: snap.collisions.length === 1 ? snap.collisions[0].participants.map(p => nameOf(p.conversationId)).sort() : ['unexpected', String(snap.collisions.length)],
    relation: snap.collisions.length === 1 ? snap.collisions[0].relation : 'none',
  };
  fs.writeFileSync(path.join(artifactDir, 'hook-trace.json'), JSON.stringify({ trace: lab.trace, snapshot: snap }, null, 2));
  return result;
}

// ── negative_identity ──
async function negative_identity({ artifactDir }) {
  const log = {}; let falseCount = 0;
  const T0 = Date.now() - 2 * 3600 * 1000;
  // Every case first proves it is able to warn (a control), then changes one thing.
  async function control(lab) {
    await lab.edit('A', 'src/a.js');
    const out = await lab.runHook('pre', 'B', { file: 'src/a.js' });
    if (!warns(out)) throw new Error('control: a plain overlap did not warn, so the case below proves nothing');
  }
  const record = (name, out) => { log[name] = { warned: warns(out), context: out.context.slice(0, 200) }; if (warns(out)) falseCount += 1; };

  { const lab = freshLab('neg-file'); await control(lab); await lab.edit('A', 'src/c.js'); record('different file', await lab.runHook('pre', 'B', { file: 'src/b.js' })); }
  { const lab = freshLab('neg-repo'); await control(lab);
    const other = makeRepo(path.join(lab.root, 'elsewhere'), 'proj');       // same basename, same relative path
    await lab.edit('A', 'src/b.js');
    record('same basename, other repository', await lab.runHook('pre', 'B', { file: 'src/b.js', cwd: other })); }
  { const lab = freshLab('neg-self'); await lab.edit('A', 'src/a.js'); record('own edit', await lab.runHook('pre', 'A', { file: 'src/a.js' })); }
  let oldUuidWarned = false;
  { const lab = freshLab('neg-ended'); await control(lab); lab.end('A'); const out = await lab.runHook('pre', 'B', { file: 'src/a.js' }); record('ended session', out); oldUuidWarned = oldUuidWarned || out.context.includes(SESSIONS.A.uuid); }
  { const lab = freshLab('neg-reuse'); await control(lab);
    // tmux reuses the name: the same pane now holds a different conversation.
    lab.session('C', { project: 'C', cwd: lab.repo, tmuxName: SESSIONS.A.tmux });
    lab.tmux.pane(SESSIONS.A.pane, SESSIONS.A.tmux);
    const out = await lab.runHook('pre', 'B', { file: 'src/a.js' }); record('reused tmux name, new UUID', out); oldUuidWarned = oldUuidWarned || out.context.includes(SESSIONS.A.uuid); }
  // the 30 minute boundary, through the shipped core with a fixed clock
  const bounds = {};
  { const lab = freshLab('neg-age');
    const where = identity().resolveEdit({ cwd: lab.repo, filePath: 'src/a.js' });
    const store = lab.store();
    store.appendEvent({ kind: 'edit', sessionId: SESSIONS.A.uuid, paneId: SESSIONS.A.pane, tmuxSession: SESSIONS.A.tmux, tool: 'Edit', toolUseId: 'age1', repoKey: where.repoKey, worktree: where.worktree, rel: where.rel, ts: T0 }, { now: T0 });
    const ask = now => core().findConflicts({ store, linksDir: lab.linksDir, run: lab.tmux.run, now, windowMs: 30 * 60000, self: { sessionId: SESSIONS.B.uuid, repoKey: where.repoKey, worktree: where.worktree, rel: where.rel } });
    bounds.justInside = (await ask(T0 + 30 * 60000 - 1)).conflicts.length;
    bounds.exactly30 = (await ask(T0 + 30 * 60000)).conflicts.length;
    bounds.older = (await ask(T0 + 31 * 60000)).conflicts.length;
    falseCount += bounds.exactly30 + bounds.older;
    if (bounds.justInside !== 1) throw new Error('control: an edit 30 minutes less a millisecond old should still warn'); }
  // a failed edit and a Pre without its Post are not evidence
  let failedRecorded;
  { const lab = freshLab('neg-failed');
    await lab.runHook('pre', 'A', { file: 'src/a.js' });                                              // intention only
    await lab.runHook('post', 'A', { file: 'src/a.js', response: { success: false, error: 'old_string not found' } });
    await lab.runHook('post', 'A', { file: 'src/a.js', raw: JSON.stringify({ session_id: SESSIONS.A.uuid, cwd: lab.repo, hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_input: { file_path: 'src/a.js' }, tool_use_id: 'x', error: 'denied' }) });
    failedRecorded = countEvents(lab) > 0;
    record('failed or pre-only edit', await lab.runHook('pre', 'B', { file: 'src/a.js' })); }
  // an event from the future is invalid evidence, and counted
  let invalidCounted;
  { const lab = freshLab('neg-future');
    const where = identity().resolveEdit({ cwd: lab.repo, filePath: 'src/a.js' });
    lab.store().appendEvent({ kind: 'edit', sessionId: SESSIONS.A.uuid, paneId: SESSIONS.A.pane, tmuxSession: SESSIONS.A.tmux, tool: 'Edit', toolUseId: 'fut', repoKey: where.repoKey, worktree: where.worktree, rel: where.rel, ts: Date.now() + 3600 * 1000 });
    const out = await lab.runHook('pre', 'B', { file: 'src/a.js' }); record('future timestamp', out);
    const { stats } = lab.store().readEvents({ now: Date.now() });
    const snap = await lab.service().snapshot();
    invalidCounted = stats.invalidTimestamp >= 1 && snap.health.events.invalidTimestamp >= 1; }
  fs.writeFileSync(path.join(artifactDir, 'negative-cases.json'), JSON.stringify({ log, bounds }, null, 2));
  return { falseCollisionCount: falseCount, oldUuidWarned, failedEditRecorded: failedRecorded, invalidTimestampCounted: invalidCounted };
}

// ── worktrees_paths ──
async function worktrees_paths({ artifactDir }) {
  const lab = new Lab('wt');
  lab.repo = makeRepo(lab.root);
  const linked = addWorktree(lab.repo, path.join(lab.root, 'linked-tree'));
  fs.symlinkSync('src/a.js', path.join(lab.repo, 'link-a.js'));
  fs.symlinkSync('src', path.join(lab.repo, 'sdir'));
  lab.session('A', { project: 'A', cwd: lab.repo }); lab.session('B', { project: 'B', cwd: linked });
  const forms = ['src/a.js', 'src/../src/a.js', 'link-a.js', 'sdir/a.js', path.join(lab.repo, 'src', 'a.js')];
  for (const f of forms) await lab.runHook('post', 'A', { file: f, cwd: lab.repo });
  const events = lab.store().readEvents({ now: Date.now() }).events;
  const aliasesCoalesce = events.length === forms.length && events.every(e => e.rel === 'src/a.js' && e.repoKey === events[0].repoKey && e.worktree === events[0].worktree);
  const cross = await lab.runHook('pre', 'B', { file: 'src/a.js', cwd: linked });
  // a new target: the real parent exists (through a symlink), the file does not
  const before = countEvents(lab);
  await lab.runHook('post', 'A', { tool: 'Write', file: 'sdir/brand-new.js', cwd: lab.repo });
  const created = lab.store().readEvents({ now: Date.now() }).events.filter(e => e.toolUseId !== undefined).find(e => e.rel === 'src/brand-new.js');
  const newPre = await lab.runHook('pre', 'B', { tool: 'Write', file: 'src/brand-new.js', cwd: linked });
  const newTargetCanonical = Boolean(created) && countEvents(lab) === before + 1 && warns(newPre);
  // outside the repository: a traversal into a plain folder, and an absolute path there
  const outside = path.join(lab.root, 'outside'); fs.mkdirSync(outside);
  const mark = countEvents(lab);
  await lab.runHook('post', 'A', { file: '../outside/x.txt', cwd: lab.repo });
  await lab.runHook('post', 'A', { file: path.join(outside, 'y.txt'), cwd: lab.repo });
  await lab.runHook('post', 'A', { file: '../../../../../../../../tmp/zzz-not-a-repo.txt', cwd: lab.repo });
  const outsideRecorded = countEvents(lab) !== mark;
  fs.writeFileSync(path.join(artifactDir, 'worktree-trace.json'), JSON.stringify({ events, cross: cross.context, trace: lab.trace }, null, 2));
  return { crossWorktreeRelation: /will conflict at merge/.test(cross.context) ? 'will conflict at merge' : (/colliding now/.test(cross.context) ? 'colliding now' : 'none'),
    crossWorktreeNowLabel: /colliding now/.test(cross.context), aliasesCoalesce, newTargetCanonical, outsideRootRecorded: outsideRecorded };
}

// ── hook_failure ──
async function hook_failure({ artifactDir }) {
  const results = {};
  const shim = (dir, name, body) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };
  const alive = () => spawnSync('pgrep', ['-f', 'sleep 31']).stdout.toString().trim().length > 0;
  const seeded = async label => { const lab = freshLab(label); await lab.edit('A', 'src/a.js'); return lab; };
  { const lab = freshLab('hf-json'); results.malformed = await lab.runHook('pre', 'B', { raw: 'this is { not json' }); results.empty = await lab.runHook('post', 'B', { raw: '' }); }
  { const lab = await seeded('hf-server'); results.noServer = await lab.runHook('pre', 'B', { file: 'src/a.js', env: { MATRIX_PORT: '1', MATRIX_URL: 'http://127.0.0.1:1' } }); }
  { const lab = await seeded('hf-readonly');
    const events = path.join(lab.home, 'collisions', 'events');
    const chmodAll = mode => { for (const b of fs.readdirSync(events)) fs.chmodSync(path.join(events, b), mode); fs.chmodSync(events, mode); };
    chmodAll(0o500);
    results.readOnlyPost = await lab.runHook('post', 'B', { file: 'src/a.js' });
    results.readOnlyPre = await lab.runHook('pre', 'B', { file: 'src/a.js' });
    chmodAll(0o700); }
  { const lab = await seeded('hf-tmux'); lab.tmux.mode('hang'); results.tmuxHang = await lab.runHook('pre', 'B', { file: 'src/a.js' }); results.tmuxHangPost = await lab.runHook('post', 'B', { file: 'src/a.js' }); }
  { const lab = await seeded('hf-git'); const dir = path.join(lab.root, 'gitshim'); shim(dir, 'git', 'exec sleep 31');
    results.gitHang = await lab.runHook('pre', 'B', { file: 'src/a.js', env: { PATH: `${dir}${path.delimiter}${lab.tmux.bin}${path.delimiter}${process.env.PATH}` } });
    results.gitHangPost = await lab.runHook('post', 'B', { file: 'src/a.js', env: { PATH: `${dir}${path.delimiter}${lab.tmux.bin}${path.delimiter}${process.env.PATH}` } }); }
  { const lab = freshLab('hf-nogit'); const plain = path.join(lab.root, 'plain'); fs.mkdirSync(plain); fs.writeFileSync(path.join(plain, 'f.txt'), 'x');
    results.unknownRepo = await lab.runHook('post', 'B', { file: 'f.txt', cwd: plain }); results.unknownRepoPre = await lab.runHook('pre', 'B', { file: 'f.txt', cwd: plain }); }
  await E.sleep(150);
  const all = Object.values(results);
  fs.writeFileSync(path.join(artifactDir, 'failure-trace.json'), JSON.stringify(Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { code: v.code, ms: v.ms, stdout: v.stdout.slice(0, 300), stderr: v.stderr.slice(0, 300) }])), null, 2));
  return {
    allExitZero: all.every(r => r.code === 0),
    anyBlockingDecision: all.some(r => !advisoryOnly(r)),
    allFinishWithinTwoSeconds: all.every(r => r.ms < 2000) && !alive(),
    unavailableServerDoesNotDisableLocalWarning: warns(results.noServer),
  };
}

// ── journal ──
async function journal({ artifactDir }) {
  const lab = freshLab('journal');
  const N = 24;
  const runs = await Promise.all(Array.from({ length: N }, (_, i) => lab.runHook('post', 'A', { file: 'src/a.js', toolUseId: `toolu_concurrent_${i}` })));
  const replay = await lab.runHook('post', 'A', { file: 'src/a.js', toolUseId: 'toolu_concurrent_3' });      // the same tool call again
  const read = () => lab.store().readEvents({ now: Date.now() });
  const first = read();
  const validRetained = runs.every(r => r.code === 0) && first.stats.valid === N && new Set(first.events.map(e => e.toolUseId)).size === N;
  const duplicateOnce = first.events.filter(e => e.toolUseId === 'toolu_concurrent_3').length === 1 && replay.code === 0;
  // corrupt evidence: a complete malformed record, a cut-off one, an old unfinished temp file, a foreign file
  const bucket = path.join(lab.home, 'collisions', 'events', fs.readdirSync(path.join(lab.home, 'collisions', 'events')).sort().pop());
  const junk = { 'e-0000000000000000000000000000000000000001.json': '{"v":1,"kind":"edit","sessionId":42}', 'e-0000000000000000000000000000000000000002.json': '{"v":1,"kind":"edit","sessionId":"aaaa', 'notes.txt': 'foreign bytes',
    'e-0000000000000000000000000000000000000003.json.tmp-1-ab': '{"half":' };
  for (const [name, text] of Object.entries(junk)) fs.writeFileSync(path.join(bucket, name), text);
  const old = new Date(Date.now() - 10 * 60000); fs.utimesSync(path.join(bucket, 'e-0000000000000000000000000000000000000003.json.tmp-1-ab'), old, old);
  const hashes = () => Object.fromEntries(Object.keys(junk).map(n => [n, E.sha(path.join(bucket, n))]));
  const before = hashes();
  read(); read();
  const s1 = await lab.service().snapshot();
  const restarted = lab.service(); await restarted.resume(); const s2 = await restarted.snapshot();     // a restart
  const after = hashes();
  const preserved = JSON.stringify(before) === JSON.stringify(after) && Object.keys(junk).every(n => fs.existsSync(path.join(bucket, n)));
  const again = read();
  const mode = p => fs.statSync(p).mode & 0o777;
  const root = path.join(lab.home, 'collisions');
  const files = fs.readdirSync(bucket).filter(n => /^e-[0-9a-f]{40}\.json$/.test(n) && !(n in junk));
  const privateModes = mode(root) === 0o700 && mode(path.join(root, 'events')) === 0o700 && mode(bucket) === 0o700 && files.length >= N && files.every(n => mode(path.join(bucket, n)) === 0o600);
  fs.writeFileSync(path.join(artifactDir, 'journal-health.json'), JSON.stringify({ stats: first.stats, health1: s1.health, health2: s2.health, modes: { root: mode(root), bucket: mode(bucket) } }, null, 2));
  return {
    validEventsRetained: validRetained && again.stats.valid === N, duplicateCountedOnce: duplicateOnce, corruptEvidencePreserved: preserved,
    invalidRecordsCounted: again.stats.corrupt >= 3 && again.stats.partial >= 1 && s2.health.invalidRecords >= 4, healthVisible: s1.health.ok === false && s2.health.invalidRecords === again.stats.corrupt + again.stats.partial,
    privateModes,
  };
}

// ── install ──
async function install({ artifactDir }) {
  const realSettings = path.join(require('os').homedir(), '.claude', 'settings.json');
  const fingerprint = () => { try { const st = fs.statSync(realSettings); return `${st.size}:${st.mtimeMs}:${E.sha(realSettings)}`; } catch { return 'absent'; } };
  const realBefore = fingerprint();
  const lab = new Lab('install'); lab.repo = makeRepo(lab.root);
  const spaced = path.join(lab.root, 'dir with spaces'); fs.symlinkSync(E.REPO, spaced);            // the shipped hook, reached through a path with spaces
  const hook = path.join(spaced, 'hooks', 'matrix-collisions.js');
  const existing = { permissions: { allow: ['Bash(ls:*)'] }, model: 'opus', hooks: {
    PostToolUse: [{ hooks: [{ type: 'command', command: 'node "/opt/matrix/hooks/matrix-project-tag.js"', async: true }] }, { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo unrelated' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'node "/opt/matrix/hooks/matrix-notify.js"' }] }] } };
  const run = settings => { const r = spawnSync(process.execPath, [E.INSTALLER, '--settings', settings, '--hook', hook], { encoding: 'utf8', env: { ...process.env, HOME: lab.fakeHome } }); if (r.status !== 0) throw new Error(`installer failed: ${r.stderr}`); return r.stdout; };
  const merged = path.join(lab.root, 'existing-settings.json'); fs.writeFileSync(merged, JSON.stringify(existing, null, 2));
  run(merged); const afterFirst = fs.readFileSync(merged, 'utf8'); run(merged); const afterSecond = fs.readFileSync(merged, 'utf8');
  const fresh = path.join(lab.root, 'fresh', 'settings.json'); run(fresh);
  const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  const entries = (settings, event) => (settings.hooks[event] || []).flatMap(g => (g.hooks || []).map(h => ({ g, h }))).filter(x => x.h.command.includes('matrix-collisions.js'));
  const m = readJson(merged); const f = readJson(fresh);
  const once = [m, f].every(s => entries(s, 'PreToolUse').length === 1 && entries(s, 'PostToolUse').length === 1) && afterFirst === afterSecond;
  const TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
  const matches = g => { const re = new RegExp(`^(?:${g.matcher})$`); return TOOLS.every(t => re.test(t)) && !re.test('Bash') && !re.test('Read'); };
  const fourTools = [m, f].every(s => ['PreToolUse', 'PostToolUse'].every(ev => entries(s, ev).every(x => matches(x.g))));
  const sync = [m, f].every(s => entries(s, 'PreToolUse').every(x => x.h.async !== true && x.h.async === undefined && x.h.type === 'command'));
  const preserved = JSON.stringify(m.permissions) === JSON.stringify(existing.permissions) && m.model === 'opus' && JSON.stringify(m.hooks.Stop) === JSON.stringify(existing.hooks.Stop)
    && JSON.stringify(m.hooks.PostToolUse.filter(g => !g.hooks.some(h => h.command.includes('matrix-collisions.js')))) === JSON.stringify(existing.hooks.PostToolUse);
  // the installed command runs as Claude Code would run it (through a shell), from a path with spaces, and really warns
  lab.session('A', { project: 'A', cwd: lab.repo }); lab.session('B', { project: 'B', cwd: lab.repo });
  await lab.edit('A', 'src/a.js');
  const command = entries(m, 'PreToolUse')[0].h.command;
  const input = JSON.stringify({ session_id: SESSIONS.B.uuid, cwd: lab.repo, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/a.js' }, tool_use_id: 'toolu_install' });
  const ran = spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', env: lab.hookEnv('B'), cwd: lab.repo });
  let ctx = ''; try { ctx = JSON.parse(ran.stdout).hookSpecificOutput.additionalContext; } catch { /* not json */ }
  fs.writeFileSync(path.join(artifactDir, 'install-settings.json'), JSON.stringify({ merged: m, fresh: f, command, stdout: ran.stdout, status: ran.status }, null, 2));
  return { preAndPostRegisteredOnce: once, allFourToolsMatched: fourTools, preIsSynchronous: sync, existingSettingsPreserved: preserved,
    quotedCommandWorks: ran.status === 0 && /Matrix collision notice/.test(ctx) && command.includes('dir with spaces'), realSettingsTouched: fingerprint() !== realBefore };
}

module.exports = { same_file, negative_identity, worktrees_paths, hook_failure, journal, install };
