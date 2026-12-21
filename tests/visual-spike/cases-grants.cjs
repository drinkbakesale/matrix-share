'use strict';
// Local cases: Grants::lifecycle, Grants::authority, Runtime::off_by_default.

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { ROOT, request, waitFor, sleep } = require('./lib/support.cjs');
const { startUpstream } = require('./lib/upstream.cjs');
const { bootMatrix } = require('./lib/matrix-boot.cjs');
const { gatewayWith, launch, wsAttempt, wsUrl } = require('./cases-gateway.cjs');
const { createSpike } = require(path.join(ROOT, 'server', 'lib', 'visual', 'spike.js'));

async function grantsLifecycle(check, ctx) {
  await check('Grants::lifecycle', async (obs) => {
    const up = await startUpstream({ name: 'life' });
    let clock = Date.now();
    const { gw, out, logs } = await gatewayWith([{ id: 'a', target: up.target }, { id: 'b', target: up.target }],
      { now: () => clock, ticketTtlMs: 3600000, sessionTtlMs: 7200000 });
    const secrets = [];
    try {
      obs.ttl = gw.grantTtl;
      assert.ok(gw.grantTtl.ticketMs <= 60000 && gw.grantTtl.sessionMs <= 900000, 'TTLs are clamped');
      const before = up.requests.length;
      // Valid redemption.
      const t1 = gw.issueTicket('a'); secrets.push(t1.launchUrl.split('t=')[1]);
      const ok = await request(t1.launchUrl);
      const sc = ok.headers['set-cookie'];
      obs.success = { status: ok.status, location: ok.headers.location, cacheControl: ok.headers['cache-control'], referrerPolicy: ok.headers['referrer-policy'], cookieAttributes: sc.map((v) => v.split(';').slice(1).map((s) => s.trim()).join('; ')) };
      assert.equal(ok.status, 303); assert.equal(ok.headers.location, '/');
      assert.match(ok.headers['cache-control'], /no-store/); assert.equal(ok.headers['referrer-policy'], 'no-referrer');
      assert.equal(sc.length, 1); assert.match(sc[0], /HttpOnly/); assert.doesNotMatch(sc[0], /domain=/i); assert.match(sc[0], /Max-Age=900\b/);
      const sessionValue = sc[0].split(';')[0].split('=')[1];
      secrets.push(sessionValue);
      // Race: exactly one of two simultaneous redemptions wins.
      const t2 = gw.issueTicket('a'); secrets.push(t2.launchUrl.split('t=')[1]);
      const race = await Promise.all([request(t2.launchUrl), request(t2.launchUrl)]);
      obs.race = race.map((r) => ({ status: r.status, setCookie: !!r.headers['set-cookie'] }));
      assert.equal(race.filter((r) => r.status === 303).length, 1);
      assert.equal(race.filter((r) => r.headers['set-cookie']).length, 1);
      // Failures: reused, expired, malformed, missing, duplicated, wrong-output, wrong-generation.
      const fails = {};
      fails.reused = await request(t1.launchUrl);
      const t3 = gw.issueTicket('a'); clock += 61000; fails.expired = await request(t3.launchUrl); clock -= 61000;
      fails.malformed = await request(`${out.a.origin}/__vc/launch?t=abc`);
      fails.missing = await request(`${out.a.origin}/__vc/launch`);
      const t4 = gw.issueTicket('a');
      fails.duplicated = await request(`${t4.launchUrl}&t=${t4.launchUrl.split('t=')[1]}`);
      const tb = gw.issueTicket('b');
      fails.wrongOutput = await request(`${out.a.origin}/__vc/launch?t=${tb.launchUrl.split('t=')[1]}`);
      fails.wrongOutputThenRightHost = await request(tb.launchUrl);
      const t5 = gw.issueTicket('b');
      gw.register({ id: 'b', target: up.target });
      fails.wrongGeneration = await request(t5.launchUrl);
      obs.failures = {};
      for (const [k, r] of Object.entries(fails)) {
        obs.failures[k] = { status: r.status, setCookie: r.headers['set-cookie'] || null, cacheControl: r.headers['cache-control'], referrerPolicy: r.headers['referrer-policy'] };
        assert.ok([400, 401, 403, 410].includes(r.status), `${k} refused`);
        assert.equal(r.headers['set-cookie'], undefined, `${k} mints nothing`);
        assert.match(r.headers['cache-control'], /no-store/); assert.equal(r.headers['referrer-policy'], 'no-referrer');
      }
      obs.upstreamContactsDuringLaunches = up.requests.length - before;
      assert.equal(up.requests.length, before, 'launches never reach the upstream');
      // Session TTL.
      const c = `vcgw_s=${sessionValue}`;
      assert.equal((await request(out.a.origin + '/echo', { headers: { Cookie: c } })).status, 200);
      clock += 15 * 60 * 1000 + 1000;
      obs.afterSessionTtl = (await request(out.a.origin + '/echo', { headers: { Cookie: c } })).status;
      assert.equal(obs.afterSessionTtl, 401);
      clock = Date.now();
      // Real Chromium: final URL, storage and cookie flags after a launch.
      const browserCtx = await ctx.browser.newContext();
      try {
        const page = await browserCtx.newPage();
        const t6 = gw.issueTicket('a'); secrets.push(t6.launchUrl.split('t=')[1]);
        const nav = [];
        page.on('request', (r) => nav.push(r.url()));
        await page.goto(t6.launchUrl);
        const finalUrl = page.url();
        const storage = await page.evaluate(async () => ({
          local: Object.keys(localStorage).length, session: Object.keys(sessionStorage).length,
          idb: indexedDB.databases ? (await indexedDB.databases()).length : null, documentCookie: document.cookie,
          historyLength: history.length, referrer: document.referrer,
        }));
        const cookies = await browserCtx.cookies();
        const gwCookie = cookies.find((k) => k.name === 'vcgw_s');
        secrets.push(gwCookie && gwCookie.value);
        obs.browser = { chromium: ctx.chromiumVersion, finalUrl, storage, cookie: gwCookie && { domain: gwCookie.domain, httpOnly: gwCookie.httpOnly, secure: gwCookie.secure, sameSite: gwCookie.sameSite, path: gwCookie.path } };
        assert.equal(finalUrl, out.a.origin + '/');
        assert.equal(new URL(finalUrl).search, '');
        assert.equal(storage.local, 0); assert.equal(storage.session, 0); assert.equal(storage.documentCookie, '');
        assert.ok(gwCookie && gwCookie.httpOnly && !gwCookie.domain.startsWith('.'), 'HttpOnly host-only credential');
        assert.equal(gwCookie.domain, new URL(out.a.origin).hostname);
      } finally { await browserCtx.close(); }
      // No ticket or credential reached the upstream or the gateway log.
      const upstreamText = JSON.stringify(up.requests);
      const logText = logs.join('\n');
      obs.leakScan = { upstreamRequests: up.requests.length, logLines: logs.length, secretsChecked: secrets.filter(Boolean).length };
      for (const s of secrets.filter(Boolean)) {
        assert.ok(!upstreamText.includes(s), 'credential absent upstream');
        assert.ok(!logText.includes(s), 'credential absent from logs');
      }
      obs.sampleLog = logs.slice(0, 6);
    } finally { await gw.close(); await up.close(); }
  });
}

