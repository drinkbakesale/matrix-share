'use strict';
// POST /api/claude-sessions/relay {sessionId, cwd, message}: puts a message into the Claude Code
// conversation with that session id, as if it had been typed there. The build controller uses it
// to ask a build's question in the chat that started the build, so the answer is given there too.
//
// - Live: the pane the session is in (from the hook's session-links record) gets the message.
// - Gone: the conversation is reopened (`claude --resume <id>` in a new tmux session, in the
//   directory it was started from) and the message is typed into it.
//
// Loopback only: anything that can type into a bypass-mode Claude can run commands, and the
// server also listens on the LAN for the phone. The Host header must name this Mac too, which
// refuses a Tailscale Serve proxy (it arrives from 127.0.0.1 under the tailnet name) and a
// DNS-rebinding page in a local browser. Session ids and folders are validated before any
// tmux call, and tmux is only ever called with argument vectors.

const fs = require('fs');
const path = require('path');

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PANE_ID = /^%\d+$/;
const MAX_MESSAGE_CHARS = 6000;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
// C0/C1 controls and DEL would arrive as keystrokes (ESC interrupts, Ctrl-C clears, ESC[Z
// switches permission mode). Tab and newline are text.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const READY_WAIT_MS = 60000;
const READY_POLL_MS = 1500;
const REOPEN_MEMORY_MS = 10 * 60 * 1000;
const isClaudeCmd = cmd => cmd.includes('claude') || /^\d+\.\d+\.\d+$/.test(cmd.trim());

function checkRequest(body) {
  const sessionId = body && body.sessionId;
  const cwd = body && body.cwd;
  const message = body && body.message;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw new Error('sessionId is not a Claude Code session id');
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || /[\u0000-\u001f]/.test(cwd)) throw new Error('cwd must be an absolute folder');
  if (typeof message !== 'string' || !message.trim()) throw new Error('message is empty');
  if (message.length > MAX_MESSAGE_CHARS) throw new Error(`message is over ${MAX_MESSAGE_CHARS} characters`);
  if (CONTROL.test(message)) throw new Error('message is carrying control characters');
  return { sessionId, cwd, message };
}

// Every link record naming this session, newest first. A tmux session has one record, rewritten
// by the hook whenever the Claude in it changes, so a record naming us is the latest word on its pane.
function readLinks(linksDir, sessionId) {
  let names;
  try { names = fs.readdirSync(linksDir); } catch { return []; }
  const links = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const link = JSON.parse(fs.readFileSync(path.join(linksDir, name), 'utf8'));
      if (link && link.sessionId === sessionId && PANE_ID.test(link.paneId || '')) links.push(link);
    } catch { /* a half-written or foreign file is not a link */ }
  }
  return links.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

// The pane is live only if it still exists, still runs Claude, and belongs to the tmux session the
// record was written for: a record older than its tmux session was left by an earlier session that
// tmux has since reused the number of, and that pane holds some other conversation.
async function livePane(link, run) {
  let out;
  try {
    out = await run(['display-message', '-p', '-t', link.paneId, '#{pane_id}|#{session_created}|#{pane_current_command}']);
  } catch { return null; }
  const [pane, created, command] = String(out).trim().split('|');
  if (pane !== link.paneId || !isClaudeCmd(command || '')) return null;
  const createdMs = parseInt(created, 10) * 1000;
  if (!Number.isFinite(createdMs) || !(link.updatedAt >= createdMs)) return null;
  return pane;
}

// Claude's input box, empty: a rule line, `❯` alone, a rule line. Anything else on screen (a
// menu, a picker, a dialog, the user's half-typed draft) would take the typed keys as choices
// or merge with them, so the relay waits for this. A busy turn still shows the box; typing
// there is queued by Claude Code as the next message.
function atEmptyInputBox(screen) {
  const lines = String(screen).split('\n').map(l => l.replace(/\s+$/, ''));
  for (let i = lines.length - 2; i >= 1; i -= 1) {
    if (/^\s*❯/.test(lines[i])) {
      return /^\s*❯$/.test(lines[i]) && /^─{8,}/.test(lines[i - 1]) && /^─{8,}/.test(lines[i + 1]);
    }
  }
  return false;
}

