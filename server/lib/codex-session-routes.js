'use strict';
// Matrix-native Codex launch and relay routes.  Codex relays never enter a tmux pane: they use
// the provider's exact UUID and `codex queue`, and an unknown or duplicate binding is rejected.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { startThread } = require('./codex-app-server');
const { THREAD_ID } = require('./codex-session-launcher');
const { upsertCodexLane } = require('./lane-groups');
const providers = require('./providers');

const MAX_REQUEST_CHARS = 6000;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

function queue(threadId, message, execFileImpl = execFile) {
  return new Promise((resolve, reject) => execFileImpl('codex', ['queue', '--thread', threadId, '--message', message],
    { timeout: 30000, maxBuffer: 1024 * 1024, shell: false }, err => err ? reject(err) : resolve()));
}

function local(req) { return LOOPBACK.has(req.socket && req.socket.remoteAddress) && LOCAL_HOST.test(String(req.headers && req.headers.host || '')); }
function validText(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is empty`);
  if (value.length > MAX_REQUEST_CHARS) throw new Error(`${field} is over ${MAX_REQUEST_CHARS} characters`);
  if (CONTROL.test(value)) throw new Error(`${field} contains a control character`);
  return value.trim();
}
function validName(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/.test(value)) throw new Error(`${field} is invalid`);
  return value;
}

// Deliberately minimal, atomic registry.  Matrix starts a known provider thread then persists
// its exact pairing to the tmux session.  A UUID can never point at two Matrix bindings.
function createRegistry(file) {
  const inflight = new Map();
  const dispatching = new Map();
  const read = () => {
    try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); return data && typeof data === 'object' && !Array.isArray(data) ? data : {}; } catch (err) { if (err.code === 'ENOENT') return {}; throw new Error(`Codex registry is unreadable: ${err.message}`); }
  };
  const write = records => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  };
  return {
    add(record) {
      const records = read();
      if (records[record.bindingId] || Object.values(records).some(r => r && (r.threadId === record.threadId || r.requestId === record.requestId))) throw new Error('Codex thread binding collision');
      records[record.bindingId] = record; write(records); return record;
    },
    update(bindingId, changes) {
      const records = read();
      const current = records[bindingId];
      if (!current) throw new Error('Codex binding is unknown');
      records[bindingId] = { ...current, ...changes };
      write(records);
      return records[bindingId];
    },
    get(bindingId) { return read()[bindingId] || null; },
    all() { return Object.values(read()).filter(r => r && r.provider === 'codex'); },
    findByTmux(tmuxSession) {
      const hits = Object.values(read()).filter(r => r && r.provider === 'codex' && r.tmuxSession === tmuxSession && THREAD_ID.test(r.threadId || ''));
      return hits.length === 1 ? hits[0] : null;
    },
    findRequest(requestId) { return Object.values(read()).find(r => r && r.requestId === requestId) || null; },
    async once(requestId, fingerprint, work) {
      const persisted = this.findRequest(requestId);
      // A request id is an idempotency key, not permission to substitute a different launch.
      // Older bindings without a fingerprint are deliberately not replayed: their original
      // request cannot be verified safely.
      if (persisted) {
        if (persisted.fingerprint !== fingerprint) throw new Error('requestId conflicts with an existing Codex launch');
        return { replayed: true, record: persisted };
      }
      const active = inflight.get(requestId);
      if (active) {
        if (active.fingerprint !== fingerprint) throw new Error('requestId conflicts with an in-flight Codex launch');
        return { replayed: true, record: await active.promise };
      }
      const promise = Promise.resolve().then(work);
      inflight.set(requestId, { fingerprint, promise });
      try { return { replayed: false, record: await promise }; } finally { inflight.delete(requestId); }
    },
    async dispatchInitial(bindingId, message, queueMessage) {
      const current = this.get(bindingId);
      if (!current) throw new Error('Codex binding is unknown');
      // Pre-state bindings may have been created by the previous route version after a queue
      // succeeded. Their delivery cannot be proved, so conservatively never duplicate them.
      if (!current.initialDispatch || current.initialDispatch.state === 'acknowledged') return { state: 'acknowledged', queued: false };
      const active = dispatching.get(bindingId);
      if (active) return active;
      const promise = (async () => {
        const before = this.get(bindingId);
        if (!before) throw new Error('Codex binding is unknown');
        if (before.initialDispatch && before.initialDispatch.state === 'acknowledged') return { state: 'acknowledged', queued: false };
        const dispatch = before.initialDispatch || {};
        this.update(bindingId, {
          initialDispatch: {
            ...dispatch,
            state: 'pending',
            attempts: (Number.isInteger(dispatch.attempts) ? dispatch.attempts : 0) + 1,
            lastAttemptAt: Date.now(),
          },
        });
        try {
          await queueMessage(before.threadId, message);
        } catch (err) {
          const failed = this.get(bindingId);
          this.update(bindingId, {
            initialDispatch: {
              ...(failed && failed.initialDispatch || {}),
              state: 'failed',
              lastError: String(err && err.message || err),
              failedAt: Date.now(),
            },
          });
          throw err;
        }
        this.update(bindingId, {
          initialDispatch: {
            ...(this.get(bindingId).initialDispatch || {}),
            state: 'acknowledged',
            acknowledgedAt: Date.now(),
          },
        });
        return { state: 'acknowledged', queued: true };
      })();
      dispatching.set(bindingId, promise);
      try { return await promise; } finally { dispatching.delete(bindingId); }
    },
  };
}

// models: the model names this Mac's Codex account may use (providers.js reads them from Codex itself or settings.json).
function mount(app, { launcher, createThread = startThread, registry, queueMessage = queue, writeLane = upsertCodexLane, models = () => providers.codexModels().map(m => m.id) } = {}) {
  if (!launcher || !registry) throw new Error('Codex session routes need a launcher and registry');
  app.post('/api/codex-sessions/new', async (req, res) => {
    let request, model, project, lane;
    try {
      // A request is optional: starting a project from the phone opens the session and waits for the first message.
      const hasRequest = !!(req.body && req.body.request !== undefined && req.body.request !== null && req.body.request !== '');
      request = hasRequest ? validText(req.body.request, 'request') : null;
      const requestId = req.body && req.body.requestId;
      if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) throw new Error('requestId must be a UUID');
      const allowed = models();
      if (!allowed.length) throw new Error('Codex lists no models for this account: run codex login, or set codexModels in settings.json');
      model = req.body && req.body.model || allowed[0];
      if (!allowed.includes(model)) throw new Error(`model "${model}" is not one this Codex account offers (${allowed.join(', ')})`);
      project = validName(req.body && req.body.project || path.basename(req.body && req.body.cwd || ''), 'project');
      lane = validName(req.body && req.body.lane || 'coordinator', 'lane');
      if (typeof (req.body && req.body.cwd) !== 'string' || !path.isAbsolute(req.body.cwd) || !fs.statSync(req.body.cwd).isDirectory()) throw new Error('cwd must be an existing absolute folder');
      const parentBindingId = req.body && req.body.parentBindingId || null;
      const parent = parentBindingId === null ? null : registry.get(parentBindingId);
      if (parentBindingId !== null && (!/^codex-[0-9a-f-]{36}$/i.test(parentBindingId) || !parent)) throw new Error('parentBindingId is unknown');
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ cwd: req.body.cwd, request, model, project, lane, parentBindingId })).digest('hex');
      const result = await registry.once(requestId, fingerprint, async () => {
        const created = await createThread({ cwd: req.body.cwd, model });
        if (!created || created.model !== model) throw new Error(`Codex did not retain requested model ${model}`);
        const launched = await launcher.launch({ cwd: req.body.cwd, threadId: created.threadId, request: null, model, project, lane });
        const bindingId = `codex-${created.threadId}`;
        const run = parent ? parent.run : bindingId;
        const dispatched = request === null ? '' : `[Matrix binding: ${bindingId}; parent: ${parentBindingId || 'none'}; project: ${project}; lane: ${lane}]\n\n${request}`;
        const record = { bindingId, requestId, fingerprint, provider: 'codex', model, threadId: created.threadId, tmuxSession: launched.session, paneId: launched.pane, project, lane, run, cwd: req.body.cwd, parentBindingId, sandbox: 'workspace-write', approval: 'auto_review', multiAgent: true, initialDispatch: request === null ? { state: 'acknowledged', attempts: 0 } : { state: 'pending', attempts: 0, messageHash: crypto.createHash('sha256').update(dispatched).digest('hex') }, createdAt: Date.now() };
        registry.add(record);
        writeLane({ run, id: `${lane}-${bindingId.slice(-8)}`, role: parent ? 'builder' : 'coordinator', tmuxSession: launched.session, threadId: created.threadId, wps: [model], status: 'active', wave: Number.isInteger(req.body && req.body.wave) ? req.body.wave : null });
        return record;
      });
      const record = result.record;
      const dispatched = request === null ? '' : `[Matrix binding: ${record.bindingId}; parent: ${record.parentBindingId || 'none'}; project: ${record.project}; lane: ${record.lane}]\n\n${request}`;
      const dispatch = request === null ? { queued: false } : await registry.dispatchInitial(record.bindingId, dispatched, queueMessage);
      const status = dispatch.queued ? (result.replayed ? 'recovered' : 'launched') : 'acknowledged';
      res.json({ ok: true, replayed: result.replayed, requestId, session: record.tmuxSession, pane: record.paneId, provider: 'codex', model: record.model, codexThreadId: record.threadId, matrixBindingId: record.bindingId, bindingId: record.bindingId, matrixProject: record.project, lane: record.lane, parentBindingId: record.parentBindingId || null, status });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });
  app.post('/api/codex-sessions/:bindingId/relay', async (req, res) => {
    try {
      const bindingId = String(req.params.bindingId || '');
      if (!/^codex-[0-9a-f-]{36}$/i.test(bindingId)) throw new Error('bindingId is invalid');
      const record = registry.get(bindingId);
      if (!record || record.provider !== 'codex' || !THREAD_ID.test(record.threadId || '')) throw new Error('Codex binding is unknown');
      const message = validText(req.body && req.body.message, 'message');
      await queueMessage(record.threadId, message);
      res.json({ ok: true, delivered: 'queued', provider: 'codex', codexThreadId: record.threadId });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });
}

module.exports = { createRegistry, mount, queue };
