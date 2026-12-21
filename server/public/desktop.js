// Matrix desktop client — shared state, project selection, the tmux stream and input.
// The sidebar lives in desktop-sidebar.js, the output panel in desktop-output.js and the
// composer/PTT in desktop-compose.js; the transcript, copy and brief surfaces are shared
// with mobile (matrix-*.js).

let ws = null;
let currentSession = null;
let sessions = [];
let recentProjects = [];        // inactive projects shown as faded rows
let sessionAttention = {};      // which sessions need attention
let dismissed = {};             // dismissed sessions
let detectedPorts = [];
let switchToastTimer = null;
let switchToastSession = null;

const sessionRecord = name => sessions.find(s => s.name === name) || null;

function setProviderControls(session) {
  const caps = MatrixProvider.capabilities(session);
  const input = document.getElementById('chat-input');
  input.placeholder = caps.terminalInput ? 'Type a message...' : 'Send a message to Codex...';
  document.getElementById('slash-autocomplete').style.display = 'none';
}

function inputProblem(input, message) {
  input.setCustomValidity(message || '');
  if (message) input.reportValidity();
}

const stripAnsi = MatrixTranscript.stripAnsi;
const filterStatusLines = MatrixTranscript.filterStatusLines;

let copyUi = null;
const transcript = MatrixTranscript.createTranscript({
  viewer: document.getElementById('terminal'),
  onStatus: () => { if (copyUi) copyUi.renderBar(); },
  onRefreshNeeded: () => { if (currentSession) connectWS(currentSession); },
});
copyUi = MatrixCopy.install({ transcript });
// Chat view: bubbles and a status line from the session transcript, pushed on the same socket.
// The Chat / Raw toggle (left of the session Tasks button) switches between it and the terminal.
const chatView = MatrixChat.create({
  log: document.getElementById('chat-log'),
  statusLine: document.getElementById('chat-status-line'),
  toggle: document.getElementById('view-mode-btn'),
  rawEls: [document.getElementById('terminal'), document.getElementById('copy-bar')],
});
const briefView = MatrixBrief.create({});
// Tasks: the button right of MATRIX; the panel starts on the selected session's project.
const tasksPanel = MatrixTasks.create({
  button: document.getElementById('tasks-btn'),
  badge: document.getElementById('tasks-badge'),
  getCurrentSession: () => currentSession,
});
// The selected session's own task list (inline in its header) and any same-file collisions.
const sessionTasks = MatrixSessionTasks.create({
  button: document.getElementById('session-tasks-btn'),
  body: document.getElementById('session-tasks-body'),
});
const collisionUi = MatrixCollisions.create({
  banner: document.getElementById('collision-banner'),
  health: document.getElementById('collision-health'),
  rows: [{ container: '#project-list', item: '.project-item[data-session]', slot: '.project-top' }],
  getSession: () => currentSession,
});

