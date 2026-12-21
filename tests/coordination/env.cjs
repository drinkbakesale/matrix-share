'use strict';
// Test environment for tests/coordination-driver.cjs. Everything here is a boundary fixture: temp
// folders, real git repositories and worktrees, a fake `tmux` executable (the OS boundary), a typing
// spy under the real session relay, and small HTTP servers that mount the REAL route modules. No
// collision, identity, journal, relay or client logic is implemented here; scenarios call the
// shipped modules, spawn the shipped hook, and load the shipped pages.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const Module = require('module');
const { spawn, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const HOOK = path.join(REPO, 'hooks', 'matrix-collisions.js');
const INSTALLER = path.join(REPO, 'scripts', 'matrix-collisions-install.js');

// ── dependencies live outside the checkout ──
// express (runtime) and playwright (tests only) are found on NODE_PATH, MATRIX_TEST_DEPS, or in the
// build controller's dependency cache; nothing is installed into, or linked from, the source tree.
function addDependencyPaths() {
  const roots = (process.env.MATRIX_TEST_DEPS || '').split(path.delimiter).filter(Boolean);
  const cache = path.join(os.homedir(), '.local', 'state', 'agent-build-controller', 'dep-cache', 'entries');
  try {
    for (const entry of fs.readdirSync(cache)) roots.push(path.join(cache, entry, 'tree', '.buildctl-project', 'node_modules'));
  } catch { /* no cache here */ }
  const found = roots.filter(r => fs.existsSync(path.join(r, 'express')) || fs.existsSync(path.join(r, 'playwright')));
  if (found.length) {
    process.env.NODE_PATH = [process.env.NODE_PATH, ...found].filter(Boolean).join(path.delimiter);
    Module._initPaths();
  }
}
addDependencyPaths();

const mkdirs = [];
function tmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `matrix-coord-${prefix}-`)));
  mkdirs.push(dir);
  return dir;
}
function cleanup() { for (const d of mkdirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } }

// ── the fake tmux: one JSON state file shared by the executable and the in-process runner ──
const BOX = 'reply text\n────────────────\n❯ \n────────────────\n  ⏵⏵ bypass permissions on';
function tmuxAnswer(args, state) {
  if (state.mode === 'hang') return { hang: true };
  const t = args.indexOf('-t');
  const pane = t >= 0 ? args[t + 1] : '';
  if (args[0] === 'capture-pane') return state.panes[pane] ? { out: state.screens && state.screens[pane] !== undefined ? state.screens[pane] : BOX } : { err: `can't find pane: ${pane}`, code: 1 };
  if (args[0] === 'display-message') {
    const p = state.panes[pane];
    if (!p) return { err: `can't find pane: ${pane}`, code: 1 };
    const fmt = args[args.length - 1];
    return { out: fmt.replace('#{pane_id}', pane).replace('#{session_created}', String(p.created)).replace('#{pane_current_command}', p.command).replace('#{session_name}', p.session) + '\n' };
  }
  return { err: `unsupported tmux command ${args[0]}`, code: 1 };
}

class FakeTmux {
  constructor(dir) {
    this.dir = dir; this.bin = path.join(dir, 'bin'); this.stateFile = path.join(dir, 'tmux-state.json');
    fs.mkdirSync(this.bin, { recursive: true });
    this.state = { mode: 'ok', panes: {}, screens: {} };
    this.beforeRun = null;
    this.save();
    const script = `#!${process.execPath}\nconst fs=require('fs');const st=JSON.parse(fs.readFileSync(process.env.FAKE_TMUX_STATE,'utf8'));\n`
      + `const r=require(${JSON.stringify(__filename)}).tmuxAnswer(process.argv.slice(2),st);\n`
      + `if(r.hang){setTimeout(()=>{},60000);}else if(r.err){process.stderr.write(r.err+'\\n');process.exit(r.code||1);}else{process.stdout.write(r.out);}\n`;
    fs.writeFileSync(path.join(this.bin, 'tmux'), script, { mode: 0o755 });
  }
  save() { fs.writeFileSync(this.stateFile, JSON.stringify(this.state)); }
  pane(pane, session, { command = 'claude', created = Math.floor(Date.now() / 1000) - 3600 } = {}) { this.state.panes[pane] = { session, command, created }; this.save(); }
  kill(pane) { delete this.state.panes[pane]; this.save(); }
  mode(m) { this.state.mode = m; this.save(); }
  // The runner the server side uses (same answers as the executable, same error shape as type-parts).
  run = async args => {
    if (this.beforeRun) await this.beforeRun(args);
    const r = tmuxAnswer(args, JSON.parse(fs.readFileSync(this.stateFile, 'utf8')));
    if (r.hang) await new Promise(() => {});
    if (r.err) throw new Error(`tmux ${args[0]} failed: ${r.err}`);
    return r.out;
  };
}

