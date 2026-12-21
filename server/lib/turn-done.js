'use strict';
// A finished turn flags its session row ("Waiting") when Claude is done and will do nothing more
// without the user (user decision 2026-12-03, replacing "a finished turn is not a request").
//
// The Stop hook reports the turn end (/api/attention/activity). A few seconds later, so a Stop
// hook that blocked the stop (auto-clear asking for a handoff, a failing check) has had time to
// make Claude carry on, the session is flagged only when all of these hold:
//   - its pane is idle at the input box (no running turn);
//   - Matrix is not clearing or resuming it (clear-resume state);
//   - no background command or agent it started is still running (they wake Claude up again);
//   - its last turn did not schedule a wake-up (ScheduleWakeup);
//   - the user has not acted on it since the turn ended (any clear or dismissal cancels).
// No toast or push: the row highlight only, like a question would show.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DELAY_MS = 4000;
const TAIL_BYTES = 2 * 1024 * 1024;
// A background task that never reports back (a dev server left running) stops counting after this.
const PENDING_MAX_AGE_MS = 30 * 60 * 1000;
const MESSAGE = 'Finished: waiting for you';
const BUSY_STATES = new Set(['queued', 'clearing', 'cleared', 'resuming']);

function readTail(file) {
  const root = path.join(os.homedir(), '.claude', 'projects') + path.sep;
  const resolved = path.resolve(String(file || ''));
  if (!resolved.startsWith(root) || !resolved.endsWith('.jsonl')) return [];
  let fd;
  try { fd = fs.openSync(resolved, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const out = [];
    for (const l of lines) { if (l.trim()) { try { out.push(JSON.parse(l)); } catch { /* partial line */ } } }
    return out;
  } finally { fs.closeSync(fd); }
}

const textOf = rec => JSON.stringify((rec && rec.message && rec.message.content) || (rec && rec.attachment) || '');

// Ids of background commands/agents launched and not yet reported finished, plus whether the
// last assistant turn scheduled a wake-up.
function pendingWork(records, now = Date.now()) {
  const launched = new Map();   // id -> launch time
  let wakeup = false;
  for (const rec of records) {
    if (!rec || rec.isSidechain === true) continue;
    const t = Date.parse(rec.timestamp) || now;
    if (rec.type === 'user') {
      const text = textOf(rec);
      if (rec.message && typeof rec.message.content === 'string') wakeup = false;   // a typed prompt starts a new turn
      for (const m of text.matchAll(/running in background with ID: (\w+)/g)) launched.set(m[1], t);
      for (const m of text.matchAll(/agentId: (\w+)/g)) launched.set(m[1], t);
    }
    // Completion notices arrive as user-turn text or attachments: <task-id>X</task-id> ... <status>…</status>
    const raw = JSON.stringify(rec);
    for (const m of raw.matchAll(/<task-id>(\w+)<\/task-id>[\s\S]{0,400}?<status>(completed|failed|killed|stopped|cancelled)<\/status>/g)) {
      launched.delete(m[1]);
    }
    if (rec.type === 'assistant' && rec.message && Array.isArray(rec.message.content)) {
      for (const part of rec.message.content) {
        if (part && part.type === 'tool_use' && part.name === 'ScheduleWakeup') wakeup = !(part.input && part.input.stop);
        if (part && part.type === 'tool_use' && part.name === 'TaskStop' && part.input) {
          for (const v of Object.values(part.input)) if (typeof v === 'string') launched.delete(v);
        }
      }
    }
  }
  const pending = [...launched].filter(([, t]) => now - t < PENDING_MAX_AGE_MS).map(([id]) => id);
  return { pending, wakeup };
}

function paneIdle(screen) {
  const text = String(screen || '');
  if (/esc to interrupt/i.test(text)) return false;
  if (/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(text)) return false;
  return text.split('\n').some(l => /^\s*❯/.test(l));
}

function createTurnDone({
  attention, tmux, linksDir, clearResumeStateDir = path.join(os.homedir(), '.claude', 'state', 'clear-resume'),
  delayMs = DELAY_MS, now = Date.now, setTimer = setTimeout, log = msg => console.log(msg), readRecords = readTail,
}) {
  const timers = new Map();

  function linkFor(session) {
    try { return JSON.parse(fs.readFileSync(path.join(linksDir, `${session}.json`), 'utf8')); } catch { return null; }
  }

  function clearResumeBusy(sessionId) {
    if (!sessionId) return false;
    try {
      const st = JSON.parse(fs.readFileSync(path.join(clearResumeStateDir, `${sessionId}.clearresume.json`), 'utf8'));
      return BUSY_STATES.has(st.state);
    } catch { return false; }
  }

  // Returns the reason it did not flag, or null when it flagged.
  async function evaluate(session, endedAt) {
    if (attention.actedSince(session, endedAt)) return 'user acted';
    const link = linkFor(session);
    const pane = link && /^%\d+$/.test(link.paneId || '') ? link.paneId : session;
    let screen;
    try { screen = await tmux(['capture-pane', '-p', '-t', pane]); } catch { return 'pane gone'; }
    if (!paneIdle(screen)) return 'still working';
    // A shell whose prompt is also `❯` (Claude has exited, a stale link remains) is not waiting.
    let command = '';
    try { command = String(await tmux(['display-message', '-p', '-t', pane, '#{pane_current_command}'])).trim(); } catch { return 'pane gone'; }
    if (!(command.includes('claude') || /^\d+\.\d+\.\d+$/.test(command))) return 'not running Claude';
    if (link && clearResumeBusy(link.sessionId)) return 'clear-resume in progress';
    if (link && link.transcriptPath) {
      const { pending, wakeup } = pendingWork(readRecords(link.transcriptPath), now());
      if (pending.length) return `background work running (${pending.join(', ')})`;
      if (wakeup) return 'wake-up scheduled';
    }
    if (attention.actedSince(session, endedAt)) return 'user acted';
    attention.flagSession(session, MESSAGE);
    return null;
  }

  function schedule(session) {
    if (typeof session !== 'string' || !session) return;
    const endedAt = now();
    clearTimeout(timers.get(session));
    timers.set(session, setTimer(() => {
      timers.delete(session);
      evaluate(session, endedAt).then(why => {
        log(`[turn-done] ${session}: ${why ? `not flagged, ${why}` : 'flagged as waiting'}`);
      }, err => log(`[turn-done] ${session}: check failed: ${err.message}`));
    }, delayMs));
  }

  return { schedule, evaluate };
}

module.exports = { createTurnDone, pendingWork, paneIdle, MESSAGE };
