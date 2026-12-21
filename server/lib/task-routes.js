'use strict';
// HTTP surface of the Tasks panel.
//
//   GET  /api/tasks          the snapshot: every visible task, the session and project choices
//                            (ended sessions included) and how tracking is doing
//   POST /api/tasks/confirm  {taskId, accepted, revision}: the user's answer to "Is this
//                            accomplished?" for one task revision
//
// The browser can only answer a pending confirmation. It cannot create tasks, name a project or
// a source, or mark an arbitrary task done: those come from transcripts alone. A confirmation
// must come from a Matrix page (its Origin names this server's own host), as JSON, under a
// small size limit; a stale revision is a 409 and changes nothing.

const express = require('express');
const { TaskConflictError, TaskInputError } = require('./task-tracker');

const BODY_LIMIT = '2kb';
const CONFIRM_KEYS = new Set(['taskId', 'accepted', 'revision']);

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// The origin this request was made to: its own scheme and Host. The scheme is the connection's,
// or X-Forwarded-Proto when a proxy on this Mac (Tailscale Serve) terminated HTTPS; a forwarded
// scheme from any other peer is ignored.
function requestOrigin(req) {
  const host = String(req.headers.host || '');
  if (!host) return null;
  let scheme = req.socket && req.socket.encrypted ? 'https' : 'http';
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if ((forwarded === 'http' || forwarded === 'https') && req.socket && LOOPBACK.has(req.socket.remoteAddress)) scheme = forwarded;
  try { return new URL(`${scheme}://${host}`).origin; } catch { return null; }
}

// The whole Origin (scheme, host and port) must equal the request's own origin.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin) return false;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  const expected = requestOrigin(req);
  if (!expected) return false;
  try { return new URL(origin).origin === expected; } catch { return false; }
}

function errorStatus(err) {
  if (err instanceof TaskConflictError) return 409;
  if (err instanceof TaskInputError) return 400;
  if (err && err.code === 'unavailable') return 503;
  return 500;
}

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Which conversation (and project) is the tmux session `name` showing right now? Read from the
// session-links records the hooks write, never from a display name. Answers:
//   linked     one record names this tmux session, with a valid conversation id. projectKnown says
//              whether the record states a project at all: '' stated is "unassigned", absent is unknown.
//   ambiguous  more than one record claims the name for different conversations
//   unlinked   no usable record
function resolveScope(linksDir, name, observer) {
  const fs = require('fs');
  const path = require('path');
  let names = [];
  try { names = fs.readdirSync(linksDir); } catch { return { state: 'unlinked', reason: 'no session records yet' }; }
  const claims = new Map();
  for (const file of names) {
    if (!file.endsWith('.json')) continue;
    let link;
    try { link = JSON.parse(fs.readFileSync(path.join(linksDir, file), 'utf8')); } catch { continue; }
    if (!link || link.tmuxSession !== name || typeof link.sessionId !== 'string' || !CONVERSATION_ID.test(link.sessionId)) continue;
    const prev = claims.get(link.sessionId);
    if (!prev || (link.updatedAt || 0) > (prev.updatedAt || 0)) claims.set(link.sessionId, link);
  }
  if (claims.size === 0) return { state: 'unlinked', reason: 'this session has no conversation record yet' };
  if (claims.size > 1) return { state: 'ambiguous', reason: 'more than one conversation claims this session' };
  const [[conversationId, link]] = [...claims];
  const known = observer ? observer.sessions().find(x => x.conversationId === conversationId) : null;
  const stated = known && typeof known.projectId === 'string' ? known.projectId : (typeof link.project === 'string' ? link.project : null);
  return { state: 'linked', conversationId, projectKnown: stated !== null, projectId: stated === null ? '' : stated, title: (known && known.title) || null };
}

// `ready` resolves to { tracker, observer }: the tracker opens its store asynchronously.
function mount(app, { ready, liveSessions = async () => [], linksDir = null }) {
  // GET /api/tasks/scope?tmux=NAME: the conversation and project the session task list is scoped to.
  app.get('/api/tasks/scope', async (req, res) => {
    const name = req.query && req.query.tmux;
    if (typeof name !== 'string' || !name || name.length > 200 || /[\u0000-\u001f]/.test(name)) return res.status(400).json({ ok: false, error: 'tmux is the session name' });
    let observer = null;
    try { observer = (await ready).observer; } catch { /* the links alone still name the conversation */ }
    if (!linksDir) return res.json({ ok: true, tmux: name, state: 'unlinked', reason: 'session records are not configured' });
    return res.set('Cache-Control', 'no-store').json({ ok: true, tmux: name, ...resolveScope(linksDir, name, observer) });
  });

  app.get('/api/tasks', async (req, res) => {
    try {
      const { tracker, observer } = await ready;
      const snap = await tracker.snapshot();
      let live = new Set();
      try { live = new Set(await liveSessions()); } catch { /* the session list is a nicety here */ }
      const known = new Map();
      for (const s of observer ? observer.sessions() : []) {
        known.set(s.conversationId, { ...s, active: Boolean(s.tmuxSession && live.has(s.tmuxSession)) });
      }
      for (const t of snap.tasks) {
        if (!known.has(t.conversationId)) known.set(t.conversationId, { conversationId: t.conversationId, projectId: t.projectId, title: null, tmuxSession: null, active: false });
      }
      // Only conversations that have tasks are offered as filters.
      const used = new Set(snap.tasks.map(t => t.conversationId));
      const sessions = [...known.values()].filter(s => used.has(s.conversationId));
      const projects = [...new Set(snap.tasks.map(t => t.projectId || ''))].sort();
      // Optional filters: ?project=<id> (?project= alone is Unassigned) and ?conversation=<id>.
      const q = req.query || {};
      const tasks = snap.tasks.filter(t => (typeof q.project !== 'string' || (t.projectId || '') === q.project)
        && (typeof q.conversation !== 'string' || t.conversationId === q.conversation));
      res.json({
        ok: true, revision: snap.revision, tasks, sessions, projects, archiveDays: snap.archiveDays,
        health: { ...snap.health, tracking: observer ? observer.health() : null },
      });
    } catch (err) {
      res.status(errorStatus(err)).json({ ok: false, unavailable: err.code === 'unavailable', error: String(err.message || err) });
    }
  });

  app.post('/api/tasks/confirm', (req, res, next) => {
    if (!sameOrigin(req)) return res.status(403).json({ ok: false, error: 'confirmations come from a Matrix page only' });
    if (!req.is('application/json')) return res.status(415).json({ ok: false, error: 'send JSON' });
    return next();
  }, express.json({ limit: BODY_LIMIT, strict: true }), async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !CONFIRM_KEYS.has(k))) {
      return res.status(400).json({ ok: false, error: 'a confirmation is {taskId, accepted, revision} and nothing else' });
    }
    try {
      const { tracker } = await ready;
      const task = await tracker.confirm({ taskId: body.taskId, accepted: body.accepted, revision: body.revision });
      res.json({ ok: true, task, revision: tracker.revision });
    } catch (err) {
      res.status(errorStatus(err)).json({ ok: false, error: String(err.message || err) });
    }
  });

  // Body-parser failures on this route (too large, malformed JSON) answer as JSON, not HTML.
  app.use('/api/tasks', (err, req, res, next) => {
    if (!err) return next();
    const status = err.type === 'entity.too.large' ? 413 : 400;
    res.status(status).json({ ok: false, error: status === 413 ? 'request too large' : 'malformed JSON' });
  });
}

module.exports = { mount, sameOrigin, resolveScope };
