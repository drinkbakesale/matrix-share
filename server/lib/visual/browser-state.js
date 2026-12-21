'use strict';
// Operations on the sidecar state (browser-store.js). Every function takes the `draft` document
// inside store.update() and is synchronous, so each is atomic with respect to every other process
// that touches the same binding. No function here talks to a browser, a tmux server or the network.

const crypto = require('crypto');
const { canonicalTarget, sameBinding, MAX_URL } = require('./browser-reuse');
const { newId, sha256, bindingKey } = require('./browser-store');
const { MAX_TITLE, clip } = require('./browser-protocol');
const P = require('./browser-placement');
const { placementMac } = P;
const SW = require('./session-window');

const CONNECTED_MS = 45000;      // a bridge that polled within this window counts as connected
const COMMAND_TTL_MS = 20000;
const OP_UNRESOLVED = new Set(['reserved']);
const INVENTORY_CAP = 'inventory/1';
const OPEN_CAP = 'open/1';
const INV_GROUPS_MAX = 20;
const INV_TABS_MAX = 100;
const INV_TTL_MS = 20000;
const LIVE_FRESH_MS = 25000;       // a live reconcile older than this is shown stale, not live

const href = u => { try { return new URL(u).href; } catch { return null; } };

// ---- reported-group ledger ------------------------------------------------------------------------
// Every tab group a Claude session reported (an authenticated inventory observation) is remembered on its paired
// browser's record, independent of whether that session is still registered, still has an inventory, or is still
// alive: a window that holds such a group is Claude's. Chrome titles, colours and URLs never establish ownership.
// The ledger is scoped to one Chrome session: a hello that carries a different browserSession (a genuinely new Chrome
// run, where numeric group ids are reused) empties it. An extension reload keeps the same session and keeps it.
// There is deliberately NO count ceiling: dropping the oldest group would make a still-open Claude window look like a
// user's window to the recovery sweep. Memory grows with the distinct groups one Chrome session has reported (a few
// dozen bytes each), and a genuine new Chrome session or a revocation empties it (see below).
const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;

function recordOwned(draft, b, parsed, now) {
  const br = draft.browsers[b.browserId];
  if (!br || br.revoked || !Number.isSafeInteger(parsed.groupId) || parsed.groupId < 0) return;
  const owned = br.owned && typeof br.owned === 'object' ? br.owned : (br.owned = {});
  const ids = parsed.tabs.map(t => t.tabId).sort((x, y) => x - y);
  const rep = ids.includes(parsed.selectedTabId) ? parsed.selectedTabId : ids[0];
  owned[parsed.groupId] = { groupId: parsed.groupId, tabId: Number.isSafeInteger(rep) ? rep : -1, at: now, incarnation: b.incarnation, conversationId: b.conversationId };
}

// Ledger plus trustworthy evidence older sidecars already hold (inventories, controlled refs, group history), all of it
// written by authenticated reports of THIS browser and no older than its last session reset. Pure; sorted by group id.
function ownedGroups(draft, br) {
  const since = Number(br.ownedSince) || 0;
  const out = new Map();
  const add = (groupId, tabId, at) => { if (Number.isSafeInteger(groupId) && groupId >= 0 && !out.has(groupId)) out.set(groupId, { groupId, tabId: Number.isSafeInteger(tabId) && tabId >= 0 ? tabId : -1, at }); };
  for (const g of Object.values(br.owned || {})) if (g && g.at >= since) add(g.groupId, g.tabId, g.at);
  for (const b of Object.values(draft.bindings || {})) {
    if (b.browserId !== br.id) continue;
    const inv = b.inventory;
    if (inv && inv.observedAt > 0 && inv.observedAt >= since && Array.isArray(inv.tabs) && inv.tabs.length) {
      const tab = inv.tabs.find(t => t.tabId === inv.selectedTabId) || inv.tabs.slice().sort((x, y) => x.tabId - y.tabId)[0];
      add(inv.groupId, tab.tabId, inv.observedAt);
    }
  }
  for (const r of Object.values(draft.refs || {})) if (r.kind === 'controlled' && r.browserId === br.id && r.confirmedAt >= since) add(r.groupId, r.tabId, r.confirmedAt);
  if (!since) for (const b of Object.values(draft.bindings || {})) if (b.browserId === br.id && Array.isArray(b.groupHistory)) for (const gid of b.groupHistory) add(gid, -1, 0);
  return [...out.values()].sort((a, b) => a.groupId - b.groupId);
}

// Writes the derived evidence into the ledger so a later prune of bindings or refs cannot lose it.
function seedOwned(draft, br, now) {
  const owned = br.owned && typeof br.owned === 'object' ? br.owned : (br.owned = {});
  for (const g of ownedGroups(draft, br)) if (!owned[g.groupId]) owned[g.groupId] = { ...g, at: g.at || now };
}

function ensureBinding(draft, binding, now) {
  const key = bindingKey(binding);
  let b = draft.bindings[key];
  if (!b) {
    b = draft.bindings[key] = { key, incarnation: binding.incarnation, conversationId: binding.conversationId, browserId: binding.browserId,
      createdAt: now, updatedAt: now, inventory: null, noGroup: null, groupHistory: [], groupLostAt: null, intent: null,
      formatState: { state: 'unknown', reason: null, at: null }, failure: null, postFailure: null };
  }
  b.updatedAt = now;
  return b;
}

// The paired browser Claude's tabs are attributed to: the only connected bridge if there is exactly one (Claude may be
// driving another computer's Chrome), else the configured one.
function drivingBrowserId(doc, configuredId, now = Date.now()) {
  const live = Object.values(doc.browsers || {}).filter(br => !br.revoked && br.lastSeenAt && now - br.lastSeenAt <= CONNECTED_MS);
  return live.length === 1 ? live[0].id : configuredId;
}

function browserOf(draft, browserId) {
  const br = draft.browsers[browserId];
  return br && !br.revoked ? br : null;
}

const generationOf = (draft, browserId) => { const br = browserOf(draft, browserId); return br ? br.generation : null; };

// ---- registrations: which Claude conversation lives in which tmux pane --------------------------
function registerConversation(draft, { conversationId, incarnation, paneId, socketPath }, now) {
  if (typeof conversationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(conversationId)) throw Object.assign(new Error('invalid conversation id'), { code: 'invalid_conversation' });
  draft.registrations[conversationId] = { conversationId, incarnation, paneId, socketPath, at: now };
}

