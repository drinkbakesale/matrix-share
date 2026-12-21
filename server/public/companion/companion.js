// Matrix companion shell. Served by the laptop helper on its own origin; talks ONLY to the
// helper's local API (/__vc/api/*). The Matrix token never reaches this page.
//
// Trust: selections arrive from the one desktop window that opened this one. A message counts only
// when its source is window.opener, its origin is the desktop origin pinned by the first valid
// message, it carries this window's handshake nonce and its sequence number is higher than the last
// applied one. Every asynchronous result (projection, launch, view, events) is tagged with the
// selection epoch it started in and discarded if the selection has since changed.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const root = $('companion');
  const strip = $('tab-strip');
  const preview = $('preview');
  const PL = window.__vcPlacement || null;          // focus-window placement client (placement.js)

  const nonce = (() => { const b = new Uint8Array(16); crypto.getRandomValues(b); return Array.from(b, x => x.toString(16).padStart(2, '0')).join(''); })();
  window.__vcHandshakeNonce = nonce;
  window.name = 'matrix-companion';

  const S = {
    epoch: 0, seq: -1, desktopOrigin: null,
    session: '', project: '', incarnation: null,
    data: null, selected: null, activation: 0, renderState: 'idle',
    events: null, refreshTimer: null, refreshing: false, refreshAgain: false,
    forgetArmed: null, ackedFor: null,
    browser: null, browserMsg: {}, browserBusy: false, browserOpening: {}, browserKeys: {},
    fileBusy: new Set(), fileMsg: {},
    placeSession: null, placeInc: null, placeRev: null, placeMode: 'browser',
    forceSelect: null, seenGestures: new Set(),
  };
  const GESTURE = /^g_[0-9a-f]{16}$/;
  const ALERT_ID = /^al_[0-9a-f]{16}$/;

  // ---- tiny helpers ---------------------------------------------------------------------------
  async function api(route, body, opts = {}) {
    const init = { method: body === undefined ? 'GET' : 'POST', headers: { 'X-VC-Local': '1' }, credentials: 'same-origin', signal: opts.signal };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    let res;
    try { res = await fetch(`/__vc/api/${route}`, init); } catch (e) { if (e && e.name === 'AbortError') throw e; return { status: 0, json: { error: { code: 'helper_unreachable', message: 'The companion helper is not answering' } } }; }
    let json = null;
    try { json = await res.json(); } catch { json = { error: { code: 'bad_response', message: 'unreadable response' } }; }
    return { status: res.status, json };
  }
  const errCode = r => (r.json && r.json.error && r.json.error.code) || 'error';

  function setState(state) { root.dataset.state = state; }
  function setRender(state, text) {
    S.renderState = state;
    const el = $('render-state');
    el.dataset.state = state;
    el.textContent = text || ({ idle: '', loading: 'Loading…', rendered: 'Rendered', external: 'Opens in your browser', missing: 'File missing', stale: 'Changed since listed', offline: 'App not running', error: 'Could not load', blocked: 'Blocked', unknown: 'Unknown' }[state] || state);
  }
  function banner(kind, text, { retry = true, repair = false } = {}) {
    const b = $('banner');
    if (!kind) { b.hidden = true; b.dataset.kind = ''; return; }
    b.hidden = false; b.dataset.kind = kind;
    $('banner-text').textContent = text;
    b.querySelector('[data-action="retry"]').hidden = !retry;
    b.querySelector('[data-action="repair"]').hidden = !repair;
  }
  // `preview.src` reports the document that is actually displayed: it stays about:blank until the
  // navigation has committed and loaded, so "src is set" never races ahead of the real frame.
  let committedUrl = null;
  Object.defineProperty(preview, 'src', { configurable: true, get: () => committedUrl || 'about:blank', set: v => navigatePreview(String(v)) });
  function navigatePreview(url) {
    committedUrl = null;
    try { preview.contentWindow.location.replace(url); } catch { preview.setAttribute('src', url); }
  }
  // Frame policy. Every output is framed with the strict STATIC policy (kept identical to index.html); that is
  // what a file or an untrusted document gets. A local app the user's own session is running is a program, not a
  // document: it needs the capabilities a normal browser tab gives it (confirm/alert/prompt, window.open and
  // target=_blank, a user-clicked link that leaves the frame, the clipboard). Authority for that is ONLY the
  // authenticated launch response (`mode === 'runtime'`, issued by Matrix after it re-proved scope, revision and
  // ownership of the runtime) - never a title, URL, file type or anything the content says about itself.
  // The policy is always reset to STATIC and the frame blanked BEFORE a launch is requested (clearPreview), and
  // the runtime policy is applied synchronously just before navigating, only for the activation still current.
  const STATIC_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-downloads';
  const RUNTIME_SANDBOX = `${STATIC_SANDBOX} allow-modals allow-popups allow-top-navigation-by-user-activation`;
  // The frame is navigated with location.replace (its src attribute stays about:blank), so a permission needs the
  // app's origin spelled out: the default allowlist is the src attribute's origin, which would match nothing.
  function setFramePolicy(runtime, origin) {
    preview.setAttribute('sandbox', runtime ? RUNTIME_SANDBOX : STATIC_SANDBOX);
    if (runtime && origin) preview.setAttribute('allow', `clipboard-write ${origin}`); else preview.removeAttribute('allow');
  }
  function clearPreview() {
    preview.removeAttribute('data-output-id');
    committedUrl = null;
    setFramePolicy(false);
    try { preview.contentWindow.location.replace('about:blank'); } catch { /* frame not ready */ }
    $('external-note').hidden = true;
    preview.hidden = false;
  }

  // ---- rendering ------------------------------------------------------------------------------
  function tabById(id) { return S.data && S.data.tabs.find(t => t.id === id) || null; }

  // The identity label flips together with the first data for it (or after 250 ms), so a heading
  // never names a session whose tabs are not there yet for longer than a blink.
  function renderHeading() {
    $('session-name').textContent = S.labelReady ? (S.session || '') : '…';
    $('project-name').textContent = S.labelReady ? ((S.data && S.data.project && S.data.project.name) || S.project || '') : '';
  }

  function renderTabs() {
    const tabs = (S.data && S.data.tabs) || [];
    const keepFocusId = strip.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.outputId : null;
    strip.textContent = '';
    for (const t of tabs) {
      const el = document.createElement('div');
      el.className = 'tab';
      el.setAttribute('role', 'tab');
      el.dataset.outputId = t.id;
      el.dataset.kind = t.kind;
      el.dataset.shared = t.shared ? '1' : '0';
      el.dataset.availability = t.availability ? t.availability.state : '';
      el.dataset.pinned = t.pinned || '';
      const selected = t.id === S.selected;
      el.setAttribute('aria-selected', selected ? 'true' : 'false');
      el.tabIndex = selected ? 0 : -1;
      const label = document.createElement('span');
      label.className = 'tab-label';
      label.textContent = t.title;
      const name = `${t.title} (${t.kind}${t.shared ? ', shared from the project' : ''}${t.pinned ? `, pinned to ${t.pinned}` : ''}${t.availability && t.availability.state !== 'available' ? `, ${t.availability.state}` : ''})`;
      el.setAttribute('aria-label', name);
      el.title = t.title;
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'tab-close';
      close.setAttribute('aria-label', `Close ${t.title}`);
      close.textContent = '×';
      close.addEventListener('click', ev => { ev.stopPropagation(); closeTab(t.id); });
      el.append(label, close);
      el.addEventListener('click', () => select(t.id, { user: true }));
      strip.appendChild(el);
    }
    if (keepFocusId) { const el = strip.querySelector(`[data-output-id="${CSS.escape(keepFocusId)}"]`); if (el) el.focus({ preventScroll: true }); }
    const sel = strip.querySelector('[aria-selected="true"]');
    if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateOverflow();
  }

  function updateOverflow() {
    const o = $('overflow');
    const over = strip.scrollWidth > strip.clientWidth + 1;
    o.hidden = !over;
    if (!over) { $('overflow-menu').hidden = true; o.setAttribute('aria-expanded', 'false'); }
  }

  function renderOverflowMenu() {
    const menu = $('overflow-menu');
    menu.textContent = '';
    for (const t of (S.data && S.data.tabs) || []) {
      const b = document.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'menuitem'); b.textContent = t.title;
      if (t.id === S.selected) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', () => { menu.hidden = true; $('overflow').setAttribute('aria-expanded', 'false'); select(t.id, { user: true, focus: true }); });
      menu.appendChild(b);
    }
  }

  function renderActions() {
    const t = tabById(S.selected);
    const has = !!t;
    const external = !!t && t.variant === 'deployed';
    const closed = (S.data && S.data.presentation && S.data.presentation.closedOutputIds.length) || 0;
    $('pin-session').hidden = !has;
    $('pin-project').hidden = !has || (t && t.visibility === 'session');
    $('unpin').hidden = !has || !t.pinned;
    $('forget').hidden = !has;
    $('open-external').hidden = !external;
    $('open-external').textContent = t && t.artifact ? 'Open artifact' : 'Open site';
    $('open-external').title = t && t.artifact ? 'Open this Claude artifact in your browser (you may need to sign in to claude.ai)' : 'Open the site in your browser';
    $('full-size').hidden = !(has && t.kind === 'image');
    $('reopen').hidden = !(closed > 0 || !((S.data && S.data.tabs) || []).length);
    $('pin-session').setAttribute('aria-pressed', t && (t.pinned === 'session') ? 'true' : 'false');
    $('forget').textContent = S.forgetArmed && S.forgetArmed === S.selected ? 'Confirm Forget' : 'Forget';
    $('project-outputs').hidden = false;
  }

  // ---- Project outputs: thumbnail gallery + list ------------------------------------------------
  // Discovery health, classified without hiding real failures. Routine bounded work (budgets,
  // resumable passes) and coverage limits are shown quietly here; anything else - degraded, a
  // missing/unknown state, an unknown partial reason, or partial mixed with a failure - stays a
  // visible warning. Nothing here claims discovery is complete.
  const ROUTINE_REASONS = new Set(['partial:entry_budget', 'partial:time_budget', 'partial:inspect_budget', 'partial:recheck_budget', 'partial:in_progress']);
  const LIMIT_REASONS = new Set(['partial:depth_limited', 'partial:oversized_file']);
  function classifyDiscovery(d) {
    if (!d || typeof d !== 'object' || typeof d.state !== 'string') return { level: 'warn' };
    if (d.state === 'healthy' || d.state === 'ok') return { level: 'ok' };
    if (d.state === 'partial' && Array.isArray(d.reasons) && d.reasons.length > 0 && d.reasons.every(r => ROUTINE_REASONS.has(r) || LIMIT_REASONS.has(r))) {
      return { level: 'quiet', progress: d.reasons.some(r => ROUTINE_REASONS.has(r)), depth: d.reasons.includes('partial:depth_limited'), oversized: d.reasons.includes('partial:oversized_file') };
    }
    return { level: 'warn' };
  }
  function discoveryNote(c) {
    if (c.level !== 'quiet') return '';
    const parts = [];
    if (c.progress) parts.push('Matrix scans large projects in bounded steps, so this list may not include every file yet. That is routine; it keeps going.');
    if (c.depth) parts.push('Folders nested deeper than the scan limit are not listed.');
    if (c.oversized) parts.push('Files over the size limit are not listed.');
    return parts.join(' ');
  }

  const isFileOutput = o => o.kind !== 'web';
  const KIND_LABEL = { html: 'HTML', pdf: 'PDF', image: 'Image' };

  function dateEl(label, ms) {
    const wrap = document.createElement('span'); wrap.className = 'date'; wrap.dataset.field = label.toLowerCase();
    const l = document.createElement('span'); l.className = 'date-label'; l.textContent = `${label}: `;
    wrap.appendChild(l);
    if (Number.isFinite(ms)) {
      const d = new Date(ms);
      const t = document.createElement('time');
      t.dateTime = d.toISOString();
      t.textContent = d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
      t.title = d.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
      wrap.appendChild(t);
    } else {
      const u = document.createElement('span'); u.className = 'date-unknown'; u.textContent = 'unavailable';
      u.title = label === 'Created' ? 'This filesystem did not report a creation time for this file.' : 'No modification time is known for this file.';
      wrap.appendChild(u);
    }
    return wrap;
  }
  function datesEl(o) {
    const d = document.createElement('div'); d.className = 'dates';
    d.append(dateEl('Created', o.fileCreatedAt), dateEl('Modified', o.fileModifiedAt));
    return d;
  }

  function actionMessage(r, action) {
    if (r.status === 200) return { state: 'ok', text: action === 'reveal' ? 'Requested: the Matrix host was asked to show this file in Finder.' : 'Requested: the Matrix host was asked to open this file.' };
    const code = errCode(r);
    const text = {
      unsupported_platform: 'The Matrix host cannot do this (it needs macOS).',
      host_action_timeout: 'The Matrix host did not answer in time. Nothing was retried.',
      host_action_failed: 'The Matrix host could not do this (the operating system refused or failed).',
      missing: 'This file is missing on the Matrix host. Refreshing the list.',
      stale_revision: 'This file changed. Refreshing the list.',
      permission_denied: 'This pairing is not allowed to open files on the Matrix host.',
      action_in_progress: 'Already working on this file.',
      matrix_unreachable: 'Matrix could not be reached.', helper_unreachable: 'The companion helper is not answering.',
    }[code] || `Matrix refused that (${code}).`;
    return { state: 'error', text };
  }

  async function hostAction(o, action) {
    const epoch = S.epoch; const inc = S.incarnation;
    if (!inc || S.fileBusy.has(o.id)) return;
    S.fileBusy.add(o.id);
    S.fileMsg[o.id] = { state: 'working', text: action === 'reveal' ? 'Asking the Matrix host to show this in Finder…' : 'Asking the Matrix host to open this…' };
    renderPanel();
    const r = await api('file-action', { incarnation: inc, outputId: o.id, contentRevision: o.contentRevision, action });
    // A session switch while this was in flight: the answer belongs to nobody now.
    if (epoch !== S.epoch || inc !== S.incarnation) return;
    S.fileBusy.delete(o.id);
    S.fileMsg[o.id] = actionMessage(r, action);
    const code = errCode(r);
    renderPanel();
    if (r.status !== 200 && (code === 'missing' || code === 'stale_revision' || r.status === 410)) scheduleRefresh(epoch);
  }

  // Buttons for one output (gallery card or list row). `scope` namespaces keyboard-focus restore.
  function actionsEl(o, scope, tabIds) {
    const row = document.createElement('div'); row.className = 'file-actions';
    const focusKey = role => `${scope}:${o.id}:${role}`;
    if (tabIds.has(o.id)) { const s = document.createElement('span'); s.className = 'hint'; s.textContent = 'open'; row.appendChild(s); }
    else {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Open here'; b.dataset.focus = focusKey('here');
      b.setAttribute('aria-label', `Open ${o.title} in this session`);
      b.addEventListener('click', () => openShared(o.id));
      row.appendChild(b);
    }
    if (isFileOutput(o)) {
      const busy = S.fileBusy.has(o.id);
      const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open'; open.dataset.focus = focusKey('open'); open.dataset.action = 'open';
      open.setAttribute('aria-label', `Open ${o.title} on the Matrix host`); open.disabled = busy;
      open.addEventListener('click', () => hostAction(o, 'open'));
      const rev = document.createElement('button'); rev.type = 'button'; rev.textContent = 'Show in Finder'; rev.dataset.focus = focusKey('reveal'); rev.dataset.action = 'reveal';
      rev.setAttribute('aria-label', `Show ${o.title} in Finder on the Matrix host`); rev.disabled = busy;
      rev.addEventListener('click', () => hostAction(o, 'reveal'));
      const note = document.createElement('span'); note.className = 'host-note'; note.textContent = 'on Matrix host';
      row.append(open, rev, note);
    }
    return row;
  }
  function msgEl(o) {
    const m = S.fileMsg[o.id];
    if (!m) return null;
    const el = document.createElement('div'); el.className = 'file-msg'; el.dataset.state = m.state; el.setAttribute('role', 'status'); el.textContent = m.text;
    return el;
  }

  function restoreFocus(keep) {
    if (!keep) return;
    const el = $('project-panel').querySelector(`[data-focus="${CSS.escape(keep)}"]`);
    if (el && !el.disabled) el.focus({ preventScroll: true });
  }
  const focusedKey = () => { const a = document.activeElement; return a && a.dataset && a.dataset.focus && $('project-panel').contains(a) ? a.dataset.focus : null; };

  // ---- thumbnails: lazy, at most four loads at once, inert, never an acknowledgement ----------------
  const THUMB_MAX = 4;
  const thumbs = { active: new Set(), queue: [], observer: null };

  function placeholder(o, text, reason) {
    const ph = document.createElement('div'); ph.className = 'thumb-ph';
    const t = document.createElement('span'); t.className = 'thumb-type'; t.textContent = KIND_LABEL[o.kind] || String(o.kind).toUpperCase();
    const m = document.createElement('span'); m.className = 'thumb-ph-text'; m.textContent = text;
    ph.append(t, m);
    if (reason) ph.title = reason;
    return ph;
  }
  function setView(view, o, state, text, reason) {
    view.dataset.state = state;
    if (state === 'ready') { for (const n of [...view.querySelectorAll('.thumb-ph')]) n.remove(); return; }
    for (const n of [...view.querySelectorAll('.thumb-media, .thumb-ph')]) n.remove();
    view.appendChild(placeholder(o, text, reason));
  }
  function cancelThumbs() {
    thumbs.queue.length = 0;
    for (const j of [...thumbs.active]) j.finish();
  }
  function pumpThumbs() {
    while (thumbs.active.size < THUMB_MAX && thumbs.queue.length) {
      const job = thumbs.queue.shift();
      if (job.epoch !== S.epoch || !job.card.isConnected) continue;
      runThumb(job);
    }
  }
  function requestThumb(card) {
    const view = card.querySelector('.thumb-view');
    if (!view || view.dataset.state !== 'idle' || !card._o) return;
    setView(view, card._o, 'loading', 'Loading preview…');
    thumbs.queue.push({ card, epoch: S.epoch });
    pumpThumbs();
  }
  function observer() {
    if (!thumbs.observer) {
      thumbs.observer = new IntersectionObserver(entries => { for (const e of entries) if (e.isIntersecting) requestThumb(e.target); }, { root: $('project-panel'), rootMargin: '60px' });
    }
    return thumbs.observer;
  }

  function runThumb(job) {
    const card = job.card; const o = card._o; const epoch = S.epoch; const inc = S.incarnation;
    const view = card.querySelector('.thumb-view');
    const cleanup = [];
    job.settled = false;
    job.finish = () => {
      if (job.settled) return;
      job.settled = true;
      for (const f of cleanup) { try { f(); } catch { /* already gone */ } }
      thumbs.active.delete(job);
      pumpThumbs();
    };
    thumbs.active.add(job);
    const live = () => !job.settled && epoch === S.epoch && inc === S.incarnation && card.isConnected && card._o && card._o.contentRevision === o.contentRevision;
    const fail = reason => { if (live()) setView(view, o, 'unavailable', 'Preview unavailable', reason); job.finish(); };
    const ok = () => { if (live()) setView(view, o, 'ready'); job.finish(); };
    const ctl = new AbortController();
    cleanup.push(() => ctl.abort());
    const timer = setTimeout(() => fail('The preview took too long.'), 20000);
    cleanup.push(() => clearTimeout(timer));
    fetch('/__vc/api/thumbnail', { method: 'POST', headers: { 'X-VC-Local': '1', 'Content-Type': 'application/json' }, credentials: 'same-origin', signal: ctl.signal,
      body: JSON.stringify({ incarnation: inc, outputId: o.id, contentRevision: o.contentRevision }) }).then(async res => {
      if (!live()) return job.finish();
      if (res.status !== 200) {
        let code = 'error'; try { code = (await res.json()).error.code; } catch { /* not json */ }
        return fail(({ thumbnail_too_large: 'The file is too large for a preview.', missing: 'The file is missing.', stale_revision: 'The file changed.' }[code]) || `Matrix refused the preview (${code}).`);
      }
      const kind = res.headers.get('X-Thumb-Kind'); const mime = res.headers.get('X-Thumb-Mime');
      const buf = await res.arrayBuffer();
      if (!live()) return job.finish();
      if (kind === 'image' && /^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(mime)) return showImage(buf, mime);
      if (kind === 'html') return showHtml(buf);
      if (kind === 'pdf') return showPdf(buf);
      return fail('Unsupported preview type.');
    }).catch(() => fail('The preview could not be loaded.'));

    function mount(el) { el.classList.add('thumb-media'); view.appendChild(el); }
    function showImage(buf, mime) {
      const fr = new FileReader();
      fr.onload = () => {
        if (!live()) return job.finish();
        // An <img> never runs scripts or fetches sub-resources, so SVG is inert here too.
        const img = new Image(); img.alt = ''; img.decoding = 'async'; img.setAttribute('aria-hidden', 'true');
        img.onload = () => { if (img.naturalWidth > 0) ok(); else fail('The image could not be decoded.'); };
        img.onerror = () => fail('The image could not be decoded.');
        mount(img); img.src = fr.result;
      };
      fr.onerror = () => fail('The image could not be read.');
      fr.readAsDataURL(new Blob([buf], { type: mime }));
    }
    function showHtml(buf) {
      let text = new TextDecoder('utf-8').decode(buf);
      // Belt and braces: the shell policy already forbids scripts, forms, base and non-data fetches.
      const meta = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; frame-src \'none\'; connect-src \'none\'; object-src \'none\'; form-action \'none\'">';
      text = /^\s*<!doctype[^>]*>/i.test(text) ? text.replace(/^(\s*<!doctype[^>]*>)/i, `$1${meta}`) : meta + text;
      const f = document.createElement('iframe');
      // sandbox="" : no scripts, no forms, no top navigation, no popups, opaque origin.
      f.setAttribute('sandbox', ''); f.className = 'thumb-html'; f.tabIndex = -1; f.setAttribute('aria-hidden', 'true'); f.setAttribute('referrerpolicy', 'no-referrer'); f.setAttribute('allow', '');
      f.inert = true;
      const fit = () => { f.style.transform = `scale(${Math.max(0.05, view.clientWidth / 1000)})`; };
      if (typeof ResizeObserver === 'function') { const ro = new ResizeObserver(fit); ro.observe(view); }
      f.addEventListener('load', () => { fit(); ok(); });
      mount(f); f.srcdoc = text;
    }
    function showPdf(buf) {
      const f = document.createElement('iframe');
      // allow-scripts WITHOUT allow-same-origin: pdf.js runs in an opaque origin, apart from this shell.
      f.setAttribute('sandbox', 'allow-scripts'); f.className = 'thumb-pdf'; f.tabIndex = -1; f.setAttribute('aria-hidden', 'true'); f.setAttribute('referrerpolicy', 'no-referrer');
      f.inert = true;
      const onMsg = ev => {
        if (ev.source !== f.contentWindow || !ev.data || typeof ev.data !== 'object') return;
        if (ev.data.type === 'vc-thumb-pdf-ready') { try { f.contentWindow.postMessage({ type: 'vc-thumb-pdf', bytes: buf, width: Math.round(view.clientWidth * 2) }, '*', [buf]); } catch { fail('The PDF could not be passed on.'); } }
        else if (ev.data.type === 'vc-thumb-pdf-result') { if (ev.data.ok === true) ok(); else fail(`The PDF could not be drawn${typeof ev.data.why === 'string' && ev.data.why ? ` (${ev.data.why})` : ''}.`); }
      };
      window.addEventListener('message', onMsg);
      cleanup.push(() => window.removeEventListener('message', onMsg));
      mount(f); f.src = 'thumb-pdf.html';
    }
  }

  function makeCard(o) {
    const el = document.createElement('div'); el.className = 'thumb'; el.setAttribute('role', 'listitem');
    el.dataset.outputId = o.id; el.dataset.key = `${o.id}:${o.contentRevision}`; el.dataset.kind = o.kind;
    const view = document.createElement('div'); view.className = 'thumb-view'; view.dataset.state = 'idle'; view.dataset.kind = o.kind;
    el.append(view);
    const name = document.createElement('div'); name.className = 'thumb-name';
    const dates = document.createElement('div'); dates.className = 'thumb-dates';
    const acts = document.createElement('div'); acts.className = 'thumb-acts';
    const msg = document.createElement('div'); msg.className = 'thumb-msg';
    el.append(name, dates, acts, msg);
    setView(view, o, 'idle', 'Preview loads when visible');
    el._o = o;
    observer().observe(el);
    return el;
  }
  function updateCard(el, o, tabIds) {
    el._o = o;
    const name = el.querySelector('.thumb-name'); name.textContent = o.title; name.title = o.title;
    el.setAttribute('aria-label', `${o.title} (${o.kind})`);
    el.querySelector('.thumb-dates').replaceChildren(datesEl(o));
    el.querySelector('.thumb-acts').replaceChildren(actionsEl(o, 'g', tabIds));
    const m = msgEl(o); el.querySelector('.thumb-msg').replaceChildren(...(m ? [m] : []));
  }
  function syncGallery(files, tabIds) {
    const gal = $('project-gallery');
    const keep = focusedKey();
    const have = new Map([...gal.children].map(c => [c.dataset.key, c]));
    let prev = null;
    for (const o of files) {
      const key = `${o.id}:${o.contentRevision}`;
      let el = have.get(key);
      if (el) have.delete(key); else el = makeCard(o);
      updateCard(el, o, tabIds);
      const want = prev ? prev.nextSibling : gal.firstChild;
      if (el !== want) gal.insertBefore(el, want);
      prev = el;
    }
    for (const el of have.values()) { if (thumbs.observer) thumbs.observer.unobserve(el); el.remove(); }
    restoreFocus(keep);
  }

  function renderPanel() {
    const inv = (S.data && S.data.inventory) || { outputs: [], candidates: [] };
    const tabIds = new Set(((S.data && S.data.tabs) || []).map(t => t.id));
    const list = $('project-list'); const cl = $('candidate-list');
    const keep = focusedKey();
    list.textContent = ''; cl.textContent = '';
    syncGallery(inv.outputs.filter(isFileOutput), tabIds);
    $('gallery-heading').hidden = $('project-gallery').hidden = !inv.outputs.some(isFileOutput);
    for (const o of inv.outputs) {
      const li = document.createElement('li'); li.dataset.outputId = o.id; li.dataset.kind = o.kind;
      const span = document.createElement('span'); span.className = 'row-name'; span.textContent = `${o.title} (${o.kind})`; span.title = o.title;
      li.appendChild(span);
      if (isFileOutput(o)) li.appendChild(datesEl(o));
      li.appendChild(actionsEl(o, 'l', tabIds));
      const m = msgEl(o); if (m) li.appendChild(m);
      list.appendChild(li);
    }
    for (const o of inv.candidates) {
      const li = document.createElement('li'); li.className = 'candidate';
      const span = document.createElement('span'); span.textContent = `${o.title} — unconfirmed, not shown`; li.appendChild(span);
      cl.appendChild(li);
    }
    restoreFocus(keep);
    const note = $('discovery-note');
    const txt = discoveryNote(classifyDiscovery(S.data && S.data.discovery));
    note.hidden = !txt; note.textContent = txt;
  }

  function renderAll() {
    renderHeading();
    renderTabs();
    renderActions();
    renderPanel();
    renderOverflowMenu();
    const tabs = (S.data && S.data.tabs) || [];
    $('empty-state').hidden = tabs.length > 0;
    if (!tabs.length) { clearPreview(); preview.hidden = true; setRender('idle'); }
    else preview.hidden = false;
    const disc = classifyDiscovery(S.data && S.data.discovery);
    const degraded = !!S.data && disc.level === 'warn';
    root.dataset.discovery = disc.level;
    setState(tabs.length ? (degraded ? 'degraded' : 'populated') : (degraded ? 'degraded' : 'empty'));
    if (degraded) banner('degraded', 'Discovery is incomplete right now. Known tabs are kept; new files or apps may be missing.', { retry: true });
    else banner(null);
  }


  // ---- browser pages (controlled Chrome tabs and external references) ---------------------------
  // These are REFERENCES. A controlled one is a native Chrome tab that Claude controls: it is never
  // framed, proxied or opened with window.open/_blank here - the only action is asking the paired
  // bridge to bring that existing tab forward. Everything shown is data from Matrix, set as text.
  function renderBrowser() {
    const panel = $('browser-panel'); const list = $('browser-list');
    const refs = (S.browser && S.browser.references) || [];
    list.textContent = '';
    panel.hidden = refs.length === 0;
    for (const r of refs) {
      const li = document.createElement('li');
      li.dataset.refId = r.id; li.dataset.kind = r.kind; li.dataset.status = r.status;
      li.dataset.selected = S.browser && S.browser.selectedReferenceId === r.id ? '1' : '0';
      const title = document.createElement('span'); title.className = 'ref-title';
      li.dataset.freshness = r.freshness || 'none';
      title.textContent = r.kind === 'external' ? 'External page' : (r.title || `Tab ${r.tabId}`);
      const url = document.createElement('span'); url.className = 'ref-url'; url.textContent = r.kind === 'external' ? r.url : (r.confirmedUrl || r.url); url.title = url.textContent;
      const st = document.createElement('span'); st.className = 'ref-status';
      const fresh = r.freshness === 'live' ? 'live' : r.freshness === 'stale' ? 'not refreshed recently' : r.freshness === 'unavailable' ? 'live read unavailable' : r.freshness === 'unknown' ? 'last reported by Claude, not live' : '';
      st.textContent = r.kind === 'external' ? 'external: not controlled, not opened, not known to be loaded'
        : `${r.kind === 'opened' ? 'opened from here, tracked: ' : ''}${r.status}${r.reason ? ` (${r.reason.replace(/_/g, ' ')})` : ''}${fresh ? `; ${fresh}` : ''}${r.device ? `, ${r.device.label}${r.device.device ? ` on ${r.device.device}` : ''}` : ''}`;
      li.append(title, url, st);
      if (r.requestedUrl && r.requestedUrl !== r.confirmedUrl && r.kind === 'controlled') {
        const rq = document.createElement('span'); rq.className = 'ref-status'; rq.textContent = `requested, not confirmed: ${r.requestedUrl}`; li.appendChild(rq);
      }
      if (r.kind === 'controlled') {
        const show = document.createElement('button'); show.type = 'button'; show.textContent = 'Show controlled tab';
        show.setAttribute('aria-label', `Show controlled tab ${r.title || r.tabId}`);
        show.disabled = r.status !== 'observed' || S.browserBusy;
        show.addEventListener('click', () => showControlled(r.id));
        li.appendChild(show);
      } else if (r.kind === 'external' && /^https?:\/\//.test(r.url)) {
        const tracking = S.browser && S.browser.tracking && S.browser.tracking.available;
        if (tracking) {
          const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open and track'; open.title = 'Open this page in the paired browser as one tab and track it here';
          open.disabled = !!S.browserOpening[r.id]; open.addEventListener('click', () => openTracked(r));
          li.appendChild(open);
        } else {
          // Said BEFORE the action: this page will not be tracked.
          const why = document.createElement('span'); why.className = 'ref-status'; why.dataset.tracking = 'unavailable';
          why.textContent = `tracking unavailable: ${(S.browser && S.browser.tracking && S.browser.tracking.reason) || 'the paired browser bridge is not connected'}`; li.appendChild(why);
          const a = document.createElement('a'); a.textContent = 'Open in a new tab (not tracked)'; a.href = r.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; li.appendChild(a);
        }
      }
      const hide = document.createElement('button'); hide.type = 'button'; hide.textContent = 'Hide'; hide.title = 'Hide this reference here. The browser tab itself is not closed.';
      hide.addEventListener('click', () => hideReference(r.id));
      li.appendChild(hide);
      const msg = S.browserMsg[r.id];
      if (msg) { const m = document.createElement('span'); m.className = 'ref-msg'; m.dataset.state = msg.state; m.textContent = msg.text; li.appendChild(m); }
      list.appendChild(li);
    }
    renderEmbedDenied();
    const stale = !!(S.browser && S.browser.stale);
    $('browser-note').textContent = stale ? 'The tab list could not be refreshed just now; this is the last known list and may be out of date.' : refs.some(r => r.kind === 'controlled') ? 'Controlled tabs stay where Chrome put them; Show controlled tab brings the existing tab forward on the paired computer.' : '';
    panel.dataset.stale = stale ? '1' : '0';
  }

  async function loadBrowser(epoch) {
    const inc = S.incarnation;
    if (!inc) return;
    const r = await api('browser', { incarnation: inc });
    // A reply that started under an earlier selection must not touch the current view.
    if (epoch !== S.epoch || inc !== S.incarnation) return;
    if (r.status === 200) { S.browser = r.json; renderBrowser(); }
    else if (r.status === 404 || r.status === 422) { S.browser = null; renderBrowser(); }
    // Any other answer (helper or Matrix unreachable) is NOT an empty list: keep what was last known, marked stale.
    else if (S.browser) { S.browser = { ...S.browser, stale: true }; renderBrowser(); }
  }

  // Open one external reference as a tab in the paired browser and track it. One user click, one idempotency key; the
  // page counts as tracked only when Matrix answers that Chrome confirmed the tab.
  async function openTracked(ref) {
    const epoch = S.epoch; const inc = S.incarnation;
    if (!inc || S.browserOpening[ref.id]) return;
    const key = S.browserKeys[ref.id] || (S.browserKeys[ref.id] = `k_${Array.from(crypto.getRandomValues(new Uint8Array(12)), x => x.toString(16).padStart(2, '0')).join('')}`);
    S.browserOpening[ref.id] = true; S.browserMsg[ref.id] = { state: 'working', text: 'Opening in the paired browser…' }; renderBrowser();
    const r = await api('browser-open', { incarnation: inc, url: ref.url, key });
    delete S.browserOpening[ref.id];
    if (epoch !== S.epoch || inc !== S.incarnation) return;
    if (r.status === 200 && r.json && r.json.state === 'tracked') { delete S.browserKeys[ref.id]; S.browserMsg[ref.id] = { state: 'ok', text: 'Opened and tracked.' }; }
    else if (r.status === 200) S.browserMsg[ref.id] = { state: 'unavailable', text: 'Still waiting for the browser to confirm; it is not tracked yet.' };
    else S.browserMsg[ref.id] = { state: 'unavailable', text: (r.json && r.json.error && r.json.error.message) || 'The page could not be opened and tracked.' };
    loadBrowser(epoch);
  }

  async function showControlled(refId) {
    const epoch = S.epoch; const inc = S.incarnation;
    if (!inc || S.browserBusy) return;
    S.browserBusy = true; S.browserMsg = { [refId]: { state: 'working', text: 'Asking the paired browser to show this tab…' } }; renderBrowser();
    // With a placement-capable bridge in the same Chrome profile this puts the page over the companion;
    // otherwise (older bridge, companion not found there) it is the plain "bring the tab forward" action.
    const st = PL ? await PL.refresh() : null;
    if (epoch !== S.epoch || inc !== S.incarnation) return;
    if (st && st.canPlace) {
      S.placeMode = 'browser';
      const rev = await PL.begin();
      if (epoch !== S.epoch || inc !== S.incarnation) return;
      const r = await PL.intent({ revision: rev, incarnation: inc, mode: 'browser', referenceId: refId });
      if (epoch !== S.epoch || inc !== S.incarnation) return;
      if (r.status !== 200) { S.browserBusy = false; S.browserMsg = { [refId]: { state: 'unavailable', text: (r.json && r.json.error && r.json.error.message) || 'The browser window could not be placed.' } }; renderBrowser(); return; }
      const done = await PL.settled(rev);
      if (epoch !== S.epoch || inc !== S.incarnation) return;
      S.browserBusy = false;
      const good = done && done.state === 'browser' && done.result && done.result.ok;
      S.browserMsg = { [refId]: { state: good ? 'ok' : 'unavailable', text: good ? (done.message && /^Placed\./.test(done.message) ? done.message : 'Placed over the companion window.') : ((done && done.message) || 'The browser window could not be placed.') } };
      renderBrowser(); loadBrowser(epoch);
      return;
    }
    const r = await api('browser-focus', { incarnation: inc, referenceId: refId });
    if (epoch !== S.epoch || inc !== S.incarnation) return;
    S.browserBusy = false;
    if (r.status === 200) S.browserMsg = { [refId]: { state: 'ok', text: `Brought forward${r.json.device ? ` on ${r.json.device}` : ''}.` } };
    else S.browserMsg = { [refId]: { state: 'unavailable', text: (r.json && r.json.error && r.json.error.message) || 'The paired browser could not show that tab.' } };
    renderBrowser();
    loadBrowser(epoch);
  }

  async function hideReference(refId) {
    const epoch = S.epoch; const inc = S.incarnation;
    if (!inc) return;
    const r = await api('browser-hide', { incarnation: inc, referenceId: refId });
    if (epoch !== S.epoch || inc !== S.incarnation) return;
    if (r.status === 200) { delete S.browserMsg[refId]; loadBrowser(epoch); }
  }

  // ---- data flow (every async step re-checks its epoch) ---------------------------------------
  async function loadProjection(epoch, { initial = false } = {}) {
    const inc = S.incarnation;
    const r = await api('companion', { incarnation: inc });
    if (epoch !== S.epoch) return false;
    if (r.status !== 200) { failure(r); return false; }
    const prevSelected = S.selected;
    S.data = r.json;
    S.labelReady = true;
    loadBrowser(epoch);
    const tabs = S.data.tabs;
    // An alert-associated file chosen by this deliberate click outranks the remembered tab, the default and any pin
    // (pins themselves are never changed); it applies until the click has finished showing it.
    const forced = S.forceSelect && tabs.some(t => t.id === S.forceSelect) ? S.forceSelect : null;
    let next = forced || (prevSelected && tabs.some(t => t.id === prevSelected) ? prevSelected : null);
    // The shown output failed because it changed or vanished and is no longer this session's tab:
    // say so and wait for the user, instead of silently swapping in a different output.
    const failedAway = !next && ((prevSelected && ['loading', 'stale', 'missing'].includes(S.renderState)) || (!prevSelected && S.holdSelection));
    if (failedAway) {
      S.holdSelection = true;
      S.selected = null;
      S.activation += 1;                       // an in-flight launch for the vanished tab is now obsolete
      if (S.renderState === 'loading') setRender('stale');
      renderAll();
      banner('degraded', 'The output you were viewing changed or is gone, and is no longer tied to this session. Pick another tab or reopen it from Project outputs.', { retry: false });
      return true;
    }
    if (!next) next = S.data.selectedOutputId && tabs.some(t => t.id === S.data.selectedOutputId) ? S.data.selectedOutputId : (tabs[0] ? tabs[0].id : null);
    S.selected = next;
    renderAll();
    const nt = next ? tabs.find(t => t.id === next) : null;
    if (next && (next !== prevSelected || initial || (nt && nt.contentRevision !== S.activeRev))) activate(next, epoch);
    if (!next) { S.activation += 1; }
    return true;
  }

  function failure(r) {
    const code = errCode(r);
    if (r.status === 401 || code === 'unauthenticated' || code === 'expired' || code === 'revoked' || code === 'no_local_session') {
      setState('auth'); banner('auth', code === 'no_local_session' ? 'This window lost its local session. Reload it.' : 'The pairing with Matrix is no longer valid. Re-pair this laptop (matrix-companion pair).', { retry: true, repair: true });
    } else if (r.status === 0 || r.status === 503 || code === 'matrix_unreachable' || code === 'helper_unreachable') {
      setState('offline'); banner('offline', 'Matrix is not reachable from this laptop right now. Your tabs are not lost.', { retry: true });
    } else if (r.status === 409 && code === 'stale_binding') {
      const d = r.json && r.json.discovery;
      if (S.data && d && classifyDiscovery(d).level === 'warn') {
        // Matrix cannot currently see its sessions: keep what is shown and say discovery is degraded.
        setState('degraded'); banner('degraded', 'Matrix cannot reach its session list right now (is tmux running?). Your tabs are kept; previews may fail until it recovers.', { retry: true });
        return;
      }
      setState('offline'); banner('error', 'This session no longer exists (it was closed or recreated). Select it again in Matrix.', { retry: true });
    } else {
      setState('offline'); banner('error', `Matrix refused the request (${code}).`, { retry: true });
    }
    $('empty-state').hidden = true;
  }

  async function refresh(epoch) {
    if (S.refreshing) { S.refreshAgain = true; return; }
    S.refreshing = true;
    try { await loadProjection(epoch); } finally { S.refreshing = false; }
    if (S.refreshAgain && epoch === S.epoch) { S.refreshAgain = false; refresh(epoch); }
  }

  function scheduleRefresh(epoch) {
    clearTimeout(S.refreshTimer);
    S.refreshTimer = setTimeout(() => { if (epoch === S.epoch) refresh(epoch); }, 150);
  }

  async function watchEvents(epoch, inc) {
    if (S.events) { S.events.abort(); S.events = null; }
    const ctl = new AbortController();
    S.events = ctl;
    for (let attempt = 0; epoch === S.epoch && !ctl.signal.aborted; attempt += 1) {
      try {
        const res = await fetch(`/__vc/api/events?incarnation=${encodeURIComponent(inc)}`, { headers: { 'X-VC-Local': '1', Accept: 'text/event-stream' }, credentials: 'same-origin', signal: ctl.signal });
        if (res.status !== 200) throw new Error(`events ${res.status}`);
        const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let at;
          while ((at = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, at); buf = buf.slice(at + 2);
            const ev = /^event: (.*)$/m.exec(block);
            // A queued callback from a superseded selection must do nothing at all.
            if (epoch !== S.epoch || ctl.signal.aborted) return;
            if (ev && /^(change|health|catalog)/.test(ev[1])) scheduleRefresh(epoch);
          }
        }
      } catch (e) { if (ctl.signal.aborted) return; }
      await new Promise(r => setTimeout(r, Math.min(15000, 1000 * (attempt + 1))));
      if (epoch === S.epoch && !ctl.signal.aborted) scheduleRefresh(epoch);
    }
  }

  // ---- focus-window placement ------------------------------------------------------------------
  // A new accepted selection exists only for a DIFFERENT session (or a recreated one). A repeated
  // selection message for the session already shown, a refresh, or a reload of data never places a
  // window; neither does the browser-pages timer.
  function placementSelect(d) {
    if (!PL) return;
    if (d.session !== S.placeSession) {
      S.placeSession = d.session; S.placeInc = null;
      S.placeMode = d.mode === 'documents' ? 'documents' : 'browser';
      S.placeRev = PL.begin();
    } else if (d.mode === 'documents') S.placeMode = 'documents';
  }
  async function placementResolved(epoch) {
    if (!PL || S.placeInc === S.incarnation) return;
    if (S.placeInc !== null) S.placeRev = PL.begin();          // same name, new incarnation: a new selection
    S.placeInc = S.incarnation;
    const inc = S.incarnation; const mode = S.placeMode;
    const rev = await S.placeRev;
    if (epoch !== S.epoch || S.placeInc !== inc || rev === null) return;
    PL.intent({ revision: rev, incarnation: inc, mode });
  }
  function placementDocuments() {
    if (!PL) return;
    S.placeMode = 'documents'; S.placeRev = PL.begin();
    const inc = S.incarnation || S.placeInc;
    if (!inc) return;                                           // sent when the session resolves
    const epoch = S.epoch;
    S.placeRev.then(rev => { if (epoch !== S.epoch || rev === null || (S.incarnation || S.placeInc) !== inc) return; PL.intent({ revision: rev, incarnation: inc, mode: 'documents' }); });
  }

  // A deliberate click on a waiting session whose alert names a controlled tab or a file. `rev` was reserved with
  // the helper BEFORE the session lookup, so a slower older resolution can never overtake it. Everything here
  // re-checks the selection epoch; a refused or stale association falls back to the ordinary placement.
  async function placementAlert(epoch, target) {
    if (!PL) return;
    const inc = S.incarnation;
    if (S.placeInc !== inc) { if (S.placeInc !== null) S.placeRev = PL.begin(); S.placeInc = inc; }
    const fallbackMode = S.placeMode;
    const rev = await S.placeRev;
    if (epoch !== S.epoch || S.placeInc !== inc || rev === null) return;
    if (target && target.kind === 'browser') {
      S.placeMode = 'browser';
      const r = await PL.intent({ revision: rev, incarnation: inc, mode: 'browser', referenceId: target.referenceId });
      if (epoch !== S.epoch) return;
      if (r.status === 200) return;
      S.placeMode = fallbackMode;           // the tab is gone or not placeable here: the normal behaviour, not a guess
    } else if (target && target.kind === 'document') {
      S.placeMode = 'documents';
      PL.intent({ revision: rev, incarnation: inc, mode: 'documents' });
      return;
    }
    PL.intent({ revision: rev, incarnation: inc, mode: S.placeMode });
  }

  // Shows the alert's file: opens it for this session when it was closed or never opened, then selects it.
  async function showAlertDocument(epoch, id) {
    const ok = () => epoch === S.epoch;
    if (!ok()) return;
    const known = S.data && S.data.inventory && S.data.inventory.outputs.some(o => o.id === id);
    if (!known) { S.forceSelect = null; banner('degraded', 'The file this alert was about is no longer available.', { retry: false }); return; }
    if (!tabById(id)) {
      if (!(await presentation('open', id)) || !ok()) { S.forceSelect = null; return; }
      await loadProjection(epoch);
      if (!ok()) return;
    }
    if (tabById(id) && S.selected !== id) select(id, { user: true });
    else if (tabById(id) && S.renderState === 'idle') activate(id, epoch);
    S.forceSelect = null;
    if (!tabById(id)) banner('degraded', 'The file this alert was about is no longer available.', { retry: false });
  }

  // ---- selection ------------------------------------------------------------------------------
  async function onSelection(msg, click = {}) {
    const epoch = ++S.epoch;
    S.activation += 1;
    clearTimeout(S.refreshTimer);
    S.refreshing = false; S.refreshAgain = false;
    if (S.events) { S.events.abort(); S.events = null; }
    // The old preview and tabs go away BEFORE any identity label changes.
    clearPreview();
    strip.textContent = '';
    S.data = null; S.selected = null; S.incarnation = null; S.forgetArmed = null; S.holdSelection = false; S.forceSelect = null;
    S.browser = null; S.browserMsg = {}; S.browserBusy = false; S.browserOpening = {}; S.browserKeys = {}; renderBrowser();
    S.fileBusy = new Set(); S.fileMsg = {}; cancelThumbs(); $('project-gallery').textContent = ''; $('project-list').textContent = '';
    $('project-panel').hidden = true; $('project-outputs').setAttribute('aria-expanded', 'false');
    $('empty-state').hidden = true;
    setRender('idle');
    banner(null);
    setState('loading');
    S.session = String(msg.session || '').slice(0, 256);
    S.project = String(msg.project || '').slice(0, 256);
    S.labelReady = false;
    renderHeading();
    setTimeout(() => { if (epoch === S.epoch && !S.labelReady) { S.labelReady = true; renderHeading(); } }, 250);
    renderActions();
    const r = await api('session', { session: S.session, incarnation: typeof msg.incarnation === 'string' ? msg.incarnation : undefined });
    if (epoch !== S.epoch) return;
    if (r.status !== 200) { failure(r); return; }
    S.incarnation = r.json.incarnation;
    S.session = r.json.session || S.session;
    renderHeading();
    // The pending alert applies only to the click that captured it: the helper's authoritative alert must be the SAME
    // alert (identity) the desktop saw, so an alert raised or replaced while this lookup was in flight is not
    // silently swapped in. Anything else is the ordinary selection.
    const al = r.json.alert;
    const target = click.hint && al && al.alertId === click.hint && !al.state && (al.kind === 'browser' ? al.referenceId : al.kind === 'document' ? al.outputId : null)
      ? { kind: al.kind, referenceId: al.referenceId, outputId: al.outputId } : null;
    if (click.hint) placementAlert(epoch, target); else placementResolved(epoch);
    if (target && target.kind === 'document') S.forceSelect = target.outputId;
    watchEvents(epoch, S.incarnation);
    await loadProjection(epoch, { initial: true });
    if (target && target.kind === 'document') await showAlertDocument(epoch, target.outputId);
  }

  function select(id, { user = false, focus = false } = {}) {
    if (!tabById(id)) return;
    S.holdSelection = false;
    const epoch = S.epoch;
    S.selected = id;
    S.forgetArmed = null;
    renderTabs(); renderActions();
    if (focus) { const el = strip.querySelector('[aria-selected="true"]'); if (el) el.focus(); }
    activate(id, epoch);
    if (user && S.incarnation) api('presentation', { incarnation: S.incarnation, action: 'select', outputId: id });
  }

  // Titles and URLs are only ever set as text, never parsed as markup.
  function showExternalNote(t) {
    $('external-note').hidden = false;
    $('external-title').textContent = t.title;
    $('external-explain').textContent = t.artifact
      ? 'This is a published Claude artifact. It lives on claude.ai behind your sign-in, so it is opened in your browser, not shown here, and Matrix cannot tell whether it displayed.'
      : 'This is a deployed site. It is opened in your browser, not shown here, and Matrix cannot tell whether it displayed.';
  }

  // The app's own response forbids being framed. That policy is kept (the helper already served nothing of the app into
  // the frame); the user gets the existing controlled-browser placement path for the controlled tab on the SAME app
  // address Matrix just validated at launch. Placement happens only on the user's click, never from a refresh.
  const sameApp = (a, b) => { try { const x = new URL(a); const y = new URL(b); const lo = h => ['127.0.0.1', 'localhost', '[::1]'].includes(h); return x.protocol === y.protocol && x.port === y.port && (x.hostname === y.hostname || (lo(x.hostname) && lo(y.hostname))); } catch { return false; } };
  function embedRef() {
    const d = S.embedDenied; if (!d || d.outputId !== S.selected) return null;
    return ((S.browser && S.browser.references) || []).find(r => r.kind === 'controlled' && r.status === 'observed' && sameApp(r.confirmedUrl || '', d.appOrigin)) || null;
  }
  function renderEmbedDenied() {
    const d = S.embedDenied; const btn = $('embed-place');
    if (!d || d.outputId !== S.selected) { btn.hidden = true; return; }
    const ref = embedRef();
    btn.hidden = false; btn.disabled = !ref || S.browserBusy;
    $('embed-msg').textContent = ref ? (S.browserMsg[ref.id] ? S.browserMsg[ref.id].text : '') : 'No controlled browser tab is open on this app yet. Ask Claude to open it in the browser, then use this button.';
  }
  function embedDenied(id, t, appOrigin, epoch) {
    setRender('blocked', 'This app does not allow being shown here');
    clearPreview(); preview.hidden = true;
    S.embedDenied = { outputId: id, appOrigin: String(appOrigin || '') };
    showExternalNote(t);
    $('external-explain').textContent = 'This app forbids being shown inside another page, and Matrix keeps that. Use its controlled browser tab instead.';
    $('external-url').textContent = t.title;
    renderEmbedDenied();
    loadBrowser(epoch);
  }

  async function activate(id, epoch) {
    const token = ++S.activation;
    const live = () => epoch === S.epoch && token === S.activation && S.selected === id;
    const t = tabById(id);
    clearPreview();
    S.ackedFor = null;
    if (!t) return;
    renderActions();
    S.activeRev = t.contentRevision;
    S.embedDenied = null; renderEmbedDenied();
    if (t.variant === 'deployed') {
      // Never framed and never acknowledged as rendered: the site opens in the user's browser.
      setRender('external');
      preview.hidden = true;
      showExternalNote(t);
      $('external-url').textContent = t.externalHost || '';
      const ext = await api('launch', { incarnation: S.incarnation, outputId: id, contentRevision: t.contentRevision });
      if (live() && ext.status === 200 && ext.json.mode === 'external') { t.externalUrl = ext.json.url; $('external-url').textContent = ext.json.url; }
      return;
    }
    if (t.availability && t.availability.state !== 'available' && t.kind === 'web') {
      setRender('offline', `App not running${t.availability.reason ? ` (${t.availability.reason})` : ''}`);
      return;
    }
    setRender('loading');
    const r = await api('launch', { incarnation: S.incarnation, outputId: id, contentRevision: t.contentRevision });
    if (!live()) return;
    if (r.status !== 200) {
      const code = errCode(r);
      if (r.status === 410 || code === 'missing' || code === 'output_gone') setRender('missing', 'File missing');
      else if (code === 'stale_revision') { setRender('stale'); scheduleRefresh(epoch); }
      else if (code === 'stale_binding') setRender('error', 'Session not reachable');
      else if (r.status === 409) setRender('offline', (r.json.error && r.json.error.message) || 'Unavailable');
      else if (r.status === 401 || code === 'unauthenticated') { failure(r); setRender('error'); }
      else if (r.status === 0 || r.status === 503) { failure(r); setRender('error'); }
      else setRender('error', (r.json.error && r.json.error.message) || 'Could not load');
      return;
    }
    if (r.json.mode === 'external') {
      setRender('external'); preview.hidden = true; showExternalNote(t); $('external-url').textContent = r.json.url || t.title;
      t.externalUrl = r.json.url;
      return;
    }
    preview.dataset.outputId = id;
    const onLoad = async () => {
      preview.removeEventListener('load', onLoad);
      if (!live()) return;
      committedUrl = `${r.json.origin}${r.json.entry}`;
      // `load` also fires for relay errors and undecodable documents: ask the helper, which saw the
      // navigation response and the wrapper's own report, what really happened.
      let state = 'none'; let o = null;
      for (let i = 0; i < 40 && live(); i += 1) {
        o = await api(`outcome?output=${encodeURIComponent(id)}`);
        if (!live()) return;
        state = o.status === 200 ? o.json.state : 'none';
        if (state === 'ok' || state === 'error' || state === 'unsupported' || state === 'embed_denied') break;
        await new Promise(res => setTimeout(res, 150));
      }
      if (!live()) return;
      if (state === 'ok') { setRender('rendered'); acknowledge(id, 'rendered', epoch, token); }
      else if (state === 'embed_denied') embedDenied(id, t, o.json.appOrigin, epoch);
      else if (state === 'error') setRender('error', 'Could not display this output');
      else setRender('unknown', 'Could not confirm it displayed');
    };
    preview.addEventListener('load', onLoad);
    let appOrigin = null;
    try { appOrigin = new URL(r.json.launchUrl).origin; } catch { /* no usable launch url: static policy */ }
    setFramePolicy(r.json.mode === 'runtime' && !!appOrigin, appOrigin);
    preview.src = r.json.launchUrl;
  }

  async function acknowledge(id, ack, epoch, token) {
    if (S.ackedFor === `${id}:${ack}`) return;
    S.ackedFor = `${id}:${ack}`;
    // Start from the newest catalog revision, so an acknowledgement is not refused as stale merely
    // because an earlier acknowledgement moved the revision while its refresh was still in flight.
    if (ack === 'rendered') {
      await loadProjection(epoch);
      if (epoch !== S.epoch || (token !== undefined && token !== S.activation) || S.selected !== id) return;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rev = S.data ? S.data.revision : null;
      if (!Number.isInteger(rev)) return;
      const r = await api('view', { incarnation: S.incarnation, outputId: id, acknowledgement: ack, expectedRevision: rev });
      if (epoch !== S.epoch || (token !== undefined && token !== S.activation)) return;
      if (r.status === 409 && errCode(r) === 'stale_revision') { await loadProjection(epoch); if (epoch !== S.epoch) return; continue; }
      return;
    }
  }

  // ---- mutations ------------------------------------------------------------------------------
  async function mutate(route, extra) {
    const epoch = S.epoch;
    const t = tabById(S.selected);
    if (!t) return;
    // Always act on the newest catalog: an action decided against a stale view must not overwrite
    // what changed meanwhile. (A conflict that still slips through is refetched and retried below.)
    if (!(await loadProjection(epoch)) || epoch !== S.epoch || !tabById(t.id)) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const r = await api(route, { incarnation: S.incarnation, outputId: t.id, expectedRevision: S.data.revision, ...extra });
      if (epoch !== S.epoch) return;
      if (r.status === 409 && ['stale_revision'].includes(errCode(r))) { if (!(await loadProjection(epoch))) return; continue; }
      if (r.status !== 200) { banner('error', `Matrix refused that (${errCode(r)}).`, { retry: false }); return; }
      await loadProjection(epoch);
      return;
    }
  }

  async function presentation(action, outputId) {
    const epoch = S.epoch;
    const r = await api('presentation', { incarnation: S.incarnation, action, outputId });
    if (epoch !== S.epoch) return false;
    if (r.status !== 200) { failure(r); return false; }
    return true;
  }

  async function closeTab(id) {
    const epoch = S.epoch;
    const tabs = S.data.tabs;
    const idx = tabs.findIndex(t => t.id === id);
    if (id === S.selected) { const neighbor = tabs[idx + 1] || tabs[idx - 1]; S.selected = neighbor ? neighbor.id : null; }
    if (await presentation('close', id)) { await loadProjection(epoch, { initial: false }); if (epoch === S.epoch && S.selected && tabById(S.selected)) { if (S.renderState === 'idle' || id) activate(S.selected, epoch); } }
  }

  async function openShared(id) {
    const epoch = S.epoch;
    if (await presentation('open', id)) {
      S.selected = id; S.holdSelection = false;
      // loadProjection may already have launched the newly selected output; launching it a second
      // time would revoke the first launch ticket and leave the frame with a 410.
      const before = S.activation;
      await loadProjection(epoch);
      if (epoch === S.epoch && S.activation === before) activate(id, epoch);
    }
  }

  // ---- wiring ---------------------------------------------------------------------------------
  strip.addEventListener('keydown', ev => {
    const tabs = [...strip.querySelectorAll('[role="tab"]')];
    const cur = tabs.indexOf(document.activeElement);
    if (cur === -1) return;
    let to = null;
    if (ev.key === 'ArrowRight') to = Math.min(tabs.length - 1, cur + 1);
    else if (ev.key === 'ArrowLeft') to = Math.max(0, cur - 1);
    else if (ev.key === 'Home') to = 0;
    else if (ev.key === 'End') to = tabs.length - 1;
    else if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(tabs[cur].dataset.outputId, { user: true, focus: true }); return; }
    else if (ev.key === 'Delete') { ev.preventDefault(); closeTab(tabs[cur].dataset.outputId); return; }
    if (to === null) return;
    ev.preventDefault();
    tabs.forEach((t, i) => { t.tabIndex = i === to ? 0 : -1; });
    tabs[to].focus();
  });
  window.addEventListener('resize', updateOverflow);
  $('overflow').addEventListener('click', () => { const m = $('overflow-menu'); m.hidden = !m.hidden; $('overflow').setAttribute('aria-expanded', m.hidden ? 'false' : 'true'); if (!m.hidden) { const first = m.querySelector('button'); if (first) first.focus(); } });
  $('overflow-menu').addEventListener('keydown', ev => { if (ev.key === 'Escape') { $('overflow-menu').hidden = true; $('overflow').focus(); } });
  $('pin-session').addEventListener('click', () => mutate('pin', { scope: 'session' }));
  $('pin-project').addEventListener('click', () => mutate('pin', { scope: 'project' }));
  $('unpin').addEventListener('click', () => { const t = tabById(S.selected); if (t && t.pinned) mutate('unpin', { scope: t.pinned }); });
  $('forget').addEventListener('click', () => {
    if (S.forgetArmed !== S.selected) { S.forgetArmed = S.selected; renderActions(); setTimeout(() => { S.forgetArmed = null; renderActions(); }, 5000); return; }
    S.forgetArmed = null;
    mutate('forget', {});
  });
  $('reopen').addEventListener('click', async () => { const epoch = S.epoch; if (await presentation('reopen-all')) { S.selected = null; S.holdSelection = false; await loadProjection(epoch, { initial: true }); } });
  $('project-outputs').addEventListener('click', () => { const p = $('project-panel'); p.hidden = !p.hidden; $('project-outputs').setAttribute('aria-expanded', p.hidden ? 'false' : 'true'); });
  $('full-size').addEventListener('click', () => { const on = root.dataset.fullsize === '1'; root.dataset.fullsize = on ? '0' : '1'; $('full-size').textContent = on ? 'Full size' : 'Exit full size'; });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && root.dataset.fullsize === '1') { root.dataset.fullsize = '0'; $('full-size').textContent = 'Full size'; } });
  $('embed-place').addEventListener('click', () => { const r = embedRef(); if (r) showControlled(r.id).then(renderEmbedDenied); });
  $('open-external').addEventListener('click', () => {
    const t = tabById(S.selected);
    if (!t) return;
    const url = t.externalUrl;
    if (!url || !/^https?:\/\//.test(url)) return;
    window.open(url, '_blank', 'noopener,noreferrer');
    // The user chose to leave: that is a launch, not a claim that the site rendered.
    acknowledge(t.id, 'external_launch', S.epoch, S.activation);
  });
  $('banner').addEventListener('click', ev => {
    const a = ev.target && ev.target.dataset && ev.target.dataset.action;
    if (a === 'retry') { if (S.incarnation) { setState('loading'); refresh(S.epoch); } else if (S.session) onSelection({ session: S.session, project: S.project }); }
    if (a === 'repair') banner('auth', 'On the laptop run: matrix-companion pair --endpoint <Matrix address> --code <new pairing code> --config <your helper config>, then restart the helper.', { retry: true, repair: false });
  });

  // ---- handshake ------------------------------------------------------------------------------
  window.addEventListener('message', ev => {
    const d = ev.data;
    if (!window.opener || ev.source !== window.opener) return;
    // A reloaded desktop asks the already-open window to re-introduce itself (same nonce): no reload.
    if (d && typeof d === 'object' && d.type === 'vc-hello' && (S.desktopOrigin === null || ev.origin === S.desktopOrigin) && /^https?:\/\//.test(ev.origin)) {
      try { window.opener.postMessage({ type: 'vc-shell-ready', nonce, seq: S.seq }, ev.origin); } catch { /* opener gone */ }
      return;
    }
    if (!d || typeof d !== 'object' || (d.type !== 'vc-select' && d.type !== 'vc-documents') || d.nonce !== nonce) return;
    if (S.desktopOrigin !== null && ev.origin !== S.desktopOrigin) return;
    if (!Number.isSafeInteger(d.seq) || d.seq <= S.seq) return;
    if (d.type === 'vc-select' && (typeof d.session !== 'string' || !d.session || d.session.length > 256)) return;
    if (S.desktopOrigin === null) { if (!/^https?:\/\//.test(ev.origin)) return; S.desktopOrigin = ev.origin; }
    S.seq = d.seq;
    window.__vcLastSelectionSeq = d.seq;
    // A user gesture carries a one-time token. Handshake resends, catalog refreshes and replays carry none (or a used
    // one) and so never re-apply an alert or reset what the user has since chosen by hand.
    const gesture = d.type === 'vc-select' && typeof d.gesture === 'string' && GESTURE.test(d.gesture) && !S.seenGestures.has(d.gesture);
    if (gesture) { S.seenGestures.add(d.gesture); if (S.seenGestures.size > 64) S.seenGestures.delete(S.seenGestures.values().next().value); }
    const hint = gesture && typeof d.alertId === 'string' && ALERT_ID.test(d.alertId) ? d.alertId : null;
    try { window.opener.postMessage({ type: 'vc-applied', nonce, seq: d.seq }, S.desktopOrigin); } catch { /* opener gone */ }
    if (d.type === 'vc-documents') { placementDocuments(); return; }
    if (!gesture && d.session === S.session && S.incarnation && S.data) return;       // the same selection again: nothing to redo
    const sameSession = d.session === S.placeSession;
    placementSelect(d);
    if (hint && sameSession && PL) S.placeRev = PL.begin();                            // same session, new deliberate click: reserve now
    onSelection(d, { hint });
  });

  function announce() {
    if (!window.opener) { setState('empty'); banner('error', 'Open this window from Matrix: select a session in the desktop.', { retry: false }); return; }
    let n = 0;
    const tick = () => {
      if (S.seq >= 0 || n > 60) return;
      n += 1;
      try { window.opener.postMessage({ type: 'vc-shell-ready', nonce }, '*'); } catch { /* opener gone */ }
      setTimeout(tick, n < 10 ? 300 : 1000);
    };
    tick();
  }
  // A quiet safety net beside the event stream: reconnects, health changes and expiry still surface.
  setInterval(() => { if (S.incarnation && !document.hidden) refresh(S.epoch); }, 10000);
  setInterval(() => { if (S.incarnation && !document.hidden && !S.browserBusy) loadBrowser(S.epoch); }, 3000);
  // Returning to the shell refreshes immediately instead of waiting for the next tick.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.incarnation) { loadBrowser(S.epoch); refresh(S.epoch); } });
  setRender('idle');
  announce();
})();
