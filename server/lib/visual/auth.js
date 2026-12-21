'use strict';
// Visual-registry pairing and scoped capabilities. Separate from the e-ink and spike credentials.
//
//   * Issuance is local-operator only: `scripts/visual-pair` (or an in-process caller) drops a
//     pairing request file into $MATRIX_HOME/visual/pairing/ (0700). Only the SHA-256 of the
//     code is written. There is no network route that issues a code.
//   * A code is single use, expires within 10 minutes and is redeemed through POST /pair; the
//     redemption queue is serialized, so of two concurrent redemptions exactly one wins.
//   * A capability token is `mvc_<id>_<secret>`, sent only as `Authorization: Bearer`. The store
//     keeps its hash, permissions (visual:read / visual:write / visual:produce), project and
//     optional session scope, expiry and revocation. Tokens and codes are never logged.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { atomicWrite, ensureDir } = require('./store');

const PERMS = new Set(['visual:read', 'visual:write', 'visual:produce']);
const CODE_TTL_MAX_MS = 10 * 60 * 1000;
const CAP_TTL_DEFAULT_MS = 30 * 24 * 3600 * 1000;
const TOKEN_RE = /^mvc_([0-9a-f]{16})_([0-9a-f]{64})$/;
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

const hash = s => crypto.createHash('sha256').update(s).digest('hex');

function randomCode() {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i += 1) { s += alphabet[bytes[i] % 32]; if (i === 3 || i === 7) s += '-'; }
  return s;
}

function validScope(projects, sessions) {
  const projOk = projects === '*' || (Array.isArray(projects) && projects.length > 0 && projects.length <= 256 && projects.every(p => typeof p === 'string' && /^pu?_[0-9a-f]{24}$/.test(p)));
  const sessOk = sessions === undefined || sessions === null || (Array.isArray(sessions) && sessions.every(s => typeof s === 'string' && /^si_[0-9a-f]{32}$/.test(s)));
  return projOk && sessOk;
}

// Local-operator issuance: writes the hashed request straight into the pairing inbox.
function issueCode(visualDir, { perms, projects = '*', sessions = null, label = '', ttlMs = 5 * 60 * 1000, now = Date.now } = {}) {
  if (!Array.isArray(perms) || perms.length === 0 || !perms.every(p => PERMS.has(p))) throw new Error('perms must be a non-empty list of visual:read, visual:write, visual:produce');
  if (!validScope(projects, sessions)) throw new Error('projects must be "*" or project ids; sessions must be incarnation ids');
  const ttl = Math.max(1000, Math.min(Number(ttlMs) || 0, CODE_TTL_MAX_MS));
  const dir = path.join(visualDir, 'pairing');
  ensureDir(visualDir);
  ensureDir(dir);
  const code = randomCode();
  const req = { kind: 'code', hash: hash(code), perms: [...new Set(perms)], projects, sessions: sessions || null,
    label: String(label).slice(0, 80), expiresAt: now() + ttl };
  atomicWrite(path.join(dir, `code-${crypto.randomBytes(8).toString('hex')}.json`), JSON.stringify(req));
  return { code, expiresAt: req.expiresAt };
}

// Local-operator revocation request, applied by the server on its next authentication.
function requestRevoke(visualDir, capId) {
  if (!/^[0-9a-f]{16}$/.test(capId)) throw new Error('capability id must be 16 hex characters');
  const dir = path.join(visualDir, 'pairing');
  ensureDir(dir);
  atomicWrite(path.join(dir, `revoke-${capId}.json`), JSON.stringify({ kind: 'revoke', capId }));
}

// Complete auth.json schema. -> null when valid, else the first reason.
function validateAuth(doc) {
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const fin = v => typeof v === 'number' && Number.isFinite(v);
  if (!isObj(doc) || doc.schema !== 1) return 'unsupported auth schema';
  if (!isObj(doc.caps)) return 'caps must be an object';
  for (const [key, c] of Object.entries(doc.caps)) {
    if (!isObj(c) || c.id !== key || !/^[0-9a-f]{16}$/.test(key)) return `capability ${key}: bad id`;
    if (typeof c.hash !== 'string' || !/^[0-9a-f]{64}$/.test(c.hash)) return `capability ${key}: bad hash`;
    if (!Array.isArray(c.perms) || c.perms.length === 0 || new Set(c.perms).size !== c.perms.length || !c.perms.every(p => PERMS.has(p))) return `capability ${key}: bad permissions`;
    if (!validScope(c.projects, c.sessions)) return `capability ${key}: bad scope`;
    if (typeof c.label !== 'string' || c.producerId !== `cap-${key}`) return `capability ${key}: bad label/producer`;
    if (!fin(c.createdAt) || !fin(c.expiresAt)) return `capability ${key}: bad timestamps`;
    if (typeof c.revoked !== 'boolean' || (c.revoked && !fin(c.revokedAt)) || (!c.revoked && c.revokedAt !== undefined)) return `capability ${key}: bad revocation`;
  }
  return null;
}

