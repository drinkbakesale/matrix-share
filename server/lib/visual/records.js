'use strict';
// Output records inside a store draft: deduplication, genuine revisions, Forget tombstones and
// the safe catalog view. Functions here only touch the draft they are given; the registry runs
// them inside a store transaction, so nothing is visible until the commit succeeds.

const crypto = require('crypto');
const path = require('path');
const { selectDefault } = require('./selection');

const newId = prefix => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function locatorKey(loc) {
  if (loc.type === 'file') return `file:${loc.path}`;
  if (loc.type === 'url') return `url:${loc.url}`;
  // A runtime is one exact process binding: a reused port or PID is a different record.
  return `runtime:${loc.address}:${loc.port}${loc.resource}#${loc.birth}`;
}

// project, visibility scope (owner incarnation for session-private records), kind, variant,
// canonical locator. Creator provenance of a project-visible file is not part of the key.
function dedupKey({ projectId, visibility, ownerIncarnation, kind, variant, locator }) {
  const scope = visibility === 'session' ? `session:${ownerIncarnation}` : 'project';
  return 'dk_' + sha(`v1|${projectId}|${scope}|${kind}|${variant}|${locatorKey(locator)}`).slice(0, 40);
}

function adapterFor(kind, variant) {
  if (kind === 'web') return variant === 'local' ? 'gateway' : 'external';
  return kind;
}

function titleFor(loc) {
  if (loc.type === 'file') return path.basename(loc.path);
  if (loc.type === 'url') { try { const u = new URL(loc.url); return `${u.host}${u.pathname === '/' ? '' : u.pathname}`; } catch { return 'link'; } }
  return `localhost:${loc.port}${loc.resource === '/' ? '' : loc.resource.split(/[?#]/)[0]}`;
}

function bumpProject(draft, projectId) {
  const p = draft.projects[projectId];
  if (p) p.revision += 1;
}

// Many-to-many session evidence links: (incarnation, output, content revision, source). They live
// in the transactional state (draft.links, absent in older documents) rather than the bounded
// sourceEvents dedup ledger, so two sessions that wrote identical bytes both stay associated.
function linkKey(incarnation, outputId) { return `${incarnation}|${outputId}`; }

function link(draft, { incarnation, output, source, now }) {
  if (!draft.links) draft.links = {};
  const key = linkKey(incarnation, output.id);
  const prior = draft.links[key];
  draft.links[key] = { incarnation, outputId: output.id, projectId: output.projectId, revision: output.revision, source: source || 'write', at: now };
  // A new association changes what a session shows: the catalog revision (and live events) move.
  if (!prior || prior.revision !== output.revision) bumpProject(draft, output.projectId);
}

function dropLinks(draft, outputId) {
  if (!draft.links) return;
  for (const [k, l] of Object.entries(draft.links)) if (l.outputId === outputId) delete draft.links[k];
}

// Output id -> sources, for outputs this session has a reason to show automatically: verified
// session-owned runtimes, strong creator evidence for the CURRENT revision, and current-revision
// links. A link for superseded bytes is ignored (and removed by the next revision change).
function associations(state, projectId, incarnation) {
  const out = {};
  const add = (id, src) => { (out[id] = out[id] || []).includes(src) || out[id].push(src); };
  for (const o of Object.values(state.outputs)) {
    if (o.projectId !== projectId || isCandidate(o)) continue;
    if (o.visibility === 'session' && o.ownerIncarnation === incarnation) add(o.id, 'owned');
    if (o.creator && o.creator.incarnation === incarnation && o.creator.revision === o.revision) add(o.id, 'creator');
  }
  for (const l of Object.values(state.links || {})) {
    if (l.incarnation !== incarnation || l.projectId !== projectId) continue;
    const o = state.outputs[l.outputId];
    if (o && o.projectId === projectId && !isCandidate(o) && o.revision === l.revision) add(o.id, `link:${l.source}`);
  }
  return out;
}

function findByKey(draft, key) {
  for (const o of Object.values(draft.outputs)) if (o.dedupKey === key) return o;
  return null;
}

