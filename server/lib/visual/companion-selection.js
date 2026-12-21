'use strict';
// Pure per-session tab projection for the visual companion window.
//
// A tab is shown for ONE session only when the session itself has a reason for it:
//   * associated   - validated, current-revision evidence links or a verified owned runtime
//                    (the server derives associatedOutputIds; a browser can never assert them);
//   * pinned       - the session pin, or the project pin (shown shared when not associated);
//   * opened       - an eligible project output the user explicitly opened in THIS session
//                    (shown shared).
// Scanned files, hints and other sessions' outputs are project inventory, never automatic tabs,
// and project lastViewed / newest never inject anything into a session.
//
// Inputs are never mutated; input order never matters.

function codepointCompare(a, b) {
  const x = Array.from(String(a));
  const y = Array.from(String(b));
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return x.length === y.length ? 0 : (x.length < y.length ? -1 : 1);
}

const ids = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : []);

function projectSession(catalog, presentation) {
  const outputs = Array.isArray(catalog && catalog.outputs) ? catalog.outputs : [];
  const prefs = (catalog && catalog.preferences) || {};
  const p = presentation || {};
  const associated = new Set(ids(p.associatedOutputIds));
  const opened = new Set(ids(p.openedOutputIds));
  const closed = new Set(ids(p.closedOutputIds));

  const byId = new Map();
  for (const o of outputs) {
    if (o && typeof o.id === 'string' && !byId.has(o.id) && o.eligible !== false) byId.set(o.id, o);
  }
  const sessionPin = typeof prefs.sessionPrimary === 'string' && byId.has(prefs.sessionPrimary) ? prefs.sessionPrimary : null;
  const projectPin = typeof prefs.projectPrimary === 'string' && byId.has(prefs.projectPrimary) ? prefs.projectPrimary : null;

  const entries = new Map();
  const add = (id, patch) => {
    if (!byId.has(id)) return;
    const cur = entries.get(id) || { id, associated: false, pinned: null, opened: false };
    entries.set(id, { ...cur, ...patch, pinned: patch.pinned || cur.pinned });
  };
  for (const id of associated) add(id, { associated: true });
  for (const id of opened) add(id, { opened: true });
  if (sessionPin) add(sessionPin, { pinned: 'session' });
  if (projectPin) add(projectPin, { pinned: entries.has(projectPin) && entries.get(projectPin).pinned === 'session' ? 'session' : 'project' });

  const list = [...entries.values()].filter(e => !closed.has(e.id));
  const rank = e => (e.pinned === 'session' ? 0 : (e.pinned === 'project' ? 1 : 2));
  list.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const ta = Number(byId.get(a.id).revisionObservedAt) || 0;
    const tb = Number(byId.get(b.id).revisionObservedAt) || 0;
    if (ta !== tb) return tb - ta;
    return codepointCompare(a.id, b.id);
  });

  const tabIds = list.map(e => e.id);
  const tabs = list.map(e => ({ id: e.id, pinned: e.pinned, shared: !e.associated, associated: e.associated, opened: e.opened }));

  let selected = null;
  let reason = 'empty';
  const visible = id => typeof id === 'string' && tabIds.includes(id);
  if (visible(sessionPin)) { selected = sessionPin; reason = 'session_pin'; }
  else if (visible(projectPin)) { selected = projectPin; reason = 'project_pin'; }
  else if (visible(p.lastSelectedOutputId)) { selected = p.lastSelectedOutputId; reason = 'remembered'; }
  else {
    const live = list.filter(e => (byId.get(e.id).availability || {}).state === 'available');
    const pick = live[0] || list[0];
    if (pick) { selected = pick.id; reason = 'newest'; }
  }
  return { tabIds, tabs, selectedOutputId: selected, resolutionReason: reason };
}

module.exports = { projectSession };
