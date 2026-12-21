// System cases driven through the production tablet client. Part 2: web
// search and reading, the travel gateway, refresh rules and latency, offline.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { makeInternet, html, ddgPage, ddgNoResults } from './fixtures.mjs';
import { world, A } from './cases-tablet.mjs';

const CFG = { typing_coalesce_ms: 100, clean_after_partials: 100, quiet_ms: 3000 };
const para = (n) => Array.from({ length: n }, (_, i) => `<p>Paragraph ${i + 1} of the page, long enough to fill the line and wrap onto the next one on the tablet.</p>`).join('');

export async function search_open_follow_back(L, t) {
  const { assert } = L;
  const net = makeInternet(L);
  let mode = 'ok'; let releaseSlow = null;
  const results = [
    { href: '//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fdoc%3Fa%3D1%26b%3D2&rut=abc123', title: 'Wrapped <b>result</b> one', snippet: 'First exact snippet &amp; more.', shown: 'example.test/doc' },
    { href: 'https://example.test/second', title: 'Second result', snippet: 'Second exact snippet.' },
  ];
  await net.site('html.duckduckgo.com', (req, res) => {
    if (mode === '429') return html(res, 'slow down', { status: 429 });
    if (mode === 'captcha') return html(res, '<html><body><div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div></body></html>');
    if (mode === 'changed') return html(res, '<html><body><div class="serp"><a href="https://example.test/x">new layout</a></div></body></html>');
    if (mode === 'none') return html(res, ddgNoResults);
    html(res, ddgPage(results));
  }).ready;
  await net.site('example.test', (req, res) => {
    const u = req.url;
    if (u === '/doc?a=1&b=2') return html(res, `<html><head><title>First page</title></head><body><main><h1>First page</h1>${para(40)}<p>Go to <a href="/next">the next page</a> or <a href="/slow">the slow page</a>.</p></main></body></html>`);
    if (u === '/next') return html(res, '<html><head><title>Next page</title></head><body><main><h1>Next page</h1><p>You followed the link.</p></main></body></html>');
    if (u === '/old') { res.writeHead(301, { Location: '/next' }); return res.end(); }
    if (u === '/slow') { releaseSlow = () => html(res, '<html><head><title>Slow page</title></head><body><main><p>Late.</p></main></body></html>'); return undefined; }
    if (u === '/js') return html(res, '<html><head><title>App</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>');
    if (u === '/pdf') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end('%PDF-1.4'); }
    if (u === '/login') return html(res, 'sign in', { status: 401 });
    if (u === '/blocked') return html(res, 'no', { status: 403 });
    html(res, 'not found', { status: 404 });
  }).ready;
  const web = net.web();
  // The provider, by itself: one encoding of the query, ads skipped, wrapped links unwrapped.
  const found = await web.search({ query: 'two words & punctuation' });
  const q = net.log.requests.find((r) => r.host === 'html.duckduckgo.com');
  assert.equal(q.url, '/html/?q=two+words+%26+punctuation', 'the query is URL-encoded exactly once');
  assert.deepEqual(found.items, [{ title: 'Wrapped result one', url: 'https://example.test/doc?a=1&b=2', snippet: 'First exact snippet & more.' }, { title: 'Second result', url: 'https://example.test/second', snippet: 'Second exact snippet.' }]);
  assert.match(found.provider, /DuckDuckGo/);
  const fail = async (fn) => { try { const r = await fn(); return { ok: r }; } catch (e) { return { code: e.code, message: e.message }; } };
  const provider = {};
  for (const m of ['429', 'captcha', 'changed']) { mode = m; provider[m] = await fail(() => web.search({ query: 'x' })); }
  mode = 'none'; const none = await web.search({ query: 'zzzz' }); mode = 'ok';
  assert.deepEqual([provider['429'].code, provider.captcha.code, provider.changed.code, none.items.length, none.no_results], ['search_rate_limited', 'search_blocked', 'search_changed', 0, true]);
  for (const v of Object.values(provider)) assert.ok(!v.ok && v.message.length > 40, 'a provider failure is an explanation, never an empty result list');
  const pageErr = { js: await fail(() => web.open({ url: 'https://example.test/js' })), pdf: await fail(() => web.open({ url: 'https://example.test/pdf' })), login: await fail(() => web.open({ url: 'https://example.test/login' })), blocked: await fail(() => web.open({ url: 'https://example.test/blocked' })) };
  assert.deepEqual(Object.values(pageErr).map((v) => v.code), ['no_readable_text', 'unsupported_type', 'login_required', 'blocked']);
  assert.match(pageErr.js.message, /only through JavaScript/);
  assert.equal((await web.open({ url: 'https://example.test/old' })).url, 'https://example.test/next', 'a redirect ends at the validated final address');
  // On the tablet: search, open a result, read, follow a link, come back to the same place.
  const w = await world(L, { web });
  const before = net.log.requests.length;
  const c = await L.startClient({ app: 'web', endpoints: [w.ep], token: w.device });
  await c.type('two words & punctuation'); await c.tap('go');
  let d = await c.waitDump((x) => x.screen === 'results', 10000, 'the results');
  assert.deepEqual([d.query, d.results], ['two words & punctuation', 2]);
  assert.match(d.visible.body, /Wrapped result one \| https:\/\/example\.test\/doc\?a=1&b=2 \| First exact snippet & more\./);
  await c.frame('web-results');
  await c.tap('res:https://example.test/doc?a=1&b=2');
  d = await c.waitDump((x) => x.screen === 'page', 10000, 'the first page');
  assert.deepEqual([d.title, d.url, d.last > 0], ['First page', 'https://example.test/doc?a=1&b=2', true]);
  assert.ok(!Object.keys(d.targets).some((k) => /^page:/.test(k)), 'there are no page buttons');
  d = await c.drag('body', -600); assert.ok(d.top > 0, 'the page text follows the finger'); d = await c.drag('body', 900); assert.equal(d.top, 0);
  for (let i = 0; i < 40 && (d = await c.dump()).top < d.last; i++) await c.drag('body', -1000);
  d = await c.dump(); const lastPage = d.top; const lastBody = d.visible.body; assert.equal(d.top, d.last, 'the end of the page text');
  const nextLink = Object.keys(d.targets).find((k) => k.startsWith('link:') && /the next page/.test(lastBody)); assert.ok(nextLink, 'the in-text link is on the last page');
  await c.frame('web-page-last');
  await c.tap('link:1');
  d = await c.waitDump((x) => x.screen === 'page' && x.title === 'Next page', 10000, 'the linked page');
  assert.equal(d.url, 'https://example.test/next');
  await c.tap('back');
  d = await c.dump(); assert.deepEqual([d.title, d.top, d.visible.body], ['First page', lastPage, lastBody], 'Back returns to the same place in the same document');
  // A slow page is abandoned with Back; its late answer does not replace what is on screen.
  await c.tap('link:2');
  await L.until(() => releaseSlow, 8000, 'the slow page to be requested');
  d = await c.dump(); assert.deepEqual([d.busy, !!d.targets.back], [true, true]); assert.match(d.visible.bar, /\[Cancel\]/);
  await c.tap('back'); d = await c.dump(); assert.deepEqual([d.busy, d.title], [false, 'First page']);
  releaseSlow(); await L.wait(700);
  d = await c.dump(); assert.deepEqual([d.title, d.top], ['First page', lastPage], 'the late answer was ignored');
  // Explicit limits on the tablet.
  await c.tap('address'); await c.tap('clear'); await c.type('example.test/js'); await c.tap('go');
  d = await c.waitDump((x) => /only through JavaScript/.test(x.notice), 10000, 'the JavaScript-only notice'); assert.equal(d.screen, 'address');
  mode = '429'; await c.tap('clear'); await c.type('some words'); await c.tap('go');
  d = await c.waitDump((x) => /Search failed: .*refusing searches/.test(x.notice), 10000, 'the rate-limit notice'); mode = 'none';
  await c.tap('go'); d = await c.waitDump((x) => x.screen === 'results' && x.results === 0, 10000, 'the empty result screen'); assert.match(d.visible.body, /No results for these words/);
  await c.frame('web-no-results');
  assert.ok(net.log.requests.slice(before).every((r) => !('cookie' in r.headers) && !('authorization' in r.headers)), 'no cookie or credential went to any site');
  await c.stop();
  t.note(`query encoded once (${q.url}); 2 results with titles, snippets and unwrapped address, ad skipped; 429/CAPTCHA/changed markup → explicit errors, no-results explicit; JS-only, PDF, 401, 403 pages → explicit limits; redirect kept final address; tablet: search → result → page (${lastPage + 1} pages) → link → Back to the same page; a slow page cancelled with Back and its late answer ignored; JS-only and rate-limit notices and the no-results screen shown`);
}

