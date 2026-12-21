// Tasks panel, shared by the desktop and phone pages.
//
// Shows the task lists Matrix keeps from the conversations themselves: every project, one
// project, or one session (ended sessions included). Work waiting for the user's confirmation
// comes first with "Is this accomplished?" Yes / Not yet; open work next; completed work is
// checked and collapsed under its own disclosure. A badge on the Tasks button counts the
// confirmations waiting, kept current while the panel is closed.
//
// Everything a task carries is rendered as text (never markup). The browser only ever answers a
// confirmation for the exact task revision it showed; a stale answer is refused by the server.
(function (global) {
  'use strict';

  const POLL_MS = 4000;
  const STATUS_ORDER = { awaiting_confirmation: 0, open: 1, done: 2 };

  function el(doc, tag, attrs, ...kids) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'hidden') node.hidden = true;
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    // A lone string is the node's text; strings among elements become text spans.
    if (kids.length === 1 && typeof kids[0] === 'string') node.textContent = kids[0];
    else for (const kid of kids) if (kid) node.appendChild(typeof kid === 'string' ? el(doc, 'span', { text: kid }) : kid);
    return node;
  }

  const projectLabel = id => id || 'Unassigned';

  // One task as a list row, with "Is this accomplished?" Yes / Not yet when it awaits confirmation.
  // Shared with the session task lists in the session headers (matrix-session-tasks.js). Everything
  // the task carries is set as text. `onAnswer(task, accepted)` does the confirming.
  function taskRow(doc, task, { sessionLabel, busy, onAnswer }) {
    const mark = task.status === 'done' ? '✓' : task.status === 'awaiting_confirmation' ? '?' : '○';
    const flags = [];
    if (task.analysis === 'pending') flags.push('reading…');
    if (task.analysis === 'failed') flags.push('not interpreted yet: your request as typed');
    if (task.partial) flags.push('long request: only partly read, the rest is kept below');
    if (task.size !== 'small') flags.push(task.size === 'large' ? 'big task' : 'scope unclear');
    const main = el(doc, 'div', { class: 'task-main' },
      el(doc, 'span', { class: 'task-title', text: task.title }),
      el(doc, 'span', { class: 'task-meta', text: [projectLabel(task.projectId), sessionLabel(), ...flags].join(' · ') }));
    // A long request read only in part: the unread remainder stays with it, as text.
    if (task.unread && task.unread.chars) {
      const more = task.unread.chars > task.unread.preview.length ? '…' : '';
      main.appendChild(el(doc, 'details', { class: 'task-unread' },
        el(doc, 'summary', { text: `Unread part of this request (${task.unread.chars} characters)` }),
        el(doc, 'pre', { class: 'task-unread-text', text: task.unread.preview + more })));
    }
    const item = el(doc, 'li', { class: `task-row task-${task.status}`, 'data-task-id': task.id, 'data-status': task.status },
      el(doc, 'span', { class: 'task-mark', 'aria-hidden': 'true', text: mark }), main);
    if (task.status === 'awaiting_confirmation') {
      const yes = el(doc, 'button', { class: 'task-yes', type: 'button', disabled: busy, 'aria-label': `Yes, “${task.title}” is accomplished` }, 'Yes');
      const no = el(doc, 'button', { class: 'task-no', type: 'button', disabled: busy, 'aria-label': `Not yet: “${task.title}” is not accomplished` }, 'Not yet');
      yes.addEventListener('click', () => onAnswer(task, true));
      no.addEventListener('click', () => onAnswer(task, false));
      item.appendChild(el(doc, 'div', { class: 'task-confirm' }, el(doc, 'span', { class: 'task-question', text: 'Is this accomplished?' }), yes, no));
    }
    return item;
  }

  function create({ button, badge, getCurrentSession = () => null, fetchImpl, doc = global.document, pollMs = POLL_MS, setTimer = global.setInterval }) {
    const fetcher = fetchImpl || ((...args) => global.fetch(...args));
    const state = { data: null, error: null, loaded: false, open: false, project: '', session: '', showDone: false, showOlder: false, busy: new Set(), notice: '' };
    let returnFocus = null;

    const closeBtn = el(doc, 'button', { class: 'tasks-close', type: 'button', 'aria-label': 'Close tasks', title: 'Close (Esc)' }, '✕');
    const projectSel = el(doc, 'select', { id: 'tasks-project', class: 'tasks-select', 'aria-label': 'Project' });
    const sessionSel = el(doc, 'select', { id: 'tasks-session', class: 'tasks-select', 'aria-label': 'Session' });
    const status = el(doc, 'div', { class: 'tasks-status', role: 'status', 'aria-live': 'polite' });
    const body = el(doc, 'div', { class: 'tasks-body' });
    const panel = el(doc, 'section', { class: 'tasks-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tasks-title', tabindex: '-1' },
      el(doc, 'header', { class: 'tasks-head' }, el(doc, 'h2', { id: 'tasks-title', class: 'tasks-title', text: 'Tasks' }), closeBtn),
      el(doc, 'div', { class: 'tasks-filters' },
        el(doc, 'label', { class: 'tasks-filter' }, el(doc, 'span', { text: 'Project' }), projectSel),
        el(doc, 'label', { class: 'tasks-filter' }, el(doc, 'span', { text: 'Session' }), sessionSel)),
      status, body);
    const overlay = el(doc, 'div', { id: 'tasks-overlay', class: 'tasks-overlay', hidden: true }, panel);
    doc.body.appendChild(overlay);

    function sessionLabel(conversationId) {
      const s = state.data && state.data.sessions.find(x => x.conversationId === conversationId);
      const name = s && s.title ? s.title : `Session ${conversationId.slice(0, 8)}`;
      if (!s || !s.active) return `${name} · ended`;
      return `${name} · ${s.tmuxSession}`;
    }

    function visibleTasks() {
      const tasks = state.data ? state.data.tasks : [];
      return tasks.filter(t => (!state.project || (t.projectId || '') === state.project)
        && (!state.session || t.conversationId === state.session));
    }

    function fillSelect(select, options, value) {
      select.replaceChildren(...options.map(([v, label]) => el(doc, 'option', { value: v, text: label })));
      select.value = value;
    }

    function renderFilters() {
      const tasks = state.data ? state.data.tasks : [];
      const projects = [...new Set(tasks.map(t => t.projectId || ''))].sort();
      if (state.project && !projects.includes(state.project)) projects.push(state.project);
      fillSelect(projectSel, [['', 'All projects'], ...projects.map(p => [p, projectLabel(p)])], state.project);
      const inProject = tasks.filter(t => !state.project || (t.projectId || '') === state.project);
      const convs = [...new Set(inProject.map(t => t.conversationId))];
      if (state.session && !convs.includes(state.session)) state.session = '';
      fillSelect(sessionSel, [['', state.project ? 'All sessions in this project' : 'All sessions'], ...convs.map(c => [c, sessionLabel(c)])], state.session);
    }

    const row = task => taskRow(doc, task, { sessionLabel: () => sessionLabel(task.conversationId), busy: state.busy.has(task.id), onAnswer: answer });

    function section(title, tasks, cls) {
      if (!tasks.length) return null;
      return el(doc, 'div', { class: `tasks-section ${cls}` },
        el(doc, 'h3', { class: 'tasks-section-title', text: `${title} (${tasks.length})` }),
        el(doc, 'ul', { class: 'tasks-list' }, ...tasks.map(row)));
    }

    function renderStatus() {
      status.className = 'tasks-status';
      const parts = [];
      if (state.error) {
        status.className = 'tasks-status tasks-error';
        status.textContent = `Tasks are unavailable: ${state.error}`;
        return;
      }
      if (!state.loaded) { status.textContent = 'Loading tasks…'; return; }
      const h = state.data.health || {};
      if (h.pending || h.retrying) parts.push(`Reading ${h.pending + h.retrying} new message${h.pending + h.retrying === 1 ? '' : 's'}…`);
      if (h.failed) parts.push(`${h.failed} message${h.failed === 1 ? '' : 's'} could not be interpreted; the requests are listed as typed.`);
      const t = h.tracking;
      if (t && t.error) parts.push(`Tracking problem: ${t.error}`);
      else if (t && t.problems && t.problems.length) parts.push(`${t.problems.length} session transcript${t.problems.length === 1 ? '' : 's'} could not be read fully.`);
      if (state.notice) parts.push(state.notice);
      status.textContent = parts.join(' ');
      if (t && t.error) status.className = 'tasks-status tasks-warning';
    }

    function render() {
      renderStatus();
      if (state.error && !state.data) { body.replaceChildren(); return; }
      if (!state.loaded) { body.replaceChildren(); return; }
      renderFilters();
      const all = visibleTasks().slice().sort((a, b) => (STATUS_ORDER[a.status] - STATUS_ORDER[b.status])
        || ((b.updatedAt || 0) - (a.updatedAt || 0)));
      // Tasks of conversations quiet for longer than the cutoff are kept, collapsed under "Older".
      const tasks = all.filter(t => !t.archived);
      const older = all.filter(t => t.archived);
      const waiting = tasks.filter(t => t.status === 'awaiting_confirmation');
      const open = tasks.filter(t => t.status === 'open');
      const done = tasks.filter(t => t.status === 'done');
      const kids = [];
      if (!tasks.length && !older.length) {
        kids.push(el(doc, 'p', { class: 'tasks-empty', text: state.project || state.session
          ? 'No tasks here yet.' : 'No tasks yet. Requests you make in your Claude sessions appear here on their own.' }));
      }
      kids.push(section('Waiting for your confirmation', waiting, 'tasks-waiting'));
      kids.push(section('Open', open, 'tasks-open'));
      if (done.length) {
        const toggle = el(doc, 'button', { class: 'tasks-done-toggle', type: 'button', 'aria-expanded': state.showDone ? 'true' : 'false' },
          `${state.showDone ? 'Hide' : 'Show'} completed (${done.length})`);
        toggle.addEventListener('click', () => { state.showDone = !state.showDone; render(); });
        const list = el(doc, 'ul', { class: 'tasks-list tasks-done-list', hidden: !state.showDone }, ...done.map(row));
        kids.push(el(doc, 'div', { class: 'tasks-section tasks-completed' }, toggle, list));
      }
      if (older.length) {
        const days = (state.data && state.data.archiveDays) || 8;
        const toggle = el(doc, 'button', { class: 'tasks-older-toggle', type: 'button', 'aria-expanded': state.showOlder ? 'true' : 'false' },
          `${state.showOlder ? 'Hide' : 'Show'} older, sessions quiet over ${days} days (${older.length})`);
        toggle.addEventListener('click', () => { state.showOlder = !state.showOlder; render(); });
        const list = el(doc, 'ul', { class: 'tasks-list tasks-older-list', hidden: !state.showOlder }, ...older.map(row));
        kids.push(el(doc, 'div', { class: 'tasks-section tasks-older' }, toggle, list));
      }
      body.replaceChildren(...kids.filter(Boolean));
      // A re-render can remove the focused control (an answered Yes/Not yet): keep focus in the panel.
      const active = doc.activeElement;
      if (state.open && (!active || active === doc.body || (typeof active.isConnected === 'boolean' && !active.isConnected))) panel.focus();
    }

    function renderBadge() {
      const tasks = state.data ? state.data.tasks : [];
      const waiting = tasks.filter(t => t.status === 'awaiting_confirmation' && !t.archived).length;
      if (badge) { badge.textContent = String(waiting); badge.hidden = waiting === 0; }
      if (button) button.setAttribute('aria-label', waiting ? `Tasks, ${waiting} waiting for your confirmation` : 'Tasks');
    }

    async function refresh() {
      try {
        const res = await fetcher('/api/tasks', { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        state.data = data;
        state.error = null;
        state.loaded = true;
      } catch (err) {
        state.error = String(err.message || err);
      }
      renderBadge();
      if (state.open) render();
    }

    async function answer(task, accepted) {
      state.busy.add(task.id);
      state.notice = '';
      render();
      try {
        const res = await fetcher('/api/tasks/confirm', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: task.id, accepted, revision: task.revision }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) state.notice = 'That task changed while it was shown; here is the latest.';
        else if (!res.ok) state.notice = `Could not save your answer: ${data.error || `HTTP ${res.status}`}`;
      } catch (err) {
        state.notice = `Could not save your answer: ${err.message || err}`;
      }
      state.busy.delete(task.id);
      await refresh();
      render();
    }

    function open() {
      returnFocus = doc.activeElement || null;
      state.open = true;
      state.notice = '';
      // Opened from a session: start on that session's project.
      const current = getCurrentSession();
      const s = current && state.data && state.data.sessions.find(x => x.tmuxSession === current && x.active);
      if (s) {
        const own = state.data.tasks.find(t => t.conversationId === s.conversationId);
        state.project = (own ? own.projectId : s.projectId) || '';
      }
      state.session = '';
      overlay.hidden = false;
      if (button) button.setAttribute('aria-expanded', 'true');
      render();
      closeBtn.focus();
      refresh();
    }

    function close() {
      if (!state.open) return;
      state.open = false;
      overlay.hidden = true;
      if (button) button.setAttribute('aria-expanded', 'false');
      if (returnFocus && typeof returnFocus.focus === 'function') returnFocus.focus();
    }

    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
    // Escape closes from anywhere while open (captured first, so it does not also reach the terminal).
    doc.addEventListener('keydown', e => { if (state.open && e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); } }, true);
    projectSel.addEventListener('change', () => { state.project = projectSel.value; state.session = ''; render(); });
    sessionSel.addEventListener('change', () => { state.session = sessionSel.value; render(); });
    if (button) {
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-expanded', 'false');
      button.addEventListener('click', () => (state.open ? close() : open()));
    }

    refresh();
    const timer = setTimer(refresh, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref(); // never keeps a non-browser host alive
    return { open, close, refresh, isOpen: () => state.open, get state() { return state; } };
  }

  global.MatrixTasks = { create, taskRow, el, projectLabel };
})(typeof window !== 'undefined' ? window : globalThis);
