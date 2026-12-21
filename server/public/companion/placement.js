// Companion shell: focus-window placement client. Loaded before companion.js and used by it through
// window.__vcPlacement. It talks ONLY to the helper's local API (/__vc/api/*).
//
// The page never names a window, a URL to move or a credential. It
//   * asks the helper for a surface marker and puts it in its own URL fragment (so the paired Chrome
//     bridge can find exactly this tab), and renews that lease while the page lives;
//   * asks the helper to ACCEPT a new selection the moment one arrives (the helper assigns the
//     strictly increasing revision and tells Matrix straight away), then says what was selected once the
//     session has resolved;
//   * shows the placement state Matrix reports.
// Reloading, repeated selection messages and refreshes cause no placement of their own: only a new
// accepted selection, the documents action, or Show controlled tab does.
(() => {
  'use strict';
  const P = { marker: null, registered: false, replaced: false, status: null, timer: null, lease: null, ready: null, token: 0 };
  const el = () => document.getElementById('placement');

  async function api(route, body) {
    let res;
    try { res = await fetch(`/__vc/api/${route}`, { method: 'POST', headers: { 'X-VC-Local': '1', 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body || {}) }); } catch { return { status: 0, json: { error: { code: 'helper_unreachable', message: 'The companion helper is not answering' } } }; }
    let json = null; try { json = await res.json(); } catch { json = { error: { code: 'bad_response', message: 'unreadable response' } }; }
    return { status: res.status, json };
  }

  function render(st) {
    const box = el(); if (!box) return;
    P.status = st;
    if (!st || st.state === 'unregistered') { box.hidden = true; box.dataset.state = ''; return; }
    box.hidden = false;
    box.dataset.state = st.state; box.dataset.reason = st.reason || ''; box.dataset.settled = st.settled ? '1' : '0';
    document.getElementById('placement-text').textContent = st.message || '';
  }

  // The fragment is never sent to a server; the bridge reads it from this tab's URL in the same Chrome profile.
  function mark(marker) {
    P.marker = marker;
    try { history.replaceState(null, '', `${location.pathname}${location.search}#vcs=${P.marker}`); } catch { /* cannot mark this page: placement stays unavailable */ }
  }
  async function register() {
    const r = await api('surface', {});
    if (r.status !== 200 || !r.json.marker) { render({ state: 'unavailable', reason: 'helper_unreachable', message: 'The companion helper is not answering; window placement is off.', settled: true }); return; }
    P.registered = !!r.json.registered; P.replaced = false;
    mark(r.json.marker);
    clearInterval(P.lease);
    P.lease = setInterval(async () => {
      const x = await api('surface', { renew: true, marker: P.marker });
      if (x.status === 409) { P.replaced = true; clearInterval(P.lease); render({ state: 'unavailable', reason: 'surface_replaced', message: 'A newer companion window replaced this one. Close this window.', settled: true }); }
      else if (x.status === 200) { P.registered = !!x.json.registered; if (x.json.rotated && x.json.marker) mark(x.json.marker); }
    }, 20000);
    refresh();
  }

  async function refresh() {
    if (P.replaced) return null;
    const x = await api('placement-status', {});
    if (x.status === 200 && x.json && x.json.status) { render(x.json.status); return x.json.status; }
    return null;
  }

  // Taken synchronously on selection; resolves to the helper-assigned revision (or null).
  function begin() {
    return (P.ready || Promise.resolve()).then(async () => {
      if (!P.marker || P.replaced) return null;
      let r = await api('placement-accept', { marker: P.marker });
      // Matrix lost this page's registration (a restart with an older store): register again, once. An EXPIRED lease is
      // never revived here; only the periodic renewal gets a fresh marker for a live page.
      const lost = x => x.status === 200 && x.json.accepted === false && x.json.error && x.json.error.code === 'surface_unknown';
      if (lost(r)) { const again = await api('surface', { renew: true, marker: P.marker }); if (again.status === 200) r = await api('placement-accept', { marker: P.marker }); }
      return r.status === 200 && Number.isSafeInteger(r.json.revision) ? r.json.revision : null;
    });
  }

  async function intent({ revision, incarnation, mode, referenceId }) {
    if (!Number.isSafeInteger(revision) || !P.marker) return { status: 0, json: null };
    const r = await api('placement', { marker: P.marker, incarnation, revision, mode, ...(referenceId ? { referenceId } : {}) });
    if (r.status === 200 && r.json && r.json.status) render(r.json.status);
    return r;
  }

  // Wait (bounded) until Matrix reports the accepted revision as settled.
  async function settled(revision, { timeoutMs = 20000 } = {}) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const st = await refresh();
      if (st && st.revision === revision && st.settled) return st;
      if (Date.now() > end) return st;
      await new Promise(r => setTimeout(r, 400));
    }
  }

  P.ready = register();
  P.timer = setInterval(() => { if (!document.hidden) refresh(); }, 3000);
  window.addEventListener('pagehide', () => { try { fetch('/__vc/api/surface-release', { method: 'POST', keepalive: true, headers: { 'X-VC-Local': '1', 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ marker: P.marker }) }); } catch { /* closing */ } });

  window.__vcPlacement = { begin, intent, refresh, settled, status: () => P.status, marker: () => P.marker };
})();
