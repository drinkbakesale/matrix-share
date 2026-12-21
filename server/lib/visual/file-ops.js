'use strict';
// Per-file operations for Project outputs: a bounded thumbnail source read, and the explicit
// "Open" / "Show in Finder" host actions.
//
// Authority (identical for both): the request names an opaque output id + content revision inside a
// live session binding. The file is resolved from THAT visible record, never from a path or URL in
// the request. Immediately before any byte is read for a thumbnail or any process is started, the
// live incarnation, the capability (revocation, expiry, project/session scope), eligibility, the
// approved realpath, the regular supported file and its content revision are proven again.
//
// The host action is the ONLY process-launching behaviour of the visual surface. It runs the fixed
// executable /usr/bin/open with an argument array and no shell: `open <canonical path>` or
// `open -R <canonical path>`. Nothing from the request is ever interpreted as a command. Success
// means the OS accepted the request, not that a window appeared.

const crypto = require('crypto');
const fs = require('fs');
const { execFile } = require('child_process');
const records = require('./records');
const { inspectFile } = require('./locators');
const { scopesFor } = require('./ingest');
const { VisualError } = require('./registry');

const OPEN_BIN = '/usr/bin/open';
const OUT = /^o_[0-9a-f]{24}$/;
const INC = /^si_[0-9a-f]{32}$/;
const ACTIONS = new Set(['open', 'reveal']);
const EXEC_TIMEOUT_MS = 8000;
// Largest source a thumbnail will carry. Bigger files keep their list entry and actions.
const THUMB_MAX_BYTES = Object.freeze({ html: 1024 * 1024, pdf: 8 * 1024 * 1024, image: 8 * 1024 * 1024 });

const revisionOf = o => crypto.createHash('sha256').update(String(o.revision)).digest('hex').slice(0, 16);

// Default native executor: argument array, shell disabled, bounded duration.
// -> Promise<{ exitCode, timedOut, spawnError }>   (never rejects)
function nativeExec(file, args, { timeoutMs }) {
  return new Promise(resolve => {
    execFile(file, args, { shell: false, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 }, err => {
      if (!err) return resolve({ exitCode: 0, timedOut: false, spawnError: null });
      if (err.killed || err.signal === 'SIGTERM') return resolve({ exitCode: null, timedOut: true, spawnError: null });
      if (typeof err.code === 'number') return resolve({ exitCode: err.code, timedOut: false, spawnError: null });
      return resolve({ exitCode: null, timedOut: false, spawnError: String(err.code || 'spawn_failed') });
    });
  });
}

