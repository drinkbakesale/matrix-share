'use strict';
// Render transport for the visual companion. A laptop helper (the only caller) launches ONE
// registered output and then streams it through an opaque, short-lived ticket:
//
//   POST /render/launch?incarnation=...   {outputId, contentRevision, resource}  -> {ticket, mode, entry}
//   ALL  /render/stream/:ticket/<resource...>   (HTTP, SSE, streaming bodies, WebSocket upgrades)
//
// Nothing in a request chooses a file path outside the output's approved root or a network target:
// files are resolved under the output's bundle directory (realpath containment, no hidden or
// secret names), and runtimes are the verified loopback listener bound to the output record
// (exact PID + start time + owning session). Authority is re-checked on every request and, for
// open streams, by a watchdog: revocation, expiry, a dead/recreated session, changed bytes or a
// reused port terminate the stream. The helper token is the only credential; a producer token is
// not render permission. Upstream apps never see Matrix credentials or forwarding identity.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const H = require('./headers');
const records = require('./records');
const { inspectFile } = require('./locators');
const { servesAddress, verifiedAncestry } = require('./probes');
const { scopesFor } = require('./ingest');

const STREAM_PREFIX = '/api/visual/v1/render/stream/';
const TICKET_RE = /^vt_[0-9a-f]{40}$/;
const PREVIEW_ORIGIN_RE = /^http:\/\/[a-z0-9-]{1,80}\.localhost:\d{1,5}$/;
const DIRECT_PREVIEW_ORIGIN = 'http://direct.localhost:1';
const MAX_FILE_BYTES = 200 * 1024 * 1024;

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
});
// Names that are never served as a bundle sibling, whatever their extension.
const SECRET_NAME = /(^|[-_.])(env|secrets?|credentials?|passwords?|tokens?|id_rsa|id_ed25519|private)([-_.]|$)|\.(pem|key|p12|pfx|crt|sqlite|db)$/i;

function terr(status, code, message) { return Object.assign(new Error(message || code), { status, code }); }

