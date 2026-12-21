'use strict';
// Launch tickets and output-scoped preview sessions.
//
// A ticket is a random 256-bit value, single use, bound to one output and its registration
// generation, valid for at most 60 s. Redeeming it mints a session credential bound the same way,
// valid for at most 15 min. Both live only in memory, are looked up by their SHA-256 (the raw value
// is never stored or logged), and both tables are bounded. Redemption deletes the ticket before
// checking anything else, synchronously, so two racing redemptions cannot both succeed.

const crypto = require('crypto');

const MAX_TICKET_TTL_MS = 60 * 1000;
const MAX_SESSION_TTL_MS = 15 * 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const digest = token => crypto.createHash('sha256').update(token).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');

function createGrantStore({
  now = Date.now,
  ticketTtlMs = MAX_TICKET_TTL_MS,
  sessionTtlMs = MAX_SESSION_TTL_MS,
  maxTickets = 1000,
  maxSessions = 1000,
} = {}) {
  ticketTtlMs = Math.min(Math.max(1, ticketTtlMs), MAX_TICKET_TTL_MS);
  sessionTtlMs = Math.min(Math.max(1, sessionTtlMs), MAX_SESSION_TTL_MS);
  const tickets = new Map();
  const sessions = new Map();

  function sweep(table) {
    const t = now();
    for (const [k, v] of table) if (v.expiresAt <= t) table.delete(k);
  }

  function issueTicket(outputId, generation) {
    sweep(tickets);
    if (tickets.size >= maxTickets) return { ok: false, reason: 'too many outstanding launch tickets' };
    const token = newToken();
    const expiresAt = now() + ticketTtlMs;
    tickets.set(digest(token), { outputId, generation, expiresAt });
    return { ok: true, token, expiresAt };
  }

  // -> { ok: true } | { ok: false, reason: 'malformed'|'unknown'|'expired'|'wrong-output'|'stale-generation' }
  function redeemTicket(token, outputId, generation) {
    if (typeof token !== 'string' || !TOKEN.test(token)) return { ok: false, reason: 'malformed' };
    const key = digest(token);
    const rec = tickets.get(key);
    tickets.delete(key); // single use: consumed by any presentation, valid or not
    if (!rec) return { ok: false, reason: 'unknown' };
    if (rec.expiresAt <= now()) return { ok: false, reason: 'expired' };
    if (rec.outputId !== outputId) return { ok: false, reason: 'wrong-output' };
    if (rec.generation !== generation) return { ok: false, reason: 'stale-generation' };
    return { ok: true };
  }

  function mintSession(outputId, generation) {
    sweep(sessions);
    if (sessions.size >= maxSessions) return { ok: false, reason: 'too many preview sessions' };
    const token = newToken();
    sessions.set(digest(token), { outputId, generation, expiresAt: now() + sessionTtlMs });
    return { ok: true, token, maxAgeSeconds: Math.floor(sessionTtlMs / 1000) };
  }

  // A document of the previewed app opens a new browsing context of its own origin (window.open, target=_blank,
  // a download, a user-activated top navigation). The browser keys the helper's `Partitioned` session cookie to the
  // top-level site, so that new context does not carry it. The helper proves the request came from this origin's own
  // document (Sec-Fetch-Site: same-origin) and asks for a session that INHERITS the authority of a launch session
  // which is still live for exactly this output and generation: it never outlives it, and it exists only while one
  // does, so expiry and revocation (revokeOutput, a newer generation) still end it. -> { ok, token, maxAgeSeconds }
  function inheritSession(outputId, generation) {
    sweep(sessions);
    let until = 0;
    for (const v of sessions.values()) if (v.outputId === outputId && v.generation === generation && v.expiresAt > now()) until = Math.max(until, v.expiresAt);
    if (!until) return { ok: false, reason: 'no live launch session' };
    if (sessions.size >= maxSessions) return { ok: false, reason: 'too many preview sessions' };
    const token = newToken();
    sessions.set(digest(token), { outputId, generation, expiresAt: until });
    return { ok: true, token, maxAgeSeconds: Math.max(1, Math.floor((until - now()) / 1000)) };
  }

  // Any one presented value that is a live session for exactly this output and generation.
  function checkSessions(values, outputId, generation) {
    const t = now();
    for (const value of values) {
      if (!TOKEN.test(value)) continue;
      const rec = sessions.get(digest(value));
      if (!rec) continue;
      if (rec.expiresAt <= t) { sessions.delete(digest(value)); continue; }
      if (rec.outputId === outputId && rec.generation === generation) return true;
    }
    return false;
  }

  function revokeOutput(outputId) {
    for (const table of [tickets, sessions]) {
      for (const [k, v] of table) if (v.outputId === outputId) table.delete(k);
    }
  }

  return {
    issueTicket, redeemTicket, mintSession, inheritSession, checkSessions, revokeOutput,
    ticketTtlMs, sessionTtlMs,
    size: () => ({ tickets: tickets.size, sessions: sessions.size }),
  };
}

module.exports = { createGrantStore, MAX_TICKET_TTL_MS, MAX_SESSION_TTL_MS };