// ── git ──
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' };
function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function makeRepo(parent, name = 'proj', files = ['src/a.js', 'src/b.js', 'src/c.js']) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), `// ${f}\n`); }
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'init');
  return fs.realpathSync(dir);
}
function addWorktree(repo, dir, branch = 'linked') { git(repo, 'worktree', 'add', '-q', '-b', branch, dir); return fs.realpathSync(dir); }

// ── sessions ──
const SESSIONS = {
  A: { uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pane: '%11', tmux: 'sess-a' },
  B: { uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pane: '%12', tmux: 'sess-b' },
  C: { uuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', pane: '%13', tmux: 'sess-c' },
  D: { uuid: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', pane: '%14', tmux: 'sess-d' },
  E: { uuid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', pane: '%15', tmux: 'sess-e' },
  F: { uuid: 'ffffffff-ffff-4fff-8fff-ffffffffffff', pane: '%16', tmux: 'sess-f' },
};
const nameOf = uuid => Object.keys(SESSIONS).find(k => SESSIONS[k].uuid === uuid) || uuid;

class Clock {
  constructor() { this.offset = 0; }
  now = () => Date.now() + this.offset;
  advance(ms) { this.offset += ms; }
}

// A lab: one MATRIX_HOME with its links, fake tmux, a real relay over a typing spy, and helpers.
class Lab {
  constructor(label = 'lab') {
    this.root = tmp(label);
    this.home = path.join(this.root, 'matrix-home');
    this.fakeHome = path.join(this.root, 'home');
    this.linksDir = path.join(this.home, 'session-links');
    fs.mkdirSync(this.linksDir, { recursive: true }); fs.mkdirSync(this.fakeHome, { recursive: true });
    this.tmux = new FakeTmux(path.join(this.root, 'tmuxdir'));
    this.clock = new Clock();
    this.typed = []; this.launches = []; this.typeFail = new Map();
    this.relay = this.makeRelay();
    this.trace = [];
  }
  makeRelay(wrap) {
    const createSessionRelay = require(path.join(REPO, 'server/lib/session-relay')).createSessionRelay;
    const real = createSessionRelay({
      linksDir: this.linksDir, tmux: this.tmux.run,
      typeInto: async (pane, text) => {
        if (this.typeFail.has(pane)) throw new Error(this.typeFail.get(pane));
        this.typed.push({ pane, text: text.replace(/\r$/, '') });
      },
      launcher: { launch: async args => { this.launches.push(args); return { session: 'reopened', pane: '%99' }; } },
      exists: () => true, sleep: () => Promise.resolve(), readyWaitMs: 100,
    });
    return wrap ? wrap(real) : real;
  }
  typedTo(name) { return this.typed.filter(t => t.pane === SESSIONS[name].pane); }
  // Registers a live Claude session: its pane in the fake tmux and its session-links record.
  session(name, { project = name, cwd, tmuxName } = {}) {
    const s = SESSIONS[name];
    this.tmux.pane(s.pane, tmuxName || s.tmux);
    const link = { tmuxSession: tmuxName || s.tmux, windowId: '@1', paneId: s.pane, transcriptPath: '', sessionId: s.uuid, cwd: cwd || this.repo || '', project, updatedAt: Date.now() };
    fs.writeFileSync(path.join(this.linksDir, `${encodeURIComponent(link.tmuxSession)}.json`), JSON.stringify(link));
    return link;
  }
  end(name) { this.tmux.kill(SESSIONS[name].pane); }
  unlink(name) { try { fs.unlinkSync(path.join(this.linksDir, `${encodeURIComponent(SESSIONS[name].tmux)}.json`)); } catch { /* none */ } }
  service(opts = {}) {
    const { createCollisionService } = require(path.join(REPO, 'server/lib/collision-service'));
    return createCollisionService({ home: this.home, linksDir: this.linksDir, tmux: this.tmux.run, relay: this.relay, now: this.clock.now, ...opts });
  }
  store() { return require(path.join(REPO, 'server/lib/collision-store')).createStore({ home: this.home }); }
  hookEnv(name, extra = {}) {
    return { ...process.env, PATH: `${this.tmux.bin}${path.delimiter}${process.env.PATH}`, HOME: this.fakeHome, MATRIX_HOME: this.home,
      FAKE_TMUX_STATE: this.tmux.stateFile, TMUX_PANE: name ? SESSIONS[name].pane : '', ...extra };
  }
  // Spawns the shipped hook exactly as Claude Code does: JSON on stdin, exit status and stdout back.
  runHook(phase, name, { tool = 'Edit', file, cwd, toolUseId, response, env, raw, hook = HOOK } = {}) {
    const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
    const input = { session_id: name ? SESSIONS[name].uuid : undefined, transcript_path: '', cwd: cwd || this.repo, hook_event_name: phase === 'pre' ? 'PreToolUse' : 'PostToolUse',
      tool_name: tool, tool_input: { [key]: file }, tool_use_id: toolUseId || `toolu_${crypto.randomBytes(6).toString('hex')}` };
    if (phase === 'post') input.tool_response = response || { success: true };
    const started = Date.now();
    return new Promise(resolve => {
      const child = spawn(process.execPath, [hook], { env: { ...this.hookEnv(name), ...env }, cwd: cwd || this.repo, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
      child.on('close', code => {
        let json = null; try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch { /* leave null */ }
        const out = { code, stdout, stderr, json, ms: Date.now() - started, context: json && json.hookSpecificOutput ? json.hookSpecificOutput.additionalContext || '' : '' };
        this.trace.push({ phase, name, tool, file, code, ms: out.ms, stdout: stdout.slice(0, 1500), stderr: stderr.slice(0, 300) });
        resolve(out);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(raw !== undefined ? raw : JSON.stringify(input));
    });
  }
  // One edit as Claude performs it: PreToolUse, the tool's own change, then PostToolUse.
  async edit(name, file, { tool = 'Edit', cwd, apply = true } = {}) {
    const toolUseId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
    const pre = await this.runHook('pre', name, { tool, file, cwd, toolUseId });
    const abs = path.resolve(cwd || this.repo, file);
    if (apply) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.appendFileSync(abs, `// edit by ${name}\n`); }
    const post = await this.runHook('post', name, { tool, file, cwd, toolUseId });
    return { pre, post, toolUseId };
  }
}

// ── HTTP ──
function serve(app) {
  return new Promise(resolve => {
    const server = http.createServer(app).listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }) });
    });
  });
}
function request({ port, method = 'GET', path: p, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', c => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch { /* not json */ } resolve({ status: res.statusCode, json, text: data }); });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sha(file) { return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex'); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, { timeout = 8000, step = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}
// The same fact from several clients must agree, or the scenario reports a disagreement.
function agree(results, pick) {
  const values = results.map(pick);
  return values.every(v => JSON.stringify(v) === JSON.stringify(values[0])) ? values[0] : { disagree: values };
}

module.exports = { REPO, HOOK, INSTALLER, tmp, cleanup, FakeTmux, tmuxAnswer, git, makeRepo, addWorktree, SESSIONS, nameOf, Clock, Lab, serve, request, sha, sleep, until, agree };
