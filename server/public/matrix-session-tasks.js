// Session task list: an inline disclosure in a session's header, on desktop and phone.
//
// "Tasks (k)" counts this session's open and waiting-for-confirmation tasks. Opening it shows the
// session's own tasks, with a Project tab for every task in the project the session belongs to
// (each row says which session it came from). The conversation and project are looked up from the
// session-links records by /api/tasks/scope, never guessed from a name: a session with no record,
// or with two claimants, shows an empty list and no Project tab instead of everybody's tasks.
//
// Races are closed by scope, not by timing. Selecting another session (or none) clears the body
// and count at once and advances a generation; a response, an error, a confirmation or a
// post-confirmation refresh from an earlier generation is dropped, and within one generation a
// reply older than one already shown is dropped too. An error or a 503 is shown as "unavailable",
// never as an empty list. Everything a task carries is rendered as text.
(function (global) {
  'use strict';

  const POLL_MS = 4000;
  const ORDER = { awaiting_confirmation: 0, open: 1, done: 2 };

  function create({ button, body, doc = global.document, fetchImpl, pollMs = POLL_MS, setTimer = global.setInterval }) {
    const T = global.MatrixTasks;
    const el = T.el;
    const fetcher = fetchImpl || ((...args) => global.fetch(...args));
    const state = { tmux: null, gen: 0, seq: 0, applied: { scope: 0, session: 0, project: 0 }, scope: null, session: null, project: null,
      error: null, notice: '', tab: 'session', open: false, busy: new Set() };

    const tabSession = el(doc, 'button', { class: 'st-tab', type: 'button', role: 'tab', 'data-tab': 'session', id: 'st-tab-session' }, 'Session');
    const tabProject = el(doc, 'button', { class: 'st-tab', type: 'button', role: 'tab', 'data-tab': 'project', id: 'st-tab-project' }, 'Project');
    const tabs = el(doc, 'div', { class: 'st-tabs', role: 'tablist', 'aria-label': 'Task scope' }, tabSession, tabProject);
    const status = el(doc, 'div', { class: 'st-status', role: 'status', 'aria-live': 'polite' });
    const list = el(doc, 'div', { class: 'st-list', role: 'tabpanel', 'aria-labelledby': 'st-tab-session' });
    body.classList.add('st-body');
    body.replaceChildren(tabs, status, list);
    body.hidden = true;
    if (button) { button.setAttribute('aria-expanded', 'false'); if (body.id) button.setAttribute('aria-controls', body.id); }

    const linked = () => Boolean(state.scope && state.scope.state === 'linked');
    const projectOk = () => linked() && state.scope.projectKnown;

    function counted() {
      if (!linked()) return state.scope ? 0 : null;
      if (!state.session) return null;
      return state.session.tasks.filter(t => !t.archived && (t.status === 'open' || t.status === 'awaiting_confirmation')).length;
    }

    function sessionLabelFor(data, id) {
      const s = data && data.sessions ? data.sessions.find(x => x.conversationId === id) : null;
      const name = s && s.title ? s.title : `Session ${String(id).slice(0, 8)}`;
      return !s || !s.active ? `${name} · ended` : `${name} · ${s.tmuxSession}`;
    }

    function section(title, tasks, data, open) {
      if (!tasks.length) return null;
      const rows = tasks.map(t => T.taskRow(doc, t, { sessionLabel: () => sessionLabelFor(data, t.conversationId), busy: state.busy.has(t.id), onAnswer: answer }));
      return el(doc, 'details', { class: 'st-group', open: open ? true : null },
        el(doc, 'summary', { text: `${title} (${tasks.length})` }), el(doc, 'ul', { class: 'tasks-list' }, ...rows));
    }

    function renderList() {
      const data = state.tab === 'project' ? state.project : state.session;
      if (state.error) { list.replaceChildren(); return; }
      if (!linked()) {
        list.replaceChildren(el(doc, 'p', { class: 'st-empty', text: state.scope ? `No task list for this session: ${state.scope.reason || 'it is not linked to a conversation yet'}.` : 'Looking up this session…' }));
        return;
      }
      if (!data) { list.replaceChildren(el(doc, 'p', { class: 'st-empty', text: 'Loading tasks…' })); return; }
      const sorted = data.tasks.slice().sort((a, b) => (ORDER[a.status] - ORDER[b.status]) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
      const live = sorted.filter(t => !t.archived);
      const kids = [];
      if (!sorted.length) kids.push(el(doc, 'p', { class: 'st-empty', text: state.tab === 'project' ? 'No tasks in this project yet.' : 'No tasks for this session yet.' }));
      kids.push(section('Waiting for your confirmation', live.filter(t => t.status === 'awaiting_confirmation'), data, true));
      kids.push(section('Open', live.filter(t => t.status === 'open'), data, true));
      kids.push(section('Completed', live.filter(t => t.status === 'done'), data, false));
      kids.push(section('Older (quiet sessions)', sorted.filter(t => t.archived), data, false));
      list.replaceChildren(...kids.filter(Boolean));
    }

    function render() {
      const k = counted();
      if (button) {
        button.hidden = !state.tmux;
        button.textContent = `Tasks (${state.error ? '?' : (k === null ? '…' : k)})`;
        button.setAttribute('aria-expanded', state.open ? 'true' : 'false');
      }
      body.hidden = !state.open || !state.tmux;
      tabSession.setAttribute('aria-selected', state.tab === 'session' ? 'true' : 'false');
      tabProject.setAttribute('aria-selected', state.tab === 'project' ? 'true' : 'false');
      tabProject.disabled = !projectOk();
      tabProject.title = projectOk() ? '' : 'This session has no known project';
      list.setAttribute('aria-labelledby', state.tab === 'project' ? 'st-tab-project' : 'st-tab-session');
      status.className = state.error ? 'st-status st-error' : 'st-status';
      status.textContent = state.error ? `Tasks are unavailable: ${state.error}` : state.notice;
      renderList();
    }

    async function getJson(url, kind, g) {
      const seq = ++state.seq;
      const res = await fetcher(url, { cache: 'no-store', headers: { 'X-Matrix-Client': 'session-tasks' } });
      const data = await res.json();
      if (g !== state.gen) return null;                       // another session was selected meanwhile
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (seq < state.applied[kind]) return null;             // an older reply than one already shown
      state.applied[kind] = seq;
      return data;
    }

    async function refresh() {
      const g = state.gen; const name = state.tmux;
      if (!name) return;
      try {
        const scope = await getJson(`/api/tasks/scope?tmux=${encodeURIComponent(name)}`, 'scope', g);
        if (!scope || g !== state.gen) return;
        state.scope = scope;
        if (scope.state !== 'linked') { state.session = null; state.project = null; state.error = null; render(); return; }
        const jobs = [getJson(`/api/tasks?conversation=${encodeURIComponent(scope.conversationId)}`, 'session', g)];
        if (state.open && state.tab === 'project' && scope.projectKnown) jobs.push(getJson(`/api/tasks?project=${encodeURIComponent(scope.projectId)}`, 'project', g));
        const [mine, proj] = await Promise.all(jobs);
        if (g !== state.gen) return;
        if (mine) state.session = mine;
        if (proj) state.project = proj;
        state.error = null;
      } catch (err) {
        if (g !== state.gen) return;                          // an old session's failure is not this one's
        state.error = String((err && err.message) || err);
      }
      render();
    }

    async function answer(task, accepted) {
      const g = state.gen;
      state.busy.add(task.id); state.notice = ''; render();
      let notice = '';
      try {
        const res = await fetcher('/api/tasks/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: task.id, accepted, revision: task.revision }) });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) notice = 'That task changed while it was shown; here is the latest.';
        else if (!res.ok) notice = `Could not save your answer: ${data.error || `HTTP ${res.status}`}`;
      } catch (err) { notice = `Could not save your answer: ${(err && err.message) || err}`; }
      if (g !== state.gen) return;                            // the session changed: this answer is not for what is shown
      state.busy.delete(task.id);
      state.notice = notice;
      await refresh();
      if (g === state.gen) render();
    }

    function setOpen(open) {
      state.open = Boolean(open) && Boolean(state.tmux);
      if (state.open) state.tab = state.tab || 'session';
      render();
      if (state.open) refresh();
    }

    function setTab(tab) {
      if (tab === 'project' && !projectOk()) return;
      state.tab = tab;
      if (tab === 'project') state.project = null;           // never show an earlier project snapshot as current
      render();
      refresh();
    }

    // The selected session changed (or none): drop everything that belonged to the previous one.
    function select(name) {
      state.gen += 1;
      state.tmux = typeof name === 'string' && name ? name : null;
      Object.assign(state, { scope: null, session: null, project: null, error: null, notice: '', tab: 'session' });
      state.busy.clear();
      state.applied = { scope: state.seq, session: state.seq, project: state.seq };   // replies from before this moment never apply
      if (!state.tmux) state.open = false;
      render();
      if (state.tmux) refresh();
    }

    function onKey(e) {
      if (e.key === 'Escape' && state.open) { e.stopPropagation(); e.preventDefault(); setOpen(false); if (button) button.focus(); }
    }
    if (button) { button.addEventListener('click', () => setOpen(!state.open)); button.addEventListener('keydown', onKey); }
    body.addEventListener('keydown', onKey);
    tabSession.addEventListener('click', () => setTab('session'));
    tabProject.addEventListener('click', () => setTab('project'));

    render();
    const timer = setTimer(() => { refresh(); }, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return { select, refresh, setOpen, setTab, isOpen: () => state.open, get state() { return state; } };
  }

  global.MatrixSessionTasks = { create };
})(typeof window !== 'undefined' ? window : globalThis);