function registrationFor(draft, conversationId) { return draft.registrations[conversationId] || null; }

// ---- intent ---------------------------------------------------------------------------------------
// Declaring is idempotent: the same unresolved URL returns the same pending intent. While a
// reservation is unresolved, a different URL cannot replace it (the previous effect is ambiguous).
function declareIntent(draft, binding, url, { recovery = false } = {}, now) {
  const t = canonicalTarget(url);
  if (!t.ok) return { ok: false, code: 'invalid_url', message: t.reason };
  // A conversation gets at most ONE browser window and tab group in its lifetime (the one Claude asks for
  // first). `--recover` is still parsed so old instructions fail with an explanation, but it can never
  // arrange a replacement: nothing here, in the gate or in the extension creates or recreates a window.
  if (recovery) return { ok: false, code: 'recovery_unavailable', message: 'a conversation gets one browser window and tab group for its lifetime; Matrix will not create a replacement. Observe with tabs_context_mcp (createIfEmpty:false) and tell the user the group is gone' };
  const b = ensureBinding(draft, binding, now);
  const cur = b.intent;
  if (cur && cur.state === 'declared') {
    const pending = cur.op && OP_UNRESOLVED.has(cur.op.state);
    if (cur.url === t.url) return { ok: true, intent: cur, pending: true, repeated: true };
    if (pending) return { ok: false, code: 'operation_unresolved', message: `an earlier ${cur.op.kind} for ${cur.url} has no confirmed outcome; refresh with tabs_context_mcp (createIfEmpty:false) and do not retry it`, intent: cur };
  }
  const intent = { requestId: newId('req'), url: t.url, requestedAt: now, recovery: false, state: 'declared', op: null, bootstraps: 0 };
  b.intent = intent;
  return { ok: true, intent, pending: false, repeated: false };
}

// ---- observations ---------------------------------------------------------------------------------
function upsertControlledRef(draft, b, tab, groupId, generation, now) {
  const id = `r_${sha256(`${b.key}|${tab.tabId}`).slice(0, 24)}`;
  const prior = draft.refs[id];
  draft.refs[id] = {
    id, kind: 'controlled', incarnation: b.incarnation, conversationId: b.conversationId, browserId: b.browserId,
    tabId: tab.tabId, groupId, generation, url: clip(tab.url, MAX_URL), title: clip(tab.title || '', MAX_TITLE),
    confirmedUrl: clip(tab.url, MAX_URL), confirmedAt: now, requestedUrl: prior ? prior.requestedUrl || null : null,
    status: 'observed', reason: null, hidden: prior ? prior.hidden && prior.confirmedUrl === tab.url : false,
    createdAt: prior ? prior.createdAt : now, updatedAt: now,
  };
}

function setBindingRefs(draft, b, status, reason, now) {
  for (const r of Object.values(draft.refs)) {
    if (r.kind === 'controlled' && r.incarnation === b.incarnation && r.conversationId === b.conversationId && r.browserId === b.browserId && r.status !== status) {
      r.status = status; r.reason = reason; r.updatedAt = now;
    }
  }
}

function resolveOp(intent, op, state, now, extra = {}) {
  op.state = state; op.resolvedAt = now; Object.assign(op, extra);
  if (state === 'confirmed' && intent) intent.lastConfirmedAt = now;
}

// parsed = browser-protocol.parseContext() result. Returns { stored, reconciled }.
function applyContext(draft, binding, parsed, now) {
  const b = ensureBinding(draft, binding, now);
  const generation = generationOf(draft, binding.browserId);
  const result = { stored: parsed.state, reconciled: null, groupChanged: false };
  b.provisional = null;     // any real observation (even a failed one) is the authority from here on
  if (parsed.state === 'inventory') {
    const prev = b.inventory;
    if (prev && prev.groupId !== parsed.groupId) { setBindingRefs(draft, b, 'stale', 'group_changed', now); result.groupChanged = true; }
    if (!b.groupHistory.includes(parsed.groupId)) b.groupHistory = [...b.groupHistory, parsed.groupId].slice(-10);
    recordOwned(draft, b, parsed, now);
    b.inventory = { binding: { incarnation: b.incarnation, conversationId: b.conversationId, browserId: b.browserId }, complete: true, observedAt: now,
      generation, groupId: parsed.groupId, selectedTabId: parsed.selectedTabId, tabs: parsed.tabs.map(t => ({ tabId: t.tabId, url: t.url, title: t.title, groupId: parsed.groupId })) };
    b.noGroup = null; b.failure = null; b.groupLostAt = null;
    b.formatState = { state: 'ok', reason: null, at: now };
    const ids = new Set(parsed.tabs.map(t => t.tabId));
    for (const t of parsed.tabs) upsertControlledRef(draft, b, t, parsed.groupId, generation, now);
    for (const r of Object.values(draft.refs)) {
      if (r.kind === 'controlled' && r.incarnation === b.incarnation && r.conversationId === b.conversationId && r.browserId === b.browserId && !ids.has(r.tabId) && r.status === 'observed') { r.status = 'stale'; r.reason = 'tab_gone'; r.updatedAt = now; }
    }
    const intent = b.intent;
    const op = intent && intent.op;
    if (op && op.state === 'reserved') {
      if (op.kind === 'bootstrap') { resolveOp(intent, op, 'confirmed', now, { tabId: parsed.tabs[0] ? parsed.tabs[0].tabId : null }); result.reconciled = 'bootstrap_confirmed'; }
      else if (op.kind === 'create') {
        const fresh = parsed.tabs.find(t => !op.beforeTabIds.includes(t.tabId));
        if (fresh) { resolveOp(intent, op, 'confirmed', now, { tabId: fresh.tabId }); result.reconciled = 'create_confirmed'; }
      } else if (op.kind === 'navigate') {
        const tab = parsed.tabs.find(t => t.tabId === op.tabId);
        if (!tab) { resolveOp(intent, op, 'failed', now, { error: 'tab_closed' }); result.reconciled = 'navigate_tab_gone'; }
        else if (href(tab.url) === op.url) { resolveOp(intent, op, 'confirmed', now); result.reconciled = 'navigate_confirmed'; }
        // A redirect (sign-in pages, trailing paths) lands on another address: the navigate still
        // happened. It used to stay reserved forever and refuse every later request (F-095).
        else { resolveOp(intent, op, 'confirmed', now, { landedUrl: href(tab.url) }); result.reconciled = 'navigate_redirected'; }
      }
    }
    if (intent && intent.state === 'declared' && !(intent.op && intent.op.state === 'reserved') && parsed.tabs.some(t => href(t.url) === intent.url)) intent.state = 'satisfied';
  } else if (parsed.state === 'no_group') {
    // With no group there is no tab a pending navigate/create could still land in (F-095), and a
    // bootstrap that had made its window would show that group here, so it did not (session 48).
    const op = b.intent && b.intent.op;
    if (op && op.state === 'reserved') {
      resolveOp(b.intent, op, 'failed', now, { error: 'group_gone' }); result.reconciled = `${op.kind}_group_gone`;
      // No window appeared, so this attempt does not use up the one bootstrap the request allows, nor the
      // conversation's lifetime one. Only a fresh observation that shows NO group proves that; an
      // unresolved or ambiguous bootstrap stays counted.
      if (op.kind === 'bootstrap' && b.intent.bootstraps > 0) b.intent.bootstraps -= 1;
      if (op.kind === 'bootstrap' && b.lifetimeBootstraps > 0 && !b.groupHistory.length) b.lifetimeBootstraps -= 1;
    }
    if (b.inventory) { b.groupLostAt = now; setBindingRefs(draft, b, 'disconnected', 'group_lost', now); result.groupChanged = true; }
    b.inventory = null;
    b.noGroup = { observedAt: now, reason: parsed.reason, generation };
    b.failure = null;
    b.formatState = { state: 'ok', reason: null, at: now };
  } else if (parsed.state === 'unsupported') {
    b.inventory = null; b.noGroup = null;
    b.formatState = { state: 'unsupported', reason: parsed.reason, at: now };
    b.failure = { code: 'unsupported_format', at: now, reason: parsed.reason };
  } else {
    b.inventory = null; b.noGroup = null;
    b.failure = { code: 'context_failed', at: now, reason: clip(String(parsed.reason || ''), 200) };
  }
  return result;
}

