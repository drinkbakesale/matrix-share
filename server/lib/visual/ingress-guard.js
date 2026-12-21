'use strict';
// Browser-ingress guard for Matrix's own listeners (main HTTP listener, terminal WebSocket upgrades
// and the e-ink TLS listener). Installed ahead of every static file, parser and route, so a refused
// request causes no parsing, filesystem work, command or state change.
//
// Matrix's legacy routes have no browser-origin authorization, so any page the user opens (a
// generated web app on localhost:5173, a preview origin, a rebinding DNS name) could otherwise
// drive /api/send, start or kill sessions, upload files, relay, notify or open the terminal socket.
// CORS response headers would not stop those effects; this guard refuses the request instead.
//
// Rules, for requests that carry any browser marker (Origin, Sec-Fetch-Site or Referer):
//   * the Host must be one of this Mac's control names (loopback, its hostname, its interface
//     addresses, the detected Tailscale name, MATRIX_TRUSTED_HOSTS) -> blocks DNS rebinding;
//   * an Origin must be exactly the request's own Host on a trusted name, or listed in
//     MATRIX_TRUSTED_ORIGINS / the detected Tailscale HTTPS origin; "null" is refused;
//   * without Origin, Fetch Metadata must say same-origin or none (typed URL, bookmark); a
//     cross-site or same-site request is allowed only as a top-level GET navigation to one of
//     Matrix's own static pages (exact path match), so links into Matrix still open it;
//   * with only a Referer (old browsers), the Referer's origin must pass the Origin rule.
// Requests with none of those markers are not from a browser page (the hook, the relay, the RM2,
// curl) and pass unchanged to their existing authentication and network checks.
// Forwarding headers (X-Forwarded-Host, Forwarded) are never consulted.

const os = require('os');
const { execFile: realExecFile } = require('child_process');

// Matrix's static pages, the only targets a cross-site link may open (server/public/*.html).
const NAVIGABLE_PAGES = new Set(['/', '/index.html', '/desktop.html', '/control', '/control/', '/control/index.html']);

function splitList(v) {
  return String(v || '').split(',').map(s => s.trim()).filter(Boolean);
}

function hostnameOf(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader || hostHeader.length > 255) return null;
  try {
    const u = new URL(`http://${hostHeader}`);
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    return { hostname: u.hostname.replace(/^\[|\]$/g, '').toLowerCase(), host: u.host.toLowerCase() };
  } catch { return null; }
}

const TAILSCALE_BINS = ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

const BRIDGE_PATH = /^\/api\/visual\/v1\/browser\/bridge\/(hello|poll|result|claim|inventory)$/;

