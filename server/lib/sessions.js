'use strict';
// Live tmux session enumeration and notification routing.
//
// Every live session is returned and stays independently addressable: `name`/`targetSession`
// is the opaque tmux routing name and `projectName` is the project it works on. Sessions that
// share a project get an instance suffix rather than being merged away. Extracted from
// server.js with no behaviour change.

const { execFile } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const {
  resolveProjectIdentity, describeFromPaneTitle, assignInstanceLabels, resolveNotificationTarget,
} = require('./session-identity');
const { readProjects, buildPathRegistry, detectDescription } = require('./projects');
const attention = require('./attention');
const laneGroups = require('./lane-groups');
const { collectDirectSessions } = require('./direct-sessions');

// One whole-server listing per kind instead of three commands per session: with dozens of
// sessions the per-session form spent seconds in synchronous shells and froze every request.
// Arguments go straight to tmux (no shell), asynchronously and with a timeout.
const SEP = '\t';
const SESSION_FORMAT = ['#{session_name}', '#{session_windows}', '#{session_attached}', '#{session_path}',
  '#{session_activity}', '#{session_id}', '#{session_created}', '#{@matrix_project}', '#{@matrix_provider}',
  '#{@matrix_model}', '#{@matrix_thread}', '#{@matrix_lane}'].join(SEP);
const WINDOW_FORMAT = ['#{session_name}', '#{window_index}', '#{window_name}', '#{window_active}'].join(SEP);
const PANE_FORMAT = ['#{session_name}', '#{pane_current_command}', '#{pane_current_path}', '#{pane_title}'].join(SEP);

