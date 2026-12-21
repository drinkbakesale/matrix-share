'use strict';
// POST /api/claude-sessions/clear-resume: the Stop hook asks Matrix to start a fresh conversation in the
// session's pane and type a resume instruction that loads the handoff note. Always a restart, never /clear
// (see allowClearMode): /clear makes Claude-in-Chrome close the session's browser tabs.
//
// Safety: loopback only, one cycle per session, no typing into ambiguous/reused/replaced
// panes, handoff path validated (regular file, under owned root, no symlinks), clear
// acknowledged before resume with pre-clear screen comparison, pane revalidated before
// typing, retries for resume-only after clear, finite attempts with cooldown.
//
// A1-2: Clear acknowledgement tied to operation via pre-clear screen comparison.
//       Hook exit wait before typing. Pane revalidated before resume. Busy/draft deferred.
// A1-3: Server instance tracking. Cleared operations retry resume only. Cooldown and
//       finite attempts. Exhausted operations retain handoff. Server restart reconciliation.

const fs = require('fs');
const path = require('path');
const { sendText } = require('./type-parts');

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const VALID_MODES = new Set(['clear', 'restart']);
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const MAX_RESUME_BYTES = 16384;
const CLEAR_ACK_TIMEOUT_MS = 30000;
const CLEAR_ACK_POLL_MS = 1500;
const RESUME_READY_TIMEOUT_MS = 30000;
const RESUME_READY_POLL_MS = 1500;
const MAX_RETRIES = 3;
const RETRY_COOLDOWN_MS = 5000;
const MAX_KEYS_BYTES = 2000;
// How long to wait for the pane to settle at an idle input box before a restart (returns as soon as it is idle).
// 2 s was too short: a live cycle was refused with "hook did not exit within timeout" while the pane was still
// finishing its turn (2026-12-04, 1 of 9 cycles), so that session was simply not restarted.
const HOOK_EXIT_WAIT_MS = 30000;

function createStateStore(stateDir) {
  function filePath(sessionId) { return path.join(stateDir, `${sessionId}.clearresume.json`); }
  return {
    read(sessionId) {
      try { return JSON.parse(fs.readFileSync(filePath(sessionId), 'utf8')); }
      catch { return { state: 'idle', cycleId: null }; }
    },
    write(sessionId, state) {
      fs.mkdirSync(stateDir, { recursive: true });
      const tmp = filePath(sessionId) + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, filePath(sessionId));
    },
  };
}

function validateHandoffPath(handoffPath, allowedRoot) {
  if (typeof handoffPath !== 'string' || !handoffPath) throw new Error('handoffPath is required');
  const resolved = path.resolve(handoffPath);
  const normalRoot = path.resolve(allowedRoot);
  if (!resolved.startsWith(normalRoot + path.sep) && resolved !== normalRoot) {
    throw new Error('handoffPath is outside the allowed root');
  }
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) throw new Error('handoffPath is a symlink');
    if (!st.isFile()) throw new Error('handoffPath is not a regular file');
    if (st.size === 0) throw new Error('handoffPath is empty');
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error('handoffPath does not exist');
    throw e;
  }
  if (CONTROL.test(resolved)) throw new Error('handoffPath contains control characters');
  return resolved;
}

function isClearAcknowledged(screen, preClearScreen) {
  const text = String(screen);
  if (!/bypass permissions on|Tips for using Claude/i.test(text)) return false;
  const lines = text.split('\n').filter(l => l.trim());
  if (lines.length > 15) return false;
  if (preClearScreen) {
    const preLines = String(preClearScreen).split('\n').filter(l => l.trim());
    if (preLines.join('\n') === lines.join('\n')) return false;
    const PERSISTENT_UI = /bypass permissions|Tips for using Claude/i;
    const preContent = preLines.filter(l =>
      !/^─+$/.test(l) && !/^\s*❯/.test(l) && l.length > 10 && !PERSISTENT_UI.test(l)
    );
    for (const cl of preContent) {
      if (text.includes(cl)) return false;
    }
  }
  if (!atInputBox(text)) return false;
  return true;
}

