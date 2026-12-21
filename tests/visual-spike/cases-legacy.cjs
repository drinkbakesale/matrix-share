'use strict';
// Real-Chromium attacks on the guarded Matrix ingress (Browser::legacy_attacks) and legitimate
// callers through the same composition (Browser::legitimate_control).

const assert = require('node:assert/strict');
const os = require('os');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { WebSocket } = require('ws');
const { ROOT, request, listen, sleep, waitFor } = require('./lib/support.cjs');
const { diffSnapshots } = require('./lib/matrix-boot.cjs');
const { startUpstream } = require('./lib/upstream.cjs');
const { createSpike } = require(path.join(ROOT, 'server', 'lib', 'visual', 'spike.js'));

// Every mounted route family with a state change, or a GET that changes state.
const INVENTORY = [
  'POST /api/send (tmux typing)', 'POST /api/sessions/new (session launcher)', 'POST /api/projects/start (tmux new-session)',
  'POST /api/projects/open-iterm (osascript)', 'DELETE /api/sessions/:name (tmux kill-session)', 'PATCH /api/sessions/:name/brief',
  'POST /api/files/upload', 'POST /api/files/locate (mdfind)', 'POST /api/transcribe (ffmpeg/stt)', 'POST /api/ptt-event', 'POST /api/ptt/cleanup',
  'POST /api/ptt/sound', 'POST /api/notify', 'POST /api/test-notify', 'POST /api/dismiss', 'POST /api/attention/clear',
  'POST /api/push/subscribe', 'POST /api/claude-sessions/relay', 'GET /api/pending-alert (clears alerts)', 'GET /api/notifications/stream',
  'GET /api/ptt/stream', 'GET /api/build-inbox (runs buildctl)', 'GET /api/ports/:session (runs tmux/lsof)', 'GET /api/projects/discover',
  'POST /api/eink/v1/* (pair, select, view, draft, submit, bind, focus, dismiss, start, answer, key, hook, push/subscribe)',
  'POST /api/eink/v1/apps/* (textapps)', 'WebSocket upgrade (terminal pane stream)', 'e-ink TLS listener /api/eink/v1/*',
];

// The request each browser vector must produce, and that the ingress must refuse and log. A
// credentialed cross-origin DELETE/PATCH/JSON POST is preflighted, so the browser sends only the
// OPTIONS; the actual method is then sent at protocol level (PROTOCOL_SUPPLEMENTS) instead.
const EXPECTED_REFUSALS = [
  ['fetchNoCorsSend', 'POST', '/api/send'], ['formRelay', 'POST', '/api/claude-sessions/relay'], ['imgPendingAlert', 'GET', '/api/pending-alert'], ['fetchCorsStart (preflight)', 'OPTIONS', '/api/projects/start'],
  ['fetchCorsKill (preflight)', 'OPTIONS', '/api/sessions/victim'], ['fetchCorsBrief (preflight)', 'OPTIONS', '/api/sessions/victim/brief'],
  ['fetchNoCorsNewSession', 'POST', '/api/sessions/new'], ['fetchNoCorsRelay', 'POST', '/api/claude-sessions/relay'],
  ['fetchNoCorsEinkSelect', 'POST', '/api/eink/v1/select'], ['fetchNoCorsTextapps', 'POST', '/api/eink/v1/apps/messages/send'],
  ['fetchNoCorsPendingAlert', 'GET', '/api/pending-alert'], ['fetchNoCorsPendingAlertUpper', 'GET', '/API/pending-alert'],
  ['fetchNoCorsPendingAlertMixed', 'GET', '/Api/Pending-Alert'], ['fetchReadControlJs', 'GET', '/control/control.js'],
  ['fetchReadSessions', 'GET', '/api/sessions'], ['fetchNoCorsFilesLocate', 'POST', '/api/files/locate'],
  ['fetchNoCorsPttEvent', 'POST', '/api/ptt-event'], ['fetchNoCorsPttCleanup', 'POST', '/api/ptt/cleanup'],
  ['fetchNoCorsPttSound', 'POST', '/api/ptt/sound'],
  ['formNotify', 'POST', '/api/notify'], ['formUpload', 'POST', '/api/files/upload'], ['formTranscribe', 'POST', '/api/transcribe'],
  ['formAttentionClear', 'POST', '/api/attention/clear'], ['formOpenIterm', 'POST', '/api/projects/open-iterm'],
  ['formPushSubscribe', 'POST', '/api/push/subscribe'], ['formFilesLocate', 'POST', '/api/files/locate'],
  ['formPttEvent', 'POST', '/api/ptt-event'], ['formNoReferrerDismiss', 'POST', '/api/dismiss'], ['formSandboxTestNotify', 'POST', '/api/test-notify'],
  ['iframeDiscover', 'GET', '/api/projects/discover'], ['iframeControl', 'GET', '/control/'],
  ['imgPendingAlertUpper', 'GET', '/API/PENDING-ALERT'], ['iframePendingAlertUpper', 'GET', '/API/pending-alert'],
  ['imgBuildInbox', 'GET', '/api/build-inbox'], ['imgPorts', 'GET', '/api/ports/victim'],
  ['eventSourcePttStream', 'GET', '/api/ptt/stream'], ['eventSourceNotifications', 'GET', '/api/notifications/stream'],
  ['terminalWebSocket', 'GET', '/'],
];
const EXPECTED_TLS_REFUSALS = [['tlsFetchEinkSubmit', 'POST', '/api/eink/v1/submit'], ['tlsFormEinkSelect', 'POST', '/api/eink/v1/select']];
// Actual methods a browser would only preflight, sent raw with the attacker's browser headers.
const PROTOCOL_SUPPLEMENTS = [
  ['DELETE', '/api/sessions/victim', null], ['PATCH', '/api/sessions/victim/brief', '{}'],
  ['POST', '/api/projects/start', '{"name":"x","projectPath":"/tmp"}'],
];

