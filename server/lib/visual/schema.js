'use strict';
// Complete schema-v1 validator for the visual state document. Used on load (a failure makes the
// store sticky store_corrupt and leaves the bytes untouched) and before every commit (a failure
// rejects the transaction without writing). Returns null when valid, else the first reason.

const SCHEMA = 1;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.length > 0;
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isInt = v => Number.isInteger(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const RE = Object.freeze({
  project: /^pu?_[0-9a-f]{24}$/,
  output: /^o_[0-9a-f]{24}$/,
  incarnation: /^si_[0-9a-f]{32}$/,
  dedup: /^dk_[0-9a-f]{40}$/,
  birth: /^(\d+@\d+|unbound)$/,
});
const KINDS = new Set(['html', 'pdf', 'image', 'web']);
const STATES = new Set(['available', 'offline', 'missing', 'unconfirmed', 'unsupported']);
const STRENGTHS = new Set(['strong', 'weak', 'hint']);
const ACKS = new Set(['rendered', 'external_launch']);
const ADAPTER = (kind, variant) => (kind === 'web' ? (variant === 'local' ? 'gateway' : 'external') : kind);

function checkLocator(o) {
  const l = o.locator;
  if (!isObj(l)) return 'locator missing';
  if (l.type === 'file') {
    if (!isStr(l.path) || !l.path.startsWith('/')) return 'file locator needs an absolute path';
    if (o.kind === 'web' || o.variant !== 'local') return 'file locator requires a local html/pdf/image kind';
    return null;
  }
  if (l.type === 'url') {
    if (!isStr(l.url) || !/^https?:\/\//.test(l.url)) return 'url locator needs an http(s) url';
    if (o.kind !== 'web' || o.variant !== 'deployed') return 'url locator requires a deployed web kind';
    return null;
  }
  if (l.type === 'runtime') {
    if (!['127.0.0.1', '::1'].includes(l.address) || !isInt(l.port) || l.port < 1 || l.port > 65535) return 'runtime locator needs a loopback address and port';
    if (typeof l.resource !== 'string' || !l.resource.startsWith('/')) return 'runtime locator needs a resource path';
    if (typeof l.birth !== 'string' || !RE.birth.test(l.birth)) return 'runtime locator needs a process birth or "unbound"';
    if (l.birth === 'unbound' ? l.pid !== null : (!isInt(l.pid) || l.birth !== `${l.pid}@${l.birth.split('@')[1]}`)) return 'runtime pid and birth disagree';
    if (o.kind !== 'web' || o.variant !== 'local') return 'runtime locator requires a local web kind';
    return null;
  }
  return 'unsupported locator type';
}

function checkOutput(id, o, doc) {
  if (!isObj(o) || o.id !== id || !RE.output.test(id)) return 'bad id';
  if (!has(doc.projects, o.projectId)) return 'unknown project';
  if (!['project', 'session'].includes(o.visibility)) return 'bad visibility';
  if (!(o.ownerIncarnation === null || (typeof o.ownerIncarnation === 'string' && RE.incarnation.test(o.ownerIncarnation)))) return 'bad owner';
  if (o.visibility === 'session' && o.ownerIncarnation === null) return 'session output without owner';
  if (!KINDS.has(o.kind) || !['local', 'deployed'].includes(o.variant)) return 'bad kind/variant';
  if (o.adapter !== ADAPTER(o.kind, o.variant)) return 'adapter does not match kind/variant';
  if (typeof o.dedupKey !== 'string' || !RE.dedup.test(o.dedupKey)) return 'bad dedupKey';
  const loc = checkLocator(o);
  if (loc) return loc;
  if (typeof o.title !== 'string' || !(o.mime === null || typeof o.mime === 'string') || typeof o.active !== 'boolean') return 'bad title/mime/active';
  if (!isObj(o.provenance) || !isStr(o.provenance.source) || !STRENGTHS.has(o.provenance.strength)) return 'bad provenance';
  if (!(o.creator === null || (isObj(o.creator) && RE.incarnation.test(o.creator.incarnation || '') && isStr(o.creator.revision)))) return 'bad creator';
  if (!isStr(o.revision)) return 'bad revision';
  if (!isNum(o.firstObserved) || !isNum(o.lastObserved) || !isNum(o.revisionObservedAt)) return 'bad timestamps';
  const a = o.availability;
  if (!isObj(a) || !STATES.has(a.state) || !(a.reason === null || typeof a.reason === 'string') || !isNum(a.checkedAt)) return 'bad availability';
  if (has(o, 'stat') && !(isObj(o.stat) && isNum(o.stat.size) && isNum(o.stat.mtimeMs))) return 'bad stat';
  return null;
}

function validate(doc) {
  if (!isObj(doc)) return 'state is not an object';
  if (doc.schema !== SCHEMA) return `unsupported schema ${JSON.stringify(doc.schema)}`;
  if (!isInt(doc.revision) || doc.revision < 0) return 'invalid revision';
  for (const k of ['projects', 'sessions', 'outputs', 'sourceEvents', 'tombstones']) if (!isObj(doc[k])) return `missing ${k}`;
  const roots = new Set();
  const unconfirmed = new Set();
  for (const [id, p] of Object.entries(doc.projects)) {
    if (!isObj(p) || p.id !== id || !RE.project.test(id)) return `invalid project ${id}`;
    if (p.kind === 'root') {
      if (!isStr(p.root) || !p.root.startsWith('/') || id.startsWith('pu_')) return `invalid root project ${id}`;
      if (roots.has(p.root)) return `duplicate project root ${id}`;
      roots.add(p.root);
    } else if (p.kind === 'unconfirmed') {
      if (!RE.incarnation.test(p.incarnation || '') || !id.startsWith('pu_')) return `invalid unconfirmed project ${id}`;
      if (unconfirmed.has(p.incarnation)) return `duplicate unconfirmed project ${id}`;
      unconfirmed.add(p.incarnation);
    } else return `invalid project kind ${id}`;
    if (!isInt(p.revision) || p.revision < 1 || !isNum(p.createdAt)) return `invalid project revision ${id}`;
  }
  const keys = new Set();
  for (const [id, o] of Object.entries(doc.outputs)) {
    const why = checkOutput(id, o, doc);
    if (why) return `invalid output ${id}: ${why}`;
    if (keys.has(o.dedupKey)) return `duplicate dedupKey on output ${id}`;
    keys.add(o.dedupKey);
    // Owner and creator incarnations are durable references to recorded session bindings of the
    // SAME project: a session of another project can never own or have created this output.
    const sessionOf = inc => (isObj(doc.sessions[inc]) ? doc.sessions[inc] : null);
    if (o.ownerIncarnation !== null) {
      const s = has(doc.sessions, o.ownerIncarnation) ? sessionOf(o.ownerIncarnation) : null;
      if (!s) return `invalid output ${id}: owner is not a recorded session`;
      if (s.projectId !== o.projectId) return `invalid output ${id}: owner belongs to another project`;
    }
    if (o.creator !== null) {
      const s = has(doc.sessions, o.creator.incarnation) ? sessionOf(o.creator.incarnation) : null;
      if (!s) return `invalid output ${id}: creator is not a recorded session`;
      if (s.projectId !== o.projectId) return `invalid output ${id}: creator belongs to another project`;
    }
  }
  const outputIn = (oid, pid) => typeof oid === 'string' && has(doc.outputs, oid) && doc.outputs[oid].projectId === pid;
  for (const [id, p] of Object.entries(doc.projects)) {
    if (!(p.primary === null || (outputIn(p.primary, id) && doc.outputs[p.primary].visibility === 'project'))) return `invalid project primary ${id}`;
    if (!(p.lastViewed === null || outputIn(p.lastViewed, id))) return `invalid last-viewed ${id}`;
    if (!(p.lastAck === null || p.lastAck === undefined || (isObj(p.lastAck) && outputIn(p.lastAck.outputId, id) && ACKS.has(p.lastAck.acknowledgement) && isNum(p.lastAck.at)))) return `invalid last acknowledgement ${id}`;
  }
  for (const [inc, s] of Object.entries(doc.sessions)) {
    if (!RE.incarnation.test(inc) || !isObj(s) || !has(doc.projects, s.projectId) || typeof s.name !== 'string' || !isNum(s.firstSeen)) return `invalid session ${inc}`;
    if (s.primary !== null) {
      const o = doc.outputs[s.primary];
      if (!o || o.projectId !== s.projectId || (o.visibility === 'session' && o.ownerIncarnation !== inc)) return `invalid session primary ${inc}`;
    }
  }
  for (const [k, e] of Object.entries(doc.sourceEvents)) {
    if (!isObj(e) || !(e.outputId === null || has(doc.outputs, e.outputId)) || !isNum(e.at)) return `invalid source event ${k}`;
  }
  if (has(doc, 'links')) {
    if (!isObj(doc.links)) return 'invalid links';
    for (const [k, l] of Object.entries(doc.links)) {
      if (!isObj(l) || k !== `${l.incarnation}|${l.outputId}` || !RE.incarnation.test(l.incarnation || '') || !isStr(l.revision) || !isNum(l.at) || !isStr(l.source)) return `invalid link ${k}`;
      const o = has(doc.outputs, l.outputId) ? doc.outputs[l.outputId] : null;
      const s = has(doc.sessions, l.incarnation) ? doc.sessions[l.incarnation] : null;
      if (!o || !s || o.projectId !== l.projectId || s.projectId !== l.projectId) return `invalid link ${k}: dangling reference`;
    }
  }
  for (const [k, tomb] of Object.entries(doc.tombstones)) {
    if (!RE.dedup.test(k) || !isObj(tomb) || !isStr(tomb.revision) || !isNum(tomb.at)) return `invalid tombstone ${k}`;
  }
  return null;
}

module.exports = { validate, SCHEMA };
