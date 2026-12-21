'use strict';
// Small loopback web apps for the visual-companion spike: a page with relative assets, a form POST
// echo and a WebSocket echo. Each records what reached it (method, path, body, header names and
// cookie names) so tests can observe exactly what the gateway forwarded.

const http = require('http');
const { WebSocketServer } = require('ws');

const PAGE = (name) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Demo app ${name}</title><link rel="stylesheet" href="style.css"></head>
<body>
<h1 id="title">Demo app ${name}</h1>
<form id="form" method="post" action="submit">
  <input name="tag" value="one"><input name="tag" value="two"><input name="note" value="snow ☃ &amp; ünïcode">
  <button id="send" type="submit">Submit form</button>
</form>
<p>WebSocket: <span id="ws-state">connecting</span></p>
<ul id="echoes"></ul>
<script src="app.js"></script>
</body></html>`;

const SCRIPT = `'use strict';
(function () {
  var list = document.getElementById('echoes');
  function add(text) { var li = document.createElement('li'); li.textContent = text; list.appendChild(li); }
  var ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/socket');
  ws.binaryType = 'arraybuffer';
  ws.onopen = function () {
    document.getElementById('ws-state').textContent = 'open';
    ws.send('text-frame ☃');
    ws.send(new Uint8Array([1, 2, 3, 250]).buffer);
  };
  ws.onmessage = function (e) {
    if (typeof e.data === 'string') add('text:' + e.data);
    else add('binary:' + Array.prototype.join.call(new Uint8Array(e.data), ','));
  };
  ws.onclose = function () { document.getElementById('ws-state').textContent = 'closed'; };
})();`;

function startDemoApp({ name = 'app', host = '127.0.0.1', port = 0 } = {}) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method, url: req.url, body,
        headerNames: Object.keys(req.headers).sort(),
        cookie: req.headers.cookie || '',
        origin: req.headers.origin || null, referer: req.headers.referer || null, host: req.headers.host,
      });
      const p = req.url.split('?')[0];
      if (p === '/' && req.method === 'GET') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(PAGE(name)); }
      if (p === '/style.css') { res.setHeader('Content-Type', 'text/css'); return res.end('body{font-family:system-ui}#title{color:#245}'); }
      if (p === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(SCRIPT); }
      if (p === '/submit' && req.method === 'POST') {
        const params = new URLSearchParams(body);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        return res.end(`<!doctype html><meta charset="utf-8"><p id="result">tags=${esc(params.getAll('tag').join('|'))};note=${esc(params.get('note') || '')}</p>`);
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ app: name, method: req.method, url: req.url }));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    requests.push({ method: 'WS', url: req.url, body: '', headerNames: Object.keys(req.headers).sort(), cookie: req.headers.cookie || '', origin: req.headers.origin || null, host: req.headers.host });
    sockets.add(ws);
    ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
    ws.on('close', () => sockets.delete(ws));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host }, () => {
      const addr = server.address();
      resolve({
        name,
        target: `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`,
        port: addr.port,
        requests,
        openSockets: () => sockets.size,
        close: () => new Promise((r) => { for (const s of sockets) s.terminate(); wss.close(); server.close(() => r()); server.closeAllConnections(); }),
      });
    });
  });
}

module.exports = { startDemoApp };