// A failed or unparseable create/navigate result: the reservation is resolved as failed.
// meta.toolUseId correlates the failure with its reservation; a result that belongs to an older call
// while a newer operation is reserved is ignored before it touches anything.
function staleResult(op, kind, meta) {
  if (!op || op.state !== 'reserved') return false;
  if (op.kind !== kind) return true;
  if (!op.toolUseId) return false;
  const id = meta && typeof meta.toolUseId === 'string' ? meta.toolUseId : null;
  return id !== op.toolUseId;
}

function failOp(draft, binding, kind, error, now, meta) {
  const b = ensureBinding(draft, binding, now);
  const op = b.intent && b.intent.op;
  if (staleResult(op, kind, meta)) return;
  if (op && op.state === 'reserved' && op.kind === kind) resolveOp(b.intent, op, 'failed', now, { error: clip(String(error || 'failed'), 200) });
  b.inventory = null; b.noGroup = null;     // never treat the pre-failure picture as current
  b.provisional = null;
  b.failure = { code: `${kind}_failed`, at: now, reason: clip(String(error || ''), 200) };
}

// A successful create/navigate result: still not authoritative until a fresh context reconciles it.
// meta.toolUseId correlates a result with the reservation that permitted it. A create acknowledgement
// proves only that THIS tab id now exists in the conversation's group, so (and only when everything
// below matches) it grants a narrow, provisional right to navigate that one tab: it does not refresh
// the tab list, mark the URL loaded, or make any other tab owned.
function noteMutationResult(draft, binding, kind, hint, now, meta) {
  const b = ensureBinding(draft, binding, now);
  const op = b.intent && b.intent.op;
  const prior = b.inventory;
  if (staleResult(op, kind, meta)) return;     // an old call's result must not poison the current reservation or inventory
  if (op && op.state === 'reserved' && op.kind === kind) {
    const repeat = op.resultAt !== undefined;
    op.resultAt = now; if (Number.isInteger(hint)) op.reportedTabId = hint;
    if (kind === 'create') {
      if (repeat) { if (b.provisional && b.provisional.tabId !== hint) b.provisional = null; }    // a conflicting duplicate voids the grant
      else if (createEvidenceValid(draft, b, op, prior, hint, meta)) {
        b.provisional = { tabId: hint, groupId: op.groupId, generation: op.generation, toolUseId: op.toolUseId, grantedAt: now,
          binding: { incarnation: b.incarnation, conversationId: b.conversationId, browserId: b.browserId } };
      }
    }
  }
  b.inventory = null; b.noGroup = null;    // mandatory fresh context after any mutation
}

function createEvidenceValid(draft, b, op, prior, hint, meta) {
  const toolUseId = meta && typeof meta.toolUseId === 'string' && meta.toolUseId ? meta.toolUseId : null;
  if (!toolUseId || !op.toolUseId || op.toolUseId !== toolUseId) return false;            // late, foreign or uncorrelated
  if (!Number.isInteger(hint) || hint < 0) return false;
  if (!Array.isArray(op.beforeTabIds) || op.beforeTabIds.includes(hint)) return false;    // not a NEW tab
  const gen = generationOf(draft, b.browserId);
  if (gen === null || op.generation !== gen) return false;                                 // revoked, or another connection
  if (!prior || prior.groupId !== op.groupId || prior.generation !== gen) return false;    // the group changed or the picture was invalidated
  if (!sameBinding(prior.binding, b)) return false;
  for (const r of Object.values(draft.refs)) {
    if (r.kind === 'controlled' && r.tabId === hint && sameBinding(r, b) && r.groupId !== op.groupId && r.status === 'observed') return false;   // contradicts what we observed
  }
  return true;
}

// The narrow evidence for `tabId`, or null: still the same binding, group and browser generation, and the create that
// produced it is still the unresolved operation.
function createdTabFor(draft, b, tabId) {
  const p = b.provisional; const op = b.intent && b.intent.op;
  if (!p || p.tabId !== tabId || !op || op.state !== 'reserved' || op.kind !== 'create' || op.toolUseId !== p.toolUseId || op.groupId !== p.groupId) return null;
  const gen = generationOf(draft, b.browserId);
  if (gen === null || gen !== p.generation) return null;
  return p;
}