async function grantsAuthority(check, ctx) {
  await check('Grants::authority', async (obs) => {
    const upA = await startUpstream({ name: 'A' });
    const upB = await startUpstream({ name: 'B' });
    const spike = await createSpike({ registrations: [{ id: 'a', target: upA.target }, { id: 'b', target: upB.target }], log: () => {} });
    ctx.redactor.add(spike.pairingSecret);
    try {
      const effectsBefore = ctx.matrix.effects().length;
      const api = `${spike.controlOrigin}/api/visual-spike/grants`;
      const body = JSON.stringify({ output: 'a' });
      const json = { 'Content-Type': 'application/json' };
      const issuance = {};
      issuance.missingPairing = (await request(api, { method: 'POST', headers: json, body })).status;
      issuance.wrongPairing = (await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': 'wrong' }, body })).status;
      issuance.pairingInUrl = (await request(`${api}?pairing=${spike.pairingSecret}`, { method: 'POST', headers: json, body })).status;
      issuance.foreignOrigin = (await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': spike.pairingSecret, Origin: 'http://evil.test' }, body })).status;
      issuance.previewOrigin = (await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': spike.pairingSecret, Origin: spike.gateway.output('a').origin }, body })).status;
      issuance.crossSiteNoOrigin = (await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': spike.pairingSecret, 'Sec-Fetch-Site': 'cross-site' }, body })).status;
      issuance.simpleContentType = (await request(api, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-VC-Pairing': spike.pairingSecret }, body })).status;
      issuance.unknownOutput = (await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': spike.pairingSecret }, body: JSON.stringify({ output: 'zz' }) })).status;
      const legit = await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': spike.pairingSecret, Origin: spike.controlOrigin }, body });
      issuance.legitimateBrowserOrigin = legit.status;
      issuance.legitimateNonBrowser = (await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': spike.pairingSecret }, body })).status;
      obs.issuance = issuance;
      assert.deepEqual([issuance.missingPairing, issuance.wrongPairing, issuance.pairingInUrl], [401, 401, 401]);
      assert.deepEqual([issuance.foreignOrigin, issuance.previewOrigin, issuance.crossSiteNoOrigin], [403, 403, 403]);
      assert.equal(issuance.simpleContentType, 415); assert.equal(issuance.unknownOutput, 404);
      assert.equal(issuance.legitimateBrowserOrigin, 200); assert.equal(issuance.legitimateNonBrowser, 200);
      const launchUrl = JSON.parse(legit.body).launchUrl;
      const lr = await request(launchUrl);
      const cookie = lr.headers['set-cookie'][0].split(';')[0];
      const value = cookie.split('=')[1];
      const aOrigin = spike.gateway.output('a').origin; const bOrigin = spike.gateway.output('b').origin;
      const misuse = {};
      misuse.asPairing = (await request(api, { method: 'POST', headers: { ...json, 'X-VC-Pairing': value }, body })).status;
      misuse.asPairingCookie = (await request(api, { method: 'POST', headers: { ...json, Cookie: cookie }, body })).status;
      misuse.asEinkBearerMain = (await request(`${ctx.matrix.origin}/api/eink/v1/snapshot`, { headers: { Authorization: `Bearer ${value}` } })).status;
      misuse.asEinkBearerTls = (await request(`https://127.0.0.1:${ctx.matrix.tlsPort}/api/eink/v1/snapshot`, { tls: true, headers: { Authorization: `Bearer ${value}` } })).status;
      misuse.asMatrixCookie = (await request(`${ctx.matrix.origin}/api/eink/v1/snapshot`, { headers: { Cookie: cookie } })).status;
      misuse.onOtherOutput = (await request(`${bOrigin}/echo`, { headers: { Cookie: cookie } })).status;
      const wrongWs = await wsAttempt(wsUrl(aOrigin, '/socket'), { cookie, origin: bOrigin });
      misuse.wrongOriginWs = wrongWs.status || wrongWs.outcome;
      const nB = upB.requests.length;
      const sub = await request(`${aOrigin}/echo?output=b`, { headers: { Cookie: cookie, 'X-VC-Output': 'b', 'X-Forwarded-Host': new URL(bOrigin).host } });
      misuse.lookupSubstitution = { status: sub.status, answeredBy: JSON.parse(sub.body).app };
      misuse.guessedHostNoGrant = (await request(`${bOrigin}/echo`)).status;
      misuse.guessedIdHost = (await request(`http://vc-b-000000.localhost:${spike.gatewayPort}/echo`, { headers: { Cookie: cookie } })).status;
      // Upstream attempt to overwrite the gateway credential is stripped; the real one keeps working.
      const overwrite = await request(`${aOrigin}/set?name=vcgw_s&v=EVIL`, { headers: { Cookie: cookie } });
      misuse.upstreamOverwriteSetCookie = overwrite.headers['set-cookie'] || null;
      misuse.afterOverwrite = (await request(`${aOrigin}/echo`, { headers: { Cookie: cookie } })).status;
      obs.misuse = misuse;
      for (const k of ['asPairing', 'asPairingCookie', 'asEinkBearerMain', 'asEinkBearerTls', 'asMatrixCookie', 'onOtherOutput', 'guessedHostNoGrant']) {
        assert.ok([400, 401, 403, 404, 410].includes(misuse[k]), `${k} denied (${misuse[k]})`);
      }
      assert.equal(misuse.guessedIdHost, 404);
      assert.equal(misuse.wrongOriginWs, 403);
      assert.deepEqual(misuse.lookupSubstitution, { status: 200, answeredBy: 'A' });
      assert.equal(upB.requests.length, nB, 'B upstream never contacted by A-scoped traffic');
      assert.equal(misuse.upstreamOverwriteSetCookie, null);
      assert.equal(misuse.afterOverwrite, 200);
      obs.controlEffects = ctx.matrix.effects().slice(effectsBefore);
      assert.deepEqual(obs.controlEffects, [], 'no Matrix control effects');
    } finally { await spike.close(); await upA.close(); await upB.close(); }
  });
}

async function offByDefault(check) {
  await check('Runtime::off_by_default', async (obs) => {
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server', 'server.js'), 'utf8');
    obs.serverRequiresFromVisual = [...serverSrc.matchAll(/require\('\.\/lib\/visual\/([^']+)'\)/g)].map((m) => m[1]);
    assert.deepEqual(obs.serverRequiresFromVisual, ['ingress-guard'], 'Matrix loads only the ingress guard');
    const m = await bootMatrix({ tls: false });
    let spikeProc = null;
    try {
      obs.defaultListeners = m.listeners();
      assert.deepEqual(obs.defaultListeners, [`*:${m.port}`], 'one listener: the existing one');
      const probes = {};
      for (const [label, [p, method, host]] of Object.entries({
        launch: ['/__vc/launch?t=' + 'x'.repeat(43), 'GET', null], grants: ['/api/visual-spike/grants', 'POST', null],
        outputs: ['/api/visual-spike/outputs', 'GET', null], previewHost: ['/', 'GET', `vc-a-000000.localhost:${m.port}`],
        previewHostLaunch: ['/__vc/launch?t=x', 'GET', `vc-a-000000.localhost:${m.port}`],
      })) {
        const r = await request(`${m.origin}${p}`, { method, headers: host ? { Host: host } : {}, body: method === 'POST' ? '{}' : undefined });
        probes[label] = { status: r.status, servedSpike: /launch ticket|pairing required|preview session|launch request|unknown preview host/i.test(r.body) };
      }
      obs.defaultProbes = probes;
      assert.equal(probes.launch.status, 404); assert.equal(probes.grants.status, 404); assert.equal(probes.outputs.status, 404);
      assert.ok(Object.values(probes).every((p) => !p.servedSpike));
      // The spike runs only when started explicitly, and binds loopback only.
      spikeProc = spawn(process.execPath, [path.join(ROOT, 'scripts', 'visual-spike'), '--json'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let out = '';
      spikeProc.stdout.on('data', (d) => { out += d; });
      const info = await waitFor(() => { try { return JSON.parse(out.split('\n')[0]); } catch { return null; } }, { timeoutMs: 10000, what: 'spike start' });
      const listeners = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(spikeProc.pid), '-iTCP', '-sTCP:LISTEN', '-F', 'n'], { encoding: 'utf8' })
        .split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1));
      let children = '';
      try { children = execFileSync('/usr/bin/pgrep', ['-P', String(spikeProc.pid)], { encoding: 'utf8' }).trim(); } catch { children = ''; }
      const mode = (fs.statSync(info.pairingCodeFile).mode & 0o777).toString(8);
      const secret = fs.readFileSync(info.pairingCodeFile, 'utf8').trim();
      const api = `${info.control}api/visual-spike/grants`;
      const j = { 'Content-Type': 'application/json' };
      const unpaired = await request(api, { method: 'POST', headers: j, body: JSON.stringify({ output: 'one' }) });
      const paired = await request(api, { method: 'POST', headers: { ...j, 'X-VC-Pairing': secret }, body: JSON.stringify({ output: 'one' }) });
      const oneOrigin = info.outputs.find((o) => o.id === 'one').origin;
      const noGrant = await request(`${oneOrigin}/`);
      const lr = await request(JSON.parse(paired.body).launchUrl);
      const ck = lr.headers['set-cookie'][0].split(';')[0];
      const controlViaPreview = await request(`${oneOrigin}/api/visual-spike/grants`, { method: 'POST', headers: { ...j, Cookie: ck, 'X-VC-Pairing': secret }, body: '{}' });
      const controlHostOnGateway = await request(`http://127.0.0.1:${info.gatewayPort}/api/visual-spike/outputs`, { headers: { 'X-VC-Pairing': secret } });
      obs.spike = {
        listeners, childProcesses: children || 'none', pairingFileMode: mode,
        issuance: { unpaired: unpaired.status, paired: paired.status }, contentWithoutGrant: noGrant.status,
        controlRouteViaPreviewHost: { status: controlViaPreview.status, answeredBy: (() => { try { return JSON.parse(controlViaPreview.body).app; } catch { return null; } })() },
        controlRouteOnGatewayPort: controlHostOnGateway.status,
      };
      // Gateway, control page and the launcher's two in-process demo apps: all loopback.
      assert.ok(listeners.length === 4 && listeners.every((l) => l.startsWith('127.0.0.1:')), 'spike binds loopback only');
      assert.equal(children, '', 'the spike launches no app processes');
      assert.equal(mode, '600');
      assert.equal(unpaired.status, 401); assert.equal(paired.status, 200); assert.equal(noGrant.status, 401);
      assert.equal(obs.spike.controlRouteViaPreviewHost.answeredBy, 'one', 'a preview host only reaches its own upstream app');
      assert.equal(controlHostOnGateway.status, 404);
      obs.matrixEffects = m.effects().filter((l) => !l.includes('sound-server') && !l.includes('whisper'));
      assert.deepEqual(obs.matrixEffects, []);
    } finally {
      if (spikeProc) { try { process.kill(-spikeProc.pid, 'SIGTERM'); } catch { /* gone */ } await sleep(300); try { process.kill(-spikeProc.pid, 'SIGKILL'); } catch { /* gone */ } }
      await m.stop();
    }
  });
}

module.exports = { grantsLifecycle, grantsAuthority, offByDefault, launch };
