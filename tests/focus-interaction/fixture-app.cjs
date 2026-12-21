'use strict';
// Loopback capability fixture for tests/focus-interaction. It is a plain local web app (no Matrix code) that
// exercises every browser capability a real app uses: buttons, inputs, menus, links, SPA history, forms,
// dialogs, popups, file pickers, downloads, top navigation, fetch, cookies, redirects, SSE and WebSocket.
// Every handler is driven by the test with real clicks and keystrokes; the server records what it received at
// /__rec so a test can prove a form or POST arrived exactly once and what the upstream was sent.
//
//   node fixture-app.cjs <portFile> [port]        writes "<port> <pid>" once listening
const http = require('http');
const fs = require('fs');
const path = require('path');
let WebSocketServer = null;
try { ({ WebSocketServer } = require('ws')); } catch { /* ws comes from the repo's node_modules */ }

const [portFile, fixedPort] = process.argv.slice(2);
process.on('SIGHUP', () => {});
const rec = { forms: [], posts: [], headers: [], cookies: [], ws: [], sseOpen: 0, reqs: [], creds: [] };
// Every header or cookie name that would be a Matrix/gateway/helper credential if it ever reached an app.
const CRED = /^(authorization|proxy-authorization|x-matrix.*|x-vc-.*|tailscale-.*|x-forwarded-.*|forwarded|via)$/i;
const CRED_COOKIE = /^(vcgw|vcl|__vc|matrix[-_])/i;
const noteCreds = (where, h) => { for (const k of Object.keys(h)) if (CRED.test(k)) rec.creds.push(`${where} header ${k}`); for (const c of String(h.cookie || '').split(';')) { const n = c.split('=')[0].trim(); if (n && CRED_COOKIE.test(n)) rec.creds.push(`${where} cookie ${n}`); } };
const DL_BYTES = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255, 10, 13, 65, 66, 67]);

