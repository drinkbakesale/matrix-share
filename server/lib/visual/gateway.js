'use strict';
// Visual companion preview gateway (phase 1, slice 1 feasibility spike).
//
// One loopback HTTP listener serves every registered output on its own browser hostname,
// <label>.localhost:<port>, so each output is a separate origin AND a separate cookie site
// (Chromium refuses Domain=localhost cookies, so no output can scope a cookie to its siblings or to
// a control origin). Requests are routed by the exact Host header to an explicitly registered
// numeric loopback upstream; nothing in a request can choose the target. Access needs an
// output-scoped session credential obtained through a single-use launch ticket.
//
// Nothing here is mounted on Matrix's own listeners and nothing starts it by default: it is created
// only by the explicit spike launcher (scripts/visual-spike) or by tests.

const http = require('http');
const crypto = require('crypto');
const { parseTarget, defaultExcludedPorts } = require('./targets');
const { createGrantStore } = require('./grants');
const H = require('./headers');

const LAUNCH_PATH = '/__vc/launch';
const RESERVED_PREFIX = '/__vc/';
const ID = /^[a-z0-9]{1,24}$/;

function createPreviewGateway({
  bind = '127.0.0.1',
  port = 0,
  now = Date.now,
  ticketTtlMs,
  sessionTtlMs,
  excludedPorts = defaultExcludedPorts(),
  upstreamIdleMs = 60000,
  maxConnections = 512,
  maxActivePerOutput = 256,
  log = (line) => console.error(line),
} = {}) {
  if (bind !== '127.0.0.1' && bind !== '::1') throw new Error('the preview gateway binds loopback only');
  const grants = createGrantStore({ now, ticketTtlMs, sessionTtlMs });
  const nonce = crypto.randomBytes(3).toString('hex');
  const outputs = new Map();      // id -> { id, generation, target, hostname, origin }
  const byHost = new Map();       // "<hostname>:<port>" -> id
  const lastGeneration = new Map(); // id -> generation; monotonic even across revoke
  const active = new Map();       // id -> Set<() => void>  (closers for in-flight traffic)
  let listenPort = null;

  const server = http.createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 20000, requestTimeout: 120000 });
  server.maxConnections = maxConnections;

  const note = (msg) => { try { log(`[visual-gateway] ${msg}`); } catch { /* logging never breaks a request */ } };

  function track(id, closer) {
    let set = active.get(id);
    if (!set) { set = new Set(); active.set(id, set); }
    if (set.size >= maxActivePerOutput) return null;
    set.add(closer);
    return () => set.delete(closer);
  }

  function closeActive(id) {
    const set = active.get(id);
    if (!set) return 0;
    const n = set.size;
    for (const closer of [...set]) { try { closer(); } catch { /* already closed */ } }
    set.clear();
    return n;
  }

  function resolveHost(hostHeader) {
    if (typeof hostHeader !== 'string') return null;
    const id = byHost.get(hostHeader.toLowerCase());
    return id ? outputs.get(id) : null;
  }

  function register({ id, target }) {
    if (listenPort === null) throw new Error('listen() before registering outputs');
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('output id must be 1-24 lowercase letters or digits');
    const t = parseTarget(target, { excludedPorts: [...excludedPorts, listenPort] });
    if (!t.ok) throw new Error(`target refused: ${t.reason}`);
    const prev = outputs.get(id);
    const generation = (lastGeneration.get(id) || 0) + 1;
    lastGeneration.set(id, generation);
    if (prev) { grants.revokeOutput(id); closeActive(id); byHost.delete(prev.hostname + ':' + listenPort); }
    const hostname = `vc-${id}-${nonce}.localhost`;
    const out = { id, generation, target: t, hostname, origin: `http://${hostname}:${listenPort}` };
    outputs.set(id, out);
    byHost.set(`${hostname}:${listenPort}`, id);
    note(`registered output=${id} generation=${generation} upstream=${t.hostHeader}`);
    return { id, generation, origin: out.origin };
  }

  function revoke(id) {
    const out = outputs.get(id);
    if (!out) return false;
    outputs.delete(id);
    byHost.delete(`${out.hostname}:${listenPort}`);
    grants.revokeOutput(id);
    const closed = closeActive(id);
    note(`revoked output=${id} closed=${closed}`);
    return true;
  }

  function issueTicket(id) {
    const out = outputs.get(id);
    if (!out) return { ok: false, reason: 'unknown output' };
    const t = grants.issueTicket(id, out.generation);
    if (!t.ok) return t;
    return { ok: true, output: id, origin: out.origin, launchUrl: `${out.origin}${LAUNCH_PATH}?t=${t.token}`, expiresAt: t.expiresAt };
  }

  // ---- HTTP -------------------------------------------------------------------------------
  function deny(res, status, reason, extra = {}) {
    if (res.headersSent) { res.destroy(); return; }
    const body = JSON.stringify({ error: reason });
    res.writeHead(status, {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...extra,
    });
    res.end(body);
  }

  // A browser request into a preview must come from that preview itself, or be a navigation
  // (top-level or frame) that a user or the companion started. Cross-site subresource, fetch and
  // form traffic from another output or site is refused before the upstream is contacted.
  function browserAllowed(req, out) {
    const origin = req.headers.origin;
    if (origin !== undefined) return origin === out.origin;
    const site = req.headers['sec-fetch-site'];
    if (site === undefined || site === 'same-origin' || site === 'none') return true;
    return (req.method === 'GET' || req.method === 'HEAD') && req.headers['sec-fetch-mode'] === 'navigate';
  }

  function handleLaunch(req, res, out, query) {
    const tickets = query.getAll('t');
    if (req.method !== 'GET' || tickets.length !== 1 || [...query.keys()].length !== 1) {
      return deny(res, 400, 'malformed launch request');
    }
    const r = grants.redeemTicket(tickets[0], out.id, out.generation);
    if (!r.ok) {
      note(`launch refused output=${out.id} reason=${r.reason}`);
      return deny(res, r.reason === 'expired' || r.reason === 'unknown' ? 410 : 403, 'launch ticket is not valid');
    }
    const s = grants.mintSession(out.id, out.generation);
    if (!s.ok) return deny(res, 503, s.reason);
    note(`launch redeemed output=${out.id} generation=${out.generation}`);
    res.writeHead(303, {
      Location: '/',
      'Set-Cookie': `${H.SESSION_COOKIE}=${s.token}; Path=/; Max-Age=${s.maxAgeSeconds}; HttpOnly; Secure; SameSite=None`,
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Length': '0',
    });
    res.end();
  }

  server.on('request', (req, res) => {
    const out = resolveHost(req.headers.host);
    if (!out) return deny(res, 404, 'unknown preview host');
    if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) return deny(res, 400, 'origin-form request target required');
    const q = req.url.indexOf('?');
    const pathname = q === -1 ? req.url : req.url.slice(0, q);
    if (pathname === LAUNCH_PATH) return handleLaunch(req, res, out, new URLSearchParams(q === -1 ? '' : req.url.slice(q + 1)));
    if (pathname.startsWith(RESERVED_PREFIX)) return deny(res, 404, 'reserved path');
    if (!browserAllowed(req, out)) { note(`cross-site request refused output=${out.id}`); return deny(res, 403, 'cross-site request refused'); }
    if (!grants.checkSessions(H.sessionValues(req.headers.cookie), out.id, out.generation)) return deny(res, 401, 'preview session required');
    proxy(req, res, out, pathname);
  });

  function proxy(req, res, out, pathname) {
    const t = out.target;
    const headers = H.upstreamRequestHeaders(req.rawHeaders, { target: t, previewOrigin: out.origin });
    // Transfer-Encoding was removed as hop-by-hop. A body that arrived chunked (with no length)
    // must be re-framed explicitly: Node only chunks some methods by default, and would otherwise
    // send e.g. a DELETE body unframed. Content-Length, when given, is forwarded unchanged.
    if (req.headers['transfer-encoding'] !== undefined && req.headers['content-length'] === undefined) {
      headers['transfer-encoding'] = 'chunked';
    }
    const ureq = http.request({ host: t.address, family: t.family, port: t.port, method: req.method, path: req.url, headers, agent: false });
    const untrack = track(out.id, () => { ureq.destroy(); req.socket.destroy(); });
    if (!untrack) { ureq.destroy(); return deny(res, 503, 'too many active requests for this output'); }
    let done = false;
    const finish = () => { if (!done) { done = true; untrack(); } };
    ureq.setTimeout(upstreamIdleMs, () => ureq.destroy(new Error('upstream idle timeout')));
    ureq.on('error', (err) => {
      finish();
      if (!res.headersSent) deny(res, err.message === 'upstream idle timeout' ? 504 : 502, 'upstream unavailable');
      else res.destroy();
    });
    ureq.on('response', (ures) => {
      const { flat, blocked } = H.browserResponseHeaders(ures.rawHeaders, { target: t, previewOrigin: out.origin, requestPath: pathname });
      if (blocked) {
        ures.destroy();
        finish();
        note(`redirect refused output=${out.id}`);
        return deny(res, 502, 'redirect to an unauthorized destination was refused');
      }
      res.writeHead(ures.statusCode, ures.statusMessage, flat);
      ures.pipe(res);
      ures.on('end', finish);
      ures.on('error', () => { finish(); res.destroy(); });
    });
    // Client gone before the response finished: stop the upstream work too.
    res.on('close', () => { if (!res.writableFinished) ureq.destroy(); finish(); });
    req.pipe(ureq);
  }

  // ---- WebSocket upgrades -----------------------------------------------------------------
  function refuseUpgrade(socket, status, reason) {
    const text = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 502: 'Bad Gateway', 503: 'Service Unavailable' }[status] || 'Error';
    const body = JSON.stringify({ error: reason });
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const out = resolveHost(req.headers.host);
    if (!out) return refuseUpgrade(socket, 404, 'unknown preview host');
    if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//') || req.url.startsWith(RESERVED_PREFIX)) return refuseUpgrade(socket, 404, 'reserved or invalid path');
    if ((req.headers.upgrade || '').toLowerCase() !== 'websocket') return refuseUpgrade(socket, 400, 'only WebSocket upgrades are proxied');
    if (req.headers.origin !== out.origin) { note(`websocket origin refused output=${out.id}`); return refuseUpgrade(socket, 403, 'WebSocket origin must be the preview origin'); }
    if (!grants.checkSessions(H.sessionValues(req.headers.cookie), out.id, out.generation)) return refuseUpgrade(socket, 401, 'preview session required');
    const t = out.target;
    const headers = H.upstreamRequestHeaders(req.rawHeaders, { target: t, previewOrigin: out.origin, keepUpgrade: true });
    const ureq = http.request({ host: t.address, family: t.family, port: t.port, method: 'GET', path: req.url, headers, agent: false });
    let usock = null;
    const untrack = track(out.id, () => { ureq.destroy(); if (usock) usock.destroy(); socket.destroy(); });
    if (!untrack) { ureq.destroy(); return refuseUpgrade(socket, 503, 'too many active connections for this output'); }
    socket.on('close', () => { untrack(); ureq.destroy(); if (usock) usock.destroy(); });
    ureq.setTimeout(upstreamIdleMs, () => ureq.destroy());
    ureq.on('error', () => { if (!usock) refuseUpgrade(socket, 502, 'upstream unavailable'); else socket.destroy(); });
    ureq.on('response', (ures) => {
      // The upstream declined the upgrade: relay its answer and close.
      const { flat } = H.browserResponseHeaders(ures.rawHeaders, { target: t, previewOrigin: out.origin, requestPath: '/' });
      let headText = `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage}\r\n`;
      for (let i = 0; i < flat.length; i += 2) headText += `${flat[i]}: ${flat[i + 1]}\r\n`;
      socket.write(headText + 'Connection: close\r\n\r\n');
      ures.pipe(socket);
    });
    ureq.on('upgrade', (ures, upstreamSocket, upstreamHead) => {
      usock = upstreamSocket;
      ureq.setTimeout(0);
      upstreamSocket.setTimeout(0);
      upstreamSocket.on('error', () => socket.destroy());
      let headText = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (let i = 0; i < ures.rawHeaders.length; i += 2) {
        const n = ures.rawHeaders[i].toLowerCase();
        if (n === 'set-cookie') {
          const c = H.rewriteSetCookie(ures.rawHeaders[i + 1]);
          if (c) headText += `${ures.rawHeaders[i]}: ${c}\r\n`;
          continue;
        }
        headText += `${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(headText + '\r\n');
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      upstreamSocket.on('close', () => socket.destroy());
    });
    ureq.end();
  });

  server.on('clientError', (err, socket) => {
    const status = err && err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
    if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    else socket.destroy();
  });

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host: bind }, () => {
        server.off('error', reject);
        listenPort = server.address().port;
        resolve({ port: listenPort, address: server.address().address });
      });
    });
  }

  function close() {
    for (const id of [...outputs.keys()]) revoke(id);
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  return {
    listen, close, register, revoke, issueTicket,
    output: (id) => { const o = outputs.get(id); return o ? { id: o.id, generation: o.generation, origin: o.origin, upstream: o.target.hostHeader } : null; },
    outputs: () => [...outputs.values()].map(o => ({ id: o.id, generation: o.generation, origin: o.origin })),
    port: () => listenPort,
    server,
    grantTtl: { ticketMs: grants.ticketTtlMs, sessionMs: grants.sessionTtlMs },
    activeCount: (id) => (active.get(id) ? active.get(id).size : 0),
    tableSizes: () => grants.size(),
  };
}

module.exports = { createPreviewGateway, LAUNCH_PATH };