function createRender({ registry, auth, now = Date.now, ttlMs = 30 * 60 * 1000, maxTickets = 512, maxStreams = 64, idleMs = 60000, watchdogMs = 1000, memoMs = 750, log = () => {} }) {
  const tickets = new Map();
  let timer = null;

  const revisionOf = o => crypto.createHash('sha256').update(String(o.revision)).digest('hex').slice(0, 16);

  function validResource(resource) {
    if (resource === undefined) return '/';
    if (typeof resource !== 'string' || resource.length > 2048 || !resource.startsWith('/') || resource.startsWith('//') || /[\u0000- \u007f\\]/.test(resource)) {
      throw terr(422, 'invalid_resource', 'resource must be an absolute path on the output');
    }
    return resource;
  }

  // Listener probes are shared by concurrent requests for 200 ms: a page load is one probe, but a
  // replaced process is noticed within a fraction of a second.
  const listenerCache = new Map();
  function listenersOnPort(port, fresh) {
    const hit = listenerCache.get(port);
    if (!fresh && hit && now() - hit.at < 200) return hit.promise;
    const promise = registry.system.listenersOnPort(port);
    listenerCache.set(port, { at: now(), promise });
    promise.catch(() => listenerCache.delete(port));
    return promise;
  }

  async function runtimeOwned(o, { fresh }) {
    const loc = o.locator;
    if (registry.excludedPorts.includes(loc.port)) throw terr(403, 'target_excluded', 'that port is reserved');
    const snap = await registry.snapshot(fresh ? { fresh: true } : { maxAgeMs: 200 });
    const proc = snap.table.get(loc.pid);
    if (!proc || proc.birth !== loc.birth) throw terr(409, 'runtime_gone', 'the runtime process is gone or its port was reused');
    const listeners = await listenersOnPort(loc.port, fresh);
    if (!listeners.some(l => l.pid === loc.pid && servesAddress(l, loc.address))) throw terr(409, 'runtime_gone', 'the runtime no longer owns its listener');
    if (!o.provenance.explicit) {
      const owner = snap.sessions.find(s => s.incarnation === o.ownerIncarnation);
      const panes = owner ? owner.panes.filter(p => p.birth).map(p => ({ pid: p.pid, birth: p.birth })) : [];
      if (!owner || !verifiedAncestry(snap.table, loc.pid, loc.birth, panes)) throw terr(409, 'runtime_unowned', 'the runtime is no longer owned by its session');
    }
  }

  async function fileFresh(o, projectId, t) {
    let info;
    try { info = await inspectFile(o.locator.path, { scopes: scopesFor(registry, registry.store.current(), projectId) }); } catch { throw terr(410, 'missing', 'the file is gone or no longer approved'); }
    if (info.fingerprint !== o.revision) throw terr(409, 'stale_revision', 'the file changed since it was last recorded');
    return info;
  }

  function checkStat(t) {
    let st;
    try { st = fs.statSync(t.realFile); } catch { throw terr(410, 'missing', 'the file is gone'); }
    if (st.size !== t.stat.size || st.mtimeMs !== t.stat.mtimeMs) throw terr(409, 'stale_revision', 'the file changed after launch');
  }

  // Authority that must hold for EVERY use of a ticket (and for open streams).
  async function revalidate(t, { force = false } = {}) {
    // File authority is a cheap stat and may be shared for a moment; runtime authority is always re-proven.
    if (!force && t.mode === 'file' && t.memo && now() - t.memo.at < memoMs) { if (t.memo.err) throw t.memo.err; return; }
    const set = err => { t.memo = { at: now(), err: err || null }; if (err) throw err; };
    try {
      if (t.expiresAt <= now()) throw terr(410, 'ticket_expired', 'render ticket expired');
      await registry.liveByIncarnation(t.incarnation, { maxAgeMs: 1000 });
      const state = registry.store.current();
      const o = state.outputs[t.outputId];
      if (!o || !records.visibleIn(o, t.projectId, t.incarnation)) throw terr(410, 'output_gone', 'the output no longer exists in this session');
      if (records.isCandidate(o)) throw terr(403, 'not_launchable', 'the output is not eligible');
      if (revisionOf(o) !== t.contentRevision) throw terr(409, 'stale_revision', 'the output changed');
      if (t.mode === 'file') checkStat(t); else await runtimeOwned(o, { fresh: false });
    } catch (e) {
      if (e.status) return set(e);
      return set(registry.typed(e));
    }
    return set(null);
  }

  async function authorize(req) {
    const a = auth.authenticate(req.headers.authorization);
    if (!a.cap) throw terr(a.status || 401, a.code || 'unauthenticated', 'valid visual credentials are required');
    if (!a.cap.perms.includes('visual:read')) throw terr(403, 'permission_denied', 'requires visual:read');
    const url = req.originalUrl || req.url;
    const rest = url.slice(STREAM_PREFIX.length);
    const cut = rest.search(/[/?]/);
    const id = cut === -1 ? rest : rest.slice(0, cut);
    let tail = cut === -1 ? '/' : rest.slice(cut);
    if (tail.startsWith('?')) tail = `/${tail}`;
    if (!TICKET_RE.test(id)) throw terr(404, 'unknown_ticket', 'unknown render ticket');
    const t = tickets.get(id);
    if (!t) throw terr(404, 'unknown_ticket', 'unknown render ticket');
    if (t.capId !== a.cap.id) throw terr(403, 'scope_denied', 'ticket belongs to another credential');
    try { registry.checkScope(a.cap, t.projectId, t.incarnation); } catch (e) { throw terr(e.status || 403, e.code || 'scope_denied', e.message); }
    await revalidate(t);
    t.authz = req.headers.authorization;
    return { t, tail };
  }

  function cleanPath(tail) {
    const q = tail.indexOf('?');
    const pathname = q === -1 ? tail : tail.slice(0, q);
    if (!pathname.startsWith('/') || pathname.startsWith('//') || /[\u0000- \u007f\\]/.test(tail) || tail.length > 8192) throw terr(400, 'bad_resource', 'unsupported resource');
    return { pathname, search: q === -1 ? '' : tail.slice(q) };
  }

  // ---- launch -----------------------------------------------------------------------------
  async function launch(cap, query, body) {
    if (!cap || !cap.perms.includes('visual:read')) throw terr(403, 'permission_denied', 'requires visual:read');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw terr(422, 'invalid_body', 'JSON object required');
    for (const k of Object.keys(body)) if (!['outputId', 'contentRevision', 'resource'].includes(k)) throw terr(422, 'unknown_field', `unsupported field ${k}`);
    if (typeof body.outputId !== 'string' || typeof body.contentRevision !== 'string') throw terr(422, 'invalid_body', 'outputId and contentRevision are required');
    const resource = validResource(body.resource);
    const incarnation = query && query.incarnation;
    await registry.liveByIncarnation(incarnation, { maxAgeMs: 0 });
    let state = registry.store.current();
    const sess = state.sessions[incarnation];
    if (!sess) throw terr(404, 'session_unknown', 'unknown session');
    try { registry.checkScope(cap, sess.projectId, incarnation); } catch (e) { throw terr(e.status || 403, e.code || 'scope_denied', e.message); }
    const o = state.outputs[body.outputId];
    if (!o || !records.visibleIn(o, sess.projectId, incarnation)) throw terr(404, 'output_not_found', 'no such output in this session');
    if (records.isCandidate(o)) throw terr(422, 'not_launchable', 'an unconfirmed candidate cannot be rendered');
    if (revisionOf(o) !== body.contentRevision) throw terr(409, 'stale_revision', 'the output changed; refresh the catalog');
    if (o.locator.type === 'url') return { ticket: null, mode: 'external', entry: { url: o.locator.url }, expiresAt: null, note: 'external site: not rendered here' };
    if (o.availability.state !== 'available') {
      throw terr(o.availability.state === 'missing' ? 410 : 409, `output_${o.availability.state}`, `the output is ${o.availability.state}${o.availability.reason ? ` (${o.availability.reason})` : ''}`);
    }

    const t = {
      id: `vt_${crypto.randomBytes(20).toString('hex')}`, capId: cap.id, projectId: sess.projectId, incarnation, outputId: o.id,
      contentRevision: revisionOf(o), expiresAt: now() + ttlMs, streams: new Set(), memo: null, authz: null, mode: null,
    };
    if (o.locator.type === 'file') {
      const info = await fileFresh(o, sess.projectId);
      t.mode = 'file';
      t.realFile = info.path;
      t.root = path.dirname(info.path);
      t.kind = o.kind;
      t.entry = `/${encodeURIComponent(path.basename(info.path))}`;
      t.stat = { size: info.size, mtimeMs: info.mtimeMs };
      if (resource !== '/' && resource !== t.entry) throw terr(422, 'invalid_resource', 'files render at their own entry');
    } else {
      await runtimeOwned(o, { fresh: true });
      t.mode = 'runtime';
      t.target = { address: o.locator.address, port: o.locator.port };
      t.entry = resource === '/' ? o.locator.resource : resource;
    }
    // Re-check after the awaits: a change during launch must not mint a ticket for old authority.
    state = registry.store.current();
    const again = state.outputs[o.id];
    if (!again || revisionOf(again) !== t.contentRevision) throw terr(409, 'stale_revision', 'the output changed during launch');
    if (tickets.size >= maxTickets) gc(true);
    if (tickets.size >= maxTickets) throw terr(503, 'too_many_tickets', 'render ticket limit reached');
    tickets.set(t.id, t);
    ensureWatchdog();
    return { ticket: t.id, mode: t.mode, entry: { resource: t.entry }, expiresAt: t.expiresAt, ...(t.mode === 'runtime' ? { app: { address: t.target.address, port: t.target.port } } : {}) };
  }

  // ---- file serving -----------------------------------------------------------------------
  function resolveFile(t, pathname) {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { throw terr(400, 'bad_resource', 'bad path encoding'); }
    if (/[\u0000-\u001f\u007f\\]/.test(decoded)) throw terr(400, 'bad_resource', 'bad path');
    const segs = decoded.split('/');
    segs.shift();                                   // the leading '/'
    if (segs.length && segs[segs.length - 1] === '') segs.pop();   // a trailing '/' means the entry
    if (segs.length === 0) return t.realFile;
    for (const s of segs) if (s === '' || s === '.' || s === '..' || s.startsWith('.') || SECRET_NAME.test(s)) throw terr(403, 'path_refused', 'that path is not served');
    const joined = path.join(t.root, ...segs);
    let real;
    try { real = fs.realpathSync(joined); } catch { throw terr(404, 'not_found', 'not found'); }
    if (t.kind !== 'html') { if (real !== t.realFile) throw terr(403, 'path_refused', 'only the output itself is served'); return real; }
    if (real !== t.realFile) {
      if (!(real === t.root || real.startsWith(t.root + path.sep))) throw terr(403, 'path_refused', 'outside the output root');
      // symlinks may not alias hidden or secret names inside the root
      if (aliasRefused(t.root, real)) throw terr(403, 'path_refused', 'that path is not served');
      const ext = path.extname(real).toLowerCase();
      if (!MIME[ext]) throw terr(403, 'path_refused', 'that file type is not served');
    }
    return real;
  }

  function serveFile(req, res, t, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw terr(405, 'method_not_allowed', 'files are read-only');
    const real = resolveFile(t, pathname);
    const fd = fs.openSync(real, 'r');
    let closed = false;
    const close = () => { if (!closed) { closed = true; try { fs.closeSync(fd); } catch { /* gone */ } } };
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) throw terr(403, 'path_refused', 'not a servable file');
      if (real === t.realFile && (st.size !== t.stat.size || st.mtimeMs !== t.stat.mtimeMs)) throw terr(409, 'stale_revision', 'the file changed after launch');
      const size = st.size;
      let start = 0; let end = size - 1; let status = 200;
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (!m || (m[1] === '' && m[2] === '')) { close(); res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        if (m[1] === '') { start = Math.max(0, size - Number(m[2])); } else { start = Number(m[1]); if (m[2] !== '') end = Math.min(end, Number(m[2])); }
        if (start > end || start >= size) { close(); res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
      const ext = path.extname(real).toLowerCase();
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': size === 0 ? 0 : end - start + 1,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline', 'Referrer-Policy': 'no-referrer',
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || size === 0) { close(); return res.end(); }
      const stream = fs.createReadStream(null, { fd, start, end, autoClose: false });
      res.on('close', () => { stream.destroy(); close(); });
      stream.on('error', () => { res.destroy(); close(); });
      stream.on('end', close);
      stream.pipe(res);
    } catch (e) { close(); throw e; }
    return undefined;
  }

  // ---- runtime proxy ----------------------------------------------------------------------
  function targetOf(t) {
    const v6 = t.target.address.includes(':');
    const host = v6 ? `[${t.target.address}]` : t.target.address;
    return { address: t.target.address, family: v6 ? 6 : 4, port: t.target.port, origin: `http://${host}:${t.target.port}`, hostHeader: `${host}:${t.target.port}` };
  }

  function previewOriginOf(req) {
    const v = req.headers['x-vc-preview-origin'];
    if (v === undefined) return DIRECT_PREVIEW_ORIGIN;       // a direct (non-helper) caller: nothing to map
    if (typeof v !== 'string' || !PREVIEW_ORIGIN_RE.test(v)) throw terr(400, 'bad_preview_origin', 'a loopback preview origin is required');
    return v;
  }

  // Origin/Referer reach Matrix as x-vc-origin / x-vc-referer (see the helper); on the leg to the
  // app they become the app's own origin, exactly as a direct request from its own page would be.
  function restoreBrowserHeaders(req, headers, target, previewOrigin) {
    const o = req.headers['x-vc-origin'];
    if (typeof o === 'string' && o) headers.origin = o === previewOrigin ? target.origin : o;
    const r = req.headers['x-vc-referer'];
    if (typeof r === 'string' && (r === previewOrigin || r.startsWith(`${previewOrigin}/`))) headers.referer = target.origin + r.slice(previewOrigin.length);
  }

  // The upgrade request to the app is REGENERATED, not echoed: only the handshake essentials and
  // ordinary browser headers survive validation. Anything a caller nominated through Connection,
  // every credential and every forwarding claim is simply never copied.
  const WS_KEEP = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions', 'user-agent', 'accept-language', 'accept-encoding', 'cache-control', 'pragma'];
  function websocketHeaders(req, target, previewOrigin) {
    const out = {};
    for (const n of WS_KEEP) if (typeof req.headers[n] === 'string') out[n] = req.headers[n];
    const cookie = H.appCookieHeader(req.headers.cookie);
    if (cookie) out.cookie = cookie;
    out.host = target.hostHeader;
    out.connection = 'Upgrade';
    out.upgrade = 'websocket';
    restoreBrowserHeaders(req, out, target, previewOrigin);
    return out;
  }

  function trackStream(t, closer) {
    if (t.streams.size >= maxStreams) return null;
    t.streams.add(closer);
    return () => t.streams.delete(closer);
  }

  function proxyHttp(req, res, t, tail) {
    const { pathname } = cleanPath(tail);
    const target = targetOf(t);
    const previewOrigin = previewOriginOf(req);
    const headers = H.upstreamRequestHeaders(req.rawHeaders, { target, previewOrigin });
    restoreBrowserHeaders(req, headers, target, previewOrigin);
    if (req.headers['transfer-encoding'] !== undefined && req.headers['content-length'] === undefined) headers['transfer-encoding'] = 'chunked';
    const ureq = http.request({ host: target.address, family: target.family, port: target.port, method: req.method, path: tail, headers, agent: false });
    const untrack = trackStream(t, () => { ureq.destroy(); res.destroy(); });
    if (!untrack) { ureq.destroy(); throw terr(503, 'too_many_streams', 'too many active requests for this output'); }
    let done = false;
    const finish = () => { if (!done) { done = true; untrack(); } };
    ureq.setTimeout(idleMs, () => ureq.destroy(new Error('idle')));
    ureq.on('error', err => {
      finish();
      if (!res.headersSent) res.status(err.message === 'idle' ? 504 : 502).json({ error: { code: 'upstream_unavailable', message: 'the app did not answer' } });
      else res.destroy();
    });
    ureq.on('response', ures => {
      const { flat, blocked } = H.browserResponseHeaders(ures.rawHeaders, { target, previewOrigin, requestPath: pathname });
      if (blocked) { ures.destroy(); finish(); return res.status(502).json({ error: { code: 'redirect_refused', message: 'redirect to an unauthorized destination was refused' } }); }
      res.writeHead(ures.statusCode, ures.statusMessage, flat);
      ures.pipe(res);
      ures.on('end', finish);
      ures.on('error', () => { finish(); res.destroy(); });
      return undefined;
    });
    res.on('close', () => { if (!res.writableFinished) ureq.destroy(); finish(); });
    req.pipe(ureq);
  }

  // Express handler for /render/stream/:ticket/*  (mounted BEFORE the JSON parser).
  async function handleHttp(req, res) {
    try {
      const { t, tail } = await authorize(req);
      if (t.mode === 'file') return serveFile(req, res, t, cleanPath(tail).pathname);
      return proxyHttp(req, res, t, tail);
    } catch (e) {
      const err = e.status ? e : registry.typed(e);
      if (res.headersSent) { res.destroy(); return undefined; }
      return res.status(err.status || 500).set('Cache-Control', 'no-store').json({ error: { code: err.code || 'error', message: err.message || 'request failed' } });
    }
  }

  // ---- WebSocket --------------------------------------------------------------------------
  function refuse(socket, status, code) {
    const text = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 410: 'Gone', 502: 'Bad Gateway', 503: 'Service Unavailable' }[status] || 'Error';
    const body = JSON.stringify({ error: { code } });
    try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`); } catch { socket.destroy(); }
  }

  async function handleUpgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    let t; let tail;
    try {
      if ((req.headers.upgrade || '').toLowerCase() !== 'websocket') throw terr(400, 'not_websocket', 'only WebSocket upgrades are relayed');
      ({ t, tail } = await authorize(req));
      if (t.mode !== 'runtime') throw terr(400, 'not_websocket', 'files do not upgrade');
      cleanPath(tail);
      previewOriginOf(req);
    } catch (e) { const err = e.status ? e : registry.typed(e); return refuse(socket, err.status || 500, err.code || 'error'); }
    const target = targetOf(t);
    const previewOrigin = previewOriginOf(req);
    const headers = websocketHeaders(req, target, previewOrigin);
    const ureq = http.request({ host: target.address, family: target.family, port: target.port, method: 'GET', path: tail, headers, agent: false });
    let usock = null;
    const untrack = trackStream(t, () => { ureq.destroy(); if (usock) usock.destroy(); socket.destroy(); });
    if (!untrack) { ureq.destroy(); return refuse(socket, 503, 'too_many_streams'); }
    socket.on('close', () => { untrack(); ureq.destroy(); if (usock) usock.destroy(); });
    ureq.setTimeout(idleMs, () => ureq.destroy());
    ureq.on('error', () => { if (!usock) refuse(socket, 502, 'upstream_unavailable'); else socket.destroy(); });
    ureq.on('response', ures => {
      const { flat } = H.browserResponseHeaders(ures.rawHeaders, { target, previewOrigin, requestPath: '/' });
      let text = `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage}\r\n`;
      for (let i = 0; i < flat.length; i += 2) text += `${flat[i]}: ${flat[i + 1]}\r\n`;
      socket.write(`${text}Connection: close\r\n\r\n`);
      ures.pipe(socket);
    });
    ureq.on('upgrade', (ures, upstreamSocket, upstreamHead) => {
      usock = upstreamSocket;
      ureq.setTimeout(0);
      upstreamSocket.setTimeout(0);
      upstreamSocket.on('error', () => socket.destroy());
      let text = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (let i = 0; i < ures.rawHeaders.length; i += 2) {
        const n = ures.rawHeaders[i].toLowerCase();
        if (n === 'set-cookie') { const c = H.rewriteSetCookie(ures.rawHeaders[i + 1]); if (c) text += `${ures.rawHeaders[i]}: ${c}\r\n`; continue; }
        if (n.startsWith('x-matrix') || n.startsWith('x-vc-')) continue;
        text += `${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(`${text}\r\n`);
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      upstreamSocket.on('close', () => socket.destroy());
    });
    ureq.end();
    return undefined;
  }

  // ---- watchdog: expiry, revocation and lost bindings terminate open streams ---------------
  function closeStreams(t) { for (const c of [...t.streams]) { try { c(); } catch { /* closed */ } } t.streams.clear(); }

  function gc(force) {
    for (const [id, t] of tickets) {
      if (t.expiresAt <= now() || (force && t.streams.size === 0 && now() - (t.lastUse || 0) > 60000)) { closeStreams(t); tickets.delete(id); }
    }
  }

  async function sweep() {
    gc(false);
    for (const [id, t] of tickets) {
      if (t.streams.size === 0) continue;
      let bad = false;
      if (t.authz) {
        const a = auth.authenticate(t.authz);
        if (!a.cap || a.cap.id !== t.capId) bad = true;
        else { try { registry.checkScope(a.cap, t.projectId, t.incarnation); } catch { bad = true; } }
      }
      if (!bad) { try { await revalidate(t, { force: true }); } catch { bad = true; } }
      if (bad) { closeStreams(t); tickets.delete(id); }
    }
  }

  function ensureWatchdog() {
    if (timer) return;
    let running = false;
    timer = setInterval(() => { if (running) return; running = true; sweep().catch(e => log(`[render] sweep: ${e && e.code}`)).finally(() => { running = false; }); }, watchdogMs);
    timer.unref();
  }

  function dispose() { if (timer) clearInterval(timer); timer = null; for (const t of tickets.values()) closeStreams(t); tickets.clear(); }

  return { launch, handleHttp, handleUpgrade, handles: req => typeof req.url === 'string' && req.url.startsWith(STREAM_PREFIX), dispose, sweep, STREAM_PREFIX, size: () => tickets.size };
}

// A symlink inside the approved root must not alias a hidden or secret name: the canonical target's
// path components (relative to the root) get the same exclusions as the requested ones.
function aliasRefused(root, real) {
  return path.relative(root, real).split(path.sep).some(s => s.startsWith('.') || SECRET_NAME.test(s));
}

module.exports = { aliasRefused, createRender, STREAM_PREFIX, TICKET_RE };