// ── Session window: each session owns one Chrome window; selecting the session brings it to the front ──
// (docs/spec-session-windows.md). Only the newest click's answer is shown.
let sessionWindowSeq = 0;
function focusSessionWindow(name) {
  const mine = ++sessionWindowSeq;
  const el = document.getElementById('session-window-status');
  fetch('/api/browser/focus-session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: name, area: { left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight } }) })
    .then(r => r.json().catch(() => ({ ok: false, reason: 'error' })), () => ({ ok: false, reason: 'unreachable' }))
    .then(r => {
      if (mine !== sessionWindowSeq || !el) return;
      const text = r.ok ? '' : ({ no_window: 'No browser window yet', bridge_unavailable: 'Browser bridge offline', visual_disabled: '', no_browser_here: 'No browser bridge on this computer', no_window_open: 'No browser window yet' }[r.reason] ?? `Browser: ${r.reason || 'failed'}`);
      el.textContent = text; el.hidden = !text; el.title = r.message || '';
    });
}

// ── Project Selection ──

function selectProject(name) {
  // Picking a session while the New Session panel is open closes it and returns the bar.
  if (typeof newSessionOpen === 'function' && newSessionOpen()) {
    document.getElementById('new-project-view').style.display = 'none';
    returnChatBar();
    sessionBeforeNew = null;
  }
  // Opens/reuses the laptop companion window synchronously from this click or key gesture. Picking
  // the session that is already shown re-syncs the companion with it.
  if (typeof MatrixCompanion !== 'undefined' && MatrixProvider.capabilities(sessionRecord(name)).browserControls) {
    MatrixCompanion.onSelect(name, name, { alertId: typeof alertHintFor === 'function' ? alertHintFor(name) : null });
  }
  if (MatrixProvider.capabilities(sessionRecord(name)).browserControls) focusSessionWindow(name);
  if (currentSession === name) return;

  // Looking at a waiting session is not answering it: its alert stays (and the row stays on
  // top) until the user dismisses it or sends it input.

  currentSession = name;
  // Everything the previous session's task list and banner showed goes at once.
  sessionTasks.select(MatrixProvider.isCodex(sessionRecord(name)) ? null : name);
  collisionUi.setSession();
  detectedPorts = [];
  const session = sessions.find(s => s.name === name);

  document.getElementById('empty-state').style.display = 'none';
  document.getElementById('chat-view').style.display = 'flex';
  document.getElementById('chat-title').textContent = sessionLabel(session) || name;
  document.getElementById('chat-title').title = MatrixProvider.label(session);
  setProviderControls(session);

  updateChatStatus();

  // A fresh open is a new epoch: staged data and callbacks from the previous session die.
  transcript.clear();
  chatView.clear();
  if (copyUi) copyUi.hide();
  // Desktop always streams the session's auto-detected window, so it sends no override.
  if (briefView) briefView.open(name, '');

  if (MatrixProvider.isDirect(session)) {
    loadDirectHistory(name);
  } else {
    connectWS(name);
  }
  renderSidebar();
}

// ── Direct Session History ──

async function loadDirectHistory(name) {
  if (ws) { ws.onopen = null; ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.close(); ws = null; }
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(name)}/history`);
    const data = await res.json();
    if (currentSession !== name) return;
    if (!data.ok || !data.messages || !data.messages.length) {
      transcript.output('No conversation history found for this session.', true);
      setDirectBrief(name, null, null);
      return;
    }
    const lines = data.messages.map(m =>
      m.role === 'user' ? `> ${m.text.replace(/\n/g, ' ').slice(0, 500)}` : m.text
    ).join('\n\n');
    transcript.output(lines, true);
    const lastUser = data.messages.slice().reverse().find(m => m.role === 'user');
    setDirectBrief(name, data.title, lastUser ? lastUser.text.slice(0, 200) : null);
  } catch {
    if (currentSession === name) transcript.output('Failed to load conversation history.', true);
  }
}

function setDirectBrief(name, title, current) {
  if (currentSession !== name) return;
  const root = document.getElementById('brief');
  const goalEl = document.getElementById('brief-goal');
  const currentEl = document.getElementById('brief-current');
  const ageEl = document.getElementById('brief-age');
  const statusEl = document.getElementById('brief-status');
  if (!root) return;
  root.hidden = false;
  root.setAttribute('data-status', title || current ? 'ok' : 'unavailable');
  if (goalEl) {
    goalEl.textContent = title || 'Direct session';
    goalEl.setAttribute('data-empty', title ? '0' : '1');
  }
  if (currentEl) {
    currentEl.textContent = current || 'No recent activity';
    currentEl.setAttribute('data-empty', current ? '0' : '1');
  }
  if (ageEl) ageEl.textContent = 'from conversation log';
  if (statusEl) { statusEl.textContent = ''; statusEl.className = 'brief-status'; }
}

// ── WebSocket ──

function connectWS(session) {
  if (ws) {
    ws.onopen = null;
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;
    ws.close();
    ws = null;
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/?session=${encodeURIComponent(session)}`);
  const socket = ws;
  // ADVANCED, not merely read: nulling the dead socket's handlers above does not retire a
  // callback that was already dispatched, and an automatic reconnect never calls clear(),
  // so without this the new connection would share the old one's token. newEpoch() leaves
  // the DOM and any staged/protected state alone.
  const token = transcript.newEpoch();

  ws.onopen = () => { ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 })); };

  // The server sends the pane's full scrollback as the first output of every connection, so
  // the first output of a reconnect replaces the view instead of appending a second copy.
  let awaitingScrollbackDump = true;

  ws.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'output') {
        const clean = filterStatusLines(stripAnsi(msg.data).replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
        transcript.output(clean, awaitingScrollbackDump, token);
        awaitingScrollbackDump = false;
        scanTerminalForOutputs(clean);
      } else if (msg.type === 'screen') {
        transcript.screen(filterStatusLines(stripAnsi(msg.data)), token);
      } else if (msg.type === 'chat') {
        if (currentSession === session && transcript.isCurrent(token)) chatView.apply(msg);
      } else if (msg.type === 'stream-target') {
        // Pin the brief to the pane this connection is actually streaming. A superseded
        // connection must not re-point the brief at its own old window.
        if (briefView && currentSession === session && transcript.isCurrent(token)) {
          briefView.bindWindow(session, msg.window || '');
        }
      }
    } catch {}
  };

  ws.onclose = () => {
    // Only the live connection may schedule a reconnect, and only if it is still live when
    // the timer fires.
    if (ws !== socket || currentSession !== session) return;
    setTimeout(() => { if (ws === socket && currentSession === session) connectWS(session); }, 1500);
  };
}

