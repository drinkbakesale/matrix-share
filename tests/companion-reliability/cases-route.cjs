'use strict';
// Companion::client_routing and Companion::helper_restart.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const http = require('http');
const R = require('./rig.cjs');
const { L, within, sleep, ROOT, startHelper } = R;

const O = (id, port) => `http://vc-shell-${id}.localhost:${port}`;
const STUDIO = O('0123456789', 7790); const MACBOOK = O('abcdef0123', 7791); const MACBOOK2 = O('abcdef0124', 7792);
const rawGet = (port, host, pathName, headers = {}, family = 4, address) => new Promise(resolve => {
  const req = http.request({ host: address || (family === 6 ? '::1' : '127.0.0.1'), port, path: pathName, method: 'GET', headers: { host, ...headers } }, res => {
    let body = ''; res.on('data', d => { body += d; }); res.on('end', () => { let json = null; try { json = JSON.parse(body); } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, json, body }); });
  });
  req.on('error', e => resolve({ error: e.code || e.message })); req.end();
});

async function client_routing(E) {
  const r = R.recorder('Companion::client_routing'); const c = await E.rig('client_routing', { extension: false, trustedHosts: 'macbook-view.example.ts.net' });
  const { resolveCompanionConfig, validShellOrigin } = require(path.join(ROOT, 'server/lib/companion-config.js'));
  const servers = [];
  try {
    // ---- the mounted production handler, on a dual-stack listener (real loopback v4/v6/mapped peers)
    const express = require(require.resolve('express', { paths: [ROOT] }));
    const env = { MATRIX_VISUAL_ENABLED: '1', MATRIX_COMPANION_SHELL_ORIGIN: STUDIO, MATRIX_COMPANION_CLIENTS: JSON.stringify({ studio: STUDIO, macbook: MACBOOK, macbook2: MACBOOK2, broken: `${MACBOOK}/x?y=1` }) };
    const app = express(); require(path.join(ROOT, 'server/lib/companion-config.js')).mount(app, { env });
    const srv = http.createServer(app); servers.push(srv);
    await new Promise(res => srv.listen(0, '::', res)); const port = srv.address().port;
    const get = (host, q = '', headers = {}, fam = 4, addr) => rawGet(port, host, `/api/companion/config${q}`, headers, fam, addr);

    const loop4 = await get(`127.0.0.1:${port}`);
    r.ok('direct IPv4 loopback + loopback Host gets the legacy Studio origin', loop4.json && loop4.json.enabled === true && loop4.json.shellOrigin === STUDIO, JSON.stringify(loop4.json));
    const loop6 = await get(`[::1]:${port}`, '', {}, 6);
    r.ok('direct IPv6 loopback + loopback Host gets the legacy Studio origin', loop6.json && loop6.json.shellOrigin === STUDIO, JSON.stringify(loop6.json || loop6));
    const named = await get(`localhost:${port}`);
    r.ok('the localhost Host name is accepted for a loopback peer (IPv4-mapped peer on the dual-stack listener)', named.json && named.json.shellOrigin === STUDIO, JSON.stringify(named.json));
    const magic = await get(`studio-mac.example.ts.net:${port}`);
    r.ok('a loopback peer with a remote MagicDNS Host is NOT local: setup required, never the Studio origin', magic.json && magic.json.enabled === false && magic.json.shellOrigin === null && magic.json.reason === 'client_required', JSON.stringify(magic.json));
    const spoof = await get(`studio-mac.example.ts.net:${port}`, '', { 'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost', forwarded: 'for=127.0.0.1;host=localhost', 'x-real-ip': '127.0.0.1' });
    r.ok('spoofed X-Forwarded-*/Forwarded/X-Real-IP headers cannot enable the local fallback', spoof.json && spoof.json.enabled === false && spoof.json.shellOrigin === null, JSON.stringify(spoof.json));
    const lan = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
    if (lan) {
      const real = await get(`${lan.address}:${port}`, '', {}, 4, lan.address);
      r.ok(`a REAL non-loopback peer (this machine's ${lan.address}) without a profile is setup-required`, real.json && real.json.enabled === false && real.json.reason === 'client_required', JSON.stringify(real.json || real));
      const real2 = await get(`${lan.address}:${port}`, '?client=macbook', {}, 4, lan.address);
      r.ok('and with an explicit profile it gets that profile\'s own helper origin', real2.json && real2.json.shellOrigin === MACBOOK, JSON.stringify(real2.json || real2));
    } else r.ok('no non-loopback interface on this machine: real non-loopback peer subcase covered by the resolver-level Tailscale peer below only', true);
    const ts = resolveCompanionConfig({ env, peer: '100.101.102.103', host: 'studio.tail1234.ts.net:7778' });
    r.ok('[simulated peer 100.x] a Tailscale-range peer without a profile is setup-required', ts.enabled === false && ts.reason === 'client_required' && ts.shellOrigin === null, JSON.stringify(ts));
    const m1 = await get(`studio.ts.net:${port}`, '?client=macbook'); const m2 = await get(`studio.ts.net:${port}`, '?client=macbook2');
    r.ok('two remote profile ids select their own distinct stable helper origins', m1.json.shellOrigin === MACBOOK && m2.json.shellOrigin === MACBOOK2 && m1.json.shellOrigin !== m2.json.shellOrigin, JSON.stringify([m1.json, m2.json]));
    const unk = await get(`studio.ts.net:${port}`, '?client=nobody');
    r.ok('an unknown profile id is disabled with a setup explanation and no origin', unk.json.enabled === false && unk.json.shellOrigin === null && unk.json.reason === 'unknown_client' && /MATRIX_COMPANION_CLIENTS/.test(unk.json.setup), JSON.stringify(unk.json));
    const unkLocal = await get(`127.0.0.1:${port}`, '?client=nobody');
    r.ok('an unknown id from a local peer does not fall back to Studio either', unkLocal.json.enabled === false && unkLocal.json.shellOrigin === null, JSON.stringify(unkLocal.json));
    const bad = await get(`studio.ts.net:${port}`, '?client=broken');
    r.ok('a profile whose configured origin has a path/query is rejected, not served', bad.json.enabled === false && bad.json.reason === 'invalid_config', JSON.stringify(bad.json));
    const arr = await get(`studio.ts.net:${port}`, '?client=a&client=b');
    r.ok('a repeated client parameter is refused', arr.json.enabled === false, JSON.stringify(arr.json));
    const injected = await get(`studio.ts.net:${port}`, `?client=${encodeURIComponent('http://evil.example/')}`);
    r.ok('a client parameter can never carry a destination URL', injected.json.enabled === false && injected.json.shellOrigin === null, JSON.stringify(injected.json));

    // invalid origins, one by one (legacy variable and profile map)
    const invalid = { credentials: 'http://u:p@vc-shell-0123456789.localhost:7790', path: `${STUDIO}/shell`, query: `${STUDIO}?a=1`, fragment: `${STUDIO}#x`, nonShellHost: 'http://example.com:7790', wrongLabel: 'http://vc-out-0123456789.localhost:7790', shortNonce: 'http://vc-shell-012345678.localhost:7790', https: 'https://vc-shell-0123456789.localhost:7790', portZero: 'http://vc-shell-0123456789.localhost:0', portTooBig: 'http://vc-shell-0123456789.localhost:65536', noPort: 'http://vc-shell-0123456789.localhost', port80: 'http://vc-shell-0123456789.localhost:80', loopbackIp: 'http://127.0.0.1:7790', tailnetIp: 'http://100.101.102.103:7790' };
    const rejected = Object.entries(invalid).filter(([, v]) => validShellOrigin(v) !== null).map(([k]) => k);
    r.eq('every invalid origin shape is rejected by the validator', rejected, []);
    const notRefused = [];
    for (const [k, v] of Object.entries(invalid)) {
      const out = resolveCompanionConfig({ env: { MATRIX_VISUAL_ENABLED: '1', MATRIX_COMPANION_SHELL_ORIGIN: v }, peer: '127.0.0.1', host: 'localhost:7778' });
      if (out.enabled !== false || out.shellOrigin !== null || out.reason !== 'invalid_config') notRefused.push(`${k}: ${JSON.stringify(out)}`);
      const viaProfile = resolveCompanionConfig({ env: { MATRIX_VISUAL_ENABLED: '1', MATRIX_COMPANION_CLIENTS: JSON.stringify({ x: v }) }, peer: '9.9.9.9', host: 'h', clientId: 'x' });
      if (viaProfile.enabled !== false || viaProfile.shellOrigin !== null) notRefused.push(`profile ${k}: ${JSON.stringify(viaProfile)}`);
    }
    r.eq(`each of the ${Object.keys(invalid).length} invalid origin shapes is refused (disabled/invalid_config) as the legacy variable AND as a profile`, notRefused, []);
    const off = resolveCompanionConfig({ env: { ...env, MATRIX_VISUAL_ENABLED: '0' }, peer: '127.0.0.1', host: 'localhost' });
    r.ok('visual flag off is disabled for local and profile requests', off.enabled === false && resolveCompanionConfig({ env: { ...env, MATRIX_VISUAL_ENABLED: '0' }, peer: '1.2.3.4', host: 'x', clientId: 'macbook' }).enabled === false, JSON.stringify(off));
    const badJson = resolveCompanionConfig({ env: { ...env, MATRIX_COMPANION_CLIENTS: '{nope' }, peer: '1.2.3.4', host: 'x', clientId: 'macbook' });
    r.ok('malformed MATRIX_COMPANION_CLIENTS is disabled/invalid_config', badJson.enabled === false && badJson.reason === 'invalid_config', JSON.stringify(badJson));
    const all = [loop4, loop6, named, magic, spoof, m1, m2, unk, bad, arr, injected];
    r.ok('every response is Cache-Control: no-store', all.every(x => /no-store/.test((x.headers || {})['cache-control'] || '')), JSON.stringify(all.map(x => (x.headers || {})['cache-control'])));
    r.ok('no response carries a credential or token', all.every(x => !/mv[bc]_[0-9a-f]{8}|token|secret|password/i.test(x.body || '')), '');

    // ---- two real helpers = two "computers"; two browser contexts selecting their own profile
    const helper2 = await startHelper(c.rig, 'macbook'); const st2 = await helper2.start();
    r.ok('a second, separate helper process (the MacBook stand-in) starts on its own origin', st2.ok && helper2.shellOrigin !== c.helper.shellOrigin, JSON.stringify(st2).slice(0, 200));
    c.cfgEnv.MATRIX_COMPANION_CLIENTS = JSON.stringify({ studio: c.helper.shellOrigin, macbook: helper2.shellOrigin });
    await c.addSession('sA'); const f = await c.makeGroup(['/a-1'], 100);
    await c.report('sA', f.tabIds.map((id, i) => ({ tabId: id, url: f.urls[i], title: 'a' })), f.gid);

    // context 1: the Studio's own browser (loopback Host): legacy default -> Studio helper
    const d1 = await c.openDesktop(); await c.rowReady(d1, 'sA');
    const pop1 = c.ctx.waitForEvent('page'); await c.clickRow(d1, 'sA'); const s1 = await pop1; await s1.waitForSelector('#companion', { timeout: 20000 });
    r.ok('context 1 (loopback, no profile) opened the Studio helper origin', s1.url().startsWith(c.helper.shellOrigin), s1.url());
    const sessionOk1 = await within(async () => (await c.shellList(s1)).length >= 1, 10000, 'studio shell has session data');
    r.ok('and its shell reached session data through that helper', sessionOk1.ok, sessionOk1.error);

    // context 2: ANOTHER browser instance that reaches Matrix by a MagicDNS name (host-resolver mapping onto loopback = the
    // simulated remote transport) and selects the macbook profile; its own isolated profile/storage.
    const b2 = await c.pw.chromium.launch({ channel: 'chromium', args: [`--host-resolver-rules=MAP macbook-view.example.ts.net 127.0.0.1`] }); c.rig.cleanup.push(() => b2.close());
    const ctx2 = await b2.newContext();
    const remoteBase = `http://macbook-view.example.ts.net:${c.env.port}`;
    const pre = await ctx2.newPage(); await pre.goto(`${remoteBase}/desktop.html`); await pre.waitForFunction(() => typeof MatrixCompanion !== 'undefined');
    const preInfo = await pre.evaluate(() => MatrixCompanion.info());
    r.ok('context 2 (remote Host, no profile yet) is told setup is required and uses no helper', preInfo.enabled === false && preInfo.reason === 'client_required' && !preInfo.shellOrigin, JSON.stringify(preInfo));
    const preBtn = await pre.evaluate(() => { const b = document.getElementById('companion-open'); return { hidden: b.hidden, text: b.textContent, state: b.dataset.state }; });
    r.ok('the desktop shows a Choose companion computer control (not a broken Open companion)', preBtn.state === 'setup' && !preBtn.hidden, JSON.stringify(preBtn));
    await pre.close();
    const d2 = await ctx2.newPage(); await d2.goto(`${remoteBase}/desktop.html?companionClient=macbook`);
    await d2.waitForFunction(() => typeof MatrixCompanion !== 'undefined' && MatrixCompanion.info().enabled, null, { timeout: 15000 });
    r.ok('context 2 with its profile selected gets the MacBook helper origin', (await d2.evaluate(() => MatrixCompanion.info().shellOrigin)) === helper2.shellOrigin, '');
    await d2.waitForSelector('.project-item[data-session="sA"]', { timeout: 20000 });
    const net2 = []; ctx2.on('response', rs => { if (rs.url().startsWith(helper2.shellOrigin)) net2.push({ u: rs.url().replace(/\?.*/, '').slice(0, 120), s: rs.status() }); });
    const pop2 = ctx2.waitForEvent('page'); await d2.click('.project-item[data-session="sA"] .project-content'); let s2 = await pop2;
    // One intermittent stall of the very first load of a helper origin in this second browser instance was seen once in a full
    // run (not reproducible alone). The product's answer is its bounded timeout and an explicit retry; take exactly that path,
    // once, and say so in the evidence.
    let retried = false;
    try { await s2.waitForSelector('#companion', { timeout: 15000 }); } catch {
      retried = true; await within(async () => (await d2.evaluate(() => MatrixCompanion.state())) === 'unavailable', 10000, 'bounded timeout');
      const popRetry = ctx2.waitForEvent('page'); await d2.click('#companion-open'); s2 = await popRetry; await s2.waitForSelector('#companion', { timeout: 20000 });
    }
    r.ok(`context 2's shell rendered${retried ? ' after ONE explicit retry (the first load stalled and hit the bounded timeout)' : ' on the first attempt'}`, (await s2.locator('#companion').count()) > 0, s2.url());
    r.ok('context 2 opened the MacBook helper origin (distinct from Studio)', s2.url().startsWith(helper2.shellOrigin) && !s2.url().startsWith(c.helper.shellOrigin), s2.url());
    await within(async () => net2.some(x => /__vc\/api\/session/.test(x.u) && x.s === 200), 15000, 'session lookup through helper 2');
    r.ok('and reached session data through helper 2 (200 on its session lookup)', net2.some(x => /__vc\/api\/session/.test(x.u) && x.s === 200), JSON.stringify(net2.slice(0, 6)));
    r.ok('the two contexts used different real helper processes', helper2.child.pid !== c.helper.child.pid, '');
    await d2.reload(); await d2.waitForFunction(() => typeof MatrixCompanion !== 'undefined' && MatrixCompanion.info().enabled, null, { timeout: 15000 });
    r.ok('the profile choice survives a desktop reload (stored per Matrix origin, no query string needed)', (await d2.evaluate(() => MatrixCompanion.info().shellOrigin)) === helper2.shellOrigin, '');
    r.ok('the browser preference holds a profile id only, never a token or URL', await d2.evaluate(() => Object.entries(localStorage).filter(([k]) => /companion/.test(k)).every(([, v]) => /^[a-z0-9_-]{1,32}$/.test(v))), '');
    await c.shot(s2, 'client_routing', 'macbook-shell'); await c.shot(s1, 'client_routing', 'studio-shell');
    await ctx2.close();
  } finally { for (const s of servers) { try { s.closeAllConnections && s.closeAllConnections(); s.close(); } catch { /* closing */ } } await E.save(c, 'client_routing'); await c.close(); }
  return r.result();
}

