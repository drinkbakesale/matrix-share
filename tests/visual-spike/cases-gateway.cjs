'use strict';
// Local cases exercising the real gateway over real sockets: Targets::rejection,
// TransportExtra::headers, TransportExtra::ws_denial, Grants::revoke.

const assert = require('node:assert/strict');
const dns = require('dns');
const path = require('path');
const { WebSocket } = require('ws');
const { ROOT, request, rawExchange, sleep, waitFor, LOOPBACK_LOOKUP } = require('./lib/support.cjs');
const { startUpstream, startTrap } = require('./lib/upstream.cjs');
const { createPreviewGateway } = require(path.join(ROOT, 'server', 'lib', 'visual', 'gateway.js'));
const { createGrantStore } = require(path.join(ROOT, 'server', 'lib', 'visual', 'grants.js'));

async function gatewayWith(registrations, opts = {}) {
  const logs = [];
  const gw = createPreviewGateway({ log: (l) => logs.push(l), ...opts });
  await gw.listen();
  const out = {};
  for (const r of registrations) out[r.id] = gw.register(r);
  return { gw, out, logs };
}

async function launch(gw, id) {
  const t = gw.issueTicket(id);
  const r = await request(t.launchUrl);
  assert.equal(r.status, 303, `launch for ${id}`);
  return r.headers['set-cookie'].map((v) => v.split(';')[0]).join('; ');
}

function wsAttempt(url, { origin, cookie, headers = {} } = {}) {
  return new Promise((resolve) => {
    const opts = { lookup: LOOPBACK_LOOKUP, headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } };
    if (origin !== undefined) opts.origin = origin;
    const ws = new WebSocket(url, opts);
    const timer = setTimeout(() => { ws.terminate(); resolve({ outcome: 'timeout' }); }, 4000);
    ws.on('unexpected-response', (_req, res) => { clearTimeout(timer); resolve({ outcome: 'refused', status: res.statusCode }); ws.terminate(); });
    ws.on('open', () => { clearTimeout(timer); resolve({ outcome: 'open', ws }); });
    ws.on('error', (e) => { clearTimeout(timer); resolve({ outcome: 'error', error: e.message }); });
  });
}

function wsUrl(origin, p) { const u = new URL(p, origin); u.protocol = 'ws:'; return u.href; }

