// Laptop-to-tablet input relay for the e-ink service.
//
// The laptop helper never talks to the tablet. It talks to this Mac (the Mac
// Studio that runs Matrix) over the same pinned TLS/Tailscale ingress the
// tablet already uses, with a narrowly scoped `input` capability that is bound
// at issue time to exactly one device token. The tablet opens an outbound SSE
// stream here with its existing device token and this module fans ordered
// event batches onto it. Nothing is persisted and nothing is ever replayed:
// pointer traffic is ephemeral by design and must not leak into the durable
// snapshot/draft/replay machinery next door.
//
// Two scopes, two disjoint sets of routes:
//   device only   GET  /input/device/events     the tablet's SSE input stream
//                 POST /input/device/status     its readiness + acknowledgement
//   input only    POST /input/lease             take exclusive control
//                 POST /input/events            ordered batch
//                 POST /input/release           give control back
//                 GET  /input/status            what the relay knows
//
// This module never runs a shell, never touches tmux and never starts a
// session. It is mounted ahead of the session-collector gate so a stalled tmux
// cannot block control of the Messages and Web apps.
const crypto = require('crypto');
const express = require('express');

// Bounds, documented here and reported verbatim to the helper as
// `queue_limit` on GET /input/status.
//
// QUEUE_LIMIT is the number of *events* one subscriber may have waiting when
// its transport is backed up. A batch that does not fit is refused whole (the
// helper keeps its sequence and may retry); when there is no room left at all
// the lease is cancelled with a visible reason rather than silently dropping
// input. CHUNK caps how many queued events go into one SSE message.
const QUEUE_LIMIT = 256;
const CHUNK = 64;
// A batch bigger than the queue itself can never fit, so it is refused on
// capacity grounds (which names the free slots) rather than on size; the size
// limit above that only exists to bound the work of validating one request.
const MAX_BATCH_EVENTS = QUEUE_LIMIT + 64;
const MAX_TEXT_BYTES = 1024;
const MAX_LEASE_ID = 64;

// The acknowledgement deadline. The laptop helper holds the same deadline
// locally and independently (it must release even when the network is gone);
// here it ends a lease whose delivered input the tablet has stopped
// acknowledging. Every other way control can be lost - the stream closing, the
// tablet reporting it is no longer ready, a new device generation, a revoked
// capability, an overflowing queue - is observed directly and acted on at once
// rather than waited out.
const LEASE_DEADLINE_MS = 1500;
const SWEEP_MS = 150;

const KINDS = new Set(['move', 'button', 'wheel', 'text', 'key', 'release']);
const BUTTONS = new Set(['left', 'right', 'middle']);
const MAX_WHEEL = 100000;

const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const short = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, n) : null);

// Request hygiene shared with the rest of the e-ink API (router.js uses the
// same two functions, so the input routes cannot drift away from it).
function guard(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if ('token' in req.query || 'access_token' in req.query) return res.status(400).json({ error: 'credentials are not accepted in URLs' });
  if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'cross-site request refused' });
  const origin = req.headers.origin;
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch { /* malformed origin */ }
    if (host !== req.headers.host) return res.status(403).json({ error: 'cross-origin request refused' });
  }
  return next();
}

// Scope gate. A capability of the wrong scope is 403, never 404: an input
// helper must be told it is talking to the right server with the wrong key.
function scopeGate(auth, ...scopes) {
  return (req, res, next) => {
    const v = auth.verify(req.headers.authorization);
    if (v.error) return res.status(v.status).json({ error: v.error });
    if (!scopes.includes(v.scope)) return res.status(403).json({ error: `this ${v.scope} capability may not do that` });
    req.einkScope = v.scope;
    req.einkTokenId = v.id;
    req.einkDeviceTokenId = v.device_token_id || null;
    return next();
  };
}

