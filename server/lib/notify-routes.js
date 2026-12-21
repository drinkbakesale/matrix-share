'use strict';
// Notification intake, Web Push fan-out, SSE toasts, attention and tmux input.
//
// Exact-target routing is the contract clients depend on: a notification only ever carries
// a server-resolved tmux session, and an unresolved alert carries none so no client opens
// somebody else's terminal. Extracted from server.js with no behaviour change.

const fs = require('fs');
const path = require('path');
const webpush = require('web-push');
const { cleanLabel } = require('./session-identity');
const { VAPID_PATH, SUBS_PATH } = require('./matrix-config');
const attention = require('./attention');
const chatFeed = require('./chat-feed');
const { resolveLiveNotificationTarget } = require('./sessions');
const { typeInto } = require('./pane-stream');
const { MATRIX_HOME } = require('./matrix-config');
const turnDone = require('./turn-done').createTurnDone({
  attention, tmux: require('./type-parts').tmux, linksDir: path.join(MATRIX_HOME, 'session-links'),
});

// VAPID "sub" must be a valid mailto:/https: URI with a routable domain — Apple Push
// Services rejects localhost/non-routable domains with 403 BadJwtToken.
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:matrix@example.com';

const sseClients = new Set();
let pendingAlerts = [];
let vapid = null;
let pushSubscriptions = [];

function loadVapid() {
  try {
    vapid = JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'));
    webpush.setVapidDetails(VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);
  } catch {
    console.warn(`[web-push] Could not load VAPID keys from ${VAPID_PATH}`);
    console.warn('[web-push] Run "npm run setup" to generate VAPID keys, or create vapid.json manually.');
    console.warn('[web-push] Push notifications will be disabled until vapid.json exists.');
  }
  try { pushSubscriptions = JSON.parse(fs.readFileSync(SUBS_PATH, 'utf8')); } catch {}
  return vapid;
}

function saveSubs() {
  try {
    fs.mkdirSync(path.dirname(SUBS_PATH), { recursive: true });
    fs.writeFileSync(SUBS_PATH, JSON.stringify(pushSubscriptions));
    return true;
  } catch (err) {
    console.error('[push] failed to save subscriptions:', err.message);
    return false;
  }
}

// A subscription belongs to the device that made it. Once that device is unpaired (`matrix unpair`) its alerts
// stop: sends only go to subscriptions whose device is still paired (or is this Mac), and the rest are dropped.
function activeSubs() {
  let ids = null; let storeExists = true;
  try { ids = new Set(JSON.parse(fs.readFileSync(path.join(MATRIX_HOME, 'devices.json'), 'utf8')).map(d => d.id)); } catch (err) {
    if (err.code === 'ENOENT') { ids = new Set(); storeExists = false; } else {
      // A damaged device store must not delete anyone's subscription: send nothing, keep the records, say so.
      console.error('[push] devices.json unreadable, sending no alerts and keeping subscriptions:', err.message);
      return [];
    }
  }
  // A subscription with no deviceId predates pairing: it is only kept while no device store exists at all.
  const keep = pushSubscriptions.filter(s => s.deviceId === 'local' || (s.deviceId ? ids.has(s.deviceId) : !storeExists));
  if (keep.length !== pushSubscriptions.length) { pushSubscriptions = keep; saveSubs(); }
  return pushSubscriptions;
}

// A real Web Push to every subscribed phone, with a per-subscription result. "sent" means the push
// service accepted it, not that a phone showed it: the setup page asks the person to confirm.
async function sendTestPush(testId) {
  if (!vapid) return { ok: false, reason: 'no_vapid', sent: 0, failed: 0, subscriptions: 0 };
  const payload = JSON.stringify({ title: 'Matrix setup test', body: 'If you can read this, phone alerts work.', session: '', targetSession: '', project: 'setup', testId });
  let sent = 0, failed = 0; const errors = [];
  for (const sub of [...activeSubs()]) {
    try { await webpush.sendNotification(sub, payload); sent += 1; } catch (err) {
      failed += 1; errors.push(err.statusCode || err.code || 'error');
      if (err.statusCode === 404 || err.statusCode === 410) { pushSubscriptions = pushSubscriptions.filter(x => x.endpoint !== sub.endpoint); saveSubs(); }
    }
  }
  return { ok: sent > 0, sent, failed, errors, subscriptions: pushSubscriptions.length };
}

// targetSession is the resolved tmux session ('' when none); project is the human label.
async function sendPush(title, body, targetSession, project) {
  if (!vapid) return; // Push not configured
  const payload = JSON.stringify({ title, body, session: targetSession, targetSession, project });
  const dead = [];
  for (const sub of [...activeSubs()]) {
    try {
      await webpush.sendNotification(sub, payload);
      console.log('[push] sent');
    } catch (err) {
      const detail = err.statusCode || err.message || err.code || err.name || String(err);
      console.error(`[push] failed: ${detail}`, err.body || '');
      if (err.statusCode === 404 || err.statusCode === 410) dead.push(sub.endpoint);
    }
  }
  if (dead.length) {
    pushSubscriptions = pushSubscriptions.filter(s => !dead.includes(s.endpoint));
    saveSubs();
  }
}