function createFileOps({ registry, auth, exec = nativeExec, platform = process.platform, execTimeoutMs = EXEC_TIMEOUT_MS }) {
  const busy = new Set();

  function strict(body, allowed) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new VisualError(422, 'invalid_body', 'JSON object required');
    for (const k of Object.keys(body)) if (!allowed.includes(k)) throw new VisualError(422, 'unknown_field', `unsupported field ${k}`);
    const inc = body.binding && typeof body.binding === 'object' && !Array.isArray(body.binding) ? body.binding.incarnation : undefined;
    if (body.binding !== undefined && body.binding && Object.keys(body.binding).some(k => k !== 'incarnation')) throw new VisualError(422, 'unknown_field', 'binding accepts only incarnation');
    if (typeof inc !== 'string' || !INC.test(inc)) throw new VisualError(422, 'invalid_binding', 'binding.incarnation is required');
    if (typeof body.outputId !== 'string' || !OUT.test(body.outputId)) throw new VisualError(422, 'invalid_output', 'outputId must be an output id');
    if (typeof body.contentRevision !== 'string' || !/^[0-9a-f]{16}$/.test(body.contentRevision)) throw new VisualError(422, 'invalid_revision', 'contentRevision is required');
    return inc;
  }

  // Everything that must hold for the record, now. -> { o, projectId, info, incarnation }
  async function authority(cap, reauth, incarnation, outputId, contentRevision) {
    await registry.liveByIncarnation(incarnation, { maxAgeMs: 0 });
    const state = registry.store.current();
    const sess = state.sessions[incarnation];
    if (!sess) throw new VisualError(404, 'session_unknown', 'unknown session');
    registry.checkScope(cap, sess.projectId, incarnation);
    const o = state.outputs[outputId];
    if (!o || !records.visibleIn(o, sess.projectId, incarnation)) throw new VisualError(404, 'output_not_found', 'no such output in this session');
    if (records.isCandidate(o)) throw new VisualError(422, 'not_actionable', 'an unconfirmed candidate cannot be acted on');
    if (o.locator.type !== 'file') throw new VisualError(422, 'not_a_file', 'only project files have host file actions');
    if (revisionOf(o) !== contentRevision) throw new VisualError(409, 'stale_revision', 'the file changed; refresh the catalog');
    if (o.availability.state !== 'available') {
      throw new VisualError(o.availability.state === 'missing' ? 410 : 409, o.availability.state === 'missing' ? 'missing' : `output_${o.availability.state}`, `the output is ${o.availability.state}`);
    }
    let info;
    try { info = await inspectFile(o.locator.path, { scopes: scopesFor(registry, state, sess.projectId) }); } catch (e) {
      if (e && e.code === 'file_missing') throw new VisualError(410, 'missing', 'the file is gone');
      if (e && e.code === 'outside_scope') throw new VisualError(403, 'outside_scope', 'the file is no longer inside an approved folder');
      throw new VisualError(422, (e && e.code) || 'unsupported_type', (e && e.message) || 'the file is not an eligible output');
    }
    if (info.fingerprint !== o.revision) throw new VisualError(409, 'stale_revision', 'the file changed since it was last recorded');
    return { o, projectId: sess.projectId, info, incarnation };
  }

  // Same proofs once more, synchronously after the last await, right before the side effect.
  async function recheck(cap, reauth, ctx) {
    await registry.liveByIncarnation(ctx.incarnation, { fresh: true });
    // Everything below is synchronous after the last await: nothing can change between these proofs
    // and the side effect that follows.
    const a = reauth();
    if (!a || !a.cap || a.cap.id !== cap.id) throw new VisualError(401, (a && a.code) || 'unauthenticated', 'credentials are no longer valid');
    const state = registry.store.current();
    const sess = state.sessions[ctx.incarnation];
    if (!sess || sess.projectId !== ctx.projectId) throw new VisualError(409, 'stale_binding', 'the session changed');
    registry.checkScope(a.cap, ctx.projectId, ctx.incarnation);
    const o = state.outputs[ctx.o.id];
    if (!o || !records.visibleIn(o, ctx.projectId, ctx.incarnation) || records.isCandidate(o) || o.revision !== ctx.o.revision || o.availability.state !== 'available') {
      throw new VisualError(409, 'stale_revision', 'the output changed while the request was waiting');
    }
    let real; let st;
    try { real = fs.realpathSync(ctx.info.path); st = fs.statSync(real); } catch { throw new VisualError(410, 'missing', 'the file is gone'); }
    if (real !== ctx.info.path || !st.isFile() || st.size !== ctx.info.size || st.mtimeMs !== ctx.info.mtimeMs) throw new VisualError(409, 'stale_revision', 'the file changed while the request was waiting');
  }

  async function perform(cap, body, { reauth }) {
    if (!cap || !cap.perms.includes('visual:write')) throw new VisualError(403, 'permission_denied', 'requires visual:write');
    const incarnation = strict(body, ['binding', 'outputId', 'contentRevision', 'action']);
    if (typeof body.action !== 'string' || !ACTIONS.has(body.action)) throw new VisualError(422, 'invalid_action', 'action must be open or reveal');
    const key = `${incarnation}|${body.outputId}`;
    if (busy.has(key)) throw new VisualError(409, 'action_in_progress', 'that file already has an action in progress');
    busy.add(key);
    try {
      const ctx = await authority(cap, reauth, incarnation, body.outputId, body.contentRevision);
      if (platform !== 'darwin') throw new VisualError(501, 'unsupported_platform', 'Open and Show in Finder need macOS on the Matrix host');
      await recheck(cap, reauth, ctx);
      const args = body.action === 'reveal' ? ['-R', ctx.info.path] : [ctx.info.path];
      let r;
      try { r = await exec(OPEN_BIN, args, { timeoutMs: execTimeoutMs, shell: false }); } catch { r = { exitCode: null, timedOut: false, spawnError: 'exec_failed' }; }
      if (r && r.timedOut) throw new VisualError(504, 'host_action_timeout', 'the operating system did not answer in time; nothing was retried');
      if (!r || r.spawnError) throw new VisualError(502, 'host_action_failed', 'the operating system command could not be started');
      if (r.exitCode !== 0) throw new VisualError(502, 'host_action_failed', 'the operating system refused the request');
      return { accepted: true, action: body.action, outputId: body.outputId, host: true,
        note: 'The Matrix host accepted the request. Whether a window appeared is not checked.' };
    } finally { busy.delete(key); }
  }

  async function thumbnail(cap, body, { reauth }) {
    if (!cap || !cap.perms.includes('visual:read')) throw new VisualError(403, 'permission_denied', 'requires visual:read');
    const incarnation = strict(body, ['binding', 'outputId', 'contentRevision']);
    const ctx = await authority(cap, reauth, incarnation, body.outputId, body.contentRevision);
    const limit = THUMB_MAX_BYTES[ctx.info.kind];
    if (!limit || ctx.info.size > limit) throw new VisualError(413, 'thumbnail_too_large', 'the file is too large for a thumbnail');
    let bytes;
    try { bytes = fs.readFileSync(ctx.info.path); } catch { throw new VisualError(410, 'missing', 'the file is gone'); }
    // The bytes sent are exactly the recorded revision, or nothing is.
    if (`sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` !== ctx.o.revision) throw new VisualError(409, 'stale_revision', 'the file changed while it was read');
    await recheck(cap, reauth, ctx);
    return { bytes, kind: ctx.info.kind, mime: ctx.info.mime };
  }

  return { perform, thumbnail, OPEN_BIN };
}

module.exports = { createFileOps, nativeExec, OPEN_BIN, THUMB_MAX_BYTES };