function createSessionRelay({ linksDir, tmux, typeInto, launcher, exists = p => fs.existsSync(p),
  sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now, readyWaitMs = READY_WAIT_MS }) {
  const inFlight = new Map(); // one delivery per conversation at a time: two at once could reopen it twice
  // Conversations this relay reopened. The reopened Claude's link is written by an async hook, so
  // a second relay soon after could find no link and reopen the conversation a second time.
  const reopened = new Map();

  async function waitForInputBox(pane) {
    const deadline = now() + readyWaitMs;
    for (;;) {
      if (atEmptyInputBox(await tmux(['capture-pane', '-p', '-t', pane]))) return;
      if (now() >= deadline) throw new Error('the chat is not at an empty input box (a menu, dialog or unsent draft is open)');
      await sleep(READY_POLL_MS);
    }
  }

  async function typeIntoLive(pane, session, message, recheck) {
    await waitForInputBox(pane);
    // The wait can last a minute; the conversation may have moved or been replaced meanwhile.
    if (recheck) await recheck();
    await typeInto(pane, message + '\r');
    return { delivered: 'typed', session, pane };
  }

  // The live pane holding this conversation, or null when it is not open anywhere.
  async function findLive(sessionId) {
    for (const link of readLinks(linksDir, sessionId)) {
      const pane = await livePane(link, tmux);
      if (pane) return { session: link.tmuxSession, pane };
    }
    const recent = reopened.get(sessionId);
    if (recent && now() - recent.at < REOPEN_MEMORY_MS
        && await livePane({ paneId: recent.pane, updatedAt: recent.at }, tmux)) {
      return { session: recent.session, pane: recent.pane };
    }
    return null;
  }

  async function reopen(sessionId, cwd, launchArgs) {
    if (!exists(cwd)) throw new Error(`the conversation's folder no longer exists: ${cwd}`);
    const { session, pane, windowError } = await launcher.launch({ cwd, resume: sessionId, ...launchArgs });
    reopened.set(sessionId, { session, pane, at: now() });
    if (windowError) console.error(`[relay] reopened ${sessionId} in tmux ${session}; no iTerm2 window: ${windowError}`);
    return { session, pane };
  }

  async function deliver({ sessionId, cwd, message }) {
    const live = await findLive(sessionId);
    if (live) return typeIntoLive(live.pane, live.session, message);
    const { session, pane } = await reopen(sessionId, cwd, { request: message, windowRequired: false });
    return { delivered: 'reopened', session, pane };
  }

  // Shown in Matrix, not in a terminal: a reopen types nothing and opens no iTerm2 window.
  async function show({ sessionId, cwd }) {
    const live = await findLive(sessionId);
    if (live) return { opened: 'live', ...live };
    return { opened: 'reopened', ...(await reopen(sessionId, cwd, { request: '', openWindow: false })) };
  }

  function queued(sessionId, work) {
    const previous = inFlight.get(sessionId) || Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    inFlight.set(sessionId, next);
    next.finally(() => { if (inFlight.get(sessionId) === next) inFlight.delete(sessionId); }).catch(() => {});
    return next;
  }
  // Coordination delivery (collision handoffs): only ever into the conversation's own live pane.
  // The target is looked up again inside the queue, right before typing, and a conversation that
  // has ended, moved or been replaced fails instead of being reopened or typed into elsewhere.
  async function deliverLive({ sessionId, message }, expectPane) {
    const verify = async pane => {
      const live = await findLive(sessionId);
      if (!live) throw new Error('that conversation is not open in a live session (it ended or was replaced); nothing was typed');
      if ((pane && live.pane !== pane) || (expectPane && live.pane !== expectPane)) {
        throw new Error('that conversation is no longer in the pane the handoff was started with; nothing was typed');
      }
      return live;
    };
    const live = await verify();
    return typeIntoLive(live.pane, live.session, message, () => verify(live.pane));
  }
  return {
    relay(request) {
      const checked = checkRequest(request);
      return queued(checked.sessionId, () => deliver(checked));
    },
    relayLive(request, { expectPane } = {}) {
      const checked = checkRequest(request);
      return queued(checked.sessionId, () => deliverLive(checked, expectPane));
    },
    async open(request) {
      const checked = checkRequest({ ...(request || {}), message: '-' });
      return queued(checked.sessionId, () => show(checked));
    },
    // Other typists into a conversation (lib/clear-resume.js) take the same per-conversation turn.
    exclusive(sessionId, work) { return queued(sessionId, work); },
  };
}

const fromThisMac = req => LOOPBACK.has(req.socket.remoteAddress) && LOCAL_HOST.test(String(req.headers.host || ''));

function mount(app, { relay }) {
  // POST /api/claude-sessions/open {sessionId, cwd}: the tmux session (a Matrix row) holding that
  // conversation, reopened with --resume if it is closed. The build dashboard's "Open chat" uses
  // it, then shows the row in Matrix desktop. Loopback only, like the relay: a reopen starts Claude.
  app.post('/api/claude-sessions/open', async (req, res) => {
    if (!fromThisMac(req)) return res.status(403).json({ error: 'only this Mac may open a session' });
    try {
      const out = await relay.open(req.body);
      console.log(`[relay] open ${req.body.sessionId}: ${out.opened} in tmux ${out.session}`);
      res.json({ ok: true, ...out });
    } catch (err) {
      console.error(`[relay] open failed: ${err.message}`);
      res.status(/sessionId|cwd must/.test(err.message) ? 400 : 500).json({ error: err.message });
    }
  });

  app.post('/api/claude-sessions/relay', async (req, res) => {
    if (!fromThisMac(req)) return res.status(403).json({ error: 'only this Mac may relay into a session' });
    try {
      const out = await relay.relay(req.body);
      console.log(`[relay] ${req.body.sessionId} ${out.delivered} in tmux ${out.session}`);
      res.json({ ok: true, ...out });
    } catch (err) {
      console.error(`[relay] failed: ${err.message}`);
      res.status(/sessionId|cwd must|message is/.test(err.message) ? 400 : 500).json({ error: err.message });
    }
  });
}

module.exports = { createSessionRelay, mount, checkRequest, readLinks, livePane, atEmptyInputBox, MAX_MESSAGE_CHARS };
