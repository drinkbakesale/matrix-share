'use strict';
// WebSocket: tmux pane streaming via capture-pane polling.
//
// The phone is a LOG VIEWER, not a screen mirror: the full scrollback is sent on every
// connection and growth is sent as `output`; a same-length change is sent as `screen`, which
// the client treats as a replaceable block. Extracted from server.js with no behaviour
// change — including the fact that a failed capture is flattened into an empty string. That
// is a real defect (the terminal silently stops updating), but fixing it is audit
// improvement 3, a separate build, not something this extraction may change.

const { execFileSync } = require('child_process');
const attention = require('./attention');
const chatFeed = require('./chat-feed');

const POLL_MS = 100;
const MAX_CAPTURE_ERRORS = 20;

// `session` and `window` arrive in the WebSocket query string, so they are attacker-shaped
// input. Two separate protections, because they stop two different things:
//   1. Every tmux call below is an argument vector, never a shell string. A name containing
//      a quote or a semicolon is one argument, not a command.
//   2. A name is never used AS a tmux target. tmux's target syntax is `session:window.pane`,
//      so `A:v2.1` addresses window `v2`, pane 1 — a pane the client never asked for. Names
//      are therefore only ever compared, by exact equality, against the names tmux itself
//      reported; what gets targeted is the `$id`/`@id` tmux issued for the match. Refusing
//      names containing `.` or `:` is NOT the protection — tmux allows both in a window
//      name, and refusing them would make real windows unreachable.
// So the only bound left is the one argv itself imposes, plus a sane length.
const SAFE_NAME = /^[^\u0000-\u001f]{1,200}$/;

function tmux(args, extra) {
  return execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...extra });
}

const { typeParts, leaveScrollMode, sendText, tmux: typingTmux } = require('./type-parts');

// Claude Code reads a burst of keystrokes that arrives in one write as a paste, and a return
// at the end of a paste is not a submit. Typing "message + \r" as one send-keys call left
// messages of roughly 90+ characters sitting fully typed in the input box (measured on a live
// session: 30/60 submitted, 90/120/800 stuck). So the text and the return go as two separate
// writes with a short gap — measured to submit at every length tried, up to 3000 characters.
const ENTER_GAP_MS = 80;

// One tmux invocation reports the history count and captures the tail of history plus the
// visible screen, so nothing can scroll by between the count and the capture. `window` caps
// how many history lines are captured (null = all of it).
const HISTORY_WINDOW = 2000;
function snapshot(target, window, run = tmux) {
  const start = window === null ? '-' : String(-window);
  const out = run(['display-message', '-p', '-t', target, '#{history_size}', ';',
    'capture-pane', '-p', '-t', target, '-S', start, '-E', '-'], { maxBuffer: 64 * 1024 * 1024 });
  const nl = out.indexOf('\n');
  const history = parseInt(out.slice(0, nl), 10);
  if (!Number.isFinite(history)) throw new Error('tmux did not report a history size');
  const body = out.slice(nl + 1).replace(/\n$/, '');
  const lines = body.split('\n');
  const historyInCapture = window === null ? history : Math.min(history, window);
  return { history, lines, historyInCapture };
}

// Which history lines are new since `previous`: exactly the last (history - previous) of the
// captured history. More than the capture holds means a resync from the full history.
function planHistory(previous, snap) {
  const grew = snap.history - previous;
  if (grew <= 0) return { lines: [] };
  if (grew > snap.historyInCapture) return { lines: [], resync: true };
  return { lines: snap.lines.slice(snap.historyInCapture - grew, snap.historyInCapture) };
}

