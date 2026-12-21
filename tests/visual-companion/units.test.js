'use strict';
// Pure-unit checks for the slice-3 companion: the per-session tab projection and the laptop
// helper's endpoint policy. (The end-to-end behaviour is tests/visual-companion/acceptance.cjs.)

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectSession } = require('../../server/lib/visual/companion-selection');
const { check, classifyAddress } = require('../../server/lib/visual/endpoint-policy');

const out = (n, extra = {}) => ({ id: `o_${String(n).padStart(24, '0')}`, eligible: true, availability: { state: 'available' }, revisionObservedAt: n, ...extra });
const A = out(1); const B = out(2); const C = out(3);
const catalog = { outputs: [A, B, C], preferences: { sessionPrimary: null, projectPrimary: null, lastViewed: B.id } };

test('only associated outputs are automatic tabs; project lastViewed never injects one', () => {
  const r = projectSession(catalog, { associatedOutputIds: [A.id] });
  assert.deepEqual(r.tabIds, [A.id]);
  assert.equal(r.selectedOutputId, A.id);
});

test('an explicit open is a shared tab in that session only', () => {
  const r = projectSession(catalog, { associatedOutputIds: [A.id], openedOutputIds: [C.id] });
  assert.deepEqual(r.tabIds.sort(), [A.id, C.id].sort());
  assert.equal(r.tabs.find(t => t.id === C.id).shared, true);
  assert.equal(r.tabs.find(t => t.id === A.id).shared, false);
});

test('closed ids are suppressed, pins rank first and an empty session has no default', () => {
  assert.deepEqual(projectSession(catalog, { associatedOutputIds: [A.id, B.id], closedOutputIds: [A.id] }).tabIds, [B.id]);
  const pinned = projectSession({ ...catalog, preferences: { sessionPrimary: A.id, projectPrimary: C.id } }, { associatedOutputIds: [B.id] });
  assert.deepEqual(pinned.tabIds, [A.id, C.id, B.id]);
  assert.equal(pinned.selectedOutputId, A.id);
  const empty = projectSession(catalog, {});
  assert.deepEqual(empty.tabIds, []);
  assert.equal(empty.selectedOutputId, null);
});

test('candidates and unknown ids never become tabs; inputs are not mutated', () => {
  const cand = { ...out(9), eligible: false };
  const input = { outputs: [A, cand], preferences: {} };
  const copy = JSON.stringify(input);
  const r = projectSession(input, { associatedOutputIds: [cand.id, 'o_nope'], openedOutputIds: [cand.id] });
  assert.deepEqual(r.tabIds, []);
  assert.equal(JSON.stringify(input), copy);
});

test('endpoint policy: tailnet yes, loopback only with the flag, everything else refused', () => {
  assert.equal(check('http://100.100.10.20:7778').kind, 'tailnet');
  assert.equal(check('http://studio.tail1234.ts.net:7778').kind, 'tailnet');
  assert.equal(check('http://127.0.0.1:7778').ok, false);
  assert.equal(check('http://127.0.0.1:7778', { allowLoopback: true }).kind, 'loopback');
  for (const bad of ['http://192.168.1.50:7778', 'http://example.com:7778', 'http://169.254.169.254/', 'http://user:pw@100.100.10.20/', 'http://100.100.10.20/path', 'ftp://100.100.10.20/', 'http://100.128.0.1/']) {
    assert.equal(check(bad).ok, false, bad);
  }
  assert.equal(classifyAddress('fd7a:115c:a1e0::1'), 'tailnet');
  assert.equal(classifyAddress('10.0.0.1'), 'other');
});

// ---- repair regressions (A1-1, A1-3) ----------------------------------------------------------
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { aliasRefused } = require('../../server/lib/visual/render');

