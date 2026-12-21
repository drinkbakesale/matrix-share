'use strict';
// Window-pull authority: a signed snapshot that rides on the paired bridge's poll answer.
//
// It names (1) the live companion surfaces bound to THIS browser and connection generation and (2) every tab group
// that a Claude session EVER reported from THIS browser (the ledger in browser-state.js; authenticated inventory
// observations, independent of whether the session is still alive), each with one representative tab id. Chrome titles, colours and URLs establish nothing. Every effect-bearing
// field is covered by a MAC keyed with the hash of the browser's secret (same derivation as placement commands), so
// a bridge acts only on a snapshot the paired Matrix minted for it. The bridge still re-verifies group/tab/window
// membership and focus geometry against Chrome before it moves anything.

const crypto = require('crypto');
const P = require('./browser-placement');
const S = require('./browser-state');
const { sha256 } = require('./browser-store');

const SNAP_TTL_MS = 60000;
const MAX_SURFACES = 10;
const EMPTY_KEY = 'empty';

const snapMac = (tokenHash, fields) => crypto.createHmac('sha256', tokenHash).update(`mvsnap1|${P.stable(fields)}`).digest('hex');

// Synchronous, no side effects. -> null when this bridge does not support placement (old bridge: no snapshot).
function collect(draft, br, now) {
  if (!P.capable(br)) return null;
  const surfaces = Object.values(draft.surfaces)
    .filter(s => s.expiresAt > now && s.browserId === br.id && s.boundGeneration === br.generation)
    .map(s => ({ id: s.id, url: s.shellUrl, instance: s.instance, leaseExpiresAt: s.expiresAt }))
    .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, MAX_SURFACES);
  const groups = surfaces.length ? S.ownedGroups(draft, br).map(g => ({ groupId: g.groupId, tabId: g.tabId })) : [];
  const key = surfaces.length ? sha256(JSON.stringify([br.generation, surfaces.map(s => [s.id, s.instance]), groups.map(g => [g.groupId, g.tabId])])) : EMPTY_KEY;
  return { browserId: br.id, generation: br.generation, tokenHash: br.tokenHash, surfaces, groups, key };
}

// Ownership is historical, so session liveness no longer filters the groups (the second argument is kept for the
// callers that still pass it). Every retained group is signed: there is no truncating cap (see browser-state.js).
function sign(raw, _liveIncarnations, now) {
  const groups = raw.groups.map(g => ({ groupId: g.groupId, tabId: g.tabId }));
  const fields = { v: 1, browserId: raw.browserId, generation: raw.generation, expiresAt: now + SNAP_TTL_MS, surfaces: raw.surfaces, groups };
  return { ...fields, mac: snapMac(raw.tokenHash, fields) };
}

module.exports = { collect, sign, snapMac, SNAP_TTL_MS, EMPTY_KEY };
