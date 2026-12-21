'use strict';
// Session windows (docs/spec-session-windows.md): a Matrix session (tmux incarnation) owns ONE Chrome window, the
// window that holds its Claude tab groups, whatever conversation (/clear, auto-clear, restart) is driving it now.
//
// Matrix never stores a window id (Chrome reuses them across runs); it stores the session's tab groups, taken only from
// hook evidence the current Chrome run reported (the ownership ledger), and the bridge resolves the window from them.
// Commands (kind 'session', capability session/1) are signed over the canonical form in
// browser/matrix-focus/session-core.js:
//   focus - bring the session's window to the front (revisioned: the newest click wins)
//   adopt - move a new group into the session's existing window; merge superseded conversations' tabs into it
//   open  - open one page as an ordinary tab in the session's window
const crypto = require('crypto');
const os = require('os');
const { newId } = require('./browser-store');

const CAPABILITY = 'session/1';
const CONNECTED_MS = 45000;
const COMMAND_TTL_MS = 20000;

const canonical = c => `session|${c.id}|${c.browserId}|${c.generation}|${c.op}|${c.incarnation}|${JSON.stringify(c.groups)}|${c.primary === undefined ? '' : c.primary}|${JSON.stringify(c.superseded || [])}|${c.revision === undefined ? '' : c.revision}|${JSON.stringify(c.bounds || null)}|${c.url || ''}|${c.gather ? 1 : 0}|${JSON.stringify(c.foreign || [])}|${JSON.stringify(c.reopen || [])}|${JSON.stringify(c.area || null)}|${c.hints || c.label ? `${JSON.stringify([c.hints || [], c.label || ''])}|` : ''}${c.expiresAt}`;
const sessionMac = (tokenHash, w) => crypto.createHmac('sha256', tokenHash).update(canonical(w)).digest('hex');

function ownedSet(br) { return new Set(Object.keys((br && br.owned) || {}).map(Number)); }

// The session's groups in this Chrome run, most recently observed first (the live primary group leads).
function sessionGroups(draft, br, incarnation) {
  const owned = ownedSet(br);
  const bs = Object.values(draft.bindings || {}).filter(b => b.incarnation === incarnation && b.browserId === br.id)
    .sort((a, b) => ((b.inventory && b.inventory.observedAt) || b.updatedAt || 0) - ((a.inventory && a.inventory.observedAt) || a.updatedAt || 0));
  const out = [];
  for (const b of bs) {
    const ids = [...(b.inventory && Number.isInteger(b.inventory.groupId) ? [b.inventory.groupId] : []), ...[...(b.groupHistory || [])].reverse()];
    for (const g of ids) if (owned.has(g) && !out.includes(g)) out.push(g);
  }
  // Windows the bridge itself created to open something for a session that had none.
  for (const g of ((br.openedGroups || {})[incarnation] || [])) if (!out.includes(g)) out.push(g);
  return out.slice(0, 50);
}

// Which computer a request came from: 'local' (this Mac) or the other computer's address. X-Forwarded-For counts only
// when the socket is loopback, i.e. a proxy on this Mac (Tailscale Serve, how a remote bridge connects) added it.
const bare = a => String(a || '').trim().toLowerCase().replace(/^::ffff:/, '').replace(/%.*$/, '');
const isLoop = a => a === '::1' || a.startsWith('127.');
function clientHost(req, interfaces = os.networkInterfaces()) {
  let addr = bare(req && req.socket && req.socket.remoteAddress);
  if (isLoop(addr)) {
    const fwd = bare(String((req.headers && req.headers['x-forwarded-for']) || '').split(',').pop());
    if (!fwd) return 'local';
    addr = fwd;
  }
  const own = Object.values(interfaces).flat().some(i => i && bare(i.address) === addr);
  return !addr || isLoop(addr) || own ? 'local' : addr;
}