export async function travel_gateway(L, t) {
  const { assert } = L;
  const net = makeInternet(L);
  await net.site('html.duckduckgo.com', (req, res) => html(res, ddgPage([{ href: 'https://example.test/doc', title: 'Doc', snippet: 'Snippet.' }]))).ready;
  await net.site('example.test', (req, res) => html(res, '<html><title>Doc</title><body><main><p>Road words.</p></main></body></html>')).ready;
  let answer = () => ({ stdout: 'SUBMITTED\n' });
  const w = await world(L, { web: net.web(), answer: (...a) => answer(...a) });
  const cert = L.makeCert(['travel-gateway.test']);
  const gw = await L.startGateway(w.mac, cert, { tokenSha: L.sha256(w.device) });
  const gep = gw.endpoint();
  // The home address is silent: something accepts the connection and never speaks.
  const silent = L.net.createServer(() => {}); silent.listen(0, '127.0.0.1'); await new Promise((r) => silent.once('listening', r)); L.onCleanup(() => silent.close());
  const home = { ...w.ep, url: `https://127.0.0.1:${silent.address().port}` };
  const c = await L.startClient({ app: 'messages', endpoints: [home, gep], token: w.device, root: withMarker(L) });
  let d = await c.waitDump((x) => x.conn.status === 'live' && x.conversations > 0, 15000, 'the list over the gateway');
  const failover = Date.now() - c.startedAt; // from the app's first request (to the silent home route) to live on the gateway
  assert.ok(failover <= 10000, `silent home route → live on the gateway in ${failover} ms`);
  assert.match(d.visible.title, /LIVE · travel-gateway/);
  d = await (async () => { await c.tap(`conv:${A}`); return c.waitDump((x) => x.loaded, 15000, 'the thread over the gateway'); })();
  await c.tap('write'); await c.type('via road'); await c.tap('send');
  d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'submitted', 15000, 'the send over the gateway');
  assert.deepEqual(w.m.sends().map((r) => r.args.slice(1)), [[A, 'via road']]);
  await c.frame('gateway-thread');
  // A send whose answer is lost with the gateway: the Mac sent once; the tablet asks, and never sends again.
  let release; const gate = new Promise((r) => { release = r; });
  answer = async () => { await gate; return { stdout: 'SUBMITTED\n' }; };
  await c.type('second'); await c.tap('send');
  await L.until(() => w.m.sends().length === 2, 8000, 'the second send to reach the Mac');
  await gw.stop(); release();
  d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'checking', 20000, 'the tablet to lose the answer');
  assert.match(d.notice, /Delivery uncertain — check Messages before sending again/); assert.equal(d.send_enabled, false);
  await c.tap('refresh'); await L.wait(1500);
  assert.equal(w.m.sends().length, 2, 'the lost answer caused no second send on any route');
  const gw2 = await L.startGateway(w.mac, cert, { tokenSha: L.sha256(w.device), port: gw.port });
  await c.tap('refresh');
  d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'submitted', 30000, 'the outcome once the gateway is back');
  assert.equal(w.m.sends().length, 2); await c.stop();
  // Web over the gateway.
  const cw = await L.startClient({ app: 'web', endpoints: [gep], token: w.device, root: withMarker(L) });
  await cw.type('road words'); await cw.tap('go'); d = await cw.waitDump((x) => x.screen === 'results' && x.results === 1, 15000, 'search over the gateway');
  await cw.tap('res:https://example.test/doc'); d = await cw.waitDump((x) => x.screen === 'page', 15000, 'a page over the gateway');
  assert.match(d.visible.title, /LIVE · travel-gateway/); assert.match(d.visible.body, /Road words\./);
  // The allow-list: the five original routes and the six new ones are forwarded for the paired token; nothing else is.
  const G = (method, p, o = {}) => L.request(`${gep.url}${p}`, { method, ca: gep.cert_pem, servername: gep.server_name, token: w.device, ...o });
  const forwarded = [];
  for (const [m, p, body] of [['GET', '/api/eink/v1/snapshot'], ['GET', '/api/eink/v1/push/health'], ['POST', '/api/eink/v1/select', {}], ['POST', '/api/eink/v1/view', {}],
    ['POST', '/api/eink/v1/apps/messages/conversations', {}], ['POST', '/api/eink/v1/apps/messages/thread', { conversation_id: A }], ['POST', '/api/eink/v1/apps/messages/send-status', { idempotency_key: 'unknown-key-000000001' }], ['POST', '/api/eink/v1/apps/web/search', { query: 'x' }], ['POST', '/api/eink/v1/apps/web/open', { url: 'https://example.test/doc' }]]) {
    const n = w.mac.seen.tls.length; const r = await G(m, p, { body });
    assert.ok(w.mac.seen.tls.length === n + 1 && !/this gateway forwards only/.test(r.text), `${m} ${p} is forwarded (${r.status})`); forwarded.push(`${m} ${p}`);
  }
  // events is a stream: the headers arrive through the gateway.
  await new Promise((resolve, reject) => { const u = new URL(gep.url); const req = L.https.request({ host: u.hostname, port: u.port, path: '/api/eink/v1/events', ca: gep.cert_pem, servername: gep.server_name, agent: false, headers: { Authorization: `Bearer ${w.device}` } }, (res) => { try { assert.equal(res.statusCode, 200); forwarded.push('GET /api/eink/v1/events'); resolve(); } catch (e) { reject(e); } req.destroy(); }); req.on('error', reject); req.end(); });
  forwarded.push('POST /api/eink/v1/apps/messages/send'); // exercised above through the tablet
  assert.equal(forwarded.length, 11);
  const stranger = w.mac.token('device'); const controller = w.mac.token('controller'); const hook = w.mac.token('hook');
  const refused = [
    ['GET', '/api/eink/v1/snapshot', { token: stranger }, 401], ['GET', '/api/eink/v1/snapshot', { token: controller }, 401], ['POST', '/api/eink/v1/hook', { token: hook, body: {} }, 403],
    ['POST', '/api/eink/v1/submit', { token: controller, body: {} }, 401], ['POST', '/api/eink/v1/key', { body: {} }, 403], ['POST', '/api/eink/v1/answer', { body: {} }, 403],['POST', '/api/eink/v1/pair', { body: {} }, 403], ['POST', '/api/eink/v1/apps/health', { body: {} }, 403],
    ['GET', '/api/sessions', {}, 403], ['GET', '/', {}, 403], ['GET', '/control/', {}, 403],
    ['POST', '/api/eink/v1/apps/messages/send/extra', { body: {} }, 403], ['POST', '/api/eink/v1/apps', { body: {} }, 403], ['POST', '/api/eink/v1/apps/web/open?url=https://example.test', { body: {} }, 403],
    ['GET', '/api/eink/v1/apps/web/open', {}, 403], ['DELETE', '/api/eink/v1/apps/messages/thread', {}, 403], ['POST', '/api/eink/v1/apps/web/%2e%2e/%2e%2e/key', { body: {} }, 403], ['POST', '/api/eink/v1/apps/web/../../key', { body: {} }, 403], ['POST', '/api/eink/v1/apps//web/open', { body: {} }, 403],
  ];
  // The tablet types and sends through the gateway: an empty command reaches Matrix and is refused there.
  for (const [m, p] of [['POST', '/api/eink/v1/submit'], ['PUT', '/api/eink/v1/draft']]) { const r = await G(m, p, { body: {} }); assert.equal(r.status, 400, `${m} ${p} from the tablet reaches Matrix → ${r.status} ${r.text.slice(0, 80)}`); }
  const n0 = w.mac.seen.tls.length;
  for (const [m, p, o, want] of refused) { const r = await G(m, p, o); assert.equal(r.status, want, `${m} ${p} → ${r.status} ${r.text.slice(0, 80)}`); }
  assert.equal(w.mac.seen.tls.length, n0, 'none of the refused requests reached the Mac');
  // An upstream the gateway cannot verify, and a Mac that is not there.
  const bad = await L.startGateway(w.mac, cert, { tokenSha: L.sha256(w.device), upstreamCa: L.makeCert(['matrix-eink.local']).pem });
  const br = await L.request(`${bad.endpoint().url}/api/eink/v1/snapshot`, { method: 'GET', ca: cert.pem, servername: cert.name, token: w.device });
  assert.equal(br.status, 502); assert.equal(w.mac.seen.tls.length, n0, 'an unverified Mac certificate: nothing was exchanged');
  await w.mac.sleep(); await cw.tap('refresh');
  d = await cw.waitDump((x) => /road route answered, but it could not reach the Mac/.test(x.notice), 20000, 'the visible error when the Mac is unreachable'); await cw.frame('gateway-mac-down');
  await cw.stop();
  // Plaintext and redirecting endpoints never get the credential.
  const probe = (endpoints) => { const f = path.join(L.tmp('pf'), 'config.json'); fs.writeFileSync(f, JSON.stringify({ endpoints, token: w.device })); return L.spawnSync(path.join(L.candidate, 'scripts/rm2-preflight'), ['--local', f], { encoding: 'utf8' }); };
  const plain = L.http.createServer((req, res) => { plainHits.push(req.headers.authorization); res.end('x'); }); const plainHits = []; plain.listen(0, '127.0.0.1'); await new Promise((r) => plain.once('listening', r)); L.onCleanup(() => plain.close());
  let p = probe([{ name: 'plain', url: `http://127.0.0.1:${plain.address().port}` }]); assert.equal(p.status, 2); assert.match(p.stderr + p.stdout, /only https is allowed/); assert.deepEqual(plainHits, []);
  const redir = L.spawn(process.execPath, ['-e', `require('https').createServer({ key: require('fs').readFileSync(${JSON.stringify(cert.key)}), cert: require('fs').readFileSync(${JSON.stringify(cert.cert)}) }, (q, s) => { s.writeHead(302, { Location: 'http://127.0.0.1:${plain.address().port}/api/eink/v1/snapshot' }); s.end(); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`], { stdio: ['ignore', 'pipe', 'ignore'] });
  L.registerProc(redir); const rport = await new Promise((r) => redir.stdout.once('data', (b) => r(Number(String(b).trim()))));
  p = probe([{ name: 'redirecting', url: `https://127.0.0.1:${rport}`, cert_pem: cert.pem, server_name: cert.name, pin_sha256: cert.pin }]);
  assert.match(p.stdout, /"stage":"redirect"/); assert.deepEqual(plainHits, [], 'the redirect target never received the token');
  L.save('gateway-trace.json', { forwarded, refused: refused.map(([m, pth, , s]) => `${m} ${pth} → ${s}`), failover_ms: failover, gateway_log: (gw.stderr + gw2.stderr).slice(0, 2000) });
  t.note(`silent home route → live on the gateway in ${failover} ms (≤ 10 s), status "LIVE · travel-gateway"; list, thread, Send (once), search and open worked over it; 11 routes forwarded; ${refused.length} others (wrong token, controller, hook, legacy, prefix/suffix, query, method, traversal) refused with 0 requests reaching the Mac; unverified upstream → 502; Mac down → visible error; a send whose answer was lost with the gateway was not repeated and resolved to submitted once the gateway returned (2 sends for 2 taps); plaintext and redirect endpoints got no credential`);
}

