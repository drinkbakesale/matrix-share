// Scoped pairing capabilities for the e-ink service. Tokens are random, stored
// only as SHA-256 hashes, revocable, and carried only in the Authorization
// header (never in URLs). They are not Mac login credentials.
const crypto = require('crypto');

// `input` is the laptop helper's capability: it may do nothing but take input
// control of the one tablet it was bound to when it was issued. The existing
// device, controller and hook capabilities keep exactly the permissions they
// had and cannot act as an input helper.
const SCOPES = ['device', 'controller', 'hook', 'input'];
// Scopes a typed pairing code may redeem. An input capability is never among
// them: it has to name its tablet, which a code cannot.
const PAIRABLE_SCOPES = ['device', 'controller', 'hook'];
const PAIR_CODE_TTL_MS = 10 * 60 * 1000;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createAuth({ store, now = () => Date.now() }) {
  const load = () => store.readJson('tokens.json', { tokens: [], codes: [] });
  const save = (doc) => store.writeJson('tokens.json', doc);

  function issueToken(scope, { label = '', ttlMs = null, device_token_id: deviceTokenId = null } = {}) {
    if (!SCOPES.includes(scope)) throw new Error(`unknown scope ${scope}`);
    const doc = load();
    // An input capability is bound, at issue time, to one explicitly chosen
    // device capability. Nothing later can point it at a different tablet.
    let bound = null;
    if (scope === 'input') {
      if (!deviceTokenId) throw new Error('an input capability must name the device token it controls (--device <device-token-id>)');
      const target = doc.tokens.find((t) => t.id === deviceTokenId);
      if (!target) throw new Error(`no such device token id ${deviceTokenId}`);
      if (target.scope !== 'device') throw new Error(`token ${deviceTokenId} is a ${target.scope} capability, not a tablet`);
      if (target.revoked) throw new Error(`device token ${deviceTokenId} is revoked`);
      bound = target.id;
    } else if (deviceTokenId) {
      throw new Error(`a ${scope} capability cannot be bound to a device token`);
    }
    const token = `mx_${scope}_${crypto.randomBytes(32).toString('base64url')}`;
    const id = crypto.randomBytes(6).toString('hex');
    const row = { id, scope, label, hash: sha(token), created_at: now(), expires_at: ttlMs ? now() + ttlMs : null, revoked: false };
    if (bound) row.device_token_id = bound;
    doc.tokens.push(row);
    save(doc);
    return { id, token, scope, ...(bound ? { device_token_id: bound } : {}) };
  }

  // A short single-use code typed into the control page; it is exchanged for a
  // controller token so the long-lived secret never travels in a URL.
  // noExpiry: the code waits until it is used (still once), for a device paired at leisure.
  function issuePairCode(scope = 'controller', { noExpiry = false } = {}) {
    if (!PAIRABLE_SCOPES.includes(scope)) throw new Error(`unknown scope ${scope}`);
    const code = crypto.randomBytes(5).toString('hex').toUpperCase();
    const doc = load();
    const expires_at = noExpiry ? null : now() + PAIR_CODE_TTL_MS;
    doc.codes = doc.codes.filter((c) => !c.used && (c.expires_at === null || c.expires_at > now()));
    doc.codes.push({ hash: sha(code), scope, expires_at, used: false });
    save(doc);
    return { code, expires_at };
  }

  function redeemPairCode(code, label) {
    const doc = load();
    const entry = doc.codes.find((c) => c.hash === sha(String(code || '').trim().toUpperCase()));
    if (!entry) return { error: 'unknown pairing code' };
    if (entry.used) return { error: 'pairing code already used' };
    if (entry.expires_at !== null && entry.expires_at <= now()) return { error: 'pairing code expired' };
    entry.used = true;
    save(doc);
    return issueToken(entry.scope, { label });
  }

  function revoke(id) {
    const doc = load();
    const t = doc.tokens.find((x) => x.id === id);
    if (!t) return false;
    t.revoked = true;
    save(doc);
    return true;
  }

  function list() {
    return load().tokens.map(({ hash, ...rest }) => rest);
  }

  // Returns { scope, id, device_token_id? } or { error, status }. The binding
  // comes from the stored record, so a helper cannot ask to control a tablet
  // its capability was not issued for.
  function verify(header) {
    const m = /^Bearer ([A-Za-z0-9_\-]{20,200})$/.exec(header || '');
    if (!m) return { status: 401, error: 'missing or malformed Authorization header' };
    const h = sha(m[1]);
    let doc;
    try {
      doc = load();
    } catch (err) {
      return { status: 500, error: err.message };
    }
    const t = doc.tokens.find((x) => crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
    if (!t) return { status: 401, error: 'unknown token' };
    if (t.revoked) return { status: 401, error: 'token revoked' };
    if (t.expires_at && t.expires_at <= now()) return { status: 401, error: 'token expired' };
    return { scope: t.scope, id: t.id, device_token_id: t.device_token_id || null };
  }

  return { issueToken, issuePairCode, redeemPairCode, revoke, list, verify };
}

module.exports = { createAuth, SCOPES, PAIRABLE_SCOPES };
