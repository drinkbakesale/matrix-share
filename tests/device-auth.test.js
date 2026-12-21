'use strict';
// Device pairing, against the real server.js in the sandbox the visual spike uses (spied tmux, throwaway
// HOME). "Another device" is a request under a non-loopback Host with proxy headers, which is exactly how
// Tailscale Serve delivers one.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const auth = require('../server/lib/device-auth');
const { bootMatrix } = require('./visual-spike/lib/matrix-boot.cjs');

let matrix;
let port;
let home;
const REMOTE = { host: 'phone.example.ts.net', 'x-forwarded-for': '100.64.0.9', 'x-forwarded-proto': 'https' };

function call(urlPath, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
const claim = code => call('/api/pair/claim', { method: 'POST', headers: REMOTE, body: { code, name: 'test phone' } });
const socket = headers => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal`, { headers });
  ws.on('open', () => { ws.terminate(); resolve(101); });
  ws.on('unexpected-response', (req, res) => { resolve(res.statusCode); req.destroy(); });
  ws.on('error', err => resolve(err.message)); // e.g. the server died: fail, never hang
});

test.before(async () => {
  matrix = await bootMatrix({ tls: false, env: { MATRIX_TRUSTED_HOSTS: 'phone.example.ts.net' } });
  port = Number(matrix.port);
  home = matrix.matrixHome;
});
test.after(async () => { await matrix.stop(); });

test('this Mac needs no pairing', async () => {
  assert.strictEqual((await call('/api/sessions')).status, 200);
  assert.strictEqual((await call('/desktop.html')).status, 200);
});

test('an unpaired device reaches no page, API, send route or terminal', async () => {
  for (const p of ['/api/sessions', '/API/SESSIONS', '/desktop.js', '/']) {
    assert.strictEqual((await call(p, { headers: REMOTE })).status, 401, p);
  }
  const send = await call('/api/send', { method: 'POST', headers: REMOTE, body: { session: 'x', text: 'y' } });
  assert.strictEqual(send.status, 401);
  assert.strictEqual(send.headers['x-matrix-pair'], 'required');
  assert.strictEqual(await socket(REMOTE), 401);
});

test('a proxy header or foreign Host alone removes local trust', async () => {
  assert.strictEqual((await call('/api/sessions', { headers: { 'x-forwarded-for': '100.64.0.9' } })).status, 401);
  assert.strictEqual((await call('/api/sessions', { headers: { host: 'phone.example.ts.net' } })).status, 401);
});

test('a browser navigation gets the pairing screen; app files it needs stay open', async () => {
  const page = await call('/desktop.html', { headers: { ...REMOTE, accept: 'text/html' } });
  assert.strictEqual(page.status, 401);
  assert.match(page.text, /Pair this device/);
  for (const p of ['/manifest.json', '/sw.js', '/icon-192.png']) assert.strictEqual((await call(p, { headers: REMOTE })).status, 200, p);
});

test('a code pairs one device once, and unpairing locks it out again', async () => {
  const code = auth.issueCode(home);
  const ok = await claim(code.toLowerCase());
  assert.strictEqual(ok.status, 200);
  const setCookie = ok.headers['set-cookie'][0];
  assert.match(setCookie, /HttpOnly; SameSite=Lax; .*Secure/);
  const paired = { ...REMOTE, cookie: setCookie.split(';')[0] };
  assert.strictEqual((await call('/api/sessions', { headers: paired })).status, 200);
  assert.strictEqual(await socket(paired), 101);
  assert.strictEqual((await claim(code)).status, 403, 'single use');

  const stored = fs.readFileSync(path.join(home, 'devices.json'), 'utf8');
  assert.ok(!stored.includes(setCookie.split(';')[0].split('=')[1]), 'only a hash is stored');
  assert.strictEqual(fs.statSync(path.join(home, 'devices.json')).mode & 0o777, 0o600);

  assert.strictEqual(auth.removeDevice(home, auth.listDevices(home)[0].id), 1);
  assert.strictEqual((await call('/api/sessions', { headers: paired })).status, 401);
});

test('wrong guesses from the network cannot cancel a code', async () => {
  const code = auth.issueCode(home);
  for (let i = 0; i < 8; i += 1) assert.strictEqual((await claim('0000-0000')).status, 403);
  assert.strictEqual((await claim(code)).status, 200);
});

test('dot segments do not turn an exempt prefix into any static file', async () => {
  for (const p of ['/control/../index.html', '/control/%2e%2e/index.html', '/control/..%2findex.html', '/control//..//desktop.js', '/control/%2E%2E/desktop.html']) {
    assert.strictEqual((await call(p, { headers: REMOTE })).status, 401, p);
  }
});

test('every file the open /control page loads is reachable unpaired', async () => {
  const html = (await call('/control/', { headers: REMOTE })).text;
  const refs = [...html.matchAll(/(?:<script[^>]*\ssrc|<link[^>]*\shref)="([^"#]+)"/g)].map(m => new URL(m[1], 'http://x/control/').pathname);
  assert.ok(refs.includes('/hold-to-talk.js'));
  for (const p of refs) assert.notStrictEqual((await call(p, { headers: REMOTE })).status, 401, p);
});

test('a damaged device list refuses the terminal socket without ending the server', async () => {
  const file = path.join(home, 'devices.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{damaged');
  try {
    assert.strictEqual(await socket({ ...REMOTE, cookie: `${auth.COOKIE}=mxd_${'0'.repeat(64)}` }), 500);
    assert.strictEqual((await call('/api/sessions')).status, 200);
  } finally { fs.writeFileSync(file, before); }
});

test('an expired code is refused', async () => {
  const code = auth.issueCode(home, { now: () => Date.now() - 11 * 60 * 1000 });
  assert.strictEqual((await claim(code)).status, 403);
});

test('a cross-origin page cannot redeem a code', async () => {
  const code = auth.issueCode(home);
  const res = await call('/api/pair/claim', { method: 'POST', headers: { ...REMOTE, origin: 'https://evil.example' }, body: { code } });
  assert.strictEqual(res.status, 403);
  assert.strictEqual((await claim(code)).status, 200, 'the code is still unused');
});
