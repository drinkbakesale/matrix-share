'use strict';
// The decisions behind a same-file collision, shared by the hook (which warns the editing
// session) and the server (which shows both sessions in Matrix):
//
//  - which recent successful edits are by another session that is still alive, and
//  - whether each is "colliding now" (same worktree) or "will conflict at merge" (another
//    worktree of the same repository: a potential conflict, not a prediction of git's result).
//
// Identity is the Claude session UUID plus the pane it runs in, verified against the session-links
// record and tmux. A tmux name alone is never identity: tmux reuses names.

const fs = require('fs');
const path = require('path');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PANE_ID = /^%\d+$/;
const isClaudeCmd = cmd => String(cmd).includes('claude') || /^\d+\.\d+\.\d+$/.test(String(cmd).trim());
const NOW_LABEL = 'colliding now';
const MERGE_LABEL = 'will conflict at merge';

// Every session-links record, newest first per Claude session id and per tmux session name.
function readLinks(linksDir) {
  const bySession = new Map(); const byTmux = new Map(); let unreadable = 0;
  let names = [];
  try { names = fs.readdirSync(linksDir); } catch { return { bySession, byTmux, unreadable, missing: true }; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let link;
    try { link = JSON.parse(fs.readFileSync(path.join(linksDir, name), 'utf8')); } catch { unreadable += 1; continue; }
    if (!link || typeof link !== 'object') continue;
    if (typeof link.tmuxSession === 'string' && link.tmuxSession) {
      const prev = byTmux.get(link.tmuxSession);
      if (!prev || (link.updatedAt || 0) >= (prev.updatedAt || 0)) byTmux.set(link.tmuxSession, link);
    }
    if (typeof link.sessionId === 'string' && UUID.test(link.sessionId) && PANE_ID.test(link.paneId || '')) {
      const prev = bySession.get(link.sessionId);
      if (!prev || (link.updatedAt || 0) >= (prev.updatedAt || 0)) bySession.set(link.sessionId, link);
    }
  }
  return { bySession, byTmux, unreadable, missing: false };
}

// 'live' | 'dead' | 'unknown' for one pane. tmux saying it cannot find the pane is an answer
// (dead); a timeout or any other failure is not, and must not read as "everybody ended".
async function paneState(pane, sinceMs, run) {
  let out;
  try {
    out = await run(['display-message', '-p', '-t', pane, '#{pane_id}|#{session_created}|#{pane_current_command}']);
  } catch (err) {
    return /can't find|no such|no server running|error connecting|no current/i.test(String(err && err.message)) ? 'dead' : 'unknown';
  }
  const [id, created, command] = String(out).trim().split('|');
  if (id !== pane || !isClaudeCmd(command || '')) return 'dead';
  const createdMs = parseInt(created, 10) * 1000;
  if (!Number.isFinite(createdMs)) return 'unknown';
  return sinceMs >= createdMs ? 'live' : 'dead';     // older than its tmux session: a reused name
}

// Liveness of one session that edited: { state, link, how }.
async function sessionState(sessionId, lastEvent, links, run) {
  const link = links.bySession.get(sessionId);
  if (link) {
    // The record is the latest word on that session's pane; a record rewritten by another session
    // in the same tmux session would have moved it away from this id already.
    return { state: await paneState(link.paneId, link.updatedAt || 0, run), link, how: 'link' };
  }
  const tmuxLink = lastEvent.tmuxSession ? links.byTmux.get(lastEvent.tmuxSession) : null;
  if (tmuxLink && tmuxLink.sessionId !== sessionId) return { state: 'dead', link: null, how: 'replaced' };
  if (PANE_ID.test(lastEvent.paneId || '')) return { state: await paneState(lastEvent.paneId, lastEvent.ts, run), link: null, how: 'unlinked' };
  return { state: 'unknown', link: null, how: 'no-pane' };
}

// Edits grouped by canonical file: key -> Map(sessionId -> { last, worktrees:Set, events }).
function groupByFile(events) {
  const files = new Map();
  for (const e of events) {
    if (e.kind !== 'edit') continue;
    const key = `${e.repoKey}\u0000${e.rel}`;
    if (!files.has(key)) files.set(key, { repoKey: e.repoKey, rel: e.rel, sessions: new Map() });
    const sessions = files.get(key).sessions;
    let s = sessions.get(e.sessionId);
    if (!s) { s = { sessionId: e.sessionId, last: e, worktrees: new Set(), count: 0 }; sessions.set(e.sessionId, s); }
    s.worktrees.add(e.worktree);
    s.count += 1;
    if (e.ts >= s.last.ts) s.last = e;
  }
  return files;
}

