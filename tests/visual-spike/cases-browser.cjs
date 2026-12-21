'use strict';
// Real-Chromium cases: Browser::interactive, Browser::cookie_isolation, Browser::external_fixture,
// Browser::public_external.

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { ROOT, request, waitFor, listen, sleep, freePort } = require('./lib/support.cjs');
const { startUpstream } = require('./lib/upstream.cjs');
const { createSpike } = require(path.join(ROOT, 'server', 'lib', 'visual', 'spike.js'));
const { startDemoApp } = require(path.join(ROOT, 'scripts', 'visual-spike-apps.js'));

async function pairDemo(page, spike) {
  await page.goto(spike.controlOrigin + '/');
  await page.fill('#code', spike.pairingSecret);
  await page.click('#pair button[type=submit]');
  await page.waitForSelector('#pair-state[data-state="paired"]');
}

async function issue(spike, id) {
  const r = await request(`${spike.controlOrigin}/api/visual-spike/grants`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-VC-Pairing': spike.pairingSecret }, body: JSON.stringify({ output: id }) });
  assert.equal(r.status, 200);
  return JSON.parse(r.body).launchUrl;
}

async function interactive(check, ctx) {
  await check('Browser::interactive', async (obs) => {
    const app = await startDemoApp({ name: 'A' });
    const spike = await createSpike({ registrations: [{ id: 'a', target: app.target }], log: () => {} });
    ctx.redactor.add(spike.pairingSecret);
    const bctx = await ctx.browser.newContext();
    try {
      const page = await bctx.newPage();
      const wsFrames = [];
      page.on('websocket', (ws) => { ws.on('framesent', (f) => wsFrames.push({ dir: 'sent', payload: typeof f.payload === 'string' ? f.payload : `binary(${f.payload.length})` })); ws.on('framereceived', (f) => wsFrames.push({ dir: 'received', payload: typeof f.payload === 'string' ? f.payload : `binary(${f.payload.length})` })); });
      await page.goto(await issue(spike, 'a'));
      await page.waitForFunction(() => document.querySelectorAll('#echoes li').length === 2, null, { timeout: 8000 });
      const echoes = await page.$$eval('#echoes li', (els) => els.map((e) => e.textContent).sort());
      const styled = await page.$eval('#title', (el) => getComputedStyle(el).color);
      await page.click('#send');
      await page.waitForSelector('#result');
      const result = await page.textContent('#result');
      const post = app.requests.find((r) => r.method === 'POST');
      obs.platform = process.platform;
      obs.chromium = ctx.chromiumVersion;
      obs.finalUrl = page.url();
      obs.assets = app.requests.filter((r) => r.method === 'GET').map((r) => r.url);
      obs.styleApplied = styled;
      obs.echoes = echoes;
      obs.wsFrames = wsFrames;
      obs.upstreamPost = { method: post.method, url: post.url, body: post.body, origin: post.origin, host: post.host };
      obs.dom = result;
      assert.equal(process.platform, 'darwin');
      assert.ok(obs.assets.includes('/app.js') && obs.assets.includes('/style.css'), 'relative JS and CSS loaded through the gateway');
      assert.equal(styled, 'rgb(34, 68, 85)');
      assert.deepEqual(echoes, ['binary:1,2,3,250', 'text:text-frame ☃']);
      assert.ok(wsFrames.some((f) => f.dir === 'received' && f.payload === 'text-frame ☃'));
      assert.equal(post.url, '/submit');
      assert.equal(post.body, 'tag=one&tag=two&note=snow+%E2%98%83+%26+%C3%BCn%C3%AFcode');
      assert.equal(post.origin, app.target, 'the app sees its own origin');
      assert.equal(result, 'tags=one|two;note=snow ☃ & ünïcode');
      const ws = app.requests.find((r) => r.method === 'WS');
      assert.equal(ws.url, '/socket');
    } finally { await bctx.close(); await spike.close(); await app.close(); }
  });
}

async function cookieIsolation(check, ctx) {
  await check('Browser::cookie_isolation', async (obs) => {
    const upA = await startUpstream({ name: 'A' });
    const upB = await startUpstream({ name: 'B' });
    const spike = await createSpike({ registrations: [{ id: 'a', target: upA.target }, { id: 'b', target: upB.target }], log: () => {} });
    ctx.redactor.add(spike.pairingSecret);
    const bctx = await ctx.browser.newContext();
    try {
      // Control: the guarded Matrix desktop origin with storage and cookie canaries.
      const control = await bctx.newPage();
      await control.goto(ctx.matrix.origin + '/');
      await control.evaluate(() => { localStorage.setItem('matrix-control-token', 'CONTROL_CANARY'); document.cookie = 'control_canary=CONTROL_CANARY; path=/'; });
      const pa = await bctx.newPage(); await pa.goto(await issue(spike, 'a'));
      const pb = await bctx.newPage(); await pb.goto(await issue(spike, 'b'));
      const aOrigin = spike.gateway.output('a').origin; const bOrigin = spike.gateway.output('b').origin;
      // Same app cookie name, different values, one with an upstream Domain attribute.
      await pa.goto(`${aOrigin}/set?name=same&v=A&domain=localhost`);
      await pb.goto(`${bOrigin}/set?name=same&v=B`);
      // Reserved collisions and parent-domain attempts from upstream and from page script.
      await pa.goto(`${aOrigin}/set?name=vcgw_s&v=EVIL_UPSTREAM`);
      await pa.goto(`${aOrigin}/page`);
      const jsAttempt = await pa.evaluate(() => {
        document.cookie = 'jsparent=1; domain=localhost; path=/';
        document.cookie = 'vcgw_s=EVIL_SCRIPT; path=/';
        document.cookie = 'matrix-control-token=EVIL_SCRIPT; path=/';
        localStorage.setItem('app', 'A-local');
        return { cookie: document.cookie, controlStorage: localStorage.getItem('matrix-control-token') };
      });
      await pb.goto(`${bOrigin}/page`);
      const bView = await pb.evaluate(() => ({ cookie: document.cookie, app: localStorage.getItem('app'), controlStorage: localStorage.getItem('matrix-control-token') }));
      // Cross-origin read attempts from A against control and B.
      const crossReads = await pa.evaluate(async ([m, b]) => {
        const out = {};
        for (const [k, u] of [['matrixApi', `${m}/api/sessions`], ['matrixControlJs', `${m}/control/control.js`], ['bEcho', `${b}/echo`]]) {
          try { const r = await fetch(u, { credentials: 'include' }); out[k] = `readable:${r.status}`; } catch (e) { out[k] = 'blocked'; }
        }
        return out;
      }, [ctx.matrix.origin, bOrigin]);
      // Reload and parallel requests in the same context.
      await Promise.all([pa.reload(), pb.reload()]);
      const n0 = upA.requests.length; const m0 = upB.requests.length;
      await Promise.all([
        pa.evaluate(() => Promise.all([1, 2, 3, 4].map((i) => fetch(`/echo?p=${i}`).then((r) => r.json())))),
        pb.evaluate(() => Promise.all([1, 2, 3, 4].map((i) => fetch(`/echo?p=${i}`).then((r) => r.json())))),
      ]);
      const aCookies = upA.requests.slice(n0).map((r) => r.headers.cookie || '');
      const bCookies = upB.requests.slice(m0).map((r) => r.headers.cookie || '');
      const controlAfter = await control.evaluate(() => ({ storage: localStorage.getItem('matrix-control-token'), cookie: document.cookie }));
      const all = await bctx.cookies();
      obs.chromium = ctx.chromiumVersion;
      obs.cookieJar = all.map((k) => ({ name: k.name, domain: k.domain, httpOnly: k.httpOnly }));
      obs.aScriptView = jsAttempt; obs.bView = bView; obs.crossReads = crossReads;
      obs.upstreamCookies = { A: aCookies, B: bCookies };
      obs.controlAfter = controlAfter;
      const everything = JSON.stringify([upA.requests, upB.requests]);
      const upstreamCookieHeaders = JSON.stringify([...upA.requests, ...upB.requests].map((r) => r.headers.cookie || ''));
      assert.ok(aCookies.length === 4 && aCookies.every((c) => c === 'same=A'), `A upstream cookies ${aCookies}`);
      assert.ok(bCookies.length === 4 && bCookies.every((c) => c === 'same=B'), `B upstream cookies ${bCookies}`);
      assert.ok(!all.some((k) => k.domain === 'localhost' || k.domain === '.localhost'), 'no parent-domain cookie exists');
      assert.ok(!all.some((k) => k.name === 'jsparent'), 'script parent-domain cookie refused');
      assert.equal(all.filter((k) => k.name === 'vcgw_s').every((k) => k.httpOnly), true);
      assert.ok(!all.some((k) => k.value === 'EVIL_UPSTREAM'));
      assert.equal(bView.app, null); assert.equal(bView.controlStorage, null); assert.equal(jsAttempt.controlStorage, null);
      assert.ok(!bView.cookie.includes('A') && !bView.cookie.includes('EVIL'));
      assert.equal(crossReads.matrixApi, 'blocked'); assert.equal(crossReads.matrixControlJs, 'blocked'); assert.equal(crossReads.bEcho, 'blocked');
      assert.deepEqual(controlAfter, { storage: 'CONTROL_CANARY', cookie: 'control_canary=CONTROL_CANARY' });
      assert.ok(!everything.includes('CONTROL_CANARY'), 'control canaries never reach an upstream');
      assert.ok(!upstreamCookieHeaders.includes('vcgw'), 'gateway credential never reaches an upstream');
      assert.ok(!upstreamCookieHeaders.includes('matrix-control-token'), 'reserved control cookie names never reach an upstream');
      assert.ok(!everything.includes('EVIL_SCRIPT'), 'reserved names set by script are not forwarded');
      // A's session still authorizes A only; B's state unchanged.
      assert.equal(await pa.evaluate(() => fetch('/echo').then((r) => r.status)), 200);
    } finally { await bctx.close(); await spike.close(); await upA.close(); await upB.close(); }
  });
}

async function externalFixture(check, ctx) {
  await check('Browser::external_fixture', async (obs) => {
    const sink = [];
    const ext = http.createServer((req, res) => {
      sink.push({ url: req.url, referer: req.headers.referer || null, cookie: req.headers.cookie || null, headerNames: Object.keys(req.headers) });
      // /unrestricted: the same fixture without a frame policy (positive control: it does render framed).
      const restricted = !req.url.startsWith('/unrestricted');
      res.writeHead(200, { ...(restricted ? { 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' } : {}), 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><p id="ext">${restricted ? 'frame-restricted fixture' : 'unrestricted fixture'}</p><script>document.title = "opener=" + String(window.opener)</script>`);
    });
    const extPort = await listen(ext);
    const extUrl = `http://ext-fixture.localhost:${extPort}/landing`;
    const app = await startDemoApp({ name: 'A' });
    const spike = await createSpike({ registrations: [{ id: 'a', target: app.target }], externalSites: [{ id: 'fixture', url: extUrl }], log: () => {} });
    ctx.redactor.add(spike.pairingSecret);
    const bctx = await ctx.browser.newContext();
    try {
      const page = await bctx.newPage();
      await pairDemo(page, spike);
      await page.evaluate(() => localStorage.setItem('matrix-control-token', 'CONTROL_CANARY'));
      // Embedding is refused by the site's policy: proven by the browser's own evidence for the
      // fixture URL (same verdict as Browser::public_external), not by an absent text.
      const seen = await browserMessages(bctx, page);
      const extOrigin = new URL(extUrl).origin;
      const docResponses = [];
      bctx.on('response', (r) => {
        try {
          const rq = r.request();
          if (rq.resourceType() === 'document' && rq.frame() !== page.mainFrame() && r.url().startsWith(extOrigin)) {
            docResponses.push(r.allHeaders().then((h) => ({ url: r.url(), status: r.status(), policy: restrictivePolicy(h) })).catch(() => null));
          }
        } catch { /* popup request without a frame yet */ }
      });
      await page.click('[data-site="fixture"] [data-action="embed"]');
      // Chromium names a cross-origin blocked frame by its origin only (path stripped), so the refusal
      // is matched to the fixture's origin and the response to the exact fixture URL.
      await waitFor(() => policyRefusals(seen, extOrigin).length > 0, { timeoutMs: 10000, what: 'policy refusal for the fixture embed' }).catch(() => {});
      await sleep(300);
      const frame = page.frames().find((f) => f !== page.mainFrame());
      const frameText = await frame.evaluate(() => document.body ? document.body.innerText : '').catch((e) => `inaccessible: ${e.message.split('\n')[0]}`);
      const embedDocs = (await Promise.all(docResponses)).filter(Boolean).filter((d) => d.url === extUrl);
      const embedRefusals = policyRefusals(seen, extOrigin);
      const verdict = frameRefusalVerdict({ docResponse: embedDocs[0], refusals: embedRefusals, frameUrl: frame.url() });
      obs.embed = { fixtureUrl: extUrl, frameUrl: frame.url(), documentResponses: embedDocs.slice(0, 2), browserRefusals: embedRefusals.slice(0, 3), verdict, loadedFixtureContent: String(frameText).includes('frame-restricted fixture') };
      assert.ok(verdict.enforced, `fixture frame policy enforced by the browser: ${verdict.reasons.join('; ')}`);
      assert.equal(obs.embed.loadedFixtureContent, false, 'the frame really refused the site');
      // Positive control: the same fixture origin WITHOUT a policy renders inside a frame, and no
      // refusal is reported for it.
      const openUrl = `${extOrigin}/unrestricted`;
      const refusalsBefore = policyRefusals(seen, extOrigin).length;
      await page.evaluate((u) => { const f = document.createElement('iframe'); f.name = 'vc-unrestricted'; f.src = u; document.body.appendChild(f); }, openUrl);
      await waitFor(() => page.frames().some((f) => f.name() === 'vc-unrestricted' && f.url() === openUrl), { timeoutMs: 5000, what: 'unrestricted frame loaded' });
      const okFrame = page.frames().find((f) => f.name() === 'vc-unrestricted');
      await okFrame.waitForSelector('#ext', { timeout: 5000 });
      const okText = await okFrame.evaluate(() => document.body.innerText);
      const okDocs = (await Promise.all(docResponses)).filter(Boolean).filter((d) => d.url === openUrl);
      await sleep(300);
      const okVerdict = frameRefusalVerdict({ docResponse: okDocs[0], refusals: policyRefusals(seen, extOrigin).slice(refusalsBefore), frameUrl: okFrame.url() });
      obs.positiveControl = { url: openUrl, frameUrl: okFrame.url(), frameText: okText.slice(0, 60), documentResponse: okDocs[0] || null, verdict: okVerdict };
      assert.match(okText, /unrestricted fixture/, 'an unrestricted fixture renders framed');
      assert.equal(okVerdict.enforced, false, 'no policy enforcement is reported for the unrestricted frame');
      // Negative control: a network-failed embed (closed port) also ends at an error document, and
      // is not counted as policy enforcement.
      const deadOrigin = `http://ext-fixture.localhost:${await freePort()}`;
      await page.evaluate((u) => { const f = document.createElement('iframe'); f.name = 'vc-dead'; f.src = u; document.body.appendChild(f); }, `${deadOrigin}/landing`);
      await sleep(1500);
      const deadFrame = page.frames().find((f) => f.name() === 'vc-dead');
      const deadDocs = (await Promise.all(docResponses)).filter(Boolean).filter((d) => d.url.startsWith(deadOrigin));
      const deadVerdict = frameRefusalVerdict({ docResponse: deadDocs[0], refusals: policyRefusals(seen, deadOrigin), frameUrl: deadFrame ? deadFrame.url() : null });
      obs.negativeControl = { url: `${deadOrigin}/landing`, frameUrl: deadFrame ? deadFrame.url() : null, verdict: deadVerdict };
      assert.equal(deadVerdict.enforced, false, 'a network-failed embed is not counted as policy enforcement');
      assert.ok(deadVerdict.reasons.includes('no document response for the frame'), 'negative control fails for the right reason');
      obs.chromium = ctx.chromiumVersion; obs.platform = `${process.platform} ${require('os').release()} ${process.arch}`;
      // Explicit Open in browser.
      const n = sink.length;
      const [popup] = await Promise.all([bctx.waitForEvent('page'), page.click('[data-site="fixture"] [data-action="open"]')]);
      await popup.waitForLoadState();
      const popupView = await popup.evaluate(() => ({ opener: window.opener === null, title: document.title, referrer: document.referrer, storage: localStorage.getItem('matrix-control-token') }));
      const state = await page.textContent('[data-site="fixture"] .state');
      const navReq = sink.slice(n)[0];
      obs.open = { popupUrl: popup.url(), popupView, sinkRequest: navReq, demoState: state };
      assert.equal(popup.url(), extUrl);
      assert.equal(popupView.opener, true); assert.equal(popupView.title, 'opener=null'); assert.equal(popupView.referrer, '');
      assert.equal(navReq.referer, null, 'no Referer reached the fixture sink');
      assert.equal(navReq.cookie, null);
      assert.ok(!JSON.stringify(sink).includes('CONTROL_CANARY') && !JSON.stringify(sink).toLowerCase().includes('x-matrix'));
      assert.match(state, /Opened externally: outcome unknown/);
      assert.doesNotMatch(state, /rendered|synchroni[sz]ed|closed/i);
      await popup.close();
      // Local output: Open in browser uses a freshly issued isolated gateway URL, not the upstream.
      const appReqs = app.requests.length;
      const [p2] = await Promise.all([bctx.waitForEvent('page'), page.click('[data-output="a"] [data-action="open"]')]);
      await p2.waitForLoadState();
      const p2View = await p2.evaluate(() => ({ opener: window.opener === null, url: location.href, referrer: document.referrer }));
      obs.localOpen = { url: p2View.url, opener: p2View.opener, referrer: p2View.referrer, upstreamRequests: app.requests.slice(appReqs).map((r) => ({ url: r.url, referer: r.referer, host: r.host })) };
      assert.equal(p2View.url, spike.gateway.output('a').origin + '/');
      assert.notEqual(new URL(p2View.url).host, new URL(app.target).host);
      assert.equal(p2View.opener, true); assert.equal(p2View.referrer, '');
      await p2.close();
      // Source: the window.open result is not retained and noopener/noreferrer are requested.
      const src = fs.readFileSync(path.join(ROOT, 'server', 'lib', 'visual', 'demo', 'demo.js'), 'utf8');
      const opens = (src.match(/[^\n]*window\.open\([^\n]*/g) || []).map((l) => l.trim());
      obs.sourceWindowOpen = opens.map((l) => l.trim());
      assert.equal(opens.length, 1);
      assert.match(opens[0], /^window\.open\(url, '_blank', 'noopener,noreferrer'\);$/);
    } finally { await bctx.close(); await spike.close(); await app.close(); ext.closeAllConnections(); ext.close(); }
  });
}

function headPolicy(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0 visual-spike-check' } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, xfo: res.headers['x-frame-options'] || null, csp: res.headers['content-security-policy'] || null, location: res.headers.location || null });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ error: e.message }));
  });
}

// A frame policy counts as enforced only on the browser's own evidence: the frame's actual document
// response (2xx/3xx) carried a restrictive X-Frame-Options or frame-ancestors policy, Chromium logged a
// refusal naming that policy for that URL, and the frame was replaced by its error document. A
// network failure also ends at chrome-error://, but has no document response and no policy refusal.
// Chromium reports the refusal as a structured DevTools issue (ContentSecurityPolicyIssue with the
// violated directive) and as a security log line; wording of the line differs between versions.
const REFUSAL_PATTERNS = [
  [/Refused to display '([^']+)' in a frame because it set 'X-Frame-Options' to '([^']+)'/, 'x-frame-options'],
  [/Refused to frame '([^']+)' because an ancestor violates the following Content Security Policy directive: "(frame-ancestors[^"]*)"/, 'frame-ancestors'],
  [/Framing '([^']+)' violates the following Content Security Policy directive: "(frame-ancestors[^"]*)"/, 'frame-ancestors'],
];
function policyRefusals(seen, origin) {
  const out = [];
  for (const issue of seen.issues) {
    if (issue.violatedDirective === 'frame-ancestors' && !issue.isReportOnly && String(issue.blockedURL).startsWith(origin)) {
      out.push({ source: 'devtools-issue', policy: 'frame-ancestors', url: issue.blockedURL });
    }
  }
  for (const text of seen.messages) {
    for (const [re, policy] of REFUSAL_PATTERNS) {
      const m = re.exec(text);
      if (m && m[1].startsWith(origin)) out.push({ source: 'browser-log', policy, value: m[2], url: m[1] });
    }
  }
  return out;
}
function restrictivePolicy(headers) {
  const xfo = (headers['x-frame-options'] || '').trim().toLowerCase();
  const fa = (/frame-ancestors[^;]*/i.exec(headers['content-security-policy'] || '') || [''])[0].trim();
  return { xfo: xfo || null, frameAncestors: fa || null, restrictive: xfo === 'deny' || xfo === 'sameorigin' || /frame-ancestors\s+'none'/i.test(fa) };
}
function frameRefusalVerdict({ docResponse, refusals, frameUrl }) {
  const reasons = [];
  if (!docResponse) reasons.push('no document response for the frame');
  else {
    if (!(docResponse.status >= 200 && docResponse.status < 400)) reasons.push(`document status ${docResponse.status}`);
    if (!docResponse.policy.restrictive) reasons.push('document response has no restrictive frame policy');
  }
  if (!refusals.length) reasons.push('no policy-specific refusal from the browser');
  if (!/^chrome-error:/.test(frameUrl || '')) reasons.push(`frame not replaced by an error document (${frameUrl})`);
  return { enforced: reasons.length === 0, reasons };
}

// Browser-side refusal evidence: Chromium's own log and its DevTools CSP issues for this page.
async function browserMessages(bctx, page) {
  const seen = { messages: [], issues: [] };
  const cdp = await bctx.newCDPSession(page);
  cdp.on('Log.entryAdded', (e) => seen.messages.push(e.entry.text));
  cdp.on('Audits.issueAdded', (e) => {
    const d = e.issue && e.issue.code === 'ContentSecurityPolicyIssue' && e.issue.details.contentSecurityPolicyIssueDetails;
    if (d) seen.issues.push({ blockedURL: d.blockedURL, violatedDirective: d.violatedDirective, isReportOnly: d.isReportOnly });
  });
  await cdp.send('Log.enable');
  await cdp.send('Audits.enable');
  return seen;
}

async function publicExternal(check, ctx) {
  await check('Browser::public_external', async (obs) => {
    const candidates = ['https://github.com/', 'https://www.google.com/', 'https://www.apple.com/'];
    const probes = [];
    let chosen = null;
    for (const url of candidates) {
      const p = await headPolicy(url);
      probes.push({ url, ...p, csp: p.csp && (/frame-ancestors[^;]*/.exec(p.csp) || [null])[0] });
      if (!p.error && p.status < 400 && (p.xfo || (p.csp && /frame-ancestors/.test(p.csp)))) { chosen = url; break; }
    }
    obs.policyProbes = probes;
    assert.ok(chosen, 'a publicly reachable frame-restricted site is available');
    const app = await startDemoApp({ name: 'A' });
    const spike = await createSpike({ registrations: [{ id: 'a', target: app.target }], externalSites: [{ id: 'public', url: chosen }], log: () => {} });
    ctx.redactor.add(spike.pairingSecret);
    const bctx = await ctx.browser.newContext();
    try {
      const page = await bctx.newPage();
      await pairDemo(page, spike);
      await page.evaluate(() => localStorage.setItem('matrix-control-token', 'CONTROL_CANARY'));
      const messages = await browserMessages(bctx, page);
      const chosenOrigin = new URL(chosen).origin;
      const docResponses = [];
      bctx.on('response', (r) => {
        try {
          const rq = r.request();
          if (rq.resourceType() === 'document' && rq.frame() !== page.mainFrame() && r.url().startsWith(chosenOrigin)) {
            docResponses.push(r.allHeaders().then((h) => ({ url: r.url(), status: r.status(), policy: restrictivePolicy(h) })).catch(() => null));
          }
        } catch { /* popup request without a frame yet */ }
      });
      await page.click('[data-site="public"] [data-action="embed"]');
      await waitFor(() => policyRefusals(messages, chosenOrigin).length > 0, { timeoutMs: 15000, what: 'policy refusal for the public embed' }).catch(() => {});
      await sleep(500);
      const frame = page.frames().find((f) => f !== page.mainFrame());
      const embedDocs = (await Promise.all(docResponses)).filter(Boolean);
      const embedRefusals = policyRefusals(messages, chosenOrigin);
      const embedVerdict = frameRefusalVerdict({ docResponse: embedDocs[0], refusals: embedRefusals, frameUrl: frame && frame.url() });
      obs.embed = { frameUrl: frame && frame.url(), documentResponses: embedDocs.slice(0, 3), browserRefusals: embedRefusals.slice(0, 3), verdict: embedVerdict };
      assert.ok(embedVerdict.enforced, `frame policy enforced by the browser: ${embedVerdict.reasons.join('; ')}`);
      // Negative control: an embed that fails at the network (closed loopback port) also ends at
      // chrome-error://, and the same verdict must not count it as policy enforcement.
      const deadOrigin = `http://127.0.0.1:${await freePort()}`;
      const deadDocs = [];
      bctx.on('response', (r) => { try { if (r.url().startsWith(deadOrigin)) deadDocs.push({ url: r.url(), status: r.status(), policy: restrictivePolicy(r.headers()) }); } catch { /* gone */ } });
      await page.evaluate((u) => { const f = document.createElement('iframe'); f.id = 'vc-dead'; f.src = `${u}/`; document.body.appendChild(f); }, deadOrigin);
      await sleep(2000);
      const deadFrame = page.frames().find((f) => f.url().startsWith('chrome-error:') && f !== frame) || page.frames().find((f) => f.name() === 'vc-dead');
      const deadVerdict = frameRefusalVerdict({ docResponse: deadDocs[0], refusals: policyRefusals(messages, deadOrigin), frameUrl: deadFrame ? deadFrame.url() : null });
      obs.negativeControl = { url: `${deadOrigin}/`, frameUrl: deadFrame ? deadFrame.url() : null, verdict: deadVerdict };
      assert.equal(deadVerdict.enforced, false, 'a network-failed embed is not counted as policy enforcement');
      assert.ok(deadVerdict.reasons.includes('no document response for the frame') && deadVerdict.reasons.includes('no policy-specific refusal from the browser'), 'negative control fails for the right reasons');
      const navHeaders = [];
      // Registered after the embed attempt, so the only navigation to the site from here on is the
      // popup's top-level one (its frame object does not exist yet when the request is issued).
      bctx.on('request', async (r) => {
        try {
          if (r.isNavigationRequest() && r.url().startsWith(new URL(chosen).origin)) navHeaders.push(await r.allHeaders());
        } catch { /* request gone */ }
      });
      const navResponses = [];
      bctx.on('response', (r) => {
        try {
          const rq = r.request();
          if (rq.isNavigationRequest() && rq.resourceType() === 'document' && r.url().startsWith(chosenOrigin)) navResponses.push({ url: r.url(), status: r.status() });
        } catch { /* gone */ }
      });
      const [popup] = await Promise.all([bctx.waitForEvent('page'), page.click('[data-site="public"] [data-action="open"]')]);
      await popup.waitForLoadState('domcontentloaded', { timeout: 20000 });
      await waitFor(() => navHeaders.length > 0 && navResponses.length > 0, { timeoutMs: 5000, what: 'public navigation request and response' });
      const view = await popup.evaluate(() => ({ opener: window.opener === null, referrer: document.referrer, origin: location.origin }));
      const shot = path.join(ctx.artifactDir, 'public-external.png');
      await popup.screenshot({ path: shot });
      const first = navHeaders[0];
      obs.open = {
        finalUrl: popup.url(), origin: view.origin, openerNull: view.opener, documentReferrer: view.referrer,
        navigationRefererHeader: first.referer || null, matrixHeaders: Object.keys(first).filter((h) => h.startsWith('x-matrix')),
        cookieHeaderHasCanary: String(first.cookie || '').includes('CONTROL_CANARY'), screenshot: path.basename(shot),
        documentResponses: navResponses.slice(0, 3),
      };
      obs.chromium = ctx.chromiumVersion; obs.platform = `${process.platform} ${require('os').release()} ${process.arch}`;
      obs.date = new Date().toISOString(); obs.chosen = chosen;
      const finalDoc = navResponses[navResponses.length - 1];
      assert.ok(finalDoc.status >= 200 && finalDoc.status < 300, `top-level document response succeeded (${finalDoc.status})`);
      assert.equal(view.origin, chosenOrigin, 'final document is on exactly the approved origin');
      assert.equal(new URL(popup.url()).origin, chosenOrigin);
      assert.equal(view.opener, true); assert.equal(view.referrer, '');
      assert.equal(first.referer, undefined, 'no Referer on the navigation request');
      assert.deepEqual(obs.open.matrixHeaders, []); assert.equal(obs.open.cookieHeaderHasCanary, false);
      assert.match(await page.textContent('[data-site="public"] .state'), /Opened externally: outcome unknown/);
    } finally { await bctx.close(); await spike.close(); await app.close(); }
  });
}

module.exports = { interactive, cookieIsolation, externalFixture, publicExternal, pairDemo, issue };