// Typing is asynchronous and time-limited, and leaves tmux's scroll mode first (see
// server/lib/type-parts.js): a send into a scrolled-up pane once froze the whole server.
async function typeInto(target, data, { run = typingTmux, wait = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const text = String(data);
  if (!text) return;
  await leaveScrollMode(target, run);
  const submits = text.length > 1 && text.endsWith('\r');
  const body = submits ? text.slice(0, -1) : text;
  await sendText(target, body, run);   // long text goes as several writes (tmux size limit)
  if (submits) {
    await wait(ENTER_GAP_MS);
    await run(['send-keys', '-t', target, '-H', '0x0d']);
  }
}


const isClaudeCmd = cmd => cmd.includes('claude') || /^\d+\.\d+\.\d+$/.test(cmd.trim());

// Listing rows put the NAME last, so a name containing `|` cannot shift the other columns.
function rows(out, fields) {
  return out.trim().split('\n').filter(Boolean).map(line => {
    const parts = [];
    let rest = line;
    for (let i = 0; i < fields; i += 1) {
      const at = rest.indexOf('|');
      if (at === -1) { parts.push(rest); rest = ''; continue; }
      parts.push(rest.slice(0, at));
      rest = rest.slice(at + 1);
    }
    return [...parts, rest];
  });
}

function attach(wss, { port, linksDir = null }) {
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    const session = url.searchParams.get('session');
    let window = url.searchParams.get('window') || '';

    if (!session) {
      ws.close(1008, 'session parameter required');
      return;
    }
    if (!SAFE_NAME.test(session) || (window && !SAFE_NAME.test(window))) {
      ws.close(1008, 'invalid session or window name');
      return;
    }

    // Resolve before using. The session name is matched by exact equality against the live
    // list, which answers "does this session exist" and yields the id everything below is
    // addressed by; the pane enumeration — which already had to happen to find the Claude
    // window — answers "is the requested window real" and yields its id. A client therefore
    // cannot name a pane into existence, and cannot name one it did not ask for either.
    let sessionId = '';
    try {
      const hit = rows(tmux(['list-sessions', '-F', '#{session_id}|#{session_name}']), 1)
        .find(([, name]) => name === session);
      if (hit) sessionId = hit[0];
    } catch { sessionId = ''; }
    if (!sessionId) {
      ws.close(1008, 'no such tmux session');
      return;
    }
    let panes = [];
    try {
      panes = rows(tmux(['list-panes', '-s', '-t', sessionId, '-F', '#{window_id}|#{pane_current_command}|#{window_name}']), 2);
    } catch { panes = []; }
    if (!panes.length) {
      ws.close(1008, 'no such tmux session');
      return;
    }
    let windowId = '';
    if (window) {
      const hit = panes.find(([, , name]) => name === window);
      if (!hit) {
        ws.close(1008, 'no such tmux window in that session');
        return;
      }
      windowId = hit[0];
    } else {
      const claudePane = panes.find(([, cmd]) => isClaudeCmd(cmd || ''));
      if (claudePane) { window = claudePane[2]; windowId = claudePane[0]; }
    }

    // The tmux identifier for the resolved window, or for the session when no window was
    // resolved — the same fallback as before, expressed unambiguously.
    const target = windowId || sessionId;
    console.log(`[ws] streaming tmux target: ${target}`);

    // This connection's target is now fixed for its lifetime, but the window Claude runs in
    // is not: the user can quit it in one window and start it in another without the stream
    // noticing. Anything else that describes "this session" has to be told which pane is
    // actually on screen, or it drifts off to whichever window Claude moved to. Announced on
    // every connection, so an automatic reconnect re-synchronises the binding.
    function sendStreamTarget() {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stream-target', session, window, target }));
    }

    let pollInterval = null;
    let captureErrors = 0;

    // Never resize the pane — the local iTerm2 owns its size.
    function getPaneSize() {
      try {
        const info = tmux(['display-message', '-t', target, '-p', '#{pane_width}|#{pane_height}']).trim();
        const [w, h] = info.split('|');
        return { cols: parseInt(w) || 80, rows: parseInt(h) || 24 };
      } catch {
        return { cols: 80, rows: 24 };
      }
    }

    // The pane is two different things. Lines that have scrolled into tmux's HISTORY never
    // change again, and tmux counts them (#{history_size}); the VISIBLE screen at the bottom is
    // redrawn in place — Claude's spinner, input box, status bar and "Update installed" banner
    // live there. So history lines are sent once, as permanent `output`, by exact count; the
    // visible screen is only ever the replaceable `screen` block. Counting all lines instead
    // committed the redrawn bottom rows to the transcript (repeated banners) and skipped the
    // reply lines that were later drawn into those rows (missing chunks).
    let lastHistory = 0;
    let lastVisibleText = '';

    function initStreaming() {
      sendStreamTarget();
      const size = getPaneSize();
      ws.send(JSON.stringify({ type: 'pane-size', cols: size.cols, rows: size.rows }));

      // Always send the full history on connect — the client replaces its viewer with this
      // first output, for a fresh open and an automatic reconnect alike.
      const first = snapshot(target, null);
      lastHistory = first.history;
      const history = first.lines.slice(0, first.historyInCapture);
      ws.send(JSON.stringify({ type: 'output', data: history.length ? history.join('\r\n') + '\r\n' : '' }));
      lastVisibleText = '';
      sendVisible(first);

      if (pollInterval) clearInterval(pollInterval);
      pollInterval = setInterval(() => {
        if (ws.readyState !== 1) { clearInterval(pollInterval); return; }
        try {
          const snap = snapshot(target, HISTORY_WINDOW);
          captureErrors = 0;
          const added = planHistory(lastHistory, snap);
          if (added.resync) {
            // More scrolled by than the window holds: read exactly the missing span from history.
            const full = snapshot(target, null);
            const lines = full.lines.slice(lastHistory, full.historyInCapture);
            if (lines.length) ws.send(JSON.stringify({ type: 'output', data: lines.join('\r\n') + '\r\n' }));
            lastHistory = full.history;
            sendVisible(full);
            return;
          }
          if (added.lines.length) ws.send(JSON.stringify({ type: 'output', data: added.lines.join('\r\n') + '\r\n' }));
          lastHistory = snap.history;   // also follows a cleared history down
          sendVisible(snap);
        } catch {
          captureErrors++;
          if (captureErrors > MAX_CAPTURE_ERRORS) {
            clearInterval(pollInterval);
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'exit', code: 0 }));
              ws.close();
            }
          }
        }
      }, POLL_MS);
    }

    function sendVisible(snap) {
      const visibleText = snap.lines.slice(snap.historyInCapture).join('\n').replace(/\s+$/, '');
      if (visibleText !== lastVisibleText) {
        ws.send(JSON.stringify({ type: 'screen', data: visibleText }));
        lastVisibleText = visibleText;
      }
    }

    initStreaming();

    // Inputs are typed strictly in order: a second message never interleaves with the first
    // one's text-then-return pair.
    let typing = Promise.resolve();
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'input') {
          // A message with attached files arrives as parts: text typed, file paths pasted.
          const send = Array.isArray(msg.parts) ? () => typeParts(target, msg.parts) : () => typeInto(target, msg.data);
          typing = typing.then(send).catch(err => {
            console.error(`[pane-stream] typing into ${session} failed: ${err.message}`);
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'input-error', message: err.message }));
          });
          attention.clearForSession(session);   // the user just answered
        } else if (msg.type === 'resize') {
          const size = getPaneSize();
          ws.send(JSON.stringify({ type: 'pane-size', cols: size.cols, rows: size.rows }));
        }
      } catch {}
    });

    // The conversational view (Chat): the same connection also carries the session's
    // transcript-derived bubbles and status, pushed as the transcript grows.
    const chat = linksDir ? chatFeed.createChatFeed({
      session, linksDir,
      onReset: payload => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'chat', reset: true, ...payload })); },
      onUpdate: payload => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'chat', reset: false, ...payload })); },
    }) : null;

    // Ping keepalive every 15s to prevent mobile timeout
    const pingInterval = setInterval(() => {
      if (ws.readyState === 1) { try { ws.ping(); } catch {} }
      else clearInterval(pingInterval);
    }, 15000);

    ws.on('close', () => {
      console.log(`[ws] client disconnected from ${target}`);
      clearInterval(pollInterval);
      clearInterval(pingInterval);
      if (chat) chat.close();
    });
  });
}

module.exports = { attach, typeInto, ENTER_GAP_MS, snapshot, planHistory };
