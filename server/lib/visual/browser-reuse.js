'use strict';
// Deterministic tab-reuse policy for Claude-controlled browser tabs.
//
// chooseTab() is a PURE function: no I/O, no clock, no globals, and it never mutates its input.
// It is the single selector used by the production hook gate (browser-gate.js), the opener and the
// server, and it is what the frozen oracle (oracle/check.cjs) exercises.
//
//   input  = { url, binding:{incarnation,conversationId,browserId}, now,
//              inventory:{binding,complete,observedAt,generation,groupId,tabs:[{tabId,url,groupId}]},
//              current?:{generation?,groupId?} }
//   result = { action:'reuse'|'navigate'|'create'|'refresh'|'reject', tabId:number|null, url?, reason, ... }
//
// Order: exact URL (reuse, no reload) -> same ORIGIN (navigate the selected tab to the full target)
// -> an owned empty tab (navigate) -> create. Origin = scheme + canonical hostname + effective port
// (never registrable domain, title or string prefix). Ties break on the lowest numeric tabId, so
// input order never changes the answer. A stale, partial, foreign or inconsistent observation is
// never an empty inventory: it yields `refresh`.

const MAX_AGE_MS = 5000;
const MAX_URL = 2048;
const BLANK = new Set(['about:blank', 'chrome://newtab/', 'chrome://newtab', 'chrome://new-tab-page/', 'chrome://new-tab-page']);

// -> { ok:true, url, origin } | { ok:false, reason }. Explicit absolute http(s) only, no credentials.
function canonicalTarget(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL) return { ok: false, reason: 'target URL must be a non-empty string of at most 2048 characters' };
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'target URL is not an absolute URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'target URL must be http or https' };
  if (u.username || u.password) return { ok: false, reason: 'target URL must not contain credentials' };
  if (!u.hostname) return { ok: false, reason: 'target URL has no host' };
  return { ok: true, url: u.href, origin: u.origin };
}

function validBinding(b) {
  return !!b && typeof b === 'object' && ['incarnation', 'conversationId', 'browserId'].every(k => typeof b[k] === 'string' && b[k].length > 0);
}

function sameBinding(a, b) {
  return validBinding(a) && validBinding(b) && a.incarnation === b.incarnation && a.conversationId === b.conversationId && a.browserId === b.browserId;
}

const refresh = (reason, extra = {}) => ({ action: 'refresh', tabId: null, reason, ...extra });
const reject = reason => ({ action: 'reject', tabId: null, reason });

function chooseTab(input) {
  const t = canonicalTarget(input && input.url);
  if (!t.ok) return reject(t.reason);
  const inv = input.inventory;
  if (!validBinding(input.binding)) return refresh('binding_missing');
  if (!inv || typeof inv !== 'object') return refresh('no_inventory');
  if (!sameBinding(inv.binding, input.binding)) return refresh('binding_mismatch');
  if (inv.complete !== true) return refresh('incomplete_inventory');
  if (!Number.isFinite(input.now) || !Number.isFinite(inv.observedAt)) return refresh('bad_timestamp');
  if (inv.observedAt > input.now) return refresh('future_observation');
  if (input.now - inv.observedAt > MAX_AGE_MS) return refresh('stale_inventory');
  const cur = input.current;
  if (cur && typeof cur === 'object') {
    if (cur.generation !== undefined && cur.generation !== inv.generation) return refresh('generation_changed');
    if (cur.groupId !== undefined && cur.groupId !== inv.groupId) return refresh('group_changed');
  }
  if (!Array.isArray(inv.tabs)) return refresh('malformed_inventory');
  const groupId = inv.groupId === undefined ? null : inv.groupId;
  if (groupId !== null && !Number.isInteger(groupId)) return refresh('malformed_inventory');

  const seen = new Map();
  for (const tab of inv.tabs) {
    if (!tab || typeof tab !== 'object' || !Number.isInteger(tab.tabId) || tab.tabId < 0 || typeof tab.url !== 'string') return refresh('malformed_inventory');
    const prior = seen.get(tab.tabId);
    if (prior) {
      if (prior.url !== tab.url || prior.groupId !== tab.groupId) return refresh('conflicting_tab_ids');
      continue;
    }
    seen.set(tab.tabId, tab);
  }
  // Only tabs of the observed (owned) group are candidates; no group means nothing is owned yet.
  const owned = [...seen.values()].filter(x => groupId !== null && x.groupId === groupId).sort((a, b) => a.tabId - b.tabId);
  const origin = u => { try { return new URL(u).origin; } catch { return null; } };
  const href = u => { try { return new URL(u).href; } catch { return null; } };
  const base = { url: t.url, groupId, bootstrap: groupId === null };

  const exact = owned.find(x => href(x.url) === t.url);
  if (exact) return { ...base, action: 'reuse', tabId: exact.tabId, reason: 'exact_url' };
  const same = owned.find(x => { const o = origin(x.url); return o !== null && o !== 'null' && o === t.origin; });
  if (same) return { ...base, action: 'navigate', tabId: same.tabId, reason: 'same_origin' };
  const blank = owned.find(x => BLANK.has(x.url));
  if (blank) return { ...base, action: 'navigate', tabId: blank.tabId, reason: 'empty_tab' };
  return { ...base, action: 'create', tabId: null, reason: groupId === null ? 'no_group' : 'no_matching_tab' };
}

module.exports = { chooseTab, canonicalTarget, sameBinding, validBinding, MAX_AGE_MS, MAX_URL, BLANK };
