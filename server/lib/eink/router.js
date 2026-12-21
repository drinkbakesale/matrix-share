// HTTP surface of the e-ink service: /api/eink/v1. Snapshot + SSE for reads,
// plain HTTP commands for writes. Every route is scope-checked; tokens travel
// only in the Authorization header.
const express = require('express');
const { CommandError, NEW_ID } = require('./service');
const { StoreError } = require('./store');
const { guard, scopeGate } = require('./input');
const fs = require('fs');
const voice = require('../voice-routes');
const wake = require('./wake');

function createRouter({ service, evidence, desk, auth, push, vapidPublicKey = () => null }) {
  const router = express.Router();
  router.use(express.json({ limit: '256kb' }));

  // Cross-site requests are refused before any handler runs. The same guard
  // and the same scope gate protect the input routes (see input.js), so the
  // two surfaces cannot drift apart.
  router.use(guard);

  // The laptop's `input` capability is deliberately absent from every scope
  // list below: it may do nothing on the session, draft, submit, hook or push
  // routes, and the existing capabilities may do nothing on the input routes.
  const need = (...scopes) => scopeGate(auth, ...scopes);

  const run = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out && out.status && out.body) return res.status(out.status).json(out.body);
      if (out !== undefined) res.json(out);
    } catch (err) {
      if (err instanceof CommandError) return res.status(err.status).json({ error: err.message, ...err.extra });
      if (err instanceof StoreError) return res.status(500).json({ error: `not saved: ${err.message}` });
      console.error('[eink] request failed:', err);
      res.status(500).json({ error: `internal error: ${err.message}` });
    }
  };

  const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

  router.post('/pair', run((req) => {
    const out = auth.redeemPairCode(body(req).code, String(body(req).label || '').slice(0, 80));
    if (out.error) throw new CommandError(403, out.error);
    return { token: out.token, scope: out.scope };
  }));

  router.get('/snapshot', need('device', 'controller'), run(() => service.snapshot(push.health)));

  router.get('/events', need('device', 'controller'), (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${data}\n\n`);
    const snap = service.snapshot(push.health);
    send('snapshot', JSON.stringify({ snapshot: snap, epoch: snap.epoch, revision: snap.revision, protocol: snap.protocol }));
    const remove = service.addClient(send);
    req.on('close', remove);
  });

  router.post('/select', need('device', 'controller'), run((req) => service.select(body(req))));
  router.post('/view', need('device', 'controller'), run((req) => service.setView(body(req))));
  // The tablet types too: its own keyboard, or the iPad's keys relayed into the box tapped on it.
  router.put('/draft', need('device', 'controller'), run((req) => service.putDraft(body(req))));
  // Hold-to-talk from the iPhone/iPad: the audio is transcribed by Matrix's own
  // voice stack and the text is added to the end of the named box's draft (the
  // box that was the RM2's typing target when the button was pressed). Nothing
  // is sent; Send stays a separate, explicit action.
  const dictationUpload = require('multer')({ dest: voice.audioUploadDir, limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4 } }).single('audio');
  router.post('/dictate', need('controller'), (req, res, next) => dictationUpload(req, res, (err) => {
    if (!err) return next();
    res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'recording is too long (10 MB limit)' : `bad upload: ${err.message}` });
  }), run(async (req) => {
    const file = req.file;
    try {
      const mode = body(req).mode;
      if (mode === 'wake' || mode === 'listen') return await wakeDictate(file, { armed: body(req).armed === '1', open: mode === 'listen' });
      const sid = body(req).session_id;
      if (!file) throw new CommandError(400, 'no audio');
      // Checked before the slow transcription, and again by appendDraft after it.
      if (sid !== NEW_ID && !service.st.sessions.has(sid)) throw new CommandError(404, 'unknown session; nothing was added');
      let text;
      try { text = await voice.transcribeFile(file.path); } catch (err) { throw new CommandError(422, `could not read the recording: ${err.message}`); }
      if (!text || !text.trim()) return { text: '', draft: (service.drafts()[sid] || null), note: 'nothing was understood' };
      const out = service.appendDraft({ session_id: sid, text });
      return { text: out.added.trim(), draft: out.draft };
    } finally {
      if (file) fs.unlink(file.path, () => {});
    }
  }));
  // The box the RM2 types into right now, by the same rule as Control's
  // target(): "Start a New Session" when that box was tapped, else the
  // selected session. null when neither is there.
  function typingTarget() {
    if (desk.st.focus && desk.st.focus.target === NEW_ID) return { session_id: NEW_ID, title: 'Start a New Session' };
    const sess = service.st.sessions.get(service.st.selection.session_id);
    return sess ? { session_id: sess.id, title: sess.label } : null;
  }

  // The always-on listener (public/listen/): every clip it hears comes here.
  // mode=listen adds every clip with words; mode=wake only the words after a
  // leading "hey type". They go to whichever box is selected when the clip has
  // been transcribed. Never sent. Ignored clips add nothing and their text is
  // not kept or returned.
  async function wakeDictate(file, { armed, open }) {
    if (!file) throw new CommandError(400, 'no audio');
    let raw;
    try { raw = await voice.transcribeFile(file.path); } catch (err) { throw new CommandError(422, `could not read the recording: ${err.message}`); }
    let heard;
    if (open) { const text = wake.listen(raw); heard = { wake: !!text, text }; } else heard = wake.parse(raw, { armed });
    if (!heard.wake) return { ignored: true };
    const t = typingTarget();
    if (!t) throw new CommandError(409, 'no box selected on the reMarkable; nothing was added');
    if (!heard.text) return { wake: true, text: '', session_id: t.session_id, title: t.title };
    const out = service.appendDraft({ session_id: t.session_id, text: heard.text });
    return { wake: true, text: out.added.trim(), draft: out.draft, session_id: t.session_id, title: t.title };
  }

  router.post('/submit', need('device', 'controller'), run((req) => submit(body(req))));
  router.post('/bind', need('controller'), run((req) => service.bind(body(req))));
  router.post('/focus', need('device', 'controller'), run((req) => desk.focus(body(req))));
  router.post('/dismiss', need('device', 'controller'), run((req) => desk.dismiss(body(req))));
  router.post('/start', need('device', 'controller'), run((req) => desk.startRecent(body(req))));

  // A draft goes to its session's pane, or, for the new-session box, starts a
  // session. While Claude is asking a question, a draft that is only option
  // keys ("2", or "1 3" for several) answers it the way Control's buttons do.
  async function submit(b) {
    if (b.session_id === NEW_ID) {
      const d = service.drafts()[NEW_ID];
      if (!d || !d.text) throw new CommandError(409, 'the new-session box is empty; nothing to start');
      if (d.revision !== b.draft_revision) throw new CommandError(409, 'the text changed since Start was pressed; nothing was started');
      return desk.newSession(d.text, () => service.clearDraft(NEW_ID, d.revision));
    }
    const sess = service.st.sessions.get(b.session_id);
    const d = service.drafts()[b.session_id];
    const keys = d && d.text.trim() ? d.text.trim().split(/[\s,]+/) : [];
    const res = sess ? service.agentPane(sess) : {};
    const q = res.binding && res.binding.reducer.question;
    const opts = !q ? [] : q.kind === 'permission' ? q.options : q.questions && q.questions.length === 1 ? q.questions[0].options : [];
    if (q && keys.length && d.revision === b.draft_revision && keys.every((k) => opts.some((o) => o.key === k))) {
      const out = await service.sendKeysCommand('answer', { ...b, question_id: q.id, keys }, (target) => evidence.answerKeys(target, { question_id: q.id, keys }));
      if (out.status === 200) service.clearDraft(b.session_id, d.revision);
      return out;
    }
    return service.submit(b);
  }

  router.post('/answer', need('controller'), run((req) => {
    const b = body(req);
    return service.sendKeysCommand('answer', b, (target) => evidence.answerKeys(target, b));
  }));

  router.post('/key', need('controller'), run((req) => {
    const b = body(req);
    return service.sendKeysCommand('key', b, () => b.keys);
  }));

  // Hook evidence: a hook-scope capability, and never through a proxy.
  router.post('/hook', need('hook'), run((req) => {
    if (req.headers['x-forwarded-for'] || req.headers['tailscale-user-login']) throw new CommandError(403, 'hook evidence is accepted only from this Mac');
    const a = req.socket.remoteAddress || '';
    if (!(a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1')) throw new CommandError(403, 'hook evidence is accepted only from this Mac');
    return evidence.ingest(body(req));
  }));

  router.get('/push/vapid-key', need('controller'), run(() => {
    const key = vapidPublicKey();
    if (!key) throw new CommandError(503, 'VAPID keys are not configured; run npm run setup on the Mac');
    return { publicKey: key };
  }));
  router.post('/push/subscribe', need('controller'), run((req) => {
    const out = push.subscribe(body(req).subscription);
    if (out.error) throw new CommandError(400, out.error);
    return out;
  }));
  router.get('/push/health', need('device', 'controller'), run(() => push.health()));

  router.use((req, res) => res.status(404).json({ error: 'unknown e-ink endpoint' }));
  // Body-parser failures (oversize, malformed JSON) are explicit JSON 4xx.
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(err.status && err.status < 500 ? err.status : 400).json({ error: err.type === 'entity.too.large' ? 'payload too large' : 'malformed request body' });
  });
  return router;
}

module.exports = { createRouter };
