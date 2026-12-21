'use strict';
// Focus-window placement: server-side state and planning (synchronous operations on the draft inside
// store.update(), like browser-state.js).
//
// A SURFACE is one companion shell page in one paired Chrome profile. The laptop helper registers it
// (exact pinned shell origin + an expiring random marker that the shell puts in its own URL fragment);
// the paired bridge then claims it by finding exactly one local tab with that URL. Nothing here ever
// names a Chrome window: windows are resolved by the bridge from Chrome's own tab data and re-verified
// before every effect. The server only decides WHICH controlled page should occupy the companion's
// place and WHICH other sessions' controlled groups may be tucked away, always from authorised live
// inventories. Every effect-bearing field of a command is covered by its MAC (placementMac).

const crypto = require('crypto');
const { sha256, newId, bindingKey } = require('./browser-store');

const CAPABILITY = 'placement/1';
const SURFACE_TTL_MS = 90000;
const PLACEMENT_TTL_MS = 20000;
const CONNECTED_MS = 45000;
const MAX_TUCK = 12;
const SHELL_ORIGIN = /^http:\/\/vc-shell-[0-9a-f]{10}\.localhost:\d{1,5}$/;
const MARKER = /^[0-9a-f]{32}$/;
const INSTANCE = /^[0-9a-f]{16}$/;

// Canonical serialisation shared (byte for byte) with the bridge: sorted keys, no whitespace.
function stable(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('unsignable number'); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  throw new Error('unsignable value');
}
const placementMac = (tokenHash, fields) => crypto.createHmac('sha256', tokenHash).update(`mvplace1|${stable(fields)}`).digest('hex');

const surfaceId = (capId, shellOrigin) => `s_${sha256(`${capId}|${shellOrigin}`).slice(0, 20)}`;
const bump = draft => { draft.surfaceRev = (draft.surfaceRev || 0) + 1; };
const live = (draft, id) => { const b = draft.browsers[id]; return b && !b.revoked ? b : null; };
const capable = br => !!br && Array.isArray(br.capabilities) && br.capabilities.includes(CAPABILITY);
const connected = (br, now) => !!br && !!br.lastSeenAt && now - br.lastSeenAt <= CONNECTED_MS;
const fail = (code, message, status = 409) => ({ ok: false, code, message, status });
const clip = (s, n) => String(s === undefined || s === null ? '' : s).slice(0, n);

function cancelCommands(draft, surfId, below, now, reason) {
  for (const c of Object.values(draft.commands)) {
    if (c.kind === 'placement' && c.surfaceId === surfId && ['queued', 'delivered'].includes(c.state) && c.revision < below) {
      c.state = 'failed'; c.completedAt = now; c.result = { ok: false, reason };
    }
  }
}

// ---- surfaces ---------------------------------------------------------------------------------------
function ownSurface(draft, cap, shell, now, { marker = true } = {}) {
  if (!shell || typeof shell !== 'object' || typeof shell.shellOrigin !== 'string' || !SHELL_ORIGIN.test(shell.shellOrigin)) return fail('invalid_surface', 'the companion surface origin is not an accepted shell origin', 422);
  const s = draft.surfaces[surfaceId(cap.id, shell.shellOrigin)];
  if (!s) return fail('surface_unknown', 'this companion window is not registered; reload it', 404);
  if (marker && (typeof shell.marker !== 'string' || shell.marker !== s.marker)) return fail('surface_replaced', 'this companion window was replaced by a newer one', 409);
  if (s.expiresAt <= now) return fail('surface_expired', 'this companion window is no longer registered; reload it', 409);
  return { ok: true, surface: s };
}