// obs: { projectId, visibility, ownerIncarnation, kind, variant, locator, title, mime, active,
//        revision, creator|null, provenance, availability:{state,reason}, now }
// -> { output|null, created, changed, forgotten }
function upsert(draft, obs) {
  const key = dedupKey(obs);
  const tomb = draft.tombstones[key];
  if (tomb && tomb.revision === obs.revision) return { output: null, created: false, changed: false, forgotten: true };
  const existing = findByKey(draft, key);
  const now = obs.now;
  if (!existing) {
    if (tomb) delete draft.tombstones[key]; // a genuinely new revision may be offered again
    const output = {
      id: newId('o'), projectId: obs.projectId, visibility: obs.visibility,
      ownerIncarnation: obs.visibility === 'session' ? obs.ownerIncarnation : (obs.creator ? obs.creator.incarnation : null),
      kind: obs.kind, variant: obs.variant, adapter: adapterFor(obs.kind, obs.variant), dedupKey: key,
      locator: obs.locator, title: obs.title || titleFor(obs.locator), mime: obs.mime || null, active: !!obs.active,
      provenance: obs.provenance, creator: obs.creator || null,
      firstObserved: now, lastObserved: now, revision: obs.revision, revisionObservedAt: now,
      availability: { state: obs.availability.state, reason: obs.availability.reason || null, checkedAt: now },
    };
    draft.outputs[output.id] = output;
    bumpProject(draft, obs.projectId);
    return { output, created: true, changed: true, forgotten: false };
  }
  let changed = false;
  if (existing.revision !== obs.revision) {
    existing.revision = obs.revision;
    existing.revisionObservedAt = now;
    dropLinks(draft, existing.id); // evidence for superseded bytes proves nothing about the new bytes
    // Authorship of a new revision needs evidence for that revision; observation transfers nothing.
    existing.creator = obs.creator || null;
    if (existing.visibility === 'project') existing.ownerIncarnation = obs.creator ? obs.creator.incarnation : null;
    existing.provenance = obs.creator ? obs.provenance : { ...obs.provenance, strength: obs.provenance.strength === 'hint' ? 'hint' : 'weak' };
    changed = true;
  } else if (obs.creator && (!existing.creator || existing.creator.revision !== obs.revision)) {
    existing.creator = obs.creator;
    if (existing.visibility === 'project') existing.ownerIncarnation = obs.creator.incarnation;
    existing.provenance = obs.provenance;
    changed = true;
  } else if (obs.provenance.strength === 'strong' && existing.provenance.strength !== 'strong' && existing.visibility === 'session') {
    existing.provenance = obs.provenance;
    changed = true;
  }
  if (existing.availability.state !== obs.availability.state) {
    existing.availability = { state: obs.availability.state, reason: obs.availability.reason || null, checkedAt: now };
    changed = true;
  }
  // A later successful publish of the same URL may carry a better title; the output keeps its id.
  if (obs.updateTitle && obs.title && existing.title !== obs.title) { existing.title = obs.title; changed = true; }
  existing.lastObserved = now;
  if (changed) bumpProject(draft, existing.projectId);
  return { output: existing, created: false, changed, forgotten: false };
}

// Filesystem facts about a file output: size and the real mtime/birthtime. Only a change in what is
// DISPLAYED (dates) moves the catalog revision; content identity (output id, revision) is never
// touched. `birthtimeMs` is null when the filesystem reports none; undefined means "never
// inspected" (a record from before this field existed) and is backfilled by the next inspection.
function normalizeStat(info) {
  const fin = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { size: info.size, mtimeMs: info.mtimeMs, birthtimeMs: info.birthtimeMs === undefined ? null : fin(info.birthtimeMs) };
}
function setStat(draft, output, info, { silent = false } = {}) {
  const next = normalizeStat(info);
  const cur = output.stat;
  const same = cur && cur.size === next.size && cur.mtimeMs === next.mtimeMs && cur.birthtimeMs === next.birthtimeMs;
  if (same) return false;
  const datesMoved = !cur || cur.mtimeMs !== next.mtimeMs || cur.birthtimeMs !== next.birthtimeMs;
  output.stat = next;
  if (datesMoved && !silent) bumpProject(draft, output.projectId);
  return true;
}

function setAvailability(draft, output, state, reason, now) {
  if (output.availability.state === state && output.availability.reason === (reason || null)) return false;
  output.availability = { state, reason: reason || null, checkedAt: now };
  bumpProject(draft, output.projectId);
  return true;
}

// Forget: remove eligibility and every preference reference, and remember the revision.
function forget(draft, output, now) {
  draft.tombstones[output.dedupKey] = { revision: output.revision, at: now };
  delete draft.outputs[output.id];
  dropLinks(draft, output.id);
  for (const p of Object.values(draft.projects)) {
    if (p.primary === output.id) p.primary = null;
    if (p.lastViewed === output.id) p.lastViewed = null;
    if (p.lastAck && p.lastAck.outputId === output.id) p.lastAck = null;
  }
  for (const s of Object.values(draft.sessions)) if (s.primary === output.id) s.primary = null;
  for (const e of Object.values(draft.sourceEvents)) if (e.outputId === output.id) e.outputId = null;
  bumpProject(draft, output.projectId);
}