function relationOf(aWorktrees, bWorktrees) {
  for (const w of aWorktrees) if (bWorktrees.has(w)) return NOW_LABEL;
  return MERGE_LABEL;
}

// Liveness for a set of sessions, bounded: stops asking tmux once the budget is spent and marks
// the rest 'unknown' (a visible degradation, never "ended").
async function resolveStates(sessionLasts, links, run, budget) {
  const out = new Map();
  for (const [id, last] of sessionLasts) {
    if (budget && budget.left() <= 0) { out.set(id, { state: 'unknown', link: null, how: 'budget' }); continue; }
    out.set(id, await sessionState(id, last, links, run));
  }
  return out;
}

// What the editing session should be told before/after it touches `self.rel`.
async function findConflicts({ store, linksDir, run, now, windowMs, self, budget }) {
  const { events, stats } = store.readEvents({ now, windowMs });
  const files = groupByFile(events);
  const entry = files.get(`${self.repoKey}\u0000${self.rel}`);
  const others = entry ? [...entry.sessions.values()].filter(s => s.sessionId !== self.sessionId) : [];
  const links = readLinks(linksDir);
  const states = await resolveStates(new Map(others.map(s => [s.sessionId, s.last])), links, run, budget);
  const conflicts = [];
  let unknown = 0;
  for (const s of others) {
    const st = states.get(s.sessionId);
    if (st.state === 'dead') continue;
    if (st.state === 'unknown') unknown += 1;
    conflicts.push({
      sessionId: s.sessionId,
      tmuxSession: (st.link && st.link.tmuxSession) || s.last.tmuxSession || '',
      worktree: s.last.worktree, relation: relationOf(new Set([self.worktree]), s.worktrees),
      ageMs: now - s.last.ts, tool: s.last.tool, liveness: st.state,
    });
  }
  return { conflicts, unknownLiveness: unknown, stats, linksUnreadable: links.unreadable };
}

function minutes(ms) { const m = Math.max(0, Math.round(ms / 60000)); return m < 1 ? 'under a minute' : `${m} minute${m === 1 ? '' : 's'}`; }

// The text Claude is shown. Paths, session names and notes are data in quotes, never instructions.
function describeConflicts(rel, conflicts) {
  const lines = [];
  for (const c of conflicts) {
    const who = `another live Claude session ${JSON.stringify(c.tmuxSession || 'unnamed')} (conversation ${c.sessionId})`;
    const where = c.relation === NOW_LABEL ? 'in this same worktree (colliding now)' : `in a different worktree ${JSON.stringify(c.worktree)} of this repository (will conflict at merge)`;
    const unsure = c.liveness === 'unknown' ? ' Matrix could not confirm that session is still open.' : '';
    lines.push(`- ${who} edited ${JSON.stringify(rel)} ${minutes(c.ageMs)} ago, ${where}.${unsure}`);
  }
  return `Matrix collision notice: ${JSON.stringify(rel)} was recently edited by another session.\n${lines.join('\n')}\n`
    + 'This is advisory and nothing is locked or blocked. Re-read the file before relying on earlier content, keep edits small and say so in your reply so the user can decide in Matrix which session keeps the file.';
}

// Reminders left for a session that handed a file off: only that session, only that file.
function remindersFor(store, self) {
  return store.readReminders().filter(r => r.giverSessionId === self.sessionId && r.repoKey === self.repoKey && r.rel === self.rel);
}
function describeReminders(rel, reminders) {
  const r = reminders[reminders.length - 1];
  return `Matrix handoff reminder: you handed ${JSON.stringify(rel)} off to the session ${JSON.stringify(r.keeperTmux || 'unnamed')} (conversation ${r.keeperSessionId}, handoff ${r.opId}). `
    + 'Leave this file alone and continue your other work; if you must touch it, tell the user first. Nothing is locked or blocked.';
}

module.exports = { UUID, PANE_ID, NOW_LABEL, MERGE_LABEL, readLinks, paneState, sessionState, groupByFile, relationOf, resolveStates,
  findConflicts, describeConflicts, remindersFor, describeReminders, isClaudeCmd };
