'use strict';
// Server side of browser reuse: authenticated producers record what Claude's browser group
// contains, the companion lists and shows controlled pages, and the paired focus bridge receives
// short-lived commands.
//
// Trust model: observations come only from a producer credential PLUS fresh tmux pane evidence that
// resolves to a LIVE incarnation (re-checked after the write queue, like every registry mutation).
// UI clients can list references, hide them and ask to show one; they can never submit an
// ownership association. A browser reference authorises nothing by itself: a focus command is
// created only for a reference that matches the live inventory of its exact binding.

const { VisualError, } = require('./registry');
const { liveFromEvidence } = require('./ingest');
const { canonicalTarget } = require('./browser-reuse');
const S = require('./browser-state');
const P = require('./browser-placement');
const Snap = require('./browser-snap');
const SW = require('./session-window');
const { bindingKey } = require('./browser-store');
const { clip, MAX_TABS, MAX_URL, MAX_TITLE } = require('./browser-protocol');

const CONV = /^[A-Za-z0-9._:-]{1,128}$/;
const BROWSER = /^[0-9a-f]{12}$/;
const INC = /^si_[0-9a-f]{32}$/;
// How long a Show-controlled-tab request waits for the paired browser (bounded; overridable for tests).
const focusWaitMs = () => Math.min(30000, Math.max(500, Number(process.env.MATRIX_BROWSER_FOCUS_WAIT_MS) || 12000));
const POLL_MAX_MS = 20000;
// Minimum gap between live-inventory reconcile requests to one browser (a capped cadence, not a hot loop).
const invGapMs = () => Math.min(30000, Math.max(250, Number(process.env.MATRIX_BROWSER_INVENTORY_MS) || 2000));
const OPEN_WAIT_MS = () => Math.min(30000, Math.max(500, Number(process.env.MATRIX_BROWSER_OPEN_WAIT_MS) || 12000));

function bad(code, msg, status = 422) { return new VisualError(status, code, msg); }

