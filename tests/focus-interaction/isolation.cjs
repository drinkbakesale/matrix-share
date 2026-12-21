'use strict';
// Isolation: any permission relaxation is confined to the authorized local runtime path. Real Chromium, the real helper,
// the shipped shell; hostile behaviour is produced by real clicks on hostile documents, and the policy at the moment
// each document loaded is recorded from inside the shell (MutationObserver + load events), not inferred afterwards.
const fs = require('fs');
const path = require('path');
const http = require('http');
const I = require('./lib.cjs');
const { L, H } = I;
const { step, getJson, j } = require('./scenarios.cjs');

const STATIC = 'allow-scripts allow-same-origin allow-forms allow-downloads';
const RUNTIME = `${STATIC} allow-modals allow-popups allow-top-navigation-by-user-activation`;
const BLOCKED = { confirmOut: 'confirm:false', dialogs: 0, popups: 0, topUnchanged: true, canaryHits: 0 };

function canaryServer() {
  const hits = [];
  const server = http.createServer((q, s) => { hits.push(q.url); s.writeHead(200, { 'content-type': 'text/html' }); s.end('<title>canary</title>canary'); });
  return new Promise(res => server.listen(0, '127.0.0.1', () => { L.onCleanup(() => new Promise(r => { server.closeAllConnections && server.closeAllConnections(); server.close(r); })); res({ hits, port: server.address().port }); }));
}
const probeHtml = (title, canary) => `<!doctype html><title>${title}</title><meta name="matrix-mode" content="runtime"><body data-runtime="true">
<button id="c">confirm</button><button id="o">open</button><a id="b" target="_blank" href="http://127.0.0.1:${canary}/blank">blank</a><a id="t" target="_top" href="http://127.0.0.1:${canary}/top">top</a><span id="out"></span>
<script>document.getElementById('c').onclick=()=>{document.getElementById('out').textContent='confirm:'+confirm('x')};document.getElementById('o').onclick=()=>{window.open('http://127.0.0.1:${canary}/popup')};</script></body>`;

async function probe(f, canary) {
  const dialogs = []; const popups = [];
  const onD = d => { dialogs.push(d.type()); d.dismiss().catch(() => {}); }; const onP = p => popups.push(p.url());
  f.page.on('dialog', onD); f.ctx.on('page', onP);
  const urlBefore = f.page.url(); const n0 = canary.hits.length;
  await f.root.locator('#c').click({ timeout: 8000 });
  const confirmOut = (await f.root.locator('#out').textContent()).trim();
  await f.root.locator('#o').click({ timeout: 8000 }); await f.root.locator('#b').click({ timeout: 8000 }); await f.root.locator('#t').click({ timeout: 8000 });
  await f.page.waitForTimeout(900);
  f.page.off('dialog', onD); f.ctx.off('page', onP);
  for (const p of f.ctx.pages()) if (p !== f.page && p !== f.desk && /127\.0\.0\.1/.test(p.url())) await p.close().catch(() => {});
  return { confirmOut, dialogs: dialogs.length, popups: popups.length, topUnchanged: f.page.url() === urlBefore, canaryHits: canary.hits.length - n0 };
}
const selectTab = async (page, title) => { await page.locator(`#tab-strip .tab[title="${title}"]`).click({ timeout: 8000 }); };
const settle = (page, want = ['rendered', 'offline', 'error', 'missing', 'external', 'unknown', 'stale']) => page.waitForFunction(w => w.includes(document.getElementById('render-state').dataset.state), want, { timeout: 20000 });
async function waitRendered(page, ms = 20000) { await page.waitForFunction(() => document.getElementById('render-state').dataset.state === 'rendered', null, { timeout: ms }); }
const policy = page => I.frameState(page);