function createAuth({ dir, now = Date.now, rateLimit = { max: 10, windowMs: 60 * 1000 } }) {
  const file = path.join(dir, 'auth.json');
  const inbox = path.join(dir, 'pairing');
  let doc = null;
  let failure = null;
  let queue = Promise.resolve();
  const failures = [];

  function open() {
    try {
      ensureDir(dir); ensureDir(inbox);
      let raw = null;
      try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (raw === null) doc = { schema: 1, caps: {} };
      else {
        const parsed = JSON.parse(raw);
        if (validateAuth(parsed)) throw new Error('bad auth schema');
        doc = parsed;
      }
    } catch {
      failure = { code: 'auth_store_corrupt', message: 'visual auth state is unreadable; it was left untouched' };
      doc = null;
    }
    return failure ? { ok: false, ...failure } : { ok: true };
  }

  function persist(next) {
    const why = validateAuth(next);
    if (why) throw new Error(`refusing to save invalid auth state (${why})`);
    atomicWrite(file, JSON.stringify(next));
    doc = next;
  }

  function readInbox(prefix) {
    let names = [];
    try { names = fs.readdirSync(inbox); } catch { return []; }
    return names.filter(n => n.startsWith(prefix) && n.endsWith('.json')).slice(0, 500);
  }

  function applyRevocations() {
    for (const name of readInbox('revoke-')) {
      const p = path.join(inbox, name);
      let req = null;
      try { req = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* dropped below */ }
      if (req && doc.caps[req.capId] && !doc.caps[req.capId].revoked) {
        const next = JSON.parse(JSON.stringify(doc));
        next.caps[req.capId].revoked = true;
        next.caps[req.capId].revokedAt = now();
        persist(next);
      }
      try { fs.unlinkSync(p); } catch { /* already applied */ }
    }
  }

  function limited() {
    const t = now();
    while (failures.length && failures[0] < t - rateLimit.windowMs) failures.shift();
    return failures.length >= rateLimit.max;
  }

  // -> { ok: true, token, capability } | { ok: false, status, code }
  function redeem(code) {
    const job = queue.then(() => {
      if (failure) return { ok: false, status: 503, code: failure.code };
      if (limited()) return { ok: false, status: 429, code: 'rate_limited' };
      const miss = () => { failures.push(now()); return { ok: false, status: 401, code: 'invalid_code' }; };
      if (typeof code !== 'string' || !CODE_RE.test(code)) return miss();
      const h = hash(code);
      for (const name of readInbox('code-')) {
        const p = path.join(inbox, name);
        let req;
        try { req = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
        if (!req || req.hash.length !== h.length || !crypto.timingSafeEqual(Buffer.from(req.hash), Buffer.from(h))) {
          if (req && req.expiresAt < now()) { try { fs.unlinkSync(p); } catch { /* gone */ } }
          continue;
        }
        try { fs.unlinkSync(p); } catch { return miss(); }   // single use: whoever unlinks wins
        if (req.expiresAt < now()) return { ok: false, status: 401, code: 'code_expired' };
        const id = crypto.randomBytes(8).toString('hex');
        const secret = crypto.randomBytes(32).toString('hex');
        const cap = { id, hash: hash(secret), perms: req.perms, projects: req.projects, sessions: req.sessions || null,
          label: req.label, producerId: `cap-${id}`, createdAt: now(), expiresAt: now() + CAP_TTL_DEFAULT_MS, revoked: false };
        const next = JSON.parse(JSON.stringify(doc));
        next.caps[id] = cap;
        persist(next);
        return { ok: true, token: `mvc_${id}_${secret}`, capability: publicCap(cap) };
      }
      return miss();
    });
    queue = job.catch(() => {});
    return job;
  }

  function publicCap(cap) {
    return { id: cap.id, perms: cap.perms, projects: cap.projects, sessions: cap.sessions, label: cap.label, expiresAt: cap.expiresAt };
  }

  // -> { cap } | { status, code }. Only the Authorization header is consulted.
  function authenticate(headerValue) {
    if (failure) return { status: 503, code: failure.code };
    if (typeof headerValue !== 'string' || !headerValue.startsWith('Bearer ')) return { status: 401, code: 'unauthenticated' };
    const m = TOKEN_RE.exec(headerValue.slice(7).trim());
    if (!m) return { status: 401, code: 'unauthenticated' };
    applyRevocations();
    const cap = doc.caps[m[1]];
    const h = hash(m[2]);
    if (!cap || !crypto.timingSafeEqual(Buffer.from(cap.hash), Buffer.from(h))) return { status: 401, code: 'unauthenticated' };
    if (cap.revoked) return { status: 401, code: 'revoked' };
    if (cap.expiresAt <= now()) return { status: 401, code: 'expired' };
    return { cap: { id: cap.id, perms: cap.perms, projects: cap.projects, sessions: cap.sessions, producerId: cap.producerId } };
  }

  // Operator-side helpers for an in-process caller (tests, the composition root).
  function revoke(capId) {
    if (failure || !doc || !doc.caps[capId]) return false;
    const next = JSON.parse(JSON.stringify(doc));
    next.caps[capId].revoked = true;
    next.caps[capId].revokedAt = now();
    persist(next);
    return true;
  }

  return { open, redeem, authenticate, revoke, file, inbox, status: () => (failure ? { ok: false, ...failure } : { ok: true }) };
}

module.exports = { validateAuth, createAuth, issueCode, requestRevoke, PERMS, CODE_RE, TOKEN_RE };
