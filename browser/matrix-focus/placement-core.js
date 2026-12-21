// Matrix focus bridge - window placement (capability "placement/1"). Pure logic over injected Chrome
// APIs, exactly like bridge-core.js, so the same code runs in the extension and in the Node tests.
//
// What a placement command can do: find the ONE local tab that shows the companion shell, read that
// window's outer bounds, then (a) activate the selected controlled tab and put its window at those
// bounds, in front, and/or (b) put other sessions' controlled windows at the same bounds behind it (stacked,
// never minimized) - never anything else. A window shared with the user's own tabs first has THOSE tabs moved
// out by sweep-core.js (the same safety boundary the startup sweep uses); Claude tabs never move.
// Chrome calls used here: tabs.query, tabs.get, tabs.update({active:true}), windows.get, windows.update, plus
// sweep-core's evacuation of user tabs. No Claude tab, group or window is ever created, moved, grouped, ungrouped,
// removed or navigated, there is no content script and no scripting permission. Window ids are read from Chrome
// for each command and are never stored.
//
// Every command is verified before ANY effect: strict shape, this browser, this connection generation,
// expiry, and a MAC over the canonical form of every effect-bearing field. Ordering is enforced by a
// persisted (revision, seq) guard that survives service-worker suspension; effects are serialised, and
// an operation re-checks supersession after each awaited read and before each effect.
(function (root) {
  'use strict';
  const CAPABILITY = 'placement/1';
  const MAX_TUCK = 12;
  const KEYS = ['v', 'kind', 'id', 'browserId', 'generation', 'expiresAt', 'revision', 'seq', 'mode', 'focus', 'surface', 'target', 'tuck', 'mac'];

  function stable(v) {
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
    if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('unsignable number'); return JSON.stringify(v); }
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    throw new Error('unsignable value');
  }
  const norm = u => { try { return new URL(String(u)).href; } catch { return null; } };
  const isInt = n => Number.isSafeInteger(n) && n >= 0;
  const str = (v, n) => typeof v === 'string' && v.length > 0 && v.length <= n;
  const exactKeys = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k));

  function shapeOk(c) {
    if (!exactKeys(c, KEYS) || c.v !== 1 || c.kind !== 'placement') return false;
    if (!str(c.id, 80) || !str(c.browserId, 20) || !isInt(c.generation) || !Number.isFinite(c.expiresAt) || !isInt(c.revision) || !isInt(c.seq) || !str(c.mac, 80)) return false;
    if ((c.mode !== 'browser' && c.mode !== 'documents') || typeof c.focus !== 'boolean') return false;
    const s = c.surface;
    if (!exactKeys(s, ['id', 'url', 'instance', 'leaseExpiresAt']) || !str(s.id, 80) || !str(s.url, 2300) || !str(s.instance, 40) || !Number.isFinite(s.leaseExpiresAt)) return false;
    const tgt = t => exactKeys(t, ['tabId', 'groupId', 'url']) && isInt(t.tabId) && Number.isSafeInteger(t.groupId) && str(t.url, 2300);
    if (c.target !== null && !tgt(c.target)) return false;
    if (!Array.isArray(c.tuck) || c.tuck.length > MAX_TUCK) return false;
    return c.tuck.every(t => exactKeys(t, ['key', 'tabId', 'groupId', 'url']) && str(t.key, 400) && isInt(t.tabId) && Number.isSafeInteger(t.groupId) && str(t.url, 2300));
  }

  // deps: { chrome, storage, cfg(), generation(), nowSkewed(), hmacHex, sha256Hex, note, sweep?, lock?, recency?, snap? }
  function create(deps) {
    const { chrome, storage, hmacHex, sha256Hex, note } = deps;
    const sweepApi = deps.sweep || root.MatrixFocusSweep || (typeof require === 'function' ? require('./sweep-core.js') : null);
    const lock = deps.lock || sweepApi.createLock();
    const hooks = deps.snap || null;      // snap-core's shared bookkeeping: ownership set, done windows, invalidation
    let guard = null;
    let chain = Promise.resolve();
    const serialise = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

    async function loadGuard() {
      const cfg = deps.cfg();
      const fp = (await sha256Hex(cfg.token)).slice(0, 16);
      if (guard && guard.fp === fp && guard.browserId === cfg.browserId) return guard;
      let got = null;
      try { got = await storage.getSession('placement'); } catch { got = null; }
      const g = got && got.placement;
      // A different pairing (browser id or credential) never inherits another pairing's ordering state.
      guard = g && g.fp === fp && g.browserId === cfg.browserId && g.surfaces && typeof g.surfaces === 'object' ? g : { fp, browserId: cfg.browserId, surfaces: {} };
      return guard;
    }
    const save = async () => { try { await storage.setSession({ placement: guard }); } catch { /* the in-memory guard still holds */ } };
    const entry = id => (guard.surfaces[id] || (guard.surfaces[id] = { revision: -1, seq: -1, floor: -1, results: {}, order: [] }));

    const no = (reason, message) => { note('placement_refused', { reason }); return { ok: false, reason, message: message || reason }; };

    async function verify(cmd) {
      const cfg = deps.cfg();
      if (!shapeOk(cmd)) return no('malformed_command');
      if (cmd.browserId !== cfg.browserId) return no('wrong_browser');
      if (deps.generation() === null || cmd.generation !== deps.generation()) return no('generation_mismatch');
      if (cmd.expiresAt <= deps.nowSkewed()) return no('expired');
      const { mac, ...fields } = cmd;
      const want = await hmacHex(await sha256Hex(cfg.token.split('_')[2] || ''), `mvplace1|${stable(fields)}`);
      if (want !== mac) return no('forged_command');
      return null;
    }

    async function handle(cmd) {
      const refused = await verify(cmd);
      if (refused) return refused;
      await loadGuard();
      const e = entry(cmd.surface.id);
      if (e.results[cmd.id]) return { ...e.results[cmd.id], duplicate: true };
      if (cmd.revision < e.revision || (cmd.revision === e.revision && cmd.seq <= e.seq)) return no('stale_revision', 'a newer placement was already accepted');
      if (cmd.revision < e.floor) return no('superseded', 'a newer selection was accepted');
      // Accepted: record it BEFORE any effect so a re-delivery after a worker restart can do nothing.
      e.revision = cmd.revision; e.seq = cmd.seq;
      // The latest resolved selection (kept across a worker suspension): the startup sweep stacks this session's window last.
      if (cmd.focus) e.sel = cmd.mode === 'browser' && cmd.target ? { groupId: cmd.target.groupId, tabId: cmd.target.tabId } : null;
      if (hooks) hooks.invalidate();                  // work started for an older selection ends at its next await
      await save();
      return serialise(async () => {
        let result;
        try { result = await lock.run(() => execute(cmd, e)); } catch (err) { result = { ok: false, reason: 'bridge_error', message: String(err && err.message || err).slice(0, 160) }; }
        e.results[cmd.id] = result; e.order.push(cmd.id);
        while (e.order.length > 20) delete e.results[e.order.shift()];
        await save();
        note('placement', { reason: result.reason });
        return result;
      });
    }

    async function selection(surfaceId) {
      if (!deps.cfg()) return null;
      await loadGuard();
      const e = guard.surfaces[surfaceId];
      return e && e.sel && Number.isSafeInteger(e.sel.groupId) ? { groupId: e.sel.groupId, tabId: e.sel.tabId } : null;
    }

    async function applyFloors(floors) {
      if (!floors || typeof floors !== 'object' || !deps.cfg()) return;
      await loadGuard();
      let changed = false;
      for (const [id, rev] of Object.entries(floors)) {
        if (!isInt(rev) || id.length > 80) continue;
        const e = entry(id);
        if (rev > e.floor) { e.floor = rev; changed = true; }
      }
      if (changed) await save();
    }

    class Superseded extends Error {}

    async function execute(cmd, e) {
      const sup = () => cmd.revision < e.revision || (cmd.revision === e.revision && cmd.seq < e.seq) || cmd.revision < e.floor;
      const check = () => { if (sup()) throw new Superseded(); };
      const out = { ok: true, reason: 'placed', tucked: [], skipped: [], exact: true, requested: null, actual: null };
      try {
        if (cmd.surface.leaseExpiresAt <= deps.nowSkewed()) return no('surface_expired', 'the companion window lease has expired');
        // 1. the companion: exactly one local tab showing exactly the registered URL.
        const all = await chrome.tabs.query({});
        check();
        const want = norm(cmd.surface.url);
        if (want === null) return no('surface_not_found', 'the companion address is not a URL');
        const hits = (all || []).filter(t => t && norm(t.url) === want);
        if (hits.length === 0) return no('surface_not_found', 'the companion window is not in this browser');
        if (hits.length > 1) return no('surface_ambiguous', 'more than one tab shows the companion');
        const surfWin = hits[0].windowId;
        const companion = await chrome.windows.get(surfWin);
        check();
        const bounds = { left: companion.left, top: companion.top, width: companion.width, height: companion.height };
        const boundsOk = Number.isFinite(bounds.left) && Number.isFinite(bounds.top) && Number.isFinite(bounds.width) && Number.isFinite(bounds.height) && bounds.width > 0 && bounds.height > 0;

        // Everything that moves a window goes through sweep-core's pullWindow, which evacuates the user's tabs first.
        const sw = sweepApi.create({ chrome, note, recency: deps.recency || null });
        const owned = new Set(hooks && hooks.owned ? hooks.owned() || [] : []);
        const canEvacuate = !!(hooks && hooks.owned && hooks.owned());
        if (cmd.target) owned.add(cmd.target.groupId);
        for (const c of cmd.tuck) owned.add(c.groupId);
        const env = { owned, bounds, focusWin: surfWin, surfaceUrls: new Set([want]), guard: check, canEvacuate, plan: sw.newPlan(),
          fresh: async () => { const q = await chrome.tabs.query({}); check(); const h = (q || []).filter(t => t && norm(t.url) === want); return h.length === 1 && h[0].windowId === surfWin; } };
        const byWin = new Map();
        for (const t of all || []) { if (!byWin.has(t.windowId)) byWin.set(t.windowId, []); byWin.get(t.windowId).push(t); }
        const pulledWins = [];
        const pull = async id => { const r = await sw.pullWindow(env, id); if (r.status === 'pulled') pulledWins.push(id); return r; };
        let selectedWin = null;

        // 2. the selected controlled tab
        if (cmd.target) {
          let tab = null;
          try { tab = await chrome.tabs.get(cmd.target.tabId); } catch { tab = null; }
          check();
          if (cmd.focus && cmd.mode === 'browser') {
            if (!tab) return no('tab_missing', 'the selected tab no longer exists');
            if (tab.groupId !== cmd.target.groupId) return no('group_changed', 'the selected tab left its controlled group');
            if (tab.windowId === surfWin) return no('target_in_companion', 'the selected tab is in the companion window');
          }
          if (tab && tab.groupId === cmd.target.groupId) selectedWin = tab.windowId;
          if (cmd.focus && cmd.mode === 'browser') {
            if (!boundsOk) return no('bad_bounds', 'the companion window reported unusable bounds');
            if (deps.recency) { await deps.recency.refresh(); check(); }          // persisted recency first (a woken worker starts empty)
            sw.choose(env, byWin, [...byWin.keys()]);
            out.requested = bounds;
            await chrome.tabs.update(tab.id, { active: true });
            const res = await pull(tab.windowId);
            if (res.status === 'window_shared') return no('window_shared', 'the selected window also holds other tabs and Matrix has no ownership list to move them safely');
            if (res.status === 'stale') return no('surface_not_found', 'the companion window changed while placing');
            if (res.status !== 'pulled') return no('group_changed', 'the selected tab is no longer in a controlled window');
            out.actual = res.actual;
            out.exact = res.exact;
            if (!out.exact) out.reason = 'placed_clamped';
          }
        }
        // 3. documents: bring the companion itself forward through the verified window
        if (cmd.focus && (cmd.mode === 'documents' || !cmd.target)) {
          if (companion.state && companion.state !== 'normal') await chrome.windows.update(surfWin, { state: 'normal' });
          check();
          await chrome.windows.update(surfWin, { focused: true });
          if (deps.recency) deps.recency.mute();
          out.reason = 'documents';
        }
        // 4. other sessions' controlled windows: stacked at the same bounds behind the selected one, never minimized.
        //    While showing documents nothing moves (the windows keep the stack they have); they are reported as handled.
        const stacking = cmd.mode === 'browser' && boundsOk;
        for (const cand of cmd.tuck) {
          check();
          let t = null;
          try { t = await chrome.tabs.get(cand.tabId); } catch { t = null; }
          if (!t) { out.skipped.push({ key: cand.key, reason: 'candidate_missing' }); continue; }
          if (t.groupId !== cand.groupId) { out.skipped.push({ key: cand.key, reason: 'candidate_changed' }); continue; }
          if (t.windowId === surfWin || t.windowId === selectedWin) { out.skipped.push({ key: cand.key, reason: 'selected_window' }); continue; }
          if (!stacking) { out.skipped.push({ key: cand.key, reason: 'documents_view' }); continue; }
          const res = await pull(t.windowId);
          if (res.status === 'window_shared') out.skipped.push({ key: cand.key, reason: 'window_shared' });
          else if (res.status === 'pulled') out.tucked.push(cand.key);
          else out.skipped.push({ key: cand.key, reason: 'candidate_changed' });
        }
        if (hooks && pulledWins.length) hooks.markDone(pulledWins);
        // The selected session's window goes in front last; a stack move must never leave another window above it.
        if (selectedWin !== null && stacking && (pulledWins.length || cmd.focus)) {
          check();
          if (await env.fresh()) { await chrome.windows.update(selectedWin, { focused: true }); if (deps.recency) deps.recency.mute(); }
        }
        return out;
      } catch (err) {
        if (err instanceof Superseded) return { ok: false, reason: 'superseded', message: 'a newer selection replaced this one', tucked: out.tucked, skipped: out.skipped };
        return { ok: false, reason: 'window_update_failed', message: String(err && err.message || err).slice(0, 160), tucked: out.tucked, skipped: out.skipped };
      }
    }

    // Look for the hinted surfaces among this browser's own tabs; claim a surface only when exactly one
    // tab shows its URL. A hint is a request to LOOK: it never causes a window effect.
    async function scan(surfaces, claim) {
      if (!Array.isArray(surfaces) || !surfaces.length) return 0;
      const tabs = await chrome.tabs.query({});
      let n = 0;
      for (const s of surfaces.slice(0, 10)) {
        if (!s || typeof s.id !== 'string' || typeof s.url !== 'string') continue;
        const want = norm(s.url);
        const hits = want === null ? [] : (tabs || []).filter(t => t && norm(t.url) === want);
        if (hits.length === 1) { await claim(s.id); n += 1; }
      }
      return n;
    }

    return { handle, applyFloors, scan, selection, CAPABILITY };
  }

  const api = { create, stable, shapeOk, CAPABILITY };
  root.MatrixFocusPlacement = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
