// Matrix focus bridge - Claude window pull and user-tab evacuation (pure logic over injected Chrome APIs).
//
// Shared by the focus startup/recovery sweep and new-window snap (snap-core.js) and by selected-session placement
// (placement-core.js), so one safety boundary decides what may move.
//
// A window is Claude's only when it holds a tab group that a Claude session REPORTED to Matrix (a signed ownership
// set; never a title, colour or URL). Before such a window is moved onto the focus window, every tab in it that is
// not in a reported group (the user's own tabs: ungrouped, pinned, or in an unreported group) is moved into the
// user's most recently focused ordinary window, or into exactly one new window when none exists. Claude tabs never
// leave their group or window. Chrome calls: windows.getAll/get/update/create(user tabs only), tabs.query/get/move
// (user tabs only)/update({active}) (user tabs only here), tabGroups.get.
(function (root) {
  'use strict';
  const norm = u => { try { return new URL(String(u)).href; } catch { return null; } };
  const isNormal = w => !!w && (w.type === undefined || w.type === 'normal');
  const inGroups = (owned, t) => !!t && Number.isSafeInteger(t.groupId) && t.groupId >= 0 && owned.has(t.groupId);
  const BOUNDS = ['left', 'top', 'width', 'height'];
  const sameBounds = (w, b) => BOUNDS.every(k => w[k] === b[k]);

  // A mutex: the sweep, the new-window snap and selected placement take their window/tab effects one at a time.
  function createLock() {
    let chain = Promise.resolve();
    return { run: fn => { const p = chain.then(fn); chain = p.then(() => {}, () => {}); return p; } };
  }

  // Which ordinary window the user focused last. Focus changes the extension causes itself are muted so they never
  // look like the user's own choice. Persisted per Chrome session (storage.local) so a worker reload keeps it.
  function createRecency({ chrome, storage, session, now = () => Date.now() }) {
    const ts = new Map();
    let muteUntil = 0; let loading = null; let sess = 'none';
    function load() {
      if (!loading) {
        loading = (async () => {
          try {
            sess = session ? await session() : 'none';
            const got = await storage.get('focusRecency');
            const r = got && got.focusRecency;
            if (r && r.session === sess && r.ts && typeof r.ts === 'object') for (const [k, v] of Object.entries(r.ts)) if (Number.isFinite(v)) ts.set(Number(k), v);
          } catch { /* recency is only a preference */ }
        })();
      }
      return loading;
    }
    // Merges what is in storage (another worker instance, or an earlier life of this one, may have recorded more recent focus).
    async function refresh() {
      await load();
      try {
        const got = await storage.get('focusRecency'); const r = got && got.focusRecency;
        if (r && r.session === sess && r.ts && typeof r.ts === 'object') for (const [k, v] of Object.entries(r.ts)) if (Number.isFinite(v) && v > (ts.get(Number(k)) || 0)) ts.set(Number(k), v);
      } catch { /* recency is only a preference */ }
    }
    const save = async () => { try { await storage.set({ focusRecency: { session: sess, ts: Object.fromEntries(ts) } }); } catch { /* best effort */ } };
    const mute = (ms = 800) => { muteUntil = Math.max(muteUntil, now() + ms); };
    async function note(id) {
      await load();
      if (!Number.isInteger(id) || id < 0 || now() < muteUntil) return;
      ts.set(id, now());
      if (ts.size > 200) [...ts.entries()].sort((a, b) => a[1] - b[1]).slice(0, ts.size - 200).forEach(([k]) => ts.delete(k));
      await save();
    }
    function attach() {
      const on = (ev, fn) => { try { if (ev && typeof ev.addListener === 'function') ev.addListener(fn); } catch { /* unsupported */ } };
      on(chrome.windows && chrome.windows.onFocusChanged, id => { note(id).catch(() => {}); });
      on(chrome.windows && chrome.windows.onRemoved, id => { ts.delete(id); });
    }
    return { attach, note, mute, load, refresh, get: id => ts.get(id) || 0 };
  }

  function create(deps) {
    const { chrome, note: log = () => {}, recency } = deps;
    const mute = () => { if (recency) recency.mute(); };
    const recent = id => (recency ? recency.get(id) : 0);

    const newPlan = (hint = null) => ({ dest: hint, created: 0, winner: null, destActive: null, moved: new Set() });

    // The user tab that should stay active when several sources each contribute one: the most recently focused source.
    function choose(env, byWin, ids) {
      let best = null;
      for (const id of ids) {
        if (!(byWin.get(id) || []).some(t => inGroups(env.owned, t))) continue;       // only Claude-controlled sources contribute
        const act = (byWin.get(id) || []).find(t => t.active && !inGroups(env.owned, t));
        if (act && (!best || recent(id) > best.r)) best = { tabId: act.id, r: recent(id) };
      }
      env.plan.winner = best ? best.tabId : null;
    }

    async function destOk(env, id) {
      let w; try { w = await chrome.windows.get(id); } catch { return false; }
      env.guard();
      if (!isNormal(w) || w.incognito || id === env.focusWin) return false;
      const tabs = await chrome.tabs.query({ windowId: id }); env.guard();
      return (tabs || []).length > 0 && !tabs.some(t => inGroups(env.owned, t) || (env.surfaceUrls && env.surfaceUrls.has(norm(t.url))));
    }

    // The user's most recently focused eligible window: ordinary, not the focus window, holding no reported group.
    async function destination(env) {
      const p = env.plan;
      if (recency) await recency.refresh();
      if (p.dest !== null) { if (await destOk(env, p.dest)) return p.dest; p.dest = null; p.destActive = null; }
      const wins = await chrome.windows.getAll(); env.guard();
      const all = await chrome.tabs.query({}); env.guard();
      const byWin = new Map();
      for (const t of all || []) { if (!byWin.has(t.windowId)) byWin.set(t.windowId, []); byWin.get(t.windowId).push(t); }
      const eligible = (wins || []).filter(w => isNormal(w) && !w.incognito && w.id !== env.focusWin && (byWin.get(w.id) || []).length > 0
        && !(byWin.get(w.id) || []).some(t => inGroups(env.owned, t) || (env.surfaceUrls && env.surfaceUrls.has(norm(t.url)))));
      if (!eligible.length) return null;
      let pick = eligible.slice().sort((a, b) => recent(b.id) - recent(a.id) || a.id - b.id)[0];
      if (!recent(pick.id)) {            // no focus history at all (first run): the browser's own last-focused, then the lowest id
        let last = null; try { last = chrome.windows.getLastFocused ? await chrome.windows.getLastFocused() : null; } catch { last = null; }
        env.guard();
        pick = (last && eligible.find(w => w.id === last.id)) || eligible[0];
      }
      p.dest = pick.id;
      const act = (byWin.get(pick.id) || []).find(t => t.active);
      p.destActive = act ? act.id : null;
      return pick.id;
    }

    async function fixActive(env, destId) {
      const p = env.plan;
      const candidates = [p.winner, p.destActive].filter(id => id !== null && id !== undefined);
      for (const id of candidates) {
        let t = null; try { t = await chrome.tabs.get(id); } catch { t = null; }
        env.guard();
        // a tab this plan has just moved can still report its old window for a moment: wait for it to arrive
        for (let n = 0; n < 8 && p.moved.has(id) && t && t.windowId !== destId; n++) {
          await new Promise(r => setTimeout(r, 60)); env.guard();
          try { t = await chrome.tabs.get(id); } catch { t = null; }
          env.guard();
        }
        if (t && t.windowId === destId) {
          // Chrome settles a moved tab's active state asynchronously (a tab.get right after the move can still report the
          // moved tab active while the window then reverts to its earlier active tab), so verify with the window's own
          // active tab and re-assert a bounded number of times.
          for (let n = 0; n < 5; n++) {
            let act = null; try { act = await chrome.tabs.query({ windowId: destId, active: true }); } catch { act = null; }
            env.guard();
            if (act && act.length === 1 && act[0].id === id) { if (n > 0) return; }      // confirmed after one settle
            else await chrome.tabs.update(id, { active: true });
            await new Promise(r => setTimeout(r, 60)); env.guard();
          }
          return;
        }
      }
    }

    // Moves the user's tabs out of `sourceId`, keeping their order within the pinned and unpinned runs.
    async function evacuate(env, sourceId, userTabs) {
      const byIndex = (a, b) => a.index - b.index;
      const order = [...userTabs.filter(t => t.pinned).sort(byIndex), ...userTabs.filter(t => !t.pinned).sort(byIndex)];
      let destId = await destination(env);
      const list = order.slice();
      if (destId === null) {
        const first = list.shift();      // the new window is made from a user tab itself: no extra blank tab
        const w = await chrome.windows.create({ tabId: first.id, focused: false, type: 'normal' });
        mute(); env.guard();
        destId = w.id; env.plan.dest = destId; env.plan.created += 1; env.plan.moved.add(first.id);
        if (first.pinned) { await chrome.tabs.update(first.id, { pinned: true }); env.guard(); }     // Chrome unpins a tab that changes window
        if (env.onDest) env.onDest(destId);
        log('evacuate_window_created', { windowId: destId });
      }
      const dtabs = await chrome.tabs.query({ windowId: destId }); env.guard();
      let pinned = (dtabs || []).filter(t => t.pinned).length;
      for (const t of list) {
        env.guard();
        let cur = null; try { cur = await chrome.tabs.get(t.id); } catch { cur = null; }
        if (!cur || cur.windowId !== sourceId || inGroups(env.owned, cur)) continue;      // gone, already moved, or Claude-owned meanwhile
        await chrome.tabs.move(cur.id, { windowId: destId, index: cur.pinned ? pinned : -1 });
        env.plan.moved.add(cur.id);
        if (cur.pinned) { await chrome.tabs.update(cur.id, { pinned: true }); pinned += 1; }     // Chrome unpins a tab that changes window
      }
      await fixActive(env, destId);
      const left = (await chrome.tabs.query({ windowId: sourceId })) || []; env.guard();
      if (left.some(t => !inGroups(env.owned, t))) throw Object.assign(new Error('user tabs remain in the source window'), { code: 'evacuation_incomplete' });
    }

    // env: { owned:Set<groupId>, bounds, focusWin, surfaceUrls:Set, guard(), fresh():Promise<bool>, plan, canEvacuate, onDest? }
    // prepare: the user's tabs leave a shared window. -> { status: 'ready'|'unowned'|'window_shared'|'stale'|'closed' }
    async function prepare(env, id) {
      let tabs;
      try { tabs = await chrome.tabs.query({ windowId: id }); } catch { return { status: 'closed' }; }
      env.guard();
      if (!(tabs || []).some(t => inGroups(env.owned, t))) return { status: 'unowned' };
      const user = tabs.filter(t => !inGroups(env.owned, t));
      if (user.length) {
        if (!env.canEvacuate) return { status: 'window_shared' };
        if (!(await env.fresh())) return { status: 'stale' };
        await evacuate(env, id, user);
      }
      return { status: 'ready', evacuated: user.length };
    }

    // place: restore to normal, then set the exact focus bounds. Only after prepare() succeeded.
    // -> { status: 'pulled'|'stale'|'closed', exact?, actual? }
    async function place(env, id) {
      let w;
      try { w = await chrome.windows.get(id); } catch { return { status: 'closed' }; }
      env.guard();
      let changed = false;
      if (!sameBounds(w, env.bounds) || (w.state && w.state !== 'normal')) {
        changed = true;
        if (!(await env.fresh())) return { status: 'stale' };
        if (w.state && w.state !== 'normal') { await chrome.windows.update(id, { state: 'normal' }); mute(); env.guard(); if (!(await env.fresh())) return { status: 'stale' }; }
        await chrome.windows.update(id, env.bounds); mute();
        w = await chrome.windows.get(id); env.guard();
      }
      return { status: 'pulled', changed, exact: sameBounds(w, env.bounds) && (!w.state || w.state === 'normal'), actual: BOUNDS.reduce((o, k) => { o[k] = w[k]; return o; }, {}) };
    }

    async function pullWindow(env, id) { const p = await prepare(env, id); if (p.status !== 'ready') return p; const r = await place(env, id); return r.status === 'pulled' ? { ...r, changed: r.changed || p.evacuated > 0 } : r; }

    return { newPlan, choose, prepare, place, pullWindow, destination, inGroups, isNormal };
  }

  const api = { create, createLock, createRecency, inGroups, isNormal, norm };
  root.MatrixFocusSweep = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