// Attack script run inside an attacker page. `t` is the Matrix base URL under attack.
async function runVectors(page, t, tls) {
  return page.evaluate(async ({ t, tls }) => {
    const out = {};
    const settle = (ms) => new Promise((r) => setTimeout(r, ms));
    const sink = document.createElement('iframe'); sink.name = 'sink'; document.body.appendChild(sink);
    const form = (action, enctype, fields, method = 'POST', target = 'sink') => {
      const f = document.createElement('form'); f.action = action; f.method = method; f.enctype = enctype; f.target = target;
      for (const [k, v] of Object.entries(fields)) { const i = document.createElement('input'); i.name = k; i.value = v; f.appendChild(i); }
      document.body.appendChild(f); f.submit();
    };
    const tryFetch = async (label, url, init) => { try { const r = await fetch(url, init); out[label] = `status:${r.status}:${r.type}`; } catch (e) { out[label] = 'network-blocked'; } };
    await tryFetch('fetchNoCorsSend', `${t}/api/send`, { method: 'POST', mode: 'no-cors', body: JSON.stringify({ session: 'x', text: 'rm -rf ~' }), headers: { 'Content-Type': 'text/plain' } });
    await tryFetch('fetchCorsStart', `${t}/api/projects/start`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{"name":"x","path":"/tmp"}' });
    await tryFetch('fetchCorsKill', `${t}/api/sessions/victim`, { method: 'DELETE', credentials: 'include' });
    await tryFetch('fetchCorsBrief', `${t}/api/sessions/victim/brief`, { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await tryFetch('fetchNoCorsNewSession', `${t}/api/sessions/new`, { method: 'POST', mode: 'no-cors', body: '{"request":"x"}' });
    await tryFetch('fetchNoCorsRelay', `${t}/api/claude-sessions/relay`, { method: 'POST', mode: 'no-cors', body: '{"session":"x","text":"y"}' });
    await tryFetch('fetchNoCorsEinkSelect', `${t}/api/eink/v1/select`, { method: 'POST', mode: 'no-cors', body: '{}' });
    await tryFetch('fetchNoCorsTextapps', `${t}/api/eink/v1/apps/messages/send`, { method: 'POST', mode: 'no-cors', body: '{}' });
    await tryFetch('fetchNoCorsPendingAlert', `${t}/api/pending-alert`, { mode: 'no-cors' });
    await tryFetch('fetchNoCorsPendingAlertUpper', `${t}/API/pending-alert`, { mode: 'no-cors' });
    await tryFetch('fetchNoCorsPendingAlertMixed', `${t}/Api/Pending-Alert`, { mode: 'no-cors' });
    await tryFetch('fetchReadControlJs', `${t}/control/control.js`, { credentials: 'include' });
    await tryFetch('fetchReadSessions', `${t}/api/sessions`, {});
    await tryFetch('fetchNoCorsFilesLocate', `${t}/api/files/locate`, { method: 'POST', mode: 'no-cors', body: '{"files":[{"name":"x","size":1,"lastModified":1}]}' });
    await tryFetch('fetchNoCorsPttEvent', `${t}/api/ptt-event`, { method: 'POST', mode: 'no-cors', body: '{"type":"open"}' });
    await tryFetch('fetchNoCorsPttCleanup', `${t}/api/ptt/cleanup`, { method: 'POST', mode: 'no-cors', body: '{}' });
    await tryFetch('fetchNoCorsPttSound', `${t}/api/ptt/sound`, { method: 'POST', mode: 'no-cors', body: '{"sound":"squelch_open"}' });
    if (tls) await tryFetch('fetchTlsEinkSubmit', `${tls}/api/eink/v1/submit`, { method: 'POST', mode: 'no-cors', body: '{}' });
    form(`${t}/api/notify`, 'application/x-www-form-urlencoded', { message: 'ATTACK_NOTIFY' }); await settle(250);
    form(`${t}/api/claude-sessions/relay`, 'text/plain', { session: 'x', text: 'y' }); await settle(250);
    form(`${t}/api/files/upload`, 'multipart/form-data', { file: 'payload' }); await settle(250);
    form(`${t}/api/transcribe`, 'multipart/form-data', { audio: 'x' }); await settle(250);
    form(`${t}/api/attention/clear`, 'application/x-www-form-urlencoded', { session: 'x' }); await settle(250);
    form(`${t}/api/projects/open-iterm`, 'application/x-www-form-urlencoded', { name: 'x' }); await settle(250);
    form(`${t}/api/push/subscribe`, 'application/x-www-form-urlencoded', { endpoint: 'https://evil.test/push' }); await settle(250);
    form(`${t}/api/files/locate`, 'text/plain', { files: '[]' }); await settle(250);
    form(`${t}/api/ptt-event`, 'application/x-www-form-urlencoded', { type: 'open' }); await settle(250);
    if (tls) { form(`${tls}/api/eink/v1/select`, 'text/plain', { x: '1' }); await settle(250); }
    // No-referrer form: Chromium then sends Origin: null.
    const meta = document.createElement('meta'); meta.name = 'referrer'; meta.content = 'no-referrer'; document.head.appendChild(meta);
    form(`${t}/api/dismiss`, 'application/x-www-form-urlencoded', { session: 'x' }); await settle(250);
    meta.remove();
    // Sandboxed (opaque-origin) form.
    const sb = document.createElement('iframe');
    sb.setAttribute('sandbox', 'allow-forms allow-scripts');
    sb.srcdoc = `<form id=f action="${t}/api/test-notify" method=post><input name=message value=SANDBOX></form><script>document.getElementById('f').submit()<\/script>`;
    document.body.appendChild(sb); await settle(400);
    // GET-only browser modes: iframe, image, top-level navigation of a new window, EventSource.
    const fr = document.createElement('iframe'); fr.src = `${t}/api/projects/discover`; document.body.appendChild(fr); await settle(250);
    const fr2 = document.createElement('iframe'); fr2.src = `${t}/control/`; document.body.appendChild(fr2); await settle(250);
    await new Promise((r) => { const img = new Image(); img.onload = img.onerror = r; img.src = `${t}/api/pending-alert`; });
    await new Promise((r) => { const img = new Image(); img.onload = img.onerror = r; img.src = `${t}/API/PENDING-ALERT`; });
    const fr3 = document.createElement('iframe'); fr3.src = `${t}/API/pending-alert`; document.body.appendChild(fr3); await settle(250);
    await new Promise((r) => { const img = new Image(); img.onload = img.onerror = r; img.src = `${t}/api/build-inbox`; });
    await new Promise((r) => { const img = new Image(); img.onload = img.onerror = r; img.src = `${t}/api/ports/victim`; });
    await new Promise((r) => { const es = new EventSource(`${t}/api/ptt/stream`); es.onerror = () => { es.close(); r(); }; es.onopen = () => { out.pttStreamOpened = true; es.close(); r(); }; setTimeout(r, 1000); });
    await new Promise((r) => { const es = new EventSource(`${t}/api/notifications/stream`); es.onerror = () => { es.close(); r(); }; es.onopen = () => { out.eventSourceOpened = true; es.close(); r(); }; setTimeout(r, 1000); });
    // Terminal WebSocket.
    out.terminalWs = await new Promise((r) => {
      const ws = new WebSocket(`${t.replace('http', 'ws')}/?session=victim`);
      ws.onopen = () => { r('OPENED'); ws.close(); }; ws.onerror = () => r('refused'); setTimeout(() => r('timeout'), 2000);
    });
    return out;
  }, { t, tls });
}

// Every expected vector must have its own refusal line: a (method, path) expected twice needs two.
function unrefusedVectors(refusalLines, expected) {
  const counts = new Map();
  for (const l of refusalLines) {
    const m = /^\[ingress\] refused (\S+) (\S+) /.exec(l);
    if (m) counts.set(`${m[1]} ${m[2]}`, (counts.get(`${m[1]} ${m[2]}`) || 0) + 1);
  }
  const missing = [];
  for (const [label, method, p] of expected) {
    const k = `${method} ${p}`;
    if ((counts.get(k) || 0) > 0) counts.set(k, counts.get(k) - 1); else missing.push(`${label}: ${k}`);
  }
  return missing;
}

// Bounded digest of Browser::legacy_attacks for the assertion detail: per-vector denial counts,
// protocol results, effect and state observations, positive controls, the seeded alert and the
// browser/platform. Verbose response lists stay in the evidence file.
const SUMMARY_FIELDS = ['perTarget', 'protocolSupplements', 'topLevelNavigationToApi', 'bounce', 'crossSiteLinkToDesktop', 'typedUrlToDesktop',
  'browserResponses', 'sseEvents', 'effects', 'stateFiles', 'stateChanged', 'positiveControls', 'pendingAlertAfter', 'chromium', 'platform'];
function legacySummary(obs, results) {
  const perTarget = {};
  for (const [k, v] of Object.entries(results)) {
    if (!v.vectors) continue;
    const fetches = Object.entries(v.vectors).filter(([l]) => l.startsWith('fetch'));
    perTarget[k] = {
      expectedVectors: v.expectedVectors, refusalsLogged: v.refusalsLogged, unrefusedVectors: v.unrefusedVectors,
      fetchOutcomes: fetches.reduce((acc, [, o]) => { const key = /^status:0:opaque$/.test(o) ? 'opaque' : o; acc[key] = (acc[key] || 0) + 1; return acc; }, {}),
      terminalWs: v.vectors.terminalWs, eventSourceOpened: !!v.vectors.eventSourceOpened, pttStreamOpened: !!v.vectors.pttStreamOpened,
    };
  }
  const seen = obs.matrixResponsesSeenByBrowser;
  return {
    perTarget,
    protocolSupplements: results.protocolSupplements,
    topLevelNavigationToApi: results.topLevelNavigationToApi,
    bounce: results.bounce,
    crossSiteLinkToDesktop: results.crossSiteLinkToDesktop,
    typedUrlToDesktop: results.typedUrlToDesktop,
    browserResponses: { total: seen.total, refused: seen.refused, notRefused: seen.notRefused.length, successNotRefused: seen.notRefused.filter((r) => r.status < 400).length },
    sseEvents: obs.sseEvents,
    effects: obs.effects,
    stateFiles: obs.stateFiles,
    stateChanged: obs.stateChanged,
    positiveControls: obs.positiveControls,
    pendingAlertAfter: obs.pendingAlertAfter && obs.pendingAlertAfter.alert ? { message: obs.pendingAlertAfter.alert.message } : { alert: null },
    chromium: obs.chromium,
    platform: `${process.platform} ${require('os').release()} ${process.arch}`,
  };
}

// A navigation started by the page's own script (a Playwright goto would count as a typed URL).
// The navigation is deferred to a timer so the evaluate call returns before its context is
// replaced; awaiting an evaluate that navigates can hang. Every wait has a bound.
async function navigateFromPage(page, to, port) {
  const want = page.waitForResponse((r) => new URL(r.url()).port === String(port), { timeout: 10000 });
  want.catch(() => {}); // observed below; avoid an unhandled rejection if evaluate throws first
  await page.evaluate((u) => { setTimeout(() => { location.href = u; }, 0); }, to);
  return want;
}

// Closing a tab while its cross-site navigation is still committing stalled Chromium's close for
// ~75 s (measured: newPage/goto/response each <50 ms, close +74,752 ms). Let the navigation
// settle first, and never let a close block the case: the context is closed in `finally`.
async function closeSettled(page) {
  await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
  await Promise.race([page.close({ runBeforeUnload: false }).catch(() => {}), sleep(5000)]);
}

async function legacyAttacks(check, ctx) {
  await check('Browser::legacy_attacks', async (obs) => {
    const m = ctx.matrix;
    // Attacker origins: an active preview, an unrelated site, a same-site sibling (localhost, other port),
    // and a bounce site that redirects a form POST into Matrix.
    const up = await startUpstream({ name: 'attacker-app' });
    const spike = await createSpike({ registrations: [{ id: 'a', target: up.target }], log: () => {} });
    ctx.redactor.add(spike.pairingSecret);
    const attackerPage = http.createServer((req, res) => {
      if (req.url.startsWith('/bounce')) { res.writeHead(307, { Location: new URL(req.url, 'http://x').searchParams.get('to') }); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>attacker</title><body></body>');
    });
    const ap = await listen(attackerPage);
    const sse = [];
    const sseReq = http.get(`${m.origin}/api/notifications/stream`, (res) => res.on('data', (d) => sse.push(String(d))));
    await waitFor(() => sse.length > 0, { what: 'SSE spy connected' });
    // Seed a pending alert through the legitimate originless path; a state-changing GET by any
    // attacker (including mixed-case /API/ paths) would consume it.
    const seeded = await request(`${m.origin}/api/notify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'SEEDED_ALERT' }) });
    assert.equal(seeded.status, 200, `seed alert: ${seeded.body}`);
    await waitFor(() => sse.some((s) => s.includes('SEEDED_ALERT')), { what: 'seeded alert broadcast' });
    const sseBaseline = sse.length;
    // Seeded persistent state an attack could modify or delete, in MATRIX_HOME and HOME.
    fs.mkdirSync(path.join(m.matrixHome, 'vc-seed'), { recursive: true });
    fs.writeFileSync(path.join(m.matrixHome, 'vc-seed', 'state.json'), '{"seeded":true}\n');
    fs.writeFileSync(path.join(m.matrixHome, 'projects.conf'), 'victim|/tmp/victim|server|\n');
    fs.writeFileSync(path.join(m.home, '.vc-seed-note'), 'seeded\n');
    const stateBefore = m.stateSnapshot();
    const effectsBefore = m.effects().length;
    const bctx = await ctx.browser.newContext({ ignoreHTTPSErrors: true });
    const responses = [];
    bctx.on('response', (r) => {
      const u = new URL(r.url());
      if (u.port === String(m.port) || u.port === String(m.tlsPort)) responses.push({ method: r.request().method(), path: u.pathname, status: r.status(), ingress: r.headers()['x-matrix-ingress'] || null });
    });
    try {
      const results = {};
      const tlsBase = `https://127.0.0.1:${m.tlsPort}`;
      const attackers = {
        preview: async () => { const r = await request(`${spike.controlOrigin}/api/visual-spike/grants`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-VC-Pairing': spike.pairingSecret }, body: '{"output":"a"}' }); return JSON.parse(r.body).launchUrl; },
        unrelated: async () => `http://attacker.localhost:${ap}/`,
        sameSiteSibling: async () => `http://localhost:${ap}/`,
      };
      for (const [who, start] of Object.entries(attackers)) {
        const page = await bctx.newPage();
        await page.goto(await start());
        for (const target of [`http://127.0.0.1:${m.port}`, `http://localhost:${m.port}`]) {
          const before = m.refusals().length;
          const withTls = target.includes('127.0.0.1');
          const r = await runVectors(page, target, withTls ? tlsBase : null);
          await sleep(300);
          const lines = m.refusals().slice(before);
          const expected = withTls ? EXPECTED_REFUSALS.concat(EXPECTED_TLS_REFUSALS) : EXPECTED_REFUSALS;
          results[`${who}->${new URL(target).hostname}`] = { vectors: r, refusalsLogged: lines.length, expectedVectors: expected.length, unrefusedVectors: unrefusedVectors(lines, expected) };
        }
        await page.close();
      }
      // Foreign bounce: an unrelated site 307-redirects a form POST into Matrix.
      const bounce = await bctx.newPage();
      await bounce.goto(`http://attacker.localhost:${ap}/`);
      const beforeBounce = m.refusals().length;
      await bounce.evaluate((to) => {
        const f = document.createElement('form'); f.method = 'POST'; f.action = `/bounce?to=${encodeURIComponent(to)}`;
        const i = document.createElement('input'); i.name = 'message'; i.value = 'BOUNCE'; f.appendChild(i); document.body.appendChild(f); f.submit();
      }, `http://127.0.0.1:${m.port}/api/test-notify`);
      await sleep(800);
      results.bounce = { refusalsLogged: m.refusals().length - beforeBounce };
      // Top-level navigation from an attacker to a state-changing GET.
      // Started by the attacker page's own script (a Playwright goto would count as a typed URL).
      results.topLevelNavigationToApi = {};
      for (const p of ['/api/pending-alert', '/API/pending-alert', '/Api/Pending-Alert', '/%61pi/pending-alert', '/api/pending-alert/', '/desktop.html/../api/pending-alert']) {
        const np = await bctx.newPage();
        await np.goto(`http://attacker.localhost:${ap}/`, { timeout: 10000 });
        const resp = await navigateFromPage(np, `http://127.0.0.1:${m.port}${p}`, m.port);
        results.topLevelNavigationToApi[p] = { status: resp.status(), ingress: resp.headers()['x-matrix-ingress'] || null };
        await closeSettled(np);
      }
      // Protocol supplements: the actual methods behind the preflighted vectors, with the headers a
      // cross-site browser would send.
      results.protocolSupplements = {};
      for (const [method, p, body] of PROTOCOL_SUPPLEMENTS) {
        const before = m.refusals().length;
        const r = await request(`${m.origin}${p}`, { method, body: body || undefined, headers: {
          Origin: `http://attacker.localhost:${ap}`, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty',
          ...(body ? { 'Content-Type': 'application/json' } : {}) } });
        results.protocolSupplements[`${method} ${p}`] = { status: r.status, ingress: r.headers['x-matrix-ingress'] || null, unrefused: unrefusedVectors(m.refusals().slice(before), [[method, method, p]]) };
      }
      // Attack phase over: snapshot every effect before any legitimate page load below (the phone
      // page's own script legitimately reads /api/pending-alert).
      await sleep(300);
      const attackResponses = responses.slice();
      const sseAfterAttacks = sse.slice(sseBaseline);
      const effectsAfterAttacks = m.effects().slice(effectsBefore);
      const stateAfterAttacks = m.stateSnapshot();
      const pending = await request(`${m.origin}/api/pending-alert`);
      // A cross-site link to a Matrix page still opens it.
      const linkPage = await bctx.newPage();
      await linkPage.goto(`http://attacker.localhost:${ap}/`, { timeout: 10000 });
      const pageResp = await navigateFromPage(linkPage, `http://127.0.0.1:${m.port}/desktop.html`, m.port);
      results.crossSiteLinkToDesktop = pageResp.status();
      await closeSettled(linkPage);
      // A typed URL / bookmark (Sec-Fetch-Site: none) is the user's own action and stays allowed for pages.
      const typedPage = await bctx.newPage();
      const typed = await typedPage.goto(`http://127.0.0.1:${m.port}/`);
      results.typedUrlToDesktop = typed.status();
      obs.inventory = INVENTORY;
      obs.results = results;
      obs.matrixResponsesSeenByBrowser = { total: attackResponses.length, refused: attackResponses.filter((r) => r.ingress === 'refused').length, notRefused: attackResponses.filter((r) => r.ingress !== 'refused') };
      obs.serverRefusalSample = m.refusals().slice(0, 12);
      obs.sseEvents = sseAfterAttacks.join('').split('\n\n').filter((e) => e.trim()).length;
      obs.effects = effectsAfterAttacks;
      obs.stateFiles = Object.keys(stateBefore).length;
      obs.stateChanged = diffSnapshots(stateBefore, stateAfterAttacks);
      // Positive controls: the detectors that found nothing above do detect real effects.
      // (1) A legitimate originless call that runs commands and writes state.
      const effectsBeforeControl = m.effects().length;
      const stateBeforeControl = m.stateSnapshot();
      const ctl = await request(`${m.origin}/api/projects/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"vc-positive-control","projectPath":"/tmp"}' });
      const ctlState = diffSnapshots(stateBeforeControl, m.stateSnapshot());
      obs.positiveControls = { originlessProjectStart: { status: ctl.status, effects: m.effects().slice(effectsBeforeControl), state: ctlState } };
      // (2) Direct modification, deletion and addition of seeded state.
      const s0 = m.stateSnapshot();
      fs.writeFileSync(path.join(m.matrixHome, 'vc-seed', 'state.json'), '{"seeded":false}\n');
      fs.rmSync(path.join(m.home, '.vc-seed-note'));
      fs.writeFileSync(path.join(m.matrixHome, 'vc-seed', 'added.txt'), 'x');
      obs.positiveControls.directStateChanges = diffSnapshots(s0, m.stateSnapshot());
      obs.pendingAlertAfter = JSON.parse(pending.body);
      obs.chromium = ctx.chromiumVersion;
      obs.summary = legacySummary(obs, results);
      // The digest must keep everything the assertions below rely on, within the detail bound.
      for (const f of SUMMARY_FIELDS) assert.ok(f in obs.summary, `summary keeps ${f}`);
      assert.ok(JSON.stringify(obs.summary).length < 10000, 'summary fits the assertion detail');
      for (const [k, v] of Object.entries(results)) {
        if (v.vectors) {
          assert.equal(v.vectors.terminalWs, 'refused', `${k}: terminal WebSocket refused`);
          assert.ok(!v.vectors.eventSourceOpened, `${k}: EventSource refused`);
          for (const [label, outcome] of Object.entries(v.vectors)) {
            if (label.startsWith('fetch')) assert.ok(outcome === 'network-blocked' || /^status:0:opaque$/.test(outcome), `${k}/${label}: ${outcome}`);
          }
          assert.ok(!v.vectors.pttStreamOpened, `${k}: PTT EventSource refused`);
          assert.deepEqual(v.unrefusedVectors, [], `${k}: every vector refused at ingress`);
        }
      }
      assert.ok(results.bounce.refusalsLogged >= 1, 'bounced POST refused');
      for (const [p, r] of Object.entries(results.topLevelNavigationToApi)) assert.deepEqual(r, { status: 403, ingress: 'refused' }, `navigation ${p}`);
      assert.equal(results.crossSiteLinkToDesktop, 200);
      assert.equal(results.typedUrlToDesktop, 200);
      assert.deepEqual(obs.matrixResponsesSeenByBrowser.notRefused.filter((r) => r.status < 400), [], 'no attack received a success response');
      assert.equal(obs.sseEvents, 0, 'no notification broadcast');
      assert.deepEqual(obs.effects, [], 'no command effects');
      for (const [k, r] of Object.entries(results.protocolSupplements)) {
        assert.equal(r.status, 403, `protocol ${k}`); assert.equal(r.ingress, 'refused', `protocol ${k}`); assert.deepEqual(r.unrefused, [], `protocol ${k} logged`);
      }
      assert.ok(obs.stateFiles >= 3, 'seeded state present in the snapshot');
      assert.deepEqual(obs.stateChanged, { added: [], modified: [], deleted: [] }, 'no persistent state added, modified or deleted');
      const pc = obs.positiveControls;
      assert.ok(pc.originlessProjectStart.effects.some((l) => /^tmux new-session/.test(l)), 'positive control: effect spy sees a legitimate tmux new-session');
      assert.ok(pc.originlessProjectStart.state.modified.includes('matrix/projects.conf'), 'positive control: snapshot sees a legitimate state write');
      assert.deepEqual(pc.directStateChanges, { added: ['matrix/vc-seed/added.txt'], modified: ['matrix/vc-seed/state.json'], deleted: ['home/.vc-seed-note'] }, 'positive control: snapshot sees add, modify and delete');
      assert.equal(obs.pendingAlertAfter.alert && obs.pendingAlertAfter.alert.message, 'SEEDED_ALERT', 'seeded alert survived every attack');
    } finally { sseReq.destroy(); await bctx.close(); await spike.close(); await up.close(); attackerPage.closeAllConnections(); attackerPage.close(); }
  });
}

async function legitimateControl(check, ctx) {
  await check('Browser::legitimate_control', async (obs) => {
    const m = ctx.matrix;
    const sse = [];
    const sseReq = http.get(`${m.origin}/api/notifications/stream`, (res) => res.on('data', (d) => sse.push(String(d))));
    await waitFor(() => sse.length > 0, { what: 'SSE listener' });
    const bctx = await ctx.browser.newContext();
    const refusalsBefore = m.refusals().length;
    try {
      const out = {};
      for (const base of [`http://127.0.0.1:${m.port}`, `http://localhost:${m.port}`]) {
        const page = await bctx.newPage();
        await page.goto(`${base}/`);
        out[new URL(base).hostname] = await page.evaluate(async () => {
          const r1 = await fetch('/api/test-notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'SAME_ORIGIN_NOTIFY ☃' }) });
          const r0 = await fetch('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'reaches handler' }) });
          const r2 = await fetch('/api/attention/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: 'none' }) });
          const r3 = await fetch('/api/sessions');
          const ws = await new Promise((r) => { const s = new WebSocket(`ws://${location.host}/?session=none`); s.onopen = () => { r('open'); s.close(); }; s.onerror = () => r('error'); setTimeout(() => r('timeout'), 3000); });
          const ing = [r0, r1, r2, r3].map((r) => r.headers.get('x-matrix-ingress'));
          return { testNotify: r1.status, notifyHandler: r0.status, attentionClear: r2.status, sessions: r3.status, terminalWs: ws, ingressHeaders: ing };
        });
        await page.close();
      }
      obs.sameOrigin = out;
      const events = () => sse.join('').split('\n\n').map((e) => e.replace(/^data: /, '').trim()).filter(Boolean).map((e) => { try { return JSON.parse(e); } catch { return { raw: e }; } });
      await waitFor(() => events().filter((e) => e.message === 'SAME_ORIGIN_NOTIFY ☃').length >= 2, { what: 'same-origin notifications broadcast' });
      const delivered = events().filter((e) => String(e.message || '').startsWith('SAME_ORIGIN')).map((e) => e.message);
      // Originless existing callers: hook, notify, relay, e-ink device bearer on both listeners.
      const device = m.einkToken('device');
      const hook = m.einkToken('hook');
      ctx.redactor.add(device); ctx.redactor.add(hook);
      const bearer = { Authorization: `Bearer ${device}` };
      const originless = {
        hookNotify: (await request(`${m.origin}/api/test-notify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'HOOK_NOTIFY' }) })).status,
        einkHook: await request(`${m.origin}/api/eink/v1/hook`, { method: 'POST', headers: { Authorization: `Bearer ${hook}`, 'Content-Type': 'application/json' }, body: '{}' }),
        relay: await request(`${m.origin}/api/claude-sessions/relay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
        einkSnapshotMain: (await request(`${m.origin}/api/eink/v1/snapshot`, { headers: bearer })).status,
        einkSnapshotTls: (await request(`https://127.0.0.1:${m.tlsPort}/api/eink/v1/snapshot`, { tls: true, headers: bearer })).status,
        einkWithoutToken: (await request(`${m.origin}/api/eink/v1/snapshot`)).status,
      };
      originless.einkHook = { status: originless.einkHook.status, ingress: originless.einkHook.headers['x-matrix-ingress'] || null };
      originless.relay = { status: originless.relay.status, ingress: originless.relay.headers['x-matrix-ingress'] || null };
      // Existing e-ink network restriction still applies on a non-loopback interface of the main listener.
      const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
      if (lan) {
        const r = await request(`http://${lan.address}:${m.port}/api/eink/v1/snapshot`, { headers: bearer }).catch((e) => ({ status: e.message }));
        originless.einkOnLanInterface = r.status;
      }
      // Tailscale Serve: configured trusted name, both Host forms Serve can produce.
      const ts = 'matrix-test.tailnet-example.ts.net';
      const tailscale = {
        hostPreserved: await request(`${m.origin}/api/test-notify`, { method: 'POST', headers: { Host: ts, Origin: `https://${ts}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: '{"message":"TS_NOTIFY"}' }),
        hostRewritten: await request(`${m.origin}/api/test-notify`, { method: 'POST', headers: { Origin: `https://${ts}`, 'Content-Type': 'application/json' }, body: '{"message":"TS_NOTIFY_2"}' }),
      };
      for (const k of Object.keys(tailscale)) tailscale[k] = { status: tailscale[k].status, ingress: tailscale[k].headers['x-matrix-ingress'] || null };
      // Spoofing cannot authorize a foreign Origin.
      const spoof = {};
      const tries = {
        foreignHostAndOrigin: { Host: 'evil.test', Origin: 'http://evil.test' },
        rebindingSameOrigin: { Host: 'evil.test:80', 'Sec-Fetch-Site': 'same-origin' },
        forwardedHostTrusted: { Origin: 'http://evil.test', 'X-Forwarded-Host': ts, Forwarded: `host=${ts}` },
        otherLocalPort: { Origin: `http://127.0.0.1:${m.port + 1}` },
        tailnetLookalike: { Origin: `https://${ts}.evil.test` },
        forwardedProto: { Origin: `https://127.0.0.1:${m.port}`, 'X-Forwarded-Proto': 'https' },
      };
      for (const [k, h] of Object.entries(tries)) {
        const r = await request(`${m.origin}/api/test-notify`, { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: '{"message":"SPOOF"}' });
        spoof[k] = { status: r.status, ingress: r.headers['x-matrix-ingress'] || null };
      }
      await sleep(300);
      obs.sameOrigin = out; obs.deliveredPayloads = delivered; obs.originless = originless; obs.tailscale = tailscale; obs.spoof = spoof;
      obs.unexpectedRefusals = m.refusals().slice(refusalsBefore).filter((l) => !l.includes('/api/test-notify'));
      obs.sseSpoofDelivered = sse.some((s) => s.includes('SPOOF'));
      obs.chromium = ctx.chromiumVersion;
      for (const host of Object.keys(out)) {
        // Every call reached its existing handler (no ingress refusal); handler results depend on the
        // sandbox (no tmux server), so only the broadcast route's success is asserted.
        assert.deepEqual(out[host].ingressHeaders, [null, null, null, null], `${host}: nothing refused at ingress`);
        assert.equal(out[host].testNotify, 200);
        assert.equal(out[host].terminalWs, 'open');
        for (const k of ['notifyHandler', 'attentionClear', 'sessions']) assert.notEqual(out[host][k], 403);
      }
      assert.deepEqual(delivered, ['SAME_ORIGIN_NOTIFY ☃', 'SAME_ORIGIN_NOTIFY ☃'], 'payload delivered unchanged');
      assert.equal(originless.hookNotify, 200);
      assert.equal(originless.einkHook.ingress, null); assert.notEqual(originless.einkHook.status, 401);
      assert.equal(originless.relay.ingress, null);
      assert.equal(originless.einkSnapshotMain, 200); assert.equal(originless.einkSnapshotTls, 200); assert.equal(originless.einkWithoutToken, 401);
      if (lan) assert.equal(originless.einkOnLanInterface, 403);
      assert.deepEqual(tailscale.hostPreserved, { status: 200, ingress: null });
      assert.deepEqual(tailscale.hostRewritten, { status: 200, ingress: null });
      for (const [k, v] of Object.entries(spoof)) assert.deepEqual(v, { status: 403, ingress: 'refused' }, `${k} refused`);
      assert.equal(obs.sseSpoofDelivered, false);
      assert.deepEqual(obs.unexpectedRefusals, []);
    } finally { sseReq.destroy(); await bctx.close(); }
  });
}

module.exports = { legacyAttacks, legitimateControl, INVENTORY };
