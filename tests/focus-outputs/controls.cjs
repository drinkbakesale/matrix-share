'use strict';
// Negative controls for the offline guard. They run BEFORE any case: each deliberately attempts an external
// connection (RFC 5737 TEST-NET address / .invalid name: nothing is ever sent, the guard refuses first) and
// must be both refused and logged. If a control is not detected the guard is blind and the whole run aborts,
// so "no case made an external connection" can never be a vacuous pass.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const GUARD = path.join(__dirname, 'net-guard.cjs');
const EXT = '192.0.2.1';
const SNIPPETS = {
  'connect(options)': `net.connect({ host: '${EXT}', port: 9 })`,
  'connect(port, host)': `net.connect(9, '${EXT}')`,
  'createConnection(port, host, cb)': `net.createConnection(9, '${EXT}', () => {})`,
  'Socket.connect(normalized array)': `new net.Socket().connect([{ host: '${EXT}', port: 9 }, null])`,
  'hostname form': `net.connect({ host: 'matrix-offline-control.invalid', port: 80 })`,
  'http.get': `require('http').get({ host: '${EXT}', port: 9, path: '/' })`,
  'https.get': `require('https').get({ host: '${EXT}', port: 9, path: '/' })`,
  'tls.connect(port, host)': `require('tls').connect(9, '${EXT}')`,
};
const POSITIVE = {
  'loopback connect(port) stays allowed': `net.connect(PORT)`,
  'loopback connect(port, host) stays allowed': `net.connect(PORT, '127.0.0.1')`,
  'unix socket stays allowed': `net.connect(SOCK)`,
};

function runChild(code, log, extraEnv = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', code], { env: { ...process.env, FO_NET_LOG: log, NODE_OPTIONS: `--require ${GUARD}`, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('close', c => { clearTimeout(t); resolve({ code: c, out }); });
  });
}

// Throws unless every external attempt was refused AND logged and the loopback / IPC paths still work.
async function selfTest(L) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-guard-'));
  const results = [];
  try {
    const net = require('net');
    const srv = net.createServer(s => s.end()); const sockPath = path.join(dir, 'ipc.sock');
    const ipc = net.createServer(s => s.end());
    await new Promise(r => srv.listen(0, '127.0.0.1', r)); await new Promise(r => ipc.listen(sockPath, r));
    const port = srv.address().port;
    try {
      for (const [name, snippet] of Object.entries(SNIPPETS)) {
        const log = path.join(dir, `neg-${results.length}.log`);
        const res = await runChild(`const net=require('net');const s=${snippet};const done=()=>process.exit(0);if(s&&s.on)s.on('error',e=>{console.log('ERR '+e.code);done()});setTimeout(done,1500)`, log);
        const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
        const ok = logged.length === 1 && /ECONNREFUSED/.test(res.out);
        results.push({ control: name, expect: 'refused+logged', ok, logged, out: res.out.trim().slice(0, 120) });
      }
      for (const [name, snippet] of Object.entries(POSITIVE)) {
        const log = path.join(dir, `pos-${results.length}.log`);
        const res = await runChild(`const net=require('net');const PORT=${port};const SOCK=${JSON.stringify(sockPath)};const s=${snippet};s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log('ERR '+e.code);process.exit(0)});setTimeout(()=>process.exit(0),3000)`, log);
        const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
        results.push({ control: name, expect: 'connects, nothing logged', ok: /CONNECTED/.test(res.out) && logged.length === 0, logged, out: res.out.trim().slice(0, 120) });
      }
    } finally { srv.close(); ipc.close(); }

    // the acceptance process itself is guarded (same overloads, in-process)
    const probeLog = path.join(dir, 'self.log'); const prior = process.env.FO_NET_LOG; process.env.FO_NET_LOG = probeLog;
    try {
      const guard = require(GUARD);
      const hit = await new Promise(resolve => { const s = net.connect(9, EXT); s.on('error', e => resolve(e.code)); setTimeout(() => resolve('timeout'), 2000); });
      const hit2 = await new Promise(resolve => { const s = new net.Socket(); s.on('error', e => resolve(e.code)); s.connect({ host: EXT, port: 9 }); setTimeout(() => resolve('timeout'), 2000); });
      const logged = fs.existsSync(probeLog) ? fs.readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean) : [];
      results.push({ control: 'acceptance process is guarded', expect: 'refused+logged', ok: guard.isInstalled() && hit === 'ECONNREFUSED' && hit2 === 'ECONNREFUSED' && logged.length === 2, logged });
    } finally { if (prior === undefined) delete process.env.FO_NET_LOG; else process.env.FO_NET_LOG = prior; }

    // Chromium: a page request to an external host is intercepted, logged and aborted before any network I/O
    const b = await L.browser();
    const log = path.join(dir, 'chromium.log'); const prior2 = process.env.FO_NET_LOG; process.env.FO_NET_LOG = log;
    try {
      const ctx = await L.guardedContext(b, {});
      const page = await ctx.newPage();
      await page.goto('about:blank');
      const sub = await page.evaluate(() => fetch('https://matrix-offline-control.invalid/x').then(() => 'ok', () => 'blocked'));
      const nav = await page.goto(`http://${EXT}:9/control`, { timeout: 5000 }).then(() => 'loaded', e => String(e.message).slice(0, 60));
      await ctx.close();
      const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
      results.push({ control: 'browser navigation + fetch to an external host', expect: 'aborted+logged', ok: nav !== 'loaded' && sub === 'blocked' && logged.length >= 2, nav, sub, logged });
    } finally { if (prior2 === undefined) delete process.env.FO_NET_LOG; else process.env.FO_NET_LOG = prior2; }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const bad = results.filter(r => !r.ok);
  if (bad.length) throw new Error(`offline guard negative controls failed (the guard cannot be trusted): ${JSON.stringify(bad)}`);
  return results;
}

module.exports = { selfTest };
