'use strict';
// Deterministic default-output resolver for one catalog context (project + session incarnation).
//
// Pure and synchronous: the registry maps its stored records into this small input and uses the
// result as the catalog's selection, so the frozen oracle tests the same code production runs.
//
// Precedence (docs/visual-registry.md, "Selection"):
//   1. session primary            - any eligible output, even when offline/missing (shown with its failure)
//   2. project primary            - same rule
//   3. project last-viewed        - only when eligible AND available; otherwise notice `stale_last_viewed`
//   4. session newest             - available, strongly attributed, owned by this session incarnation
//   5. project newest             - available, project-visible
//   6. empty
// Groups 4 and 5 sort by revisionObservedAt descending, then output id ascending (code-point order).
// lastObserved (mere polling) never ranks. Input order never matters. Inputs are never mutated.

const REASONS = Object.freeze({
  SESSION_PRIMARY: 'session_primary',
  PROJECT_PRIMARY: 'project_primary',
  LAST_VIEWED: 'last_viewed',
  SESSION_NEWEST: 'session_newest',
  PROJECT_NEWEST: 'project_newest',
  EMPTY: 'empty',
});

// An output may appear in this context at all. Hints (`unconfirmed`) and unsupported entries are
// candidates, never selectable outputs.
function eligible(output, projectId, incarnation) {
  if (!output || typeof output !== 'object') return false;
  if (output.forgotten === true) return false;
  if (output.projectId !== projectId) return false;
  if (output.availability === 'unconfirmed' || output.availability === 'unsupported') return false;
  if (output.scope === 'project') return true;
  if (output.scope === 'session') return output.ownerIncarnation !== null && output.ownerIncarnation === incarnation;
  return false;
}

function codepointCompare(a, b) {
  // String comparison with < is UTF-16 code-unit order; compare by code points explicitly.
  const x = Array.from(String(a));
  const y = Array.from(String(b));
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return x.length === y.length ? 0 : (x.length < y.length ? -1 : 1);
}

function newest(list) {
  let best = null;
  for (const o of list) {
    if (!best) { best = o; continue; }
    const ta = Number(o.revisionObservedAt) || 0;
    const tb = Number(best.revisionObservedAt) || 0;
    if (ta > tb || (ta === tb && codepointCompare(o.id, best.id) < 0)) best = o;
  }
  return best;
}

function result(output, reason, notices) {
  if (!output) return { selectedOutputId: null, resolutionReason: REASONS.EMPTY, availability: 'empty', notices };
  return { selectedOutputId: output.id, resolutionReason: reason, availability: output.availability, notices };
}

function selectDefault(input) {
  const projectId = input && input.projectId;
  const incarnation = input && input.sessionIncarnation;
  const outputs = Array.isArray(input && input.outputs) ? input.outputs : [];
  const prefs = (input && input.preferences) || {};
  const notices = [];

  const byId = new Map();
  for (const o of outputs) if (o && typeof o.id === 'string' && !byId.has(o.id)) byId.set(o.id, o);
  const usable = id => {
    if (typeof id !== 'string') return null;
    const o = byId.get(id);
    return o && eligible(o, projectId, incarnation) ? o : null;
  };

  const sessionPin = usable(prefs.sessionPrimary);
  if (sessionPin) return result(sessionPin, REASONS.SESSION_PRIMARY, notices);
  const projectPin = usable(prefs.projectPrimary);
  if (projectPin) return result(projectPin, REASONS.PROJECT_PRIMARY, notices);

  if (prefs.lastViewed !== null && prefs.lastViewed !== undefined) {
    const last = usable(prefs.lastViewed);
    if (last && last.availability === 'available') return result(last, REASONS.LAST_VIEWED, notices);
    notices.push('stale_last_viewed');
  }

  const live = outputs.filter(o => eligible(o, projectId, incarnation) && o.availability === 'available');
  const mine = newest(live.filter(o => o.strong === true && o.ownerIncarnation === incarnation));
  if (mine) return result(mine, REASONS.SESSION_NEWEST, notices);
  const shared = newest(live.filter(o => o.scope === 'project'));
  if (shared) return result(shared, REASONS.PROJECT_NEWEST, notices);
  return result(null, REASONS.EMPTY, notices);
}

module.exports = { selectDefault, eligible, codepointCompare, REASONS };
