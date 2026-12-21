// System cases for the API surface and the web side: auth and isolation,
// fetch security, content fidelity.
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { makeInternet, html, PAGES, LONG } from './fixtures.mjs';

const ROUTES = [
  ['/messages/conversations', {}],
  ['/messages/thread', { conversation_id: 'chat-A' }],
  ['/messages/send', { conversation_id: 'chat-A', text: 'hello', idempotency_key: 'auth-case-key-0000001' }],
  ['/messages/send-status', { idempotency_key: 'auth-case-key-0000001' }],
  ['/web/search', { query: 'two words' }],
  ['/web/open', { url: 'https://example.test/doc' }],
];

function countingProviders({ broken = false } = {}) {
  const n = { reads: 0, sends: 0, web: 0 };
  return {
    n,
    messages: {
      async conversations() { n.reads++; if (broken) throw Object.assign(new Error('The Mac has not allowed Matrix to read Messages. Full Disk Access is needed.'), { status: 503, code: 'messages_permission' }); return { items: [{ id: 'chat-A', label: 'A', participants: ['a@example.test'] }], next_cursor: null }; },
      async thread({ conversation_id }) { n.reads++; if (broken) throw Object.assign(new Error('The Mac has not allowed Matrix to read Messages.'), { status: 503, code: 'messages_permission' }); return { conversation_id, participants: ['a@example.test'], items: [], next_cursor: null }; },
      async send() { n.sends++; return { status: 'submitted' }; },
    },
    web: { async search({ query }) { n.web++; return { query, items: [] }; }, async open({ url }) { n.web++; return { url, title: 'Doc', blocks: [{ type: 'paragraph', text: 'words' }], links: [] }; } },
  };
}