// ── Text Input ──

async function sendText() {
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  if (newSessionOpen()) { startNewSession(); return; }
  if (!text || !currentSession) return;
  const session = sessionRecord(currentSession);
  inputProblem(input, '');
  if (MatrixProvider.isCodex(session)) {
    const problem = MatrixProvider.unsupported(text);
    if (problem) { inputProblem(input, problem); return; }
    if (MatrixFiles.parts(input, text)) {
      inputProblem(input, 'Attachments are not available for Codex sessions in Matrix.');
      return;
    }
    const send = document.getElementById('chat-send');
    send.disabled = true;
    try {
      await MatrixProvider.relay(session, text);
      transcript.echo(text);
      MatrixFiles.reset(input);
      input.value = '';
      input.style.height = 'auto';
      delete sessionAttention[currentSession];
      updateChatStatus();
      renderSidebar();
    } catch (err) {
      inputProblem(input, String((err && err.message) || err));
    } finally { send.disabled = false; }
    return;
  }
  if (ws && ws.readyState === 1) {
    transcript.echo(text);
    const parts = MatrixFiles.parts(input, text);   // attached files go as pastes
    ws.send(JSON.stringify(parts ? { type: 'input', parts } : { type: 'input', data: text + '\r' }));
    MatrixFiles.reset(input);
    input.value = '';
    input.style.height = 'auto';
    document.getElementById('slash-autocomplete').style.display = 'none';
    delete sessionAttention[currentSession];
    updateChatStatus();
    renderSidebar();
  }
}

function updateChatStatus() {
  if (!currentSession) return;
  const statusEl = document.getElementById('chat-status');
  if (sessionAttention[currentSession]) {
    statusEl.textContent = 'Waiting';
    statusEl.className = 'waiting';
  } else {
    statusEl.textContent = MatrixProvider.isCodex(sessionRecord(currentSession)) ? 'Codex' : 'Processing';
    statusEl.className = 'processing';
  }
}

// ── SSE Notifications ──

function setupSSE() {
  const source = new EventSource('/api/notifications/stream');
  source.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.type !== 'notification') return;

      // Only a server-resolved tmux session identifies a row; an unresolved alert never
      // highlights or switches to a different project.
      const session = typeof data.targetSession === 'string' ? data.targetSession : '';
      if (!session) return;
      const wasAlreadyWaiting = sessionAttention[session];
      sessionAttention[session] = true;
      if (typeof data.alertId === 'string') alertHints[session] = data.alertId;      // the newest alert, ahead of the next poll
      // Only undismiss for genuinely NEW alerts — don't override the user's dismiss
      if (!wasAlreadyWaiting) undismissSession(session);
      renderSidebar();
      updateChatStatus();
      // Show the switch toast only for newly waiting projects
      if (!wasAlreadyWaiting && session !== currentSession) showSwitchToast(session, data.project);
    } catch {}
  };
}

// ── Keyboard Shortcuts ──

document.getElementById('chat-send').addEventListener('click', sendText);

// Ctrl+1-9 to switch projects
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key >= '1' && e.key <= '9') {
    const idx = parseInt(e.key) - 1;
    if (sessions[idx]) {
      e.preventDefault();
      selectProject(sessions[idx].name);
    }
  }
});

// ── Opened for one session (#session=NAME, from the build dashboard's "Open chat") ──
// The hash is taken once and cleared, so a reload stays where the user is and opening the same
// session again is a fresh hash change. A conversation just reopened with --resume may need a
// listing or two to appear, so the request waits up to a minute for its row.

let pendingOpen = null;

function takeHashSession() {
  const match = /^#session=([^&]+)$/.exec(location.hash);
  if (!match) return;
  let name;
  try { name = decodeURIComponent(match[1]); } catch { return; }
  history.replaceState(null, '', location.pathname + location.search);
  pendingOpen = { name, until: Date.now() + 60000 };
}

function openPending() {
  if (!pendingOpen) return;
  if (Date.now() > pendingOpen.until) { pendingOpen = null; return; }
  if (!sessions.some(s => s.name === pendingOpen.name)) return;
  const { name } = pendingOpen;
  pendingOpen = null;
  selectProject(name);
}

function refreshSessions() { return loadSessions().then(openPending); }

window.addEventListener('hashchange', () => { takeHashSession(); refreshSessions(); });

// ── Init ──

takeHashSession();
refreshSessions();
setupSSE();
setupPTT();
setInterval(refreshSessions, 5000);
