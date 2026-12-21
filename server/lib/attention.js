'use strict';
// Shared "this session is waiting for you" state.
//
// Attention is driven by notification hooks, not by parsing tmux. The maps may be keyed by
// the tmux session name OR by a display-name variant (older hooks post the display name),
// so every clear walks both. Extracted from server.js with no behaviour change.

const crypto = require('crypto');

const pendingAttention = {};      // key → true when a notification fired
// key → { alertId, incarnation, target } for the latest accepted alert. `target` is a validated explicit
// association ({kind:'browser', referenceId, conversationId?} | {kind:'document', outputId}) or null.
// Ephemeral like the maps above; it lives and dies with the pending attention it describes.
const pendingAlerts = {};
const lastSeenQuestions = {};     // key → last question text, to avoid re-triggering
const dismissedUntilChange = {};  // key → dismissed message text; suppress until it changes

const newAlertId = () => `al_${crypto.randomBytes(8).toString('hex')}`;

// The visual registry (when enabled) registers itself here; it resolves and re-validates alert targets.
let authority = null;
function setAlertAuthority(a) { authority = a || null; }
function alertAuthority() { return authority; }

function setAlert(session, alert) { pendingAlerts[session] = alert; }
function alertFor(session) { return pendingAlerts[session] || null; }
// Row projection: identity and kind only. The target ids are resolved again by the registry at use.
function alertSummary(session) {
  const a = pendingAttention[session] ? pendingAlerts[session] : null;
  return a ? { id: a.alertId, kind: a.target ? a.target.kind : null } : null;
}

function lastSessions() {
  return global._lastSessions || [];
}

function setLastSessions(sessions) {
  global._lastSessions = sessions;
  global._lastSessionsAt = Date.now();
}

function lastSessionsAt() {
  return global._lastSessionsAt || 0;
}

// A session's own key plus its display-name variants (older hooks posted the display name). A variant that is
// another live session's own name is never this session's: clearing it would dismiss that other session too
// (a numbered session labelled "matrix" beside the tmux session named "matrix").
function variantKeys(session) {
  const keys = [session];
  const sessions = lastSessions();
  const match = sessions.find(s => s.name === session);
  if (match && match.displayName) {
    const others = new Set(sessions.filter(s => s.name !== session).map(s => s.name));
    for (const key of [match.displayName, match.displayName.toLowerCase()]) {
      if (!others.has(key) && !keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

// When the user last acted on a session (answered, dismissed): a turn-end check started before
// that must not flag it afterwards.
const lastActed = {};
function actedSince(session, t) { return (lastActed[session] || 0) >= t; }

// A finished turn with nothing left to do: flag the row as waiting (no toast or push).
function flagSession(session, message) {
  pendingAttention[session] = true;
  lastSeenQuestions[session] = message;
  pendingAlerts[session] = { alertId: newAlertId(), incarnation: null, target: null };
}

// The user just acted on this session: it no longer needs their attention.
function clearForSession(session) {
  lastActed[session] = Date.now();
  for (const key of variantKeys(session)) {
    delete pendingAttention[key];
    delete pendingAlerts[key];
    delete lastSeenQuestions[key];
    delete dismissedUntilChange[key];
  }
}

// The session moved on (it finished a turn): a snooze covered the wait that was dismissed, so
// the next alert is a new wait and must flag again even though the hook text is identical.
function endSnooze(session) {
  for (const key of variantKeys(session)) delete dismissedUntilChange[key];
}

// The user snoozed it: remember the exact question so only a genuinely new one re-alerts.
// A row that is not waiting has nothing to snooze; recording one would hide its next alert.
function dismissSession(session) {
  lastActed[session] = Date.now();
  const keys = variantKeys(session);
  if (!keys.some(key => pendingAttention[key] || lastSeenQuestions[key])) return null;
  const lastMsg = lastSeenQuestions[session] || '*';
  for (const key of keys) {
    dismissedUntilChange[key] = lastMsg;
    delete pendingAttention[key];
    delete pendingAlerts[key];
    delete lastSeenQuestions[key];
  }
  return lastMsg;
}

module.exports = {
  pendingAttention, pendingAlerts, lastSeenQuestions, dismissedUntilChange,
  newAlertId, setAlertAuthority, alertAuthority, setAlert, alertFor, alertSummary,
  lastSessions, setLastSessions, lastSessionsAt, variantKeys,
  clearForSession, dismissSession, endSnooze, actedSince, flagSession,
};
