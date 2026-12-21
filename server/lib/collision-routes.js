'use strict';
// HTTP surface of the same-file collision feature.
//
//   GET  /api/collisions                    current collisions, handoff operations and evidence health
//   POST /api/collisions/:id/handoff        {keeper, revision}: start a handoff to the chosen keeper
//   POST /api/collisions/:id/dismiss        {revision}: hide that revision of a collision
//
// The two writes can type into Claude sessions, so they come from a Matrix page only (the full
// Origin, scheme, host and port, must be this server's own: the same check the task confirmations
// use), as small JSON with exactly the named keys. Anything rejected touches no state and calls
// no session. A stale revision is a 409; an unknown collision a 404.

const express = require('express');
const { sameOrigin } = require('./task-routes');

const BODY_LIMIT = '1kb';
const ID = /^[0-9a-f]{16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function exactKeys(body, keys) {
  return body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(body, k));
}

function mount(app, { service }) {
  app.get('/api/collisions', async (req, res) => {
    try { res.set('Cache-Control', 'no-store').json({ ok: true, ...(await service.snapshot()) }); } catch (err) {
      res.status(503).json({ ok: false, unavailable: true, error: `collision tracking is unavailable: ${String(err.message || err)}` });
    }
  });

  const guard = (req, res, next) => {
    if (!sameOrigin(req)) return res.status(403).json({ ok: false, error: 'collision actions come from a Matrix page only' });
    if (!req.is('application/json')) return res.status(415).json({ ok: false, error: 'send JSON' });
    return next();
  };
  const parse = express.json({ limit: BODY_LIMIT, strict: true });
  const idOf = (req, res) => {
    if (ID.test(req.params.id)) return req.params.id;
    res.status(404).json({ ok: false, error: 'no such collision' });
    return null;
  };

  app.post('/api/collisions/:id/handoff', guard, parse, async (req, res) => {
    const id = idOf(req, res); if (!id) return;
    const body = req.body;
    if (!exactKeys(body, ['keeper', 'revision']) || typeof body.keeper !== 'string' || !UUID.test(body.keeper) || typeof body.revision !== 'string' || !/^[0-9a-f]{16}$/.test(body.revision)) {
      return res.status(400).json({ ok: false, error: 'a handoff is {keeper, revision} and nothing else; keeper is a conversation id' });
    }
    try {
      const out = await service.request({ id, keeper: body.keeper, revision: body.revision });
      return res.status(out.status).json(out.body);
    } catch (err) { return res.status(500).json({ ok: false, error: String(err.message || err) }); }
  });

  app.post('/api/collisions/:id/dismiss', guard, parse, async (req, res) => {
    const id = idOf(req, res); if (!id) return;
    const body = req.body;
    if (!exactKeys(body, ['revision']) || typeof body.revision !== 'string' || !/^[0-9a-f]{16}$/.test(body.revision)) {
      return res.status(400).json({ ok: false, error: 'a dismissal is {revision} and nothing else' });
    }
    try {
      const out = await service.dismiss({ id, revision: body.revision });
      return res.status(out.status).json(out.body);
    } catch (err) { return res.status(500).json({ ok: false, error: String(err.message || err) }); }
  });

  // Body-parser failures answer as JSON, not HTML.
  app.use('/api/collisions', (err, req, res, next) => {
    if (!err) return next();
    const status = err.type === 'entity.too.large' ? 413 : 400;
    res.status(status).json({ ok: false, error: status === 413 ? 'request too large' : 'malformed JSON' });
  });
}

module.exports = { mount };
