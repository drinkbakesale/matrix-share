'use strict';
// Shared harness for tests/browser-reuse/acceptance.cjs.
//
// Real: an isolated tmux server (per world), the production Matrix visual stack on a loopback port
// (via tests/visual-registry/harness.cjs, composed exactly like server.js), the installed hook
// COMMANDS read back out of the settings file and executed as child processes with a Claude-shaped
// envelope on stdin, the shipped CLIs, the shipped bridge. Simulated, and named as such: the Chrome
// tool transport (FakeChrome) - it models the Claude-in-Chrome tool surface read from the public 1.0.107
// extension code (group ownership, no-URL create, JSON/prose outputs) but is NOT the extension.
// Everything uses synthetic URLs and IDs; no user browser, account, settings or live Matrix.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const H = require(path.join(ROOT, 'tests', 'visual-registry', 'harness.cjs'));
const SETUP = path.join(ROOT, 'scripts', 'matrix-visual-setup');
const BROWSER_CLI = path.join(ROOT, 'scripts', 'matrix-browser');
const OPEN_CLI = path.join(ROOT, 'scripts', 'matrix-open');
const PAIR_CLI = path.join(ROOT, 'scripts', 'visual-pair');
const PREFIX = 'mcp__claude-in-chrome__';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function runNode(script, args, { env = {}, input, cwd = ROOT, timeoutMs = 30000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? undefined : input);
  });
}

// ---- the simulated Claude-in-Chrome tool transport ------------------------------------------------------
const NO_GROUP_TEXT = 'This session has no tab group of its own. Any tabs opened earlier in this conversation may still be open in Chrome, outside any group these tools can see or control.';
class FakeChrome {
  constructor() { this.groups = new Map(); this.nextTab = 21; this.nextGroup = 7; this.nextWindow = 1; this.calls = []; this.disconnected = false; this.timeoutNext = false; this.loseCreate = false; this.garbageContext = false; }
  count(kind) { return this.calls.filter(c => c.kind === kind).length; }
  // Pre-existing group for a conversation (what an earlier part of the conversation created).
  seed(conv, tabs, { groupId, windowId } = {}) {
    const g = { groupId: groupId || this.nextGroup++, windowId: windowId || this.nextWindow++, tabs: tabs.map(t => ({ id: t.id, title: t.title || 'page', url: t.url })) };
    for (const t of g.tabs) this.nextTab = Math.max(this.nextTab, t.id + 1);
    this.groups.set(conv, g);
    return g;
  }
  dropGroup(conv) { this.groups.delete(conv); }
  closeTab(conv, id) { const g = this.groups.get(conv); if (g) g.tabs = g.tabs.filter(t => t.id !== id); }
  // -> { text } | { error } | { timeout:true }
  exec(conv, tool, input) {
    this.calls.push({ kind: tool, conv, input });
    if (this.disconnected) return { error: 'Browser extension is not connected' };
    if (this.timeoutNext) { this.timeoutNext = false; if (tool === 'tabs_create_mcp' && !this.loseCreate) this.exec2(conv, tool, input); return { timeout: true }; }
    return this.exec2(conv, tool, input);
  }
  exec2(conv, tool, input) {
    const g = this.groups.get(conv);
    if (tool === 'tabs_context_mcp') {
      if (this.garbageContext) return { text: 'Here are some tabs: tab 5 is "Inbox" in group 3 (availableTabs maybe)' };
      if (!g) {
        if (input && input.createIfEmpty === true) {
          this.calls.push({ kind: 'window.create', conv });
          const ng = this.seed(conv, [{ id: this.nextTab++, title: 'New Tab', url: 'chrome://newtab' }]);
          return { text: this.contextJson(ng) };
        }
        return { text: NO_GROUP_TEXT };
      }
      return { text: this.contextJson(g) };
    }
    if (tool === 'tabs_create_mcp') {
      if (!g) return { error: 'No MCP tab group exists. Use tabs_context_mcp with createIfEmpty: true first to create a group.' };
      const id = this.nextTab++;
      this.calls.push({ kind: 'tab.create', conv, tabId: id });
      g.tabs.push({ id, title: 'New Tab', url: 'chrome://newtab' });
      return { text: `Created new tab. Tab ID: ${id}` };
    }
    if (tool === 'navigate') {
      const tab = g && g.tabs.find(t => t.id === input.tabId);
      if (!tab) return { error: `Failed to navigate: no tab ${input.tabId} in this session's group` };
      this.calls.push({ kind: 'tab.navigate', conv, tabId: tab.id, url: input.url });
      tab.url = new URL(input.url).href; tab.title = `page ${tab.id}`;
      return { text: `Navigated to ${tab.url}` };
    }
    return { error: `unsupported tool ${tool}` };
  }
  contextJson(g) { return JSON.stringify({ availableTabs: g.tabs.map(t => ({ tabId: t.id, title: t.title, url: t.url })), selectedTabId: g.tabs[0] ? g.tabs[0].id : undefined, tabGroupId: g.groupId }); }
}

