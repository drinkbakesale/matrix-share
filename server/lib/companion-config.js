'use strict';
// Which companion helper should THIS browser use? (GET /api/companion/config)
//
// The helper is client-local: each viewing computer runs its own `matrix-companion` bound to ITS loopback
// and paired to Matrix. So the right shell origin depends on the computer the browser runs on, never on
// the Matrix server's own address and never on the Host/IP the request arrived with. This module owns
// that decision; it is a pure function of (environment, request facts, requested profile id) so it can be
// tested without a server.
//
//   MATRIX_COMPANION_SHELL_ORIGIN   legacy default: the helper on the Matrix host. Used ONLY for a direct
//                                   loopback peer that also used a loopback Host header.
//   MATRIX_COMPANION_CLIENTS        JSON map of non-secret client profile ids to helper shell origins,
//                                   e.g. {"studio":"http://vc-shell-0123456789.localhost:7790",
//                                         "macbook":"http://vc-shell-abcdef0123.localhost:7791"}
//                                   (an array of {id, shellOrigin} is accepted as well).
//
// A profile id is routing information, not authorization: the helper's own capability, session and host
// checks still govern every byte of data. The response never carries a credential.

const SHELL_HOST = /^vc-shell-[0-9a-f]{10}\.localhost$/;
const CLIENT_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_PROFILES = 32;

// -> origin string | null. Exactly the shape the helper serves: http, vc-shell-<10 hex>.localhost, an explicit
// legal port, nothing else (no credentials, path, query or fragment).
function validShellOrigin(raw) {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:' || u.username || u.password || u.search || u.hash || !SHELL_HOST.test(u.hostname)) return null;
  if (u.pathname !== '/') return null;
  if (!/^\d{1,5}$/.test(u.port)) return null;
  const port = Number(u.port);
  if (port < 1 || port > 65535 || port === 80) return null;
  // The raw text must be the bare origin (optionally with the one trailing slash a URL always has): this
  // rejects `?`, `#`, `@` and `//` forms that the URL parser would otherwise normalise away.
  if (raw !== u.origin && raw !== `${u.origin}/`) return null;
  return u.origin;
}

function parseProfiles(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, map: new Map() };
  let j;
  try { j = JSON.parse(raw); } catch { return { ok: false }; }
  const entries = Array.isArray(j) ? j.map(e => (e && typeof e === 'object' ? [e.id, e.shellOrigin] : [null, null]))
    : (j && typeof j === 'object' ? Object.entries(j) : null);
  if (!entries || entries.length > MAX_PROFILES) return { ok: false };
  const map = new Map();
  for (const [id, origin] of entries) {
    if (typeof id !== 'string' || !CLIENT_ID.test(id) || map.has(id)) return { ok: false };
    map.set(id, validShellOrigin(origin));       // null = present but invalid: selecting it is an explicit error
  }
  return { ok: true, map };
}

// Direct loopback means BOTH the TCP peer and the Host header are loopback. Forwarded headers are never read:
// a proxy (or a tailnet peer) that adds them must not be able to claim it is local.
function isDirectLocal(peer, host) {
  if (!LOOPBACK_PEERS.has(String(peer || ''))) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d{1,5})?$/.exec(String(host || '').toLowerCase());
  return !!m && LOOPBACK_HOSTS.has(m[1]);
}

const off = (reason, setup, extra) => ({ enabled: false, shellOrigin: null, reason, setup, ...(extra || {}) });

function resolveCompanionConfig({ env = process.env, peer, host, clientId = null }) {
  if (env.MATRIX_VISUAL_ENABLED !== '1') return off('visual_disabled', 'The visual registry is not enabled on this Matrix (MATRIX_VISUAL_ENABLED=1).');
  const profiles = parseProfiles(env.MATRIX_COMPANION_CLIENTS);
  const names = () => (profiles.ok ? [...profiles.map.keys()] : []);
  if (clientId !== null && clientId !== undefined && clientId !== '') {
    if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) return off('unknown_client', 'That companion computer id is not valid.', { clients: names() });
    if (!profiles.ok) return off('invalid_config', 'MATRIX_COMPANION_CLIENTS is not valid JSON of {id: shellOrigin}. Fix it on the Matrix server.');
    if (!profiles.map.has(clientId)) return off('unknown_client', `No companion computer "${clientId}" is configured on this Matrix. Add it to MATRIX_COMPANION_CLIENTS.`, { clients: names() });
    const origin = profiles.map.get(clientId);
    if (!origin) return off('invalid_config', `The shell origin configured for "${clientId}" is not a valid helper origin (http://vc-shell-<10 hex>.localhost:<port>).`);
    return { enabled: true, shellOrigin: origin, client: clientId };
  }
  if (isDirectLocal(peer, host)) {
    const raw = env.MATRIX_COMPANION_SHELL_ORIGIN;
    if (!raw) return off('not_configured', 'No companion helper is configured for this computer. Set MATRIX_COMPANION_SHELL_ORIGIN (or a MATRIX_COMPANION_CLIENTS profile).', { clients: names() });
    const origin = validShellOrigin(raw);
    if (!origin) return off('invalid_config', 'MATRIX_COMPANION_SHELL_ORIGIN is not a valid helper origin (http://vc-shell-<10 hex>.localhost:<port>).');
    return { enabled: true, shellOrigin: origin, client: null };
  }
  // A remote browser with no explicit profile: the Studio helper is NOT its helper. Setup required.
  return off('client_required', 'This browser is not on the Matrix host. Run matrix-companion on this computer, add its origin to MATRIX_COMPANION_CLIENTS on the Matrix server, and select it as this computer\'s companion.', { clients: names() });
}

function mount(app, { env = process.env } = {}) {
  app.get('/api/companion/config', (req, res) => {
    const q = req.query && req.query.client;
    const out = resolveCompanionConfig({ env, peer: req.socket && req.socket.remoteAddress, host: req.headers.host, clientId: Array.isArray(q) ? '!' : q });
    res.set('Cache-Control', 'no-store').json(out);
  });
}

module.exports = { resolveCompanionConfig, validShellOrigin, parseProfiles, isDirectLocal, mount };
