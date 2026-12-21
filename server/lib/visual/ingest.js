'use strict';
// Structured output registration (generic producers, the optional Claude hook, explicit detached
// runtimes, manual adds). Evidence is untrusted until the live binding, project scope, real file
// content or verified listener ownership check out. Nothing is fetched, executed or launched.

const { inspectFile, canonicalUrl } = require('./locators');
const { verifiedAncestry, servesAddress } = require('./probes');
const { incarnationId } = require('./identity');
const records = require('./records');

const TOP_KEYS = new Set(['binding', 'evidence', 'event', 'locator', 'runtime', 'title', 'visibility', 'strength']);
const SOURCES = new Set(['write', 'export', 'open', 'detached', 'hint', 'manual']);
const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(registry, status, code, message) { return new registry.VisualError(status, code, message); }

function validateShape(registry, body) {
  const bad = (code, msg) => fail(registry, 422, code, msg);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('invalid_body', 'JSON object required');
  for (const k of Object.keys(body)) if (!TOP_KEYS.has(k)) throw bad('unknown_field', `unsupported field ${k}`);
  const ev = body.event;
  if (!ev || typeof ev !== 'object' || !EVENT_ID.test(ev.id || '') || !SOURCES.has(ev.source)) throw bad('invalid_event', 'event.id and a supported event.source are required');
  const loc = body.locator;
  if (!loc || typeof loc !== 'object' || Object.keys(loc).some(k => !['type', 'path', 'url'].includes(k))) throw bad('invalid_locator', 'locator must be {type, path|url}');
  if (loc.type === 'file') { if (typeof loc.path !== 'string') throw bad('invalid_locator', 'file locator needs path'); }
  else if (loc.type === 'url') { if (typeof loc.url !== 'string') throw bad('invalid_locator', 'url locator needs url'); }
  else throw bad('unsupported_scheme', 'locator.type must be file or url');
  if (body.title !== undefined && (typeof body.title !== 'string' || body.title.length > 200 || /[\u0000-\u001f\u007f]/.test(body.title))) throw bad('invalid_title', 'title must be short plain text');
  if (body.visibility !== undefined && !['project', 'session'].includes(body.visibility)) throw bad('invalid_visibility', 'visibility must be project or session');
  if (body.strength !== undefined && body.strength !== 'hint') throw bad('invalid_strength', 'only strength "hint" may be requested');
  if (body.runtime !== undefined) {
    const r = body.runtime;
    if (!r || typeof r !== 'object' || !Number.isInteger(r.pid) || typeof r.birth !== 'string' || ev.source !== 'detached') {
      throw bad('invalid_runtime', 'runtime {pid, birth} is accepted only with event.source "detached"');
    }
  }
}

// Evidence identity from a hook: the raw tmux/process facts it observed. -> live session or 409.
function liveFromEvidence(registry, snap, evidence) {
  const e = evidence;
  if (!e || typeof e !== 'object' || typeof e.socketPath !== 'string' || !Number.isInteger(e.serverPid) || typeof e.serverBirth !== 'string'
      || typeof e.sessionId !== 'string' || !Number.isInteger(e.sessionCreated)) {
    throw fail(registry, 422, 'invalid_binding', 'evidence identity is incomplete');
  }
  let socketIdentity;
  try { socketIdentity = registry.system.socketIdentity(e.socketPath); } catch { throw fail(registry, 409, 'stale_binding', 'evidence tmux socket is gone'); }
  const inc = incarnationId({ socketIdentity, serverPid: e.serverPid, serverBirth: e.serverBirth, sessionId: e.sessionId, sessionCreated: e.sessionCreated });
  const live = snap.sessions.find(s => s.incarnation === inc);
  if (!live) throw fail(registry, 409, 'stale_binding', 'evidence belongs to a session incarnation that is no longer live');
  return live;
}

function scopesFor(registry, state, projectId) {
  const p = state.projects[projectId];
  const dirs = [...registry.outputDirs];
  if (p.kind === 'root') dirs.unshift(p.root);
  return dirs;
}