// ---- a world: Matrix + tmux + installed hooks -----------------------------------------------------------
async function makeWorld({ tag, envOptions = {} }) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), `br-${tag}-`));
  const proj = path.join(tmpHome, 'proj dir'); fs.mkdirSync(proj);
  const env = await H.makeEnv({ tag, roots: [proj], ...envOptions });
  const settings = path.join(tmpHome, 'cfg dir with \'quote\'', 'settings.json');
  const mapping = path.join(tmpHome, 'dispatch.json');
  const fakeHome = path.join(tmpHome, 'fake-home'); fs.mkdirSync(fakeHome);
  const baseEnv = { HOME: fakeHome, MATRIX_VISUAL_DISPATCH_CONFIG: mapping, MATRIX_HOME: env.home };
  const w = { env, proj, tmpHome, settings, mapping, fakeHome, baseEnv, chrome: new FakeChrome(), hookOutputs: [], browsers: {}, panes: {}, children: [] };
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ model: 'x', permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo unrelated' }] }] } }, null, 2));

  w.cli = (script, args, extra = {}) => runNode(script, args, { ...extra, env: { ...baseEnv, ...(extra.env || {}) } });
  w.setup = (args, extra) => w.cli(SETUP, args, extra);
  w.browserCli = (args, extra) => w.cli(BROWSER_CLI, args, extra);

  // A producer credential, exactly as `visual-pair producer` issues it.
  w.pairProducer = async () => {
    const r = await runNode(PAIR_CLI, ['producer', '--port', String(env.port)], { env: baseEnv });
    if (r.code !== 0) throw new Error(`visual-pair producer failed: ${r.stderr}`);
  };
  w.pairBrowser = async (label = 'Test browser', device = 'test-laptop') => {
    const out = path.join(tmpHome, `bridge-${label.replace(/\W/g, '')}.json`);
    const r = await w.browserCli(['pair-browser', '--home', env.home, '--endpoint', env.origin, '--allow-loopback', '--label', label, '--device', device, '--out', out]);
    if (r.code !== 0) throw new Error(`pair-browser failed: ${r.stderr}`);
    const cfg = JSON.parse(fs.readFileSync(out, 'utf8'));
    w.browsers[cfg.browserId] = cfg;
    return cfg;
  };
  w.installBrowser = (browserId, extra = []) => w.setup(['install-browser', '--home', env.home, '--port', String(env.port), '--tmux-socket', env.sock, '--settings', settings, '--dispatch-config', mapping, '--browser-id', browserId, ...extra]);

  // A tmux session + the pane facts a hook child would inherit.
  w.session = (name, cwd = proj) => {
    env.newSession(name, cwd);
    const paneId = env.tmux('list-panes', '-t', `=${name}`, '-F', '#{pane_id}').trim().split('\n')[0];
    const pid = env.tmux('display-message', '-p', '#{pid}').trim();
    const pane = { name, paneId, env: { TMUX: `${env.sock},${pid},0`, TMUX_PANE: paneId } };
    w.panes[name] = pane;
    return pane;
  };
  w.incarnation = async name => (await env.registry.snapshot({ fresh: true })).sessions.find(s => s.name === name).incarnation;
  w.paneEvidence = async pane => require(path.join(ROOT, 'server/lib/visual/browser-local')).paneEvidence({ ...process.env, ...pane.env });

  // Run every installed hook for (event, tool) exactly as Claude would: matcher regex, `sh -c`, stdin envelope.
  w.runHooks = async (pane, event, toolName, envelope, { extraEnv = {}, noOutputLog = false, force = false } = {}) => {
    const doc = JSON.parse(fs.readFileSync(settings, 'utf8'));
    const groups = (doc.hooks && doc.hooks[event]) || [];
    const results = [];
    for (const g of groups) {
      if (!force && g.matcher && toolName !== null && !new RegExp(`^(?:${g.matcher})$`).test(toolName)) continue;
      if (!force && g.matcher && toolName === null) continue;
      for (const h of g.hooks || []) {
        if (!/matrix-browser-dispatch/.test(h.command)) continue;       // unrelated user hooks are not ours to run here
        const r = await new Promise(resolve => {
          const child = spawn('/bin/sh', ['-c', h.command], { env: { ...process.env, ...baseEnv, ...pane.env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
          let out = ''; let err = '';
          child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
          child.on('close', code => resolve({ code, stdout: out, stderr: err }));
          child.stdin.on('error', () => {});
          child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: envelope.session_id, tool_name: toolName || undefined, cwd: proj, ...envelope }));
        });
        if (!noOutputLog) w.hookOutputs.push({ event, tool: toolName, stdout: r.stdout, code: r.code });
        results.push(r);
      }
    }
    return results;
  };

  // A Claude conversation driving the fake Chrome through the real hooks.
  let toolUse = 0;
  w.claude = (pane, conv) => ({
    conv, pane,
    async sessionStart() { return w.runHooks(pane, 'SessionStart', null, { session_id: conv, source: 'startup' }); },
    // -> { denied:true, reason } | { denied:false, result }
    async call(tool, input = {}, { timeout = false, extraEnv } = {}) {
      const name = `${PREFIX}${tool}`;
      toolUse += 1;
      const env0 = { session_id: conv, tool_input: input, tool_use_id: `tu_${toolUse}` };
      const pre = await w.runHooks(pane, 'PreToolUse', name, env0, { extraEnv });
      for (const p of pre) {
        if (!p.stdout.trim()) continue;
        const j = JSON.parse(p.stdout);
        const d = j.hookSpecificOutput;
        if (d && d.permissionDecision === 'deny') return { denied: true, reason: d.permissionDecisionReason };
      }
      if (timeout) w.chrome.timeoutNext = true;
      const r = w.chrome.exec(conv, tool, input);
      if (r.timeout) return { denied: false, timeout: true };
      if (r.error) { await w.runHooks(pane, 'PostToolUseFailure', name, { ...env0, error: r.error }, { extraEnv }); return { denied: false, error: r.error }; }
      await w.runHooks(pane, 'PostToolUse', name, { ...env0, tool_response: [{ type: 'text', text: r.text }] }, { extraEnv });
      return { denied: false, text: r.text };
    },
    request: (url, extra = []) => w.cli(BROWSER_CLI, ['request', '--conversation', conv, ...extra, url], { env: pane.env }),
  });

  w.store = () => new (require(path.join(ROOT, 'server/lib/visual/browser-store'))).createBrowserStore({ dir: path.join(env.home, 'visual') });
  w.state = () => require(path.join(ROOT, 'server/lib/visual/browser-store')).createBrowserStore({ dir: path.join(env.home, 'visual') }).read();
  w.bindingOf = (inc, conv, browserId) => w.state().bindings[`${inc}|${conv}|${browserId}`] || null;

  // Browser references through the real route, with a read credential.
  w.readToken = null;
  w.refs = async incarnation => {
    if (!w.readToken) w.readToken = await env.pair(['visual:read', 'visual:write']);
    const r = await env.req('GET', `/browser/references?incarnation=${incarnation}`, { token: w.readToken });
    return r;
  };
  w.api = async (method, route, body) => {
    if (!w.readToken) w.readToken = await env.pair(['visual:read', 'visual:write']);
    return env.req(method, route, { token: w.readToken, body });
  };

  w.init = async () => {
    await w.pairProducer();
    const b = await w.pairBrowser();
    const r = await w.installBrowser(b.browserId);
    if (r.code !== 0) throw new Error(`install-browser failed: ${r.stderr}`);
    w.browserId = b.browserId; w.bridgeCfg = b;
    return b;
  };
  // Trace every chooseTab call made inside hook children (see fixtures/trace-choosetab.cjs).
  w.traceFile = path.join(tmpHome, 'choosetab-trace.jsonl');
  w.enableTrace = () => { baseEnv.NODE_OPTIONS = `--require ${path.join(__dirname, 'fixtures', 'trace-choosetab.cjs')}`; baseEnv.BR_ROOT = ROOT; baseEnv.BR_TRACE = w.traceFile; };
  w.trace = () => { try { return fs.readFileSync(w.traceFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

  w.close = async () => {
    for (const c of w.children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    try { await env.close(); } catch { /* closed */ }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  };
  return w;
}

// Compact assertion recorder for one integration ID.
function recorder(id) {
  const subs = [];
  const rec = {
    id, subs,
    ok(name, cond, detail) { subs.push({ name, ok: !!cond, detail: cond ? undefined : String(detail === undefined ? 'assertion failed' : detail).slice(0, 400) }); return !!cond; },
    eq(name, a, b) { const ok = JSON.stringify(a) === JSON.stringify(b); subs.push({ name, ok, detail: ok ? undefined : `expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`.slice(0, 400) }); return ok; },
    has(name, text, needle) { const ok = String(text).includes(needle); subs.push({ name, ok, detail: ok ? undefined : `expected to include ${JSON.stringify(needle)}, got ${JSON.stringify(String(text).slice(0, 240))}` }); return ok; },
    result() {
      const failed = subs.filter(s => !s.ok);
      return { id, status: failed.length ? 'failed' : 'passed', detail: failed.length ? `${failed.length}/${subs.length} sub-assertions failed: ${failed.map(f => `${f.name}: ${f.detail}`).join(' | ').slice(0, 1500)}` : `${subs.length} sub-assertions passed: ${subs.map(s => s.name).join('; ').slice(0, 1200)}` };
    },
  };
  return rec;
}

module.exports = { H, ROOT, SETUP, BROWSER_CLI, OPEN_CLI, PAIR_CLI, PREFIX, sleep, runNode, FakeChrome, makeWorld, recorder, NO_GROUP_TEXT };