// The session closed one of its own tabs (tabs_close_mcp succeeded). Closing the last one makes
// Chrome remove the group and its window. The group is remembered as closed, but that does NOT earn the
// conversation another window: its one lifetime group has been used (the gate counts closedGroups too).
function noteClosed(draft, binding, closed, now) {
  const b = ensureBinding(draft, binding, now);
  if (!closed) return { recorded: false };
  // A tab this session just created has no observed reference or inventory entry yet. Its provenance is the
  // validated provisional grant (before the immediate navigate) or the navigate reservation it was consumed into.
  const curOp = b.intent && b.intent.op;
  let createdGroup = null;
  if (b.provisional && b.provisional.tabId === closed.tabId && sameBinding(b.provisional.binding, b)
      && b.provisional.generation === generationOf(draft, b.browserId)) createdGroup = b.provisional.groupId;
  else if (curOp && curOp.state === 'reserved' && curOp.kind === 'navigate' && curOp.createdBy && curOp.tabId === closed.tabId) createdGroup = curOp.groupId;
  if (b.provisional && (b.provisional.tabId === closed.tabId || closed.groupEmptied)) b.provisional = null;
  let groupId = null;
  if (b.inventory && b.inventory.tabs.some(t => t.tabId === closed.tabId)) {
    groupId = b.inventory.groupId;
    b.inventory = { ...b.inventory, tabs: b.inventory.tabs.filter(t => t.tabId !== closed.tabId), observedAt: 0 };
  } else {
    // No current tab list (a navigate or create clears it until the next refresh): this session's own
    // record of the tab still says which group it was in.
    const own = Object.values(draft.refs).find(r => r.kind === 'controlled' && r.tabId === closed.tabId && sameBinding(r, b));
    if (own) groupId = own.groupId;
    else if (createdGroup !== null) groupId = createdGroup;
    else return { recorded: false };
  }
  for (const r of Object.values(draft.refs)) {
    if (r.kind === 'controlled' && r.tabId === closed.tabId && sameBinding(r, b)) { r.status = 'stale'; r.reason = 'closed_by_session'; r.updatedAt = now; }
  }
  const op = b.intent && b.intent.op;
  if (op && op.state === 'reserved' && (op.tabId === closed.tabId || createdGroup !== null || closed.groupEmptied)) resolveOp(b.intent, op, 'failed', now, { error: 'tab_closed' });
  if (closed.groupEmptied && groupId !== null) {
    b.closedGroups = [...(b.closedGroups || []).filter(g => g !== groupId), groupId].slice(-20);
    b.inventory = null; b.groupLostAt = null;
  }
  return { recorded: true, groupEmptied: !!closed.groupEmptied };
}

function notePostFailure(draft, binding, code, now) { ensureBinding(draft, binding, now).postFailure = { code, at: now }; }

// ---- external references --------------------------------------------------------------------------
function upsertExternalRef(draft, { incarnation, url }, now) {
  const t = canonicalTarget(url);
  if (!t.ok) return null;
  const id = `x_${sha256(`${incarnation}|${t.url}`).slice(0, 24)}`;
  const prior = draft.refs[id];
  draft.refs[id] = { id, kind: 'external', incarnation, conversationId: null, browserId: null, tabId: null, groupId: null, generation: null,
    url: t.url, title: '', confirmedUrl: null, confirmedAt: null, requestedUrl: t.url, status: 'external', reason: 'not_controlled', hidden: false,
    createdAt: prior ? prior.createdAt : now, updatedAt: now };
  return draft.refs[id];
}

function referencesFor(draft, incarnation, now) {
  const out = [];
  for (const r of Object.values(draft.refs)) {
    if (r.incarnation !== incarnation || r.hidden) continue;
    let status = r.status; let reason = r.reason;
    let device = null; let connected = null; let freshness = null; let liveAt = null;
    if (r.kind === 'controlled' || r.kind === 'opened') {
      const br = draft.browsers[r.browserId];
      device = br ? { label: br.label, device: br.device } : null;
      if (!br || br.revoked) { status = 'disconnected'; reason = 'browser_unpaired'; freshness = 'unknown'; }
      else {
        connected = !!br.lastSeenAt && now - br.lastSeenAt <= CONNECTED_MS;
        if (br.generation !== r.generation && status === 'observed') { status = 'stale'; reason = 'browser_reconnected'; }
        // Freshness: 'live' only when this browser's bridge speaks the inventory protocol AND reconciled this binding
        // recently. A legacy bridge, or a stalled/unavailable reconcile, is never labelled live.
        const live = r.kind === 'controlled' ? (draft.bindings[bindingKey(r)] || {}).live : (draft.opened[r.opId] || {}).live;
        const capable = Array.isArray(br.capabilities) && br.capabilities.includes(INVENTORY_CAP);
        if (!capable) freshness = 'unknown';
        else if (!live) freshness = 'unknown';
        else if (live.state === 'unavailable') { freshness = 'unavailable'; liveAt = live.at; }
        else if (connected && now - live.at <= LIVE_FRESH_MS) { freshness = 'live'; liveAt = live.at; }
        else { freshness = 'stale'; liveAt = live.at; }
        // A tab that is not currently confirmed by a live reconcile is not actionable as "observed".
        if (status === 'observed' && (freshness === 'stale' || freshness === 'unavailable') && capable) { status = 'stale'; reason = freshness === 'stale' ? 'not_reconciled' : 'inventory_unavailable'; }
      }
    }
    out.push({ id: r.id, kind: r.kind, status, reason, url: r.url, title: r.title, requestedUrl: r.requestedUrl, confirmedUrl: r.confirmedUrl,
      confirmedAt: r.confirmedAt, tabId: r.tabId, conversationId: r.conversationId, device, bridgeConnected: connected, freshness, liveAt, updatedAt: r.updatedAt });
  }
  const rank = k => (k === 'controlled' ? 0 : k === 'opened' ? 1 : 2);
  return out.sort((a, b) => (a.kind === b.kind ? (a.tabId || 0) - (b.tabId || 0) : rank(a.kind) - rank(b.kind)));
}