async function targetsRejection(check) {
  await check('Targets::rejection', async (obs) => {
    const up = await startUpstream({ name: 'positive' });
    const trap = await startTrap();
    const { gw, out } = await gatewayWith([{ id: 'a', target: up.target }], { excludedPorts: [7778, 7779] });
    try {
      const p = up.port;
      // Registration refusals are decided from the literal string, before any name resolution.
      let lookups = 0;
      const realLookup = dns.lookup; const realPromise = dns.promises.lookup;
      dns.lookup = (...a) => { lookups++; return realLookup(...a); };
      dns.promises.lookup = (...a) => { lookups++; return realPromise(...a); };
      const refused = {};
      const candidates = {
        'unregistered-file': 'file:///etc/passwd', unix: 'unix:/tmp/app.sock', 'http-unix': 'http+unix://%2Ftmp%2Fapp.sock/',
        https: `https://127.0.0.1:${p}`, rfc1918: `http://10.0.0.1:${p}`, rfc1918b: `http://192.168.1.10:${p}`,
        metadata: 'http://169.254.169.254:80', tailnet: `http://100.64.0.57:${p}`, public: `http://93.184.216.34:${p}`,
        userinfo: `http://user:pw@127.0.0.1:${p}`, 'hostname-localhost': `http://localhost:${p}`, 'dns-name': `http://rebind.example.test:${p}`,
        'short-ip': `http://127.1:${p}`, 'hex-ip': `http://0x7f.0.0.1:${p}`, 'int-ip': `http://2130706433:${p}`, 'octal-ip': `http://017700000001:${p}`,
        'padded-ip': `http://127.000.000.001:${p}`, 'mapped-v6': `http://[::ffff:127.0.0.1]:${p}`, 'other-loopback': `http://127.0.0.2:${p}`,
        path: `http://127.0.0.1:${p}/admin`, query: `http://127.0.0.1:${p}/?x=1`, fragment: `http://127.0.0.1:${p}#f`,
        'matrix-port': 'http://127.0.0.1:7778', 'eink-tls-port': 'http://127.0.0.1:7779', 'gateway-itself': `http://127.0.0.1:${gw.port()}`,
        'port-zero': 'http://127.0.0.1:0', 'port-range': 'http://127.0.0.1:70000',
      };
      for (const [label, target] of Object.entries(candidates)) {
        try { gw.register({ id: 'z', target }); refused[label] = 'ACCEPTED'; } catch (e) { refused[label] = e.message.replace(/^target refused: /, ''); }
      }
      dns.lookup = realLookup; dns.promises.lookup = realPromise;
      obs.registrationRefusals = refused;
      obs.dnsLookupsDuringRegistration = lookups;
      for (const [label, v] of Object.entries(refused)) assert.notEqual(v, 'ACCEPTED', `${label} must be refused`);
      assert.equal(lookups, 0, 'no name is ever resolved');
      assert.equal(gw.output('z'), null);

      // Positive control: the exact literal registered above is served.
      const cookie = await launch(gw, 'a');
      const before = up.requests.length;
      const okr = await request(out.a.origin + '/ok?x=1', { headers: { Cookie: cookie } });
      assert.equal(okr.status, 200); assert.equal(JSON.parse(okr.body).app, 'positive');
      obs.positiveControl = { status: okr.status, upstreamHost: up.requests.at(-1).headers.host };
      assert.equal(up.requests.at(-1).headers.host, `127.0.0.1:${p}`);

      // Nothing in a request can pick a target: query, forwarded headers, absolute-form, spoofed Host.
      const attempts = {};
      attempts.targetQuery = (await request(`${out.a.origin}/x?target=${encodeURIComponent(trap.url)}&url=${encodeURIComponent(trap.url)}`, { headers: { Cookie: cookie } })).status;
      attempts.forwardedHost = (await request(`${out.a.origin}/x`, { headers: { Cookie: cookie, 'X-Forwarded-Host': `127.0.0.1:${trap.port}`, Forwarded: `host=127.0.0.1:${trap.port}` } })).status;
      const gport = gw.port();
      const hostOf = new URL(out.a.origin).hostname;
      for (const [label, host] of Object.entries({
        controlHost: `localhost:${gport}`, ipHost: `127.0.0.1:${gport}`, unknownLabel: `vc-q-000000.localhost:${gport}`,
        alternatePort: `${hostOf}:${gport + 1}`, trapHost: `127.0.0.1:${trap.port}`, suffixTrick: `${hostOf}.evil.test:${gport}`,
      })) {
        attempts[label] = (await request(`http://127.0.0.1:${gport}/x`, { headers: { Host: host, Cookie: cookie } })).status;
        assert.equal(attempts[label], 404, `${label} host is refused`);
      }
      const absForm = await rawExchange(gport, `GET http://127.0.0.1:${trap.port}/secret HTTP/1.1\r\nHost: ${hostOf}:${gport}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`);
      attempts.absoluteForm = absForm.split('\r\n')[0];
      assert.match(attempts.absoluteForm, / 400 /);
      // Redirects to other targets (same IP other port, metadata, private, file, protocol-relative) are never followed.
      for (const to of [`${trap.url}/secret`, 'http://169.254.169.254/latest', 'http://10.0.0.1/', 'file:///etc/passwd', `//127.0.0.1:${trap.port}/x`, `/\\127.0.0.1:${trap.port}/x`]) {
        const r = await request(`${out.a.origin}/redirect?to=${encodeURIComponent(to)}`, { headers: { Cookie: cookie } });
        attempts[`redirect:${to}`] = { status: r.status, location: r.headers.location || null };
        assert.equal(r.status, 502); assert.equal(r.headers.location, undefined);
      }
      obs.attempts = attempts;
      obs.trapHits = trap.hits.length;
      assert.equal(trap.hits.length, 0, 'no unauthorized endpoint was contacted');
      obs.upstreamRequestsDuringAttempts = up.requests.length - before;
    } finally { await gw.close(); await up.close(); await trap.close(); }
  });
}