function createIngressGuard({
  env = process.env,
  trustedHosts = [],
  trustedOrigins = [],
  interfaces = os.networkInterfaces,
  hostname = os.hostname,
  detectTailscale = env.MATRIX_DETECT_TAILSCALE !== '0',
  execFile = realExecFile,
  tailscaleRetryMs = 15000,
  tailscaleMaxAttempts = 40,
  log = (line) => console.error(line),
} = {}) {
  const hosts = new Set(['localhost', '127.0.0.1', '::1']);
  const origins = new Set();
  const addHost = (h) => { if (h) hosts.add(String(h).replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()); };
  const addOrigin = (o) => { try { origins.add(new URL(o).origin.toLowerCase()); } catch { /* ignored: not an origin */ } };
  try {
    const name = hostname();
    addHost(name);
    const short = name.replace(/\.local$/i, '');
    addHost(short); addHost(`${short}.local`);
  } catch { /* no hostname */ }
  try {
    for (const list of Object.values(interfaces() || {})) {
      for (const a of list || []) addHost(String(a.address).split('%')[0]);
    }
  } catch { /* no interfaces */ }
  for (const h of [...trustedHosts, ...splitList(env.MATRIX_TRUSTED_HOSTS)]) addHost(h);
  for (const o of [...trustedOrigins, ...splitList(env.MATRIX_TRUSTED_ORIGINS)]) addOrigin(o);

  // Tailscale Serve reaches Matrix at https://<machine>.<tailnet>.ts.net. Read-only detection of
  // this machine's own MagicDNS name; until it answers (or when Tailscale is absent) only the
  // configured names apply. A failed attempt (tailscaled still starting at boot, a slow or
  // timed-out call) is retried, so one bad moment does not lock Tailscale devices out until restart.
  if (detectTailscale) {
    let attempts = 0;
    const detect = () => {
      attempts += 1;
      const retry = () => {
        if (attempts >= tailscaleMaxAttempts) { log(`[ingress] tailscale name not detected after ${attempts} attempts`); return; }
        const t = setTimeout(detect, tailscaleRetryMs);
        if (t && typeof t.unref === 'function') t.unref();
      };
      try {
        // The Tailscale Mac app does not put `tailscale` on PATH; its bundled CLI is tried on alternate attempts.
        const bin = TAILSCALE_BINS[(attempts - 1) % TAILSCALE_BINS.length];
        execFile(bin, ['status', '--json'], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
          if (err) return retry();
          try {
            const self = JSON.parse(stdout).Self;
            const dns = self && self.DNSName;
            if (typeof dns === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)+\.?$/i.test(dns)) {
              const name = dns.replace(/\.$/, '').toLowerCase();
              addHost(name); addOrigin(`https://${name}`);
              return;
            }
          } catch { /* unreadable status: retried */ }
          retry();
        }).on('error', () => {});
      } catch { /* no tailscale binary */ }
    };
    detect();
  }

  function hostTrusted(hostHeader) {
    const h = hostnameOf(hostHeader);
    return !!h && hosts.has(h.hostname);
  }

  // An explicitly trusted origin (configured or the detected Tailscale HTTPS name, whose TLS is
  // terminated by Tailscale Serve), or exactly this request's own scheme, Host and port.
  function originAllowed(origin, hostHeader, encrypted) {
    let u;
    try { u = new URL(origin); } catch { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (origins.has(u.origin.toLowerCase())) return true;
    if (u.protocol !== (encrypted ? 'https:' : 'http:')) return false;
    const h = hostnameOf(hostHeader);
    return !!h && u.host.toLowerCase() === h.host && hosts.has(h.hostname);
  }

  // -> null when allowed, else a short reason.
  function assess(req, { upgrade = false } = {}) {
    const hd = req.headers;
    const origin = hd.origin;
    const site = hd['sec-fetch-site'];
    const referer = hd.referer;
    const encrypted = !!(req.socket && req.socket.encrypted);
    if (origin === undefined && site === undefined && referer === undefined) return null;
    if (!hostTrusted(hd.host)) return 'untrusted Host';
    if (origin !== undefined) {
      if (origin === 'null') return 'opaque origin';
      // The paired focus bridge is a browser extension (Origin chrome-extension://<32 letters>). It is
      // let through for its three POST routes ONLY (the Host check above still applies); the route
      // then requires its own bridge credential AND that browser's exact pinned extension origin.
      if (req.method === 'POST' && BRIDGE_PATH.test(String(req.url || '').split('?')[0]) && /^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return null;
      return originAllowed(origin, hd.host, encrypted) ? null : 'foreign origin';
    }
    if (site !== undefined) {
      if (site === 'same-origin' || site === 'none') return null;
      // Only an exact, case-sensitive match on Matrix's own static page paths (query ignored).
      // A deny-prefix test would disagree with Express's case-insensitive routing (/API/...).
      const pathname = String(req.url || '/').split('?')[0];
      const navigation = !upgrade && (req.method === 'GET' || req.method === 'HEAD')
        && hd['sec-fetch-mode'] === 'navigate' && hd['sec-fetch-dest'] === 'document'
        && NAVIGABLE_PAGES.has(pathname);
      return navigation ? null : `${site} request`;
    }
    let refOrigin;
    try { refOrigin = new URL(referer).origin; } catch { return 'malformed referer'; }
    return originAllowed(refOrigin, hd.host, encrypted) ? null : 'foreign referer';
  }

  function record(req, reason) {
    const path = String(req.url || '/').split('?')[0].slice(0, 120);
    // The refused Host and the peer address, so a refused device can be identified (printable characters only).
    const host = String((req.headers && req.headers.host) || '').replace(/[^\x21-\x7e]/g, '?').slice(0, 100);
    const from = String((req.socket && req.socket.remoteAddress) || '').slice(0, 60);
    try { log(`[ingress] refused ${req.method} ${path} (${reason}) host=${host} from=${from}`); } catch { /* never breaks a request */ }
  }

  function middleware(req, res, next) {
    const reason = assess(req);
    if (!reason) return next();
    record(req, reason);
    const body = JSON.stringify({ error: 'cross-origin browser request refused' });
    res.writeHead(403, {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store', 'X-Matrix-Ingress': 'refused', Vary: 'Origin, Sec-Fetch-Site',
    });
    res.end(body);
  }

  // ws verifyClient(info, cb): runs before the handshake is accepted.
  function verifyClient(info, cb) {
    const reason = assess(info.req, { upgrade: true });
    if (!reason) return cb(true);
    record(info.req, `${reason}, WebSocket`);
    return cb(false, 403, 'Forbidden', { 'X-Matrix-Ingress': 'refused' });
  }

  return { middleware, verifyClient, assess, hostTrusted, originAllowed, trusted: () => ({ hosts: [...hosts], origins: [...origins] }) };
}

module.exports = { createIngressGuard };