function registerSurface(draft, cap, shell, now, { renew = false } = {}) {
  if (!shell || typeof shell !== 'object' || typeof shell.shellOrigin !== 'string' || !SHELL_ORIGIN.test(shell.shellOrigin)) return fail('invalid_surface', 'the companion surface origin is not an accepted shell origin', 422);
  if (!MARKER.test(String(shell.marker)) || !INSTANCE.test(String(shell.instance))) return fail('invalid_surface', 'malformed surface marker or instance', 422);
  const id = surfaceId(cap.id, shell.shellOrigin);
  const prev = draft.surfaces[id];
  // An expired (or released) marker is dead for good: a live page must register a NEW marker, never revive this one.
  if (renew && prev && prev.marker === shell.marker && prev.expiresAt <= now) return fail('surface_expired', 'this companion window\'s lease expired; it must register a new marker', 409);
  if (prev && prev.marker === shell.marker && prev.instance === shell.instance && prev.expiresAt > now) { prev.expiresAt = now + SURFACE_TTL_MS; return { ok: true, surface: prev, renewed: true }; }
  if (prev) cancelCommands(draft, id, Infinity, now, 'surface_replaced');
  draft.surfaces[id] = {
    id, capabilityId: cap.id, cap: { id: cap.id, perms: cap.perms, projects: cap.projects, sessions: cap.sessions }, shellOrigin: shell.shellOrigin,
    shellUrl: `${shell.shellOrigin}/#vcs=${shell.marker}`, marker: shell.marker, instance: shell.instance, registeredAt: now, expiresAt: now + SURFACE_TTL_MS,
    revision: prev ? prev.revision : 0, seq: prev ? prev.seq : 0, intent: null, browserId: null, boundGeneration: null, boundAt: null,
    applied: { selectionKey: null, tucked: [] }, lastAttempt: null, last: null,
  };
  bump(draft);
  return { ok: true, surface: draft.surfaces[id], renewed: false };
}

function releaseSurface(draft, cap, shell, now) {
  const o = ownSurface(draft, cap, shell, now);
  if (!o.ok) return o;
  o.surface.expiresAt = 0; o.surface.intent = null; o.surface.browserId = null;
  cancelCommands(draft, o.surface.id, Infinity, now, 'surface_closed');
  bump(draft);
  return { ok: true };
}

// The bridge found exactly one local tab with the surface's URL: that profile/generation now owns it.
function claimSurface(draft, br, { surfaceId: id }, now) {
  const s = draft.surfaces[id];
  if (!s || s.expiresAt <= now) return fail('surface_unknown', 'no such registered companion surface', 404);
  if (!capable(br)) return fail('placement_unsupported', 'this bridge does not support placement', 409);
  const other = s.browserId && s.browserId !== br.id ? live(draft, s.browserId) : null;
  if (other && other.generation === s.boundGeneration && connected(other, now)) return fail('surface_bound_elsewhere', 'another paired browser already holds this companion', 409);
  if (s.browserId === br.id && s.boundGeneration === br.generation) return { ok: true, surface: s, unchanged: true };
  s.browserId = br.id; s.boundGeneration = br.generation; s.boundAt = now;
  s.applied = { selectionKey: null, tucked: [] }; s.lastAttempt = null;
  return { ok: true, surface: s };
}

function unbind(s) { s.browserId = null; s.boundGeneration = null; s.applied = { selectionKey: null, tucked: [] }; }

function hintsFor(draft, br, now) {
  if (!capable(br)) return { surfaces: [], floors: {} };
  const surfaces = []; const floors = {};
  for (const s of Object.values(draft.surfaces)) {
    if (s.expiresAt <= now) continue;
    if (!s.browserId || (s.browserId === br.id && s.boundGeneration !== br.generation)) { if (surfaces.length < 10) surfaces.push({ id: s.id, url: s.shellUrl }); }
    if (s.browserId === br.id) floors[s.id] = s.revision;
  }
  return { surfaces, floors };
}

// ---- selection intents ----------------------------------------------------------------------------------
// Accepting a revision is deliberately separate from (and earlier than) resolving what it selects: it
// cancels every older queued/delivered command at once, so a slow resolution can never be overtaken.
function acceptSelection(draft, cap, shell, revision, now) {
  const o = ownSurface(draft, cap, shell, now);
  if (!o.ok) return o;
  const s = o.surface;
  if (!Number.isSafeInteger(revision) || revision < 0) return fail('invalid_revision', 'revision must be a non-negative integer', 422);
  if (revision < s.revision) return fail('superseded', 'a newer selection was already accepted', 409);
  if (revision > s.revision) { s.revision = revision; s.intent = null; s.last = null; cancelCommands(draft, s.id, revision, now, 'superseded'); bump(draft); }
  return { ok: true, surface: s };
}