test('a symlink inside the bundle cannot alias a secret file or a hidden directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-alias-'));
  fs.writeFileSync(path.join(root, 'credentials.json'), '{}');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'config.json'), '{}');
  fs.writeFileSync(path.join(root, 'app.js'), '1');
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'ok.css'), '1');
  fs.symlinkSync('credentials.json', path.join(root, 'asset.json'));
  fs.symlinkSync('.git', path.join(root, 'assets'));
  const real = p => fs.realpathSync(path.join(root, p));
  assert.equal(aliasRefused(fs.realpathSync(root), real('asset.json')), true, 'secret alias refused');
  assert.equal(aliasRefused(fs.realpathSync(root), real('assets/config.json')), true, 'hidden-directory alias refused');
  assert.equal(aliasRefused(fs.realpathSync(root), real('app.js')), false);
  assert.equal(aliasRefused(fs.realpathSync(root), real('sub/ok.css')), false);
});

test('the helper frames JSON request bodies with Content-Length', async () => {
  let raw = '';
  const srv = net.createServer(sock => { sock.on('data', d => { raw += d.toString('latin1'); if (raw.includes('\r\n\r\n')) sock.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-frame-'));
  const code = await new Promise(resolve => {
    const c = spawn(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'matrix-companion'), 'pair', '--endpoint', `http://127.0.0.1:${srv.address().port}`, '--code', 'abc', '--config', path.join(dir, 'c.json'), '--allow-loopback'], { stdio: 'ignore' });
    c.on('exit', resolve);
  });
  srv.close();
  assert.equal(code, 1);
  assert.match(raw, /^POST /);
  assert.match(raw, /\r\ncontent-length: 14\r\n/i);
});

test('a running helper frames the DELETE bodies it sends for Unpin and Forget', async () => {
  const seen = [];
  const srv = net.createServer(sock => {
    let raw = '';
    sock.on('data', d => {
      raw += d.toString('latin1');
      const end = raw.indexOf('\r\n\r\n');
      if (end === -1) return;
      const m = /\r\ncontent-length: (\d+)/i.exec(raw.slice(0, end));
      const need = m ? Number(m[1]) : 0;
      if (raw.length - end - 4 < need && m) return;
      seen.push({ head: raw.slice(0, end), body: raw.slice(end + 4), framed: !!m || /transfer-encoding: chunked/i.test(raw.slice(0, end)) });
      sock.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-del-'));
  const cfgFile = path.join(dir, 'c.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ endpoint: `http://127.0.0.1:${srv.address().port}`, token: 't'.repeat(20), capabilityId: 'c1', allowLoopback: true, shellId: 'abcdef0123' }), { mode: 0o600 });
  const helper = spawn(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'matrix-companion'), 'start', '--config', cfgFile], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      helper.stdout.on('data', d => { buf += d; if (buf.includes('\n')) resolve(JSON.parse(buf.split('\n')[0])); });
      helper.on('exit', () => reject(new Error('helper exited')));
    });
    const host = `vc-shell-abcdef0123.localhost:${info.port}`;
    const get = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: info.port, path: '/', headers: { host } }, resolve).on('error', reject);
    });
    get.resume();
    const cookie = String(get.headers['set-cookie'][0]).split(';')[0];
    const inc = `si_${'a'.repeat(32)}`; const oid = `o_${'b'.repeat(24)}`;
    for (const route of ['unpin', 'forget']) {
      const r = await new Promise((resolve, reject) => {
        const body = JSON.stringify({ incarnation: inc, outputId: oid, scope: 'session', expectedRevision: 3 });
        const q = http.request({ host: '127.0.0.1', port: info.port, method: 'POST', path: `/__vc/api/${route}`, headers: { host, origin: `http://${host}`, 'x-vc-local': '1', cookie, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, resolve);
        q.on('error', reject); q.end(body);
      });
      r.resume();
      assert.equal(r.statusCode, 200, `${route} reached Matrix`);
    }
    assert.equal(seen.length, 2);
    for (const s of seen) {
      assert.match(s.head, /^DELETE /);
      assert.equal(s.framed, true, 'DELETE carries Content-Length');
      assert.equal(JSON.parse(s.body).expectedRevision, 3, 'the full JSON body arrived');
    }
  } finally { helper.kill('SIGTERM'); srv.close(); }
});
