// Desktop side of the visual companion: opens (or reuses) the one named laptop window and tells it
// which session is selected. The window is opened synchronously from the selection gesture so
// popup blockers allow it; if it is blocked or unreachable the chat-header button says so and
// retries on click.
//
// Lifecycle (one opening attempt, one window): idle -> opening -> open, or blocked / unavailable (explicit retry
// only). A selection opens the window only from idle (a deliberate click, never after a failure or after the user
// closed it); config arrival, timers and late messages never open one. Every callback belongs to one attempt and
// is ignored once that attempt is over. A window this attempt did not create is never closed by its timeout.
//
// Messages (both directions are checked for source WindowProxy AND origin):
//   shell -> desktop  {type:'vc-shell-ready', nonce}   {type:'vc-applied', nonce, seq}
//   desktop -> shell  {type:'vc-select', nonce, seq, incarnation:null, session, project[, mode:'documents']}
//                       (a deliberate selection adds gesture:'g_<16 hex>' and, for a waiting session, alertId:'al_<16 hex>'; a
//                        handshake resend carries neither, so it can never re-apply an alert)
//                     {type:'vc-documents', nonce, seq}      (the Documents control: show files/docs/artifacts)
// The desktop never sends an incarnation as authority: the shell resolves it through its helper.
const MatrixCompanion = (() => {
  const READY_TIMEOUT_MS = 6000;
  const HELLO_FALLBACK_MS = 1500;
  const FEATURES = 'popup=yes,width=1200,height=820';
  let cfg = null;
  let win = null;
  let ready = false;
  let nonce = null;
  let seq = 0;
  let current = null;
  let userClosed = false;
  let failed = false;                // the last attempt ended blocked/unavailable: only an explicit click retries
  let attempt = null;                // the ONE active opening attempt { id, w, created, timers }
  let attemptSerial = 0;
  let pendingOpen = false;           // a selection arrived before config: shown as a click-to-continue control
  let pendingGesture = null;         // the latest deliberate selection not yet delivered: { gesture, alertId }
  let pendingDocuments = false;      // the Documents control opened the window: it starts in documents mode
  let state = 'idle';

  const button = () => document.getElementById('companion-open');
  const store = () => { try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; } };
  const companionShown = () => { const st = store(); try { return !!st && st.getItem('matrix.companion.show') === '1'; } catch { return false; } };
  const clientKey = () => `matrix-companion-client:${typeof location !== 'undefined' && location.origin ? location.origin : 'local'}`;
  function storedClient() {
    try {
      const q = typeof location !== 'undefined' && location.search ? new URLSearchParams(location.search).get('companionClient') : null;
      if (q && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(q)) { const st = store(); if (st) st.setItem(clientKey(), q); return q; }
      const st = store(); const v = st && st.getItem(clientKey());
      return v && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(v) ? v : null;
    } catch { return null; }
  }
  const setupVisible = () => !!cfg && !cfg.enabled && ['client_required', 'unknown_client', 'config_unreachable'].includes(cfg.reason);
  const LABELS = { idle: 'Open companion', pending: 'Open companion: click to continue', opening: 'Opening companion…', open: 'Documents', blocked: 'Allow popup: retry', unavailable: 'Companion unreachable: retry', setup: 'Choose companion computer' };
  const TITLES = {
    idle: 'Open the visual companion window on this computer',
    pending: 'Your selection is waiting. Click to open the companion window.',
    opening: 'The companion window is connecting.',
    open: 'Show files, documents and artifacts in the companion window. Show controlled tab there returns to the browser page.',
    blocked: 'The browser blocked the window. Click to try again.',
    unavailable: 'The companion helper on this computer is not answering. Start it, then click to retry.',
  };
  function setState(next, why) {
    state = next;
    const b = button();
    if (!b) return;
    b.dataset.state = next;
    // Retired 2026-12-04: session windows replace the companion (docs/spec-session-windows.md), so the button stays
    // hidden unless localStorage 'matrix.companion.show' is '1'. The code is kept until file previews move into the
    // session window.
    b.hidden = !companionShown() || !((cfg && cfg.enabled) || (next === 'setup'));
    b.textContent = LABELS[next] || LABELS.idle;
    b.title = why || (next === 'setup' ? (cfg && cfg.setup) || 'This computer needs a companion helper.' : TITLES[next]);
    b.disabled = false;
  }

  function cancelAttempt() {
    if (!attempt) return;
    for (const t of attempt.timers) clearTimeout(t);
    attempt.timers = [];
    attempt = null;
  }

  function send() {
    if (!win || win.closed || !ready || !current) return;
    seq += 1;
    const msg = { type: 'vc-select', nonce, seq, incarnation: null, session: current.session, project: current.project };
    if (pendingDocuments) { msg.mode = 'documents'; pendingDocuments = false; }
    // The click that caused this message is delivered once, with its one-time token and the alert it captured.
    if (pendingGesture) { msg.gesture = pendingGesture.gesture; if (pendingGesture.alertId) msg.alertId = pendingGesture.alertId; pendingGesture = null; }
    try { win.postMessage(msg, cfg.shellOrigin); } catch { /* window went away */ }
  }

  // The Documents control. It does not repeat the browser selection (which could place a browser window
  // over the companion again): it only asks the shell to enter documents mode, and focuses the window.
  function sendDocuments() {
    if (!win || win.closed || !ready) return false;
    seq += 1;
    try { win.postMessage({ type: 'vc-documents', nonce, seq }, cfg.shellOrigin); return true; } catch { return false; }
  }

  // Starts the one attempt. Returns false when the browser refused the window. Never starts a second one.
  function open(explicit) {
    if (attempt) return true;
    userClosed = false;
    const url = `${cfg.shellOrigin}/`;
    let w = null;
    // An empty URL returns the already-open named window without navigating it (so a reloaded desktop
    // does not reload the companion); only a brand-new blank window is pointed at the shell.
    try { w = window.open('', 'matrix-companion', FEATURES); } catch { w = null; }
    if (!w) { win = null; ready = false; nonce = null; failed = true; setState('blocked'); return false; }
    const a = { id: ++attemptSerial, w, created: false, timers: [] };
    attempt = a; win = w; ready = false; nonce = null;
    const live = () => attempt === a && win === w;
    let blank = false;
    try { blank = w.location.href === 'about:blank'; } catch { /* a cross-origin page: the existing companion or a stale error page */ }
    a.created = blank;
    if (blank) { try { w.location.href = url; } catch { /* the timeout reports it */ } }
    else {
      try { w.postMessage({ type: 'vc-hello' }, cfg.shellOrigin); } catch { /* ignore */ }
      // An existing window that never answers the vc-hello is navigated to the shell, but only for a deliberate click
      // (a stale error page recovers on retry); a selection never navigates a window it did not create. window.open
      // (not location.href) so cross-origin windows can be navigated without a SecurityError.
      if (explicit) a.timers.push(setTimeout(() => { if (live() && !ready) { try { window.open(url, 'matrix-companion'); } catch { /* ignore */ } } }, HELLO_FALLBACK_MS));
    }
    setState('opening');
    a.timers.push(setTimeout(() => {
      if (!live() || ready) return;
      // Only a window THIS attempt created is closed; a reused window is left as the user had it.
      if (a.created) { try { w.close(); } catch { /* ignore */ } }
      cancelAttempt();
      win = null; ready = false; nonce = null; failed = true;
      setState('unavailable');
    }, READY_TIMEOUT_MS));
    return true;
  }

  const newGesture = () => `g_${Array.from(crypto.getRandomValues(new Uint8Array(8)), x => x.toString(16).padStart(2, '0')).join('')}`;
  // `opts.alertId` is the id of the pending alert the desktop showed for this session when the user clicked. It is a hint
  // that names the alert; the shell asks Matrix (through the helper) what, if anything, that alert is about.
  function onSelect(session, project, opts) {
    const alertId = opts && typeof opts.alertId === 'string' && /^al_[0-9a-f]{16}$/.test(opts.alertId) ? opts.alertId : null;
    pendingGesture = { gesture: newGesture(), alertId };
    // Choosing a different session leaves documents mode (a new selection starts in the browser view).
    if (!current || current.session !== String(session || '')) pendingDocuments = false;
    current = { session: String(session || ''), project: String(project || '') };
    if (!cfg) { pendingOpen = true; return; }
    if (!cfg.enabled) return;
    if (win && !win.closed) { send(); return; }       // ready: deliver now; still opening: delivered when the shell is ready
    if (win && win.closed) { win = null; ready = false; cancelAttempt(); userClosed = true; setState('idle'); }
    // Selecting a session never opens the companion any more: the session's own Chrome window is brought forward
    // instead (desktop.js -> /api/browser/focus-session, docs/spec-session-windows.md). The companion (project files)
    // opens only from its button.
  }

  function chooseClient() {
    const list = cfg && Array.isArray(cfg.clients) ? cfg.clients : [];
    let id = null;
    try { id = typeof window.prompt === 'function' ? window.prompt(`Which computer is this?\n${list.length ? `Configured: ${list.join(', ')}` : (cfg && cfg.setup) || ''}`, list[0] || '') : null; } catch { id = null; }
    id = id && id.trim().toLowerCase();
    if (!id || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) return;
    const st = store(); if (st) { try { st.setItem(clientKey(), id); } catch { /* not persisted */ } }
    loadConfig(id);
  }

  function openExplicit() {
    if (!cfg) { pendingOpen = true; return; }
    if (!cfg.enabled) { if (cfg.reason === 'config_unreachable') loadConfig(storedClient()); else if (setupVisible()) chooseClient(); return; }
    if (win && !win.closed && ready) { try { win.focus(); } catch { /* ignore */ } sendDocuments(); return; }
    if (attempt) return;                      // repeated clicks while connecting share the one attempt
    failed = false; userClosed = false; pendingOpen = false;
    pendingDocuments = !!current;             // with nothing selected yet there is no mode to carry
    open(true);
  }

  window.addEventListener('message', ev => {
    if (!cfg || !cfg.enabled || !win || ev.source !== win || ev.origin !== cfg.shellOrigin) return;
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'vc-shell-ready' && typeof d.nonce === 'string' && d.nonce.length >= 8 && d.nonce.length <= 128) {
      cancelAttempt(); failed = false; pendingOpen = false;
      nonce = d.nonce; ready = true; setState('open');
      if (Number.isSafeInteger(d.seq) && d.seq > seq) seq = d.seq;      // continue after the shell's own counter
      send();
    } else if (d.type === 'vc-applied' && d.nonce === nonce && Number.isSafeInteger(d.seq) && d.seq > seq) {
      seq = d.seq;             // the shell's counter is authoritative: never fall behind it
    }
  });

  setInterval(() => {
    if (win && win.closed) { win = null; ready = false; cancelAttempt(); userClosed = true; setState('idle'); }
  }, 1000);

  let configSerial = 0;
  function loadConfig(client) {
    const mine = ++configSerial;
    const url = `/api/companion/config${client ? `?client=${encodeURIComponent(client)}` : ''}`;
    return fetch(url, { cache: 'no-store' }).then(r => (r.ok ? r.json() : { enabled: false, reason: 'config_unreachable', setup: `Matrix answered ${r.status} for the companion config. Click to retry.` }),
      () => ({ enabled: false, reason: 'config_unreachable', setup: 'Matrix did not answer the companion config request. Click to retry.' })).then(c => {
      if (mine !== configSerial) return;                 // a newer load superseded this one
      const ok = c && c.enabled && typeof c.shellOrigin === 'string';
      cfg = ok ? c : { enabled: false, reason: (c && c.reason) || 'not_configured', setup: c && c.setup, clients: (c && c.clients) || [] };
      wire();
      if (!ok) { setState(setupVisible() ? 'setup' : 'idle'); return; }
      // Config arrival is not a user activation: it NEVER opens a window. A selection made before config shows a
      // click-to-continue control instead.
      if (pendingOpen && current && !(win && !win.closed)) setState('pending'); else setState(win && !win.closed && ready ? 'open' : (attempt ? 'opening' : 'idle'));
    });
  }

  let wired = false;
  function wire() { const b = button(); if (b && !wired) { b.addEventListener('click', openExplicit); wired = true; } }
  wire();
  loadConfig(storedClient());

  return { onSelect, openExplicit, state: () => state, info: () => ({ state, enabled: !!(cfg && cfg.enabled), reason: cfg && cfg.reason || null, shellOrigin: cfg && cfg.shellOrigin || null }) };
})();
