'use strict';
// Catalog change notifications as a header-authenticated fetch stream (text/event-stream).
//
// A subscription is for one validated context (project + live session incarnation). It carries
// only revision/health notices and heartbeats - never an output choice; clients fetch the catalog
// to resolve. A subscriber is notified only when what ITS context can see changed (another
// session's private outputs never produce a notice). Every delivery and every heartbeat first
// re-authenticates the credential, re-checks its project scope and re-validates the incarnation,
// so a revoked/expired token or an ended/recreated session closes the stream instead of receiving
// anything - at the latest on the next heartbeat. Clients and buffered bytes are bounded; a slow
// reader is disconnected.

const crypto = require('crypto');
const records = require('./records');

// Fingerprint of everything a context can see, without volatile poll timestamps or the shared
// project revision (which other sessions' private changes also advance).
function visibleFingerprint(state, projectId, incarnation) {
  const view = records.catalogView(state, { projectId, incarnation, session: { name: '' }, identity: {}, health: {}, observed: new Map() });
  const slim = o => [o.id, o.kind, o.title, o.variant, o.owner, o.provenance.strength, o.availability.state, o.availability.reason, o.eligible, o.revisionObservedAt, o.contentRevision];
  const body = JSON.stringify([view.outputs.map(slim), view.candidates.map(slim), view.preferences, view.selectedOutputId, view.resolutionReason, view.availability, view.notices]);
  return crypto.createHash('sha256').update(body).digest('hex');
}

function createEventHub({ registry, auth, heartbeatMs = 2000, maxClients = 32, maxBufferedBytes = 64 * 1024, now = Date.now }) {
  const clients = new Set();
  let timer = null;

  function send(c, event, data) {
    if (c.closed) return;
    if (c.res.writableLength > maxBufferedBytes) { close(c, 'slow_client'); return; }
    c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function close(c, reason) {
    if (c.closed) return;
    c.closed = true;
    clients.delete(c);
    try { c.res.write(`event: closed\ndata: ${JSON.stringify({ reason })}\n\n`); } catch { /* socket gone */ }
    try { c.res.end(); } catch { /* socket gone */ }
    if (clients.size === 0) stop();
  }

  function revisionOf(projectId) {
    try { return registry.store.current().projects[projectId].revision; } catch { return null; }
  }

  function healthNotice() {
    const h = registry.health;
    return { state: h.state, lastSuccessAt: h.lastSuccessAt, reasons: h.reasons };
  }

  function fingerprintOf(c) {
    try { return visibleFingerprint(registry.store.current(), c.projectId, c.incarnation); } catch { return null; }
  }

  // -> true when the subscription may still receive data; otherwise closes it.
  async function stillAuthorized(c, maxAgeMs) {
    const a = auth.authenticate(c.authorization);
    if (!a.cap) { close(c, a.code || 'unauthenticated'); return false; }
    try { registry.checkScope(a.cap, c.projectId, c.incarnation); } catch { close(c, 'scope_denied'); return false; }
    try {
      await registry.liveByIncarnation(c.incarnation, { maxAgeMs });
    } catch (e) {
      close(c, e.code === 'stale_binding' ? 'incarnation_changed' : 'probe_unavailable');
      return false;
    }
    return !c.closed;
  }

  // Deliveries to one client run in order, each validated immediately before it is written.
  function deliver(c, build) {
    c.chain = c.chain.then(async () => {
      if (c.closed || !(await stillAuthorized(c, 0))) return;
      const msg = build();
      if (msg) send(c, msg.event, msg.data);
    }).catch(() => close(c, 'delivery_failed'));
  }

  const onChange = ({ projectId }) => {
    for (const c of clients) {
      if (c.projectId !== projectId) continue;
      deliver(c, () => {
        const fp = fingerprintOf(c);
        if (fp === null || fp === c.fingerprint) return null; // nothing this context can see changed
        c.fingerprint = fp;
        return { event: 'catalog', data: { revision: revisionOf(projectId), health: healthNotice() } };
      });
    }
  };
  const onHealth = ({ projectId }) => {
    for (const c of clients) if (c.projectId === projectId) deliver(c, () => ({ event: 'health', data: { revision: revisionOf(projectId), health: healthNotice() } }));
  };

  async function beat() {
    for (const c of [...clients]) {
      if (!(await stillAuthorized(c, Math.min(1000, heartbeatMs)))) continue;
      send(c, 'heartbeat', { revision: revisionOf(c.projectId), at: now() });
    }
  }

  function start() {
    if (timer) return;
    registry.events.on('change', onChange);
    registry.events.on('health', onHealth);
    timer = setInterval(() => { beat().catch(() => {}); }, heartbeatMs);
    timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    registry.events.off('change', onChange);
    registry.events.off('health', onHealth);
  }

  // Called after the route authenticated the request and resolved the context.
  function subscribe(req, res, { projectId, incarnation }) {
    if (clients.size >= maxClients) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const c = { req, res, projectId, incarnation, authorization: req.headers.authorization, closed: false, chain: Promise.resolve() };
    c.fingerprint = fingerprintOf(c);
    clients.add(c);
    res.write(`retry: ${heartbeatMs}\n\n`);
    // Reconnect resync: the current revision; gaps are recovered by fetching the catalog.
    send(c, 'resync', { revision: revisionOf(projectId), health: healthNotice() });
    const drop = () => { if (!c.closed) { c.closed = true; clients.delete(c); if (clients.size === 0) stop(); } };
    req.on('close', drop);
    res.on('error', drop);
    start();
    return true;
  }

  function dispose() {
    for (const c of [...clients]) close(c, 'shutdown');
    stop();
  }

  return { subscribe, dispose, size: () => clients.size, beat };
}

module.exports = { createEventHub, visibleFingerprint };
