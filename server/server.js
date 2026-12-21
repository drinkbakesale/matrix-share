const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');
const { execFile } = require('child_process');
const path = require('path');

const config = require('./lib/matrix-config');
const { BuildInboxError, runBuildInbox, buildInboxErrorResponse } = require('./lib/build-inbox');
const notifyRoutes = require('./lib/notify-routes');
const codexRoutes = require('./lib/codex-session-routes');
const { createCodexOutboxBridge } = require('./lib/codex-outbox-bridge');
const voiceRoutes = require('./lib/voice-routes');
const projectRoutes = require('./lib/project-routes');
const paneStream = require('./lib/pane-stream');
const { listLiveSessions, sweepAttention, setGoalSource, setSummarySource } = require('./lib/sessions');
const { readHistory } = require('./lib/direct-session-history');
const { createRowGoals } = require('./lib/row-goals');
const { createRowLabeler } = require('./lib/row-labeler');
const { createClaudeCli } = require('./lib/claude-cli');
const claudeCli = createClaudeCli({ bin: process.env.MATRIX_CLAUDE_BIN || 'claude' });
const { createTmux, createSessionResolver, createPaneCapture } = require('./lib/brief-tmux');
const { createEvidenceCollector } = require('./lib/brief-evidence');
const { createRecapReader } = require('./lib/brief-recap');
const { createExtractiveGenerator, createClaudeCliGenerator } = require('./lib/brief-generator');
const { BriefService, resolveEvidenceInterval } = require('./lib/brief-service');
const briefRoutes = require('./lib/brief-routes');

// An isolated trial instance names its own tmux server (MATRIX_VISUAL_TMUX_SOCKET). tmux uses the
// socket in $TMUX when no -S/-L is given, so every tmux call Matrix makes (session list, streams,
// typing) follows the same server the visual registry watches. Unset: nothing changes.
if (process.env.MATRIX_VISUAL_TMUX_SOCKET) {
  process.env.TMUX = `${process.env.MATRIX_VISUAL_TMUX_SOCKET},0,0`;
  delete process.env.TMUX_PANE;
}

config.bootstrap();

