'use strict';
// Composition root for the visual output registry. server/server.js calls mount() only when
// MATRIX_VISUAL_ENABLED=1; otherwise nothing here is loaded: no directory, timer, credential,
// route or listener exists.
//
// Failure isolation: any initialisation error (corrupt store, second writer, unreadable auth)
// leaves legacy Matrix untouched and makes every /api/visual/v1 route answer a typed 503. The
// spike gateway is never started from here.

const path = require('path');
const { createSystem } = require('./probes');
const { createRootRegistry, configuredRoots } = require('./identity');
const { createStore, ensureDir } = require('./store');
const { createAuth } = require('./auth');
const { createRegistry } = require('./registry');
const { createScanner } = require('./scan');
const { createCollector } = require('./collector');
const { createEventHub } = require('./events');
const { createRouter, sendError } = require('./routes');
const { defaultExcludedPorts } = require('./targets');
const { createRender } = require('./render');
const { createFileOps } = require('./file-ops');
const { createBrowserStore } = require('./browser-store');
const { createBrowserService } = require('./browser-service');
const { createAlertTargets } = require('./alert-target');
const attention = require('../attention');

const PREFIX = '/api/visual/v1';

// Everything except `app` is optional and exists so tests can isolate the OS and clock.
function createVisual({
  // MATRIX_VISUAL_TMUX_SOCKET points the registry at a specific tmux server (isolated tests);
  // unset, it watches the default server Matrix sessions run on.
  home, port, einkTlsPort, originAllowed,
  system = createSystem({ tmuxArgs: process.env.MATRIX_VISUAL_TMUX_SOCKET ? ['-S', process.env.MATRIX_VISUAL_TMUX_SOCKET] : [] }),
  roots, outputDirs = [], now = Date.now,
  collectorIntervalMs = 5000, heartbeatMs = 2000, scanLimits = {}, log = line => console.error(line), startCollector = true,
  storeIo, eventBufferBytes, maxSubscribers,
  // Test seams for the one process-launching action: the native executor and the platform name.
  hostExec, hostPlatform,
}) {
  const dir = path.join(home, 'visual');
  const excludedPorts = [...new Set([port, einkTlsPort, ...defaultExcludedPorts()].filter(p => Number.isInteger(p) && p > 0))];
  const processBirth = pid => system.processTable().then(t => (t.get(pid) ? t.get(pid).birth : null));
  let down = { code: 'visual_starting', message: 'visual registry is starting' };
  let store = null;
  let collector = null;
  let hub = null;
  let renderImpl = null;
  let browserImpl = null;
  let alertImpl = null;
  let filesImpl = null;
  const auth = createAuth({ dir, now });
  const rootRegistry = createRootRegistry({ roots: roots || configuredRoots });

  // The router is built before the registry exists; calls go through this late-bound handle.
  const registry = {
    target: null,
    attach(r) { this.target = r; },
  };

  const ready = (async () => {
    ensureDir(dir);
    const selfBirth = await processBirth(process.pid);
    if (!selfBirth) throw Object.assign(new Error('own process start time is unknown'), { code: 'store_unavailable' });
    store = createStore({ dir, processBirth, selfBirth, ...(storeIo ? { io: storeIo } : {}) });
    const st = await store.open();
    if (!st.ok) throw Object.assign(new Error(st.message), { code: st.code });
    const a = auth.open();
    if (!a.ok) throw Object.assign(new Error(a.message), { code: a.code });
    const spoolDir = path.join(dir, 'spool');
    ensureDir(spoolDir);
    registry.attach(createRegistry({ store, system, roots: rootRegistry, outputDirs, excludedPorts, now }));
    hub = createEventHub({ registry: registry.target, auth, heartbeatMs, now,
      ...(eventBufferBytes ? { maxBufferedBytes: eventBufferBytes } : {}), ...(maxSubscribers ? { maxClients: maxSubscribers } : {}) });
    renderImpl = createRender({ registry: registry.target, auth, now, log });
    filesImpl = createFileOps({ registry: registry.target, auth, ...(hostExec ? { exec: hostExec } : {}), ...(hostPlatform ? { platform: hostPlatform } : {}) });
    const browserStore = createBrowserStore({ dir, now });
    browserImpl = createBrowserService({ registry: registry.target, store: browserStore, now });
    // Notification intake (server/lib/notify-routes.js) reaches the alert authority through the attention module.
    alertImpl = createAlertTargets({ registry: registry.target, browserStore });
    attention.setAlertAuthority(alertImpl);
    collector = createCollector({ registry: registry.target, scanner: createScanner({ limits: scanLimits, now }), spoolDir, intervalMs: collectorIntervalMs, now, log });
    if (startCollector) collector.start();
    down = null;
  })().catch(e => {
    down = { code: e.code || 'visual_unavailable', message: e.message || 'visual registry unavailable' };
    log(`[visual] registry disabled: ${down.code}`);
  });

  const proxy = new Proxy({}, { get: (_, k) => registry.target[k] });
  const hubProxy = { subscribe: (...a) => hub.subscribe(...a) };
  const renderProxy = {
    launch: (...a) => renderImpl.launch(...a),
    handleHttp: (...a) => renderImpl.handleHttp(...a),
  };
  // Late-bound like the others: every browser method resolves the service when it is called.
  const filesProxy = { perform: (...a) => filesImpl.perform(...a), thumbnail: (...a) => filesImpl.thumbnail(...a) };
  const browserProxy = new Proxy({}, { get: (_, k) => (...a) => browserImpl[k](...a) });
  const router = createRouter({ registry: proxy, auth, hub: hubProxy, originAllowed, unavailable: () => down, render: renderProxy, browser: browserProxy, files: filesProxy,
    alerts: { current: b => (alertImpl ? alertImpl.current(b) : null) } });

  async function close() {
    await ready;
    if (alertImpl && attention.alertAuthority() === alertImpl) attention.setAlertAuthority(null);
    if (collector) await collector.stop();
    if (hub) hub.dispose();
    if (renderImpl) renderImpl.dispose();
    if (store) store.close();
  }

  // Upgrades for /render/stream are routed here by server/server.js (never the terminal handler).
  const upgrade = {
    handles: req => typeof req.url === 'string' && req.url.startsWith('/api/visual/v1/render/stream/'),
    handle: (req, socket, head) => {
      if (down || !renderImpl) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
      renderImpl.handleUpgrade(req, socket, head).catch(() => socket.destroy());
    },
  };

  return { router, upgrade, ready, close, get browser() { return browserImpl; }, get alertTargets() { return alertImpl; }, get registry() { return registry.target; }, get collector() { return collector; }, get hub() { return hub; }, auth, dir, status: () => down };
}

function mount(app, options) {
  let visual;
  try {
    visual = createVisual(options);
  } catch (e) {
    const log = options.log || (line => console.error(line));
    log(`[visual] registry failed to initialise: ${e.code || e.name}`);
    app.use(PREFIX, (req, res) => sendError(res, { status: 503, code: 'visual_unavailable', message: 'visual registry failed to initialise' }));
    return { close: async () => {}, ready: Promise.resolve(), status: () => ({ code: 'visual_unavailable' }) };
  }
  app.use(PREFIX, visual.router);
  return visual;
}

module.exports = { mount, createVisual, PREFIX };