function refEligible(draft, r, br, s) {
  if (!r || r.kind !== 'controlled' || r.hidden || r.browserId !== br.id || r.status !== 'observed') return false;
  // Reloading the extension bumps the browser generation; that alone must not make every session's
  // window unplaceable until it re-checks its tabs. The bridge verifies the live tab and group.
  // The bridge verifies the live tab (exists, same controlled group) before placing it; Claude's last
  // tab list going stale or empty must not make the session's window unplaceable.
  return true;
}

function setIntent(draft, cap, shell, { incarnation, revision, mode, referenceId }, now) {
  const o = ownSurface(draft, cap, shell, now);
  if (!o.ok) return o;
  const s = o.surface;
  if (!Number.isSafeInteger(revision) || revision < s.revision) return fail('superseded', 'a newer selection was already accepted', 409);
  if (mode !== 'browser' && mode !== 'documents') return fail('invalid_mode', 'mode must be browser or documents', 422);
  s.revision = revision;
  if (referenceId !== undefined && referenceId !== null) {
    const r = draft.refs[referenceId];
    if (!r || r.incarnation !== incarnation) return fail('reference_not_found', 'no such browser reference for this session', 404);
    const br = live(draft, s.browserId);
    if (r.kind !== 'controlled' || !br || r.browserId !== br.id) return fail('reference_other_device', 'that page is controlled by a different browser than the one this companion window is in, so it cannot be placed here', 409);
    if (!refEligible(draft, r, br, s)) return fail('stale_reference', 'that page is no longer live in this browser (it was closed, or the browser restarted); open it again from Claude', 409);
    draft.choices[incarnation] = { referenceId, at: now };
  }
  s.intent = { revision, mode, incarnation, at: now };
  s.lastAttempt = null;
  bump(draft);
  return { ok: true, surface: s };
}

// ---- planning -----------------------------------------------------------------------------------------
function candidatesFor(draft, s, br, intent, allowed) {
  const out = [];
  for (const b of Object.values(draft.bindings)) {
    if (b.browserId !== br.id || b.incarnation === intent.incarnation || !allowed || !allowed.has(b.incarnation)) continue;
    const inv = b.inventory;
    if (!inv || !(inv.observedAt > 0) || !inv.tabs.length) continue;
    const tab = inv.tabs.find(t => t.tabId === inv.selectedTabId) || inv.tabs.slice().sort((x, y) => x.tabId - y.tabId)[0];
    out.push({ key: `${bindingKey(b)}|${inv.groupId}`, tabId: tab.tabId, groupId: inv.groupId, url: tab.url });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, MAX_TUCK);
}

