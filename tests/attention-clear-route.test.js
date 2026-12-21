'use strict';
// End to end on the real server.js, with its own tmux server (TMUX_TMPDIR) and MATRIX_HOME:
// a hook notification flags the exact tmux session, the flag stays, and the local
// /api/attention/clear call the Claude Code hook makes when the user answers removes it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');

const ROOT = path.join(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, timeout: 5000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(data);
  });
}

test('a flagged session stays flagged until the hook reports the user answered', { timeout: 40000 }, async () => {
  const tmuxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-tmux-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-home-'));
  const env = { ...process.env, TMUX_TMPDIR: tmuxDir, MATRIX_HOME: home };
  delete env.TMUX;
  execFileSync('tmux', ['new-session', '-d', '-s', 'needs-you', 'sleep 600'], { env });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    cwd: ROOT, detached: true, stdio: 'ignore',
    env: { ...env, MATRIX_PORT: String(port), MATRIX_EINK_TLS_PORT: String(await freePort()) },
  });
  const flagged = async () => (await request(port, 'GET', '/api/sessions')).body.sessions
    .find(s => s.name === 'needs-you').needsAttention;
  try {
    for (let i = 0; i < 60; i++) {
      const up = await request(port, 'GET', '/api/sessions').catch(() => null);
      if (up && up.status === 200) break;
      await new Promise(r => setTimeout(r, 150));
    }
    const sent = await request(port, 'POST', '/api/notify',
      { message: 'Claude needs your permission', project: 'needs-you', session: 'needs-you', tmuxSession: 'needs-you' });
    assert.equal(sent.status, 200);
    assert.equal(await flagged(), true, 'the exact tmux session is flagged');

    await new Promise(r => setTimeout(r, 11000));   // past one 10 s sweep
    assert.equal(await flagged(), true, 'the flag survives the sweep');

    assert.equal((await request(port, 'POST', '/api/attention/clear', {})).status, 400);
    assert.equal((await request(port, 'POST', '/api/attention/clear', { tmuxSession: 'needs-you' })).status, 200);
    assert.equal(await flagged(), false, 'answering clears it');
  } finally {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
    try { execFileSync('tmux', ['kill-server'], { env }); } catch { /* gone */ }
    fs.rmSync(tmuxDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a finished turn never alerts; a real request does, and a message sent from Matrix clears it', { timeout: 40000 }, async () => {
  const WebSocket = require('ws');
  const tmuxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-tmux-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-home-'));
  const env = { ...process.env, TMUX_TMPDIR: tmuxDir, MATRIX_HOME: home };
  delete env.TMUX;
  execFileSync('tmux', ['new-session', '-d', '-s', 'done-or-needs', 'cat'], { env });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    cwd: ROOT, detached: true, stdio: 'ignore',
    env: { ...env, MATRIX_PORT: String(port), MATRIX_EINK_TLS_PORT: String(await freePort()) },
  });
  const flagged = async () => (await request(port, 'GET', '/api/sessions')).body.sessions
    .find(s => s.name === 'done-or-needs').needsAttention;
  const notify = message => request(port, 'POST', '/api/notify',
    { message, project: 'done-or-needs', session: 'done-or-needs', tmuxSession: 'done-or-needs' });
  try {
    for (let i = 0; i < 60; i++) {
      const up = await request(port, 'GET', '/api/sessions').catch(() => null);
      if (up && up.status === 200) break;
      await new Promise(r => setTimeout(r, 150));
    }
    for (const done of ['Task finished', 'Claude is waiting for your input']) {
      assert.equal((await notify(done)).body.ignored, 'completion', done);
      assert.equal(await flagged(), false, `"${done}" does not ask for the user`);
    }
    await notify('Claude needs your permission to use Bash');
    assert.equal(await flagged(), true, 'a permission request still alerts');

    const ws = new WebSocket(`ws://127.0.0.1:${port}/?session=done-or-needs`);
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    ws.send(JSON.stringify({ type: 'input', data: 'yes, go ahead\r' }));
    await new Promise(r => setTimeout(r, 500));
    ws.close();
    assert.equal(await flagged(), false, 'sending a message dismisses it, no manual dismiss');
  } finally {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
    try { execFileSync('tmux', ['kill-server'], { env }); } catch { /* gone */ }
    fs.rmSync(tmuxDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a message clears only its own session, even one labelled with another session\'s name', { timeout: 40000 }, async () => {
  const WebSocket = require('ws');
  const tmuxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-tmux-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-home-'));
  const env = { ...process.env, TMUX_TMPDIR: tmuxDir, MATRIX_HOME: home };
  delete env.TMUX;
  // Two sessions of different projects: "beta", and "gamma" whose label is "beta" (Matrix shows gamma as "beta").
  for (const s of ['beta', 'gamma']) execFileSync('tmux', ['new-session', '-d', '-s', s, 'cat'], { env });
  execFileSync('tmux', ['set-option', '-t', 'gamma', '@matrix_project', 'beta'], { env });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    cwd: ROOT, detached: true, stdio: 'ignore',
    env: { ...env, MATRIX_PORT: String(port), MATRIX_EINK_TLS_PORT: String(await freePort()) },
  });
  const flags = async () => Object.fromEntries((await request(port, 'GET', '/api/sessions')).body.sessions
    .map(s => [s.name, s.needsAttention]));
  try {
    for (let i = 0; i < 60; i++) {
      const up = await request(port, 'GET', '/api/sessions').catch(() => null);
      if (up && up.status === 200) break;
      await new Promise(r => setTimeout(r, 150));
    }
    for (const s of ['beta', 'gamma']) {
      await request(port, 'POST', '/api/notify', { message: 'Claude needs your permission', project: s, session: s, tmuxSession: s });
    }
    assert.deepEqual(await flags(), { beta: true, gamma: true });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?session=gamma`);
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    ws.send(JSON.stringify({ type: 'input', data: 'ok\r' }));
    await new Promise(r => setTimeout(r, 500));
    ws.close();
    const after = await flags();
    assert.equal(after.gamma, false, 'the session messaged is cleared');
    assert.equal(after.beta, true, 'the session named like its label still needs the user');
  } finally {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
    try { execFileSync('tmux', ['kill-server'], { env }); } catch { /* gone */ }
    fs.rmSync(tmuxDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
