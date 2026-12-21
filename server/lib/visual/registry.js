'use strict';
// The visual registry service: live identity, project contexts, catalog reads and every
// preference/registration mutation. All writes run inside one serialized store transaction and
// re-probe live identity immediately before commit, so a session that died or was recreated
// while a request waited can never receive (or leak) private state.

const { EventEmitter } = require('events');
const { takeSnapshot } = require('./identity');
const { ProbeError } = require('./probes');
const { StoreError } = require('./store');
const { LocatorError } = require('./locators');
const records = require('./records');
const ingest = require('./ingest');
const path = require('path');
const { projectSession } = require('./companion-selection');

class VisualError extends Error {
  constructor(status, code, message) { super(message); this.name = 'VisualError'; this.status = status; this.code = code; }
}

// Maps internal failures onto the HTTP contract: probe/store -> 503, locator -> 422.
function typed(err) {
  if (err instanceof VisualError) return err;
  if (err instanceof ProbeError) return new VisualError(503, 'probe_unavailable', err.message);
  if (err instanceof StoreError) return new VisualError(err.status || 503, err.code, err.message);
  if (err instanceof LocatorError) return new VisualError(422, err.code, err.message);
  return new VisualError(500, 'internal_error', 'visual registry failure');
}

function createRegistry({ store, system, roots, outputDirs = [], excludedPorts = [], now = Date.now, idleHealth }) {
  const events = new EventEmitter();
  events.setMaxListeners(100);
  const observed = new Map();           // outputId -> last poll time (never ranks, never persisted alone)
  let health = idleHealth || { state: 'degraded', lastSuccessAt: null, counters: {}, reasons: ['collector_not_started'] };
  let cached = null;                     // { snap, at }
  let inFlight = null;

  // `fresh: true` never joins a probe that is already running: ownership checks at commit time
  // need facts observed after everything that preceded them.
  function snapshot({ maxAgeMs = 0, fresh = false } = {}) {
    if (fresh) {
      const started = now();
      return takeSnapshot(system, { now }).then(snap => { cached = { snap, at: started }; return snap; });
    }
    if (cached && maxAgeMs > 0 && now() - cached.at <= maxAgeMs) return Promise.resolve(cached.snap);
    if (!inFlight) {
      const started = now();
      inFlight = takeSnapshot(system, { now })
        .then(snap => { cached = { snap, at: started }; return snap; })
        .finally(() => { inFlight = null; });
    }
    return inFlight;
  }

  async function liveByIncarnation(incarnation, opts) {
    if (typeof incarnation !== 'string' || !/^si_[0-9a-f]{32}$/.test(incarnation)) throw new VisualError(422, 'invalid_binding', 'binding.incarnation is required');
    const snap = await snapshot(opts);
    const live = snap.sessions.find(s => s.incarnation === incarnation);
    if (!live) throw new VisualError(409, 'stale_binding', 'that session incarnation is no longer live');
    return { live, snap };
  }

  // For bringing a window forward only: answer from the last scan at once and rescan behind it. A scan costs seconds,
  // and a stale answer can only show the wrong window until the next click. Never use for ownership decisions.
  async function lastKnownByName(name) {
    const matches = cached ? cached.snap.sessions.filter(s => s.name === name) : [];
    if (matches.length !== 1) return liveByName(name);
    snapshot().catch(() => { /* the next click scans again */ });
    return { live: matches[0], snap: cached.snap };
  }

  async function liveByName(name) {
    if (typeof name !== 'string' || !name || name.length > 256) throw new VisualError(422, 'invalid_binding', 'session name is required');
    const snap = await snapshot();
    const matches = snap.sessions.filter(s => s.name === name);
    if (matches.length !== 1) throw new VisualError(404, 'session_not_found', 'no single live session has that name');
    return { live: matches[0], snap };
  }

  // Inside a transaction: the session's project context, creating it on first sight.
  function ensureContext(draft, live) {
    const t = now();
    let rec = draft.sessions[live.incarnation];
    const root = roots.resolve(live.cwd);
    // A recorded session keeps the project it was first bound to: its outputs, pins and ownership
    // references all live in that project, so it is never re-bound later.
    if (!rec) {
      let projectId = null;
      if (root) {
        const hit = Object.values(draft.projects).find(p => p.kind === 'root' && p.root === root);
        projectId = hit ? hit.id : null;
        if (!projectId) {
          projectId = records.newId('p');
          draft.projects[projectId] = { id: projectId, kind: 'root', root, revision: 1, primary: null, lastViewed: null, lastAck: null, createdAt: t };
        }
      } else {
        projectId = records.newId('pu');
        draft.projects[projectId] = { id: projectId, kind: 'unconfirmed', incarnation: live.incarnation, revision: 1, primary: null, lastViewed: null, lastAck: null, createdAt: t };
      }
      const prior = draft.sessions[live.incarnation];
      draft.sessions[live.incarnation] = { projectId, name: live.name, firstSeen: prior ? prior.firstSeen : t, primary: null };
      return { projectId, created: true };
    }
    if (rec.name !== live.name) { rec.name = live.name; return { projectId: rec.projectId, created: true }; }
    return { projectId: rec.projectId, created: false };
  }

  function identityOf(state, projectId) {
    const p = state.projects[projectId];
    return p.kind === 'root' ? { state: 'confirmed' } : { state: 'unconfirmed', reason: 'no_registered_root' };
  }

  function checkScope(cap, projectId, incarnation) {
    if (!cap) throw new VisualError(401, 'unauthenticated', 'credentials required');
    if (cap.projects !== '*' && !(Array.isArray(cap.projects) && cap.projects.includes(projectId))) {
      throw new VisualError(403, 'scope_denied', 'credential is not granted this project');
    }
    if (Array.isArray(cap.sessions) && !cap.sessions.includes(incarnation)) throw new VisualError(403, 'scope_denied', 'credential is not granted this session');
  }

  // Runs fn(draft) in a transaction; publishes change events for projects whose revision moved.
  async function write(fn) {
    let before = null;
    const out = await store.transact(async draft => {
      before = Object.fromEntries(Object.values(draft.projects).map(p => [p.id, p.revision]));
      return fn(draft);
    });
    if (out.committed) {
      const state = store.current();
      for (const p of Object.values(state.projects)) {
        if (before[p.id] !== p.revision) events.emit('change', { projectId: p.id, revision: p.revision });
      }
    }
    return out;
  }

  async function context(cap, { name, incarnation }, { maxAgeMs = 0 } = {}) {
    const { live } = name !== undefined && incarnation === undefined ? await liveByName(name) : await liveByIncarnation(incarnation, { maxAgeMs });
    const out = await write(async draft => {
      // Re-probe after waiting in the queue: the binding must still be live at commit, and the
      // context is built from that fresh probe (a rename is reflected immediately).
      const fresh = (await liveByIncarnation(live.incarnation, { fresh: true })).live;
      const ctx = ensureContext(draft, fresh);
      checkScope(cap, ctx.projectId, fresh.incarnation);
      return { result: { projectId: ctx.projectId, live: fresh }, commit: ctx.created };
    });
    return { live: out.result.live, projectId: out.result.projectId };
  }

  async function catalog(cap, query) {
    try {
      const { live, projectId } = await context(cap, query, { maxAgeMs: 1000 });
      const state = store.current();
      return records.catalogView(state, {
        projectId, incarnation: live.incarnation, session: live, identity: identityOf(state, projectId), health, observed,
      });
    } catch (e) { throw typed(e); }
  }

  // The browser may send ONLY its own presentation state. Associations are derived here from
  // stored, validated evidence and are never accepted from the client.
  const OUTPUT_ID = /^o_[0-9a-f]{24}$/;
  function cleanPresentation(body) {
    const bad = (code, msg) => new VisualError(422, code, msg);
    if (body === undefined || body === null) return { openedOutputIds: [], closedOutputIds: [], lastSelectedOutputId: null };
    if (typeof body !== 'object' || Array.isArray(body)) throw bad('invalid_body', 'JSON object required');
    for (const k of Object.keys(body)) if (k !== 'presentation') throw bad('unknown_field', `unsupported field ${k}`);
    const p = body.presentation === undefined ? {} : body.presentation;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw bad('invalid_presentation', 'presentation must be an object');
    for (const k of Object.keys(p)) if (!['openedOutputIds', 'closedOutputIds', 'lastSelectedOutputId'].includes(k)) throw bad('unknown_field', `unsupported presentation field ${k}`);
    const list = name => {
      const v = p[name] === undefined ? [] : p[name];
      if (!Array.isArray(v) || v.length > 500 || v.some(x => typeof x !== 'string' || !OUTPUT_ID.test(x))) throw bad('invalid_presentation', `${name} must be a list of output ids`);
      return [...new Set(v)];
    };
    const last = p.lastSelectedOutputId === undefined ? null : p.lastSelectedOutputId;
    if (!(last === null || (typeof last === 'string' && OUTPUT_ID.test(last)))) throw bad('invalid_presentation', 'lastSelectedOutputId must be an output id or null');
    return { openedOutputIds: list('openedOutputIds'), closedOutputIds: list('closedOutputIds'), lastSelectedOutputId: last };
  }

  async function companion(cap, query, body) {
    try {
      if (!cap || !cap.perms.includes('visual:read')) throw new VisualError(403, 'permission_denied', 'requires visual:read');
      const pres = cleanPresentation(body);
      const { live, projectId } = await context(cap, query, { maxAgeMs: 1000 });
      const state = store.current();
      const cat = records.catalogView(state, { projectId, incarnation: live.incarnation, session: live, identity: identityOf(state, projectId), health, observed });
      const assoc = records.associations(state, projectId, live.incarnation);
      const proj = projectSession({ outputs: cat.outputs, preferences: cat.preferences }, { ...pres, associatedOutputIds: Object.keys(assoc) });
      const byId = new Map(cat.outputs.map(o => [o.id, o]));
      const tabs = proj.tabs.map(t => ({ ...byId.get(t.id), pinned: t.pinned, shared: t.shared, associationSources: assoc[t.id] || [] }));
      const pr = state.projects[projectId];
      return {
        binding: cat.binding, projectId, project: { id: projectId, name: pr.kind === 'root' ? path.basename(pr.root) : 'unconfirmed project' },
        revision: cat.revision, identity: cat.identity, discovery: cat.discovery, preferences: cat.preferences,
        tabs, tabIds: proj.tabIds, selectedOutputId: proj.selectedOutputId, resolutionReason: proj.resolutionReason,
        inventory: { outputs: cat.outputs, candidates: cat.candidates },
      };
    } catch (e) { throw typed(e); }
  }

  function revisionGate(draft, projectId, expectedRevision) {
    if (!Number.isInteger(expectedRevision)) throw new VisualError(422, 'invalid_revision', 'expectedRevision must be an integer');
    if (draft.projects[projectId].revision !== expectedRevision) throw new VisualError(409, 'stale_revision', 'catalog changed; fetch it again');
  }

  function visibleOutput(draft, projectId, incarnation, outputId) {
    const o = typeof outputId === 'string' ? draft.outputs[outputId] : null;
    if (!o || !records.visibleIn(o, projectId, incarnation)) throw new VisualError(404, 'output_not_found', 'no such output in this context');
    return o;
  }

  // Shared prologue of every context mutation: live binding, context, scope, output, revision.
  function mutation(cap, body, perm, fn) {
    return (async () => {
      if (!cap || !cap.perms.includes(perm)) throw new VisualError(403, 'permission_denied', `requires ${perm}`);
      const incarnation = body && body.binding && body.binding.incarnation;
      await liveByIncarnation(incarnation, { maxAgeMs: 0 });
      const out = await write(async draft => {
        const { live } = await liveByIncarnation(incarnation, { fresh: true });
        const ctx = ensureContext(draft, live);
        checkScope(cap, ctx.projectId, incarnation);
        return fn(draft, ctx.projectId, incarnation);
      });
      return { ...out.result, revision: store.current().projects[out.result.projectId].revision };
    })().catch(e => { throw typed(e); });
  }

  const SCOPES = ['session', 'project'];

  function setPrimary(cap, body) {
    return mutation(cap, body, 'visual:write', (draft, projectId, incarnation) => {
      if (!SCOPES.includes(body.scope)) throw new VisualError(422, 'invalid_scope', 'scope must be session or project');
      const o = visibleOutput(draft, projectId, incarnation, body.outputId);
      if (records.isCandidate(o)) throw new VisualError(422, 'not_selectable', 'an unconfirmed candidate cannot be pinned');
      if (body.scope === 'project' && o.visibility === 'session') throw new VisualError(422, 'private_output', 'a session-private output cannot be a project primary');
      revisionGate(draft, projectId, body.expectedRevision);
      if (body.scope === 'session') draft.sessions[incarnation].primary = o.id; else draft.projects[projectId].primary = o.id;
      draft.projects[projectId].lastViewed = o.id; // an explicit primary action is an explicit view
      records.bumpProject(draft, projectId);
      return { result: { projectId, outputId: o.id, scope: body.scope } };
    });
  }

  function clearPrimary(cap, body) {
    return mutation(cap, body, 'visual:write', (draft, projectId, incarnation) => {
      if (!SCOPES.includes(body.scope)) throw new VisualError(422, 'invalid_scope', 'scope must be session or project');
      if (typeof body.outputId !== 'string') throw new VisualError(422, 'invalid_output', 'outputId is required');
      const holder = body.scope === 'session' ? draft.sessions[incarnation] : draft.projects[projectId];
      const o = draft.outputs[body.outputId];
      if (!o || !records.visibleIn(o, projectId, incarnation)) throw new VisualError(404, 'output_not_found', 'no such output in this context');
      if (holder.primary !== body.outputId) throw new VisualError(409, 'pin_mismatch', 'that output is not the current primary');
      revisionGate(draft, projectId, body.expectedRevision);
      holder.primary = null;
      records.bumpProject(draft, projectId);
      return { result: { projectId, cleared: body.scope } };
    });
  }

  const ACKS = ['rendered', 'external_launch', 'failed', 'blocked', 'unknown'];

  function view(cap, body) {
    return mutation(cap, body, 'visual:write', (draft, projectId, incarnation) => {
      if (!ACKS.includes(body.acknowledgement)) throw new VisualError(422, 'invalid_acknowledgement', `acknowledgement must be one of ${ACKS.join(', ')}`);
      const o = visibleOutput(draft, projectId, incarnation, body.outputId);
      if (records.isCandidate(o)) throw new VisualError(422, 'not_selectable', 'an unconfirmed candidate cannot be viewed as an output');
      revisionGate(draft, projectId, body.expectedRevision);
      if (body.acknowledgement !== 'rendered' && body.acknowledgement !== 'external_launch') {
        return { result: { projectId, lastViewedUpdated: false, acknowledgement: body.acknowledgement }, commit: false };
      }
      const p = draft.projects[projectId];
      p.lastViewed = o.id;
      p.lastAck = { outputId: o.id, acknowledgement: body.acknowledgement,
        outcome: body.acknowledgement === 'rendered' ? 'rendered' : 'unknown', at: now() };
      records.bumpProject(draft, projectId);
      return { result: { projectId, lastViewedUpdated: true, acknowledgement: body.acknowledgement, outcome: p.lastAck.outcome } };
    });
  }

  function forgetOutput(cap, body) {
    return mutation(cap, body, 'visual:write', (draft, projectId, incarnation) => {
      const o = visibleOutput(draft, projectId, incarnation, body.outputId);
      revisionGate(draft, projectId, body.expectedRevision);
      records.forget(draft, o, now());
      observed.delete(o.id);
      return { result: { projectId, forgotten: o.id } };
    });
  }

  const registry = {
    events, observed, snapshot, liveByIncarnation, liveByName, lastKnownByName, ensureContext, checkScope, write, catalog,
    contextFor: (cap, query) => context(cap, query, { maxAgeMs: 1000 }).catch(e => { throw typed(e); }),
    setPrimary, clearPrimary, view, forget: forgetOutput, companion, typed, VisualError,
    get health() { return health; },
    // Subscribers hear about health only when its state or reasons change, not on every tick.
    setHealth(h) {
      const changed = h.state !== health.state || JSON.stringify(h.reasons) !== JSON.stringify(health.reasons);
      health = h;
      if (changed) for (const p of Object.values(safeState().projects)) events.emit('health', { projectId: p.id });
    },
    store, system, roots, outputDirs, excludedPorts, now,
  };
  function safeState() { try { return store.current(); } catch { return { projects: {} }; } }
  registry.register = (cap, body) => ingest.register(registry, cap, body).catch(e => { throw typed(e); });
  return registry;
}

module.exports = { createRegistry, VisualError, typed };