function validateEvent(e, geometry) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'each event must be an object';
  if (!isInt(e.seq) || e.seq < 1) return 'each event needs a positive integer sequence';
  if (typeof e.kind !== 'string' || !KINDS.has(e.kind)) return 'unknown event kind';
  switch (e.kind) {
    case 'move':
      if (!isInt(e.x) || !isInt(e.y)) return 'a move needs integer x and y';
      if (!geometry) return 'the tablet has not reported its geometry';
      if (e.x < 0 || e.y < 0 || e.x >= geometry.w || e.y >= geometry.h) return 'a coordinate lies outside the tablet';
      break;
    case 'button':
      if (typeof e.button !== 'string' || !BUTTONS.has(e.button)) return 'unknown pointer button';
      if (typeof e.down !== 'boolean') return 'a button needs down true or false';
      break;
    case 'wheel': {
      // A trackpad produces fractional notches, so a wheel delta is any finite
      // number; only the magnitude is bounded. The tablet decides what a notch
      // means - the relay does not rewrite payloads.
      const dx = e.dx === undefined ? 0 : e.dx;
      const dy = e.dy === undefined ? 0 : e.dy;
      if (typeof dx !== 'number' || typeof dy !== 'number' || !Number.isFinite(dx) || !Number.isFinite(dy)) return 'a wheel needs numeric dx/dy';
      if (Math.abs(dx) > MAX_WHEEL || Math.abs(dy) > MAX_WHEEL) return 'a wheel delta is out of range';
      break;
    }
    case 'text':
      // Whatever the native key event carried, byte-for-byte: tabs, newlines
      // and non-US characters are text the tablet must receive unchanged.
      if (typeof e.text !== 'string' || e.text.length === 0) return 'committed text must be a non-empty string';
      if (Buffer.byteLength(e.text, 'utf8') > MAX_TEXT_BYTES) return 'committed text is too long for one event';
      break;
    case 'key':
      // The tablet owns the special-key vocabulary; the relay only bounds it.
      if (typeof e.key !== 'string' || !/^[A-Za-z0-9 _.+-]{1,32}$/.test(e.key)) return 'a special key needs a name';
      if (e.mods !== undefined && (!Array.isArray(e.mods) || e.mods.length > 8
        || e.mods.some((m) => typeof m !== 'string' || !/^[A-Za-z]{1,12}$/.test(m)))) return 'unknown key modifier';
      break;
    case 'release':
      break;
    default:
      return 'unknown event kind';
  }
  return null;
}