// Completion messages: the Stop hook's "Task finished" and Claude Code's idle "Claude is waiting for your input"
// (sent a minute after any finished turn). Permission prompts and questions still alert. A finished turn
// flags its row through /api/attention/activity instead (lib/turn-done.js), only once Claude is really done.
const COMPLETION = /^\s*task finished\s*$|waiting for your input/i;
function isCompletion(msg) { return COMPLETION.test(String(msg || '')); }

// A producer may name the tab or file an alert is about. Explicit sources only: the `target` object, or a structured
// `matrixTarget` inside the Notification hook's own stdin JSON (`hookInput`, forwarded verbatim and bounded). Generic hook
// text never yields one. Shape and ownership are validated by the alert authority; any failure just means "no target".
function requestedTarget(body) {
  if (body.target !== undefined && body.target !== null) return body.target;
  if (typeof body.hookInput === 'string' && body.hookInput.length <= 8192 && body.hookInput.includes('matrixTarget')) {
    try { const j = JSON.parse(body.hookInput); return j && typeof j === 'object' ? j.matrixTarget : null; } catch { return null; }
  }
  return null;
}
const alertTicket = new Map();       // session → highest intake ticket applied (a slower older intake never overwrites a newer one)
let ticketSeq = 0;
const isLoopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes((req.socket && req.socket.remoteAddress) || '');

function broadcast(notification) {
  const payload = `data: ${JSON.stringify(notification)}\n\n`;
  for (const client of sseClients) client.write(payload);
  return sseClients.size;
}

