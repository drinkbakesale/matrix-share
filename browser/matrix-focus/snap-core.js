// Matrix focus bridge - focus startup/recovery sweep and new Claude window snap (pure logic over injected Chrome
// APIs, like placement-core.js).
//
// What it does: whenever the live focus window (the companion shell) starts, re-registers or recovers (a new marker,
// instance or window, an expired lease, a bridge reconnect/generation change, an extension reload), EVERY open window
// that holds a tab group a Claude session ever REPORTED is restored to normal and moved/resized onto the focus
// window's outer bounds, wherever it was (minimized, off to the side, opened before Matrix). The selected session's
// window is raised last. A window that appears later (or whose group is reported later) is pulled once, the same way.
// Before a window shared with the user's own tabs is moved, those tabs (everything outside a reported group) go to the
// user's most recently focused ordinary window, or to exactly one new window when none exists (sweep-core.js).
// What it never does: create, move, group, ungroup, detach or remove a Claude tab, tab group or window; navigate
// anything; touch a window with no reported group; or read a title/colour/URL as proof of ownership.
//
// Authority comes only from a snapshot the paired Matrix puts in its poll answer: the live companion surfaces and
// every tab group Claude sessions reported, signed (HMAC over every effect-bearing field, same key derivation as
// placement commands). Without a verified, unexpired snapshot for this browser and generation nothing happens.
// A sweep that finished is not repeated by renewals or polls, so a window the user moves afterwards stays put.
// Bounded lifecycle state (done/failed window ids and the focus epoch) lives in chrome.storage.session only, so it
// survives worker suspension but a reload or a browser restart starts a new recovery epoch.
(function (root) {
  'use strict';
  const placementApi = root.MatrixFocusPlacement || (typeof require === 'function' ? require('./placement-core.js') : null);
  const sweepApi = root.MatrixFocusSweep || (typeof require === 'function' ? require('./sweep-core.js') : null);
  const KEYS = ['v', 'browserId', 'generation', 'expiresAt', 'surfaces', 'groups', 'mac'];
  const MAX_SURFACES = 10, MAX_DONE = 2000, MAX_TRIES = 4, RETRY_MS = 750;

  const norm = u => { try { return new URL(String(u)).href; } catch { return null; } };
  const isInt = n => Number.isSafeInteger(n) && n >= 0;
  const str = (v, n) => typeof v === 'string' && v.length > 0 && v.length <= n;
  const exactKeys = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k));

  function shapeOk(s) {
    if (!exactKeys(s, KEYS) || s.v !== 1 || !str(s.browserId, 20) || !isInt(s.generation) || !Number.isFinite(s.expiresAt) || !str(s.mac, 80)) return false;
    if (!Array.isArray(s.surfaces) || s.surfaces.length > MAX_SURFACES || !Array.isArray(s.groups)) return false;   // no group-count ceiling: the ledger is complete by design
    return s.surfaces.every(x => exactKeys(x, ['id', 'url', 'instance', 'leaseExpiresAt']) && str(x.id, 80) && str(x.url, 2300) && str(x.instance, 40) && Number.isFinite(x.leaseExpiresAt))
      && s.groups.every(g => exactKeys(g, ['groupId', 'tabId']) && isInt(g.groupId) && Number.isSafeInteger(g.tabId) && g.tabId >= -1);
  }

  // deps: { chrome, storage, cfg(), generation(), nowSkewed(), hmacHex, sha256Hex, note, now?, schedule? }
  function create(deps) {
    const { chrome, storage, hmacHex, sha256Hex } = deps;
    const note = deps.note || (() => {});
    const clock = deps.now || (() => Date.now());
    const schedule = deps.schedule || ((fn, ms) => setTimeout(fn, ms));
    const stable = placementApi.stable;

    const lock = deps.lock || sweepApi.createLock();
    const sweep = sweepApi.create({ chrome, note, recency: deps.recency || null });
    let auth = null;            // the last verified snapshot
    let state = null;           // { fp, browserId, gen, key, done:[id], failed:{id:{tries,next}}, dest, sweep } for the current focus epoch
    let loadedFor = null;
    let token = 0;              // bumped by a newer selection: work started before it ends at its next await
    let running = null, dirty = false, retryArmed = false;

    class Stale extends Error {}

    async function verify(snap) {
      try {
        const cfg = deps.cfg();
        if (!cfg || deps.generation() === null || !shapeOk(snap)) return null;
        if (snap.browserId !== cfg.browserId || snap.generation !== deps.generation() || snap.expiresAt <= deps.nowSkewed()) return null;
        const { mac, ...fields } = snap;
        const want = await hmacHex(await sha256Hex(cfg.token.split('_')[2] || ''), `mvsnap1|${stable(fields)}`);
        if (want !== mac) return null;
        if (deps.cfg() !== cfg) return null;
        return { browserId: snap.browserId, generation: snap.generation, expiresAt: snap.expiresAt, surfaces: snap.surfaces.slice(), groups: snap.groups.slice(), cfg };
      } catch { return null; }
    }

    // Verifies and adopts a snapshot (no window effect yet); a selected-placement command that arrives in the same poll
    // answer therefore already sees the ownership set. ingest() also runs the reconcile it may unlock.
    async function accept(snap) {
      const v = await verify(snap);
      if (!v) { note('snap_rejected'); return { ok: false }; }
      auth = v;
      return { ok: true };
    }
    async function ingest(snap) {
      const r = await accept(snap);
      if (r.ok) await kick();
      return r;
    }

    // Drops everything held in memory. The stored copy is not erased (a restarting worker calls this while loading
    // its config and must still find its pending work); it is only ever reused by the SAME pairing and generation.
    function clear() { auth = null; state = null; loadedFor = null; token += 1; }

    const persist = async () => { try { await storage.setSession({ snap: state }); } catch { /* the in-memory state still holds */ } };

    async function load(fp, browserId, gen) {
      const id = `${fp}|${browserId}|${gen}`;
      if (loadedFor === id) return;
      state = null;
      let got = null;
      try { got = await storage.getSession('snap'); } catch { got = null; }
      const s = got && got.snap;
      // Another pairing, browser id or connection generation never inherits this one's pending/done work.
      if (s && s.fp === fp && s.browserId === browserId && s.gen === gen && typeof s.key === 'string' && s.failed && typeof s.failed === 'object' && Array.isArray(s.done)) state = s;
      loadedFor = id;
    }


    // Exactly one live companion surface shown by exactly one local tab; anything else is no focus / ambiguous.
    async function detectFocus(a) {
      const tabs = await chrome.tabs.query({});
      const t = deps.nowSkewed();
      const hits = [];
      for (const s of a.surfaces) {
        if (s.leaseExpiresAt <= t) continue;
        const want = norm(s.url);
        if (want === null) continue;
        const m = (tabs || []).filter(x => x && norm(x.url) === want);
        if (m.length) hits.push({ surface: s, tabs: m });
      }
      if (!hits.length) return { status: 'none' };
      if (hits.length > 1 || hits[0].tabs.length > 1) return { status: 'ambiguous' };
      // The registration marker is part of the URL, so a replaced marker, instance or window is a new recovery epoch.
      return { status: 'unique', surface: hits[0].surface, windowId: hits[0].tabs[0].windowId, key: `${hits[0].surface.id}|${hits[0].surface.instance}|${norm(hits[0].surface.url)}|w${hits[0].tabs[0].windowId}` };
    }

    const boundsOf = w => ({ left: w.left, top: w.top, width: w.width, height: w.height });
    const boundsOk = b => Number.isFinite(b.left) && Number.isFinite(b.top) && Number.isFinite(b.width) && Number.isFinite(b.height) && b.width > 0 && b.height > 0;

    function markDone(id) {
      if (!state) return;
      delete state.failed[id];
      if (!state.done.includes(id)) state.done.push(id);
      while (state.done.length > MAX_DONE) state.done.shift();
    }


    // The ownership set a placement command may rely on (null when no verified, unexpired snapshot is held).
    function ownedNow() {
      const cfg = deps.cfg();
      if (!auth || !cfg || auth.cfg !== cfg || auth.generation !== deps.generation() || auth.expiresAt <= deps.nowSkewed()) return null;
      return new Set(auth.groups.map(g => g.groupId));
    }

    async function reconcile() {
      const cfg = deps.cfg(); const gen = deps.generation();
      const a = auth; const tok = token;
      if (!cfg || gen === null || !a || a.cfg !== cfg || a.browserId !== cfg.browserId || a.generation !== gen || a.expiresAt <= deps.nowSkewed()) return;
      // Authority is re-checked after every await: a pairing/generation change, a replaced snapshot or a newer selection ends this run.
      const valid = () => auth === a && token === tok && deps.cfg() === cfg && deps.generation() === gen && a.expiresAt > deps.nowSkewed();
      const guard = () => { if (!valid()) throw new Stale(); };
      const fp = (await sha256Hex(cfg.token)).slice(0, 16);
      guard();
      await load(fp, cfg.browserId, gen);
      guard();
      const f = await detectFocus(a);
      guard();
      if (f.status === 'ambiguous') return;                       // never guess between focus windows: defer until unique
      if (f.status === 'none') {                                  // focus closed or its lease lapsed: its epoch ends with it
        if (state) { state = null; await persist(); }
        return;
      }
      if (!state || state.key !== f.key) {
        // A new or replaced focus registration, a reconnect or a reload: a new recovery epoch, so everything is swept again.
        state = { fp, browserId: cfg.browserId, gen, key: f.key, done: [], failed: {}, dest: null, sweep: null };
        await persist();
        guard();
      }
      await lock.run(() => pass(a, f, valid, guard));
      await persist();
    }

    // One pass over every open window: pull each not-yet-handled window that holds a reported group; then restack.
    async function pass(a, f, valid, guard) {
      guard();
      const initial = state.sweep === null;                          // the first pass of this recovery epoch (startup / re-registration / reload)
      const owned = new Set(a.groups.map(g => g.groupId));
      if (!owned.size) { state.sweep = { ok: true, failed: [] }; return; }
      const [wins, tabs] = await Promise.all([chrome.windows.getAll(), chrome.tabs.query({})]);
      guard();
      const byWin = new Map();
      for (const t of tabs || []) { if (!byWin.has(t.windowId)) byWin.set(t.windowId, []); byWin.get(t.windowId).push(t); }
      const holds = id => (byWin.get(id) || []).some(t => sweepApi.inGroups(owned, t));
      const todo = (wins || []).filter(w => sweepApi.isNormal(w) && !w.incognito && w.id !== f.windowId && !state.done.includes(w.id) && holds(w.id)).map(w => w.id).sort((x, y) => x - y);
      const sel = deps.selection ? await deps.selection(f.surface.id) : null;
      guard();
      let selWin = null;
      if (sel) { const m = (tabs || []).find(t => t.groupId === sel.groupId); selWin = m && m.windowId !== f.windowId ? m.windowId : null; }      // any extant member resolves the group
      const work = selWin !== null && !state.done.includes(selWin) && !todo.includes(selWin) && (byWin.get(selWin) || []).length ? [...todo, selWin] : todo;
      if (!work.length) {
        const firstPass = !state.sweep;
        if (firstPass) state.sweep = { ok: true, failed: [] };
        // A recovery epoch that found every window already in place still ends with the selected window in front.
        if (initial && selWin !== null) { const env0 = { guard, fresh: null }; await restack(env0, selWin, f, async () => { const f3 = await detectFocus(a); guard(); return f3.status === 'unique' && f3.key === f.key; }, initial); }
        return;
      }
      const focus = await chrome.windows.get(f.windowId);
      guard();
      const bounds = boundsOf(focus);
      if (!boundsOk(bounds)) return;
      const surfaceUrls = new Set(a.surfaces.map(s => norm(s.url)).filter(Boolean));
      const still = async () => { const f3 = await detectFocus(a); guard(); return f3.status === 'unique' && f3.key === f.key; };
      const env = { owned: new Set(owned), bounds, focusWin: f.windowId, surfaceUrls, guard, fresh: still, plan: sweep.newPlan(state.dest), canEvacuate: true, onDest: id => { state.dest = id; } };
      if (deps.recency) { await deps.recency.refresh(); guard(); }          // the active-tab winner is the most recently focused source: load the persisted recency first (a woken worker starts empty)
      sweep.choose(env, byWin, work);
      let pulled = 0; let waiting = false; let aborted = false;
      // One step for one window; Chrome errors are retried a bounded number of times with backoff. -> the step's result, or null
      const attempt = async (id, step) => {
        try { return await step(); } catch (e) {
          if (e instanceof Stale) throw e;
          let alive = true; try { await chrome.windows.get(id); } catch { alive = false; }
          if (!alive) { delete state.failed[id]; return { status: 'closed' }; }          // the window closed: nothing to retry
          const entry = state.failed[id] || (state.failed[id] = { tries: 0, next: 0 });
          entry.tries += 1;
          note('sweep_retry', { windowId: id, tries: entry.tries, message: String(e && e.message || e).slice(0, 80) });
          if (entry.tries < MAX_TRIES) { entry.next = clock() + RETRY_MS * entry.tries; waiting = true; armRetry(RETRY_MS * entry.tries); }
          return null;
        }
      };
      const ready = [];
      // Phase 1: every window's user tabs leave first (so no Claude window moves while a user tab might still be in it).
      for (const id of work) {
        guard();
        const fail = state.failed[id];
        if (fail && fail.tries >= MAX_TRIES) continue;               // exhausted: a later recovery epoch retries it
        if (fail && fail.next > clock()) { waiting = true; armRetry(fail.next - clock()); continue; }
        const res = await attempt(id, () => sweep.prepare(env, id));
        if (res && res.status === 'ready') { ready.push(id); if (res.evacuated) pulled += 1; }
        else if (res && res.status === 'stale') { aborted = true; break; }       // authority/focus changed: a later reconcile decides again
      }
      // Phase 2: geometry, ascending window id.
      for (const id of aborted ? [] : ready) {
        guard();
        const res = await attempt(id, () => sweep.place(env, id));
        if (res && res.status === 'pulled') { markDone(id); if (res.changed) pulled += 1; note('snap', { windowId: id }); }
        else if (res && res.status === 'stale') { aborted = true; break; }
      }
      if (aborted) return;
      const failed = Object.keys(state.failed).filter(k => state.failed[k].tries >= MAX_TRIES).map(Number);
      state.sweep = { ok: !failed.length && !waiting, failed, pending: waiting };
      if (failed.length) note('sweep_failed', { windows: failed });
      // The recovery epoch's restack always runs once its first pass completed (even when nothing needed moving, e.g. a
      // reconnect with every window already at the focus bounds); later passes restack only when they moved something.
      if (pulled || initial) await restack(env, selWin, f, still, initial);
    }

    // The selected session's window in front, last. With no selected window the focus window is raised, but only after the
    // startup/recovery sweep: a window that appears later (new-window snap) never steals focus by itself.
    async function restack(env, selWin, f, still, initial) {
      env.guard();
      let front = f.windowId;
      if (selWin !== null) { try { await chrome.windows.get(selWin); front = selWin; } catch { front = f.windowId; } env.guard(); }
      if (front === f.windowId && !initial) return;
      if (!(await still())) return;
      try { await chrome.windows.update(front, { focused: true }); if (deps.recency) deps.recency.mute(); } catch (e) { note('raise_failed', { message: String(e && e.message || e).slice(0, 80) }); }
    }

    function armRetry(ms) {
      if (retryArmed) return;
      retryArmed = true;
      schedule(() => { retryArmed = false; kick(); }, Math.max(1, Math.min(ms, RETRY_MS * MAX_TRIES)));
    }

    function kick() {
      dirty = true;
      if (!running) {
        running = (async () => {
          try {
            while (dirty) {
              dirty = false;
              try { await reconcile(); } catch (e) { if (!(e instanceof Stale)) note('snap_failed', { message: String(e && e.message || e).slice(0, 80) }); else dirty = true; }
            }
          } finally { running = null; }
        })();
      }
      return running;
    }

    // Chrome event listeners. Registered synchronously by the worker; they only request a reconcile.
    function attach() {
      const on = (ev, fn) => { try { if (ev && typeof ev.addListener === 'function') ev.addListener(fn); } catch { /* unsupported event */ } };
      const again = () => { kick(); };
      on(chrome.windows && chrome.windows.onCreated, again);
      on(chrome.windows && chrome.windows.onRemoved, id => { if (state) { delete state.failed[id]; state.done = state.done.filter(x => x !== id); } again(); });
      on(chrome.tabGroups && chrome.tabGroups.onCreated, again);
      on(chrome.tabs && chrome.tabs.onAttached, again);
      on(chrome.tabs && chrome.tabs.onUpdated, (tabId, change) => { if (change && (change.groupId !== undefined || change.url !== undefined)) again(); });
    }

    // Hooks for selected placement (placement-core.js): the same lock, ownership set and done-bookkeeping.
    const hooks = { lock, owned: ownedNow, markDone: ids => { for (const id of ids) markDone(id); persist(); }, invalidate: () => { token += 1; } };

    return { attach, ingest, accept, clear, kick, hooks, state: () => ({ auth: !!auth, epoch: state ? state.key : null, done: state ? state.done.slice() : [], failed: state ? Object.keys(state.failed).map(Number) : [], sweep: state ? state.sweep : null }) };
  }

  const api = { create, shapeOk, MAX_TRIES };
  root.MatrixFocusSnap = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