// A device root whose first-run check is already done is not needed here; the harness taps through it.
function withMarker(L) { return L.deviceRoot(); }

export async function refresh_latency(L, t) {
  const { assert } = L;
  const conv = { id: 'chat-A', label: 'Alex', participants: ['a@example.test'], group: false, service: 'iMessage', last_at: '2026-01-02T11:00:00Z', preview: 'hi' };
  const msgs = Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, sender: i % 2 ? 'me' : 'a@example.test', direction: i % 2 ? 'outgoing' : 'incoming', timestamp: '2026-01-02T11:00:00Z', text: `line ${i} of the thread`, kind: 'text' }));
  const thread = { conversation_id: 'chat-A', label: 'Alex', participants: ['a@example.test'], group: false, service: 'iMessage', items: [...msgs].reverse().slice(0, 30), next_cursor: null };
  const openThread = [{ op: 'reply', req: 0, route: 'home-lan', body: { items: [conv], next_cursor: null } }, { op: 'tap', target: 'conv:chat-A', at_ms: 1000 }, { op: 'reply', req: 1, route: 'home-lan', body: { ...thread, items: [...msgs].reverse() }, at_ms: 1100 }, { op: 'tap', target: 'write', at_ms: 2000 }];
  // 1. 100 key and page events: each one's feedback is painted within 100 ms, as a partial refresh.
  const letters = 'thequickbrownfoxjumpsoverthelazydogandkeepsgoingonuntilsixty'.split('');
  const steps = [...openThread]; let at = 5000; const events = [];
  for (let i = 0; i < 60; i++) { steps.push({ op: 'tap', target: `key:${letters[i]}`, at_ms: at }); events.push({ i: steps.length - 1, at, kind: 'key' }); at += 137; }
  steps.push({ op: 'tap', target: 'hide', at_ms: at += 500 });
  for (let i = 0; i < 40; i++) { at += 211; steps.push({ op: 'drag', region: 'body', dy: i % 2 === 0 ? 500 : -500, at_ms: at }); events.push({ i: steps.length - 1, at, kind: 'page' }); }
  steps.push({ op: 'tick', at_ms: at + 80 });
  const run = L.appscript({ app: 'messages', state_dir: L.tmp('lat'), config: CFG, steps, frames_dir: path.join(L.artifacts, 'latency-frames') });
  const delays = [];
  for (const ev of events) {
    // Feedback for an event is the first refresh at or after it (the next step's record holds refreshes that came due later).
    const rf = [...run.steps[ev.i].refreshes, ...(run.steps[ev.i + 1] ? run.steps[ev.i + 1].refreshes : [])].filter((r) => r.at_ms >= ev.at);
    assert.ok(rf.length > 0, `event ${ev.i} (${ev.kind}) produced visible feedback`);
    assert.ok(rf.every((r) => r.mode === 'partial'), `event ${ev.i}: no full-screen paint`);
    const first = Math.min(...rf.map((r) => r.at_ms));
    delays.push(first - ev.at);
    for (const r of rf) assert.ok(r.rect[0] >= 0 && r.rect[1] >= 0 && r.rect[0] + r.rect[2] <= 1404 && r.rect[1] + r.rect[3] <= 1872, 'refresh inside the panel');
  }
  assert.equal(delays.length, 100); assert.ok(Math.max(...delays) <= 100, `slowest local feedback ${Math.max(...delays)} ms`);
  assert.equal(run.steps.at(-1).dump.full_paints, 1, 'one full paint at launch, none while typing or paging');
  assert.equal(run.steps.flatMap((s) => s.refreshes).filter((r) => r.mode !== 'partial').length, 0);
  // Regions fit the panel and do not overlap, with and without the keyboard.
  for (const idx of [3, events[0].i, steps.length - 2]) {
    const regs = Object.entries(run.steps[idx].dump.regions);
    for (const [n, r] of regs) assert.ok(r[0] >= 0 && r[1] >= 0 && r[0] + r[2] <= 1404 && r[1] + r[3] <= 1872 && r[2] > 0 && r[3] > 0, `region ${n} fits 1404x1872`);
    for (let a = 0; a < regs.length; a++) for (let b = a + 1; b < regs.length; b++) { const [, x] = regs[a]; const [, y] = regs[b]; assert.ok(x[0] + x[2] <= y[0] || y[0] + y[2] <= x[0] || x[1] + x[3] <= y[1] || y[1] + y[3] <= x[1], `regions ${regs[a][0]} and ${regs[b][0]} do not overlap`); }
    const tg = Object.entries(run.steps[idx].dump.targets); for (const [n, r] of tg) assert.ok(r[0] >= 0 && r[1] >= 0 && r[0] + r[2] <= 1404 && r[1] + r[3] <= 1872, `control ${n} is on the panel`);
  }
  // 2. 100 unchanged updates: zero paints.
  const same = [...openThread.slice(0, 3)]; let ta = 30000;
  for (let i = 0; i < 100; i++) { same.push({ op: 'tick', at_ms: ta }); same.push({ op: 'reply', req: 2 + i, route: 'home-lan', body: { ...thread, items: [...msgs].reverse() }, at_ms: ta + 50 }); ta += 21000; }
  const idle = L.appscript({ app: 'messages', state_dir: L.tmp('idle'), config: CFG, steps: same });
  assert.equal(idle.requests.length, 102, 'each tick asked the Mac again');
  assert.equal(idle.steps.slice(3).flatMap((s) => s.refreshes).length, 0, '100 identical answers painted nothing');
  // 3. The owed clean refresh: only after 3 quiet seconds with no finger down; resume starts over.
  const cl = { ...CFG, clean_after_partials: 5 };
  const cs = [...openThread]; let tc = 5000;
  for (let i = 0; i < 8; i++) cs.push({ op: 'tap', target: `key:${letters[i]}`, at_ms: tc += 300 }); // more than 5 partials: a clean is owed
  const lastKey = tc;
  cs.push({ op: 'tick', at_ms: lastKey + 2900 }); const iBefore = cs.length - 1;
  cs.push({ op: 'tick', at_ms: lastKey + 3400 }); const iAfter = cs.length - 1;
  for (let i = 0; i < 8; i++) cs.push({ op: 'tap', target: `key:${letters[i]}`, at_ms: tc = lastKey + 5000 + i * 300 }); // owed again
  const held = tc + 500;
  cs.push({ op: 'touch', touch: [0x10, 1, 700, 400], at_ms: held }); // a finger rests on the screen
  cs.push({ op: 'tick', at_ms: held + 6000 }); const iHeld = cs.length - 1;
  cs.push({ op: 'touch', touch: [0x10, 2, 300, 400], at_ms: held + 6100 }); cs.push({ op: 'touch', touch: [0x11, 1, 700, 400], at_ms: held + 6200 }); // a second finger, the first lifts
  cs.push({ op: 'tick', at_ms: held + 9500 }); const iMulti = cs.length - 1;
  cs.push({ op: 'touch', touch: [0x11, 2, 300, 400], at_ms: held + 9600 }); // the last finger lifts
  cs.push({ op: 'tick', at_ms: held + 12500 }); const iEarly = cs.length - 1; // 2.9 s after the release
  cs.push({ op: 'tick', at_ms: held + 12700 }); const iLate = cs.length - 1; // 3.1 s after the release
  for (let i = 0; i < 8; i++) cs.push({ op: 'tap', target: `key:${letters[i]}`, at_ms: held + 14000 + i * 300 });
  cs.push({ op: 'suspend', at_ms: held + 17000 }); cs.push({ op: 'resume', at_ms: held + 17500 }); const iResume = cs.length - 1;
  cs.push({ op: 'tick', at_ms: held + 25000 }); const iAfterResume = cs.length - 1;
  const clean = L.appscript({ app: 'messages', state_dir: L.tmp('clean'), config: cl, steps: cs });
  const modes = (i) => clean.steps[i].refreshes.map((r) => r.mode);
  const cleanAt = clean.steps[iAfter].refreshes.find((r) => r.mode === 'clean');
  assert.ok(!modes(iBefore).includes('clean') && cleanAt && cleanAt.at_ms >= lastKey + 3000, `the clean refresh waited for 3 quiet seconds (${cleanAt && cleanAt.at_ms - lastKey} ms after the last key)`);
  assert.ok(!modes(iHeld).includes('clean'), 'no clean refresh while a finger is held, however long');
  assert.ok(!modes(iMulti).includes('clean'), 'nor while the second finger is still down');
  assert.ok(!modes(iEarly).includes('clean') && modes(iLate).includes('clean'), 'it comes 3 s after the last finger lifts');
  assert.ok(modes(iResume).includes('init') && !modes(iAfterResume).includes('clean'), 'resume repaints once and owes no clean refresh');
  // 4. A stalled request does not block typing, Cancel or Exit.
  const st = L.appscript({ app: 'web', state_dir: L.tmp('stall'), config: CFG, steps: [{ op: 'tap', target: 'key:a' }, { op: 'tap', target: 'key:.', at_ms: 200 }, { op: 'tap', target: 'key:b', at_ms: 400 }, { op: 'tap', target: 'key:b', at_ms: 600 }, { op: 'tap', target: 'go', at_ms: 1000 }, { op: 'tap', target: 'key:c', at_ms: 1500 }, { op: 'tick', at_ms: 1600 }, { op: 'tap', target: 'cancel', at_ms: 2000 }, { op: 'tap', target: 'key:d', at_ms: 2500 }, { op: 'tick', at_ms: 2600 }, { op: 'tap', target: 'exit', at_ms: 3000 }] });
  assert.deepEqual([st.requests.length, st.steps[4].dump.busy, st.steps[6].dump.field, st.steps[7].dump.busy, st.steps[7].dump.notice, st.steps[9].dump.field], [1, true, 'a.bbc', false, 'Cancelled.', 'a.bbcd']);
  const typedWhileStalled = st.steps[6].refreshes.concat(st.steps[5].refreshes).filter((r) => r.at_ms >= 1500); assert.ok(typedWhileStalled.length > 0 && Math.min(...typedWhileStalled.map((r) => r.at_ms)) - 1500 <= 100, 'typing is painted on time while a request hangs');
  // 5. Extraction speed: a 1 MiB page, 5 warm-ups, 30 measured runs, nearest-rank 95th percentile.
  const { extractHTML } = L.require(path.join(L.candidate, 'server/lib/textapps/extract'));
  let big = '<html><head><title>Big</title></head><body><nav><a href="/a">A</a></nav><main><h1>Big page</h1>'; let k = 0;
  while (Buffer.byteLength(big) < 1024 * 1024) { k++; big += `<h2>Section ${k}</h2><p>Paragraph ${k} with <a href="/ref/${k}">a link</a>, some <em>emphasis</em> and enough words to look like prose on a real page.</p><ul><li>Item one of ${k}</li><li>Item two of ${k}</li></ul><table><tr><th>K</th><th>V</th></tr><tr><td>${k}</td><td>${k * 7}</td></tr></table>`; }
  big += '</main></body></html>';
  for (let i = 0; i < 5; i++) extractHTML(big, 'https://example.test/big');
  const samples = []; let blocks = 0;
  for (let i = 0; i < 30; i++) { const s = performance.now(); const doc = extractHTML(big, 'https://example.test/big'); samples.push(Math.round((performance.now() - s) * 100) / 100); blocks = doc.blocks.length; }
  const sorted = [...samples].sort((a, b) => a - b); const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
  assert.ok(blocks > 5 * k - 10, 'the whole page was extracted in each run'); assert.ok(p95 <= 500, `p95 ${p95} ms`);
  const go = L.spawnSync('go', ['version'], { encoding: 'utf8' }).stdout.trim();
  L.save('timing.json', { machine: { cpu: os.cpus()[0].model, cores: os.cpus().length, platform: `${os.platform()} ${os.release()} ${os.arch()}`, node: process.version, go }, local_feedback_ms: { events: 100, samples: delays, max: Math.max(...delays) }, extraction_ms: { bytes: Buffer.byteLength(big), warmups: 5, samples, p95_nearest_rank: p95, max: sorted.at(-1) }, note: 'Host timings with a scripted clock for the tablet and a real clock for extraction. They say nothing about the e-ink panel or a network.' });
  t.note(`100 key/page events: feedback scheduled after max ${Math.max(...delays)} ms (limit 100), all partial refreshes, 1 full paint at launch; regions and controls inside 1404x1872 and disjoint; 100 unchanged updates → 0 paints; clean refresh only after ≥3 s quiet and no finger (held, two fingers, release) and reset by resume; stalled request did not block typing, Cancel or Exit; extraction of ${Buffer.byteLength(big)} bytes: p95 ${p95} ms over 30 runs after 5 warm-ups (${os.cpus()[0].model}, ${process.version})`);
}

