// Matrix focus bridge - core logic (no Chrome globals of its own; everything is injected so the same
// code runs in the extension service worker and, unchanged, in the Node tests against API doubles).
//
// What it can do: poll ITS Matrix over an outbound HTTPS/HTTP request, verify a short-lived focus
// command, and ACTIVATE an already-existing tab and its window.
// Live inventory (inventory/1) READS the tabs of groups Matrix already owns and reports them back (tabs.query/tabs.get only);
// open/1 (open-core.js, the only file that creates anything) creates exactly the one requested tab outside every Claude group. Neither adds, moves, groups or closes a Claude tab.
// What it cannot do, by construction: the legacy focus command calls only chrome.tabs.get,
// chrome.tabs.update({active:true}), chrome.windows.get and chrome.windows.update({focused, state:'normal'
// if minimized}). The separate, versioned placement command (placement-core.js) adds tabs.query and
// windows.update bounds. snap-core.js and sweep-core.js pull every window that holds a group a Claude session
// reported onto the focus window (windows.getAll/windows.update geometry), and before a window shared with the
// user's own tabs is moved they move THOSE tabs (never a Claude tab) into another window of the user's
// (tabs.move, and one windows.create for them only when no such window exists). Claude tabs, tab groups and windows
// are never created, moved, grouped, ungrouped, detached, removed or navigated; there are no content scripts, and the
// credential lives in chrome.storage, which page JavaScript cannot reach.
(function (root) {
  'use strict';
  const PROTOCOL = '1';
  const INVENTORY_CAP = 'inventory/1';      // reads the CURRENT contents of groups Matrix already owns (signed request, bounded)
  const OPEN_CAP = 'open/1';                // opens one requested page as a tab outside every Claude group (signed command, idempotent)
  const INV_MAX = 20;                       // groups / opened tabs per reconcile
  const INV_TABS_MAX = 100;
  const placementApi = root.MatrixFocusPlacement || (typeof require === 'function' ? require('./placement-core.js') : null);
  const sweepApi = root.MatrixFocusSweep || (typeof require === 'function' ? require('./sweep-core.js') : null);
  const openApi = root.MatrixFocusOpen || (typeof require === 'function' ? require('./open-core.js') : null);
  const snapApi = root.MatrixFocusSnap || (typeof require === 'function' ? require('./snap-core.js') : null);
  const sessionApi = root.MatrixFocusSession || (typeof require === 'function' ? require('./session-core.js') : null);
  const API = '/api/visual/v1/browser/bridge';

  const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  async function sha256Hex(text) { return hex(await root.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))); }
  async function hmacHex(keyText, message) {
    const key = await root.crypto.subtle.importKey('raw', new TextEncoder().encode(keyText), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await root.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
  }
  function normUrl(u) { try { return new URL(String(u)).href; } catch { return null; } }

  // Mirrors the helper's endpoint policy for what a browser can reach: a MagicDNS name, or loopback
  // when the pairing explicitly allows it. (Tailnet IP literals are not reachable from the bridge:
  // Chrome's host permissions cannot be granted for an address range.)
  function endpointOk(cfg) {
    let u; try { u = new URL(cfg.endpoint); } catch { return { ok: false, reason: 'endpoint is not a URL' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'endpoint must be http(s)' };
    if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return { ok: false, reason: 'endpoint must be a bare origin' };
    const h = u.hostname.toLowerCase();
    if (h.endsWith('.ts.net') && h.length > 7) return { ok: true };
    if (cfg.allowLoopback && (h === '127.0.0.1' || h === 'localhost' || h === '[::1]')) return { ok: true };
    return { ok: false, reason: 'only a *.ts.net name (or loopback with the explicit trial flag) is allowed' };
  }

  function createBridge({ chrome, fetch, storage, now = () => Date.now(), randomId, placement: placementEnabled = true, snap: snapEnabled = true, schedule, onSurface = null, browserSession = null, inventory: inventoryEnabled = false, session: sessionEnabled = false }) {   // opt-in: the extension entry point (background.js) enables live inventory; a bridge built without it is the legacy bridge
    let cfg = null;
    let generation = null;
    let skew = 0;
    let stopped = false;
    let inflight = null;
    const log = [];
    const note = (event, data) => { log.push({ event, ...(data || {}) }); if (log.length > 100) log.shift(); };
    let placement = null;
    const placementOn = () => placementEnabled && !!placementApi;
    const sessionOn = () => sessionEnabled && !!sessionApi && !!chrome.tabGroups;
    let sessionCore = null;
    const caps = () => [...(sessionOn() ? [sessionApi.CAPABILITY] : []), ...(placementOn() ? [placementApi.CAPABILITY] : []), ...(inventoryEnabled && chrome.tabs && chrome.tabs.query ? [INVENTORY_CAP, ...(openApi ? [OPEN_CAP] : [])] : [])];
    const genBoot = () => (randomId ? randomId() : Array.from(root.crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join(''));

    async function loadConfig() {
      const got = await storage.get('config');
      const c = got && got.config;
      generation = null;                       // a (re)loaded pairing always says hello again
      if (snapCore) snapCore.clear();          // a changed pairing never inherits snap authority or pending work
      if (!c || typeof c.endpoint !== 'string' || typeof c.token !== 'string' || !/^[0-9a-f]{12}$/.test(String(c.browserId))) { cfg = null; return null; }
      if (!endpointOk(c).ok) { cfg = null; return null; }
      cfg = { endpoint: c.endpoint.replace(/\/+$/, ''), token: c.token, browserId: c.browserId, allowLoopback: !!c.allowLoopback };
      return cfg;
    }

    async function call(route, body, { signal } = {}) {
      const res = await fetch(`${cfg.endpoint}${API}/${route}`, { method: 'POST', credentials: 'omit', cache: 'no-store', signal,
        headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      let json = null; try { json = await res.json(); } catch { json = null; }
      return { status: res.status, json };
    }

    async function bootId() {
      const got = await storage.getSession('bootId');
      if (got && typeof got.bootId === 'string') return got.bootId;
      const id = genBoot();
      await storage.setSession({ bootId: id });
      return id;
    }

    async function hello() {
      if (!cfg && !(await loadConfig())) return { ok: false, reason: 'not_configured' };
      // browserSession names this Chrome run (it survives an extension reload, not a browser restart): reported tab
      // groups are only trusted within one run, because Chrome reuses group ids after a restart.
      let session = null; if (browserSession) { try { session = await browserSession(); } catch { session = null; } }
      const r = await call('hello', { bootId: await bootId(), protocol: PROTOCOL, ...(caps().length ? { capabilities: caps() } : {}), ...(typeof session === 'string' ? { browserSession: session } : {}) });
      if (r.status !== 200 || !r.json || !Number.isInteger(r.json.generation)) { note('hello_failed', { status: r.status }); return { ok: false, reason: r.status === 401 || r.status === 403 ? 'unauthorized' : 'unreachable', status: r.status }; }
      generation = r.json.generation;
      if (Number.isFinite(r.json.now)) skew = r.json.now - now();
      note('hello', { generation });
      return { ok: true, generation };
    }

    // Startup/recovery sweep and new-window snap: listeners are registered here, synchronously, so an event that wakes a
    // suspended worker is seen.
    const snapOn = () => snapEnabled && !!snapApi && placementOn() && !!sweepApi;
    let snapCore = null;
    const lock = sweepApi ? sweepApi.createLock() : null;
    const recency = sweepApi && placementOn() ? sweepApi.createRecency({ chrome, storage, session: browserSession, now }) : null;
    if (recency) recency.attach();
    function placementCore() {
      if (!placement) placement = placementApi.create({ chrome, storage, cfg: () => cfg, generation: () => generation, nowSkewed: () => now() + skew, hmacHex, sha256Hex, note, sweep: sweepApi, lock, recency, snap: snapCore ? snapCore.hooks : null });
      return placement;
    }
    if (snapOn()) {
      snapCore = snapApi.create({ chrome, storage, cfg: () => cfg, generation: () => generation, nowSkewed: () => now() + skew, hmacHex, sha256Hex, note, now, schedule, lock, recency, selection: sid => placementCore().selection(sid) });
      snapCore.attach();
    }


    // ---- live inventory --------------------------------------------------------------------------------------
    // Matrix names the groups it already owns (from hook evidence) in a signed request. This reads only those groups,
    // reports title/url/existence, and never adds, moves, groups or closes anything. A failed read is reported as
    // `unavailable`, NEVER as an empty group; a successful read that finds no tabs is the explicit empty inventory.
    const secretHash = async () => sha256Hex(cfg.token.split('_')[2] || '');
    async function verifyMac(canonical, mac) { return (await hmacHex(await secretHash(), canonical)) === mac; }
    const tabRow = t => ({ tabId: t.id, url: String(t.url || t.pendingUrl || '').slice(0, 2048), title: String(t.title || '').slice(0, 200) });
    let reconciling = false;
    async function reconcile(inv) {
      const no = reason => { note('inventory_refused', { reason }); return { ok: false, reason }; };
      if (!cfg || !inv || typeof inv !== 'object') return no('not_configured');
      if (inv.browserId !== cfg.browserId) return no('wrong_browser');
      if (generation === null || inv.generation !== generation) return no('generation_mismatch');
      if (!Number.isInteger(inv.seq) || !Number.isFinite(inv.expiresAt) || inv.expiresAt <= now() + skew) return no('expired');
      if (!Array.isArray(inv.groups) || !Array.isArray(inv.opened) || inv.groups.length > INV_MAX || inv.opened.length > INV_MAX) return no('too_large');
      if (!(await verifyMac(`inv|${inv.browserId}|${inv.generation}|${inv.seq}|${inv.expiresAt}|${JSON.stringify(inv.groups)}|${JSON.stringify(inv.opened)}`, inv.mac))) return no('forged_request');
      if (reconciling) return no('busy');
      reconciling = true;
      try {
        const groups = [];
        for (const g of inv.groups) {
          if (!g || !Number.isSafeInteger(g.groupId) || g.groupId < 0) return no('malformed_group');
          try {
            const tabs = await chrome.tabs.query({ groupId: g.groupId });
            if (tabs.length > INV_TABS_MAX) groups.push({ groupId: g.groupId, state: 'unavailable', reason: 'too_many_tabs' });
            else groups.push({ groupId: g.groupId, state: 'tabs', tabs: tabs.map(tabRow) });
          } catch (e) { groups.push({ groupId: g.groupId, state: 'unavailable', reason: 'query_failed' }); }
        }
        const opened = [];
        for (const o of inv.opened) {
          if (!o || typeof o.opId !== 'string' || !Number.isSafeInteger(o.tabId)) return no('malformed_opened');
          try { const t = await chrome.tabs.get(o.tabId); opened.push({ opId: o.opId, tabId: o.tabId, state: 'tab', url: tabRow(t).url, title: tabRow(t).title }); }
          catch (e) { opened.push({ opId: o.opId, tabId: o.tabId, state: /No tab with id/i.test(String(e && e.message || e)) ? 'gone' : 'unavailable' }); }
        }
        const r = await call('inventory', { generation, seq: inv.seq, groups, opened });
        if (r.status === 409) { generation = null; return { ok: false, reason: 'generation_mismatch' }; }
        if (r.status !== 200) return no(`report_${r.status}`);
        note('inventory', { seq: inv.seq, groups: groups.length, opened: opened.length });
        return { ok: true, groups: groups.length, opened: opened.length };
      } finally { reconciling = false; }
    }

    // ---- open one requested page (companion control). Idempotent per operation id, so a duplicate delivery or a worker
    // restart can never create a second tab; the tab goes to a window that holds no grouped tab (never into Claude's).
    async function handleOpen(cmd, no) {
      if (!cmd || typeof cmd.id !== 'string' || typeof cmd.opId !== 'string' || typeof cmd.incarnation !== 'string' || typeof cmd.url !== 'string' || typeof cmd.browserId !== 'string'
        || !Number.isInteger(cmd.generation) || !Number.isFinite(cmd.expiresAt) || typeof cmd.mac !== 'string') return no('malformed_command');
      if (cmd.browserId !== cfg.browserId) return no('wrong_browser');
      if (generation === null || cmd.generation !== generation) return no('generation_mismatch');
      if (cmd.expiresAt <= now() + skew) return no('expired');
      if (!(await verifyMac(`open|${cmd.id}|${cmd.browserId}|${cmd.generation}|${cmd.opId}|${cmd.incarnation}|${cmd.url}|${cmd.expiresAt}`, cmd.mac))) return no('forged_command');
      let target; try { target = new URL(cmd.url); } catch { return no('invalid_url'); }
      if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username || target.password) return no('invalid_url');
      return openApi.openOne({ chrome, storage, opId: cmd.opId, url: target.href, note });
    }

    // ---- session windows (session/1): focus / adopt / open in the session's own window ------------------------
    async function handleSession(cmd, no) {
      if (typeof cmd.id !== 'string' || typeof cmd.op !== 'string' || typeof cmd.incarnation !== 'string' || typeof cmd.browserId !== 'string'
        || !Number.isInteger(cmd.generation) || !Number.isFinite(cmd.expiresAt) || typeof cmd.mac !== 'string') return no('malformed_command');
      if (cmd.browserId !== cfg.browserId) return no('wrong_browser');
      if (generation === null || cmd.generation !== generation) return no('generation_mismatch');
      if (cmd.expiresAt <= now() + skew) return no('expired');
      if (!(await verifyMac(sessionApi.canonical(cmd), cmd.mac))) return no('forged_command');
      if (!sessionCore) sessionCore = sessionApi.create({ chrome, storage, note });
      return sessionCore.handle(cmd);
    }

    // The legacy code path that touches a tab (placement commands go to placement-core.js). Every refusal has a stable `reason` and NO effect.
    async function handleCommand(cmd) {
      const no = (reason, message) => { note('refused', { reason }); return { ok: false, reason, message: message || reason }; };
      if (!cfg) return no('not_configured');
      // A command with a `kind` is never a legacy focus command: only the placement kind is understood,
      // and only by a bridge that advertised it. Anything else fails closed with no effect.
      if (cmd && typeof cmd === 'object' && cmd.kind !== undefined) {
        if (cmd.kind === 'open' && inventoryEnabled && openApi) return handleOpen(cmd, no);
        if (cmd.kind === 'session' && sessionOn()) return handleSession(cmd, no);
        if (cmd.kind !== 'placement' || !placementOn()) return no('unknown_command', 'this bridge does not understand that command');
        const res = await placementCore().handle(cmd);
        // A verified placement names the live focus window: an embedder may be told which one it is.
        if (res && res.ok && onSurface && cmd.surface && typeof cmd.surface.url === 'string') { try { await onSurface(cmd.surface.url); } catch { /* best effort */ } }
        return res;
      }
      if (!cmd || typeof cmd !== 'object' || typeof cmd.id !== 'string' || !Number.isInteger(cmd.tabId) || !Number.isInteger(cmd.groupId) || !Number.isInteger(cmd.generation)
        || typeof cmd.expectedUrl !== 'string' || !Number.isFinite(cmd.expiresAt) || typeof cmd.mac !== 'string' || typeof cmd.browserId !== 'string') return no('malformed_command');
      if (cmd.browserId !== cfg.browserId) return no('wrong_browser');
      if (generation === null || cmd.generation !== generation) return no('generation_mismatch');
      if (cmd.expiresAt <= now() + skew) return no('expired');
      // The server signs with the hash of this browser's secret; a command not minted by the paired
      // Matrix (forged, replayed from another browser, or altered in transit) has no valid mac.
      const secret = cfg.token.split('_')[2] || '';
      const want = await hmacHex(await sha256Hex(secret), `${cmd.id}|${cmd.browserId}|${cmd.generation}|${cmd.tabId}|${cmd.groupId}|${cmd.expectedUrl}|${cmd.expiresAt}`);
      if (want !== cmd.mac) return no('forged_command');
      let tab;
      try { tab = await chrome.tabs.get(cmd.tabId); } catch { return no('tab_missing', 'that tab no longer exists'); }
      if (!tab || tab.groupId !== cmd.groupId) return no('group_changed', 'that tab is no longer in the controlled group');
      await chrome.tabs.update(tab.id, { active: true });
      let win = null; try { win = await chrome.windows.get(tab.windowId); } catch { win = null; }
      await chrome.windows.update(tab.windowId, win && win.state === 'minimized' ? { focused: true, state: 'normal' } : { focused: true });
      note('focused', { tabId: tab.id });
      return { ok: true, reason: 'focused', windowId: tab.windowId, tabId: tab.id };
    }

    async function pollOnce(waitMs = 15000, { signal, settle = true } = {}) {
      if (!cfg && !(await loadConfig())) return { ok: false, reason: 'not_configured' };
      if (generation === null) { const h = await hello(); if (!h.ok) return h; }
      const r = await call('poll', { generation, waitMs }, { signal });
      if (r.status === 409) { generation = null; return { ok: false, reason: 'generation_mismatch' }; }
      if (r.status === 401 || r.status === 403) { cfg = null; if (snapCore) snapCore.clear(); return { ok: false, reason: 'unauthorized' }; }
      if (r.status !== 200 || !r.json) return { ok: false, reason: 'unreachable', status: r.status };
      if (placementOn()) {
        // Floors only ever SUPPRESS older work; hints only ask this bridge to look for a tab.
        try { await placementCore().applyFloors(r.json.floors); } catch { /* ordering state unavailable: commands still verify themselves */ }
        try { await placementCore().scan(r.json.surfaces, async surfaceId => { await call('claim', { surfaceId }); }); } catch (e) { note('scan_failed', { message: String(e && e.message || e).slice(0, 80) }); }
      }
      // Optional signed snapshot (old servers omit it, old bridges ignore it): authority for the new-window snap.
      if (snapCore && r.json.snap !== undefined) {
        // Adopted before any command of this answer runs; the reconcile it unlocks is awaited only when settling.
        const acc = await snapCore.accept(r.json.snap);
        if (acc.ok) { const p = snapCore.kick(); if (settle) await p; else p.catch(() => {}); }
      }
      // Optional signed live-inventory request (old servers omit it; old bridges ignore it). Bounded, read-only.
      if (inventoryEnabled && r.json.inventory) { try { await reconcile(r.json.inventory); } catch (e) { note('inventory_failed', { message: String(e && e.message || e).slice(0, 80) }); } }
      const jobs = [];
      for (const cmd of r.json.commands || []) {
        const job = (async () => {
          let result;
          try { result = await handleCommand(cmd); } catch (e) { result = { ok: false, reason: 'bridge_error', message: String(e && e.message || e).slice(0, 100) }; }
          await call('result', { commandId: cmd && cmd.id, result });
        })();
        // Placement may wait on slow window reads; polling must keep going so a newer selection can arrive.
        if (!settle && cmd && cmd.kind === 'placement') { job.catch(() => {}); jobs.push(job); } else await job;
      }
      return { ok: true, handled: (r.json.commands || []).length, pending: jobs.length };
    }

    async function run({ sleep, waitMs = 15000 } = {}) {
      stopped = false;
      let delay = 1000;
      // Interruptible sleep: stop() must take effect within a fraction of a second.
      const nap = async ms => { for (let t = 0; t < ms && !stopped; t += 250) await (sleep ? sleep(250) : new Promise(r => setTimeout(r, 250))); };
      while (!stopped) {
        let r;
        inflight = typeof AbortController === 'function' ? new AbortController() : null;
        try { r = await pollOnce(waitMs, { signal: inflight && inflight.signal, settle: false }); } catch (e) { r = { ok: false, reason: 'unreachable' }; }
        inflight = null;
        if (stopped) break;
        if (r.ok) delay = 250;
        else { await nap(r.reason === 'not_configured' ? 2000 : delay); delay = Math.min(30000, delay * 2); }
      }
    }

    return { loadConfig, hello, handleCommand, reconcile, pollOnce, run, snap: snapCore, stop: () => { stopped = true; if (inflight) { try { inflight.abort(); } catch { /* done */ } } }, state: () => ({ configured: !!cfg, generation, log: log.slice() }), endpointOk };
  }

  const api = { createBridge, endpointOk, PROTOCOL, INVENTORY_CAP, OPEN_CAP };
  root.MatrixFocusBridge = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
