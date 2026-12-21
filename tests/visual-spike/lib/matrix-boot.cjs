'use strict';
// Boots the actual server/server.js entry point in an isolated sandbox: throwaway HOME and
// MATRIX_HOME, every external command it can run replaced by a spy that records its argv and
// fails, no Tailscale detection, a self-signed loopback certificate for the e-ink TLS listener.
// Nothing here can reach the user's tmux, Messages, microphone, notifications or real state.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { ROOT, freePort, request, sleep, makeLoopbackCert } = require('./support.cjs');

const SPIED = ['tmux', 'claude', 'osascript', 'mdfind', 'ffmpeg', 'git', 'pgrep', 'lsof', 'open', 'afplay', 'say',
  'terminal-notifier', 'tailscale', 'python3', 'python', 'pbcopy', 'pbpaste', 'screencapture', 'curl', 'buildctl'];

// tmux subcommands that change something (as opposed to listing/reading).
const MUTATING_TMUX = /^tmux (send-keys|new-session|kill-session|kill-server|new-window|kill-window|kill-pane|load-buffer|paste-buffer|set-buffer|select-window|select-pane|switch-client|resize-|split-window|rename-|respawn-|attach)/;

function isEffect(line) {
  if (line.startsWith('tmux ')) return MUTATING_TMUX.test(line);
  return !/^(git |pgrep |lsof |tailscale )/.test(line); // read-only probes are not effects
}

async function bootMatrix({ tls = true, env: extraEnv = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-matrix-'));
  const home = path.join(root, 'home');
  const matrixHome = path.join(root, 'matrix');
  const bin = path.join(root, 'bin');
  const spyLog = path.join(root, 'spy.log');
  for (const d of [home, matrixHome, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(spyLog, '');
  for (const name of SPIED) {
    const p = path.join(bin, name);
    // tmux list/read commands answer like a tmux server with no sessions; everything else fails.
    const readOnly = name === 'tmux' ? 'case "$1" in list-*|display-message|show-options) exit 0;; esac\n' : '';
    fs.writeFileSync(p, `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "${spyLog}"\n${readOnly}exit 1\n`);
    fs.chmodSync(p, 0o755);
  }
  const port = await freePort();
  const tlsPort = await freePort();
  if (tls) {
    makeLoopbackCert(path.join(matrixHome, 'eink', 'tls'));
    fs.writeFileSync(path.join(matrixHome, 'eink', 'listen.json'), JSON.stringify({ address: '127.0.0.1' }));
  }
  const env = {
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    TMPDIR: path.join(root, 'tmp') + '/',
    MATRIX_HOME: matrixHome,
    MATRIX_PORT: String(port),
    MATRIX_EINK_TLS_PORT: String(tlsPort),
    MATRIX_DETECT_TAILSCALE: '0',
    MATRIX_CLAUDE_BIN: path.join(bin, 'claude'),
    MATRIX_TMUX: path.join(bin, 'tmux'),
    PYTHON_PATH: path.join(bin, 'python3'),
    ...extraEnv,
  };
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    cwd: ROOT, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  const onData = (d) => { for (const l of String(d).split('\n')) if (l.trim()) lines.push(l); };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  let exitCode = null;
  child.once('exit', (c) => { exitCode = c; });
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    if (exitCode !== null) throw new Error(`server exited (${exitCode}) before serving:\n${lines.join('\n').slice(-2000)}`);
    const r = await request(`http://127.0.0.1:${port}/`, { timeoutMs: 1000 }).catch(() => null);
    ready = !!(r && r.status === 200);
    if (!ready) await sleep(100);
  }
  if (!ready) throw new Error('Matrix did not start serving');
  if (tls) {
    for (let i = 0; i < 50; i++) {
      const r = await request(`https://127.0.0.1:${tlsPort}/nope`, { tls: true, timeoutMs: 1000 }).catch(() => null);
      if (r) break;
      await sleep(100);
    }
  }

  const spy = () => fs.readFileSync(spyLog, 'utf8').split('\n').filter(Boolean);
  return {
    port, tlsPort, root, home, matrixHome, env, pid: child.pid,
    origin: `http://127.0.0.1:${port}`,
    logs: () => lines.slice(),
    refusals: () => lines.filter((l) => l.startsWith('[ingress] refused')),
    spy,
    effects: () => spy().filter(isEffect),
    // Issues a real scoped e-ink token through the repository's own CLI, in the sandbox only.
    einkToken(scope) {
      const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'matrix-eink'), 'token', scope, `vc-test-${scope}`], {
        cwd: ROOT, env: { ...env, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8',
      });
      const m = /\{.*\}/s.exec(out);
      const parsed = m ? JSON.parse(m[0]) : null;
      if (!parsed || !parsed.token) throw new Error('could not issue a sandbox e-ink token');
      return parsed.token;
    },
    listeners() {
      try {
        return execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN', '-F', 'n'], { encoding: 'utf8' })
          .split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1));
      } catch { return []; }
    },
    // Content snapshot of the sandbox's persistent state (MATRIX_HOME and HOME): path -> size:sha256,
    // so an attack that modifies or deletes state is detected, not only one that adds a file.
    stateSnapshot() {
      const out = {};
      const walk = (base, label, d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(base, label, p);
          else if (e.isFile()) {
            const buf = fs.readFileSync(p);
            out[`${label}/${path.relative(base, p)}`] = `${buf.length}:${crypto.createHash('sha256').update(buf).digest('hex')}`;
          }
        }
      };
      walk(matrixHome, 'matrix', matrixHome);
      walk(home, 'home', home);
      return out;
    },
    homeFiles() {
      const out = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p); else out.push(path.relative(matrixHome, p));
        }
      };
      walk(matrixHome);
      return out.sort();
    },
    async stop() {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
      for (let i = 0; i < 30 && exitCode === null; i++) await sleep(100);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function diffSnapshots(before, after) {
  const added = Object.keys(after).filter((k) => !(k in before)).sort();
  const deleted = Object.keys(before).filter((k) => !(k in after)).sort();
  const modified = Object.keys(after).filter((k) => k in before && before[k] !== after[k]).sort();
  return { added, modified, deleted };
}

module.exports = { bootMatrix, isEffect, diffSnapshots };