// -> { state, reason, message, mode, focus, target, tuck, selKey } (no side effects)
function plan(draft, s, now, allowed) {
  const base = (state, reason, message, extra = {}) => ({ state, reason, message, mode: null, focus: false, target: null, tuck: [], selKey: null, ...extra });
  if (s.expiresAt <= now) return base('closed', 'surface_closed', 'The companion window is closed; placement is off until it is opened again.');
  const brs = Object.values(draft.browsers).filter(b => !b.revoked);
  const br = live(draft, s.browserId);
  if (!br || br.generation !== s.boundGeneration) {
    if (!brs.length) return base('unavailable', 'no_bridge', 'No Matrix focus bridge is paired with this Matrix. Load the extension in the Chrome that shows this companion and pair it (see docs/browser-reuse.md).');
    if (!brs.some(capable)) return base('unavailable', 'upgrade_required', 'The paired Matrix focus bridge is an older version without window placement. Reload the extension from browser/matrix-focus in chrome://extensions. Show controlled tab still works.');
    if (!brs.some(b => capable(b) && connected(b, now))) return base('unavailable', 'bridge_disconnected', 'The paired browser is not connected right now. Open Chrome and check the Matrix focus bridge.');
    return base('unavailable', 'surface_not_found', 'This companion window was not found in any paired Chrome profile. Placement works only when the companion is open in the same Chrome profile as the bridge.');
  }
  if (!capable(br)) return base('unavailable', 'upgrade_required', 'The paired Matrix focus bridge is an older version without window placement. Reload the extension from browser/matrix-focus in chrome://extensions. Show controlled tab still works.');
  if (!connected(br, now)) return base('unavailable', 'bridge_disconnected', `The paired browser (${br.label}) is not connected right now. Open Chrome and check the Matrix focus bridge.`);
  const intent = s.intent;
  if (!intent) return base('pending', 'selection_pending', 'Waiting for the selected session to resolve.');
  if (allowed && !allowed.has(intent.incarnation)) return base('unavailable', 'session_gone', 'The selected session is no longer available to this companion.');
  const tuck = candidatesFor(draft, s, br, intent, allowed);
  const key = (...a) => sha256(JSON.stringify([s.id, s.instance, s.revision, br.id, br.generation, ...a]));
  if (intent.mode === 'documents') return base('documents', 'documents', 'Showing documents. Use Show controlled tab to return to the browser page.', { mode: 'documents', focus: true, tuck, selKey: key('documents', intent.incarnation) });
  const eligible = Object.values(draft.refs).filter(r => r.incarnation === intent.incarnation && refEligible(draft, r, br, s));
  const byConv = new Map();
  for (const r of eligible) { if (!byConv.has(r.conversationId)) byConv.set(r.conversationId, []); byConv.get(r.conversationId).push(r); }
  const choice = draft.choices[intent.incarnation];
  const chosen = choice && eligible.find(r => r.id === choice.referenceId);
  let pick = null;
  if (chosen) pick = chosen;
  else if (byConv.size > 1) return base('ambiguous', 'ambiguous_conversations', 'Several Claude conversations in this session control browser windows. Choose one with Show controlled tab; Matrix will not guess.', { mode: 'documents', focus: false, tuck, selKey: key('ambiguous', intent.incarnation) });
  else if (byConv.size === 1) {
    const refs = [...byConv.values()][0];
    const b = draft.bindings[bindingKey({ incarnation: refs[0].incarnation, conversationId: refs[0].conversationId, browserId: refs[0].browserId })];
    pick = refs.find(r => b && b.inventory && r.tabId === b.inventory.selectedTabId) || refs.slice().sort((a, c) => a.tabId - c.tabId)[0];
  }
  if (!pick) {
    const foreign = Object.values(draft.refs).some(r => r.incarnation === intent.incarnation && r.kind === 'controlled' && r.browserId !== br.id && r.status === 'observed');
    return base('no_window', foreign ? 'other_device' : 'no_window',
      foreign ? 'This session\'s browser windows are in a different browser or on another computer than this companion, so they cannot be placed here. Documents are shown.' : 'This session has no controlled browser window. Documents are shown.',
      { mode: 'documents', focus: true, tuck, selKey: key('no_window', intent.incarnation) });
  }
  return base('browser', 'browser', 'Showing the controlled browser page.', { mode: 'browser', focus: true, tuck, target: { tabId: pick.tabId, groupId: pick.groupId, url: pick.confirmedUrl, referenceId: pick.id }, selKey: key('browser', pick.tabId, pick.groupId) });
}

