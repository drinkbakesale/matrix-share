// Same-file collisions in the Matrix UI, on desktop and phone.
//
// One poll of /api/collisions feeds everything on screen, so the two sessions in a collision get
// their badge and their banner from the same snapshot at the same moment:
//   - a badge on each participant's row ("Collision", or "Merge risk" when every shared file is in
//     a different worktree of the same repository),
//   - a banner in the selected session's view naming the shared files, whether each is "colliding
//     now" or "will conflict at merge", the buttons that pick which session keeps the files, a
//     Dismiss button, and the state of any handoff the session is part of.
// Session names, file paths, notes and errors are rendered as text only. Dismissal is the server's
// per-revision record, so a later edit brings the banner back; it is unrelated to the "dismiss"
// of an ordinary attention alert.
(function (global) {
  'use strict';

  const POLL_MS = 4000;
  const MERGE = 'will conflict at merge';
  const STATE_TEXT = {
    requested: g => `Asking ${g} to write a handoff note…`,
    note_requested: g => `Waiting for ${g} to write its handoff note`,
    note_ready: () => 'Note received; delivering it…',
    delivered: k => `Delivered to ${k}`,
    done: k => `Done: the note was typed into ${k} (Matrix cannot tell whether it was read)`,
  };

  function create({ banner, health, rows = [], getSession = () => null, doc = global.document, fetchImpl, pollMs = POLL_MS, setTimer = global.setInterval }) {
    const el = global.MatrixTasks.el;
    const fetcher = fetchImpl || ((...args) => global.fetch(...args));
    const state = { data: null, error: null, notice: '', seq: 0, applied: 0, busy: false };

    const mine = name => (state.data && name ? state.data.collisions.filter(c => c.participants.some(p => p.tmuxSession === name)) : []);
    const label = (c, id) => { const p = c.participants.find(x => x.conversationId === id); return p ? p.label : id.slice(0, 8); };

    function badgeFor(name) {
      const list = mine(name);
      if (!list.length) return null;
      const merge = list.every(c => c.relations.length === 1 && c.relations[0] === MERGE);
      return { count: list.length, merge, text: merge ? 'Merge risk' : 'Collision',
        title: `${list.length} shared file ${list.length === 1 ? 'collision' : 'collisions'}${merge ? ' (' + MERGE + ')' : ''}` };
    }

    // Idempotent: adds or removes the badge on every visible row.
    function decorate() {
      for (const { container, item, slot } of rows) {
        const root = typeof container === 'string' ? doc.querySelector(container) : container;
        if (!root) continue;
        for (const row of root.querySelectorAll(item)) {
          const name = row.getAttribute('data-session');
          const b = badgeFor(name);
          const host = row.querySelector(slot);
          for (const old of row.querySelectorAll('.collision-badge')) old.remove();
          if (b && host) host.appendChild(el(doc, 'span', { class: `collision-badge${b.merge ? ' merge' : ''}`, 'data-collision-badge': b.merge ? 'merge' : 'now', title: b.title, text: b.text }));
        }
      }
    }

    async function post(path, body) {
      state.busy = true; state.notice = ''; renderBanner();
      try {
        const res = await fetcher(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) state.notice = data.error ? `That changed while it was shown: ${data.error}` : 'That changed while it was shown; here is the latest.';
        else if (!res.ok) state.notice = `Could not do that: ${data.error || `HTTP ${res.status}`}`;
      } catch (err) { state.notice = `Could not do that: ${(err && err.message) || err}`; }
      state.busy = false;
      await refresh();
    }

    function collisionBlock(c, name) {
      const self = c.participants.find(p => p.tmuxSession === name);
      const other = c.participants.find(p => p !== self);
      const files = el(doc, 'ul', { class: 'collision-files' }, ...c.files.map(f => el(doc, 'li', { 'data-relation': f.relation === MERGE ? 'merge' : 'now' },
        el(doc, 'code', { class: 'collision-file', text: f.rel }), el(doc, 'span', { class: 'collision-relation', text: ` ${f.relation}` }))));
      const keepers = c.participants.map(p => {
        const b = el(doc, 'button', { class: 'collision-keep', type: 'button', 'data-keeper': p.conversationId, disabled: state.busy || undefined,
          title: `${p.label} keeps these files; ${c.participants.find(x => x !== p).label} writes a handoff note and leaves them alone` }, `Keep the files in ${p.label}`);
        b.addEventListener('click', () => post(`/api/collisions/${c.id}/handoff`, { keeper: p.conversationId, revision: c.revision }));
        return b;
      });
      const dismiss = el(doc, 'button', { class: 'collision-dismiss', type: 'button', disabled: state.busy || undefined }, 'Dismiss');
      dismiss.addEventListener('click', () => post(`/api/collisions/${c.id}/dismiss`, { revision: c.revision }));
      return el(doc, 'div', { class: 'collision-item', 'data-collision-id': c.id, 'data-revision': c.revision },
        el(doc, 'p', { class: 'collision-line', text: `${other ? other.label : 'Another session'} edited the same ${c.files.length === 1 ? 'file' : 'files'} recently (${c.relation === 'mixed' ? 'some colliding now, some at merge' : c.relation}).` }),
        files, el(doc, 'div', { class: 'collision-actions' }, ...keepers, dismiss));
    }

    function opBlock(op, name) {
      const giver = op.giver.tmuxSession || 'the giver'; const keeper = op.keeper.tmuxSession || 'the keeper';
      const text = op.state === 'failed' ? `Handoff failed: ${op.failure || 'no reason was recorded'}`
        : `Handoff to ${keeper}: ${(STATE_TEXT[op.state] || (() => op.state))(op.state === 'delivered' || op.state === 'done' ? keeper : giver)}`;
      const extra = [];
      if (op.rejected && op.rejected.length) extra.push(el(doc, 'p', { class: 'handoff-problem', text: `Note not accepted: ${op.rejected[op.rejected.length - 1].reason}` }));
      return el(doc, 'div', { class: 'handoff-op', 'data-op-id': op.id, 'data-state': op.state },
        el(doc, 'p', { class: 'handoff-line', text }),
        el(doc, 'p', { class: 'handoff-files', text: `Files: ${op.files.join(', ')}` }), ...extra);
    }

    function renderBanner() {
      if (!banner) return;
      const name = getSession();
      const cs = mine(name);
      const ops = state.data && name ? state.data.operations.filter(o => o.giver.tmuxSession === name || o.keeper.tmuxSession === name) : [];
      const kids = [];
      if (cs.length || ops.length) kids.push(el(doc, 'h3', { class: 'collision-title', text: 'Sessions are editing the same files' }));
      for (const c of cs) kids.push(collisionBlock(c, name));
      for (const o of ops) kids.push(opBlock(o, name));
      if (state.notice) kids.push(el(doc, 'p', { class: 'collision-notice', role: 'status', text: state.notice }));
      if (state.error && name && !kids.length) kids.push(el(doc, 'p', { class: 'collision-notice', role: 'status', text: `Collision tracking is unavailable: ${state.error}` }));
      banner.replaceChildren(...kids);
      banner.hidden = kids.length === 0;
      if (health) {
        const h = state.data && state.data.health;
        const problems = [];
        if (h && h.invalidRecords) problems.push(`${h.invalidRecords} unreadable collision record${h.invalidRecords === 1 ? ' is' : 's are'} kept but not used`);
        if (h && h.unknownLiveness) problems.push('some sessions could not be checked for liveness');
        if (h && h.problems && h.problems.length) problems.push(`tracking problem: ${h.problems[h.problems.length - 1].message}`);
        health.textContent = problems.join('; ');
        health.hidden = !problems.length || !name;
      }
    }

    function render() { decorate(); renderBanner(); }

    async function refresh() {
      const seq = ++state.seq;
      try {
        const res = await fetcher('/api/collisions', { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (seq < state.applied) return;                    // an older reply than one already shown
        state.applied = seq; state.data = data; state.error = null;
      } catch (err) {
        if (seq < state.applied) return;
        state.applied = seq; state.error = String((err && err.message) || err);
      }
      render();
    }

    refresh();
    const timer = setTimer(refresh, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return { refresh, render, decorate, setSession: () => renderBanner(), badgeFor, get state() { return state; } };
  }

  global.MatrixCollisions = { create };
})(typeof window !== 'undefined' ? window : globalThis);