function runTmux(args) {
  return new Promise((resolve, reject) => {
    execFile('tmux', args, { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

const rows = raw => String(raw).split('\n').filter(Boolean).map(line => line.split(SEP));

function groupBySession(raw) {
  const out = new Map();
  for (const [session, ...rest] of rows(raw)) {
    if (!out.has(session)) out.set(session, []);
    out.get(session).push(rest);
  }
  return out;
}

// Claude CLI shows as 'claude' or as a bare version number like '2.1.85'.
const isClaudeCmd = cmd => cmd.includes('claude') || /^\d+\.\d+\.\d+$/.test(cmd.trim());
const isCodexCmd = cmd => cmd.includes('codex');
const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bindingPath = () => process.env.MATRIX_CODEX_BINDINGS || path.join(process.env.MATRIX_HOME || path.join(os.homedir(), '.matrix'), 'codex-session-bindings.json');

function bindingForSession(session, threadId, file = bindingPath()) {
  let records;
  try { records = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!records || typeof records !== 'object' || Array.isArray(records)) return null;
  const valid = ([id, r]) => id === r?.bindingId && r.provider === 'codex' && THREAD_ID_RE.test(r.threadId || '');
  const hits = Object.entries(records).filter(e => valid(e) && e[1].tmuxSession === session);
  if (hits.length === 1) return { bindingId: hits[0][0], ...hits[0][1] };
  if (threadId && THREAD_ID_RE.test(threadId)) {
    const byThread = Object.entries(records).filter(e => valid(e) && e[1].threadId === threadId);
    if (byThread.length === 1) {
      byThread[0][1].tmuxSession = session;
      try { fs.writeFileSync(file, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 }); } catch {}
      return { bindingId: byThread[0][0], ...byThread[0][1] };
    }
    if (byThread.length === 0) {
      const bindingId = `codex-${threadId}`;
      const record = { bindingId, provider: 'codex', threadId, tmuxSession: session, autoRegistered: true, createdAt: Date.now() };
      records[bindingId] = record;
      try { fs.writeFileSync(file, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 }); } catch {}
      return { ...record };
    }
  }
  return null;
}

function readPanes(panes, sessionPath) {
  let projectPath = sessionPath;
  let paneTitle = '';
  const claudeRunning = panes.some(p => isClaudeCmd(p[0] || ''));
  const codexRunning = panes.some(p => isCodexCmd(p[0] || ''));
  const chosen = panes.find(p => isClaudeCmd(p[0] || '') || isCodexCmd(p[0] || '')) || panes[0];
  if (chosen && chosen[1]) projectPath = chosen[1];
  if (chosen && chosen[2]) paneTitle = chosen[2];
  return { claudeRunning, codexRunning, projectPath, paneTitle };
}

// "no server running" is an empty list, not a failure: there are simply no sessions.
const noServer = err => /no server running|error connecting|no sessions/i.test(String(err && (err.stderr || err.message)));

async function collectSessions(run = runTmux, { collectDirect } = {}) {
  let raw;
  let windowsRaw;
  let panesRaw;
  try {
    [raw, windowsRaw, panesRaw] = await Promise.all([
      run(['list-sessions', '-F', SESSION_FORMAT]),
      run(['list-windows', '-a', '-F', WINDOW_FORMAT]),
      run(['list-panes', '-a', '-F', PANE_FORMAT]),
    ]);
  } catch (err) {
    if (noServer(err)) return [];
    throw err;
  }
  const windowsBySession = groupBySession(windowsRaw);
  const panesBySession = groupBySession(panesRaw);
  const homeDir = os.homedir();
  const username = os.userInfo().username;
  const registry = buildPathRegistry();
  const confProjects = readProjects();
  // session_id and session_created pin the *incarnation*: a killed and recreated session
  // with the same name is a different session, which the brief store relies on.
  const sessions = rows(raw).map(fields => {
    const [name, windows, attached, sessionPath, activityTs, sessionId, createdAt, explicitRaw, providerRaw, modelRaw, threadRaw, laneRaw] = fields;
    const windowList = (windowsBySession.get(name) || []).map(([index, wname, active]) => (
      { index: parseInt(index), name: wname, active: active === '1' }));
    const { claudeRunning, codexRunning, projectPath, paneTitle } = readPanes(panesBySession.get(name) || [], sessionPath);

    // Canonical project identity — the evidence chain lives in lib/session-identity.js.
    // Pane titles are conversation topics, so they only ever feed the description below.
    const explicitProject = (explicitRaw || '').trim();
    const identity = resolveProjectIdentity({
      sessionName: name, explicitProject, cwd: projectPath, homeDir, username, registry,
    });
    const projectName = identity.projectName;
    const projectConfirmed = identity.confirmed;

    // Don't match by path when the path is the home dir — that would give every numeric
    // home-dir session the generic "home directory" description.
    let description = '';
    const confMatch = confProjects.find(p =>
      p.name === name || p.name === projectName.toLowerCase() ||
      (p.path === projectPath && projectPath !== homeDir)
    );
    description = confMatch?.description ? confMatch.description : detectDescription(projectPath);
    if (!description && !projectConfirmed && paneTitle) {
      description = describeFromPaneTitle({
        paneTitle, cwd: projectPath, homeDir, username, hostname: os.hostname(),
      });
    }

    const binding = providerRaw === 'codex' ? bindingForSession(name, threadRaw) : null;
    return {
      name,
      targetSession: name,
      projectName,
      projectSource: identity.source,
      description,
      windows: parseInt(windows),
      attached: attached === '1',
      path: projectPath,
      windowList,
      claudeRunning,
      // The Codex desktop TUI may report its Node helper as the pane command.
      // Provider tags are written only after an exact UUID is bound, so they are
      // the authoritative liveness signal for a Matrix-launched Codex pane.
      codexRunning: providerRaw === 'codex' || codexRunning,
      provider: providerRaw === 'codex' ? 'codex' : (claudeRunning ? 'claude' : null),
      model: providerRaw === 'codex' && modelRaw ? modelRaw : null,
      codexThreadId: providerRaw === 'codex' && THREAD_ID_RE.test(threadRaw || '') ? threadRaw : null,
      matrixBindingId: binding && binding.threadId === threadRaw ? binding.bindingId : null,
      matrixProject: providerRaw === 'codex' ? explicitProject : null,
      lane: providerRaw === 'codex' && laneRaw ? laneRaw : null,
      // needsAttention is driven by notification hooks, not tmux parsing.
      needsAttention: !!attention.pendingAttention[name],
      alert: attention.alertSummary(name),
      lastActivity: parseInt(activityTs) || 0,
      projectConfirmed,
      sessionId: sessionId || '',
      createdAt: parseInt(createdAt) || null,
    };
  });

  // Merge non-tmux Claude sessions discovered from bare iTerm windows.
  // When a custom run function is supplied (tests), skip direct discovery unless explicitly provided.
  const discoverDirect = collectDirect || (run === runTmux ? collectDirectSessions : async () => []);
  let direct = [];
  try { direct = await discoverDirect(); } catch (err) {
    console.error('[sessions] direct session discovery failed:', err.message);
  }

  return assignInstanceLabels(sessions.concat(direct));
}

// Attention changes between listings (a hook fires, the user answers), so it is applied
// and the order recomputed each time the list is served, not frozen into the cache.
// Supplies each row's goal line (server/lib/row-goals.js); null until the server installs it.
let goalFor = () => null;
function setGoalSource(fn) { goalFor = typeof fn === 'function' ? fn : () => null; }
// Supplies each row's longer description: the session's latest recap, the text its goal
// label is made from. Shown under the label where a row has room (the RM2's tall rows).
let summaryFor = () => null;
function setSummarySource(fn) { summaryFor = typeof fn === 'function' ? fn : () => null; }

function decorate(list) {
  const served = laneGroups.annotate(list).map(s => ({ ...s, goal: goalFor(s.name), summary: summaryFor(s.name), needsAttention: !!attention.pendingAttention[s.name], alert: attention.alertSummary(s.name) }));
  // Sort: attention first, then identified projects above fallback names, then by activity
  served.sort((a, b) => {
    if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
    if (a.projectConfirmed !== b.projectConfirmed) return a.projectConfirmed ? -1 : 1;
    return b.lastActivity - a.lastActivity;
  });
  attention.setLastSessions(served);
  return served;
}

// Every tab polls this list. Concurrent callers share one listing, and a listing younger
// than `maxAgeMs` is reused, so N open tabs cost one set of tmux calls, not N.
const MAX_AGE_MS = 1500;
let cached = null;
let cachedAt = 0;
let inflight = null;

function refresh(run, opts) {
  if (!inflight) {
    inflight = collectSessions(run, opts)
      .then(list => { cached = list; cachedAt = Date.now(); return list; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

async function listLiveSessions({ maxAgeMs = MAX_AGE_MS, run, collectDirect } = {}) {
  if (cached && Date.now() - cachedAt < maxAgeMs) return decorate(cached);
  return decorate(await refresh(run, { collectDirect }));
}

function resetSessionCache() { cached = null; cachedAt = 0; inflight = null; }

// Resolve a notification against recent session data; re-list tmux when that data is
// stale or does not contain the target.
async function resolveLiveNotificationTarget(input) {
  const recent = attention.lastSessions();
  if (recent.length && Date.now() - attention.lastSessionsAt() < 5000) {
    const hit = resolveNotificationTarget(input, recent);
    if (hit.targetSession) return hit;
  }
  return resolveNotificationTarget(input, await listLiveSessions({ maxAgeMs: 0 }));
}

// Prune attention for sessions that no longer exist. Attention is NOT cleared from what the
// pane looks like: Claude's idle status bar always shows a context meter ("█████░░ 83%"),
// which a screen check read as "busy again" and so wiped every alert within ten seconds.
// It clears when the user acts — answers from Matrix (/api/send), dismisses it, or answers
// in the terminal, which the Claude Code hook reports through /api/attention/clear.
function sweepAttention() {
  if (Object.keys(attention.pendingAttention).length === 0) return;
  const sessData = attention.lastSessions();
  if (sessData.length === 0) return; // dashboard hasn't polled yet; try again next tick

  const validKeys = new Set();
  for (const s of sessData) {
    validKeys.add(s.name);
    if (s.displayName) { validKeys.add(s.displayName); validKeys.add(s.displayName.toLowerCase()); }
  }
  for (const key of Object.keys(attention.pendingAttention)) {
    if (!validKeys.has(key)) {
      delete attention.pendingAttention[key];
      delete attention.pendingAlerts[key];
      delete attention.dismissedUntilChange[key];
      delete attention.lastSeenQuestions[key];
    }
  }
}

// Brief session resolution and pane capture deliberately do NOT live here: they run on the
// shell-free, asynchronous, timeout-bounded boundary in server/lib/brief-tmux.js so no
// request can block on tmux and no session name can reach a shell.

module.exports = {
  listLiveSessions, resolveLiveNotificationTarget, sweepAttention, collectSessions, resetSessionCache, setGoalSource, setSummarySource, bindingForSession,
};
