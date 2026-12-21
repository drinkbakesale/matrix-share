#!/usr/bin/env node
// matrix-collisions.js — Claude Code hook (PreToolUse + PostToolUse for Edit, Write, MultiEdit and
// NotebookEdit; installed synchronous, because a warning has to arrive before the next step).
//
//  PreToolUse   tells the editing session when another live Claude session recently edited the
//               same file (same git repository, same relative path), and reminds a session that
//               handed a file off to leave it alone.
//  PostToolUse  records the successful edit in Matrix's private journal (the evidence the warnings
//               and the Matrix badges are built from) and can warn about an overlap first seen now.
//               It also notices the one Write that submits a requested handoff note.
//
// It is advisory only: it never blocks, denies, asks, rewrites tool input or answers a permission
// prompt, so Claude's own permission rules stay in charge. Every failure (bad input, no git, no
// tmux, unwritable storage, a slow dependency) ends in exit 0 inside about two seconds, with the
// reason left in the diagnostics folder where Matrix shows it. It does not need the Matrix server.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const identity = require('../server/lib/collision-identity');
const core = require('../server/lib/collision-core');
const { createStore, WINDOW_MS } = require('../server/lib/collision-store');

const TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const MAX_INPUT_BYTES = 1024 * 1024;
const BUDGET_MS = 1600;           // the hook's own total; the watchdog below is the hard stop
const HARD_STOP_MS = 1900;
const TMUX_CALL_MS = 400;

function matrixHome() {
  // An explicit MATRIX_HOME is the answer (the server uses exactly it); without one, find the folder
  // that holds projects.conf the way matrix-project-tag.js does, since hooks run without Matrix's env.
  if (process.env.MATRIX_HOME) return process.env.MATRIX_HOME;
  const homeDir = os.homedir();
  const candidates = [process.env.MATRIX_HOME, path.join(homeDir, '.claude-remote'), path.join(homeDir, '.matrix')].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(path.join(c, 'projects.conf'))) return c;
  return candidates[0] || path.join(homeDir, '.matrix');
}

function windowMs() {
  const v = parseInt(process.env.MATRIX_COLLISION_WINDOW_MS, 10);
  return Number.isFinite(v) && v >= 1000 && v <= 24 * 3600 * 1000 ? v : WINDOW_MS;
}

function makeBudget(totalMs) {
  const end = Date.now() + totalMs;
  return { left: () => end - Date.now() };
}

function tmuxRunner(budget) {
  return args => new Promise((resolve, reject) => {
    const limit = Math.min(TMUX_CALL_MS, budget.left());
    if (limit <= 0) { reject(new Error('hook time budget spent')); return; }
    execFile('tmux', args, { encoding: 'utf8', timeout: limit, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      reject(new Error(err.killed ? 'tmux did not answer in time' : `tmux failed: ${String(stderr || err.message).slice(0, 160)}`));
    });
  });
}

function editFailed(input) {
  const r = input.tool_response;
  if (input.hook_event_name === 'PostToolUseFailure' || input.error) return true;
  return Boolean(r && typeof r === 'object' && (r.success === false || r.is_error === true || r.isError === true || r.error));
}

function targetPath(input) {
  const ti = input.tool_input;
  if (!ti || typeof ti !== 'object') return null;
  return typeof ti.file_path === 'string' ? ti.file_path : (typeof ti.notebook_path === 'string' ? ti.notebook_path : null);
}

// Is this Write the submission of a handoff note this session was asked for? Only the exact
// outstanding path of an operation whose giver is this verified session counts.
function submittedNote({ store, sessionId, cwd, file }) {
  let abs;
  try { abs = identity.realTarget(path.resolve(cwd, file)); } catch { return null; }
  const { ops } = store.readOps();
  for (const op of ops) {
    if (op.state !== 'note_requested' || !op.giver || op.giver.sessionId !== sessionId || typeof op.notePath !== 'string') continue;
    let expected;
    try { expected = identity.realTarget(op.notePath); } catch { continue; }
    if (expected === abs) return op;
  }
  return null;
}

// sha256 of the note file as it is right now (regular file, no symlink, bounded); null when it can't be.
function hashNoteFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 24 * 1024) return { sha256: null, bytes: null };
    const buf = Buffer.alloc(st.size);
    fs.readSync(fd, buf, 0, st.size, 0);
    return { sha256: require('crypto').createHash('sha256').update(buf).digest('hex'), bytes: st.size };
  } catch { return { sha256: null, bytes: null }; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function out(hookEventName, additionalContext) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } });
}