export async function offline_errors(L, t) {
  const { assert } = L;
  const net = makeInternet(L);
  let searchMode = 'ok';
  await net.site('html.duckduckgo.com', (req, res) => (searchMode === '429' ? html(res, 'x', { status: 429 }) : html(res, ddgPage([{ href: 'https://example.test/doc', title: 'Doc', snippet: 's' }])))).ready;
  await net.site('example.test', (req, res) => { if (req.url === '/blocked') return html(res, 'no', { status: 403 }); if (req.url === '/slow') return undefined; return html(res, `<html><title>Doc</title><body><main>${para(30)}</main></body></html>`); }).ready;
  let answer = () => ({ stdout: 'SUBMITTED\n' });
  let dbBroken = false;
  const w = await world(L, { messages: 40, web: net.web({ deadlineMs: 1500 }), answer: (...a) => answer(...a), gateThread: async () => { if (dbBroken) throw Object.assign(new Error('The Mac has not allowed the Matrix service to read Messages. On the Mac: System Settings → Privacy & Security → Full Disk Access → turn it on for node, then restart Matrix.'), { status: 503, code: 'messages_permission' }); } });
  const seen = {};
  const c = await L.startClient({ app: 'messages', endpoints: [w.ep], token: w.device });
  await c.waitDump((x) => x.conversations > 0, 10000, 'the list');
  await c.tap(`conv:${A}`); let d = await c.waitDump((x) => x.loaded, 8000, 'the thread');
  await c.drag('body', 500); await c.tap('write'); await c.type('keep me'); await c.tap('hide');
  d = await c.dump(); const reading = { page: d.top, body: d.visible.body };
  // The Mac goes away while reading with a draft.
  await w.mac.sleep(); await c.tap('refresh');
  d = await c.waitDump((x) => x.conn.status === 'offline', 20000, 'offline');
  assert.match(d.visible.title, /OFFLINE — last confirmed \d\d:\d\d:\d\d/); assert.match(d.notice, /No answer from the Mac.*tap Refresh/);
  assert.deepEqual([d.visible.body, d.top, d.draft, d.send_enabled, !!d.targets.send], [reading.body, reading.page, 'keep me', false, false], 'the text and the draft stay; nothing is called live; Send is off');
  assert.match(d.visible.draft, /Not sent/); await c.frame('offline-thread'); seen.unreachable = d.notice;
  // Asleep and awake again while the Mac is away: still not live, nothing sent.
  c.send({ suspend: true }); d = await c.waitDump((x) => x.conn.status === 'suspended', 3000, 'suspended'); assert.match(d.visible.title, /SUSPENDED/);
  c.send({ resume: true }); d = await c.waitDump((x) => x.conn.status === 'offline' || x.conn.status === 'stale', 20000, 'after resume without the Mac'); assert.ok(!/LIVE/.test(d.visible.title)); assert.equal(d.send_enabled, false);
  // One Refresh after the Mac is back restores everything in place.
  await w.mac.wake(); await c.tap('refresh');
  d = await c.waitDump((x) => x.conn.status === 'live' && x.loaded, 15000, 'live again');
  assert.deepEqual([d.draft, d.send_enabled], ['keep me', true]); assert.match(d.visible.title, /LIVE · home-lan/);
  assert.equal(w.m.sends().length, 0, 'losing the link and sleeping sent nothing');
  // Messages cannot be read.
  dbBroken = true; await c.tap('refresh');
  d = await c.waitDump((x) => /could not be read: .*Full Disk Access/.test(x.notice), 8000, 'the unreadable-database notice'); assert.equal(d.send_enabled, false); assert.equal(d.conn.status, 'live'); seen.database = d.notice; dbBroken = false;
  await c.tap('refresh'); await c.waitDump((x) => x.loaded && x.send_enabled, 8000, 'readable again');
  // The helper fails before sending; then a send with an unknown result.
  answer = () => ({ error: { code: 1 }, stderr: 'execution error: MATRIX-PRECHECK -600 Application isn’t running. (9001)' });
  await c.tap('send'); d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'failed', 8000, 'the helper failure'); assert.match(d.notice, /Not sent: .*could not be asked.*Nothing was sent/); assert.equal(d.draft, 'keep me'); seen.helper = d.notice;
  answer = () => ({ error: { killed: true, signal: 'SIGKILL' } });
  await c.tap('send'); d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'uncertain', 8000, 'the uncertain send'); assert.match(d.notice, /Delivery uncertain — check Messages before sending again/); seen.uncertain = d.notice; await c.frame('uncertain-send');
  // The tablet's token is revoked.
  const tok = w.mac.auth.list().find((x) => x.scope === 'device' && !x.revoked); w.mac.auth.revoke(tok.id);
  await c.tap('refresh'); d = await c.waitDump((x) => /no longer paired.*rm2-install/.test(x.notice), 8000, 'the revoked-token notice'); assert.equal(d.send_enabled, false); seen.revoked = d.notice; await c.stop();
  // The Mac's identity cannot be verified: never live, never plaintext.
  const dev2 = w.mac.token('device');
  const bad = await L.startClient({ app: 'messages', endpoints: [{ ...w.ep, pin_sha256: 'ab'.repeat(32) }], token: dev2, root: L.deviceRoot() });
  d = await bad.waitDump((x) => x.conn.status === 'offline', 20000, 'the TLS failure'); assert.match(d.notice + d.conn.detail, /identity could not be verified/); assert.match(d.visible.body, /No conversations can be shown\./); assert.equal(d.conversations, 0); seen.tls = d.conn.detail; await bad.stop();
  // Web: a blocked page, a rate-limited search, a site that does not answer.
  const cw = await L.startClient({ app: 'web', endpoints: [w.ep], token: dev2 });
  await cw.type('example.test/doc'); await cw.tap('go'); d = await cw.waitDump((x) => x.screen === 'page', 10000, 'a page'); const page = d.visible.body;
  const failOpen = async (addr, re, key) => { await cw.tap('address'); await cw.tap('clear'); await cw.type(addr); await cw.tap('go'); const x = await cw.waitDump((y) => re.test(y.notice), 15000, key); seen[key] = x.notice; await cw.tap('cancel'); const back = await cw.dump(); assert.deepEqual([back.screen, back.visible.body], ['page', page], `${key}: the page that was open is still there`); };
  await failOpen('example.test/blocked', /not opened: .*refused to show this page/, 'blocked');
  await failOpen('example.test/slow', /not opened: .*did not answer in time/, 'timeout');
  searchMode = '429'; await failOpen('some words', /Search failed: .*refusing searches.*Try again/, 'rate_limit');
  await cw.frame('web-error-kept-page');
  // The display fails: the client stops instead of showing a frozen screen, and a launcher closes a client that hangs.
  cw.send({ fail_panel: 1 }); await cw.drag('body', -600).catch(() => {}); await L.until(() => cw.exited(), 8000, 'the client to stop when the display fails');
  assert.notEqual(cw.proc.exitCode, 0); assert.match(cw.stderr, /display backend failed/);
  const frozen = path.join(L.tmp('frozen'), 'matrix-rm2'); fs.writeFileSync(frozen, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
  const dir = path.join(L.tmp('apps'), 'matrix-web'); fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(path.join(L.candidate, 'rm2/app/textapp-launch.sh'), path.join(dir, 'launch.sh'));
  const t0 = Date.now();
  const wd = L.spawnSync('/bin/sh', [path.join(dir, 'launch.sh')], { encoding: 'utf8', timeout: 30000, env: { ...process.env, MATRIX_RM2_BIN: frozen, MATRIX_APP_STATE: L.tmp('wdstate'), MATRIX_APP_CONFIG: '/nonexistent', MATRIX_RM2_STATE: L.tmp('wdshared'), MATRIX_RM2_WATCHDOG_SECONDS: '2' } });
  assert.equal(wd.status, 70, `the watchdog closed the frozen client (${Date.now() - t0} ms)`);
  assert.equal(new Set(Object.values(seen)).size, Object.keys(seen).length, 'each failure has its own text');
  L.save('error-texts.json', seen);
  t.note(`Mac gone while reading with a draft: OFFLINE with last-confirmed time, same text and page, draft Not sent, Send off; suspend/resume without the Mac never showed LIVE; one Refresh after wake restored LIVE with the draft; 0 sends; ${Object.keys(seen).length} distinct visible errors with what to do (${Object.keys(seen).join(', ')}); web errors left the open page in place; display failure stopped the client; the launcher watchdog closed a frozen client with exit 70`);
}
