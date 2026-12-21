// HTTP surface of the text apps: six POST routes below /api/eink/v1/apps.
// Only the paired tablet's device capability may call them. They never touch
// tmux, Matrix sessions or the controller's state.
const express = require('express');
const { AppError } = require('./service');

const ROUTES = {
  '/messages/conversations': 'conversations',
  '/messages/thread': 'thread',
  '/messages/send': 'send',
  '/messages/send-status': 'sendStatus',
  '/web/search': 'search',
  '/web/open': 'open',
};
const MAX_BODY = '48kb'; // a request must pass the travel gateway's 64 KiB bound with room for headers

function createAppsRouter({ service, auth, health = null }) {
  const router = express.Router();

  // Refusals come before the body is read or any provider is touched.
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.originalUrl.includes('?')) {
      const q = req.query || {};
      if ('token' in q || 'access_token' in q) return res.status(400).json({ error: 'credentials are not accepted in URLs', code: 'credentials_in_url' });
      return res.status(400).json({ error: 'the text apps take no query strings', code: 'query_refused' });
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'cross-site request refused', code: 'cross_site' });
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch { /* malformed origin */ }
      if (host !== req.headers.host) return res.status(403).json({ error: 'cross-origin request refused', code: 'cross_origin' });
    }
    // Health of the Mac side, for scripts/textapps-preflight: only from this Mac, only with the Mac's own
    // hook capability, never through a proxy or the travel gateway. It reads no message and sends nothing.
    if (req.path === '/health') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only', code: 'method' });
      const a = req.socket.remoteAddress || '';
      const local = (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'];
      const hv = auth.verify(req.headers.authorization);
      if (hv.error) return res.status(hv.status).json({ error: hv.error, code: 'unauthorized' });
      if (hv.scope !== 'hook' || !local || !health) return res.status(403).json({ error: 'the health check is answered only to this Mac', code: 'forbidden' });
      return health().then((h) => res.json(h), (err) => res.status(500).json({ error: err.message, code: 'internal' }));
    }
    const method = ROUTES[req.path.replace(/\/+$/, '')];
    if (!method) return res.status(404).json({ error: 'unknown text app endpoint', code: 'unknown_endpoint' });
    if (req.method !== 'POST') return res.status(405).json({ error: 'the text apps accept POST only', code: 'method' });
    const v = auth.verify(req.headers.authorization);
    if (v.error) return res.status(v.status).json({ error: v.error, code: 'unauthorized' });
    if (v.scope !== 'device') return res.status(403).json({ error: `this ${v.scope} capability may not use the tablet apps`, code: 'forbidden' });
    req.textApp = method;
    next();
  });
  router.use(express.json({ limit: MAX_BODY, strict: true, type: () => true }));
  router.use((req, res, next) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).json({ error: 'the request body must be a JSON object', code: 'invalid' });
    next();
  });

  router.post(/.*/, async (req, res) => {
    // A request the tablet abandons (Back, Cancel, a newer request) stops the Mac's work for it.
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    try {
      const out = await service[req.textApp](req.body, { signal: abort.signal });
      if (!res.writableEnded && !abort.signal.aborted) res.json(out);
    } catch (err) {
      if (abort.signal.aborted || res.headersSent) return;
      if (err instanceof AppError) return res.status(err.status).json({ error: err.message, code: err.code });
      console.error('[textapps] request failed:', err);
      res.status(500).json({ error: `internal error: ${err.message}`, code: 'internal' });
    }
  });

  // Body-parser failures (oversize, malformed JSON) are explicit JSON 4xx.
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const big = err.type === 'entity.too.large';
    res.status(big ? 413 : 400).json({ error: big ? 'payload too large' : 'malformed request body', code: big ? 'too_large' : 'invalid' });
  });
  return router;
}

module.exports = { createAppsRouter, ROUTES };