// ---- bridge pairing and focus commands --------------------------------------------------------------
function createBrowser(draft, { label, device, origin }, now) {
  const id = crypto.randomBytes(6).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');
  draft.browsers[id] = { id, label: clip(String(label || 'browser'), 80), device: clip(String(device || ''), 80), origin: String(origin), tokenHash: sha256(secret),
    createdAt: now, revoked: false, bootId: null, generation: 1, connectedAt: null, lastSeenAt: null };
  return { id, token: `mvb_${id}_${secret}` };
}

function revokeBrowser(draft, browserId, now) {
  const br = draft.browsers[browserId];
  if (!br) return false;
  br.revoked = true; br.revokedAt = now; br.tokenHash = null; br.owned = {};
  for (const bd of Object.values(draft.bindings)) if (bd.browserId === browserId) bd.provisional = null;
  for (const c of Object.values(draft.commands)) if (c.browserId === browserId && ['queued', 'delivered'].includes(c.state)) { c.state = 'failed'; c.result = { reason: 'unpaired' }; }
  for (const o of Object.values(draft.opened || {})) if (o.browserId === browserId && ['queued', 'delivered'].includes(o.state)) { o.state = 'failed'; o.error = 'unpaired'; }
  for (const r of Object.values(draft.refs)) if (r.browserId === browserId && (r.kind === 'controlled' || r.kind === 'opened')) { r.status = 'disconnected'; r.reason = 'browser_unpaired'; r.updatedAt = now; }
  for (const sf of Object.values(draft.surfaces || {})) if (sf.browserId === browserId) { sf.browserId = null; sf.boundGeneration = null; sf.applied = { selectionKey: null, tucked: [] }; }
  return true;
}

const TOKEN_RE = /^mvb_([0-9a-f]{12})_([0-9a-f]{64})$/;
function authBridge(draft, header) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const m = TOKEN_RE.exec(header.slice(7).trim());
  if (!m) return null;
  const br = draft.browsers[m[1]];
  if (!br || br.revoked || !br.tokenHash) return null;
  const a = Buffer.from(sha256(m[2])); const c = Buffer.from(br.tokenHash);
  return a.length === c.length && crypto.timingSafeEqual(a, c) ? br : null;
}

// hello: a new bootId (browser restart / reinstall) starts a new connection generation.
function bridgeHello(draft, browserId, { bootId, protocol, capabilities, browserSession }, now) {
  const br = draft.browsers[browserId];
  if (typeof bootId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(bootId)) return { ok: false, code: 'invalid_boot_id' };
  // Generation 1 is the pairing itself: the FIRST hello adopts it (what was observed before the bridge
  // first connected stays valid, the user paired this exact profile). Any later new bootId means the
  // browser restarted or the extension was reinstalled, so tab IDs from before are void.
  if (br.bootId === null) { br.bootId = bootId; br.connectedAt = now; }
  else if (br.bootId !== bootId) {
    br.bootId = bootId; br.generation += 1; br.connectedAt = now;
    for (const bd of Object.values(draft.bindings)) if (bd.browserId === browserId) bd.provisional = null;   // tab ids from before are void
  }
  // A different browserSession is a genuinely new Chrome run (group ids restart), not an extension reload or a
  // reconnect: what was reported before it must not own anything in it.
  if (typeof browserSession === 'string' && SESSION_RE.test(browserSession)) {
    if (br.session && br.session !== browserSession) { br.owned = {}; br.openedGroups = {}; br.ownedSince = now; }
    br.session = browserSession;
  }
  br.lastSeenAt = now; br.protocol = clip(String(protocol || ''), 20);
  // Only capabilities this server knows are recorded; a bridge that sends none is a legacy (focus-only) bridge.
  br.capabilities = Array.isArray(capabilities) ? capabilities.filter(c => c === 'placement/1' || c === INVENTORY_CAP || c === OPEN_CAP || c === SW.CAPABILITY).slice(0, 6) : [];
  // A new hello is a new connection: requests issued to the previous one can never be answered into this one.
  br.invReqs = {};
  return { ok: true, generation: br.generation };
}

const macOf = (tokenHash, c) => crypto.createHmac('sha256', tokenHash).update(`${c.id}|${c.browserId}|${c.generation}|${c.tabId}|${c.groupId}|${c.expectedUrl}|${c.expiresAt}`).digest('hex');

function createFocusCommand(draft, { incarnation, referenceId }, now) {
  const r = draft.refs[referenceId];
  const no = (code, message) => ({ ok: false, code, message });
  if (!r || r.hidden || r.incarnation !== incarnation) return no('reference_not_found', 'no such browser reference for this session');
  if (r.kind !== 'controlled') return no('not_controlled', 'this page is an external reference; no controlled tab exists to show');
  const br = browserOf(draft, r.browserId);
  if (!br) return no('browser_unpaired', 'the browser that controls this tab is no longer paired; re-pair it with matrix-browser pair-browser');
  const device = br.device ? `${br.label} on ${br.device}` : br.label;
  // A new Chrome run reuses numeric tab/group ids: only a group this browser's CURRENT run reported (the ownership ledger,
  // emptied by a new browserSession) may be acted on. An extension reload keeps the run, so it keeps the ledger.
  if (!ownedGroups(draft, br).some(g => g.groupId === r.groupId)) return no('stale_reference', 'this tab group has not been reported by the current browser run; ask Claude to refresh its tabs, then retry');
  if (r.status !== 'observed') return no('stale_reference', `this reference is ${r.status} (${r.reason || 'unknown'}); ask Claude to refresh its tabs, then retry`);
  // Claude's last tab list is not required to still contain the page: pages change address as they
  // are used, and a slow recording could leave the list empty. The paired bridge checks the live tab
  // (it still exists and is still in this controlled group) before anything is shown.
  if (!br.lastSeenAt || now - br.lastSeenAt > CONNECTED_MS) return no('browser_disconnected', `the paired browser (${device}) is not connected right now; open it and check the Matrix focus bridge, then retry`);
  const c = { id: newId('cmd'), browserId: br.id, generation: br.generation, referenceId: r.id, incarnation, conversationId: r.conversationId, tabId: r.tabId, groupId: r.groupId,
    expectedUrl: r.confirmedUrl, createdAt: now, expiresAt: now + COMMAND_TTL_MS, state: 'queued', result: null };
  draft.commands[c.id] = c;
  return { ok: true, command: c, device };
}