// A fresh Claude shows a placeholder in its empty box: `❯` + U+00A0 + `Try "…"`. It is not a draft.
const PLACEHOLDER = /^\s*❯\s*Try ".*"$/;

function atInputBox(screen) {
  const lines = String(screen).split('\n').map(l => l.replace(/\s+$/, ''));
  for (let i = lines.length - 2; i >= 1; i -= 1) {
    if (/^\s*❯/.test(lines[i])) {
      return (/^\s*❯$/.test(lines[i]) || PLACEHOLDER.test(lines[i])) &&
        /^─{8,}/.test(lines[i - 1]) && /^─{8,}/.test(lines[i + 1]);
    }
  }
  return false;
}

function isBusyOrDraft(screen) {
  const text = String(screen);
  const lines = text.split('\n').map(l => l.replace(/\s+$/, ''));
  for (let i = lines.length - 2; i >= 1; i -= 1) {
    if (/^\s*❯/.test(lines[i])) {
      if (PLACEHOLDER.test(lines[i])) break;
      const afterPrompt = lines[i].replace(/^\s*❯\s*/, '');
      if (afterPrompt.trim()) return 'draft';
      break;
    }
  }
  if (/⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/.test(text)) return 'busy';
  return false;
}

function createClearResume({
  relay, linksDir, tmux, typeInto,
  acceptDialogs = () => Promise.resolve([]),
  stateDir = null,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  now = Date.now,
  handoffRoot = null,
  hookExitWaitMs = HOOK_EXIT_WAIT_MS,
  clearAckTimeoutMs = CLEAR_ACK_TIMEOUT_MS,
  resumeReadyTimeoutMs = RESUME_READY_TIMEOUT_MS,
  retryCooldownMs = RETRY_COOLDOWN_MS,
  // Tests only. Matrix never types /clear: Claude-in-Chrome closes a conversation's browser tabs on /clear (measured
  // 2026-12-03), while a restart leaves them open and Matrix hands the SAME tabs to the next conversation. So every
  // request, whatever mode it names, runs as a restart (user rule 2026-12-04: tab continuity across a session).
  allowClearMode = false,
}) {
  const os = require('os');
  const homeDir = os.homedir();
  const defaultHandoffRoot = path.join(homeDir, '.local', 'state', 'claude-auto-clear', 'handoffs');
  const effectiveHandoffRoot = handoffRoot || defaultHandoffRoot;
  const effectiveStateDir = stateDir || path.join(homeDir, '.claude', 'state', 'clear-resume');
  const store = createStateStore(effectiveStateDir);
  const serverId = `srv-${now()}-${Math.random().toString(36).slice(2, 8)}`;

  function findLink(sessionId) {
    let names;
    try { names = fs.readdirSync(linksDir); } catch { return null; }
    const links = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const link = JSON.parse(fs.readFileSync(path.join(linksDir, name), 'utf8'));
        if (link && link.sessionId === sessionId && /^%\d+$/.test(link.paneId || '')) {
          links.push(link);
        }
      } catch { /* skip malformed */ }
    }
    if (links.length === 0) return null;
    if (links.length > 1) throw new Error('ambiguous: multiple session-links for this session');
    return links[0];
  }

  async function validatePane(link) {
    let out;
    try {
      out = await tmux(['display-message', '-p', '-t', link.paneId,
        '#{pane_id}|#{session_created}|#{pane_current_command}']);
    } catch { throw new Error('pane no longer exists'); }
    const [pane, created, command] = String(out).trim().split('|');
    if (pane !== link.paneId) throw new Error('pane id mismatch');
    const isClaudeCmd = cmd => cmd.includes('claude') || /^\d+\.\d+\.\d+$/.test(cmd.trim());
    if (!isClaudeCmd(command || '')) throw new Error('pane is not running Claude');
    const createdMs = parseInt(created, 10) * 1000;
    if (!Number.isFinite(createdMs) || !(link.updatedAt >= createdMs)) {
      throw new Error('pane belongs to a reused tmux session');
    }
    return pane;
  }

  async function capturePane(pane) {
    return String(await tmux(['capture-pane', '-p', '-t', pane]));
  }

  async function typeClear(pane) {
    await sendText(pane, '/clear', tmux);
    await sleep(80);
    await tmux(['send-keys', '-t', pane, '-H', '0x0d']);
  }

  async function waitForClearAck(pane, timeoutMs, preClearScreen) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      await sleep(CLEAR_ACK_POLL_MS);
      const screen = await capturePane(pane);
      if (isClearAcknowledged(screen, preClearScreen)) return true;
    }
    return false;
  }

  async function waitForInputBox(pane, timeoutMs) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const screen = await capturePane(pane);
      if (atInputBox(screen)) return true;
      await sleep(RESUME_READY_POLL_MS);
    }
    return false;
  }

  async function typeResume(pane, handoffPath) {
    const text = `Resume work from the handoff note at ${handoffPath}. ` +
      'Read it first, then continue the work described there. ' +
      'Pick up exactly where the previous session left off.';
    if (Buffer.byteLength(text) > MAX_RESUME_BYTES) {
      throw new Error('resume text exceeds byte limit');
    }
    await sendText(pane, text, tmux);
    await sleep(80);
    await tmux(['send-keys', '-t', pane, '-H', '0x0d']);
    // A Claude that has only just started can swallow the Enter (seen live after restart): the
    // message then sits unsent in the box. Confirm it left the box; press Enter again if not.
    for (let i = 0; i < 4; i += 1) {
      await sleep(1500);
      const screen = await capturePane(pane);
      if (!(isBusyOrDraft(screen) === 'draft' && screen.includes('Resume work from the handoff note'))) return;
      await tmux(['send-keys', '-t', pane, '-H', '0x0d']);
    }
    throw new Error('resume message stayed unsent in the input box');
  }

  function preserveTranscript(link) {
    if (!link.transcriptPath) return;
    try {
      const transcriptDir = path.dirname(link.transcriptPath);
      const backupName = path.basename(link.transcriptPath, '.jsonl') + `.pre-clear-${Date.now()}.jsonl`;
      fs.copyFileSync(link.transcriptPath, path.join(transcriptDir, backupName));
    } catch { /* backup is best-effort */ }
  }

  async function waitForHookExit(pane, timeoutMs) {
    if (timeoutMs <= 0) return true;
    const deadline = now() + timeoutMs;
    let consecutiveIdle = 0;
    while (now() < deadline) {
      try {
        const screen = await capturePane(pane);
        const info = await tmux(['display-message', '-p', '-t', pane, '#{pane_current_command}']);
        const cmd = String(info).trim();
        const cmdIsClaudeProc = cmd.includes('claude') || /^\d+\.\d+\.\d+$/.test(cmd);
        const isIdle = cmdIsClaudeProc && atInputBox(screen) && !isBusyOrDraft(screen);
        if (isIdle) {
          consecutiveIdle++;
          if (consecutiveIdle >= 2) return true;
        } else {
          consecutiveIdle = 0;
        }
      } catch { consecutiveIdle = 0; }
      await sleep(500);
    }
    return false;
  }

  async function performClearResume({ sessionId, cwd, handoffPath, mode, cycleId }) {
    const link = findLink(sessionId);
    if (!link) throw new Error('no session-link found for this session');
    if (link.cwd && link.cwd !== cwd) throw new Error('cwd mismatch with session-link');
    const pane = await validatePane(link);

    if (hookExitWaitMs > 0) {
      const exited = await waitForHookExit(pane, hookExitWaitMs);
      if (!exited) throw new Error('hook did not exit within timeout');
    }

    const preClearScreen = await capturePane(pane);

    const busyState = isBusyOrDraft(preClearScreen);
    if (busyState) {
      store.write(sessionId, {
        ...store.read(sessionId), state: 'deferred',
        reason: busyState, deferredAt: now(),
      });
      throw new Error(`pane has ${busyState === 'draft' ? 'an unsent draft' : 'active work'}`);
    }

    preserveTranscript(link);

    store.write(sessionId, {
      state: 'clearing', cycleId, sessionId, cwd, handoffPath, mode,
      clearingAt: now(), serverId,
    });

    if (mode === 'clear') {
      await typeClear(pane);
      const acked = await waitForClearAck(pane, clearAckTimeoutMs, preClearScreen);
      if (!acked) throw new Error('clear was not acknowledged within timeout');

      store.write(sessionId, {
        state: 'cleared', cycleId, sessionId, cwd, handoffPath, mode,
        clearedAt: now(), retryCount: 0, serverId,
      });

      await validatePane(link);

      if (!(await waitForInputBox(pane, resumeReadyTimeoutMs))) {
        throw new Error('input box not ready after clear');
      }

      await validatePane(link);
      store.write(sessionId, { ...store.read(sessionId), state: 'resuming' });
      await typeResume(pane, handoffPath);

    } else if (mode === 'restart') {
      // Matrix panes run `exec claude`, so Claude IS the pane process: Ctrl-C never drops to a
      // shell, and anything typed afterwards lands in the old conversation. respawn-pane -k kills
      // it and starts a fresh login shell in the same pane id; Claude is then started the way the
      // session launcher does. Readiness only counts from the new process (pane_pid changed).
      const panePid = async () => String(await tmux(['display-message', '-p', '-t', pane, '#{pane_pid}'])).trim();
      const oldPid = await panePid();
      await tmux(['respawn-pane', '-k', '-t', pane, '-c', link.cwd || cwd]);

      const shellDeadline = now() + resumeReadyTimeoutMs;
      let shellReady = false;
      while (now() < shellDeadline) {
        const pid = await panePid();
        const cmd = String(await tmux(['display-message', '-p', '-t', pane, '#{pane_current_command}'])).trim();
        if (pid && pid !== oldPid && /^-?(zsh|bash|sh|fish)$/.test(cmd)) { shellReady = true; break; }
        await sleep(250);
      }
      if (!shellReady) throw new Error('pane did not come back to a shell after respawn');
      const newPid = await panePid();
      await sleep(300);
      await tmux(['send-keys', '-t', pane, 'exec claude --chrome --dangerously-skip-permissions', 'Enter']);
      await acceptDialogs(pane);

      const deadline = now() + resumeReadyTimeoutMs;
      let freshReady = false;
      while (now() < deadline) {
        const screen = await capturePane(pane);
        if (atInputBox(screen)) {
          const cmd = String(await tmux(['display-message', '-p', '-t', pane, '#{pane_current_command}'])).trim();
          const cmdOk = cmd.includes('claude') || /^\d+\.\d+\.\d+$/.test(cmd);
          if (cmdOk && (await panePid()) === newPid) {
            try { await validatePane(link); freshReady = true; break; } catch { /* still transitioning */ }
          }
        }
        await sleep(RESUME_READY_POLL_MS);
      }
      if (!freshReady) throw new Error('fresh Claude did not reach input box after restart');

      store.write(sessionId, {
        state: 'cleared', cycleId, sessionId, cwd, handoffPath, mode,
        clearedAt: now(), retryCount: 0, serverId,
      });

      await validatePane(link);
      store.write(sessionId, { ...store.read(sessionId), state: 'resuming' });
      await typeResume(pane, handoffPath);
    }

    store.write(sessionId, {
      state: 'resumed', cycleId, sessionId, cwd, handoffPath, mode,
      resumedAt: now(), serverId,
    });
  }

  async function performResumeOnly({ sessionId, cwd, handoffPath, mode, cycleId }) {
    const link = findLink(sessionId);
    if (!link) throw new Error('no session-link found for this session');
    const pane = await validatePane(link);

    if (!(await waitForInputBox(pane, resumeReadyTimeoutMs))) {
      throw new Error('input box not ready for resume');
    }

    store.write(sessionId, { ...store.read(sessionId), state: 'resuming', serverId });
    await typeResume(pane, handoffPath);
    store.write(sessionId, {
      state: 'resumed', cycleId, sessionId, cwd, handoffPath, mode,
      resumedAt: now(), serverId,
    });
  }

  function handleError(sessionId, err, afterClear) {
    try {
      const st = store.read(sessionId);
      const retries = st.retryCount || 0;
      if (afterClear || st.clearedAt) {
        if (retries < MAX_RETRIES) {
          store.write(sessionId, {
            ...st, state: 'cleared',
            retryCount: retries + 1, lastError: err.message, lastRetryAt: now(),
          });
        } else {
          store.write(sessionId, {
            ...st, state: 'failed', exhausted: true,
            lastError: err.message, failedAt: now(),
          });
        }
      } else {
        store.write(sessionId, {
          ...st, state: 'failed', lastError: err.message, failedAt: now(),
        });
      }
    } catch { /* state write failure */ }
  }

  async function execute({ sessionId, cwd, handoffPath, mode }) {
    if (!SESSION_ID.test(sessionId)) throw new Error('sessionId is not a valid session id');
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || CONTROL.test(cwd)) {
      throw new Error('cwd must be an absolute path');
    }
    if (!VALID_MODES.has(mode)) throw new Error(`mode must be one of: ${[...VALID_MODES].join(', ')}`);
    if (mode === 'clear' && !allowClearMode) {
      console.log(`[clear-resume] ${sessionId}: /clear requested, restarting instead (keeps the session's browser tabs)`);
      mode = 'restart';
    }

    const resolvedHandoff = validateHandoffPath(handoffPath, effectiveHandoffRoot);
    const existing = store.read(sessionId);

    if (existing.state === 'resumed') {
      return { operationId: existing.cycleId, state: 'resumed', deduplicated: true };
    }

    if (existing.state === 'cleared' ||
        (existing.state === 'failed' && existing.clearedAt)) {
      const retries = existing.retryCount || 0;
      if (retries >= MAX_RETRIES) {
        if (!existing.exhausted) {
          store.write(sessionId, { ...existing, state: 'failed', exhausted: true });
        }
        return { operationId: existing.cycleId, state: 'failed', exhausted: true };
      }
      if (existing.lastRetryAt && now() - existing.lastRetryAt < retryCooldownMs) {
        return { operationId: existing.cycleId, state: existing.state, cooldown: true };
      }

      const cycleId = existing.cycleId;
      store.write(sessionId, {
        ...existing, state: 'resuming', serverId,
        retryCount: retries + 1, lastRetryAt: now(),
      });

      relay.exclusive(sessionId, async () => {
        try {
          await performResumeOnly({
            sessionId, cwd: existing.cwd || cwd,
            handoffPath: existing.handoffPath || resolvedHandoff,
            mode: existing.mode || mode, cycleId,
          });
        } catch (err) {
          console.error(`[clear-resume] ${sessionId} resume-only: ${err.message}`);
          handleError(sessionId, err, true);
        }
      }).catch(err => {
        console.error(`[clear-resume] ${sessionId} exclusive failed: ${err.message}`);
      });

      return { operationId: cycleId, state: 'resuming' };
    }

    if (['queued', 'clearing', 'resuming'].includes(existing.state) &&
        existing.serverId === serverId) {
      return { operationId: existing.cycleId, state: existing.state, deduplicated: true };
    }

    if (['queued', 'clearing', 'resuming'].includes(existing.state) &&
        existing.serverId !== serverId && existing.clearedAt) {
      const retries = existing.retryCount || 0;
      if (retries >= MAX_RETRIES) {
        if (!existing.exhausted) {
          store.write(sessionId, { ...existing, state: 'failed', exhausted: true });
        }
        return { operationId: existing.cycleId, state: 'failed', exhausted: true };
      }
      if (existing.lastRetryAt && now() - existing.lastRetryAt < retryCooldownMs) {
        return { operationId: existing.cycleId, state: existing.state, cooldown: true };
      }

      const cycleId = existing.cycleId;
      store.write(sessionId, {
        ...existing, state: 'resuming', serverId,
        retryCount: retries + 1, lastRetryAt: now(),
      });

      relay.exclusive(sessionId, async () => {
        try {
          await performResumeOnly({
            sessionId, cwd: existing.cwd || cwd,
            handoffPath: existing.handoffPath || resolvedHandoff,
            mode: existing.mode || mode, cycleId,
          });
        } catch (err) {
          console.error(`[clear-resume] ${sessionId} stale resume-only: ${err.message}`);
          handleError(sessionId, err, true);
        }
      }).catch(err => {
        console.error(`[clear-resume] ${sessionId} exclusive failed: ${err.message}`);
      });

      return { operationId: cycleId, state: 'resuming' };
    }

    const cycleId = `${sessionId}-${now()}`;
    store.write(sessionId, {
      state: 'queued', cycleId, sessionId, cwd,
      handoffPath: resolvedHandoff, mode, queuedAt: now(), serverId,
    });

    const operationId = cycleId;
    relay.exclusive(sessionId, async () => {
      try {
        await performClearResume({
          sessionId, cwd, handoffPath: resolvedHandoff, mode, cycleId,
        });
      } catch (err) {
        console.error(`[clear-resume] ${sessionId}: ${err.message}`);
        handleError(sessionId, err, false);
      }
    }).catch(err => {
      console.error(`[clear-resume] ${sessionId} exclusive failed: ${err.message}`);
    });

    return { operationId, state: 'queued' };
  }

  function status(sessionId) {
    return store.read(sessionId);
  }

  return { execute, status, findLink, validatePane, waitForHookExit, _store: store, _serverId: serverId };
}