// A TCP listener that holds a port, for the occupied-port subcases.
const hold = (port, host) => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen({ port, host }, () => resolve(s)); });
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '::1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function helper_restart(E) {
  const r = R.recorder('Companion::helper_restart'); const c = await E.rig('helper_restart');
  const held = [];
  try {
    const modeOf = f => (fs.statSync(f).mode & 0o777).toString(8);
    const cliStatus = async cfg => { const o = await L.runNode(path.join(ROOT, 'scripts/matrix-companion'), ['status', '--config', cfg, '--json'], { env: { HOME: c.w.fakeHome } }); return { o, j: (() => { try { return JSON.parse(o.stdout); } catch { return null; } })() }; };
    // ---- config WITHOUT a port: the first start allocates one and persists it
    const h = await startHelper(c.rig, 'norport');
    const before = JSON.parse(fs.readFileSync(h.cfgFile, 'utf8'));
    r.ok('a freshly paired config has no port (the pre-change shape)', before.port === undefined, JSON.stringify(Object.keys(before)));
    const s1 = await h.start(); const origin1 = h.shellOrigin;
    r.ok('start reports ready with an origin', s1.ok && /^http:\/\/vc-shell-[0-9a-f]{10}\.localhost:\d+$/.test(origin1), JSON.stringify(s1).slice(0, 200));
    const after = JSON.parse(fs.readFileSync(h.cfgFile, 'utf8'));
    r.ok('the chosen port was persisted and the previous config fields are intact', after.port === Number(new URL(origin1).port) && after.endpoint === before.endpoint && after.token === before.token && after.shellId === before.shellId, JSON.stringify(Object.keys(after)));
    r.eq('the config file mode is still 0600', modeOf(h.cfgFile), '600');
    const st = await cliStatus(h.cfgFile);
    r.ok('status exposes the stable origin and no token', st.j && st.j.shellOrigin === origin1 && !st.o.stdout.includes(after.token) && !JSON.stringify(h.info).includes(after.token) && !h.stderr.includes(after.token), st.o.stdout);
    r.ok('start prints a copyable non-secret MATRIX_COMPANION_CLIENTS entry', /MATRIX_COMPANION_CLIENTS entry: \{"<client-id>":"http:\/\/vc-shell-/.test(h.stderr), h.stderr.slice(0, 300));
    await h.stop();
    const s2 = await h.start();
    r.ok('after a stop/start the same origin is advertised', s2.ok && h.shellOrigin === origin1, `${h.shellOrigin} vs ${origin1}`);
    r.eq('the config mode is still 0600 after the restart', modeOf(h.cfgFile), '600');

    // ---- explicit --port, then restart without the flag
    const h2 = await startHelper(c.rig, 'explicit'); const want = await freePort();
    const s3 = await h2.start(['--port', String(want)]);
    r.ok('an explicit --port is honoured and persisted', s3.ok && new URL(h2.shellOrigin).port === String(want) && JSON.parse(fs.readFileSync(h2.cfgFile, 'utf8')).port === want, JSON.stringify(s3).slice(0, 200));
    await h2.stop(); const s4 = await h2.start();
    r.ok('and restarts on that port without the flag', s4.ok && new URL(h2.shellOrigin).port === String(want), h2.shellOrigin);
    await h2.stop();

    // ---- occupied port: visible failure, no ready line, no new origin
    const p = await freePort(); held.push(await hold(p, '::1'));
    const h3 = await startHelper(c.rig, 'occupied'); const s5 = await h3.start(['--port', String(p)]);
    r.ok('an occupied port fails visibly (non-zero exit, no ready origin on stdout)', !s5.ok && h3.exit && h3.exit.code !== 0 && !/shellOrigin/.test(h3.stdout) && /cannot listen/.test(h3.stderr), `${JSON.stringify(h3.exit)} ${h3.stderr.slice(0, 200)} ${h3.stdout.slice(0, 100)}`);
    const cfg3 = JSON.parse(fs.readFileSync(h3.cfgFile, 'utf8'));
    r.ok('and it did not switch to another origin (nothing was persisted)', cfg3.port === undefined, JSON.stringify(cfg3.port));
    // saved port later occupied
    const saved = JSON.parse(fs.readFileSync(h2.cfgFile, 'utf8')).port; held.push(await hold(saved, '::1'));
    const s6 = await h2.start();
    r.ok('a saved port that became occupied fails instead of choosing a new one', !s6.ok && !/shellOrigin/.test(h2.stdout) && JSON.parse(fs.readFileSync(h2.cfgFile, 'utf8')).port === saved, h2.stderr.slice(0, 200));

    // ---- IPv4 bind failure: ::1 free, 127.0.0.1 taken
    const p4 = await freePort(); held.push(await hold(p4, '127.0.0.1'));
    const h4 = await startHelper(c.rig, 'ipv4'); const s7 = await h4.start(['--port', String(p4)]);
    r.ok('an IPv4 bind failure is a failed start, not a ready origin', !s7.ok && h4.exit && h4.exit.code !== 0 && !/shellOrigin/.test(h4.stdout) && /127\.0\.0\.1/.test(h4.stderr), `${JSON.stringify(h4.exit)} ${h4.stderr.slice(0, 200)}`);

    // ---- desktop + shell restart: reuse, no duplicates, presentation retained
    await c.addSession('sA'); const f = await c.makeGroup(['/a-1'], 100);
    await c.report('sA', f.tabIds.map((id, i) => ({ tabId: id, url: f.urls[i], title: 'a' })), f.gid);
    const outFile = path.join(c.w.proj, 'result.html'); fs.writeFileSync(outFile, '<!doctype html><html><head><meta charset="utf-8"><title>result</title></head><body><h1>hi</h1></body></html>');
    const reg = await c.w.env.req('POST', '/outputs', { token: await c.token(), body: { evidence: await (async () => { const sess = (await c.w.env.registry.snapshot({ fresh: true })).sessions.find(x => x.name === 'sA'); const info = c.w.env.tmux('display-message', '-p', '-t', '=sA:', '#{pid}|#{session_id}|#{session_created}').trim().split('|'); return { socketPath: c.w.env.sock, serverPid: Number(info[0]), serverBirth: L.H.birthOf(Number(info[0])), sessionId: info[1], sessionCreated: Number(info[2]), incarnation: sess.incarnation }; })(), event: { id: 'cr-out-1', source: 'write' }, locator: { type: 'file', path: outFile } } });
    const outputId = reg.json && (reg.json.output ? reg.json.output.id : (reg.json.outputId || reg.json.id));
    r.ok('an output was registered through the real route', !!outputId, JSON.stringify(reg.json).slice(0, 200));
    let d = await c.openDesktop(); await c.rowReady(d, 'sA');
    const pop = c.ctx.waitForEvent('page'); await c.clickRow(d, 'sA'); const shell = await pop; await shell.waitForSelector('#companion', { timeout: 20000 });
    const inc = c.panes.sA.inc;
    const sel = await shell.evaluate(async ([i, o]) => { const r1 = await fetch('/__vc/api/presentation', { method: 'POST', headers: { 'content-type': 'application/json', 'X-VC-Local': '1' }, body: JSON.stringify({ incarnation: i, action: 'select', outputId: o }) }); return r1.status; }, [inc, outputId]);
    r.ok('a presentation selection was stored by the helper', sel === 200, String(sel));
    const originBefore = shell.url().replace(/#.*/, '');
    // restart the helper (same persisted origin), reload the desktop, reuse the shell
    await c.helper.stop(); const hs = await c.helper.start();
    r.ok('the Studio helper restarted on the same origin', hs.ok && c.helper.shellOrigin === c.cfgEnv.MATRIX_COMPANION_SHELL_ORIGIN, c.helper.shellOrigin);
    await shell.reload(); await shell.waitForSelector('#companion', { timeout: 20000 });
    const pres = await shell.evaluate(async i => { const r1 = await fetch('/__vc/api/companion', { method: 'POST', headers: { 'content-type': 'application/json', 'X-VC-Local': '1' }, body: JSON.stringify({ incarnation: i }) }); return r1.json(); }, inc);
    r.ok('the valid presentation selection is retained across the helper restart', pres.presentation && pres.presentation.lastSelectedOutputId === outputId, JSON.stringify(pres.presentation));
    const tR = await c.mark('desktop-reload');
    await d.reload(); await c.rowReady(d, 'sA'); await c.clickRow(d, 'sA'); await sleep(2500);
    const created = (await c.eventsSince(tR)).filter(e => e.type === 'window_created' && e.wtype === 'popup').length;
    r.ok('reopening the desktop reuses the existing shell: no duplicate window', created === 0 && c.companionPages().length === 1, `created=${created} pages=${c.companionPages().length}`);
    r.ok('and it is the same origin', c.shell().url().startsWith(originBefore.replace(/\/$/, '')), c.shell().url());
    await c.shot(c.shell(), 'helper_restart', 'shell-after-restart');
  } finally { for (const s of held) { try { s.close(); } catch { /* closing */ } } await E.save(c, 'helper_restart'); await c.close(); }
  return r.result();
}

module.exports = { client_routing, helper_restart };