async function handle(input, budget) {
  if (!input || typeof input !== 'object' || !TOOLS.has(input.tool_name)) return null;
  const phase = input.hook_event_name;
  if (phase !== 'PreToolUse' && phase !== 'PostToolUse') return null;
  const home = matrixHome();
  const store = createStore({ home });
  const diag = msg => store.recordDiag('hook', msg);
  const sessionId = input.session_id;
  if (typeof sessionId !== 'string' || !core.UUID.test(sessionId)) { diag('hook input carried no valid Claude session id'); return null; }
  const file = targetPath(input);
  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  if (!file) return null;
  const run = tmuxRunner(budget);
  const now = Date.now();
  const pane = core.PANE_ID.test(process.env.TMUX_PANE || '') ? process.env.TMUX_PANE : '';

  if (phase === 'PostToolUse') {
    if (editFailed(input)) return null;
    if (input.tool_name === 'Write') {
      const op = submittedNote({ store, sessionId, cwd, file });
      if (op) {
        // Bind the submission to the exact bytes this successful Write left behind, so a later
        // overwrite by anyone else can never be delivered under this session's name.
        const bound = hashNoteFile(op.notePath);
        try { store.appendEvent({ kind: 'note', opId: op.id, sessionId, paneId: pane, path: op.notePath, toolUseId: input.tool_use_id, ts: now, sha256: bound.sha256, bytes: bound.bytes }, { now }); } catch (err) { diag(`could not record a handoff note submission: ${err.message}`); }
        return null;
      }
    }
  }

  const where = identity.resolveEdit({ cwd, filePath: file, timeoutMs: Math.max(100, Math.min(identity.GIT_TIMEOUT_MS, budget.left())) });
  if (where.error) { if (phase === 'PostToolUse') store.recordDiag('hook', `edit not tracked: ${where.error}`, { kind: 'coverage' }); return null; }
  const self = { sessionId, repoKey: where.repoKey, worktree: where.worktree, rel: where.rel };
  const linksDir = path.join(home, 'session-links');
  const win = windowMs();

  if (phase === 'PostToolUse') {
    let tmuxSession = '';
    if (pane) { try { tmuxSession = String(await run(['display-message', '-p', '-t', pane, '#{session_name}'])).trim(); } catch (err) { diag(`tmux identity unavailable: ${err.message}`); } }
    let status;
    try {
      status = store.appendEvent({ kind: 'edit', sessionId, paneId: pane, tmuxSession, tool: input.tool_name, toolUseId: input.tool_use_id,
        repoKey: where.repoKey, worktree: where.worktree, rel: where.rel, ts: now }, { now });
    } catch (err) { diag(`could not record an edit: ${err.message}`); return null; }
    if (status === 'duplicate') return null;
  }

  const found = await core.findConflicts({ store, linksDir, run, now, windowMs: win, self, budget });
  const parts = [];
  if (found.conflicts.length) parts.push(core.describeConflicts(where.rel, found.conflicts));
  if (phase === 'PreToolUse') {
    const reminders = core.remindersFor(store, self);
    if (reminders.length) parts.push(core.describeReminders(where.rel, reminders));
  }
  if (!parts.length) return null;
  return out(phase, parts.join('\n\n'));
}

function readStdin() {
  return new Promise(resolve => {
    let raw = ''; let bytes = 0; let over = false;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { bytes += c.length; if (bytes > MAX_INPUT_BYTES) { over = true; return; } raw += c; });
    process.stdin.on('end', () => resolve(over ? null : raw));
    process.stdin.on('error', () => resolve(null));
  });
}

async function main() {
  setTimeout(() => process.exit(0), HARD_STOP_MS);
  let text = null;
  try {
    const raw = await readStdin();
    const input = raw ? JSON.parse(raw) : null;
    text = await handle(input, makeBudget(BUDGET_MS));
  } catch (err) {
    process.stderr.write(`matrix-collisions: ${String((err && err.message) || err).slice(0, 200)}\n`);
  }
  if (text) process.stdout.write(text + '\n', () => process.exit(0)); else process.exit(0);
}

if (require.main === module) main();

module.exports = { handle, TOOLS, editFailed, targetPath, matrixHome };