export async function api_auth_and_isolation(L, t) {
  const { assert } = L;
  const p = countingProviders();
  const mac = await L.startMac({ providers: p, bindAll: true });
  const ep = mac.endpoint();
  const ledger = path.join(mac.home, 'textapps', 'state', 'send-ledger.jsonl');
  const state = () => JSON.stringify([p.n, fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : null]);
  const device = mac.token('device'); const controller = mac.token('controller'); const hook = mac.token('hook');
  const revoked = mac.issue('device'); mac.auth.revoke(revoked.id);
  const expired = mac.token('device', { ttlMs: 1 }); await L.wait(20);
  const quiet = state();
  // Every refusal, on every route, leaves the providers and the ledger untouched.
  const refusals = [
    ['no token', {}, 401], ['garbage token', { token: 'mx_device_this-was-never-issued-000000000000000' }, 401], ['revoked token', { token: revoked.token }, 401], ['expired token', { token: expired }, 401],
    ['controller token', { token: controller }, 403], ['hook token', { token: hook }, 403],
    ['cross-site', { token: device, headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403], ['cross-origin', { token: device, headers: { Origin: 'https://evil.example' } }, 403],
    ['malformed body', { token: device, raw: '{"conversation_id": ' }, 400], ['array body', { token: device, raw: '[1,2]' }, 400],
    ['oversize body', { token: device, raw: JSON.stringify({ text: 'x'.repeat(70000) }) }, 413],
  ];
  const seen = [];
  for (const [route, body] of ROUTES) {
    for (const [name, opt, want] of refusals) {
      const r = await L.call(ep, route, opt.raw === undefined ? body : undefined, opt);
      assert.equal(r.status, want, `${route} with ${name}: ${r.text.slice(0, 120)}`);
      assert.ok(r.data && r.data.error, `${route} with ${name} explains itself`);
    }
    const inUrl = await L.request(`${ep.url}/api/eink/v1/apps${route}?token=${device}`, { body, ca: ep.cert_pem, servername: ep.server_name });
    assert.equal(inUrl.status, 400, `${route}: a token in the URL is refused`);
    const get = await L.call(ep, route, undefined, { token: device, method: 'GET' });
    assert.equal(get.status, 405);
    seen.push(route);
  }
  assert.equal(state(), quiet, 'no refused request reached a provider or the ledger');
  // The paired tablet's token works on all six.
  for (const [route, body] of ROUTES) { const r = await L.call(ep, route, body, { token: device }); assert.equal(r.status, 200, `${route}: ${r.text.slice(0, 200)}`); assert.equal(r.headers['cache-control'], 'no-store'); }
  assert.deepEqual(p.n, { reads: 3, sends: 1, web: 2 }); // conversations, thread, the send's own existence check
  // Unknown paths and traversal below /apps never reach a handler.
  for (const bad of ['/messages/delete', '/messages/send/extra', '/web/open/../../submit', '/web/%2e%2e/%2e%2e/submit', '/web', '/']) { const r = await L.call(ep, bad, {}, { token: device }); assert.ok([404, 403, 400].includes(r.status), `${bad} → ${r.status}`); }
  assert.deepEqual(p.n, { reads: 3, sends: 1, web: 2 });
  // The plaintext main listener serves the apps only to loopback (the hook and Tailscale Serve's local proxy).
  const lanIf = Object.values(L.os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal);
  assert.ok(lanIf, 'this check needs the test machine to have a non-loopback IPv4 address');
  for (const [route, body] of ROUTES) { const r = await L.request(`http://${lanIf.address}:${mac.port}/api/eink/v1/apps${route}`, { body, token: device }); assert.equal(r.status, 403, `plaintext ${route} over ${lanIf.address} is refused`); }
  assert.equal((await L.request(`http://127.0.0.1:${mac.port}/api/eink/v1/apps/web/search`, { body: { query: 'x' }, token: device })).status, 200);
  assert.deepEqual(p.n, { reads: 3, sends: 1, web: 3 });
  // The device capability is still refused everything it was refused before.
  for (const [method, route] of [['POST', '/key'], ['POST', '/bind'], ['POST', '/hook'], ['POST', '/answer']]) { const r = await L.request(`${mac.base}${route}`, { method, body: {}, token: device }); assert.equal(r.status, 403, `device token on ${route}`); }
  // The apps never touch tmux or the Matrix selection.
  const snapBefore = (await L.request(`${mac.base}/snapshot`, { method: 'GET', token: device })).data;
  const tmuxBefore = mac.tmuxCalls().length;
  for (const [route, body] of ROUTES) await L.call(ep, route, body, { token: device });
  const snapAfter = (await L.request(`${mac.base}/snapshot`, { method: 'GET', token: device })).data;
  assert.equal(mac.tmuxCalls().length, tmuxBefore, 'app requests ran no tmux command');
  assert.deepEqual([snapAfter.selection, snapAfter.revision], [snapBefore.selection, snapBefore.revision], 'the Matrix selection and revision did not move');
  // The health check: this Mac's hook capability on loopback only.
  const health = (o) => L.request(`${mac.base}/apps/health`, { body: {}, ...o });
  assert.equal((await health({ token: hook })).status, 200);
  assert.deepEqual([(await health({ token: device })).status, (await health({ token: controller })).status, (await health({})).status, (await health({ token: hook, headers: { 'X-Forwarded-For': '203.0.113.9' } })).status], [403, 403, 401, 403]);
  await mac.stop();

  // Messages unavailable: Web and Matrix keep working, and the reason is given.
  const broken = countingProviders({ broken: true });
  const mac2 = await L.startMac({ providers: broken });
  const d2 = mac2.token('device'); const e2 = mac2.endpoint();
  const conv = await L.call(e2, '/messages/conversations', {}, { token: d2 });
  assert.deepEqual([conv.status, conv.data.code], [503, 'messages_permission']); assert.match(conv.data.error, /Full Disk Access/);
  const sendWhenBroken = await L.call(e2, '/messages/send', ROUTES[2][1], { token: d2 });
  assert.equal(sendWhenBroken.status, 503); assert.equal(broken.n.sends, 0, 'an unreadable Messages database means no send');
  assert.equal((await L.call(e2, '/web/open', { url: 'https://example.test/doc' }, { token: d2 })).status, 200);
  assert.equal((await L.request(`${mac2.base}/snapshot`, { method: 'GET', token: d2 })).status, 200);
  await mac2.stop();

  // The session collector is stuck: the apps answer at once, the session snapshot waits.
  const stuck = path.join(L.tmp('stuck'), 'tmux');
  fs.writeFileSync(stuck, '#!/bin/sh\nsleep 4\necho "error connecting to /tmp/x" >&2\nexit 1\n', { mode: 0o755 });
  const mac3 = await L.startMac({ providers: countingProviders(), tmux: stuck });
  const d3 = mac3.token('device');
  let snapDone = false;
  const pending = L.request(`${mac3.base}/snapshot`, { method: 'GET', token: d3 }).then((r) => { snapDone = true; return r; });
  const t0 = Date.now();
  const r3 = await L.call(mac3.endpoint(), '/web/search', { query: 'x' }, { token: d3 });
  assert.deepEqual([r3.status, snapDone], [200, false], 'the app route answered while the session collector had not'); assert.ok(Date.now() - t0 < 2000);
  await pending; await mac3.stop();

  // No configuration: an explicit refusal on every route, never a permissive default.
  const mac4 = await L.startMac({ configured: false });
  const d4 = mac4.token('device');
  for (const [route, body] of ROUTES) { const r = await L.call(mac4.endpoint(), route, body, { token: d4 }); assert.deepEqual([r.status, r.data.code], [503, 'not_configured'], route); assert.match(r.data.error, /not set up on this Mac.*textapps-setup/); }
  assert.equal((await L.request(`${mac4.base}/snapshot`, { method: 'GET', token: d4 })).status, 200, 'Matrix itself is not affected');
  await mac4.stop();
  // Configured but switched off.
  const mac5 = await L.startMac({ configured: false, config: { messages: { enabled: false }, web: { enabled: false } } });
  const d5 = mac5.token('device');
  assert.deepEqual([(await L.call(mac5.endpoint(), '/messages/conversations', {}, { token: d5 })).data.code, (await L.call(mac5.endpoint(), '/web/search', { query: 'x' }, { token: d5 })).data.code], ['messages_not_configured', 'web_not_configured']);
  await mac5.stop();
  t.note(`6 routes × ${refusals.length + 2} refusals (no/garbage/revoked/expired token 401, controller/hook 403, cross-site/origin 403, token in URL 400, malformed 400, oversize 413, GET 405) with providers and ledger untouched; device token 200 on all six; plaintext over ${lanIf.address} 403 on all six; old device prohibitions kept (6 routes 403); 0 tmux calls and unchanged selection; Messages unreadable → 503 with reason, 0 sends, Web and Matrix fine; stuck collector does not delay the apps; no configuration → 503 not_configured on all six`);
}

export async function web_fetch_security(L, t) {
  const { assert } = L;
  const W = L.require(path.join(L.candidate, 'server/lib/textapps/web'));
  assert.deepEqual([W.MAX_BYTES, W.MAX_REDIRECTS, W.DEADLINE_MS <= 15000], [2 * 1024 * 1024, 5, true]);
  const net = makeInternet(L);
  const page = (title, bodyText) => `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${bodyText}</p></main></body></html>`;
  let hops = 0;
  const ex = net.site('example.test', (req, res) => {
    if (req.url === '/doc') return html(res, page('Public page', 'Public words.'));
    if (req.url === '/to-metadata') { res.writeHead(302, { Location: 'https://169.254.169.254/latest/meta-data/' }); return res.end(); }
    if (req.url === '/to-intranet') { res.writeHead(302, { Location: 'https://intranet.test/secret' }); return res.end(); }
    if (req.url === '/to-loopback') { res.writeHead(301, { Location: 'https://[::ffff:127.0.0.1]/x' }); return res.end(); }
    if (req.url === '/to-http') { res.writeHead(302, { Location: 'http://plain.test/doc' }); return res.end(); }
    if (req.url === '/to-file') { res.writeHead(302, { Location: 'file:///etc/passwd' }); return res.end(); }
    if (req.url.startsWith('/hop/')) { const n = Number(req.url.slice(5)); hops++; if (n <= 0) return html(res, page('Landed', 'After the redirects.')); res.writeHead(302, { Location: `/hop/${n - 1}` }); return res.end(); }
    if (req.url === '/bomb') { res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }); return res.end(zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 0x61))); }
    if (req.url === '/big') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(Buffer.alloc(2 * 1024 * 1024 + 10, 0x61)); }
    html(res, 'nope', { status: 404 });
  });
  const plain = net.site('plain.test', (req, res) => html(res, page('Plain page', 'Sent without encryption.')), { secure: false });
  let slowClosed = 0;
  const slow = net.site('slow.test', (req) => { req.socket.on('close', () => { slowClosed++; }); /* never answers */ });
  const other = L.makeCert(['other.test']);
  const badCert = net.site('other.test', (req, res) => html(res, page('x', 'x')), { cert: other });
  await Promise.all([ex.ready, plain.ready, slow.ready, badCert.ready]);
  net.dns.set('wrongname.test', [ex.address]); // a real site, but its certificate is for another name
  net.dns.set('intranet.test', ['10.0.0.5']);
  net.dns.set('mixed.test', [ex.address, '192.168.1.10']);
  net.dns.set('mapped.test', ['::ffff:10.0.0.1']);
  net.dns.set('tailnet.test', ['100.100.100.100']);
  const web = net.web();
  const code = async (url, w = web) => { try { const r = await w.open({ url }); return `ok:${r.title}`; } catch (e) { return e.code; } };
  // Positive: https, and plain http labelled as such.
  const ok = await web.open({ url: 'https://example.test/doc' });
  assert.deepEqual([ok.title, ok.url, ok.blocks.at(-1).text], ['Public page', 'https://example.test/doc', 'Public words.']);
  const unenc = await web.open({ url: 'http://plain.test/doc' });
  assert.equal(unenc.title, 'Plain page'); assert.ok(unenc.notices.some((n) => /without encryption/.test(n)), 'http content is labelled');
  // Schemes, credentials and ports.
  const dials0 = net.log.dials.length;
  const refused = { 'file:///etc/passwd': 'bad_scheme', 'data:text/html,<h1>x</h1>': 'bad_scheme', 'javascript:alert(1)': 'bad_scheme', 'ftp://example.test/': 'bad_scheme', 'https://user:pass@example.test/doc': 'credentials_in_url', 'https://example.test:8443/doc': 'bad_port', 'http://example.test:22/': 'bad_port', 'http://example.test:443/': 'bad_port' };
  for (const [url, want] of Object.entries(refused)) assert.equal(await code(url), want, url);
  // Addresses that are not public web sites, in every spelling; and names that resolve to one.
  const forbidden = ['http://127.0.0.1/', 'http://localhost.test.invalid/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.1.63/', 'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/', 'http://100.64.0.57/', 'http://0.0.0.0/', 'http://224.0.0.1/', 'http://240.0.0.1/', 'http://255.255.255.255/', 'http://192.0.2.5/', 'http://198.18.0.1/',
    'http://[::1]/', 'http://[::]/', 'http://[fe80::1]/', 'http://[fc00::1]/', 'http://[fd7a:115c:a1e0::1]/', 'http://[ff02::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:10.0.0.1]/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/', 'http://[2001:db8::1]/',
    'http://2130706433/', 'http://0x7f000001/', 'http://0x7f.0.0.1/', 'http://017700000001/', 'http://0177.0.0.1/', 'http://127.1/', 'http://0/',
    'https://intranet.test/', 'https://mixed.test/doc', 'https://mapped.test/', 'https://tailnet.test/'];
  const out = {};
  for (const url of forbidden) out[url] = await code(url);
  const wrong = Object.entries(out).filter(([u, c]) => !(c === 'forbidden_address' || (u.includes('localhost.test.invalid') && c === 'dns')));
  assert.deepEqual(wrong, [], 'every non-public destination is refused');
  assert.equal(net.log.dials.length, dials0, 'none of them was dialled');
  // Redirects are validated before they are dialled.
  const d1 = net.log.dials.length;
  assert.equal(await code('https://example.test/to-metadata'), 'forbidden_address');
  assert.equal(await code('https://example.test/to-intranet'), 'forbidden_address');
  assert.equal(await code('https://example.test/to-loopback'), 'forbidden_address');
  assert.equal(await code('https://example.test/to-file'), 'bad_scheme');
  assert.equal(await code('https://example.test/to-http'), 'downgrade');
  assert.deepEqual(net.log.dials.slice(d1), Array(5).fill(`${ex.address}:443`), 'only the public first hop was dialled; no forbidden or plaintext address was');
  hops = 0; assert.equal(await code('https://example.test/hop/5'), 'ok:Landed'); assert.equal(hops, 6);
  hops = 0; assert.equal(await code('https://example.test/hop/6'), 'too_many_redirects'); assert.equal(hops, 6, 'the sixth redirect was not followed');
  // DNS rebinding: the address checked is the address dialled; the name is resolved once per hop.
  let answers = 0;
  const rebindWeb = net.web({ lookup: async (host) => { if (host !== 'rebind.test') return net.lookup(host); answers++; return [{ address: answers === 1 ? ex.address : '127.0.0.1', family: 4 }]; } });
  const d2 = net.log.dials.length;
  await rebindWeb.fetchPage('https://rebind.test/doc').catch((e) => e); // the fixture certificate is for another name: the TLS failure is not the point here
  assert.deepEqual([answers, net.log.dials.slice(d2)], [1, [`${ex.address}:443`]], 'one lookup; the dial went to the validated address');
  // Certificates.
  assert.equal(await code('https://other.test/'), 'tls', 'a certificate from an unknown issuer is refused');
  assert.equal(await code('https://wrongname.test/doc'), 'tls', 'a certificate for another name is refused');
  // Size and time.
  assert.equal(await code('https://example.test/bomb'), 'too_large', 'a 3 MiB decompressed body is refused, not cut');
  assert.equal(await code('https://example.test/big'), 'too_large');
  const quick = net.web({ deadlineMs: 600 });
  const t0 = Date.now();
  assert.equal(await code('https://slow.test/', quick), 'timeout'); const took = Date.now() - t0; assert.ok(took >= 550 && took < 3000, `deadline enforced (${took}ms)`);
  // Cancelling stops the work and closes the connection.
  const ac = new AbortController(); const closedBefore = slowClosed;
  const pending = web.open({ url: 'https://slow.test/x', signal: ac.signal }).catch((e) => e.code);
  await L.wait(300); ac.abort();
  assert.equal(await pending, 'cancelled'); await L.until(() => slowClosed > closedBefore, 3000, 'the cancelled connection to close');
  // Through the real router: the site never sees the tablet's token, a cookie or an Authorization header; a proxy in
  // the environment is not used.
  let proxyHits = 0;
  const proxy = L.net.createServer((s) => { proxyHits++; s.destroy(); }); proxy.listen(0, '127.0.0.1'); await new Promise((r) => proxy.once('listening', r)); L.onCleanup(() => proxy.close());
  const saved = {}; for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY']) { saved[k] = process.env[k]; process.env[k] = k === 'NODE_USE_ENV_PROXY' ? '1' : `http://secretuser:secretpass@127.0.0.1:${proxy.address().port}`; }
  try {
    const mac = await L.startMac({ providers: { messages: null, web } });
    const dev = mac.token('device');
    const before = net.log.requests.length;
    const r = await L.call(mac.endpoint(), '/web/open', { url: 'https://example.test/doc' }, { token: dev, headers: { Cookie: 'session=tablet-cookie' } });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const siteSaw = net.log.requests.slice(before);
    assert.equal(siteSaw.length, 1);
    const h = JSON.stringify(siteSaw[0].headers);
    assert.ok(!h.includes(dev) && !('authorization' in siteSaw[0].headers) && !('cookie' in siteSaw[0].headers) && !('proxy-authorization' in siteSaw[0].headers) && !h.includes('secretpass'), `the site received only: ${h}`);
    assert.equal(proxyHits, 0, 'the ambient proxy was not used');
    // A refused address through the router is an explicit error for the tablet.
    const meta = await L.call(mac.endpoint(), '/web/open', { url: 'http://169.254.169.254/latest/' }, { token: dev });
    assert.deepEqual([meta.status, meta.data.code], [403, 'forbidden_address']); assert.match(meta.data.error, /only opens public web sites/);
    await mac.stop();
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  L.save('fetch-trace.json', { refused_urls: refused, forbidden: out, dials: net.log.dials, lookups: net.log.lookups });
  t.note(`https and labelled http positives; ${Object.keys(refused).length} scheme/credential/port refusals; ${forbidden.length} private/loopback/link-local/CGNAT/reserved/mapped/alternate-spelling/DNS destinations refused with 0 dials; redirects to metadata, intranet, loopback, file and https→http refused before any forbidden dial; 5 redirects ok, 6th refused; rebinding: 1 lookup, dial to the validated address; unknown issuer and wrong name → tls; 3 MiB gzip and 2 MiB+10 → too_large; 600 ms deadline held (${took} ms); cancel closed the connection; site saw no token/cookie/authorization; proxy env unused`);
}