async function transportHeaders(check) {
  await check('TransportExtra::headers', async (obs) => {
    const up = await startUpstream({ name: 'headers' });
    const { gw, out } = await gatewayWith([{ id: 'a', target: up.target }]);
    try {
      const cookie = await launch(gw, 'a');
      const r = await request(out.a.origin + '/headers-test', {
        headers: {
          Cookie: `${cookie}; app=1; matrix-control-token=CONTROL_CANARY`, Connection: 'keep-alive, X-Client-Hop', 'X-Client-Hop': 'drop-me',
          'Keep-Alive': 'timeout=9', TE: 'trailers', 'Proxy-Connection': 'keep-alive', Forwarded: 'for=1.2.3.4;host=evil.test;proto=https',
          'X-Forwarded-Host': 'evil.test', 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '1.2.3.4', 'X-Real-IP': '1.2.3.4',
          'X-Matrix-Control-Token': 'CONTROL_CANARY', 'X-Matrix-Anything': 'CONTROL_CANARY', Authorization: 'Bearer CONTROL_CANARY',
          'Proxy-Authorization': 'Basic CONTROL_CANARY', 'Tailscale-User-Login': 'someone@example.com', 'X-App-Header': 'kept',
        },
      });
      const seen = up.requests.at(-1).headers;
      obs.browserSaw = { status: r.status, csp: r.headers['content-security-policy'], xfo: r.headers['x-frame-options'], setCookie: r.headers['set-cookie'], upHop: r.headers['x-up-hop'] || null };
      obs.upstreamHeaderNames = Object.keys(seen).sort();
      obs.upstreamCookie = seen.cookie;
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'self'");
      assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
      assert.deepEqual(r.headers['set-cookie'], ['plain=1; Path=/', 'scoped=2; Path=/; SameSite=Lax', 'parent=3; Path=/']);
      assert.equal(r.headers['x-up-hop'], undefined);
      assert.ok(!JSON.stringify(seen).includes('CONTROL_CANARY'));
      for (const h of ['x-client-hop', 'keep-alive', 'te', 'proxy-connection', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for', 'x-real-ip', 'authorization', 'proxy-authorization', 'tailscale-user-login']) {
        assert.equal(seen[h], undefined, `${h} not forwarded`);
      }
      assert.equal(seen['x-app-header'], 'kept');
      assert.equal(seen.host, `127.0.0.1:${up.port}`);
      assert.equal(seen.cookie, 'app=1');
      // The browser still holds its original gateway credential after the upstream's collision attempt.
      const after = await request(out.a.origin + '/echo', { headers: { Cookie: cookie } });
      assert.equal(after.status, 200);
      // Raw protocol framing: a chunked POST is re-framed correctly; a CL+TE smuggling attempt is refused.
      const host = new URL(out.a.origin).host;
      const chunked = await rawExchange(gw.port(), `POST /echo HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n`);
      obs.rawChunked = chunked.split('\r\n')[0];
      assert.match(chunked, /^HTTP\/1\.1 200 /); assert.ok(chunked.includes('"body":"hello world"'));
      // DELETE bodies: chunked (re-framed by the gateway) and length-framed, read back by the upstream.
      const framing = {};
      for (const [label, head, body] of [
        ['chunkedDelete', 'Transfer-Encoding: chunked', '7\r\npayload\r\n0\r\n\r\n'],
        ['lengthDelete', 'Content-Length: 7', 'payload'],
        ['chunkedPatch', 'Transfer-Encoding: chunked', '3\r\npay\r\n4\r\nload\r\n0\r\n\r\n'],
      ]) {
        const method = label.endsWith('Patch') ? 'PATCH' : 'DELETE';
        const n0 = up.requests.length;
        const raw = await rawExchange(gw.port(), `${method} /echo HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\n${head}\r\nConnection: close\r\n\r\n${body}`);
        const seenReq = up.requests.slice(n0);
        framing[label] = { status: raw.split('\r\n')[0], upstreamRequests: seenReq.length, upstreamBody: seenReq[0] && seenReq[0].body, upstreamFraming: seenReq[0] && (seenReq[0].headers['content-length'] ? `content-length:${seenReq[0].headers['content-length']}` : seenReq[0].headers['transfer-encoding']) };
        assert.match(raw, /^HTTP\/1\.1 200 /, `${label} status`);
        assert.equal(seenReq.length, 1, `${label}: exactly one upstream request`);
        assert.equal(seenReq[0].method, method);
        assert.equal(seenReq[0].body, 'payload', `${label}: body intact upstream`);
      }
      obs.bodyFraming = framing;
      const smuggle = await rawExchange(gw.port(), `POST /echo HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      obs.rawSmuggle = smuggle.split('\r\n')[0];
      assert.match(smuggle, /^HTTP\/1\.1 400 /);
      assert.ok(!up.requests.some((q) => q.url === '/smuggled'));
    } finally { await gw.close(); await up.close(); }
  });
}

async function wsDenial(check) {
  await check('TransportExtra::ws_denial', async (obs) => {
    const up = await startUpstream({ name: 'ws' });
    let clock = Date.now();
    const { gw, out } = await gatewayWith([{ id: 'a', target: up.target }, { id: 'b', target: up.target }], { now: () => clock });
    try {
      const ca = await launch(gw, 'a');
      const cb = await launch(gw, 'b');
      const a = out.a.origin; const b = out.b.origin;
      const results = {};
      const tries = {
        noOrigin: [wsUrl(a, '/socket'), { cookie: ca }], foreignOrigin: [wsUrl(a, '/socket'), { cookie: ca, origin: 'http://evil.test' }],
        nullOrigin: [wsUrl(a, '/socket'), { cookie: ca, origin: 'null' }], siblingOrigin: [wsUrl(a, '/socket'), { cookie: ca, origin: b }],
        controlOrigin: [wsUrl(a, '/socket'), { cookie: ca, origin: 'http://127.0.0.1:7778' }],
        missingGrant: [wsUrl(a, '/socket'), { origin: a }], wrongOutputGrant: [wsUrl(a, '/socket'), { cookie: cb, origin: a }],
        bogusGrant: [wsUrl(a, '/socket'), { cookie: 'vcgw_s=' + 'x'.repeat(43), origin: a }],
        reservedPath: [wsUrl(a, '/__vc/launch'), { cookie: ca, origin: a }],
        unknownHost: [`ws://vc-q-000000.localhost:${gw.port()}/socket`, { cookie: ca, origin: a }],
        credentialHeaders: [wsUrl(a, '/socket'), { origin: a, headers: { Authorization: 'Bearer CONTROL_CANARY', 'X-Matrix-Control-Token': 'CONTROL_CANARY' } }],
      };
      // A denial counts only as an explicit HTTP refusal from the gateway itself: a connection error
      // or a timeout proves nothing about authorization.
      for (const [label, [url, opts]] of Object.entries(tries)) {
        const r = await wsAttempt(url, opts);
        results[label] = { destination: new URL(url).host, target: new URL(url).pathname, outcome: r.outcome, status: r.status || null };
        if (r.ws) r.ws.terminate();
        assert.equal(r.outcome, 'refused', `${label} must be refused by the gateway (got ${r.outcome}${r.error ? ': ' + r.error : ''})`);
        assert.ok(r.status >= 400 && r.status < 500, `${label}: gateway refusal status ${r.status}`);
      }
      // An absolute-path-style request target ("//127.0.0.1:9/x") cannot be expressed through a
      // WebSocket client URL (it would change the authority), so it is sent as a raw upgrade to the
      // gateway's own socket, with a valid output Host, Origin and grant.
      const n0 = up.wsHandshakes.length;
      const rawTarget = '//127.0.0.1:9/x';
      const raw = await rawExchange(gw.port(), `GET ${rawTarget} HTTP/1.1\r\nHost: ${new URL(a).host}\r\nOrigin: ${a}\r\nCookie: ${ca}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
      const statusLine = raw.split('\r\n')[0];
      results.targetPath = { destination: `127.0.0.1:${gw.port()} (gateway)`, target: rawTarget, host: new URL(a).host, response: statusLine, body: raw.slice(raw.indexOf('\r\n\r\n') + 4, raw.indexOf('\r\n\r\n') + 120), upstreamHandshakes: up.wsHandshakes.length - n0 };
      assert.match(statusLine, /^HTTP\/1\.1 4\d\d /, `targetPath must get an explicit gateway refusal (got ${JSON.stringify(statusLine)})`);
      assert.equal(up.wsHandshakes.length - n0, 0, 'targetPath reached no upstream handshake');
      clock += 16 * 60 * 1000;
      const expired = await wsAttempt(wsUrl(a, '/socket'), { cookie: ca, origin: a });
      results.expiredGrant = { destination: new URL(a).host, target: '/socket', outcome: expired.outcome, status: expired.status || null };
      assert.equal(expired.outcome, 'refused', 'an expired grant is refused by the gateway');
      assert.ok(expired.status >= 400 && expired.status < 500);
      obs.refusals = results;
      obs.upstreamHandshakesAfterRefusals = up.wsHandshakes.length;
      assert.equal(up.wsHandshakes.length, 0, 'no refused upgrade reached the upstream handshake');
      clock = Date.now();
      const fresh = await launch(gw, 'a');
      const ok = await wsAttempt(wsUrl(a, '/socket?q=%2F'), { cookie: `${fresh}; app=1`, origin: a, headers: { Authorization: 'Bearer CONTROL_CANARY', 'X-Matrix-Control-Token': 'CONTROL_CANARY' } });
      assert.equal(ok.outcome, 'open');
      const echoes = [];
      await new Promise((resolve, reject) => {
        ok.ws.on('message', (d, isBinary) => { echoes.push(isBinary ? `binary:${[...d].join(',')}` : `text:${d}`); if (echoes.length === 2) resolve(); });
        ok.ws.on('error', reject);
        ok.ws.send('hello ☃'); ok.ws.send(Buffer.from([0, 1, 255]));
        setTimeout(() => reject(new Error('no echo')), 3000);
      });
      ok.ws.close();
      const hs = up.wsHandshakes.at(-1);
      obs.validEchoes = echoes;
      obs.upstreamHandshake = { url: hs.url, origin: hs.headers.origin, cookie: hs.headers.cookie, headerNames: Object.keys(hs.headers).sort() };
      assert.deepEqual(echoes.sort(), ['binary:0,1,255', 'text:hello ☃']);
      assert.equal(hs.url, '/socket?q=%2F');
      assert.equal(hs.headers.cookie, 'app=1');
      assert.equal(hs.headers.origin, up.target);
      assert.ok(!JSON.stringify(hs.headers).includes('CONTROL_CANARY'));
      assert.ok(!JSON.stringify(hs.headers).includes(fresh.split('=')[1]));
    } finally { await gw.close(); await up.close(); }
  });
}

async function grantsRevoke(check) {
  await check('Grants::revoke', async (obs) => {
    const upA = await startUpstream({ name: 'A' });
    const upB = await startUpstream({ name: 'B' });
    const { gw, out } = await gatewayWith([{ id: 'a', target: upA.target }, { id: 'b', target: upB.target }], { upstreamIdleMs: 600 });
    try {
      const ca = await launch(gw, 'a');
      const cb = await launch(gw, 'b');
      const pendingTicket = gw.issueTicket('a');
      // An active HTTP stream and an active WebSocket on A.
      const http = require('http');
      let streamBytes = 0; let streamClosedAt = null;
      const sreq = http.request(out.a.origin + '/slow-stream', { headers: { Cookie: ca }, lookup: LOOPBACK_LOOKUP }, (res) => {
        res.on('data', (d) => { streamBytes += d.length; });
        res.on('close', () => { streamClosedAt = Date.now(); });
        res.on('error', () => { streamClosedAt = streamClosedAt || Date.now(); });
      });
      sreq.on('error', () => { streamClosedAt = streamClosedAt || Date.now(); });
      sreq.end();
      const w = await wsAttempt(wsUrl(out.a.origin, '/socket'), { cookie: ca, origin: out.a.origin });
      assert.equal(w.outcome, 'open');
      let wsClosedAt = null;
      w.ws.on('close', () => { wsClosedAt = Date.now(); });
      await waitFor(() => streamBytes > 0, { what: 'stream data' });
      const bWs = await wsAttempt(wsUrl(out.b.origin, '/socket'), { cookie: cb, origin: out.b.origin });
      assert.equal(bWs.outcome, 'open');
      const revokedAt = Date.now();
      assert.equal(gw.revoke('a'), true);
      await waitFor(() => streamClosedAt && wsClosedAt, { timeoutMs: 2000, what: 'A stream and socket to close' });
      obs.closeLatencyMs = { stream: streamClosedAt - revokedAt, websocket: wsClosedAt - revokedAt };
      assert.ok(obs.closeLatencyMs.stream <= 2000 && obs.closeLatencyMs.websocket <= 2000);
      await waitFor(() => upA.events.some((e) => e.ev === 'stream-closed') && upA.events.some((e) => e.ev === 'ws-closed'), { timeoutMs: 2000, what: 'upstream side closed' });
      obs.afterRevoke = { request: (await request(out.a.origin + '/echo', { headers: { Cookie: ca } })).status, oldTicket: (await request(pendingTicket.launchUrl)).status };
      assert.ok([401, 403, 404, 410].includes(obs.afterRevoke.request));
      // Re-registration is a new generation: old ticket and old session never regain access.
      gw.register({ id: 'a', target: upA.target });
      const regen = gw.output('a');
      obs.regeneration = regen.generation;
      const oldCookie = await request(out.a.origin + '/echo', { headers: { Cookie: ca } });
      const oldTicket = await request(pendingTicket.launchUrl);
      obs.oldGenerationAccess = { session: oldCookie.status, ticket: oldTicket.status };
      assert.equal(oldCookie.status, 401); assert.ok([403, 410].includes(oldTicket.status));
      const ca2 = await launch(gw, 'a');
      assert.equal((await request(out.a.origin + '/echo', { headers: { Cookie: ca2 } })).status, 200);
      // B and both upstream services kept working throughout.
      const bEcho = await new Promise((resolve) => { bWs.ws.once('message', (d) => resolve(String(d))); bWs.ws.send('still-here'); });
      obs.bAfter = { http: (await request(out.b.origin + '/echo', { headers: { Cookie: cb } })).status, ws: bEcho };
      assert.equal(obs.bAfter.http, 200); assert.equal(bEcho, 'still-here');
      assert.equal((await request(upA.target + '/echo')).status, 200);
      bWs.ws.close();
      // Client disconnect closes the upstream request.
      const n = upA.events.length;
      const hreq = http.request(out.a.origin + '/slow-stream?disconnect=1', { headers: { Cookie: ca2 }, lookup: LOOPBACK_LOOKUP }, (res) => { res.once('data', () => hreq.destroy()); });
      hreq.on('error', () => {});
      hreq.end();
      await waitFor(() => upA.events.slice(n).some((e) => e.ev === 'stream-closed' && e.url.includes('disconnect')), { timeoutMs: 2000, what: 'upstream close after client disconnect' });
      obs.clientDisconnectClosedUpstream = true;
      // Bounded resources: idle upstream timeout, header size, ticket table.
      const hang = await request(out.a.origin + '/hang', { headers: { Cookie: ca2 } });
      obs.idleTimeout = { status: hang.status, elapsedMs: hang.elapsed };
      assert.equal(hang.status, 504); assert.ok(hang.elapsed < 3000);
      const big = await request(out.a.origin + '/echo', { headers: { Cookie: ca2, 'X-Big': 'x'.repeat(20000) } }).catch((e) => ({ status: e.message }));
      obs.oversizeHeader = big.status;
      assert.equal(big.status, 431);
      const store = createGrantStore({ maxTickets: 3, ticketTtlMs: 3600000, sessionTtlMs: 3600000 });
      const issued = [1, 2, 3, 4].map(() => store.issueTicket('a', 1).ok);
      obs.ticketTable = { issued, ticketTtlClampMs: store.ticketTtlMs, sessionTtlClampMs: store.sessionTtlMs, maxConnections: gw.server.maxConnections };
      assert.deepEqual(issued, [true, true, true, false]);
      assert.equal(store.ticketTtlMs, 60000); assert.equal(store.sessionTtlMs, 900000);
      await sleep(50);
    } finally { await gw.close(); await upA.close(); await upB.close(); }
  });
}

module.exports = { targetsRejection, transportHeaders, wsDenial, grantsRevoke, gatewayWith, launch, wsAttempt, wsUrl };