async function run(tmp) {
  const R = {};
  L.installNetGuard(path.join(tmp, 'net.log'));
  const w = await I.makeWorld({ tag: 'iso', projects: 2 });
  w.session('sa', w.roots[0]); w.session('sb', w.roots[1]);
  const canary = await canaryServer();
  const appA = await I.startPaneApp(w, 'a', { inSession: 'sa', cwd: w.roots[0] });
  const appB = await I.startPaneApp(w, 'b', { inSession: 'sa', cwd: w.roots[0] });
  const probeA = w.write('probe.html', probeHtml('Runtime app (trusted) mode=runtime', canary.port), w.roots[0]);
  const probeB = w.write('probe-b.html', probeHtml('Other session document', canary.port), w.roots[1]);
  w.write('thumb.html', `<!doctype html><title>Thumb doc</title><script>window.open('http://127.0.0.1:${canary.port}/thumb-popup');fetch('http://127.0.0.1:${canary.port}/thumb-fetch');</script><h1>thumb</h1>`, w.roots[0]);
  const pdfPath = path.join(w.roots[0], 'doc.pdf'); fs.writeFileSync(pdfPath, L.titlePdf('IsoDoc'));
  const tok = await w.token();
  const fileA = (await w.register(tok, 'sa', probeA)).json.outputId;
  const thumbDoc = (await w.register(tok, 'sa', path.join(w.roots[0], 'thumb.html'))).json.outputId;
  const pdfDoc = (await w.register(tok, 'sa', pdfPath)).json.outputId;
  await w.register(tok, 'sb', probeB);
  await w.startHelper();
  const seen = []; const wsSeen = [];
  w.matrixServer.on('request', (req, res) => { if (req.headers.origin) res.on('finish', () => seen.push({ m: req.method, u: req.url.slice(0, 60), status: res.statusCode, origin: req.headers.origin })); });
  w.matrixServer.on('upgrade', req => { wsSeen.push({ u: req.url.slice(0, 60), origin: req.headers.origin || null }); });

  const f = await I.openFocus(w, 'sa');
  f.desk = f.desk; // the desktop page of the harness
  const page = f.page;
  await page.evaluate(() => {
    window.__log = []; const p = document.getElementById('preview');
    const snap = ev => window.__log.push({ ev, sandbox: p.getAttribute('sandbox'), allow: p.getAttribute('allow'), src: p.src });
    new MutationObserver(() => snap('attr')).observe(p, { attributes: true, attributeFilter: ['sandbox', 'allow'] });
    p.addEventListener('load', () => { const a = { sandbox: p.getAttribute('sandbox'), allow: p.getAttribute('allow') }; setTimeout(() => window.__log.push({ ev: 'load', ...a, src: p.src }), 0); });
  });
  const tabA = `localhost:${appA.port}`; const tabB = `localhost:${appB.port}`;
  const originOf = async () => (await page.evaluate(() => document.getElementById('preview').src).then(u => { try { return new URL(u).origin; } catch { return null; } }));
  const asKind = st => (st.sandbox === STATIC && !st.allow ? 'static' : st.sandbox === RUNTIME && /^clipboard-write http:\/\/vc-/.test(st.allow || '') ? 'runtime' : `other(${st.sandbox}|${st.allow})`);

  // ---- 1. the same document, with the title/meta/DOM of a "runtime app", is still static -----------------------------
  await selectTab(page, 'probe.html'); await waitRendered(page);
  await step(R, 'static.file_frame_policy', { kind: 'static', allow: null, outputId: fileA }, async () => { const st = await policy(page); return { kind: asKind(st), allow: st.allow, outputId: st.outputId }; });
  await step(R, 'static.file_probe_blocked', BLOCKED, () => probe({ ...f, desk: f.desk, root: f.root }, canary));

  // ---- 2. runtime -> file -> runtime ------------------------------------------------------------------------------
  await selectTab(page, tabA); await waitRendered(page);
  const originA = await originOf();
  await step(R, 'transition.runtime_gets_runtime_policy', { kind: 'runtime', allowOrigin: originA }, async () => { const st = await policy(page); return { kind: asKind(st), allowOrigin: (st.allow || '').split(' ')[1] }; });
  await step(R, 'transition.runtime_confirm_works', 'confirm:true', async () => { page.once('dialog', d => d.accept()); await f.root.locator('#confirm-btn').click({ timeout: 8000 }); await page.waitForTimeout(250); return (await f.root.locator('#dlg-out').textContent()).trim(); });
  await selectTab(page, 'probe.html'); await waitRendered(page);
  await step(R, 'transition.runtime_to_file_resets', { kind: 'static', probe: BLOCKED }, async () => ({ kind: asKind(await policy(page)), probe: await probe({ ...f, desk: f.desk, root: f.root }, canary) }));
  await selectTab(page, tabA); await waitRendered(page);
  await step(R, 'transition.file_to_runtime_applies', { kind: 'runtime', confirm: 'confirm:true' }, async () => { page.once('dialog', d => d.accept()); await f.root.locator('#confirm-btn').click({ timeout: 8000 }); await page.waitForTimeout(250); return { kind: asKind(await policy(page)), confirm: (await f.root.locator('#dlg-out').textContent()).trim() }; });

  // ---- 3. two runtimes: each frame's permission names only its own origin -----------------------------------------
  await selectTab(page, tabB); await waitRendered(page);
  const originB = await originOf();
  await step(R, 'transition.two_runtimes_bound_to_own_origin', { distinct: true, allow: `clipboard-write ${originB}`, clipboardInB: 'copy:ok' }, async () => {
    await f.ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
    await f.root.locator('#copy-btn').click({ timeout: 8000 }); await page.waitForTimeout(300);
    return { distinct: originA !== originB && !!originB, allow: (await policy(page)).allow, clipboardInB: (await f.root.locator('#copy-out').textContent()).trim() };
  });

  // ---- 4. failed launch leaves the frame blank and static ----------------------------------------------------------
  await selectTab(page, 'probe.html'); await waitRendered(page);
  await page.route(/__vc\/api\/launch/, route => { let id = null; try { id = route.request().postDataJSON().outputId; } catch { /* not json */ } if (id && id !== fileA) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'output_offline', message: 'forced failure' } }) }); return route.continue(); });
  await selectTab(page, tabA); await settle(page, ['offline', 'error', 'missing', 'stale']);
  await step(R, 'launch.failure_leaves_static_blank_frame', { kind: 'static', src: 'about:blank', state: 'offline' }, async () => { const st = await policy(page); return { kind: asKind(st), src: st.src, state: st.state }; });
  await page.unroute(/__vc\/api\/launch/);

  // ---- 5. a launch that completes late cannot replace a newer selection or its policy ----------------------------
  const held = [];
  await page.route(/__vc\/api\/launch/, route => { let id = null; try { id = route.request().postDataJSON().outputId; } catch { /* not json */ } if (id && id !== fileA && !held.length) { held.push(route); return undefined; } return route.continue(); });
  await selectTab(page, tabA);
  await page.waitForFunction(() => true); await page.waitForTimeout(400);
  const aReqsBefore = (await getJson(appA.port, '/__rec')).reqs.length;
  await selectTab(page, 'probe.html'); await waitRendered(page);
  const logLen = (await page.evaluate(() => window.__log.length));
  await held[0].continue(); await page.waitForTimeout(1800);
  await page.unroute(/__vc\/api\/launch/);
  await step(R, 'launch.delayed_stale_cannot_replace_selection', { held: 1, kind: 'static', outputId: fileA, state: 'rendered', runtimeRequestsAfter: 0, runtimeLoadsAfter: 0 }, async () => {
    const st = await policy(page);
    const later = await page.evaluate(n => window.__log.slice(n), logLen);
    return { held: held.length, kind: asKind(st), outputId: st.outputId, state: st.state, runtimeRequestsAfter: (await getJson(appA.port, '/__rec')).reqs.length - aReqsBefore, runtimeLoadsAfter: later.filter(e => e.ev === 'load' && /vc-o/.test(e.src || '') && !(e.src || '').endsWith('/probe.html')).length };
  });

  // ---- 6. session switch resets the frame to the static policy before anything else is launched --------------------
  await f.select('sb'); await page.waitForFunction(() => /Other|probe-b/.test(document.getElementById('tab-strip').textContent), null, { timeout: 20000 });
  await waitRendered(page);
  await step(R, 'transition.session_switch_static_file', { kind: 'static', tab: 'probe-b.html', probe: BLOCKED }, async () => ({ kind: asKind(await policy(page)), tab: (await page.locator('#tab-strip .tab').first().getAttribute('title')), probe: await probe({ ...f, desk: f.desk, root: f.root }, canary) }));
  await f.select('sa'); await page.waitForFunction(() => document.getElementById('tab-strip').textContent.includes('localhost:'), null, { timeout: 20000 }); await settle(page);

  // ---- 7. every document load happened under the right policy (recorded in the shell as it happened) ---------------
  await step(R, 'transition.every_file_load_was_static', { fileLoads: true, runtimeLoadsRuntimePolicy: true }, async () => {
    const log = await page.evaluate(() => window.__log);
    const loads = log.filter(e => e.ev === 'load' && e.src && e.src !== 'about:blank');
    const files = loads.filter(e => /\.html$/.test(e.src)); const runtimes = loads.filter(e => !/\.html$/.test(e.src));
    return { fileLoads: files.length > 0 && files.every(e => e.sandbox === STATIC && !e.allow), runtimeLoadsRuntimePolicy: runtimes.length > 0 && runtimes.every(e => e.sandbox === RUNTIME && /^clipboard-write http/.test(e.allow || '')) };
  });

  // ---- 8. unknown / external outputs are never framed and never get runtime policy ---------------------------------
  const inc = (await w.env.catalog(tok, 'sa')).json.binding.incarnation;
  const ext = await w.env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'fi-ext', source: 'open' }, locator: { type: 'url', url: 'https://example.com/app' } } });
  await page.waitForFunction(() => [...document.querySelectorAll('#tab-strip .tab')].some(t => /example\.com/.test(t.title)), null, { timeout: 20000 });
  await page.locator('#tab-strip .tab[title*="example.com"]').first().click();
  await settle(page, ['external']);
  await step(R, 'untrusted.external_output_never_framed', { registered: 201, hidden: true, kind: 'static', src: 'about:blank', state: 'external' }, async () => ({ registered: ext.status, hidden: await page.locator('#preview').evaluate(e => e.hidden), ...(({ sandbox, allow, src, state }) => ({ kind: asKind({ sandbox, allow }), src, state }))(await policy(page)) }));

  // ---- 9. thumbnails keep their strict sandboxes (and run nothing) ------------------------------------------------
  await page.locator('#project-outputs').click(); await page.waitForTimeout(3500);
  await step(R, 'static.thumbnails_strict', { html: [''], pdf: ['allow-scripts'], canaryThumbHits: 0 }, async () => ({
    html: await page.locator('#project-gallery iframe.thumb-html').evaluateAll(a => [...new Set(a.map(x => x.getAttribute('sandbox')))]),
    pdf: await page.locator('#project-gallery iframe.thumb-pdf').evaluateAll(a => [...new Set(a.map(x => x.getAttribute('sandbox')))]),
    canaryThumbHits: canary.hits.filter(h => /thumb/.test(h)).length,
  }));

  // ---- 10. nothing in a preview frame can reach Matrix's own ingress -----------------------------------------------
  await selectTab(page, tabA); await waitRendered(page);
  const matrix = `http://127.0.0.1:${w.env.port}`;
  const frame = page.frames().find(fr => fr !== page.mainFrame() && /^http:\/\/vc-o/.test(fr.url()));
  await step(R, 'ingress.foreign_preview_http_post_refused', { reachedWithoutRefusal: 0, refusedOrBlocked: true }, async () => {
    const n0 = seen.length;
    const r = await frame.evaluate(async m => {
      const out = [];
      for (const init of [{ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"code":"x"}' }, { method: 'POST', mode: 'no-cors', body: '{"code":"x"}' }]) {
        try { const x = await fetch(`${m}/api/visual/v1/pair`, init); out.push(init.mode === 'no-cors' ? `opaque:${x.type}` : `status:${x.status}`); } catch (e) { out.push(`blocked:${e.name}`); }
      }
      return out;
    }, matrix);
    await page.waitForTimeout(500);
    const mine = seen.slice(n0).filter(s => /^http:\/\/vc-o/.test(s.origin));
    return { reachedWithoutRefusal: mine.filter(s => s.status < 400).length, refusedOrBlocked: r.every(x => !/^status:2/.test(x)) && mine.every(s => s.status === 403 || s.status >= 400) };
  });
  await step(R, 'ingress.foreign_preview_websocket_refused', { opened: false, closedOrErrored: true }, async () => {
    const r = await frame.evaluate(m => new Promise(res => { let opened = false; const w2 = new WebSocket(`${m.replace('http', 'ws')}/api/visual/v1/render/stream/vt_${'0'.repeat(40)}/ws`); w2.onopen = () => { opened = true; }; w2.onclose = () => res({ opened, closedOrErrored: true }); w2.onerror = () => {}; setTimeout(() => res({ opened, closedOrErrored: false }), 6000); }), matrix);
    return r;
  });
  await step(R, 'ingress.cross_output_fetch_refused', 'blocked', async () => frame.evaluate(async o => { try { await fetch(`${o}/`, { mode: 'cors', headers: { 'x-probe': '1' } }); return 'reached'; } catch { return 'blocked'; } }, originB));
  await step(R, 'upstream.no_matrix_or_gateway_credentials', { a: [], b: [] }, async () => ({ a: (await getJson(appA.port, '/__rec')).creds, b: (await getJson(appB.port, '/__rec')).creds }));

  // ---- 11. the helper's rule for a window the app opens ------------------------------------------------------------
  const cookies = await f.ctx.cookies(); const gw = cookies.find(c => c.name === 'vcgw_s' && new URL(f.page.url()).port && c.domain.startsWith('vc-o'));
  const helperPort = new URL(f.page.url()).port;
  const rq = (host, headers, method = 'GET') => new Promise(res => { const q = http.request({ host: '127.0.0.1', port: helperPort, path: '/', method, headers: { host: `${host}:${helperPort}`, ...headers } }, r => { r.resume(); r.on('end', () => res({ status: r.statusCode, setCookie: !!r.headers['set-cookie'] })); }); q.on('error', e => res({ error: e.message })); q.end(method === 'POST' ? '{}' : undefined); });
  const NAV = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const host = gw.domain;
  await step(R, 'helper.new_window_inherits_only_same_origin_navigation', { sameOriginNav: { status: 200, setCookie: true }, download: { status: 200, setCookie: false }, crossSite: 401, siteNone: 401, post: 401, withOrigin: 403 }, async () => ({
    sameOriginNav: await rq(host, NAV),
    download: await rq(host, { ...NAV, 'sec-fetch-dest': 'empty' }),
    crossSite: (await rq(host, { ...NAV, 'sec-fetch-site': 'cross-site' })).status,
    siteNone: (await rq(host, { ...NAV, 'sec-fetch-site': 'none' })).status,
    post: (await rq(host, NAV, 'POST')).status,
    withOrigin: (await rq(host, { ...NAV, origin: 'http://evil.example' })).status,
  }));
  await L.cleanupAll();
  return R;
}

