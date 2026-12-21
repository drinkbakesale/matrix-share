'use strict';
// Recording a tab list (/browser/observe) takes ~4 s on a busy Matrix (measured 3978 ms live,
// 2026-11-18). The hook gave up at 4 s, called that "Matrix unreachable" and wiped the session's
// tab list, even though Matrix had usually stored it. With no tab list, the focus window could not
// place or show any page ("that page is not currently confirmed").
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../server/lib/visual/browser-local');

function slowServer(delayMs) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }, delayMs); });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function instFor(port) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-timeout-'));
  fs.mkdirSync(path.join(home, 'visual'), { recursive: true });
  fs.writeFileSync(path.join(home, 'visual', 'producer-token'), 'tok', { mode: 0o600 });
  return { home, port };
}

test('a timeout is reported as matrix_timeout, not as unreachable', async () => {
  const srv = await slowServer(600);
  try {
    const r = await L.callMatrix(instFor(srv.address().port), 'POST', '/browser/observe', {}, { timeoutMs: 100 });
    assert.equal(r.status, 0);
    assert.equal(r.json.error.code, 'matrix_timeout');
  } finally { srv.close(); }
});

test('a refused connection is still matrix_unreachable', async () => {
  const srv = await slowServer(0); const port = srv.address().port; await new Promise(r => srv.close(r));
  const r = await L.callMatrix(instFor(port), 'POST', '/browser/observe', {}, { timeoutMs: 1000 });
  assert.equal(r.json.error.code, 'matrix_unreachable');
});

test('a 4.5 s observe succeeds with the hook\'s timeout', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'matrix-browser-handlers.js'), 'utf8');
  const m = /callMatrix\(c\.inst, 'POST', '\/browser\/observe', body, \{ timeoutMs: (\d+) \}\)/.exec(src);
  assert.ok(m, 'observe passes an explicit timeout');
  const srv = await slowServer(4500);
  try {
    const r = await L.callMatrix(instFor(srv.address().port), 'POST', '/browser/observe', {}, { timeoutMs: Number(m[1]) });
    assert.equal(r.status, 200);
  } finally { srv.close(); }
});

test('on a timeout the hook keeps the tab list (no "unknown" overwrite)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'matrix-browser-handlers.js'), 'utf8');
  assert.match(src, /if \(code === 'matrix_timeout'\) c\.store\.update\(\(draft, now\) => S\.notePostFailure\(draft, c\.binding, code, now\)\);/);
});