const shell = (title, body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;

const INDEX = shell('Fixture app', `
<h1 id="title">Fixture app</h1>
<section><button id="count-btn" type="button">Count</button> <span id="count">0</span> <span id="srv"></span></section>
<section><input id="text" type="text" placeholder="type here"> <span id="echo"></span></section>
<section><button id="menu-btn" type="button" aria-haspopup="menu">Menu</button>
  <ul id="menu" hidden><li><button type="button" data-v="alpha">alpha</button></li><li><button type="button" data-v="beta">beta</button></li></ul>
  <span id="menu-val"></span></section>
<section><a id="link-rel" href="/page2">relative link</a> <a id="abs-link" href="#">absolute link</a> <a id="real-origin-link" href="__ABS__/page2">hard-coded real-address link</a>
  <a id="redir-link" href="/redir">redirect link</a> <a id="policy-link" href="/policy">csp page</a></section>
<section><button id="spa-a" type="button">spa a</button> <button id="spa-b" type="button">spa b</button>
  <button id="hist-back" type="button">back</button> <button id="hist-fwd" type="button">forward</button> <span id="route"></span></section>
<form id="form" method="post" action="/form"><input id="form-name" name="name"><button id="form-submit" type="submit">Send form</button></form>
<section><button id="alert-btn" type="button">Alert</button> <button id="confirm-btn" type="button">Confirm</button>
  <button id="prompt-btn" type="button">Prompt</button> <span id="dlg-out"></span></section>
<section><button id="open-btn" type="button">window.open</button> <a id="blank-link" target="_blank" href="/popup?via=blank">target blank</a></section>
<section><input id="file" type="file"> <span id="file-out"></span></section>
<section><a id="dl-link" href="/dl.bin" download="payload.bin">download</a></section>
<section><button id="copy-btn" type="button">copy text</button> <span id="copy-out"></span></section>
<section><a id="top-link" target="_top" href="/landing">top navigation</a></section>
<section><button id="fetch-get" type="button">fetch get</button> <button id="fetch-post" type="button">fetch post</button> <span id="fetch-out"></span>
  <button id="cookie-set" type="button">set cookie</button> <button id="cookie-get" type="button">read cookie</button> <span id="cookie-out"></span></section>
<section><span id="sse-out"></span> <button id="ws-btn" type="button">ws echo</button> <span id="ws-out"></span></section>
<script>
const $ = id => document.getElementById(id);
const route = () => { $('route').textContent = 'route:' + location.pathname; };
let n = 0;
$('count-btn').addEventListener('click', () => { n += 1; $('count').textContent = String(n); });
$('text').addEventListener('input', e => { $('echo').textContent = 'echo:' + e.target.value; });
$('menu-btn').addEventListener('click', () => { $('menu').hidden = !$('menu').hidden; $('menu-btn').setAttribute('aria-expanded', String(!$('menu').hidden)); });
$('menu').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; $('menu-val').textContent = 'menu:' + b.dataset.v; $('menu').hidden = true; });
$('spa-a').addEventListener('click', () => { history.pushState({}, '', '/spa/a'); route(); });
$('spa-b').addEventListener('click', () => { history.pushState({}, '', '/spa/b'); route(); });
$('hist-back').addEventListener('click', () => history.back());
$('hist-fwd').addEventListener('click', () => history.forward());
addEventListener('popstate', route); route();
// An app that builds absolute links from the origin it is served from (location.origin, new URL(.., location.href)).
$('abs-link').href = location.origin + '/page2';
$('alert-btn').addEventListener('click', () => { alert('hello-alert'); $('dlg-out').textContent = 'alert:returned'; });
$('confirm-btn').addEventListener('click', () => { $('dlg-out').textContent = 'confirm:' + confirm('proceed?'); });
$('prompt-btn').addEventListener('click', () => { $('dlg-out').textContent = 'prompt:' + prompt('your name?', 'dflt'); });
$('open-btn').addEventListener('click', () => { window.open('/popup?via=open', 'fx-popup'); });
$('file').addEventListener('change', async e => { const f = e.target.files[0]; $('file-out').textContent = f ? 'file:' + f.name + '|' + await f.text() : 'file:none'; });
$('fetch-get').addEventListener('click', async () => { const r = await fetch('/api/get?x=1'); $('fetch-out').textContent = 'get:' + r.status + ':' + await r.text(); });
$('fetch-post').addEventListener('click', async () => { const r = await fetch('/api/post', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1, b: 'two' }) }); $('fetch-out').textContent = 'post:' + r.status + ':' + await r.text(); });
$('cookie-set').addEventListener('click', async () => { await fetch('/api/cookie/set'); $('cookie-out').textContent = 'cookie:set'; });
$('cookie-get').addEventListener('click', async () => { const r = await fetch('/api/cookie/get'); $('cookie-out').textContent = 'cookie:' + await r.text(); });
$('copy-btn').addEventListener('click', () => { navigator.clipboard.writeText('copied-text-42').then(() => { $('copy-out').textContent = 'copy:ok'; }, e => { $('copy-out').textContent = 'copy:denied'; }); });
const es = new EventSource('/events'); es.onmessage = e => { $('sse-out').textContent = 'sse:' + e.data; };
$('ws-btn').addEventListener('click', () => { const w = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws'); w.onopen = () => w.send('ping-1'); w.onmessage = e => { $('ws-out').textContent = 'ws:' + e.data; w.close(); }; w.onerror = () => { $('ws-out').textContent = 'ws:error'; }; });
</script>`);

const POPUP = shell('Popup', `<h1 id="p-title">Popup page</h1><button id="p-confirm" type="button">popup confirm</button> <span id="p-out"></span>
<script>document.getElementById('p-confirm').addEventListener('click', () => { document.getElementById('p-out').textContent = 'pconfirm:' + confirm('popup ok?'); });</script>`);

function readBody(req) { return new Promise(r => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); }); }

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (p !== '/__rec') noteCreds(`${req.method} ${p}`, req.headers);
  if (p !== '/__rec') rec.reqs.push({ m: req.method, p, dest: req.headers['sec-fetch-dest'] || null, site: req.headers['sec-fetch-site'] || null, mode: req.headers['sec-fetch-mode'] || null });
  // FX_DENY=csp|xfo: every document forbids being framed by anything (the app's own policy), as a hardened app would.
  const deny = process.env.FX_DENY === 'csp' ? { 'content-security-policy': "frame-ancestors 'none'" } : process.env.FX_DENY === 'xfo' ? { 'x-frame-options': 'DENY' } : {};
  const html = (b, code = 200) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...deny }); res.end(b); };
  const text = (b, code = 200, h = {}) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', ...h }); res.end(b); };
  if (p === '/__rec') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(rec)); }
  if (p === '/' || p.startsWith('/spa/')) return html(INDEX.replace('__ABS__', origin));
  if (p === '/page2') return html(shell('Page two', '<h1 id="p2">Page two</h1><a id="back-home" href="/">home</a>'));
  if (p === '/policy') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "script-src 'none'" }); return res.end(shell('Policy', '<h1 id="pol">script-blocked</h1><a id="back-home" href="/">home</a><script>document.getElementById("pol").textContent="script-ran"</script>')); }
  if (p === '/landing') return html(shell('Landing', '<h1 id="landing">Landing reached</h1>'));
  if (p === '/popup') return html(POPUP);
  if (p === '/redir') { res.writeHead(302, { location: '/redir-target' }); return res.end(); }
  if (p === '/redir-target') return html(shell('Redirected', '<h1 id="redirected">Redirect reached</h1><a id="back-home" href="/">home</a>'));
  if (p === '/dl.bin') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="payload.bin"', 'content-length': DL_BYTES.length }); return res.end(DL_BYTES); }
  if (p === '/form' && req.method === 'POST') { const b = await readBody(req); rec.forms.push(b); return html(shell('Form', `<h1 id="form-result">form:${b}</h1><a id="back-home" href="/">home</a>`)); }
  if (p === '/api/get') { rec.headers.push({ route: p, origin: req.headers.origin || null, authorization: req.headers.authorization || null, cookie: req.headers.cookie || null, host: req.headers.host }); return text(`got:${u.search}`); }
  if (p === '/api/post' && req.method === 'POST') { const b = await readBody(req); rec.posts.push(b); rec.headers.push({ route: p, origin: req.headers.origin || null, authorization: req.headers.authorization || null, cookie: req.headers.cookie || null, host: req.headers.host }); return text(`posted:${b}`); }
  if (p === '/api/cookie/set') return text('set', 200, { 'set-cookie': 'fxc=cookie-value-7; Path=/; SameSite=Lax' });
  if (p === '/api/cookie/get') { rec.cookies.push(req.headers.cookie || ''); return text(/(?:^|; )fxc=([^;]*)/.exec(req.headers.cookie || '') ? /(?:^|; )fxc=([^;]*)/.exec(req.headers.cookie)[1] : 'none'); }
  if (p === '/events') {
    rec.sseOpen += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(': connected\n\n'); res.write('data: hello-sse\n\n');
    const t = setInterval(() => res.write(': ping\n\n'), 5000);
    req.on('close', () => clearInterval(t));
    return;
  }
  text('not found', 404);
});
if (WebSocketServer) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
    noteCreds('WS /ws', req.headers);
    rec.ws.push({ origin: req.headers.origin || null, authorization: req.headers.authorization || null, cookie: req.headers.cookie || null });
    wss.handleUpgrade(req, socket, head, ws => ws.on('message', m => ws.send(`echo:${m}`)));
  });
}
server.listen({ port: Number(fixedPort) || 0, host: '127.0.0.1' }, () => {
  fs.writeFileSync(`${portFile}.tmp`, `${server.address().port} ${process.pid}`);
  fs.renameSync(`${portFile}.tmp`, portFile);
});