function takeCommands(draft, browserId, now) {
  const br = draft.browsers[browserId];
  const out = [];
  for (const c of Object.values(draft.commands)) {
    if (c.browserId !== browserId) continue;
    if (c.state === 'queued' && c.expiresAt <= now) { c.state = 'failed'; c.result = { reason: 'expired' }; continue; }
    if (c.state === 'queued' && c.generation === br.generation && out.length < 5) {
      c.state = 'delivered'; c.deliveredAt = now;
      // Placement commands are signed over their canonical form; the legacy envelope below is unchanged.
      if (c.kind === 'placement') { out.push({ ...c.wire, mac: placementMac(br.tokenHash, c.wire) }); continue; }
      if (c.kind === 'session') { const w = SW.wire(c); out.push({ ...w, mac: SW.sessionMac(br.tokenHash, w) }); continue; }
      if (c.kind === 'open') { const op = draft.opened[c.opId]; if (op && op.state === 'queued') op.state = 'delivered'; const o = openWire(c); out.push({ ...o, mac: openMac(br.tokenHash, o) }); continue; }
      out.push({ id: c.id, browserId: c.browserId, generation: c.generation, tabId: c.tabId, groupId: c.groupId, expectedUrl: c.expectedUrl, expiresAt: c.expiresAt, mac: macOf(br.tokenHash, c) });
    }
  }
  return out;
}

function completeCommand(draft, browserId, commandId, result, now) {
  const c = draft.commands[commandId];
  if (!c || c.browserId !== browserId || c.state !== 'delivered') return { ok: false, code: 'unknown_command' };
  if (c.kind === 'placement') return { ok: true, command: c, placement: P.completePlacement(draft, c, result, now) };
  if (c.kind === 'open') return { ok: true, command: c, open: completeOpen(draft, c, result, now) };
  if (c.kind === 'session') return { ok: true, command: SW.complete(draft, c, result, now) };
  const ok = result && result.ok === true;
  c.state = ok ? 'done' : 'failed'; c.completedAt = now;
  c.result = { ok, reason: clip(String(result && result.reason || ''), 80), message: clip(String(result && result.message || ''), 200) };
  if (!ok && ['group_changed', 'url_changed', 'tab_missing', 'generation_mismatch'].includes(c.result.reason)) {
    const r = draft.refs[c.referenceId];
    if (r) { r.status = 'stale'; r.reason = c.result.reason; r.updatedAt = now; }
  }
  return { ok: true, command: c };
}


// ---- live inventory (additive protocol: inventory/1) -----------------------------------------------------
// Hook observations remain the ROOT of ownership (br.owned). The bridge is asked, in a signed request that rides on a
// poll answer, to read the CURRENT contents of groups that ledger already owns and to report them back. A report can
// only update groups named in an unexpired request issued to that browser connection; it never adds a group.
const invMac = (tokenHash, r) => crypto.createHmac('sha256', tokenHash).update(`inv|${r.browserId}|${r.generation}|${r.seq}|${r.expiresAt}|${JSON.stringify(r.groups)}|${JSON.stringify(r.opened)}`).digest('hex');

// -> the signed request to attach to a poll answer, or null (nothing to reconcile / too soon / legacy bridge).
function inventoryRequest(draft, br, now, { minGapMs = 3000 } = {}) {
  if (!br || br.revoked || !Array.isArray(br.capabilities) || !br.capabilities.includes(INVENTORY_CAP)) return null;
  const last = br.invLast || 0;
  if (now - last < minGapMs) return null;                      // capped cadence: one reconcile per window
  const since = Number(br.ownedSince) || 0;
  const groups = [];
  for (const g of Object.values(br.owned || {}).sort((a, b) => (b.at || 0) - (a.at || 0))) {
    if (!g || !(g.at >= since) || !Number.isSafeInteger(g.groupId) || g.groupId < 0 || !g.incarnation || !g.conversationId) continue;
    const regn = draft.registrations[g.conversationId];
    if (!regn || regn.incarnation !== g.incarnation) continue;
    const b = draft.bindings[bindingKey({ incarnation: g.incarnation, conversationId: g.conversationId, browserId: br.id })];
    // Only the binding's CURRENT group is reconciled (an older group of the same conversation stays history).
    if (!b || (b.inventory ? b.inventory.groupId !== g.groupId : (b.groupHistory || [])[(b.groupHistory || []).length - 1] !== g.groupId)) continue;
    groups.push({ groupId: g.groupId, incarnation: g.incarnation, conversationId: g.conversationId });
    if (groups.length >= INV_GROUPS_MAX) break;
  }
  const opened = Object.values(draft.opened || {}).filter(o => o.browserId === br.id && o.generation === br.generation && o.state === 'created' && Number.isInteger(o.tabId) && !o.closedAt)
    .sort((a, b) => a.createdAt - b.createdAt).slice(0, INV_GROUPS_MAX).map(o => ({ opId: o.id, tabId: o.tabId }));
  if (!groups.length && !opened.length) return null;
  br.invSeq = (Number(br.invSeq) || 0) + 1; br.invLast = now;
  const req = { browserId: br.id, generation: br.generation, seq: br.invSeq, expiresAt: now + INV_TTL_MS, groups, opened };
  br.invReqs = br.invReqs && typeof br.invReqs === 'object' ? br.invReqs : {};
  br.invReqs[req.seq] = { groups: groups.map(g => g.groupId), opened: opened.map(o => `${o.opId}|${o.tabId}`), expiresAt: req.expiresAt };
  for (const k of Object.keys(br.invReqs)) if (Number(k) <= req.seq - 4) delete br.invReqs[k];
  return { ...req, mac: invMac(br.tokenHash, req) };
}

// Refreshes the controlled references of ONE already-owned group from a live Chrome read: reported tabs are observed
// (url/title current), tabs of that group that are no longer reported are stale (tab_gone). Never creates ownership of a
// group and never touches b.inventory / b.intent / b.provisional.
function applyLiveRefs(draft, b, groupId, tabs, now) {
  const generation = generationOf(draft, b.browserId);
  const ids = new Set(tabs.map(t => t.tabId));
  for (const t of tabs) upsertControlledRef(draft, b, t, groupId, generation, now);
  for (const r of Object.values(draft.refs)) {
    if (r.kind === 'controlled' && r.incarnation === b.incarnation && r.conversationId === b.conversationId && r.browserId === b.browserId && r.groupId === groupId && !ids.has(r.tabId) && r.status === 'observed') { r.status = 'stale'; r.reason = 'tab_gone'; r.updatedAt = now; }
  }
}