function mount(app, { providerRelay = null, deviceOf = () => null } = {}) {
  app.get('/api/notifications/stream', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write('data: {"type":"connected"}\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  app.get('/api/push/vapid-key', (req, res) => {
    if (!vapid) return res.status(503).json({ error: 'VAPID keys not configured. Run npm run setup.' });
    res.json({ publicKey: vapid.publicKey });
  });

  app.post('/api/push/subscribe', (req, res) => {
    const sub = req.body && typeof req.body === 'object' ? { ...req.body, deviceId: deviceOf(req) } : null;
    if (!sub || !sub.endpoint) return res.status(400).json({ error: 'invalid subscription' });
    const existing = pushSubscriptions.find(s => s.endpoint === sub.endpoint);
    if (existing && existing.deviceId !== sub.deviceId) { existing.deviceId = sub.deviceId; saveSubs(); }
    if (!existing) {
      pushSubscriptions.push(sub);
      if (!saveSubs()) { pushSubscriptions = pushSubscriptions.filter(s => s !== sub); return res.status(500).json({ error: 'could not save the subscription on the Mac' }); }
    }
    res.json({ ok: true, subscriptions: pushSubscriptions.length });
  });

  // The hook sends a project/session label and (newer hooks) its own tmux session. Resolve
  // that to one live tmux session; when nothing resolves, deliver the alert with no target.
  app.post('/api/notify', async (req, res) => {
    const body = req.body || {};
    const msg = typeof body.message === 'string' && body.message ? body.message : 'Claude needs input';

    // Ignore the "how is Claude doing" session check — not a real question
    if (/how is claude/i.test(msg)) return res.json({ ok: true, ignored: true });
    // A finished turn is not a request for the user (user decision 2026-11-10): no toast, push or highlight.
    if (isCompletion(msg)) return res.json({ ok: true, ignored: 'completion' });

    const resolved = await resolveLiveNotificationTarget({
      tmuxSession: body.tmuxSession, session: body.session, project: body.project,
    });
    const targetSession = resolved.targetSession || '';
    const projectLabel = resolved.projectName || cleanLabel(body.project) || cleanLabel(body.session) || 'Matrix';
    const dismissKey = targetSession || cleanLabel(body.session) || cleanLabel(body.project);

    // '*' suppresses everything; a specific message suppresses only that exact repeat.
    const dismissedMsg = attention.dismissedUntilChange[dismissKey];
    if (dismissedMsg && (dismissedMsg === '*' || dismissedMsg === msg)) {
      return res.json({ ok: true, suppressed: true });
    }
    delete attention.dismissedUntilChange[dismissKey];

    // Identity of this accepted alert, and (explicit producers only) the tab or file it is about, resolved against
    // the exact live incarnation. The last accepted alert wins, so a targetless one replaces a targeted one.
    const ticket = ++ticketSeq;
    const alertId = attention.newAlertId();
    let association = null;
    const asked = requestedTarget(body);
    const authority = attention.alertAuthority();
    if (targetSession && authority) {
      try { association = await authority.associate(targetSession, asked); } catch { association = null; }
    }
    const target = association ? association.target : null;

    const notification = {
      type: 'notification', message: msg, project: projectLabel,
      session: targetSession, targetSession, timestamp: Date.now(),
      ...(targetSession ? { alertId, targetKind: target ? target.kind : null } : {}),
    };
    pendingAlerts.push({ session: targetSession, targetSession, project: projectLabel, message: msg, timestamp: Date.now() });
    if (targetSession && (alertTicket.get(targetSession) || 0) < ticket) {
      alertTicket.set(targetSession, ticket);
      attention.pendingAttention[targetSession] = true;
      attention.lastSeenQuestions[targetSession] = msg;
      attention.setAlert(targetSession, { alertId, incarnation: association ? association.incarnation : null, target });
    }
    const delivered = broadcast(notification);
    sendPush(projectLabel, msg, targetSession, projectLabel);
    res.json({
      ok: true, delivered, pushSubs: pushSubscriptions.length,
      targetSession: targetSession || null, via: resolved.via,
      ...(targetSession ? { alertId, target: target ? target.kind : null } : {}),
    });
  });

  // Discovery for producers: the browser references and registered documents of one exact live session that an alert
  // may name (see docs/visual-companion.md). Loopback only, like the hooks that call it.
  app.get('/api/alert-targets', async (req, res) => {
    if (!isLoopback(req)) return res.status(403).json({ error: 'local hooks only' });
    const q = req.query || {};
    const r = await resolveLiveNotificationTarget({ tmuxSession: q.tmuxSession, session: q.session, project: q.project });
    const authority = attention.alertAuthority();
    if (!r.targetSession || !authority) return res.json({ session: null, browser: [], documents: [] });
    let out = null;
    try { out = await authority.list(r.targetSession); } catch { out = null; }
    res.json(out || { session: r.targetSession, browser: [], documents: [] });
  });

  app.get('/api/pending-alert', (req, res) => {
    if (pendingAlerts.length === 0) return res.json({ alert: null });
    const latest = pendingAlerts[pendingAlerts.length - 1];
    pendingAlerts = [];
    res.json({ alert: latest });
  });

  app.post('/api/test-notify', (req, res) => {
    const delivered = broadcast({
      type: 'notification', message: req.body.message || 'Test notification from Matrix',
      project: 'test', session: '', targetSession: '', timestamp: Date.now(),
    });
    res.json({ ok: true, delivered });
  });

  app.post('/api/dismiss', (req, res) => {
    const { session } = req.body;
    if (!session) return res.status(400).json({ error: 'session required' });
    attention.dismissSession(session);
    res.json({ ok: true });
  });

  // Claude Code hooks on this Mac report that the user answered a session in its own terminal
  // (UserPromptSubmit) or a tool ran after an approval (PostToolUse). Only loopback callers:
  // nothing off this machine may clear another session's attention.
  app.post('/api/attention/clear', (req, res) => {
    const from = req.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(from)) return res.status(403).json({ error: 'local hooks only' });
    const session = req.body && req.body.tmuxSession;
    if (typeof session !== 'string' || !session) return res.status(400).json({ error: 'tmuxSession required' });
    attention.clearForSession(session);
    chatFeed.poke(session);   // the hook saw activity: push any new chat lines now
    res.json({ ok: true });
  });

  // The Stop hook reports that a session finished a turn. That ends a snooze (the dismissed
  // wait is over) without touching a flag that is still up. Loopback only, like the clear.
  app.post('/api/attention/activity', (req, res) => {
    const from = req.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(from)) return res.status(403).json({ error: 'local hooks only' });
    const session = req.body && req.body.tmuxSession;
    if (typeof session !== 'string' || !session) return res.status(400).json({ error: 'tmuxSession required' });
    attention.endSnooze(session);
    chatFeed.poke(session);   // a finished turn: push the final reply and "your turn" now
    turnDone.schedule(session);   // flag the row once Claude is done and will not carry on alone
    res.json({ ok: true });
  });

  // Same typing rule as the terminal stream: text and return as separate writes, so a long
  // message is submitted rather than left in the input box. Argument vector, no shell.
  app.post('/api/send', async (req, res) => {
    const { session, text } = req.body;
    if (!session || !text) return res.status(400).json({ error: 'session and text required' });
    try {
      // Provider-native sessions must never receive a terminal paste. A configured resolver owns
      // the exact durable binding and returns true after queuing; false means this is the legacy
      // tmux/Claude path. This keeps callers of the older API safe while browser clients use the
      // provider-specific relay directly.
      const providerResult = providerRelay && await providerRelay({ session: String(session), text: String(text) });
      if (providerResult) {
        attention.clearForSession(session);
        return res.json({ ok: true, delivered: 'queued' });
      }
      await typeInto(session, String(text) + '\r');
      attention.clearForSession(session);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

module.exports = { mount, loadVapid, sseClients, hasVapid: () => !!vapid, isCompletion, sendTestPush, subscriptionCount: () => activeSubs().length };