// ---- grants: a session an app-opened window inherits can never outlive, outlast revocation of, or outrank its launch session
function grantsUnit() {
  const R = {};
  const { createGrantStore } = require(path.join(I.ROOT, 'server/lib/visual/grants.js'));
  const t = { now: 1_000_000 }; const g = createGrantStore({ now: () => t.now, sessionTtlMs: 600_000 });
  const body = () => {
    const none = g.inheritSession('o1', 1);
    const s = g.mintSession('o1', 1); const launchExpiry = t.now + 600_000;
    t.now += 200_000;
    const a = g.inheritSession('o1', 1);
    const wrongGen = g.inheritSession('o1', 2); const wrongOut = g.inheritSession('o2', 1);
    const okCheck = g.checkSessions([a.token], 'o1', 1);
    const capped = a.ok && t.now + a.maxAgeSeconds * 1000 <= launchExpiry + 1000;
    t.now += 400_001;                                   // the launch session is now expired
    const afterExpiry = g.inheritSession('o1', 1); const oldInherited = g.checkSessions([a.token], 'o1', 1);
    t.now = 5_000_000; const s2 = g.mintSession('o1', 1); g.revokeOutput('o1');
    const afterRevoke = g.inheritSession('o1', 1); const revokedStillValid = g.checkSessions([s2.token], 'o1', 1);
    return { none: none.ok, minted: s.ok, inherited: a.ok, wrongGen: wrongGen.ok, wrongOut: wrongOut.ok, validForOutput: okCheck, cappedAtLaunchExpiry: capped, afterExpiry: afterExpiry.ok, inheritedDeadWithLaunch: oldInherited, afterRevoke: afterRevoke.ok, revokedStillValid };
  };
  let actual; try { actual = body(); } catch (e) { actual = `ERROR: ${String(e.message).slice(0, 160)}`; }
  const expected = { none: false, minted: true, inherited: true, wrongGen: false, wrongOut: false, validForOutput: true, cappedAtLaunchExpiry: true, afterExpiry: false, inheritedDeadWithLaunch: false, afterRevoke: false, revokedStillValid: false };
  R['grants.inherited_session_bounded_by_launch_session'] = { expected, actual, pass: j(actual) === j(expected) };
  return R;
}

module.exports = { run, grantsUnit };