function createInput({ auth, now = () => Date.now(), log = (m) => console.log(`[eink-input] ${m}`) }) {
  // One entry per paired tablet, keyed by its device token id. Everything here
  // is in memory: a restart is a fresh generation that inherits no lease.
  const devices = new Map();

  function deviceState(id) {
    let d = devices.get(id);
    if (!d) {
      d = {
        id,
        subscribers: [],
        status: { generation: null, app: null, orientation: null, geometry: null, ready: false, last_sequence: 0, focus_generation: null, app_generation: null },
        heartbeat_at: null,
        lease: null,
        last_sequence: 0,
        reason: null,
      };
      devices.set(id, d);
    }
    return d;
  }

  const live = (d) => d.subscribers.filter((s) => !s.closed);
  const depthOf = (d) => live(d).reduce((m, s) => Math.max(m, s.pending.length), 0);

  function writeTo(sub, event, data) {
    if (sub.closed) return false;
    let more;
    try {
      more = sub.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      sub.closed = true;
      return false;
    }
    if (!more) sub.needDrain = true;
    return more;
  }

  // Write queued events out while the transport takes them. The first write
  // after a drain goes straight to the socket, so a healthy tablet never has a
  // queue depth at all; depth only grows once the socket has stopped
  // accepting bytes, which is exactly the backpressure this bound exists for.
  function flush(sub) {
    while (sub.pending.length && !sub.needDrain && !sub.closed) {
      const chunk = sub.pending.splice(0, CHUNK);
      writeTo(sub, 'input-events', { lease: sub.pendingLease, generation: sub.pendingGeneration, events: chunk });
    }
  }

  function dropQueued(d) {
    d.subscribers.forEach((s) => { s.pending.length = 0; s.pendingLease = null; s.pendingGeneration = null; });
  }

  // Ending a lease always (a) throws away anything still queued for it, so
  // nothing can be replayed later, and (b) tells the tablet why.
  function cancel(d, reason) {
    const L = d.lease;
    if (!L) return null;
    d.lease = null;
    d.last_sequence = L.last_seq;
    d.reason = reason;
    dropQueued(d);
    live(d).forEach((s) => writeTo(s, 'input-release', { lease: L.id, generation: L.generation, reason }));
    log(`lease ${L.id} on device ${d.id} ended: ${reason}`);
    return L;
  }

  function tokenRows() {
    const rows = new Map();
    let list;
    try {
      list = auth.list();
    } catch {
      return null; // an unreadable token store is handled by verify() on the next request
    }
    list.forEach((t) => rows.set(t.id, t));
    return rows;
  }

  const dead = (row) => !row || row.revoked || (row.expires_at && row.expires_at <= now());

  // Everything that can take control away without the helper asking. Runs only
  // while some tablet actually holds a lease.
  function sweep() {
    const held = [...devices.values()].filter((d) => d.lease);
    if (!held.length) return;
    const rows = tokenRows();
    for (const d of held) {
      const L = d.lease;
      if (rows && dead(rows.get(L.helperTokenId))) { cancel(d, 'the laptop capability was revoked; control was released'); continue; }
      if (rows && dead(rows.get(L.deviceTokenId))) { cancel(d, 'the tablet capability was revoked; control was released'); continue; }
      if (!live(d).length) { cancel(d, 'the tablet is no longer connected; control was released'); continue; }
      if (L.delivered_seq > L.acked_seq && now() - L.heartbeat_at > LEASE_DEADLINE_MS) {
        cancel(d, `the tablet stopped acknowledging input for ${LEASE_DEADLINE_MS}ms; control was lost`);
      }
    }
  }

  const timer = setInterval(sweep, SWEEP_MS);
  if (timer.unref) timer.unref();

  // `holder` is the token id of the helper asking. A helper only ever sees the
  // identity of a lease it holds itself: two helpers may be paired to the same
  // tablet, and neither may learn the other's lease.
  function statusView(d, holder = null) {
    const s = d.status;
    const L = d.lease;
    const mine = !!(L && holder && L.helperTokenId === holder);
    const connected = live(d).length > 0;
    return {
      connected,
      ready: !!(connected && s.ready && s.geometry),
      app: s.app,
      orientation: s.orientation,
      geometry: s.geometry,
      device_generation: s.generation,
      app_generation: s.app_generation,
      focus_generation: s.focus_generation,
      device_last_sequence: s.last_sequence,
      last_sequence: L ? L.last_seq : d.last_sequence,
      lease: mine ? L.id : null,
      lease_active: !!L,
      lease_is_mine: mine,
      helper: mine ? L.helper : null,
      expires_in_ms: mine ? Math.max(0, L.heartbeat_at + LEASE_DEADLINE_MS - now()) : 0,
      heartbeat_age_ms: d.heartbeat_at === null ? null : now() - d.heartbeat_at,
      queue_limit: QUEUE_LIMIT,
      queue_depth: depthOf(d),
      reason: d.reason,
    };
  }

  const router = express.Router();
  router.use(guard);
  router.use(express.json({ limit: '256kb' }));
  const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  // ---------------------------------------------------------------- device --
  // The tablet's own two routes. These are the only input routes the travel
  // gateway forwards; nothing a laptop uses is reachable from outside.
  router.get('/device/events', scopeGate(auth, 'device'), (req, res) => {
    const d = deviceState(req.einkTokenId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const sub = { res, pending: [], pendingLease: null, pendingGeneration: null, needDrain: false, closed: false };
    res.write(`retry: 1000\n: input stream open\n\n`);
    res.on('drain', () => { sub.needDrain = false; flush(sub); });
    res.on('error', () => { sub.closed = true; });
    d.subscribers.push(sub);
    log(`device ${d.id} opened an input stream`);
    const gone = () => {
      if (sub.closed) return;
      sub.closed = true;
      sub.pending.length = 0;
      d.subscribers = d.subscribers.filter((s) => s !== sub);
      // A tablet that is no longer listening cannot be under laptop control.
      if (!live(d).length) {
        d.status.ready = false;
        cancel(d, 'the tablet is no longer connected; control was released');
      }
    };
    req.on('close', gone);
    req.on('aborted', gone);
  });

  router.post('/device/status', scopeGate(auth, 'device'), (req, res) => {
    const b = body(req);
    const d = deviceState(req.einkTokenId);
    if (b.generation !== undefined && (!isInt(b.generation) || b.generation < 1)) {
      return res.status(400).json({ error: 'generation must be a positive integer' });
    }
    if (b.geometry !== undefined) {
      const g = b.geometry;
      if (!g || typeof g !== 'object' || !isInt(g.w) || !isInt(g.h) || g.w < 1 || g.h < 1 || g.w > 20000 || g.h > 20000) {
        return res.status(400).json({ error: 'geometry must be {w,h} in logical pixels' });
      }
    }
    if (b.last_sequence !== undefined && (!isInt(b.last_sequence) || b.last_sequence < 0)) {
      return res.status(400).json({ error: 'last_sequence must be a non-negative integer' });
    }
    if (b.lease !== undefined && b.lease !== null && (typeof b.lease !== 'string' || b.lease.length > MAX_LEASE_ID)) {
      return res.status(400).json({ error: 'lease must be a lease identifier' });
    }
    const s = d.status;
    if (b.generation !== undefined) s.generation = b.generation;
    if (b.app !== undefined) s.app = short(b.app, 32);
    if (b.orientation !== undefined) s.orientation = short(b.orientation, 32);
    if (b.geometry !== undefined) s.geometry = { w: b.geometry.w, h: b.geometry.h };
    if (b.ready !== undefined) s.ready = !!b.ready;
    if (b.last_sequence !== undefined) s.last_sequence = b.last_sequence;
    if (b.focus_generation !== undefined) s.focus_generation = isInt(b.focus_generation) ? b.focus_generation : null;
    if (b.app_generation !== undefined) s.app_generation = isInt(b.app_generation) ? b.app_generation : null;
    d.heartbeat_at = now();

    const L = d.lease;
    if (L) {
      // The tablet's own account of what it has applied. It only ever moves
      // forward, so a stale or reordered post cannot un-acknowledge input.
      if (b.last_sequence !== undefined) L.acked_seq = Math.max(L.acked_seq, b.last_sequence);
      L.heartbeat_at = d.heartbeat_at;
      if (b.generation !== undefined && b.generation !== L.generation) {
        cancel(d, 'the tablet reported a new generation; control was released');
      } else if (b.ready === false) {
        cancel(d, 'the tablet is no longer ready for input; control was released');
      } else if (typeof b.lease === 'string' && b.lease && b.lease !== L.id) {
        cancel(d, 'the tablet reports a different lease; control was released');
      }
    }
    const held = d.lease;
    return res.json({ ok: true, lease: held ? held.id : null, generation: s.generation });
  });

  // ---------------------------------------------------------------- helper --
  // A helper may only ever see and act on the single tablet its capability was
  // bound to at issue time. The binding is read from the token record, never
  // from the request and never from "whichever tablet connected last".
  const boundDevice = (req, res) => {
    const id = req.einkDeviceTokenId;
    if (!id) {
      res.status(403).json({ error: 'this input capability is not bound to a tablet; re-issue it with scripts/matrix-eink token input --device <device-token-id>' });
      return null;
    }
    const asked = body(req).device_token_id;
    if (asked !== undefined && asked !== null && asked !== id) {
      res.status(403).json({ error: 'this input capability is bound to a different tablet' });
      return null;
    }
    return deviceState(id);
  };

  router.post('/lease', scopeGate(auth, 'input'), (req, res) => {
    const d = boundDevice(req, res);
    if (!d) return undefined;
    const s = d.status;
    if (!live(d).length) return res.status(409).json({ error: 'the tablet is not connected; it is offline or not running the input stream' });
    if (!s.ready) return res.status(409).json({ error: 'the tablet is connected but has not reported that it is ready for input' });
    if (!s.geometry) return res.status(409).json({ error: 'the tablet has not reported its geometry; it is not ready for input' });
    if (d.lease) return res.status(409).json({ error: 'another helper already holds input on this tablet' });
    const lease = {
      id: crypto.randomBytes(16).toString('hex'),
      generation: s.generation || 1,
      helper: short(body(req).helper, 64) || 'laptop',
      helperTokenId: req.einkTokenId,
      deviceTokenId: d.id,
      granted_at: now(),
      heartbeat_at: now(),
      last_seq: 0,
      delivered_seq: 0,
      acked_seq: 0,
    };
    d.lease = lease;
    d.last_sequence = 0;
    d.reason = null;
    dropQueued(d);
    const grant = { lease: lease.id, generation: lease.generation, helper: lease.helper, expires_in_ms: LEASE_DEADLINE_MS };
    live(d).forEach((sub) => writeTo(sub, 'input-lease', grant));
    log(`lease ${lease.id} granted on device ${d.id} to helper token ${lease.helperTokenId}`);
    return res.json({ ...grant, app: s.app, orientation: s.orientation, geometry: s.geometry, queue_limit: QUEUE_LIMIT });
  });

  router.post('/events', scopeGate(auth, 'input'), (req, res) => {
    const d = boundDevice(req, res);
    if (!d) return undefined;
    const b = body(req);

    // 1. shape. A malformed batch is refused before anything is looked up, so
    //    a hostile payload cannot move a sequence or reach the tablet.
    if (typeof b.lease !== 'string' || !b.lease || b.lease.length > MAX_LEASE_ID) return res.status(400).json({ error: 'a batch needs its lease' });
    if (!isInt(b.generation)) return res.status(400).json({ error: 'a batch needs an integer generation' });
    if (!Array.isArray(b.events) || b.events.length === 0) return res.status(400).json({ error: 'a batch needs at least one event' });
    if (b.events.length > MAX_BATCH_EVENTS) return res.status(400).json({ error: `a batch may carry at most ${MAX_BATCH_EVENTS} events` });
    for (const e of b.events) {
      const why = validateEvent(e, d.status.geometry);
      if (why) return res.status(400).json({ error: why });
    }

    // 2. the lease, and the generation it was taken for.
    const L = d.lease;
    if (!L || L.id !== b.lease) return res.status(409).json({ error: 'that lease is not the active one; control has ended' });
    if (L.helperTokenId !== req.einkTokenId) return res.status(403).json({ error: 'this lease belongs to another helper' });
    if (b.generation !== L.generation) return res.status(409).json({ error: 'that generation is not the one this lease was granted for' });

    // 3. ordering. Behind the expected sequence is a duplicate or a stale
    //    retry: refused, with no second effect and no lease ended. Ahead of it
    //    something was lost, which is not recoverable by replaying - control
    //    ends and the tablet is told why.
    const expected = L.last_seq + 1;
    const first = b.events[0].seq;
    if (first < expected) return res.status(409).json({ error: 'that sequence has already been delivered' });
    if (first > expected) {
      cancel(d, `a gap in the input sequence (expected ${expected}, got ${first}); input was lost and control was released`);
      return res.status(409).json({ error: 'a gap in the input sequence; input was lost and control was released' });
    }
    for (let i = 1; i < b.events.length; i += 1) {
      if (b.events[i].seq !== first + i) {
        cancel(d, 'a gap in the input sequence inside one batch; input was lost and control was released');
        return res.status(409).json({ error: 'the events in a batch must be contiguous in sequence' });
      }
    }

    // 4. capacity, checked before the sequence advances so a refusal leaves
    //    the helper able to retry the same batch.
    const subs = live(d);
    if (!subs.length) {
      cancel(d, 'the tablet is no longer connected; control was released');
      return res.status(409).json({ error: 'the tablet is no longer connected' });
    }
    const depth = depthOf(d);
    if (depth >= QUEUE_LIMIT) {
      cancel(d, `the tablet is not reading its input stream: the queue overflowed at ${QUEUE_LIMIT} events (slow or stalled transport)`);
      return res.status(409).json({ error: 'the tablet is not reading its input stream; the queue overflowed and control was released' });
    }
    if (depth + b.events.length > QUEUE_LIMIT) {
      return res.status(429).json({ error: `the tablet is behind: only ${QUEUE_LIMIT - depth} of ${QUEUE_LIMIT} queue slots are free, so this batch of ${b.events.length} was refused whole`, queue_depth: depth, queue_limit: QUEUE_LIMIT });
    }

    // 5. accepted: fan out in order and record what the tablet now owes us an
    //    acknowledgement for.
    const events = b.events.map((e) => ({ ...e }));
    subs.forEach((sub) => {
      sub.pendingLease = L.id;
      sub.pendingGeneration = L.generation;
      sub.pending.push(...events);
      flush(sub);
    });
    L.last_seq = first + events.length - 1;
    L.delivered_seq = L.last_seq;
    d.last_sequence = L.last_seq;
    return res.json({ accepted: events.length, last_sequence: L.last_seq, queue_depth: depthOf(d), queue_limit: QUEUE_LIMIT });
  });

  router.post('/release', scopeGate(auth, 'input'), (req, res) => {
    const d = boundDevice(req, res);
    if (!d) return undefined;
    const b = body(req);
    const L = d.lease;
    if (!L) return res.json({ released: false, reason: d.reason });
    if (b.lease !== undefined && b.lease !== null && b.lease !== L.id) return res.status(409).json({ error: 'that lease is not the active one' });
    if (L.helperTokenId !== req.einkTokenId) return res.status(403).json({ error: 'this lease belongs to another helper' });
    cancel(d, 'the laptop released control');
    return res.json({ released: true });
  });

  // Never typed text, never a token: only what the helper needs to decide
  // whether it may capture, and the bounds it is working inside.
  router.get('/status', scopeGate(auth, 'input'), (req, res) => {
    const d = boundDevice(req, res);
    if (!d) return undefined;
    return res.json(statusView(d, req.einkTokenId));
  });

  // Body-parser failures (oversize, malformed JSON) answer as explicit JSON
  // 4xx, with nothing of the payload echoed back or logged.
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = err.status && err.status < 500 ? err.status : 400;
    res.status(status).json({ error: err.type === 'entity.too.large' ? 'payload too large' : 'malformed request body' });
  });

  return {
    router,
    statusView,
    limits: { queue: QUEUE_LIMIT, chunk: CHUNK, batch: MAX_BATCH_EVENTS, lease_deadline_ms: LEASE_DEADLINE_MS },
    close() {
      clearInterval(timer);
      for (const d of devices.values()) {
        cancel(d, 'Matrix is shutting down; control was released');
        live(d).forEach((s) => { s.closed = true; try { s.res.end(); } catch { /* already gone */ } });
        d.subscribers = [];
      }
      devices.clear();
    },
  };
}

module.exports = { createInput, guard, scopeGate, QUEUE_LIMIT, LEASE_DEADLINE_MS };