function fromThisMac(req) {
  return LOOPBACK.has(req.socket.remoteAddress) && LOCAL_HOST.test(String(req.headers.host || ''));
}

function mount(app, { clearResume }) {
  app.post('/api/claude-sessions/clear-resume', async (req, res) => {
    if (!fromThisMac(req)) return res.status(403).json({ error: 'only this Mac may trigger clear-resume' });
    try {
      const { sessionId, cwd, handoffPath, mode } = req.body || {};
      if (!sessionId || !cwd || !handoffPath) {
        return res.status(400).json({ error: 'sessionId, cwd, and handoffPath are required' });
      }
      const result = await clearResume.execute({
        sessionId, cwd, handoffPath, mode: mode || 'restart',
      });
      res.status(202).json({ ok: true, ...result });
    } catch (err) {
      console.error(`[clear-resume] request failed: ${err.message}`);
      const status = /sessionId|cwd|handoffPath|mode must|not a valid|outside|symlink|empty|control/.test(err.message) ? 400 : 500;
      res.status(status).json({ error: err.message });
    }
  });

  app.get('/api/claude-sessions/clear-resume/:sessionId', async (req, res) => {
    if (!fromThisMac(req)) return res.status(403).json({ error: 'only this Mac may check clear-resume status' });
    try {
      const state = clearResume.status(req.params.sessionId);
      res.json({ ok: true, ...state });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = {
  createClearResume, mount, createStateStore, validateHandoffPath,
  isClearAcknowledged, atInputBox, isBusyOrDraft, fromThisMac,
  MAX_KEYS_BYTES, CLEAR_ACK_TIMEOUT_MS, MAX_RETRIES, RETRY_COOLDOWN_MS,
  HOOK_EXIT_WAIT_MS,
};