// Runtime ownership for a local URL: explicit detached facts, else verified pane ancestry, else a hint.
// Runtime ownership for a local URL, established at commit time: listeners are probed first and a
// fresh (non-coalesced) snapshot is taken afterwards, so the listener's exact PID/birth must still
// descend from a CURRENT pane of this session (or match explicit detached facts). Anything else is
// a project-level unconfirmed candidate.
async function runtimeObservation(registry, incarnation, local, body) {
  // Only listeners that certainly serve the URL's exact address can own it: the same port on the
  // other loopback family may belong to an unrelated process.
  const onPort = await registry.system.listenersOnPort(local.port);
  const listeners = onPort.filter(l => servesAddress(l, local.address));
  const snap = await registry.snapshot({ fresh: true });
  const live = snap.sessions.find(s => s.incarnation === incarnation);
  if (!live) throw fail(registry, 409, 'stale_binding', 'that session incarnation is no longer live');
  const table = snap.table;
  const base = { kind: 'web', variant: 'local', visibility: 'session', ownerIncarnation: live.incarnation };
  // Unresolved ownership (a hint, or a listener no live pane provably owns) is a project-level
  // candidate with no session owner: visible to every session of the project, never eligible.
  const hint = { kind: 'web', variant: 'local', visibility: 'project', ownerIncarnation: null };
  const loc = birth => ({ type: 'runtime', address: local.address, port: local.port, resource: local.resource, pid: birth ? Number(birth.split('@')[0]) : null, birth: birth || 'unbound' });
  if (body.strength === 'hint') {
    return { ...hint, locator: loc(null), revision: 'unbound', provenance: { source: body.event.source, strength: 'hint' }, availability: { state: 'unconfirmed', reason: 'hint_only' } };
  }
  if (body.runtime) {
    const proc = table.get(body.runtime.pid);
    const owns = listeners.some(l => l.pid === body.runtime.pid);
    if (!proc || proc.birth !== body.runtime.birth || !owns) throw fail(registry, 422, 'ownership_mismatch', 'that process does not own this listener');
    return { ...base, locator: loc(proc.birth), revision: proc.birth, provenance: { source: 'detached', strength: 'strong', explicit: true }, availability: { state: 'available', reason: null } };
  }
  const roots = live.panes.filter(p => p.birth).map(p => ({ pid: p.pid, birth: p.birth }));
  for (const l of listeners) {
    const proc = table.get(l.pid);
    if (proc && verifiedAncestry(table, l.pid, proc.birth, roots)) {
      return { ...base, locator: loc(proc.birth), revision: proc.birth, provenance: { source: body.event.source, strength: 'strong', ancestry: true }, availability: { state: 'available', reason: null } };
    }
  }
  return { ...hint, locator: loc(null), revision: 'unbound', provenance: { source: body.event.source, strength: 'hint' },
    availability: { state: 'unconfirmed', reason: (listeners.length || onPort.length) ? 'ownership_unverified' : 'no_listener' } };
}