// Visible in this context at all (eligible outputs plus this context's candidates).
function visibleIn(output, projectId, incarnation) {
  if (!output || output.projectId !== projectId) return false;
  return output.visibility === 'project' || output.ownerIncarnation === incarnation;
}

function isCandidate(output) {
  return output.availability.state === 'unconfirmed';
}

function resolverInput(state, projectId, incarnation) {
  const project = state.projects[projectId];
  const session = state.sessions[incarnation];
  const outputs = Object.values(state.outputs).filter(o => o.projectId === projectId).map(o => ({
    id: o.id, projectId: o.projectId, ownerIncarnation: o.ownerIncarnation, scope: o.visibility,
    availability: o.availability.state, strong: o.provenance.strength === 'strong',
    revisionObservedAt: o.revisionObservedAt, forgotten: false,
  }));
  return {
    projectId, sessionIncarnation: incarnation, outputs,
    preferences: {
      sessionPrimary: session ? session.primary : null,
      projectPrimary: project ? project.primary : null,
      lastViewed: project ? project.lastViewed : null,
    },
  };
}

// Safe per-output metadata: opaque IDs and display facts only. No paths, process facts,
// locators, hashes of secrets or other sessions' incarnation IDs.
function externalFacts(o) {
  if (o.variant !== 'deployed' || !o.locator || o.locator.type !== 'url') return null;
  try {
    const u = new URL(o.locator.url);
    return { host: u.host, artifact: u.hostname === 'claude.ai' && /^\/(public\/)?artifacts\/[^/]+/.test(u.pathname) };
  } catch { return null; }
}

function publicOutput(o, incarnation, lastObserved) {
  const isFile = o.locator && o.locator.type === 'file';
  const fin = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const ext = externalFacts(o);
  return {
    id: o.id, kind: o.kind, title: o.title, variant: o.variant, adapter: o.adapter, visibility: o.visibility,
    mime: o.mime, activeContent: o.active,
    owner: o.ownerIncarnation === null ? null : (o.ownerIncarnation === incarnation ? 'this_session' : 'other_session'),
    provenance: { source: o.provenance.source, strength: o.provenance.strength, explicit: !!o.provenance.explicit },
    availability: { ...o.availability, renderVerified: false },
    eligible: !isCandidate(o),
    firstObserved: o.firstObserved, lastObserved: Math.max(o.lastObserved || 0, lastObserved || 0),
    revisionObservedAt: o.revisionObservedAt, contentRevision: sha(String(o.revision)).slice(0, 16),
    // Real filesystem dates (ms) or null when unknown. Never the registry's own observation times.
    fileCreatedAt: isFile && o.stat ? fin(o.stat.birthtimeMs) : null,
    fileModifiedAt: isFile && o.stat ? fin(o.stat.mtimeMs) : null,
    externalHost: ext ? ext.host : null, artifact: ext ? ext.artifact : false,
  };
}

function catalogView(state, { projectId, incarnation, session, identity, health, observed }) {
  const project = state.projects[projectId];
  const visible = Object.values(state.outputs).filter(o => visibleIn(o, projectId, incarnation));
  const order = (a, b) => (b.revisionObservedAt - a.revisionObservedAt) || (a.id < b.id ? -1 : 1);
  const sel = selectDefault(resolverInput(state, projectId, incarnation));
  const sessRec = state.sessions[incarnation];
  return {
    binding: { incarnation, session: session.name },
    identity,
    projectId,
    revision: project.revision,
    outputs: visible.filter(o => !isCandidate(o)).sort(order).map(o => publicOutput(o, incarnation, observed.get(o.id))),
    candidates: visible.filter(isCandidate).sort(order).map(o => publicOutput(o, incarnation, observed.get(o.id))),
    preferences: { sessionPrimary: sessRec ? sessRec.primary : null, projectPrimary: project.primary, lastViewed: project.lastViewed },
    selectedOutputId: sel.selectedOutputId,
    resolutionReason: sel.resolutionReason,
    availability: sel.availability,
    notices: sel.notices,
    discovery: health,
  };
}

module.exports = { setStat, normalizeStat, link, dropLinks, associations, newId, dedupKey, locatorKey, upsert, setAvailability, forget, visibleIn, isCandidate, resolverInput, catalogView, publicOutput, bumpProject, titleFor };