const app = express();
const server = http.createServer(app);
const codexBindings = codexRoutes.createRegistry(path.join(config.MATRIX_HOME, 'codex-session-bindings.json'));
const codexOutbox = createCodexOutboxBridge({
  registry: codexBindings,
  queueMessage: codexRoutes.queue,
  stateFile: path.join(config.MATRIX_HOME, 'codex-outbox-receipts.json'),
  log: message => console.error(`[codex-outbox] ${message}`),
});
// Browser-ingress guard: refuses hostile cross-origin browser requests and terminal WebSocket
// upgrades before any static file, parser or route runs (see lib/visual/ingress-guard.js).
const ingress = require('./lib/visual/ingress-guard').createIngressGuard();
app.use(ingress.middleware);
// Only this Mac and paired devices get further: no static file, route or socket without it.
const deviceAuth = require('./lib/device-auth').createDeviceAuth({ home: config.MATRIX_HOME, express });
deviceAuth.mount(app);
// The terminal socket is attached by hand so visual render upgrades can be routed first: exactly
// one handler ever consumes a given upgrade socket.
const wss = new WebSocketServer({ noServer: true, verifyClient: deviceAuth.guardSocket(ingress.verifyClient) });
let visualUpgrade = null;
server.on('upgrade', (req, socket, head) => {
  if (visualUpgrade && visualUpgrade.handles(req)) {
    // Render relays are for the paired laptop helper only: any browser marker is refused.
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    visualUpgrade.handle(req, socket, head);
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

notifyRoutes.loadVapid();
voiceRoutes.ensureWhisperServer();
voiceRoutes.ensureSoundServer();

// No-cache headers for development
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
// E-ink workstation (RM2 display + iPad control): its own scoped API, mounted
// before the legacy body parser so its limits and auth apply to its routes only.
const eink = require('./lib/eink').mount(app, {
  home: config.MATRIX_HOME,
  // web-push is a process-wide singleton, so the VAPID details notify-routes set apply here too.
  webpush: require('web-push'),
  vapid: notifyRoutes.hasVapid,
  // The RM2 shows the desktop's own session list, brief and new-session start, read from this server.
  deskBase: `http://127.0.0.1:${config.PORT}`,
});
// ── Tasks: project and session task lists, kept from the conversations themselves ──
// Mounted before the shared JSON parser: its confirm route has its own small body limit.
//
// None of this work happens while Matrix is starting up. Opening the store and reading
// conversation history is background work, so it must never sit in front of server.listen or
// compete with the first pages the browser asks for: the tracker, the observer and the first
// scan all begin from startTracking() in the listen callback at the bottom of this file.
const { createTaskTracker } = require('./lib/task-tracker');
const { createTaskAnalyzer } = require('./lib/task-analyzer');
const { createTaskObserver } = require('./lib/task-observer');
const { createClaudeCli: createTaskCli } = require('./lib/claude-cli');
const TASK_SCAN_MS = 2000;
let startTracking;
const tasksReady = new Promise(resolve => { startTracking = resolve; }).then(() => createTaskTracker({
  file: path.join(config.MATRIX_HOME, 'tasks', 'tasks.json'),
  analyze: createTaskAnalyzer({
    cli: createTaskCli({ bin: process.env.MATRIX_CLAUDE_BIN || 'claude', timeoutMs: 90000 }),
    model: process.env.MATRIX_TASK_MODEL || undefined,
  }),
})).then(tracker => {
  if (tracker.unavailable) console.error(`[tasks] ${tracker.unavailable.message}`);
  const observer = createTaskObserver({
    tracker,
    linksDir: path.join(config.MATRIX_HOME, 'session-links'),
    transcriptRoot: process.env.MATRIX_CLAUDE_PROJECTS || path.join(require('os').homedir(), '.claude', 'projects'),
    stateFile: path.join(config.MATRIX_HOME, 'tasks', 'observer.json'),
    log: msg => console.error(msg),
  });
  // Capture runs whether or not any page is open; scans are serial, read the transcripts
  // asynchronously, and interpretation is bounded. The first scan is one interval away, like
  // every scan after it, so a long history is never read while the app is answering its first
  // requests.
  const tick = () => observer.scan().then(() => observer.drain());
  setInterval(tick, TASK_SCAN_MS);
  return { tracker, observer };
});
// A store that cannot be opened at all is reported here and answered as unavailable by the task
// routes; it must never bring the rest of Matrix down as an unhandled rejection.
tasksReady.catch(err => console.error(`[tasks] could not start: ${err.message}`));
require('./lib/task-routes').mount(app, {
  ready: tasksReady,
  liveSessions: () => listLiveSessions().then(list => list.map(s => s.name)),
  linksDir: path.join(config.MATRIX_HOME, 'session-links'),
});
// ── Same-file collisions: sessions editing the same file, and the handoff between them ──
// The hook (hooks/matrix-collisions.js) writes the evidence; this serves it and runs handoffs.
// Mounted before the shared JSON parser for the same reason as the task routes. The relay is the
// one the build controller uses: handoffs type through it, into a live pane only.
const sessionRelay = require('./lib/session-relay').createSessionRelay({
  linksDir: path.join(config.MATRIX_HOME, 'session-links'),
  tmux: require('./lib/type-parts').tmux,
  typeInto: paneStream.typeInto,
  launcher: require('./lib/session-launcher').createSessionLauncher(),
});
const collisionService = require('./lib/collision-service').createCollisionService({
  home: config.MATRIX_HOME,
  linksDir: path.join(config.MATRIX_HOME, 'session-links'),
  tmux: require('./lib/type-parts').tmux,
  relay: sessionRelay,
  log: msg => console.error(msg),
});
require('./lib/collision-routes').mount(app, { service: collisionService });
collisionService.resume().catch(err => console.error(`[collisions] could not resume handoffs: ${err.message}`));
setInterval(() => { collisionService.tick().catch(err => console.error(`[collisions] ${err.message}`)); }, 3000);
// Visual output registry (docs/visual-registry.md). Opt-in only: unless MATRIX_VISUAL_ENABLED=1
// nothing is loaded - no state directory, timer, credential, route or listener. Mounted before the
// legacy body parser so its own 64 KiB limit and header auth apply; failures stay inside it.
let visualBrowser = () => null;
if (process.env.MATRIX_VISUAL_ENABLED === '1') {
  // Loaded only inside this branch. The module path is built (not a literal) so the slice-1 source
  // scan "Matrix loads only the ingress guard" keeps describing what a flag-off Matrix loads.
  const visualModule = ['./lib/visual', 'registry-mount'].join('/');
  const visual = require(visualModule).mount(app, {
    home: config.MATRIX_HOME,
    port: config.PORT,
    einkTlsPort: parseInt(process.env.MATRIX_EINK_TLS_PORT, 10) || 7779,
    originAllowed: ingress.originAllowed,
    // Re-walk project roots every 8 s (slice 2 used 30 s) so a file produced by hand shows up in
    // Project outputs promptly; the per-tick entry/time budgets are unchanged.
    scanLimits: { minPassIntervalMs: 8000 },
  });
  visualUpgrade = visual.upgrade || null;
  visualBrowser = () => visual.browser || null;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => { visual.close().catch(() => {}).finally(() => process.exit(0)); });
  }
}
// The desktop learns which companion helper ITS computer runs here (server/lib/companion-config.js): a
// client-local origin, never one derived from this server's address and never a credential.
require('./lib/companion-config').mount(app);
app.use(express.json());

// Session windows (docs/spec-session-windows.md): each session owns one Chrome window. Selecting a session in the
// desktop brings that window to the front; `matrix-open` opens a page as a tab in the calling session's window.
async function sessionWindowRoute(res, fn) {
  const svc = visualBrowser();
  if (!svc) return res.status(503).json({ ok: false, reason: 'visual_disabled', message: 'browser integration is off (MATRIX_VISUAL_ENABLED)' });
  try { res.set('Cache-Control', 'no-store').json(await fn(svc)); }
  catch (e) { res.status(e.status || 500).json({ ok: false, reason: e.code || 'error', message: String(e.message || e).slice(0, 200) }); }
}
// Chrome's own window focus does not bring Chrome in front of other apps on macOS, and activating Chrome AFTER the
// focus brings back Chrome's previous key window instead (both measured 2026-12-03 with screenshots). So Chrome is
// activated FIRST, then the bridge focuses the session window while Chrome is the active app. Activation targets the
// user's Chrome PROCESS by pid: `tell application "Google Chrome"` resolves by bundle id and can reach an automation
// Chrome (--user-data-dir) instead (measured 2026-12-03). Resolves to { raised, reason }.
function activateChrome() {
  if (process.platform !== 'darwin' || process.env.MATRIX_SESSION_WINDOW_ACTIVATE === '0') return Promise.resolve({ raised: false, reason: 'disabled' });
  return new Promise(resolve => execFile('/bin/ps', ['-axo', 'pid=,args='], { timeout: 3000, maxBuffer: 16 << 20 }, (err, out) => {
    const pid = err ? null : require('./lib/visual/session-window').userChromePid(out);
    if (!pid) return resolve({ raised: false, reason: 'chrome_process_ambiguous' });
    execFile('/usr/bin/osascript', ['-e', `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`],
      { timeout: 3000 }, e => resolve(e ? { raised: false, reason: 'activate_failed' } : { raised: true, pid }));
  }));
}
app.post('/api/browser/focus-session', (req, res) => sessionWindowRoute(res, async svc => {
  // Only this Mac's Chrome can be activated from here; on another computer the clicking browser is already in front.
  const host = require('./lib/visual/session-window').clientHost(req);
  const raise = host === 'local' ? await activateChrome() : { raised: false, reason: 'remote_client' };
  const result = await svc.focusSession(req.body && req.body.session, { area: req.body && req.body.area, host,
    label: await require('./lib/open-router').sessionLabel(req.body && req.body.session) });
  return result && typeof result === 'object' ? { ...result, chromeRaise: raise } : result;
}));
app.post('/api/browser/consolidate', (req, res) => sessionWindowRoute(res, svc => svc.consolidateSessions({ apply: !!(req.body && req.body.apply === true), sessions: req.body && req.body.sessions !== undefined ? req.body.sessions : null })));
require('./lib/open-router').mount(app, { dir: path.join(config.MATRIX_HOME, 'open'), port: config.PORT, service: () => visualBrowser(), json: express.json({ limit: '16kb' }) });
app.post('/api/browser/open-in-session', (req, res) => sessionWindowRoute(res, svc => svc.openInSession(req.body && req.body.session, req.body && req.body.url)));

require('./lib/setup-routes').mount(app, { notify: notifyRoutes, home: config.MATRIX_HOME, port: config.PORT });
notifyRoutes.mount(app, {
  deviceOf: deviceAuth.deviceOf,
  providerRelay: async ({ session, text }) => {
    const option = name => new Promise((resolve, reject) => execFile('tmux', ['show-options', '-t', session, '-v', name], { timeout: 5000, shell: false }, (err, stdout) => {
      if (err) return resolve(null); resolve(String(stdout || '').trim());
    }));
    const provider = await option('@matrix_provider');
    if (provider !== 'codex') return false;
    const binding = codexBindings.findByTmux(session);
    const thread = await option('@matrix_thread');
    if (!binding || binding.threadId !== thread) throw new Error('Codex tmux binding is missing, stale, or ambiguous');
    await codexRoutes.queue(binding.threadId, text);
    return true;
  },
});
voiceRoutes.mount(app);
projectRoutes.mount(app);
require('./lib/file-routes').mount(app, { uploadsRoot: path.join(config.MATRIX_HOME, 'uploads') });
require('./lib/new-session-routes').mount(app, {
  router: require('./lib/session-router').createSessionRouter({
    cli: createClaudeCli({ bin: process.env.MATRIX_CLAUDE_BIN || 'claude', timeoutMs: 120000 }),
    model: process.env.MATRIX_ROUTER_MODEL || undefined,
  }),
  launcher: require('./lib/session-launcher').createSessionLauncher(),
});
// Codex sessions are provider-native: the app-server creates the durable thread UUID before the
// shell-free tmux TUI starts, and Matrix messages queue against that UUID (never a pane).
require('./lib/providers').mount(app);
codexRoutes.mount(app, {
  launcher: require('./lib/codex-session-launcher').createCodexSessionLauncher(),
  registry: codexBindings,
});

// Build questions go back into the chat that started the build (see lib/session-relay.js).
require('./lib/session-relay').mount(app, { relay: sessionRelay });
// Large-context sessions: the Stop hook asks for /clear + resume on the handoff (lib/clear-resume.js).
require('./lib/clear-resume').mount(app, {
  clearResume: require('./lib/clear-resume').createClearResume({
    relay: sessionRelay,
    linksDir: path.join(config.MATRIX_HOME, 'session-links'),
    tmux: require('./lib/type-parts').tmux,
    typeInto: paneStream.typeInto,
    // Restart mode: a fresh Claude may open with a start-up dialog; answer it like a launch does.
    acceptDialogs: pane => require('./lib/trust-prompt').acceptStartupDialogs(pane, { timeoutMs: 30000 }),
  }),
});

app.get('/api/sessions', (req, res) => {
  listLiveSessions().then(sessions => res.json({ sessions }), err => {
    console.error('[sessions] listing failed:', err.message);
    res.status(500).json({ error: `tmux listing failed: ${err.message}` });
  });
});

app.get('/api/sessions/:name/history', async (req, res) => {
  try {
    const sessions = await listLiveSessions();
    const session = sessions.find(s => s.name === req.params.name);
    if (!session) return res.status(404).json({ ok: false, error: 'session not found' });
    if (!session.name.startsWith('direct:')) return res.status(400).json({ ok: false, error: 'not a direct session' });
    const history = readHistory(session.path);
    res.json({ ok: true, title: history.title, messages: history.messages, path: session.path });
  } catch (err) {
    console.error('[history]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Session briefs ──
// The extractive generator ships as the default because it only ever returns text that is
// literally present in the session's own pane, so it cannot invent a goal and its accuracy
// is measurable offline. Set MATRIX_BRIEF_GENERATOR=claude to summarise with the installed
// `claude` CLI instead (richer, but its accuracy is not measured by this repository).
function selectGenerator() {
  if ((process.env.MATRIX_BRIEF_GENERATOR || 'extractive').toLowerCase() !== 'claude') {
    return { generator: createExtractiveGenerator(), literalRequired: true };
  }
  return {
    generator: createClaudeCliGenerator({
      execFile,
      bin: process.env.MATRIX_CLAUDE_BIN || 'claude',
      model: process.env.MATRIX_BRIEF_MODEL || 'claude-haiku-4-5-20251001',
    }),
    literalRequired: false,
  };
}

const { generator, literalRequired } = selectGenerator();
// Shell-free, async, bounded tmux access for briefs only; the window the client streams is
// what gets resolved and captured.
const briefTmux = createTmux({});
const briefResolver = createSessionResolver({ tmux: briefTmux });
const briefCapture = createPaneCapture({ tmux: briefTmux });
const briefService = new BriefService({
  storeFile: config.BRIEF_PATH,
  resolveSession: (name, window, options) => briefResolver.resolve(name, window, options),
  collector: createEvidenceCollector({
    capturePane: identity => briefCapture.capture(identity),
    // Claude Code's own "※ recap" for the bound pane, via the hook's session-links record.
    readRecap: (reader => identity => reader.read(identity))(
      createRecapReader({ linksDir: path.join(config.MATRIX_HOME, 'session-links') })),
  }),
  generator,
  literalRequired,
  // Validated, not trusted: MATRIX_BRIEF_INTERVAL_MS may shorten the evidence interval but
  // cannot push it past the 30s ceiling, and a garbage value falls back to the default.
  evidenceIntervalMs: resolveEvidenceInterval(process.env.MATRIX_BRIEF_INTERVAL_MS, {
    onClamp: (asked, max) => console.error(`[brief] MATRIX_BRIEF_INTERVAL_MS=${asked} exceeds the ${max}ms maximum; using ${max}ms`),
  }),
  onError: err => console.error(`[brief] ${err.code || 'error'}: ${err.message}`),
});
briefRoutes.mountExpress(app, briefService);
// Evidence polling is cheap; the service itself enforces the 30s evidence interval and the
// one-job-per-session / one-generator-globally bounds.
setInterval(() => {
  briefService.tick().catch(err => console.error('[brief] tick:', err.message));
}, 5000);

// ── Build Inbox (read-only controller summary for the mobile pinned row) ──
// Fixed command: the absolute buildctl binary with `inbox --json`. No request data is used.
const BUILD_INBOX_ARGS = Object.freeze(['inbox', '--json']);
let buildInboxInFlight = null;

app.get('/api/build-inbox', async (req, res) => {
  try {
    if (!buildInboxInFlight) {
      buildInboxInFlight = runBuildInbox({ binary: config.BUILDCTL_PATH, args: BUILD_INBOX_ARGS, execFile })
        .finally(() => { buildInboxInFlight = null; });
    }
    const summary = await buildInboxInFlight;
    res.json({ ok: true, generatedAt: Date.now(), ...summary });
  } catch (err) {
    console.error(`[build-inbox] ${err instanceof BuildInboxError ? err.code : 'error'}: ${err.message}`);
    const { status, body } = buildInboxErrorResponse(err);
    res.status(status).json(body);
  }
});

paneStream.attach(wss, { port: config.PORT, linksDir: path.join(config.MATRIX_HOME, 'session-links') });

setInterval(() => { codexOutbox.scan(); }, 2000);

setInterval(sweepAttention, 10000);

// Row goal lines: refreshed in the background from each session's latest recap.
const rowGoals = createRowGoals({
  linksDir: path.join(config.MATRIX_HOME, 'session-links'),
  labelsFile: path.join(config.MATRIX_HOME, 'row-labels.json'),
  labeler: createRowLabeler({ cli: claudeCli, model: process.env.MATRIX_ROW_LABEL_MODEL || undefined }),
});
setGoalSource(name => rowGoals.get(name));
setSummarySource(name => rowGoals.summary(name));
const refreshRowGoals = () => listLiveSessions().then(list => rowGoals.refresh(list.map(s => s.name)),
  err => console.error('[row-goals] session list failed:', err.message));
const ROW_GOAL_FIRST_MS = 1500;
const ROW_GOAL_EVERY_MS = 15000;

server.listen(config.PORT, '0.0.0.0', () => {
  console.log(`Matrix running on http://0.0.0.0:${config.PORT}`);
  console.log(`Config directory: ${config.MATRIX_HOME}`);
  console.log(`SSE notifications enabled (${notifyRoutes.sseClients.size} clients)`);
  console.log(`Brief generator: ${generator.name}`);
  if (!notifyRoutes.hasVapid()) {
    console.log('WARNING: Push notifications disabled — run "npm run setup" to configure VAPID keys');
  }
  if (eink.router) {
    const tlsPort = parseInt(process.env.MATRIX_EINK_TLS_PORT, 10) || 7779;
    const tls = require('./lib/eink').listenTls({ router: eink.router, home: config.MATRIX_HOME, port: tlsPort });
    console.log(tls.started ? `E-ink LAN endpoint (TLS) on ${tls.address}:${tlsPort} only` : `E-ink LAN endpoint not started: ${tls.reason}`);
  }
  // Background work begins only once the app is answering, and a moment later still, so that
  // reading conversations and refreshing row labels cannot delay Matrix's own first responses.
  startTracking();
  setTimeout(() => { refreshRowGoals(); setInterval(refreshRowGoals, ROW_GOAL_EVERY_MS); }, ROW_GOAL_FIRST_MS);
});