const clipStr = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
// Strict validation first (no side effect on any failure), then apply. -> { ok, applied, ... }
function applyInventory(draft, browserId, body, now) {
  const no = (code, message, status = 422) => ({ ok: false, code, message, status });
  const br = browserOf(draft, browserId);
  if (!br) return no('unauthenticated', 'this browser is not paired', 401);
  if (!body || typeof body !== 'object' || !Number.isInteger(body.seq) || !Number.isInteger(body.generation)) return no('invalid_inventory', 'seq and generation are required');
  if (body.generation !== br.generation) return no('generation_mismatch', 'say hello again', 409);
  if (!Array.isArray(body.groups) || body.groups.length > INV_GROUPS_MAX || (body.opened !== undefined && (!Array.isArray(body.opened) || body.opened.length > INV_GROUPS_MAX))) return no('inventory_too_large', `at most ${INV_GROUPS_MAX} groups and ${INV_GROUPS_MAX} opened tabs per report`);
  const req = (br.invReqs || {})[body.seq];
  if (!req || req.expiresAt <= now) return { ok: true, applied: false, reason: 'stale_request' };
  if (body.seq <= (Number(br.invApplied) || 0)) return { ok: true, applied: false, reason: 'out_of_order' };
  const groups = [];
  for (const g of body.groups) {
    if (!g || typeof g !== 'object' || !Number.isSafeInteger(g.groupId) || !req.groups.includes(g.groupId)) return no('forged_group', 'a group that was not requested cannot be reported');
    if (groups.some(x => x.groupId === g.groupId)) return no('duplicate_group', 'a group may be reported once');
    if (g.state === 'unavailable') { groups.push({ groupId: g.groupId, state: 'unavailable', reason: clipStr(g.reason, 80) }); continue; }
    if (g.state !== 'tabs' || !Array.isArray(g.tabs) || g.tabs.length > INV_TABS_MAX) return no('inventory_too_large', `a group reports at most ${INV_TABS_MAX} tabs`);
    const seen = new Set(); const tabs = [];
    for (const t of g.tabs) {
      if (!t || !Number.isSafeInteger(t.tabId) || t.tabId < 0 || typeof t.url !== 'string' || seen.has(t.tabId)) return no('invalid_inventory', 'malformed tab');
      seen.add(t.tabId); tabs.push({ tabId: t.tabId, url: clip(t.url, MAX_URL), title: clip(typeof t.title === 'string' ? t.title : '', MAX_TITLE) });
    }
    groups.push({ groupId: g.groupId, state: 'tabs', tabs });
  }
  const opened = [];
  for (const o of body.opened || []) {
    if (!o || typeof o.opId !== 'string' || !Number.isSafeInteger(o.tabId) || !req.opened.includes(`${o.opId}|${o.tabId}`)) return no('forged_tab', 'a tab that was not requested cannot be reported');
    if (o.state === 'tab' && typeof o.url === 'string') opened.push({ opId: o.opId, state: 'tab', url: clip(o.url, MAX_URL), title: clip(typeof o.title === 'string' ? o.title : '', MAX_TITLE) });
    else if (o.state === 'gone' || o.state === 'unavailable') opened.push({ opId: o.opId, state: o.state });
    else return no('invalid_inventory', 'malformed opened tab');
  }
  br.invApplied = body.seq;
  const result = { ok: true, applied: true, groups: 0, ignored: 0, cleared: 0 };
  for (const g of groups) {
    const owned = (br.owned || {})[g.groupId];
    const regn = owned && draft.registrations[owned.conversationId];
    if (!owned || !(owned.at >= (Number(br.ownedSince) || 0)) || !regn || regn.incarnation !== owned.incarnation) { result.ignored += 1; continue; }
    const binding = { incarnation: owned.incarnation, conversationId: owned.conversationId, browserId };
    const b = draft.bindings[bindingKey(binding)];
    const current = b && (b.inventory ? b.inventory.groupId === g.groupId : (b.groupHistory || [])[(b.groupHistory || []).length - 1] === g.groupId);
    if (!current) { result.ignored += 1; continue; }
    if (g.state === 'unavailable') { b.live = { at: now, seq: body.seq, state: 'unavailable', reason: g.reason }; result.groups += 1; continue; }     // a failed read is NOT an empty inventory
    if (g.tabs.length === 0) {
      // A successful read that finds the group gone: the explicit empty inventory (last tab / group closed in Chrome).
      // Keep what the group showed: `/clear` closes a conversation's tabs (measured 2026-12-03), and the session's next
      // conversation re-opens them (session-window.js maybeAdopt -> reopen).
      if (b.inventory && Array.isArray(b.inventory.tabs)) b.lastTabs = { groupId: g.groupId, at: now, urls: b.inventory.tabs.map(t => t && t.url).filter(u => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 20) };
      if (b.inventory || !b.noGroup) { applyContext(draft, binding, { state: 'no_group', reason: 'group_gone' }, now); result.cleared += 1; }
      setBindingRefs(draft, b, 'disconnected', 'group_lost', now);
      b.live = { at: now, seq: body.seq, state: 'ok' }; result.groups += 1; continue;
    }
    // Live data refreshes the REFERENCES (what the companion shows) and the freshness marker. It deliberately does not
    // replace the inventory, operation reservations or provisional grants that the Claude tool gate decides on: those stay
    // driven by Claude's own hook observations, so a reconcile can never change what Claude is allowed to do next.
    applyLiveRefs(draft, b, g.groupId, g.tabs, now);
    b.live = { at: now, seq: body.seq, state: 'ok' };
    result.groups += 1;
  }
  for (const o of opened) {
    const op = (draft.opened || {})[o.opId];
    if (!op || op.browserId !== browserId || op.generation !== br.generation) continue;
    if (o.state === 'unavailable') { op.live = { at: now, state: 'unavailable' }; continue; }
    op.live = { at: now, state: 'ok' };
    const ref = draft.refs[op.refId];
    if (o.state === 'gone') { op.closedAt = now; if (ref) { ref.status = 'stale'; ref.reason = 'tab_closed'; ref.updatedAt = now; } continue; }
    if (ref) { ref.url = o.url; ref.confirmedUrl = o.url; ref.title = o.title; ref.confirmedAt = now; ref.status = 'observed'; ref.reason = null; ref.updatedAt = now; }
  }
  br.lastInventoryAt = now;
  return result;
}