// The connected browser that speaks session/1 and holds groups of this session (else any connected session/1 browser).
// With `host`, only a browser on that computer qualifies: a click never moves another computer's windows.
function browserForSession(draft, incarnation, now, host) {
  const live = Object.values(draft.browsers || {}).filter(br => !br.revoked && Array.isArray(br.capabilities) && br.capabilities.includes(CAPABILITY)
    && br.lastSeenAt && now - br.lastSeenAt <= CONNECTED_MS && (host === undefined || (br.host || 'local') === host));
  live.sort((a, b) => sessionGroups(draft, b, incarnation).length - sessionGroups(draft, a, incarnation).length || (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  return live[0] || null;
}

// Tab groups recorded against a paired browser that is not connected: they may really be in `br` (Claude was driving it
// while its bridge was not installed). Safe to offer for focus only: the bridge skips groups it does not have.
function strandedGroups(draft, br, incarnation, now) {
  const away = new Set(Object.values(draft.browsers || {}).filter(o => o.id !== br.id && !(o.lastSeenAt && now - o.lastSeenAt <= CONNECTED_MS)).map(o => o.id));
  return [...new Set(Object.values(draft.bindings || {}).filter(b => b.incarnation === incarnation && away.has(b.browserId) && b.inventory && Number.isInteger(b.inventory.groupId))
    .sort((a, b) => b.inventory.observedAt - a.inventory.observedAt).map(b => b.inventory.groupId))].slice(0, 50);
}

// Every group that may be this session's window in `br`, for finding it (focus and open).
function windowGroups(draft, br, incarnation, now) {
  const own = sessionGroups(draft, br, incarnation);
  return own.length ? own : strandedGroups(draft, br, incarnation, now);
}

// Pages this session was last seen with, newest first: how the bridge recognises its window once the tab group is gone.
function pageHints(draft, incarnation) {
  const seen = [];
  for (const b of Object.values(draft.bindings || {})) if (b.incarnation === incarnation) {
    if (b.inventory) seen.push([b.inventory.observedAt || 0, (b.inventory.tabs || []).map(t => t.url)]);
    if (b.lastTabs) seen.push([b.lastTabs.at || 0, b.lastTabs.urls || []]);
  }
  for (const c of Object.values(draft.commands || {})) if (c.op === 'open' && c.incarnation === incarnation && c.state === 'done') seen.push([c.createdAt, [c.url]]);
  return [...new Set(seen.sort((a, b) => b[0] - a[0]).flatMap(s => s[1]).filter(u => /^https?:\/\//i.test(u || '') && u.length <= 2048))].slice(0, 10);
}
const named = (draft, incarnation, label) => {
  const hints = pageHints(draft, incarnation);
  return { ...(hints.length ? { hints } : {}), ...(label ? { label: String(label).slice(0, 40) } : {}) };
};

function queue(draft, br, fields, now) {
  const c = { id: newId('cmd'), kind: 'session', browserId: br.id, generation: br.generation, createdAt: now, expiresAt: now + COMMAND_TTL_MS, state: 'queued', result: null, ...fields };
  draft.commands[c.id] = c;
  return c;
}

function wire(c) {
  const w = { kind: 'session', id: c.id, browserId: c.browserId, generation: c.generation, op: c.op, incarnation: c.incarnation, groups: c.groups, expiresAt: c.expiresAt };
  if (c.primary !== undefined) w.primary = c.primary;
  if (c.superseded !== undefined) w.superseded = c.superseded;
  if (c.revision !== undefined) w.revision = c.revision;
  if (c.bounds !== undefined) w.bounds = c.bounds;
  if (c.url !== undefined) w.url = c.url;
  if (c.gather) w.gather = true;
  if (c.foreign !== undefined) w.foreign = c.foreign;
  if (c.reopen !== undefined) w.reopen = c.reopen;
  if (c.area !== undefined) w.area = c.area;
  if (c.hints !== undefined) w.hints = c.hints;
  if (c.label !== undefined) w.label = c.label;
  return w;
}

// -> { ok, command } | { ok:false, code, message }
function requestFocus(draft, incarnation, now, { area = null, host, label } = {}) {
  if (host !== undefined) draft.lastClickHost = host;       // the computer the user is using
  const br = browserForSession(draft, incarnation, now, host);
  if (!br && host !== undefined && host !== 'local') return { ok: false, code: 'no_browser_here', message: 'the Matrix focus bridge is not connected in a browser on this computer' };
  if (!br) return { ok: false, code: 'bridge_unavailable', message: 'the Matrix focus bridge is not connected (or is an older version without session windows)' };
  const groups = windowGroups(draft, br, incarnation, now);
  const extra = named(draft, incarnation, label);
  if (!groups.length && !extra.hints) return { ok: false, code: 'no_window', message: 'this session has no browser window yet' };
  draft.sessionRev = (draft.sessionRev || 0) + 1;
  // Older focus commands still queued are dropped: the newest click is the only one that matters.
  for (const c of Object.values(draft.commands)) if (c.kind === 'session' && c.op === 'focus' && c.browserId === br.id && c.state === 'queued') { c.state = 'failed'; c.result = { ok: false, reason: 'superseded' }; }
  const bounds = br.focusBounds || null;
  // The clicking Desktop page's screen work area: the bridge puts the session window beside the Desktop on THAT display.
  const okArea = area && typeof area === 'object' && ['left', 'top', 'width', 'height'].every(k => Number.isFinite(area[k]) && Math.abs(area[k]) < 100000) && area.width > 200 && area.height > 200;
  return { ok: true, command: queue(draft, br, { op: 'focus', incarnation, groups, revision: draft.sessionRev, bounds, ...extra, ...(okArea ? { area: { left: Math.round(area.left), top: Math.round(area.top), width: Math.round(area.width), height: Math.round(area.height) } } : {}) }, now) };
}

function requestOpen(draft, incarnation, url, now) {
  const br = browserForSession(draft, incarnation, now);
  if (!br) return { ok: false, code: 'bridge_unavailable', message: 'the Matrix focus bridge is not connected' };
  const groups = sessionGroups(draft, br, incarnation);
  if (!groups.length) return { ok: false, code: 'no_window', message: 'this session has no browser window yet' };
  return { ok: true, command: queue(draft, br, { op: 'open', incarnation, groups, url }, now) };
}

// Open `urlFor(host)` for the user: on the computer of their last session click, creating the session's window if it
// has none. When that computer's bridge is away the request waits for it; it never opens somewhere unseen.
const PENDING_TTL_MS = 24 * 3600 * 1000;
function openForUser(draft, incarnation, urlFor, now, { label } = {}) {
  const want = draft.lastClickHost;
  const br = browserForSession(draft, incarnation, now, want);
  if (!br && want === undefined) return { ok: false, code: 'bridge_unavailable', message: 'no Matrix focus bridge is connected' };
  if (!br) {
    draft.pendingOpens = [...(draft.pendingOpens || []).filter(p => now - p.at < PENDING_TTL_MS), { incarnation, url: urlFor(want), host: want, at: now, label }].slice(-50);
    return { ok: true, pending: true };
  }
  return { ok: true, command: queue(draft, br, { op: 'open', incarnation, groups: windowGroups(draft, br, incarnation, now), url: urlFor(br.host || 'local'), ...named(draft, incarnation, label) }, now) };
}

function flushPending(draft, br, now) {
  const keep = [];
  for (const p of draft.pendingOpens || []) {
    if (now - p.at >= PENDING_TTL_MS) continue;
    if (p.host !== (br.host || 'local') || !(br.capabilities || []).includes(CAPABILITY)) { keep.push(p); continue; }
    queue(draft, br, { op: 'open', incarnation: p.incarnation, groups: windowGroups(draft, br, p.incarnation, now), url: p.url, ...named(draft, p.incarnation, p.label) }, now);
  }
  draft.pendingOpens = keep;
}

// Claude groups of OTHER sessions in this Chrome run: a session window must not hold them.
function foreignGroups(draft, br, incarnation) {
  const mine = new Set();
  for (const b of Object.values(draft.bindings || {})) if (b.incarnation === incarnation && b.browserId === br.id) {
    if (b.inventory && Number.isInteger(b.inventory.groupId)) mine.add(b.inventory.groupId);
    for (const g of b.groupHistory || []) mine.add(g);
  }
  return [...ownedSet(br)].filter(g => !mine.has(g)).slice(-500);
}

// Groups of other conversations in this session that `conversationId` replaced (registered in the same pane, earlier).
function supersededGroups(draft, br, incarnation, conversationId, among) {
  const me = (draft.registrations || {})[conversationId];
  const out = [];
  for (const b of Object.values(draft.bindings)) {
    if (b.incarnation !== incarnation || b.browserId !== br.id || b.conversationId === conversationId) continue;
    const reg = (draft.registrations || {})[b.conversationId];
    const replaced = !reg || (me && reg.paneId === me.paneId && (reg.at || 0) <= (me.at || 0));
    if (!replaced) continue;
    for (const g of [...(b.inventory ? [b.inventory.groupId] : []), ...(b.groupHistory || [])]) if (among.includes(g) && !out.includes(g)) out.push(g);
  }
  return out;
}

// One-time clean-up: for every session listed in `incarnations` with groups spread over this run, gather them into the
// window of its newest group (and merge superseded conversations' tabs into that group). Plans only unless apply.
function consolidate(draft, incarnations, now, { apply = false } = {}) {
  const plans = [];
  for (const inc of incarnations) {
    const br = browserForSession(draft, inc, now);
    if (!br) { plans.push({ incarnation: inc, skipped: 'bridge_unavailable' }); continue; }
    const groups = sessionGroups(draft, br, inc);
    if (!groups.length) continue;
    const newest = Object.values(draft.bindings).filter(b => b.incarnation === inc && b.browserId === br.id && b.inventory && b.inventory.groupId === groups[0])
      .sort((a, b) => (b.inventory.observedAt || 0) - (a.inventory.observedAt || 0))[0];
    const superseded = newest ? supersededGroups(draft, br, inc, newest.conversationId, groups.slice(1)) : [];
    const plan = { incarnation: inc, primary: groups[0], groups, superseded };
    if (apply) plan.commandId = queue(draft, br, { op: 'adopt', incarnation: inc, groups, primary: groups[0], superseded, gather: true, foreign: foreignGroups(draft, br, inc) }, now).id;
    plans.push(plan);
  }
  return plans;
}

// Called after a hook observation recorded `groupId` for `binding`. Queues one adopt the first time a session shows a
// group while it already has others in this run. Superseded = groups of conversations registered in the same pane as
// this one (that Claude was replaced), whose tabs the new conversation inherits.
function maybeAdopt(draft, binding, groupId, now) {
  const br = draft.browsers[binding.browserId];
  if (!br || br.revoked || !Array.isArray(br.capabilities) || !br.capabilities.includes(CAPABILITY)) return null;
  const sw = (draft.sessionWindows = draft.sessionWindows || {});
  const rec = sw[binding.incarnation] = sw[binding.incarnation] && sw[binding.incarnation].session === br.session ? sw[binding.incarnation] : { session: br.session || null, known: [] };
  if (rec.known.includes(groupId)) return null;
  rec.known = [...rec.known, groupId].slice(-50);
  const groups = sessionGroups(draft, br, binding.incarnation);
  const others = groups.filter(g => g !== groupId);
  // Queued even for a session's first group: Claude may have put it in another session's window, which the bridge fixes.
  const superseded = supersededGroups(draft, br, binding.incarnation, binding.conversationId, others);
  const reopen = clearedTabs(draft, br, binding);
  return queue(draft, br, { op: 'adopt', incarnation: binding.incarnation, groups: [groupId, ...others], primary: groupId, superseded, foreign: foreignGroups(draft, br, binding.incarnation), ...(reopen.length ? { reopen } : {}) }, now);
}

// Pages a `/clear` closed: Claude-in-Chrome closes a conversation's tabs on /clear (measured 2026-12-03; a restart leaves
// them), so the session's next conversation would start with none. Only a group that vanished within CLEAR_WINDOW_MS
// before this conversation registered in the SAME pane counts; a window the user closed earlier stays closed.
const CLEAR_WINDOW_MS = 60000;
function clearedTabs(draft, br, binding) {
  const me = (draft.registrations || {})[binding.conversationId];
  if (!me) return [];
  const urls = [];
  for (const b of Object.values(draft.bindings)) {
    if (b.incarnation !== binding.incarnation || b.browserId !== br.id || b.conversationId === binding.conversationId || !b.lastTabs) continue;
    const reg = (draft.registrations || {})[b.conversationId];
    if (!reg || reg.paneId !== me.paneId || (reg.at || 0) > (me.at || 0)) continue;
    const lost = b.lastTabs.at || 0;
    if (lost > (me.at || 0) + 5000 || (me.at || 0) - lost > CLEAR_WINDOW_MS) continue;
    if (b.lastTabs.reopenedBy) continue;                         // handed to one conversation only
    b.lastTabs.reopenedBy = binding.conversationId;
    for (const u of b.lastTabs.urls || []) if (!urls.includes(u)) urls.push(u);
  }
  return urls.slice(0, 20);
}

function complete(draft, c, result, now) {
  const ok = !!result && result.ok === true;
  c.state = ok ? 'done' : 'failed'; c.completedAt = now;
  c.result = { ok, reason: String(result && result.reason || '').slice(0, 80), message: String(result && result.message || '').slice(0, 200),
    windowId: result && Number.isSafeInteger(result.windowId) ? result.windowId : null, merged: result && Number.isSafeInteger(result.merged) ? result.merged : undefined, reopened: result && Number.isSafeInteger(result.reopened) ? result.reopened : undefined,
    desktopKept: result && typeof result.desktopKept === 'boolean' ? result.desktopKept : undefined };
  if (ok && (c.op === 'open' || c.op === 'focus') && Number.isSafeInteger(result.groupId) && result.groupId >= 0) {
    const br = draft.browsers[c.browserId];
    if (br) { const all = (br.openedGroups = br.openedGroups || {}); all[c.incarnation] = [result.groupId, ...(all[c.incarnation] || []).filter(g => g !== result.groupId)].slice(0, 5); }
  }
  const b = result && result.bounds;
  if (ok && c.op === 'focus' && b && [b.left, b.top, b.width, b.height].every(Number.isFinite) && b.width > 100 && b.height > 100) {
    const br = draft.browsers[c.browserId];
    if (br) br.focusBounds = { left: b.left, top: b.top, width: b.width, height: b.height };
  }
  return c;
}

// The user's Chrome (default profile, where the bridge runs) among `ps -axo pid=,args=` lines. Automation Chromes share
// the bundle id, so `tell application "Google Chrome"` may reach one of them (measured 2026-12-03: it raised a
// --user-data-dir Chrome whose Gmail window stayed in front). Only a main binary without --user-data-dir counts; any
// count other than one is ambiguous and returns null.
function userChromePid(psText) {
  const pids = [];
  for (const line of String(psText || '').split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const args = m[2];
    if (!/\/Contents\/MacOS\/Google Chrome(\s|$)/.test(args)) continue;
    if (/\s--user-data-dir[=\s]/.test(args) || /\s--type=/.test(args)) continue;
    pids.push(Number(m[1]));
  }
  return pids.length === 1 ? pids[0] : null;
}

module.exports = { clientHost, CAPABILITY, canonical, sessionMac, wire, sessionGroups, browserForSession, requestFocus, requestOpen, openForUser, flushPending, maybeAdopt, consolidate, complete, userChromePid };
