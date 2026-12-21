'use strict';
// Device pairing: who may use Matrix at all. Anything that can reach Matrix can type into Claude, so
// only two kinds of request pass:
//   * from this Mac itself: loopback peer AND loopback Host AND no proxy headers. Tailscale Serve also
//     arrives on loopback, but under the tailnet name, so it does not count as local.
//   * from a paired device: the HttpOnly cookie issued when it redeemed a one-time code.
// Codes are issued only by a program on this Mac (scripts/matrix-pair writes the request file); there is
// no network route that issues one. Codes and tokens are stored as SHA-256 only and never logged.
// Cross-origin browser requests are refused separately and earlier (lib/visual/ingress-guard.js).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE = 'matrix_device';
const COOKIE_MAX_AGE_S = 400 * 24 * 3600; // the longest browsers keep a cookie
const CODE_TTL_MS = 10 * 60 * 1000;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TOKEN_RE = /^mxd_[0-9a-f]{64}$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'tailscale-user-login'];

// Reachable without a device cookie. Matched case-sensitively on purpose: a differently-cased spelling
// is not on the list and therefore needs the cookie.
//   /api/eink/v1, /api/visual/v1  their own bearer credentials on every route
//   /o/                           an unguessable single-file link
//   /control, manifest, icons, sw static files only; browsers fetch the manifest without cookies
//   /hold-to-talk.js              dictation script the /control page loads from the root
const OPEN_PREFIXES = ['/api/eink/v1/', '/api/visual/v1/', '/control/', '/o/'];
const OPEN_PATHS = new Set(['/control', '/manifest.json', '/icon-192.png', '/icon-512.png', '/sw.js', '/hold-to-talk.js', '/api/pair/claim']);

// The static file server resolves "..", so /control/../desktop.js is desktop.js: a path with a dot
// segment, plain or encoded, is never exempt.
function isOpen(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return false; }
  if (decoded.split(/[\\/]/).some(part => part === '.' || part === '..')) return false;
  return OPEN_PATHS.has(urlPath) || OPEN_PREFIXES.some(p => urlPath.startsWith(p));
}