// Emits at most one command per call, and only for a state that has not already been applied (or that
// already failed for the same inputs). URL-only changes alter neither key, so they cause no effect.
function evaluate(draft, s, now, allowed) {
  const p = plan(draft, s, now, allowed);
  if (!p.selKey) return { plan: p, command: null };
  const br = live(draft, s.browserId);
  const inflight = Object.values(draft.commands).filter(c => c.kind === 'placement' && c.surfaceId === s.id && ['queued', 'delivered'].includes(c.state) && c.expiresAt > now);
  const full = s.applied.selectionKey !== p.selKey;
  const pending = p.tuck.filter(k => !s.applied.tucked.includes(k.key));
  if (!full && !pending.length) return { plan: p, command: null };
  const tuck = full ? p.tuck : pending;
  const sig = sha256(JSON.stringify([full ? p.selKey : 'tuck', tuck.map(k => k.key)]));
  if (inflight.some(c => c.sig === sig)) return { plan: p, command: null };
  if (s.lastAttempt && s.lastAttempt.sig === sig && !s.lastAttempt.ok) return { plan: p, command: null };
  for (const c of inflight) { c.state = 'failed'; c.completedAt = now; c.result = { ok: false, reason: 'superseded' }; }
  s.seq += 1;
  const wire = {
    v: 1, kind: 'placement', id: newId('cmd'), browserId: br.id, generation: br.generation, expiresAt: Math.min(now + PLACEMENT_TTL_MS, s.expiresAt),
    revision: s.revision, seq: s.seq, mode: p.mode,
    focus: full ? p.focus : false,
    surface: { id: s.id, url: s.shellUrl, instance: s.instance, leaseExpiresAt: s.expiresAt },
    target: p.target ? { tabId: p.target.tabId, groupId: p.target.groupId, url: p.target.url } : null,
    tuck: tuck.map(k => ({ key: k.key, tabId: k.tabId, groupId: k.groupId, url: k.url })),
  };
  draft.commands[wire.id] = { id: wire.id, kind: 'placement', surfaceId: s.id, browserId: br.id, generation: br.generation, revision: s.revision, seq: s.seq, wire, sig,
    selKey: p.selKey, full, createdAt: now, expiresAt: wire.expiresAt, state: 'queued', result: null };
  return { plan: p, command: draft.commands[wire.id] };
}

function completePlacement(draft, c, result, now) {
  const ok = !!(result && result.ok === true);
  const list = a => (Array.isArray(a) ? a.slice(0, MAX_TUCK) : []);
  const r = { ok, reason: clip(result && result.reason, 80), message: clip(result && result.message, 240), exact: result && result.exact === false ? false : (ok ? true : null),
    requested: result && result.requested && typeof result.requested === 'object' ? result.requested : null, actual: result && result.actual && typeof result.actual === 'object' ? result.actual : null,
    tucked: list(result && result.tucked).map(k => clip(k, 300)), skipped: list(result && result.skipped).map(x => ({ key: clip(x && x.key, 300), reason: clip(x && x.reason, 60) })), duplicate: !!(result && result.duplicate), shared: !!(result && result.shared) };
  c.state = ok ? 'done' : 'failed'; c.completedAt = now; c.result = r;
  const s = draft.surfaces[c.surfaceId];
  if (!s || c.revision < s.revision || ['superseded', 'stale_revision', 'expired'].includes(r.reason)) return r;
  if (r.duplicate) return r;
  if (ok) {
    if (c.full) s.applied = { selectionKey: c.selKey, tucked: [] };
    // A window that was shared at that moment may be on its own soon (the bridge moves Claude groups
    // out of shared windows), so that skip is retried on the next evaluation instead of kept as done.
    s.applied.tucked = [...new Set([...s.applied.tucked, ...r.tucked, ...r.skipped.filter(x => x.reason !== 'window_shared').map(x => x.key)])];
    s.lastAttempt = { sig: c.sig, ok: true };
  } else {
    if (['surface_not_found', 'surface_ambiguous', 'surface_expired'].includes(r.reason)) unbind(s);
    s.lastAttempt = { sig: c.sig, ok: false, reason: r.reason };
  }
  const rec = { commandId: c.id, revision: c.revision, full: c.full, mode: c.wire.mode, focus: c.wire.focus, at: now, ...r };
  if (c.full) s.last = rec; else s.lastTuck = rec;
  return r;
}