// ---- tabs opened from the companion (open/1) ---------------------------------------------------------------
const openWire = c => ({ kind: 'open', id: c.id, browserId: c.browserId, generation: c.generation, opId: c.opId, incarnation: c.incarnation, url: c.url, expiresAt: c.expiresAt });
const openMac = (tokenHash, w) => crypto.createHmac('sha256', tokenHash).update(`open|${w.id}|${w.browserId}|${w.generation}|${w.opId}|${w.incarnation}|${w.url}|${w.expiresAt}`).digest('hex');

// The paired browser that can track a tab for this session: connected, inventory+open capable, and holding a group this
// session owns. Never any other browser.
function browserForOpen(draft, incarnation, now) {
  const cands = Object.values(draft.browsers).filter(br => !br.revoked && Array.isArray(br.capabilities) && br.capabilities.includes(OPEN_CAP) && br.capabilities.includes(INVENTORY_CAP)
    && !!br.lastSeenAt && now - br.lastSeenAt <= CONNECTED_MS
    && Object.values(draft.refs).some(r => r.kind === 'controlled' && r.browserId === br.id && r.incarnation === incarnation));
  return cands.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))[0] || null;
}

// Idempotent per (incarnation, key) and per (incarnation, url) while an earlier request is unresolved or its tab is open.
function requestOpen(draft, { incarnation, url, key }, now) {
  const t = canonicalTarget(url);
  if (!t.ok) return { ok: false, code: 'invalid_url', message: t.reason, status: 422 };
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(key)) return { ok: false, code: 'invalid_key', message: 'an idempotency key is required', status: 422 };
  const same = Object.values(draft.opened).find(o => o.incarnation === incarnation && (o.key === key
    || (o.url === t.url && (['queued', 'delivered', 'unknown'].includes(o.state) || (o.state === 'created' && !o.closedAt)))));
  if (same) return { ok: true, op: same, repeated: true };
  const br = browserForOpen(draft, incarnation, now);
  if (!br) return { ok: false, code: 'tracking_unavailable', message: 'no connected, paired browser bridge can track a tab for this session, so the page was not opened from here', status: 409 };
  const op = { id: newId('opn'), key, incarnation, browserId: br.id, generation: br.generation, url: t.url, state: 'queued', createdAt: now, tabId: null, refId: null, commandId: null };
  const c = { id: newId('cmd'), kind: 'open', browserId: br.id, generation: br.generation, opId: op.id, incarnation, url: t.url, createdAt: now, expiresAt: now + COMMAND_TTL_MS, state: 'queued', result: null };
  op.commandId = c.id;
  draft.opened[op.id] = op; draft.commands[c.id] = c;
  return { ok: true, op, repeated: false };
}

function completeOpen(draft, c, result, now) {
  const op = draft.opened[c.opId];
  const ok = !!result && result.ok === true && Number.isSafeInteger(result.tabId) && result.tabId >= 0;
  c.state = ok ? 'done' : 'failed'; c.completedAt = now;
  c.result = { ok, reason: clip(String(result && result.reason || ''), 80), message: clip(String(result && result.message || ''), 200) };
  if (!op) return null;
  if (!ok) { op.state = 'failed'; op.error = c.result.reason || 'failed'; return op; }
  // Chrome returned the tab id: this exact tab, in THIS browser connection, for THIS session.
  op.state = 'created'; op.tabId = result.tabId; op.createdTabAt = now;
  const refId = `o_${sha256(op.id).slice(0, 24)}`;
  op.refId = refId;
  draft.refs[refId] = { id: refId, kind: 'opened', opId: op.id, incarnation: op.incarnation, conversationId: null, browserId: op.browserId, tabId: op.tabId, groupId: -1, generation: op.generation,
    url: op.url, title: '', confirmedUrl: clip(typeof result.url === 'string' && result.url ? result.url : op.url, MAX_URL), confirmedAt: now, requestedUrl: op.url,
    status: 'observed', reason: null, hidden: false, createdAt: now, updatedAt: now };
  return op;
}

// A delivered open command with no answer: the create may or may not have happened. Never retried automatically.
function expireOpens(draft, now) {
  for (const c of Object.values(draft.commands)) {
    if (c.kind !== 'open' || c.expiresAt > now) continue;
    const op = draft.opened[c.opId];
    if (c.state === 'delivered') { c.state = 'failed'; c.result = { reason: 'unknown_outcome' }; if (op && op.state === 'delivered') op.state = 'unknown'; }
  }
  for (const op of Object.values(draft.opened)) if (op.state === 'queued' && op.createdAt + COMMAND_TTL_MS + 1000 <= now) { op.state = 'failed'; op.error = 'expired'; }
}

function statusSummary(draft, now) {
  const browsers = Object.values(draft.browsers).map(b => ({ id: b.id, label: b.label, device: b.device, revoked: !!b.revoked, generation: b.generation,
    connected: !b.revoked && !!b.lastSeenAt && now - b.lastSeenAt <= CONNECTED_MS, lastSeenAt: b.lastSeenAt }));
  const bindings = Object.values(draft.bindings);
  return { browsers, observedBindings: bindings.filter(b => b.inventory || b.noGroup).length, unsupported: bindings.filter(b => b.formatState.state === 'unsupported').map(b => ({ binding: b.key, reason: b.formatState.reason })),
    refs: Object.keys(draft.refs).length };
}

module.exports = { ownedGroups, seedOwned, ensureBinding, browserOf, generationOf, createdTabFor, registerConversation, registrationFor, declareIntent, applyContext, failOp, noteMutationResult, noteClosed, notePostFailure,
  upsertExternalRef, referencesFor, createBrowser, revokeBrowser, authBridge, bridgeHello, createFocusCommand, takeCommands, completeCommand, macOf, statusSummary, drivingBrowserId,
  setBindingRefs, resolveOp, CONNECTED_MS, COMMAND_TTL_MS, sameBinding,
  browserForOpen, openWire, openMac, inventoryRequest, applyInventory, requestOpen, expireOpens, INVENTORY_CAP, OPEN_CAP, LIVE_FRESH_MS };
