'use strict';
// Explicitly started visual-companion spike: a loopback control page (demo) plus the preview
// gateway. Normal Matrix startup never loads this module.
//
// Control listener routes (all on http://127.0.0.1:<controlPort>, loopback only):
//   GET  /                         demo page (no secrets in it)
//   GET  /demo.js                  demo script
//   GET  /api/visual-spike/outputs paired: registered outputs and configured external sites
//   POST /api/visual-spike/grants  paired: issue a launch ticket for one output
// "Paired" means the X-VC-Pairing header carries the spike's local pairing secret (never a URL
// parameter). Browser calls must come from the exact control origin; the JSON content type forces
// a CORS preflight that this server never approves, so no other origin can call these routes.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createPreviewGateway } = require('./gateway');

const DEMO_HTML = path.join(__dirname, 'demo', 'index.html');
const DEMO_JS = path.join(__dirname, 'demo', 'demo.js');

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Validates a control-side call. -> null when allowed, else [status, reason].
function controlCheck(req, { pairingSecret, trustedOrigins }) {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (origin !== undefined && !trustedOrigins.has(origin)) return [403, 'origin is not the spike control origin'];
  if (origin === undefined && site !== undefined && site !== 'same-origin' && site !== 'none') return [403, 'cross-site request refused'];
  if (!sameSecret(req.headers['x-vc-pairing'], pairingSecret)) return [401, 'pairing required'];
  return null;
}

async function createSpike({
  registrations = [],
  externalSites = [],
  pairingSecret = crypto.randomBytes(24).toString('base64url'),
  controlPort = 0,
  gatewayPort = 0,
  now,
  ticketTtlMs,
  sessionTtlMs,
  excludedPorts,
  upstreamIdleMs,
  log = (line) => console.error(line),
} = {}) {
  const gateway = createPreviewGateway({ port: gatewayPort, now, ticketTtlMs, sessionTtlMs, excludedPorts, upstreamIdleMs, log });
  await gateway.listen();
  const control = http.createServer({ maxHeaderSize: 16 * 1024 });
  await new Promise((resolve, reject) => { control.once('error', reject); control.listen({ port: controlPort, host: '127.0.0.1' }, resolve); });
  const cport = control.address().port;
  const controlOrigin = `http://127.0.0.1:${cport}`;
  const trustedOrigins = new Set([controlOrigin, `http://localhost:${cport}`]);
  const sites = externalSites.map((s, i) => {
    const u = new URL(s.url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('external sites must be http(s) URLs');
    return { id: s.id || `site${i + 1}`, label: s.label || u.host, url: u.href };
  });
  for (const r of registrations) gateway.register(r);

  const send = (res, status, body, type = 'application/json', extra = {}) => {
    const text = type === 'application/json' ? JSON.stringify(body) : body;
    res.writeHead(status, {
      'Content-Type': type, 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', ...extra,
    });
    res.end(text);
  };

  control.on('request', async (req, res) => {
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${cport}` && host !== `localhost:${cport}`) return send(res, 421, { error: 'unknown host' });
    const pathname = (req.url || '/').split('?')[0];
    try {
      if (req.method === 'GET' && pathname === '/') {
        return send(res, 200, fs.readFileSync(DEMO_HTML, 'utf8'), 'text/html; charset=utf-8', {
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src http: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          'X-Frame-Options': 'DENY',
        });
      }
      if (req.method === 'GET' && pathname === '/demo.js') return send(res, 200, fs.readFileSync(DEMO_JS, 'utf8'), 'text/javascript; charset=utf-8');
      if (pathname === '/api/visual-spike/outputs' && req.method === 'GET') {
        const bad = controlCheck(req, { pairingSecret, trustedOrigins });
        if (bad) return send(res, bad[0], { error: bad[1] });
        return send(res, 200, { outputs: gateway.outputs(), externalSites: sites });
      }
      if (pathname === '/api/visual-spike/grants' && req.method === 'POST') {
        const bad = controlCheck(req, { pairingSecret, trustedOrigins });
        if (bad) return send(res, bad[0], { error: bad[1] });
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON body required' });
        let body;
        try { body = JSON.parse(await readBody(req, 1024)); } catch { return send(res, 400, { error: 'invalid JSON body' }); }
        const r = gateway.issueTicket(body && body.output);
        if (!r.ok) return send(res, r.reason === 'unknown output' ? 404 : 503, { error: r.reason });
        return send(res, 200, { output: r.output, origin: r.origin, launchUrl: r.launchUrl, expiresAt: r.expiresAt });
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 500, { error: 'internal error' });
    }
  });

  return {
    gateway,
    controlOrigin,
    controlPort: cport,
    gatewayPort: gateway.port(),
    pairingSecret,
    close: async () => {
      await gateway.close();
      await new Promise((resolve) => { control.close(() => resolve()); control.closeAllConnections(); });
    },
  };
}

module.exports = { createSpike, controlCheck };