async function register(registry, cap, body) {
  if (!cap || !(cap.perms.includes('visual:produce') || cap.perms.includes('visual:write'))) throw fail(registry, 403, 'permission_denied', 'requires visual:produce');
  validateShape(registry, body);
  const eventKey = `${cap.producerId}:${body.event.id}`;
  const prior = registry.store.current().sourceEvents[eventKey];
  if (prior) return { status: 200, body: { duplicate: true, outputId: prior.outputId } };

  const snap = await registry.snapshot();
  let live;
  if (body.binding !== undefined) ({ live } = await registry.liveByIncarnation(body.binding && body.binding.incarnation, { maxAgeMs: 0 }));
  else live = liveFromEvidence(registry, snap, body.evidence);

  // Validate the locator against real state before taking the write lock.
  let obsPart;
  const wantsHint = body.strength === 'hint' || body.event.source === 'hint';
  if (body.locator.type === 'url') {
    const c = canonicalUrl(body.locator.url, { excludedPorts: registry.excludedPorts });
    if (c.variant === 'local') obsPart = { runtime: c, request: { ...body, strength: wantsHint ? 'hint' : body.strength } }; // resolved at commit
    else {
      const session = body.visibility === 'session';
      obsPart = { kind: 'web', variant: 'deployed', visibility: session ? 'session' : 'project', ownerIncarnation: live.incarnation,
        locator: { type: 'url', url: c.url }, revision: c.url,
        creator: wantsHint ? null : { incarnation: live.incarnation, revision: c.url },
        provenance: { source: body.event.source, strength: wantsHint ? 'hint' : 'strong' },
        availability: wantsHint ? { state: 'unconfirmed', reason: 'hint_only' } : { state: 'available', reason: 'registered_unverified' } };
    }
  }

  const t = registry.now();
  const out = await registry.write(async draft => {
    const dup = draft.sourceEvents[eventKey];
    if (dup) return { result: { duplicate: true, outputId: dup.outputId }, commit: false };
    const fresh = await registry.liveByIncarnation(live.incarnation, { fresh: true });
    const ctx = registry.ensureContext(draft, fresh.live);
    registry.checkScope(cap, ctx.projectId, live.incarnation);
    let obs = obsPart;
    if (obs && obs.runtime) obs = await runtimeObservation(registry, live.incarnation, obs.runtime, obs.request);
    if (body.locator.type === 'file') {
      const f = await inspectFile(body.locator.path, { scopes: scopesFor(registry, draft, ctx.projectId) });
      const creator = wantsHint ? null : { incarnation: live.incarnation, revision: f.fingerprint };
      obs = { kind: f.kind, variant: 'local', visibility: body.visibility === 'session' ? 'session' : 'project', ownerIncarnation: live.incarnation,
        locator: { type: 'file', path: f.path }, mime: f.mime, active: f.active, revision: f.fingerprint, creator,
        provenance: { source: body.event.source, strength: creator ? 'strong' : 'hint' },
        availability: creator ? { state: 'available', reason: null } : { state: 'unconfirmed', reason: 'hint_only' } };
      obs.stat = { size: f.size, mtimeMs: f.mtimeMs, birthtimeMs: f.birthtimeMs };
    }
    // File inspection and runtime probing above are asynchronous: re-validate the binding with a
    // fresh, non-coalesced snapshot right before anything is recorded (409 writes nothing).
    await registry.liveByIncarnation(live.incarnation, { fresh: true });
    // An explicit export of a deployed URL may refine the title of the output it already has.
    const updateTitle = body.locator.type === 'url' && body.event.source === 'export' && obs.variant === 'deployed';
    const r = records.upsert(draft, { ...obs, projectId: ctx.projectId, title: body.title, updateTitle, provenance: { ...obs.provenance, producer: cap.producerId, eventId: body.event.id }, now: t });
    if (r.output && obs.stat) records.setStat(draft, r.output, obs.stat, { silent: r.created || r.changed });
    // Strong creator evidence for this exact revision is a durable per-session link.
    if (r.output && obs.creator && obs.creator.revision === r.output.revision && !r.forgotten) {
      records.link(draft, { incarnation: live.incarnation, output: r.output, source: body.event.source, now: t });
    }
    draft.sourceEvents[eventKey] = { outputId: r.output ? r.output.id : null, at: t };
    pruneEvents(draft);
    return { result: { projectId: ctx.projectId, output: r.output ? { ...r.output } : null, created: r.created, forgotten: r.forgotten } };
  });
  const res = out.result;
  if (res.duplicate) return { status: 200, body: { duplicate: true, outputId: res.outputId } };
  const state = registry.store.current();
  return {
    status: res.created ? 201 : 200,
    body: {
      outputId: res.output ? res.output.id : null,
      created: res.created,
      forgotten: res.forgotten,
      eligible: res.output ? !records.isCandidate(res.output) : false,
      availability: res.output ? res.output.availability.state : null,
      catalogRevision: state.projects[res.projectId].revision,
    },
  };
}

const MAX_EVENTS = 5000;
function pruneEvents(draft) {
  const keys = Object.keys(draft.sourceEvents);
  if (keys.length <= MAX_EVENTS) return;
  keys.sort((a, b) => draft.sourceEvents[a].at - draft.sourceEvents[b].at);
  for (const k of keys.slice(0, keys.length - MAX_EVENTS)) delete draft.sourceEvents[k];
}

module.exports = { register, validateShape, liveFromEvidence, runtimeObservation, scopesFor };
