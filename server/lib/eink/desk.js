// The desktop's view of the sessions, for the RM2: the same rows (name, goal,
// Waiting / dismiss), recent projects, brief and "Start a New Session" the
// desktop page shows, read from this Mac's own Matrix API so the two never
// disagree; plus the selected session's terminal, followed the way the desktop
// terminal follows it (history lines are permanent, the visible screen is replaced).
const { CommandError } = require('./service');
const { createChat } = require('./chat');
require('../../public/matrix-transcript.js'); // filterStatusLines, shared with the desktop page

const { filterStatusLines } = globalThis.MatrixTranscript;
const HISTORY_WINDOW = 2000;
const KEEP_LINES = 1500;
const MAX_REQUEST_CHARS = 4000;

const label = (s) => (s.projectName ? (s.instanceSuffix ? `${s.projectName} · ${s.instanceSuffix}` : s.projectName) : s.displayName || s.name);
const isClaudeCmd = (c) => /claude/i.test(c || '');
// tmux trims trailing blanks, so a captured line as wide as the pane was wrapped by the pane, not by the text.
const cells = (s) => [...s].length;

function ago(now, ms) {
  if (!ms) return '';
  const m = Math.floor((now - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

function createDesk({ service, tmux, base, fetch = globalThis.fetch, now = () => Date.now(), linksDir = null, transcriptRoot, fs }) {
  const st = {
    ok: false, error: base ? 'desktop session list not read yet' : 'desktop data is not connected to this server',
    rows: [], recent: [], brief: null,
    focus: { target: '', revision: 0 },
    start: { status: '', detail: '' }, // the last "Start a New Session" / recent-project start
  };
  const dismissed = {}; // tmux session name -> true, until a new alert arrives (as the desktop)
  const lastNeeds = {};
  let live = []; // /api/sessions
  let recentAt = 0;
  let wantSelect = ''; // tmux session name to select once it is listed
  const term = { session_id: '', pane: '', history: 0, width: 0, lines: [], carry: '', screen: [], error: '', seq: 0 };
  // The same session's conversation (chat.js): sent whole whenever it changes, beside the terminal.
  const chatReader = createChat({ linksDir, transcriptRoot: transcriptRoot || require('path').join(require('os').homedir(), '.claude', 'projects'), fs });
  let chat = { turns: [], note: 'no session selected' };
  let chatKey = '';
  function readChat() {
    const c = chatReader.read(term.session_id ? nameOf(term.session_id) : '');
    const key = JSON.stringify(c);
    if (key === chatKey) return false;
    chatKey = key;
    chat = c;
    return true;
  }

  async function call(method, path, body) {
    if (!base) throw new CommandError(503, 'desktop data is not connected to this server');
    let res;
    try {
      res = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    } catch (err) {
      throw new CommandError(503, `Matrix desktop API unreachable: ${err.message}`);
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) throw new CommandError(res.status >= 500 ? 502 : res.status, data.error || data.message || `HTTP ${res.status}`);
    return data;
  }

  const einkIdOf = (name) => {
    for (const s of service.st.sessions.values()) if (s.present && s.panes.some((p) => p.sessionName === name)) return s.id;
    return '';
  };
  const nameOf = (id) => {
    const s = service.st.sessions.get(id);
    return s && s.panes.length ? s.panes[0].sessionName : '';
  };

  function view() {
    return { ok: st.ok, error: st.error, rows: st.rows, recent: st.recent, brief: st.brief, focus: st.focus, start: st.start };
  }
  const publish = () => service.broadcast('desk', { desk: view() });

  function buildRows() {
    const rows = live.map((s) => {
      const isDis = !!dismissed[s.name];
      const att = !!s.needsAttention && !isDis;
      return {
        name: s.name,
        session_id: einkIdOf(s.name),
        label: label(s),
        goal: s.goal || s.description || '',
        summary: s.summary || '',
        dot: att ? 'attention' : s.claudeRunning ? 'claude' : s.attached ? 'running' : 'idle',
        badge: att ? 'Waiting' : s.claudeRunning ? 'Claude' : s.attached ? 'attached' : `${s.windows} win`,
        attention: att,
        dismissed: isDis,
      };
    });
    // Waiting first, dismissed last, otherwise the desktop's order.
    const rank = (r) => (r.attention ? 0 : r.dismissed ? 2 : 1);
    return rows.map((r, i) => [r, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([r]) => r);
  }

  async function refresh() {
    let changed = false;
    try {
      const data = await call('GET', '/api/sessions');
      live = data.sessions || [];
      for (const s of live) {
        // A new alert for a dismissed session brings it back, as on the desktop.
        if (dismissed[s.name] && s.needsAttention && !lastNeeds[s.name]) delete dismissed[s.name];
        lastNeeds[s.name] = !!s.needsAttention;
      }
      if (now() - recentAt > 30000) {
        // A failed Recent list is shown as such in its place; the session rows stand.
        recentAt = now();
        try {
          const r = await call('GET', '/api/projects/inactive');
          const cutoff = now() - 14 * 24 * 3600 * 1000;
          const active = new Set(live.flatMap((s) => [s.name, s.projectName, s.displayName].filter(Boolean).map((n) => n.toLowerCase())));
          st.recent = (r.projects || [])
            .filter((p) => p.lastActivity > cutoff && !active.has(p.name.toLowerCase()))
            .sort((a, b) => b.lastActivity - a.lastActivity)
            .map((p) => ({ name: p.name, path: p.path, description: p.description || '', ago: ago(now(), p.lastActivity) }));
        } catch (err) {
          st.recent = [{ name: '', path: '', description: `Recent projects unavailable: ${err.message}`, ago: '' }];
        }
      }
      const id = service.st.selection.session_id;
      const name = nameOf(id);
      let brief = null;
      if (name) {
        try {
          const b = (await call('GET', `/api/sessions/${encodeURIComponent(name)}/brief`)).brief;
          const notes = [];
          if (b.status === 'generating') notes.push('Generating the brief…');
          if (b.status === 'unavailable' || b.unavailable) notes.push(`No brief yet — ${b.unavailable || 'not enough session evidence'}`);
          if (b.error) notes.push((b.stale ? 'Showing the last brief; refresh failed: ' : 'Brief failed: ') + b.error);
          brief = { session_id: id, goal: b.goal || '', current: b.current || '', age: ago(now(), b.generatedAt), note: notes.join(' · ') };
        } catch (err) {
          brief = { session_id: id, goal: '', current: '', age: '', note: `Brief failed: ${err.message}` };
        }
      }
      const before = JSON.stringify([st.ok, st.rows, st.recent, st.brief]);
      st.ok = true; st.error = '';
      st.rows = buildRows();
      st.brief = brief;
      changed = before !== JSON.stringify([st.ok, st.rows, st.recent, st.brief]);
    } catch (err) {
      changed = st.ok || st.error !== err.message;
      st.ok = false; st.error = err.message;
    }
    if (wantSelect) {
      const id = einkIdOf(wantSelect);
      if (id) {
        wantSelect = '';
        try { service.select({ session_id: id, base_revision: service.st.selection.revision }); } catch (err) {
          st.start = { status: 'error', detail: `started, but could not be selected: ${err.message}` };
          changed = true;
        }
      }
    }
    if (changed) publish();
  }

  // The first read, before Matrix answers anyone. This server is the desktop API and is only
  // starting to listen, so a refused connection is retried for a few seconds; any other answer,
  // success or a real error, ends the wait (an error is then what the snapshot states).
  async function first(limitMs = 5000) {
    const until = now() + limitMs;
    for (;;) {
      await refresh();
      if (st.ok || !/unreachable/.test(st.error) || now() >= until) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  // ----- terminal -------------------------------------------------------
  function paneFor(id) {
    const sess = service.st.sessions.get(id);
    if (!sess || !sess.present) return '';
    const res = service.agentPane(sess);
    if (res.pane) return res.pane.paneId;
    const live_ = sess.panes.filter((p) => !p.dead);
    const claude = live_.find((p) => isClaudeCmd(p.command));
    return (claude || live_[0] || {}).paneId || '';
  }

  // Joins the lines tmux wrapped at the pane edge, so the tablet can wrap them at its own width.
  function join(raw, width, carry) {
    const out = [];
    let cur = carry;
    for (const l of raw) {
      cur += l;
      if (cells(l) >= width) continue;
      out.push(cur);
      cur = '';
    }
    return { out, carry: cur };
  }
  const clean = (lines) => (lines.length ? filterStatusLines(lines.join('\n')).split('\n') : []);

  const termView = () => ({ session_id: term.session_id, seq: term.seq, lines: term.lines, screen: term.screen, error: term.error, chat });

  async function follow() {
    const id = service.st.selection.session_id;
    const pane = id ? paneFor(id) : '';
    if (id !== term.session_id || pane !== term.pane) {
      Object.assign(term, { session_id: id, pane, history: 0, width: 0, lines: [], carry: '', screen: [], error: pane || !id ? '' : 'this session has no live pane', seq: term.seq + 1 });
      if (pane) await capture(true);
      readChat();
      service.broadcast('terminal', { terminal: { ...termView(), reset: true } });
      return;
    }
    const chatChanged = readChat();
    const update = pane ? await capture(false) : null;
    if (update) service.broadcast('terminal', { terminal: chatChanged ? { ...update, chat } : update });
    else if (chatChanged) service.broadcast('terminal', { terminal: { session_id: term.session_id, seq: term.seq, append: [], screen: term.screen, error: term.error, chat } });
  }

  async function capture(first) {
    let snap;
    try {
      snap = await tmux.snapshotPane(term.pane, HISTORY_WINDOW);
    } catch (err) {
      if (term.error === err.message) return null;
      term.error = err.message;
      return { session_id: term.session_id, seq: term.seq, append: [], screen: term.screen, error: term.error };
    }
    const hadError = term.error !== '';
    term.error = '';
    let added;
    if (first || snap.width !== term.width || snap.history < term.history || snap.history - term.history > snap.historyInCapture) {
      // First look, a resized pane or a cleared or overrun history: start again from what the pane holds.
      const j = join(snap.lines.slice(0, snap.historyInCapture), snap.width, '');
      term.lines = clean(j.out).slice(-KEEP_LINES);
      term.carry = j.carry;
      added = null;
    } else {
      const fresh = snap.lines.slice(snap.historyInCapture - (snap.history - term.history), snap.historyInCapture);
      const j = join(fresh, snap.width, term.carry);
      term.carry = j.carry;
      added = j.out.length ? clean(j.out) : [];
      term.lines = term.lines.concat(added).slice(-KEEP_LINES);
    }
    term.history = snap.history;
    term.width = snap.width;
    const sj = join(snap.lines.slice(snap.historyInCapture), snap.width, term.carry);
    const screen = clean(sj.carry ? sj.out.concat([sj.carry]) : sj.out);
    while (screen.length && !screen[screen.length - 1].trim()) screen.pop();
    if (added === null) {
      term.screen = screen;
      term.seq += 1;
      return first ? null : { ...termView(), reset: true };
    }
    if (!added.length && !hadError && JSON.stringify(screen) === JSON.stringify(term.screen)) return null;
    term.screen = screen;
    return { session_id: term.session_id, seq: term.seq, append: added, screen, error: '' };
  }

  // ----- commands -------------------------------------------------------
  function focus({ target }) {
    if (!['', 'session', 'new'].includes(target)) throw new CommandError(400, 'focus target must be "session", "new" or ""');
    st.focus = { target, revision: st.focus.revision + 1 };
    publish();
    return { focus: st.focus };
  }

  async function dismiss({ name }) {
    if (!live.some((s) => s.name === name)) throw new CommandError(404, 'no such session on the desktop list');
    await call('POST', '/api/dismiss', { session: name });
    dismissed[name] = true;
    lastNeeds[name] = true;
    st.rows = buildRows();
    publish();
    return { ok: true };
  }

  function begin(detail, run) {
    if (st.start.status === 'starting') throw new CommandError(409, 'a session is already starting; wait for it');
    st.start = { status: 'starting', detail };
    publish();
    run().then((name) => {
      st.start = { status: 'started', detail: `${name} started` };
      wantSelect = name;
      recentAt = 0;
      publish();
      refresh();
    }, (err) => {
      st.start = { status: 'error', detail: `Not started: ${err.message}` };
      publish();
    });
    return { status: 202, body: { ok: true, state: 'starting' } };
  }

  function startRecent({ name }) {
    const p = st.recent.find((r) => r.name === name);
    if (!p) throw new CommandError(404, 'no such recent project');
    return begin(`Starting ${p.name}…`, async () => { await call('POST', '/api/projects/start', { name: p.name, projectPath: p.path }); return p.name; });
  }

  // The new-session draft is sent here instead of to a pane.
  function newSession(text, onStarted) {
    const request = String(text || '').trim();
    if (!request) throw new CommandError(400, 'Say what you want to work on.');
    if (request.length > MAX_REQUEST_CHARS) throw new CommandError(400, `Keep it under ${MAX_REQUEST_CHARS} characters.`);
    return begin('Choosing the project and starting Claude…', async () => {
      const out = await call('POST', '/api/sessions/new', { request });
      onStarted();
      return out.session;
    });
  }

  return { st, term, view, termView, refresh, first, follow, focus, dismiss, startRecent, newSession };
}

module.exports = { createDesk };