const norm = (s) => s.replace(/\s+/g, ' ').trim();

export async function content_fidelity(L, t) {
  const { assert } = L;
  const { extractHTML } = L.require(path.join(L.candidate, 'server/lib/textapps/extract'));
  const net = makeInternet(L);
  const byHost = {};
  for (const p of [...PAGES, LONG]) { const u = new URL(p.url); (byHost[u.hostname] ||= {})[u.pathname] = p.html; }
  let imageRequests = 0;
  const ready = [];
  for (const [host, pages] of Object.entries(byHost)) {
    ready.push(net.site(host, (req, res) => {
      if (/\.(jpg|png|gif)$/.test(req.url)) { imageRequests++; return html(res, '', { status: 404 }); }
      if (req.url === '/latin1') { res.writeHead(200, { 'Content-Type': 'text/html; charset=windows-1252' }); return res.end(Buffer.from('<html><title>Caf\xe9</title><body><main><p>Caf\xe9 \x96 na\xefve r\xe9sum\xe9, not garbled.</p></main></body></html>', 'latin1')); }
      if (req.url === '/meta-charset') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(Buffer.from('<html><head><meta charset="iso-8859-1"><title>M</title></head><body><main><p>D\xe9j\xe0 vu.</p></main></body></html>', 'latin1')); }
      if (req.url === '/unknown-charset') { res.writeHead(200, { 'Content-Type': 'text/html; charset=x-klingon-9' }); return res.end('<p>text</p>'); }
      if (req.url === '/bad-utf8') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(Buffer.concat([Buffer.from('<main><p>Good start '), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from(' good end.</p></main>')])); }
      if (req.url === '/huge') { res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }); return res.end(zlib.gzipSync(`<main>${'<p>All of this must arrive or none of it.</p>'.repeat(60000)}</main>`)); }
      if (pages[req.url]) return html(res, pages[req.url]);
      html(res, 'not found', { status: 404 });
    }).ready);
  }
  await Promise.all(ready);
  const web = net.web();
  const report = [];
  const cfg = { typing_coalesce_ms: 100, clean_after_partials: 100, quiet_ms: 3000 };
  for (const p of PAGES) {
    const doc = await web.open({ url: p.url });
    const text = doc.blocks.map((b) => b.text).join('\n');
    const json = JSON.stringify(doc);
    const missing = p.anchors.filter((a) => !norm(text).includes(norm(a)));
    const linkUrls = doc.links.map((l) => l.url);
    const missingLinks = p.links.filter((u) => !linkUrls.includes(u));
    const leaks = p.never.filter((n) => json.includes(n));
    // No word in the result that is not a word of the page (markers excepted).
    const source = norm(p.html.replace(/<(script|style|template)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"') + ' ' + [...p.html.matchAll(/alt="([^"]*)"/g)].map((m) => m[1]).join(' '));
    const words = new Set(source.split(/[\s|]+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean));
    const invented = [...new Set(text.split(/[\s|]+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean))].filter((w) => !words.has(w) && !['image', 'struck', 'out'].includes(w));
    assert.ok(doc.links.every((l) => /^https?:\/\//.test(l.url)), 'every link is an http(s) address');
    assert.equal(doc.title, p.title);
    // The same document on the tablet: every anchor is reachable by paging, every link by tapping or in the Links list.
    const paged = pageThrough(L, doc, cfg);
    const screenText = norm(paged.pages.join(' '));
    const lostOnScreen = p.anchors.filter((a) => !screenText.includes(norm(a)));
    const contentIds = doc.links.filter((l) => l.area === 'content').map((l) => l.id);
    const untappable = contentIds.filter((id) => !paged.tappable.has(id));
    const unlisted = doc.links.filter((l) => !paged.listed.includes(l.url)).map((l) => l.url);
    report.push({ fixture: p.name, anchors: `${p.anchors.length - missing.length}/${p.anchors.length}`, anchors_on_tablet: `${p.anchors.length - lostOnScreen.length}/${p.anchors.length}`, links: `${p.links.length - missingLinks.length}/${p.links.length}`, links_tappable: `${contentIds.length - untappable.length}/${contentIds.length}`, links_listed: `${doc.links.length - unlisted.length}/${doc.links.length}`, leakage: leaks.length, invented_words: invented.length, tablet_pages: paged.pages.length, missing, lostOnScreen, missingLinks, untappable, unlisted, leaks, invented });
  }
  L.save('fidelity-report.json', report);
  for (const r of report) {
    assert.deepEqual([r.missing, r.lostOnScreen, r.missingLinks, r.untappable, r.unlisted, r.leaks, r.invented], [[], [], [], [], [], [], []], `${r.fixture}: every anchor and link kept, nothing leaked or invented (${JSON.stringify(r).slice(0, 600)})`);
  }
  assert.equal(imageRequests, 0, 'no image was fetched');
  // Structure, not just words.
  const art = await web.open({ url: PAGES[0].url });
  const type = (needle) => art.blocks.find((b) => b.text.includes(needle));
  assert.deepEqual([type('Reading on paper').type, type('Reading on paper').level, type('Before you start').level, type('never recommend').type, type('Step 01').type, type('Step 01').marker, type('Step 24').marker, type('City | Readers').type, type('City | Readers').header, type('too short').type], ['heading', 1, 2, 'quote', 'list_item', '1.', '24.', 'table_row', true, 'code']);
  assert.match(type('too short').text, /if \(pages < 3\) \{\n {2}return "too short";\n\}/, 'code keeps its lines and indentation');
  assert.ok(art.links.filter((l) => l.area === 'navigation').some((l) => l.text === 'All guides') && art.notices.some((n) => /navigation is listed under Links/.test(n)), 'site navigation is kept apart, and said to be');
  // A page longer than two tablet screens: every paragraph once, in order, across the pages.
  const long = await web.open({ url: LONG.url });
  const lp = pageThrough(L, long, cfg);
  assert.ok(lp.pages.length >= 3, `the long page takes ${lp.pages.length} tablet pages`);
  const joined = norm(lp.pages.join(' '));
  let at = 0; for (const a of LONG.anchors) { const i = joined.indexOf(norm(a), at); assert.ok(i >= 0, `paragraph in order: ${a.slice(0, 20)}`); at = i + 1; }
  assert.equal(lp.tappable.size, 90, 'all 90 in-text links can be tapped on some page');
  // Size, charset.
  const err = async (u) => { try { await web.open({ url: u }); return 'ok'; } catch (e) { return `${e.code}: ${e.message}`; } };
  assert.match(await err('https://example.test/huge'), /^too_large: .*Nothing is shown rather than a cut-off page/);
  assert.match(await err('https://example.test/unknown-charset'), /^unsupported_charset: .*x-klingon-9.*not shown, to avoid garbled text/);
  const latin = await web.open({ url: 'https://example.test/latin1' });
  assert.deepEqual([latin.title, latin.blocks[0].text], ['Café', 'Café – naïve résumé, not garbled.']);
  assert.equal((await web.open({ url: 'https://example.test/meta-charset' })).blocks[0].text, 'Déjà vu.');
  const damaged = await web.open({ url: 'https://example.test/bad-utf8' });
  assert.ok(damaged.blocks[0].text.startsWith('Good start') && damaged.blocks[0].text.endsWith('good end.') && damaged.notices.some((n) => /could not be read/.test(n)), 'undecodable bytes are marked and announced, the rest is intact');
  // The extractor is deterministic.
  assert.deepEqual(extractHTML(PAGES[0].html, PAGES[0].url), extractHTML(PAGES[0].html, PAGES[0].url));
  t.note(report.map((r) => `${r.fixture}: anchors ${r.anchors} (on tablet ${r.anchors_on_tablet}, ${r.tablet_pages} pages), links ${r.links}, tappable ${r.links_tappable}, listed ${r.links_listed}, leakage ${r.leakage}, invented ${r.invented_words}`).join('; ') + `; long page ${lp.pages.length} tablet pages, 90/90 paragraphs in order, 90/90 links tappable; 0 image requests; >2 MiB → explicit error; unknown charset → explicit error; windows-1252 and meta charset decoded; bad UTF-8 marked and announced`);
}

// Drives the production Web app (host capture) with a document as the Mac's answer and pages through it.
function pageThrough(L, doc, cfg) {
  const open = [{ op: 'tap', target: 'key:x' }, { op: 'tap', target: 'key:.', at_ms: 100 }, { op: 'tap', target: 'key:t', at_ms: 200 }, { op: 'tap', target: 'key:e', at_ms: 300 }, { op: 'tap', target: 'key:s', at_ms: 400 }, { op: 'tap', target: 'key:t', at_ms: 500 }, { op: 'tap', target: 'key:return', at_ms: 600 }, { op: 'reply', req: 0, route: 'home-lan', body: doc, at_ms: 700 }];
  const first = L.appscript({ app: 'web', state_dir: L.tmp('webstate'), config: cfg, steps: open });
  // Drag up until the end of the text: each drag moves less than one screen, so nothing is skipped.
  const last = first.steps.at(-1).dump.last;
  const n = 1 + Math.ceil(last / 12); // a drag of 700 px moves 12 lines (58 px each) and less than one screen
  const steps = [...open];
  for (let i = 1; i < n; i++) steps.push({ op: 'drag', region: 'body', dy: -700, at_ms: 1000 + i * 100 });
  steps.push({ op: 'tap', target: 'links', at_ms: 1000 + n * 100 });
  const linkPages = 1 + Math.ceil(Math.max(0, doc.links.length - 11) / 10);
  for (let i = 1; i < linkPages; i++) steps.push({ op: 'drag', region: 'body', dy: -10 * 132, at_ms: 2000 + n * 100 + i * 100 });
  const run = L.appscript({ app: 'web', state_dir: L.tmp('webstate'), config: cfg, steps });
  const pages = []; const tappable = new Set(); const listed = [];
  run.steps.slice(open.length - 1, open.length - 1 + n).forEach((s) => { pages.push(s.dump.visible.body); for (const k of Object.keys(s.dump.targets)) if (k.startsWith('link:')) tappable.add(k.slice(5)); });
  if (run.steps[open.length - 2 + n].dump.top !== last) throw new Error(`dragging stopped at line ${run.steps[open.length - 2 + n].dump.top}, the text ends at ${last}`);
  run.steps.slice(open.length - 1 + n).forEach((s) => { for (const line of s.dump.visible.body.split('\n')) listed.push(line.split(' | ').pop()); });
  return { pages, tappable, listed };
}
