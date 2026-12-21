'use strict';
// Instrumented upstream web app for the spike tests: records every request and WebSocket handshake
// that reaches it (so "zero upstream contact" is observable), and offers endpoints that exercise
// headers, cookies, redirects, streaming, hangs and WebSockets.

const http = require('http');
const { WebSocketServer } = require('ws');
const { listen } = require('./support.cjs');

async function startUpstream({ name = 'up' } = {}) {
  const requests = [];
  const wsHandshakes = [];
  const events = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url, 'http://upstream');
      const rec = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(rec);
      const p = u.pathname;
      if (p === '/headers-test') {
        res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'self'");
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Set-Cookie', [
          'plain=1; Path=/', 'scoped=2; Domain=localhost; Path=/; SameSite=Lax', 'parent=3; Domain=.127.0.0.1; Path=/',
          'vcgw_s=EVIL_UPSTREAM; Path=/', 'matrix-control-token=EVIL_UPSTREAM; Path=/', 'vcgw_extra=x; Path=/',
        ]);
        res.setHeader('Connection', 'X-Up-Hop');
        res.setHeader('X-Up-Hop', 'should-not-reach-browser');
        res.setHeader('Keep-Alive', 'timeout=5');
        res.setHeader('Content-Type', 'text/plain');
        return res.end('headers');
      }
      if (p === '/set') {
        const v = u.searchParams.get('v');
        const extra = u.searchParams.get('domain') ? `; Domain=${u.searchParams.get('domain')}` : '';
        res.setHeader('Set-Cookie', `${u.searchParams.get('name') || 'same'}=${v}; Path=/${extra}`);
        res.setHeader('Content-Type', 'text/plain');
        return res.end('set');
      }
      if (p === '/redirect') { res.writeHead(302, { Location: u.searchParams.get('to') }); return res.end(); }
      if (p === '/slow-stream') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        let n = 0;
        const timer = setInterval(() => res.write(`tick ${n++}\n`), 150);
        res.on('close', () => { clearInterval(timer); events.push({ t: Date.now(), ev: 'stream-closed', url: req.url }); });
        return undefined;
      }
      if (p === '/hang') {
        res.on('close', () => events.push({ t: Date.now(), ev: 'hang-closed', url: req.url }));
        return undefined;
      }
      if (p === '/page') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(`<!doctype html><meta charset="utf-8"><title>${name}</title><p id="who">${name}</p>`);
      }
      if (p === '/frame-restricted') {
        res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end('<!doctype html><meta charset="utf-8"><p id="ext">frame-restricted fixture</p>');
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ app: name, method: req.method, url: req.url, cookie: req.headers.cookie || '', body }));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    wsHandshakes.push({ url: req.url, headers: req.headers });
    sockets.add(ws);
    ws.on('message', (d, binary) => ws.send(d, { binary }));
    ws.on('close', () => { sockets.delete(ws); events.push({ t: Date.now(), ev: 'ws-closed', url: req.url }); });
  });
  const port = await listen(server);
  return {
    name, port, target: `http://127.0.0.1:${port}`, requests, wsHandshakes, events,
    openSockets: () => sockets.size,
    close: () => new Promise((r) => { for (const s of sockets) s.terminate(); wss.close(); server.close(() => r()); server.closeAllConnections(); }),
  };
}

// A request sink that only counts hits (for "never contacted" checks).
async function startTrap() {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push({ method: req.method, url: req.url, headers: req.headers }); res.end('trap'); });
  const port = await listen(server);
  return { port, url: `http://127.0.0.1:${port}`, hits, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

module.exports = { startUpstream, startTrap };