function createBrowserService({ registry, store, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  let queue = Promise.resolve();
  // One write queue, so a mutation never interleaves with another one (identity is re-probed inside).
  const serial = fn => { const job = queue.then(fn, fn); queue = job.catch(() => {}); return job; };
  const reg = () => registry.target || registry;

  function needPerm(cap, ...perms) {
    if (!cap || !perms.some(p => cap.perms.includes(p))) throw new VisualError(403, 'permission_denied', `requires ${perms.join(' or ')}`);
  }

  async function liveBinding(cap, body) {
    const r = reg();
    let incarnation;
    if (body.evidence !== undefined) {
      const snap = await r.snapshot({ fresh: true });
      incarnation = liveFromEvidence(r, snap, body.evidence).incarnation;
    } else if (body.binding && typeof body.binding.incarnation === 'string' && INC.test(body.binding.incarnation)) {
      incarnation = body.binding.incarnation;
    } else throw bad('invalid_binding', 'evidence or binding.incarnation is required');
    await r.contextFor(cap, { incarnation });     // live + project/session scope of the credential
    return incarnation;
  }

  // ---- producer: observation -------------------------------------------------------------------
  function cleanObservation(o) {
    if (!o || typeof o !== 'object') throw bad('invalid_observation', 'observation is required');
    if (o.state === 'no_group') return { state: 'no_group', reason: o.reason === 'group_gone' ? 'group_gone' : 'no_group' };
    if (o.state !== 'inventory' || !Number.isInteger(o.groupId) || !Array.isArray(o.tabs) || o.tabs.length > MAX_TABS) throw bad('invalid_observation', 'unsupported observation');
    const tabs = o.tabs.map(t => {
      if (!t || !Number.isInteger(t.tabId) || t.tabId < 0 || typeof t.url !== 'string') throw bad('invalid_observation', 'malformed tab');
      return { tabId: t.tabId, url: clip(t.url, MAX_URL), title: clip(typeof t.title === 'string' ? t.title : '', MAX_TITLE) };
    });
    return { state: 'inventory', groupId: o.groupId, selectedTabId: Number.isInteger(o.selectedTabId) ? o.selectedTabId : null, tabs };
  }

  async function observe(cap, body) {
    needPerm(cap, 'visual:produce');
    if (!body || typeof body !== 'object') throw bad('invalid_body', 'JSON object required');
    if (typeof body.conversationId !== 'string' || !CONV.test(body.conversationId)) throw bad('invalid_conversation', 'conversationId is required');
    if (typeof body.browserId !== 'string' || !BROWSER.test(body.browserId)) throw bad('invalid_browser', 'browserId is required');
    if (body.evidence === undefined) throw bad('invalid_binding', 'pane evidence is required');
    const parsed = cleanObservation(body.observation);
    const incarnation = await liveBinding(cap, body);
    return serial(async () => {
      await reg().liveByIncarnation(incarnation, { fresh: true });      // still live after waiting in the queue
      const binding = { incarnation, conversationId: body.conversationId, browserId: body.browserId };
      const out = store.update((draft, t) => {
        if (!S.browserOf(draft, binding.browserId)) throw new VisualError(409, 'browser_not_paired', 'that browser is not paired with this Matrix');
        const regn = S.registrationFor(draft, binding.conversationId);
        if (!regn || regn.incarnation !== incarnation) throw new VisualError(409, 'conversation_unregistered', 'that Claude conversation is not registered in this session');
        const r = S.applyContext(draft, binding, parsed, t);
        // A group this session had not shown before, while it already has a window: pull it into that window.
        const adopt = parsed.state === 'inventory' ? SW.maybeAdopt(draft, binding, parsed.groupId, t) : null;
        return { ok: true, stored: r.stored, reconciled: r.reconciled, groupChanged: r.groupChanged, observedAt: t,
          adoptId: adopt && ((adopt.reopen && adopt.reopen.length) || (adopt.superseded && adopt.superseded.length)) ? adopt.id : null };
      });
      // A fresh observation can create or change a controlled window: reconcile every open companion
      // now, whether or not its page is visible (the shell is not in this path).
      await safeReevaluate({ retryFailed: true });
      return out;
    }).then(async out => {
      // The new conversation inherits tabs (re-opened after /clear, merged after a restart): wait for the bridge so the
      // hook can tell Claude to reuse them BEFORE it navigates its blank tab (measured: it made duplicates otherwise).
      const { adoptId, ...rest } = out;
      if (!adoptId) return rest;
      const c = await awaitCommand(adoptId, 3000);
      const r = c && c.state === 'done' && c.result ? c.result : null;
      return { ...rest, inherited: r ? { reopened: r.reopened || 0, merged: r.merged || 0 } : { pending: true } };
    });
  }

  // ---- placement ----------------------------------------------------------------------------------
  let evalError = null;
  const scopeCache = new Map();
  async function inScope(cap, inc) {
    const k = `${cap.id}|${inc}`; const hit = scopeCache.get(k); const t = now();
    if (hit && t - hit.at < 2000) return hit.ok;
    let ok = false;
    try { await reg().contextFor(cap, { incarnation: inc }); ok = true; } catch { ok = false; }
    scopeCache.set(k, { ok, at: t });
    if (scopeCache.size > 200) scopeCache.delete(scopeCache.keys().next().value);
    return ok;
  }
  async function allowedFor(s, doc) {
    const allowed = new Set();
    await Promise.all(P.incarnationsFor(doc, s).map(async inc => { if (await inScope(s.cap, inc)) allowed.add(inc); }));
    return allowed;
  }
  // Runs inside the write queue. Never throws into the caller: a failure is kept for the status route.
  async function safeReevaluate({ retryFailed = false } = {}) {
    try {
      const doc = store.read();
      for (const s of P.activeSurfaces(doc, now())) {
        const allowed = await allowedFor(s, doc);
        store.update((draft, t) => {
          const cur = draft.surfaces[s.id];
          if (!cur || cur.expiresAt <= t || !cur.intent) return;
          // A fresh observation may have repaired what a failed attempt ran into: try that state again.
          if (retryFailed && cur.lastAttempt && !cur.lastAttempt.ok) cur.lastAttempt = null;
          P.evaluate(draft, cur, t, allowed);
        });
      }
      evalError = null;
    } catch (e) { evalError = { message: String(e && e.message || e).slice(0, 200), at: now() }; }
  }
  const surfaceBody = body => {
    if (!body || typeof body !== 'object' || !body.surface || typeof body.surface !== 'object') throw bad('invalid_surface', 'surface is required');
    return body.surface;
  };
  const surfaceFail = r => { throw new VisualError(r.status || 409, r.code, r.message); };

  async function surfaceRegister(cap, body) {
    needPerm(cap, 'visual:write');
    const sh = surfaceBody(body);
    return serial(async () => {
      const r = store.update((draft, t) => P.registerSurface(draft, cap, sh, t, { renew: body.renew === true }));
      if (!r.ok) surfaceFail(r);
      return { ok: true, surfaceId: r.surface.id, expiresAt: r.surface.expiresAt, renewed: !!r.renewed };
    });
  }
  async function surfaceRelease(cap, body) {
    needPerm(cap, 'visual:write');
    const sh = surfaceBody(body);
    return serial(async () => { const r = store.update((draft, t) => P.releaseSurface(draft, cap, sh, t)); if (!r.ok) surfaceFail(r); return { ok: true }; });
  }
  async function placementAccept(cap, body) {
    needPerm(cap, 'visual:write');
    const sh = surfaceBody(body);
    return serial(async () => { const r = store.update((draft, t) => P.acceptSelection(draft, cap, sh, body.revision, t)); if (!r.ok) surfaceFail(r); return { ok: true, revision: r.surface.revision }; });
  }
  async function placementSelect(cap, body) {
    needPerm(cap, 'visual:write');
    const sh = surfaceBody(body);
    const incarnation = await liveBinding(cap, body);
    return serial(async () => {
      await reg().liveByIncarnation(incarnation, { fresh: true });
      const r = store.update((draft, t) => P.setIntent(draft, cap, sh, { incarnation, revision: body.revision, mode: body.mode, referenceId: body.referenceId }, t));
      if (!r.ok) surfaceFail(r);
      await safeReevaluate();
      const doc = store.read();
      return { ok: true, status: P.status(doc, doc.surfaces[r.surface.id], now(), await allowedFor(doc.surfaces[r.surface.id], doc)) };
    });
  }
  async function placementStatus(cap, body) {
    needPerm(cap, 'visual:read');
    const doc = store.read();
    const o = P.ownSurface(doc, cap, surfaceBody(body), now(), { marker: false });
    if (!o.ok) return { ok: true, status: { state: o.code === 'surface_unknown' ? 'unregistered' : 'closed', reason: o.code, message: o.message, canPlace: false, settled: true, revision: 0 } };
    return { ok: true, status: { ...P.status(doc, o.surface, now(), await allowedFor(o.surface, doc)), evalError } };
  }
  async function bridgeClaim(req, body) {
    const id = bridgeAuth(req);
    if (!body || typeof body.surfaceId !== 'string') throw bad('invalid_body', 'surfaceId is required');
    return serial(async () => {
      const r = store.update((draft, t) => { const br = S.browserOf(draft, id); return br ? P.claimSurface(draft, br, { surfaceId: body.surfaceId }, t) : fail409(); });
      if (!r.ok) surfaceFail(r);
      await safeReevaluate();
      return { ok: true, bound: true };
    });
  }
  const fail409 = () => ({ ok: false, code: 'unauthenticated', message: 'this browser is not paired', status: 401 });

  // ---- companion: list / hide / show ---------------------------------------------------------------
  async function references(cap, query) {
    needPerm(cap, 'visual:read');
    if (typeof query.incarnation !== 'string' || !INC.test(query.incarnation)) throw bad('invalid_binding', 'pass ?incarnation=<id>');
    await reg().contextFor(cap, { incarnation: query.incarnation });
    const doc = store.read();
    const t = now();
    const refs = S.referencesFor(doc, query.incarnation, t);
    const sel = (doc.views || {})[query.incarnation] || null;
    // Can a page opened from the companion be tracked right now? Said up front, so the UI never implies it after the fact.
    const trackBr = S.browserForOpen(doc, query.incarnation, t);
    const tracking = trackBr ? { available: true } : { available: false, reason: 'No connected Matrix focus bridge (updated extension) is paired for this session, so a page opened from here would not be tracked.' };
    return { incarnation: query.incarnation, references: refs, tracking, selectedReferenceId: sel && refs.some(r => r.id === sel.referenceId) ? sel.referenceId : null };
  }

  async function hide(cap, body) {
    needPerm(cap, 'visual:write');
    const incarnation = await liveBinding(cap, body);
    return serial(async () => {
      await reg().liveByIncarnation(incarnation, { fresh: true });
      return store.update((draft, t) => {
        const r = draft.refs[body.referenceId];
        if (!r || r.incarnation !== incarnation) throw new VisualError(404, 'reference_not_found', 'no such browser reference for this session');
        r.hidden = true; r.updatedAt = t;        // hides the reference only; the native tab is never touched
        return { ok: true, referenceId: r.id };
      });
    });
  }

  async function focus(cap, body) {
    needPerm(cap, 'visual:write');
    const incarnation = await liveBinding(cap, body);
    const made = await serial(async () => {
      await reg().liveByIncarnation(incarnation, { fresh: true });
      return store.update((draft, t) => S.createFocusCommand(draft, { incarnation, referenceId: body.referenceId }, t));
    });
    if (!made.ok) throw new VisualError(made.code === 'reference_not_found' ? 404 : 409, made.code, made.message);
    const id = made.command.id;
    const end = now() + focusWaitMs();
    for (;;) {
      const c = store.read().commands[id];
      if (c && (c.state === 'done' || c.state === 'failed')) {
        if (c.state === 'done') return { ok: true, state: 'focused', commandId: id, device: made.device };
        throw new VisualError(409, (c.result && c.result.reason) || 'focus_failed', (c.result && c.result.message) || `the browser (${made.device}) could not show that tab; ask Claude to refresh its tabs and retry`);
      }
      if (now() > end || (c && c.expiresAt <= now())) {
        store.update(draft => { const x = draft.commands[id]; if (x && ['queued', 'delivered'].includes(x.state)) { x.state = 'failed'; x.result = { reason: 'no_response', message: 'no answer' }; } });
        throw new VisualError(409, 'browser_unresponsive', `the paired browser (${made.device}) did not answer; check that it is open and the Matrix focus bridge is connected, then retry`);
      }
      await sleep(80);
    }
  }

  // ---- session windows (session/1) ----------------------------------------------------------------
  // Trusted callers only (the Matrix desktop route and loopback CLIs mounted in server.js); there is no visual
  // capability on this path. Waits briefly for the bridge's answer so the desktop can say what happened.
  async function awaitCommand(id, waitMs) {
    const end = now() + waitMs;
    for (;;) {
      const c = store.read().commands[id];
      if (c && (c.state === 'done' || c.state === 'failed')) return c;
      if (now() > end) return c || null;
      await sleep(40);
    }
  }
  async function sessionIncarnation(name, { quick = false } = {}) {
    if (typeof name !== 'string' || !name || name.length > 200) throw bad('invalid_session', 'session name is required');
    const { live } = await (quick ? reg().lastKnownByName(name) : reg().liveByName(name));
    return live.incarnation;
  }
  async function focusSession(name, { waitMs = 4000, area = null, host, label } = {}) {
    const incarnation = await sessionIncarnation(name, { quick: true });
    const made = await serial(async () => store.update((draft, t) => SW.requestFocus(draft, incarnation, t, { area, host, label })));
    if (!made.ok) return { ok: false, reason: made.code, message: made.message };
    const c = await awaitCommand(made.command.id, waitMs);
    if (!c || c.state !== 'done') return { ok: false, reason: (c && c.result && c.result.reason) || 'no_response', message: (c && c.result && c.result.message) || 'the browser did not answer in time' };
    return { ok: true, windowId: c.result.windowId, desktopKept: c.result.desktopKept };
  }
  async function openInSession(name, url, { waitMs = 6000 } = {}) {
    const incarnation = await sessionIncarnation(name);
    const t = canonicalTarget(url);
    if (!t.ok) throw bad('invalid_url', t.reason);
    const made = await serial(async () => store.update((draft, n) => SW.requestOpen(draft, incarnation, t.url, n)));
    if (!made.ok) return { ok: false, reason: made.code, message: made.message };
    const c = await awaitCommand(made.command.id, waitMs);
    if (!c || c.state !== 'done') return { ok: false, reason: (c && c.result && c.result.reason) || 'no_response', message: (c && c.result && c.result.message) || 'the browser did not answer in time' };
    return { ok: true, windowId: c.result.windowId };
  }

  async function openForUser(name, urlFor, { waitMs = 6000, label } = {}) {
    const incarnation = await sessionIncarnation(name);
    const made = await serial(async () => store.update((draft, n) => SW.openForUser(draft, incarnation, host => {
      const t = canonicalTarget(urlFor(host));
      if (!t.ok) throw bad('invalid_url', t.reason);
      return t.url;
    }, n, { label })));
    if (!made.ok) return { ok: false, reason: made.code, message: made.message };
    if (made.pending) return { ok: true, pending: true };
    const c = await awaitCommand(made.command.id, waitMs);
    if (!c || c.state !== 'done') return { ok: false, reason: (c && c.result && c.result.reason) || 'no_response', message: (c && c.result && c.result.message) || 'the browser did not answer in time' };
    return { ok: true, windowId: c.result.windowId };
  }

  // `sessions` (optional): only these session names, so one session can be repaired without touching the others.
  async function consolidateSessions({ apply = false, sessions = null } = {}) {
    const doc = store.read();
    let incs = [...new Set(Object.values(doc.bindings || {}).map(b => b.incarnation))];
    if (sessions !== null) {
      if (!Array.isArray(sessions) || !sessions.length || sessions.length > 50) throw bad('invalid_session', 'sessions must be a non-empty list of session names');
      const only = new Set(); for (const n of sessions) only.add(await sessionIncarnation(n));
      incs = incs.filter(i => only.has(i));
    }
    const live = [];
    for (const inc of incs) { try { await reg().liveByIncarnation(inc); live.push(inc); } catch { /* ended session: its windows are left alone */ } }
    const plans = await serial(async () => store.update((draft, t) => SW.consolidate(draft, live, t, { apply: !!apply })));
    if (!apply) return { ok: true, apply: false, plans };
    const results = [];
    for (const p of plans) {
      if (!p.commandId) { results.push(p); continue; }
      const c = await awaitCommand(p.commandId, 15000);
      results.push({ ...p, state: c ? c.state : 'unknown', result: c ? c.result : null });
    }
    return { ok: true, apply: true, plans: results };
  }

  // ---- producer: `matrix-open` -------------------------------------------------------------------
  async function open(cap, body) {
    needPerm(cap, 'visual:produce', 'visual:write');
    if (!body || !Array.isArray(body.urls) || body.urls.length === 0 || body.urls.length > 20) throw bad('invalid_body', 'urls must be a list of 1 to 20 URLs');
    const incarnation = await liveBinding(cap, body);
    return serial(async () => {
      await reg().liveByIncarnation(incarnation, { fresh: true });
      return store.update((draft, t) => {
        const refs = Object.values(draft.refs).filter(r => r.kind === 'controlled' && r.incarnation === incarnation && !r.hidden);
        const convs = [...new Set(refs.map(r => r.conversationId))];
        let conversationId = typeof body.conversationId === 'string' ? body.conversationId : null;
        if (conversationId !== null) {
          const regn = S.registrationFor(draft, conversationId);
          if (!CONV.test(conversationId) || !regn || regn.incarnation !== incarnation) throw new VisualError(409, 'conversation_unregistered', 'that Claude conversation is not registered in this session');
        } else if (convs.length === 1) conversationId = convs[0];
        const results = [];
        draft.views = draft.views || {};
        for (const raw of body.urls) {
          const c = canonicalTarget(raw);
          if (!c.ok) { results.push({ url: clip(String(raw), 200), ok: false, code: 'invalid_url', message: c.reason }); continue; }
          if (conversationId === null && convs.length > 1) { results.push({ url: c.url, ok: false, code: 'ambiguous_binding', message: 'several Claude conversations in this session control browser tabs; pass --conversation' }); continue; }
          const live = S.referencesFor(draft, incarnation, t).filter(r => r.kind === 'controlled' && r.status === 'observed' && r.conversationId === conversationId);
          const href = u => { try { return new URL(u).href; } catch { return null; } };
          const org = u => { try { return new URL(u).origin; } catch { return null; } };
          const exact = live.filter(r => href(r.confirmedUrl) === c.url).sort((a, b) => a.tabId - b.tabId)[0];
          const same = live.filter(r => org(r.confirmedUrl) === c.origin).sort((a, b) => a.tabId - b.tabId)[0];
          if (exact) { draft.views[incarnation] = { referenceId: exact.id, at: t }; results.push({ url: c.url, ok: true, action: 'selected', referenceId: exact.id, tabId: exact.tabId, status: 'observed' }); continue; }
          if (same) {
            const r = draft.refs[same.id];
            r.requestedUrl = c.url; r.updatedAt = t;
            draft.views[incarnation] = { referenceId: r.id, at: t };
            const browserId = r.browserId;
            const d = S.declareIntent(draft, { incarnation, conversationId, browserId }, c.url, {}, t);
            results.push({ url: c.url, ok: true, action: 'navigate_requested', referenceId: r.id, tabId: r.tabId, confirmedUrl: r.confirmedUrl, requestedUrl: c.url, intent: d.ok ? d.intent.requestId : null,
              next: `Tab ${r.tabId} is on the same site. Navigate it (not a new tab): call tabs_context_mcp (createIfEmpty:false), then navigate with tabId ${r.tabId} and url ${c.url}. Requested, not yet loaded.` });
            continue;
          }
          const x = S.upsertExternalRef(draft, { incarnation, url: c.url }, t);
          draft.views[incarnation] = { referenceId: x.id, at: t };
          results.push({ url: c.url, ok: true, action: 'external_reference', referenceId: x.id, status: 'external', note: 'Not a controlled tab: no browser window was opened and nothing is known to be loaded.' });
        }
        return { ok: results.every(r => r.ok), results };
      });
    });
  }

  // ---- focus bridge -----------------------------------------------------------------------------------
  function bridgeAuth(req) {
    const origin = req.headers.origin;
    const hit = store.update(draft => { const br = S.authBridge(draft, req.headers.authorization); return br ? { id: br.id, origin: br.origin } : null; });
    if (!hit) throw new VisualError(401, 'unauthenticated', 'valid bridge credentials are required');
    if (origin === undefined || origin !== hit.origin) throw new VisualError(403, 'origin_refused', 'request origin is not the paired bridge');
    return hit.id;
  }

  async function bridgeHello(req, body) {
    const id = bridgeAuth(req);
    return store.update((draft, t) => {
      const r = S.bridgeHello(draft, id, body || {}, t);
      if (!r.ok) throw bad(r.code, 'invalid hello');
      draft.browsers[id].host = SW.clientHost(req);
      return { ok: true, browserId: id, generation: r.generation, now: t };
    });
  }

  async function bridgePoll(req, body) {
    const id = bridgeAuth(req);
    const wait = Math.max(0, Math.min(Number(body && body.waitMs) || 0, POLL_MAX_MS));
    const gen = Number(body && body.generation);
    const end = now() + wait;
    // A bridge that went away (aborted request, closed socket) must stop counting as connected: the
    // wait loop ends with its socket instead of refreshing lastSeenAt on its behalf.
    const sock = req.socket;
    let gone = !!(sock && sock.destroyed);
    const onClose = () => { gone = true; };
    if (sock) sock.once('close', onClose);
    const host = SW.clientHost(req);
    if ((store.read().browsers[id] || {}).host !== host) await store.update(draft => { draft.browsers[id].host = host; });
    await store.update((draft, t) => { const br = draft.browsers[id]; if ((draft.pendingOpens || []).length && br.generation === gen) SW.flushPending(draft, br, t); });
    try { return await pollLoop(id, gen, end, () => gone); } finally { if (sock) sock.off('close', onClose); }
  }

  // What the new-window snap snapshot looked like the last time this browser was sent one. A poll ends early when
  // the reported groups or live surfaces change (a report, a claim, a closed companion), so a new Claude window is
  // learned about now rather than after the long-poll wait. (Delivery is repeated on every poll return anyway.)
  const snapSent = new Map();
  async function snapshotFor(raw) { return Snap.sign(raw, null, now()); }

  async function pollLoop(id, gen, end, isGone) {
    let startRev = null;
    for (;;) {
      if (isGone()) return { ok: true, commands: [], generation: gen };
      const out = store.update((draft, t) => {
        const br = draft.browsers[id];
        if (!br || br.revoked) return { revoked: true };
        br.lastSeenAt = t;
        if (!Number.isInteger(gen) || gen !== br.generation) return { stale: true, generation: br.generation };
        if (startRev === null) startRev = draft.surfaceRev || 0;
        // Surfaces to look for and revision floors ride along with every answer; a new surface or a
        // newer accepted selection ends the wait early so the bridge reacts without a poll-cycle delay.
        S.seedOwned(draft, br, t);     // older sidecars: persist the evidence they hold before pruning can lose it
        S.expireOpens(draft, t);
        const invReq = S.inventoryRequest(draft, br, t, { minGapMs: invGapMs() });
        const snapRaw = Snap.collect(draft, br, t);
        const snapWake = !!snapRaw && snapRaw.key !== (snapSent.get(id) || Snap.EMPTY_KEY);
        return { commands: S.takeCommands(draft, id, t), generation: br.generation, wake: (draft.surfaceRev || 0) !== startRev || snapWake || !!invReq, snapRaw, invReq, ...P.hintsFor(draft, br, t) };
      });
      if (out.revoked) throw new VisualError(401, 'unauthenticated', 'this browser was unpaired');
      if (out.stale) throw new VisualError(409, 'generation_mismatch', 'say hello again');
      if (out.commands.length || out.wake || now() >= end) {
        const res = { ok: true, commands: out.commands, generation: out.generation, surfaces: out.surfaces, floors: out.floors };
        if (out.invReq) res.inventory = out.invReq;     // additive: old bridges ignore it, old servers never send it
        if (out.snapRaw) {
          res.snap = await snapshotFor(out.snapRaw);
          snapSent.set(id, out.snapRaw.key);
          if (snapSent.size > 50) snapSent.delete(snapSent.keys().next().value);
        }
        return res;
      }
      await sleep(150);
    }
  }

  async function bridgeResult(req, body) {
    const id = bridgeAuth(req);
    if (!body || typeof body.commandId !== 'string') throw bad('invalid_body', 'commandId is required');
    const out = store.update((draft, t) => {
      const r = S.completeCommand(draft, id, body.commandId, body.result, t);
      if (!r.ok) throw new VisualError(404, r.code, 'no such delivered command');
      return { ok: true };
    });
    await serial(safeReevaluate);                // a finished command can leave newer work (for example a window to tuck)
    return out;
  }

    // ---- live inventory report from the paired bridge -----------------------------------------------------------
  async function bridgeInventory(req, body) {
    const id = bridgeAuth(req);
    return serial(async () => {
      const r = store.update((draft, t) => S.applyInventory(draft, id, body, t));
      if (!r.ok) throw new VisualError(r.status || 422, r.code, r.message);
      if (r.applied) await safeReevaluate();       // a changed group can change what a placement may do
      return r;
    });
  }

  // ---- open a page from the companion in the paired browser, tracked (open/1) ------------------------------
  async function openTab(cap, body) {
    needPerm(cap, 'visual:write');
    if (!body || typeof body !== 'object') throw bad('invalid_body', 'JSON object required');
    const incarnation = await liveBinding(cap, body);
    const made = await serial(async () => {
      await reg().liveByIncarnation(incarnation, { fresh: true });
      return store.update((draft, t) => S.requestOpen(draft, { incarnation, url: body.url, key: body.key }, t));
    });
    if (!made.ok) throw new VisualError(made.status || 422, made.code, made.message);
    const id = made.op.id;
    const end = now() + OPEN_WAIT_MS();
    for (;;) {
      const doc = store.read(); const op = doc.opened[id];
      const outcome = op && op.state;
      if (outcome === 'created') return { ok: true, state: 'tracked', operationId: id, repeated: made.repeated, referenceId: op.refId, tabId: op.tabId };
      if (outcome === 'failed') throw new VisualError(409, 'open_failed', `the paired browser could not open the page (${op.error || 'failed'}); nothing was tracked`);
      if (outcome === 'unknown') throw new VisualError(409, 'open_unconfirmed', 'the paired browser did not confirm whether the page opened; it is not tracked and will not be opened again automatically');
      if (now() > end) return { ok: true, state: 'pending', operationId: id, repeated: made.repeated };
      await sleep(80);
    }
  }

  return { focusSession, openForUser, openInSession, consolidateSessions, observe, references, hide, focus, open, openTab, bridgeInventory, bridgeHello, bridgePoll, bridgeResult, bridgeClaim, surfaceRegister, surfaceRelease, placementAccept, placementSelect, placementStatus, bindingKey };
}

module.exports = { createBrowserService };
