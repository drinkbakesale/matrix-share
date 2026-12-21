'use strict';
// HTTP surface for the visual registry: /api/visual/v1/*.
//
// Order per request: bounded JSON parse (64 KiB) -> Origin check -> header-only capability auth ->
// handler. Cookies and query-string credentials are never consulted, so a browser request needs
// both a trusted Origin and a non-cookie Authorization header (the CSRF barrier). Requests with no
// browser markers (CLI producers, the hook) are allowed only with their own scoped token. No CORS
// approval is ever sent. No route proxies URLs or issues codes. Two routes touch files by opaque
// output id only: /files/thumbnail returns the bytes of one recorded revision (visual:read), and
// /files/action asks the Matrix host's OS to open or reveal that file (visual:write; the single
// process-launching behaviour, a fixed /usr/bin/open argument array - see file-ops.js).

const express = require('express');
const { VisualError } = require('./registry');

const BODY_LIMIT = '64kb';

function sendError(res, err) {
  const status = err.status || 500;
  res.status(status).set('Cache-Control', 'no-store').json({ error: { code: err.code || 'error', message: err.message || 'request failed' } });
}

function browserMarked(req) {
  return req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || req.headers.referer !== undefined;
}

function isLoopback(req) {
  const a = String((req.socket && req.socket.remoteAddress) || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function isTailnet(req) {
  const a = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(a);
  if (m) return Number(m[1]) >= 64 && Number(m[1]) <= 127;
  return /^fd7a:115c:a1e0:/i.test(a);
}

function createRouter({ registry, auth, hub, originAllowed, unavailable, render, browser, files, alerts }) {
  const router = express.Router();

  // A broken store/auth still answers every visual route with a typed error, never a healthy empty.
  router.use((req, res, next) => {
    const down = unavailable && unavailable();
    if (down) return sendError(res, new VisualError(503, down.code, down.message));
    return next();
  });

  router.use((req, res, next) => {
    const origin = req.headers.origin;
    // The focus bridge is a browser extension: its Origin is chrome-extension://<id>, which is never a
    // Matrix origin. It is exempt from THIS check only and must pass the stricter per-browser check
    // (exact pinned origin + its own bridge credential) in the handler.
    if (req.path.startsWith('/browser/bridge/')) return next();
    if (origin !== undefined) {
      if (origin === 'null' || !originAllowed(origin, req.headers.host, !!(req.socket && req.socket.encrypted))) {
        return sendError(res, new VisualError(403, 'origin_refused', 'request origin is not trusted'));
      }
    }
    return next();
  });

  // Render streams carry raw app bodies, so they are routed before (and never touched by) the
  // bounded JSON parser. They authenticate with the helper's header credential per request.
  if (render) router.all(/^\/render\/stream\/.*/, (req, res) => render.handleHttp(req, res));

  router.use(express.json({ limit: BODY_LIMIT, strict: true, type: () => true }));
  router.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return sendError(res, new VisualError(413, 'body_too_large', 'request body exceeds 64 KiB'));
    if (err) return sendError(res, new VisualError(400, 'invalid_json', 'request body is not valid JSON'));
    return next();
  });

  function authed(perm) {
    return (req, res, next) => {
      const a = auth.authenticate(req.headers.authorization);
      if (!a.cap) return sendError(res, new VisualError(a.status || 401, a.code || 'unauthenticated', 'valid visual credentials are required'));
      if (perm && !a.cap.perms.includes(perm)) return sendError(res, new VisualError(403, 'permission_denied', `requires ${perm}`));
      req.visualCap = a.cap;
      return next();
    };
  }

  const wrap = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => sendError(res, registry.typed(e)));
  // Read routes also say how healthy discovery is when they fail, so a client can tell "this
  // session is gone" from "the source of truth is unreachable" and keep what it already shows.
  const wrapRead = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => {
    const err = registry.typed(e);
    let discovery = null;
    try { discovery = registry.health; } catch { discovery = null; }
    res.status(err.status || 500).set('Cache-Control', 'no-store').json({ error: { code: err.code || 'error', message: err.message || 'request failed' }, discovery });
  });
  const body = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  function contextQuery(req) {
    const q = req.query || {};
    if (typeof q.incarnation === 'string') return { incarnation: q.incarnation };
    if (typeof q.session === 'string') return { name: q.session };
    throw new VisualError(422, 'invalid_binding', 'pass ?incarnation=<id> (or ?session=<name> for the initial lookup)');
  }

  // Pairing redemption. A browser needs a trusted Origin (checked above); a non-browser caller
  // must be on this machine. Issuance is not reachable over HTTP at all.
  router.post('/pair', wrap(async (req, res) => {
    // A laptop helper redeems over the tailnet with no browser markers: allowed only when it
    // announces itself and arrives from a Tailscale address (CGNAT 100.64/10 or the ULA fd7a:115c:a1e0::/48).
    const helper = req.headers['x-vc-pair-client'] === 'helper' && !browserMarked(req) && isTailnet(req);
    if (!browserMarked(req) && !isLoopback(req) && !helper) throw new VisualError(403, 'local_only', 'pairing from the network requires a trusted browser origin');
    if (browserMarked(req) && req.headers.origin === undefined) throw new VisualError(403, 'origin_required', 'browser pairing requires an Origin header');
    const r = await auth.redeem(body(req).code);
    if (!r.ok) throw new VisualError(r.status, r.code, 'pairing code was not accepted');
    res.status(201).set('Cache-Control', 'no-store').json({ token: r.token, capability: r.capability });
  }));

  router.post('/companion', authed('visual:read'), wrapRead(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await registry.companion(req.visualCap, contextQuery(req), req.body === undefined ? {} : req.body));
  }));

  router.post('/render/launch', authed('visual:read'), wrap(async (req, res) => {
    if (!render) throw new VisualError(404, 'not_found', 'rendering is not available');
    const q = contextQuery(req);
    if (!q.incarnation) throw new VisualError(422, 'invalid_binding', 'pass ?incarnation=<id>');
    try { res.set('Cache-Control', 'no-store').json(await render.launch(req.visualCap, q, body(req))); } catch (e) {
      if (e && e.status && !(e instanceof VisualError)) throw new VisualError(e.status, e.code || 'error', e.message);
      throw e;
    }
  }));

  if (files) {
    const reauthOf = req => () => auth.authenticate(req.headers.authorization);
    router.post('/files/action', authed('visual:write'), wrap(async (req, res) => {
      res.set('Cache-Control', 'no-store').json(await files.perform(req.visualCap, body(req), { reauth: reauthOf(req) }));
    }));
    router.post('/files/thumbnail', authed('visual:read'), wrap(async (req, res) => {
      const t = await files.thumbnail(req.visualCap, body(req), { reauth: reauthOf(req) });
      res.status(200).set({
        'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'attachment', 'Content-Security-Policy': "sandbox; default-src 'none'",
        'X-Thumb-Kind': t.kind, 'X-Thumb-Mime': t.mime,
      }).send(t.bytes);
    }));
  }

  router.get('/catalog', authed('visual:read'), wrapRead(async (req, res) => {
    const cat = await registry.catalog(req.visualCap, contextQuery(req));
    // The session's pending alert (identity and re-validated explicit target) rides on the lookup a deliberate
    // selection already makes. A failure here must never fail the catalog.
    if (alerts && req.query && typeof req.query.session === 'string') {
      try { cat.alert = alerts.current(cat.binding); } catch { cat.alert = null; }
    }
    res.set('Cache-Control', 'no-store').json(cat);
  }));

  router.post('/outputs', authed(null), wrap(async (req, res) => {
    const r = await registry.register(req.visualCap, body(req));
    res.status(r.status).set('Cache-Control', 'no-store').json(r.body);
  }));

  router.put('/primary', authed('visual:write'), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await registry.setPrimary(req.visualCap, body(req)));
  }));

  router.delete('/primary', authed('visual:write'), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await registry.clearPrimary(req.visualCap, body(req)));
  }));

  router.post('/view', authed('visual:write'), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await registry.view(req.visualCap, body(req)));
  }));

  router.delete('/outputs/:id', authed('visual:write'), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await registry.forget(req.visualCap, { ...body(req), outputId: req.params.id }));
  }));

  router.get('/events', authed('visual:read'), wrap(async (req, res) => {
    const q = contextQuery(req);
    if (!q.incarnation) throw new VisualError(422, 'invalid_binding', 'subscriptions require ?incarnation=<id>');
    const { live, projectId } = await registry.contextFor(req.visualCap, q);
    if (!hub.subscribe(req, res, { projectId, incarnation: live.incarnation })) throw new VisualError(503, 'too_many_subscribers', 'subscription limit reached');
  }));

  if (browser) {
    // Browser reuse (see docs/browser-reuse.md). Producers and the companion use visual credentials;
    // the bridge uses its own scoped credential and can reach only /browser/bridge/*.
    router.post('/browser/observe', authed('visual:produce'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.observe(req.visualCap, body(req))); }));
    router.post('/browser/open', authed(null), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.open(req.visualCap, body(req))); }));
    router.get('/browser/references', authed('visual:read'), wrapRead(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.references(req.visualCap, req.query || {})); }));
    router.post('/browser/references/hide', authed('visual:write'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.hide(req.visualCap, body(req))); }));
    router.post('/browser/focus', authed('visual:write'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.focus(req.visualCap, body(req))); }));
    router.post('/browser/surface', authed('visual:write'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.surfaceRegister(req.visualCap, body(req))); }));
    router.post('/browser/surface/release', authed('visual:write'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.surfaceRelease(req.visualCap, body(req))); }));
    router.post('/browser/placement/accept', authed('visual:write'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.placementAccept(req.visualCap, body(req))); }));
    router.post('/browser/placement', authed('visual:write'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.placementSelect(req.visualCap, body(req))); }));
    router.post('/browser/placement/status', authed('visual:read'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.placementStatus(req.visualCap, body(req))); }));
    router.post('/browser/open-tab', authed('visual:write'), wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.openTab(req.visualCap, body(req))); }));
    router.post('/browser/bridge/inventory', wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.bridgeInventory(req, body(req))); }));
    router.post('/browser/bridge/claim', wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.bridgeClaim(req, body(req))); }));
    router.post('/browser/bridge/hello', wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.bridgeHello(req, body(req))); }));
    router.post('/browser/bridge/poll', wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.bridgePoll(req, body(req))); }));
    router.post('/browser/bridge/result', wrap(async (req, res) => { res.set('Cache-Control', 'no-store').json(await browser.bridgeResult(req, body(req))); }));
  }

  router.use((req, res) => sendError(res, new VisualError(404, 'not_found', 'unknown visual route')));
  return router;
}

module.exports = { createRouter, sendError };
