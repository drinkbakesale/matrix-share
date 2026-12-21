'use strict';
// Alert-associated focus targets: the server-side authority for "which tab or file is this alert about".
//
// An association is EXPLICIT producer metadata (bin/matrix-notify flags, or a structured Notification-hook
// payload). It is never inferred from the newest output, the browser's active tab or the last tool use, and
// it is never authority: a producer names an opaque id, and this module re-derives ownership from the
// registry's own stores
//   * at intake  (associate): the id must belong to the exact live incarnation the notification resolved to;
//   * at use     (current):   the same checks again, so a tab closed, a file forgotten or a session recreated
//                             since the alert was raised can never select (or leak) anything.
// Nothing here creates a window, navigates a page or widens document eligibility.

const attention = require('../attention');
const records = require('./records');

const REF = /^[rx]_[0-9a-f]{24}$/;
const OUT = /^o_[0-9a-f]{24}$/;
const CONV = /^[A-Za-z0-9._:-]{1,128}$/;
const KEYS = new Set(['kind', 'referenceId', 'outputId', 'conversationId']);

// Plain-object validation only (no ownership): -> clean target, or null when absent/malformed/ambiguous.
function cleanTarget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  for (const k of Object.keys(raw)) if (!KEYS.has(k)) return null;
  const has = k => raw[k] !== undefined && raw[k] !== null && raw[k] !== '';
  if (raw.kind === 'browser') {
    if (has('outputId') || typeof raw.referenceId !== 'string' || !REF.test(raw.referenceId)) return null;
    if (has('conversationId') && (typeof raw.conversationId !== 'string' || !CONV.test(raw.conversationId))) return null;
    return { kind: 'browser', referenceId: raw.referenceId, ...(has('conversationId') ? { conversationId: raw.conversationId } : {}) };
  }
  if (raw.kind === 'document') {
    if (has('referenceId') || has('conversationId') || typeof raw.outputId !== 'string' || !OUT.test(raw.outputId)) return null;
    return { kind: 'document', outputId: raw.outputId };
  }
  return null;
}

function createAlertTargets({ registry, browserStore }) {
  const reg = () => registry.target || registry;

  async function incarnationOf(name) {
    if (typeof name !== 'string' || !name || name.length > 256) return null;
    const snap = await reg().snapshot({ fresh: true });
    const hits = snap.sessions.filter(s => s.name === name);
    return hits.length === 1 ? hits[0].incarnation : null;      // zero or several live sessions of that name: no exact session
  }

  function browserOk(inc, t) {
    const doc = browserStore.read();
    const r = doc.refs && doc.refs[t.referenceId];
    if (!r || r.incarnation !== inc || r.kind !== 'controlled' || r.hidden || r.status !== 'observed') return false;
    if (t.conversationId && r.conversationId !== t.conversationId) return false;
    // A reference id derives from (conversation binding, numeric tab id), and Chrome reuses numeric ids after a restart or
    // once a group is gone. The alert therefore pins the group and browser generation the tab was in when the alert was raised;
    // a revived id that now names a different tab (other group/generation) is not the tab the alert was about.
    if (t.bound && (r.groupId !== t.bound.groupId || r.generation !== t.bound.generation)) return false;
    const b = doc.browsers && doc.browsers[r.browserId];
    return !!b && !b.revoked;
  }

  const pinned = (inc, t) => {
    if (t.kind !== 'browser') return t;
    const r = browserStore.read().refs[t.referenceId];
    return { ...t, bound: { groupId: r.groupId, generation: r.generation } };
  };

  function documentOk(inc, t) {
    let state;
    try { state = reg().store.current(); } catch { return false; }
    const rec = state.sessions[inc];
    const o = state.outputs[t.outputId];
    return !!(rec && o && records.visibleIn(o, rec.projectId, inc) && !records.isCandidate(o));
  }

  const valid = (inc, t) => (t.kind === 'browser' ? browserOk(inc, t) : documentOk(inc, t));

  // Intake: -> { incarnation, target } (target null when none was given or it did not validate), or null when the
  // session has no exact live incarnation. A rejected target never fails the notification itself.
  async function associate(sessionName, rawTarget) {
    const inc = await incarnationOf(sessionName);
    if (!inc) return null;
    const t = cleanTarget(rawTarget);
    return { incarnation: inc, target: t && valid(inc, t) ? pinned(inc, t) : null };
  }

  // Use: the pending alert of the session `binding` resolved to, re-validated. Never returns another
  // incarnation's alert, and an unavailable target is reported as such instead of being dropped silently.
  function current(binding) {
    if (!binding || typeof binding.session !== 'string') return null;
    const a = attention.alertFor(binding.session);
    if (!a || !attention.pendingAttention[binding.session]) return null;
    if (a.incarnation !== binding.incarnation) return a.incarnation === null ? { alertId: a.alertId, kind: null } : null;
    if (!a.target) return { alertId: a.alertId, kind: null };
    const base = { alertId: a.alertId, kind: a.target.kind };
    if (!valid(binding.incarnation, a.target)) return { ...base, state: 'stale' };
    return a.target.kind === 'browser' ? { ...base, referenceId: a.target.referenceId } : { ...base, outputId: a.target.outputId };
  }

  // Discovery for producers (GET /api/alert-targets): the ids they may name for this exact session.
  async function list(sessionName) {
    const inc = await incarnationOf(sessionName);
    if (!inc) return null;
    const doc = browserStore.read();
    const browser = Object.values(doc.refs || {})
      .filter(r => r.incarnation === inc && browserOk(inc, { referenceId: r.id }))
      .map(r => ({ referenceId: r.id, conversationId: r.conversationId, title: String(r.title || '').slice(0, 120), url: String(r.confirmedUrl || r.url || '').slice(0, 300) }));
    let documents = [];
    try {
      const state = reg().store.current();
      const rec = state.sessions[inc];
      if (rec) documents = Object.values(state.outputs).filter(o => records.visibleIn(o, rec.projectId, inc) && !records.isCandidate(o))
        .map(o => ({ outputId: o.id, title: String(o.title || '').slice(0, 120), kind: o.kind }));
    } catch { documents = []; }
    return { session: sessionName, incarnation: inc, browser, documents };
  }

  return { associate, current, list, cleanTarget };
}

module.exports = { createAlertTargets, cleanTarget };