const REASON_TEXT = {
  surface_not_found: 'The companion window was not found in the paired Chrome profile (it may be in a different profile or on another computer). Open the companion in the same Chrome profile as the bridge.',
  surface_ambiguous: 'More than one Chrome tab shows this companion (a duplicated tab?). Close the extra tab.',
  surface_expired: 'The companion window\'s registration expired. Reload the companion window.',
  tab_missing: 'The selected browser tab no longer exists. Ask Claude to refresh its tabs, then try Show controlled tab. Documents are still available.',
  group_changed: 'The selected tab is no longer in Claude\'s tab group. Ask Claude to refresh its tabs. Documents are still available.',
  url_changed: 'The selected tab now shows a different page. Documents are still available.',
  window_shared: 'The selected browser window also holds other tabs, and Matrix has no verified list of Claude\'s tab groups to move your own tabs out safely yet, so it did not move it. Documents are still available.',
  target_in_companion: 'The selected tab is inside the companion window itself, so nothing was moved.',
  bad_bounds: 'The companion window reported an unusable position or size, so nothing was moved. Documents are still available.',
  window_update_failed: 'Chrome refused to move the window. Documents are still available; try Show controlled tab again.',
  forged_command: 'The browser rejected the placement request (it did not verify). Documents are still available.',
  generation_mismatch: 'The browser restarted since this was requested. Ask Claude to refresh its tabs.',
};
const explain = (reason, message) => { const t = REASON_TEXT[reason]; return t ? (reason === 'window_update_failed' && message ? `${t} (${message})` : t) : `The browser could not complete the placement (${reason}). Documents are still available.`; };

// What the companion shows. `settled` is true once nothing for the accepted revision is still pending.
function status(draft, s, now, allowed) {
  const p = plan(draft, s, now, allowed || null);
  const br = live(draft, s.browserId);
  const cmds = Object.values(draft.commands).filter(c => c.kind === 'placement' && c.surfaceId === s.id && c.revision === s.revision);
  const pending = cmds.some(c => ['queued', 'delivered'].includes(c.state) && c.expiresAt > now);
  const last = s.last && s.last.revision === s.revision ? s.last : null;
  const out = { surfaceId: s.id, revision: s.revision, state: p.state, reason: p.reason, message: p.message, mode: s.intent ? s.intent.mode : null,
    canPlace: !!(br && br.generation === s.boundGeneration && capable(br) && connected(br, now) && s.expiresAt > now), pending, settled: !pending && p.state !== 'pending' };
  if (last && last.full) {
    out.result = { ok: last.ok, reason: last.reason, exact: last.exact, requested: last.requested, actual: last.actual, tucked: last.tucked.length, skipped: last.skipped };
    if (!last.ok) { out.state = 'failed'; out.reason = last.reason; out.message = explain(last.reason, last.message); }
    else if (last.exact === false) { out.state = 'placed_inexact'; out.reason = 'placed_clamped'; out.message = 'The window was placed, but the system adjusted its size or position, so it is not exactly over the companion.'; }
    else if (last.skipped.length && p.state === 'browser') { out.message = `Placed. ${last.skipped.length} other window${last.skipped.length === 1 ? '' : 's'} could not be tucked away (${[...new Set(last.skipped.map(x => x.reason))].join(', ').replace(/_/g, ' ')}).`; }
  }
  return out;
}

// Surface ids this evaluation could involve, so the service can check capability scope first.
function incarnationsFor(draft, s) {
  const out = new Set(); const br = live(draft, s.browserId);
  if (s.intent) out.add(s.intent.incarnation);
  if (br) for (const b of Object.values(draft.bindings)) if (b.browserId === br.id) out.add(b.incarnation);
  return [...out];
}

function activeSurfaces(draft, now) { return Object.values(draft.surfaces).filter(s => s.expiresAt > now && s.browserId && s.intent); }

module.exports = { CAPABILITY, SURFACE_TTL_MS, PLACEMENT_TTL_MS, SHELL_ORIGIN, stable, placementMac, surfaceId, registerSurface, releaseSurface, claimSurface, unbind, hintsFor,
  acceptSelection, setIntent, plan, evaluate, completePlacement, status, incarnationsFor, activeSurfaces, ownSurface, capable, connected, cancelCommands };