const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const devicesFile = home => path.join(home, 'devices.json');
const codeFile = home => path.join(home, 'device-pair-code.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err; // a damaged store must be seen, not silently replaced
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const normalizeCode = raw => String(raw || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

// Local operator: a new code replaces any unused earlier one.
function issueCode(home, { now = Date.now } = {}) {
  fs.mkdirSync(home, { recursive: true });
  const code = Array.from(crypto.randomBytes(8), b => ALPHABET[b % 32]).join('');
  writeJson(codeFile(home), { hash: hash(code), expiresAt: now() + CODE_TTL_MS });
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const listDevices = home => readJson(devicesFile(home), []).map(({ id, name, createdAt }) => ({ id, name, createdAt }));

function removeDevice(home, id) {
  const devices = readJson(devicesFile(home), []);
  const kept = id === '--all' ? [] : devices.filter(d => d.id !== id);
  if (kept.length !== devices.length) writeJson(devicesFile(home), kept);
  return devices.length - kept.length;
}

// -> { token, id } or null. Single use, 10 minutes. Wrong guesses deliberately do not cancel the code, or
// anyone on the network could stop every pairing; 40 random bits cannot be guessed in that time.
function redeem(home, code, name, now) {
  const pending = readJson(codeFile(home), null);
  if (!pending) return null;
  const discard = () => fs.rmSync(codeFile(home), { force: true });
  if (now() > pending.expiresAt) { discard(); return null; }
  if (hash(normalizeCode(code)) !== pending.hash) return null;
  discard();
  const token = `mxd_${crypto.randomBytes(32).toString('hex')}`;
  const id = crypto.randomBytes(4).toString('hex');
  const devices = readJson(devicesFile(home), []);
  devices.push({ id, name: String(name || 'device').replace(/[^\x20-\x7e]/g, '').slice(0, 60), hash: hash(token), createdAt: new Date(now()).toISOString() });
  writeJson(devicesFile(home), devices);
  return { token, id };
}

function isThisMac(req) {
  return LOOPBACK.has(req.socket && req.socket.remoteAddress)
    && LOCAL_HOST.test(String(req.headers.host || ''))
    && !PROXY_HEADERS.some(h => req.headers[h] !== undefined);
}

function cookieToken(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) {
      const value = part.slice(i + 1).trim();
      if (TOKEN_RE.test(value)) return value;
    }
  }
  return null;
}

const PAIR_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair this device · Matrix</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#050807;color:#d6f5dc;font:16px/1.5 -apple-system,system-ui,sans-serif}
main{width:min(22rem,100% - 3rem)}h1{font-size:1.25rem}code{background:#12201a;padding:.1rem .35rem;border-radius:4px;white-space:nowrap}
input,button{box-sizing:border-box;width:100%;font:inherit;padding:.75rem;border-radius:8px;border:1px solid #2b5a3c;margin-top:.75rem}
input{background:#0a0f0a;color:#d6f5dc;text-transform:uppercase;letter-spacing:.15em;text-align:center}
button{background:#1f7a45;color:#fff}p[role=alert]{color:#ffb4a8;min-height:1.5em}
</style></head><body><main>
<h1>Pair this device</h1>
<p>On the Mac that runs Matrix, run <code>matrix pair</code> and enter the code here.</p>
<form id="f"><input id="c" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" aria-label="Pairing code" required>
<button type="submit">Pair</button></form><p role="alert" id="e"></p>
<script>
document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const out = document.getElementById('e');
  out.textContent = '';
  try {
    const r = await fetch('/api/pair/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: document.getElementById('c').value, name: navigator.platform || 'browser' }) });
    if (r.ok) return location.reload();
    out.textContent = (await r.json()).error;
  } catch (err) { out.textContent = 'Could not reach Matrix: ' + err.message; }
});
</script></main></body></html>`;

function createDeviceAuth({ home, express, now = Date.now, log = line => console.log(line) }) {
  let cache = { stamp: null, hashes: new Set() };
  // Re-read only when the file changes, so `matrix unpair` takes effect on the next request.
  function pairedHashes() {
    let stat;
    try { stat = fs.statSync(devicesFile(home)); } catch (err) {
      if (err.code === 'ENOENT') return new Set();
      throw err;
    }
    const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    if (stamp !== cache.stamp) cache = { stamp, hashes: new Set(readJson(devicesFile(home), []).map(d => d.hash)) };
    return cache.hashes;
  }

  function allows(req) {
    if (isThisMac(req)) return true;
    const token = cookieToken(req);
    return !!token && pairedHashes().has(hash(token));
  }

  // Who is asking: 'local' for this Mac, the paired device's id for a phone, null otherwise.
  function deviceOf(req) {
    if (isThisMac(req)) return 'local';
    const token = cookieToken(req);
    if (!token) return null;
    const d = readJson(devicesFile(home), []).find(x => x.hash === hash(token));
    return d ? d.id : null;
  }

  const claim = [express.json({ limit: '2kb' }), (req, res) => {
    const paired = redeem(home, req.body && req.body.code, req.body && req.body.name, now);
    const from = String((req.socket && req.socket.remoteAddress) || '').slice(0, 60);
    if (!paired) {
      log(`[pairing] refused a code from=${from}`);
      return res.status(403).json({ error: 'That code is wrong or expired. Run matrix pair for a new one.' });
    }
    log(`[pairing] paired device ${paired.id} from=${from}`);
    const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
    res.set('Set-Cookie', `${COOKIE}=${paired.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_S}${secure ? '; Secure' : ''}`);
    res.json({ ok: true, id: paired.id });
  }];

  function middleware(req, res, next) {
    if (isOpen(req.path) || allows(req)) return next();
    res.set({ 'Cache-Control': 'no-store', 'X-Matrix-Pair': 'required' });
    if (req.method === 'GET' && String(req.headers.accept || '').includes('text/html')) return res.status(401).type('html').send(PAIR_PAGE);
    return res.status(401).json({ error: 'this device is not paired with Matrix' });
  }

  // ws verifyClient: the terminal socket is a shell, so it takes the same check.
  const guardSocket = next => (info, cb) => {
    // A throw here is outside Express and would end the process: refuse and say why instead.
    let allowed = false;
    try { allowed = allows(info.req); } catch (err) {
      log(`[pairing] cannot read the paired devices, refusing the socket: ${err.message}`);
      return cb(false, 500, 'pairing store unreadable');
    }
    if (!allowed) return cb(false, 401, 'pairing required');
    return next(info, cb);
  };

  // Mount order matters: the claim route must exist before anything that could shadow it.
  function mount(app) {
    app.use(middleware);
    app.post('/api/pair/claim', claim);
  }

  return { mount, allows, guardSocket, deviceOf };
}

module.exports = { isThisMac, createDeviceAuth, issueCode, listDevices, removeDevice, COOKIE };
