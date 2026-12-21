'use strict';
// "Start a new session": the router may only choose a listed folder or a safe new name; the
// launcher answers start-up, waits for Claude, types the request and opens iTerm2; the
// route registers a new project and reports the step that failed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listCandidates, parseChoice } = require('../server/lib/session-router');
const { createSessionLauncher } = require('../server/lib/session-launcher');
const newSessionRoutes = require('../server/lib/new-session-routes');

const candidates = [
  { name: 'home', path: '/Users/me' },
  { name: 'matrix', path: '/Users/me/Projects/matrix' },
];

test('router answers are held to the list or a safe new folder name', () => {
  assert.deepEqual(parseChoice('{"pick": 1}', candidates, '/Users/me/Projects'), { name: 'matrix', path: '/Users/me/Projects/matrix', created: false });
  assert.deepEqual(parseChoice('Sure: {"new": "garden-planner"}', candidates, '/Users/me/Projects'),
    { name: 'garden-planner', path: '/Users/me/Projects/garden-planner', created: true });
  assert.throws(() => parseChoice('{"pick": 7}', candidates, '/p'), /not on the list/);
  assert.throws(() => parseChoice('{"new": "../etc"}', candidates, '/p'), /neither/);
  assert.throws(() => parseChoice('matrix', candidates, '/p'), /did not return JSON/);
});

test('candidates: home first, then configured, then history by recency; no worktrees or missing folders', () => {
  const list = listCandidates({
    home: '/h',
    exists: p => !p.includes('gone'),
    readProjects: () => [{ name: 'a', path: '/h/Projects/a', description: 'A' }],
    readHistory: () => [
      { name: 'old', path: '/h/Projects/old', lastActivity: 1 },
      { name: 'new', path: '/h/Projects/new', lastActivity: 9 },
      { name: 'wt', path: '/h/x/worktrees/t-1', lastActivity: 10 },
      { name: 'gone', path: '/h/Projects/gone', lastActivity: 11 },
      { name: 'a-again', path: '/h/Projects/a', lastActivity: 12 },
    ],
  });
  assert.deepEqual(list.map(c => c.name), ['home', 'a', 'new', 'old']);
  const more = listCandidates({
    home: '/h', exists: () => true, readProjects: () => [], readHistory: () => [{ name: 'projects', path: '/h/Projects', lastActivity: 50 }],
    readFolders: () => [{ name: 'lab', path: '/h/Projects/lab', lastActivity: 5 }],
    readSessions: () => [{ name: 'brand-store', path: '/h/brand-store', lastActivity: 7 }],
  });
  assert.deepEqual(more.map(c => c.name), ['home', 'brand-store', 'lab'], 'folders and session cwds join; ~/Projects itself does not');
});

test('launcher: start Claude, wait for it, type the request, then open iTerm2', async () => {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push([bin, ...args].join(' '));
    if (bin === '/usr/bin/which') return '/opt/homebrew/bin/tmux\n';
    return args[0] === 'new-session' ? '42\t%7\n' : '';
  };
  const launcher = createSessionLauncher({
    exec,
    tmux: { capture: async () => '❯ \n  ⏵⏵ bypass permissions on', sendKey: async () => {} },
    acceptDialogs: async () => [],
    sleep: async () => {},
  });
  const out = await launcher.launch({ cwd: '/h/Projects/matrix', request: 'fix the "quote" bug' });
  assert.deepEqual(out, { session: '42', pane: '%7' });
  assert.equal(calls[0], "tmux new-session -d -P -F #{session_name}\t#{pane_id} -c /h/Projects/matrix");
  assert.equal(calls[1], 'tmux send-keys -t %7 exec claude --chrome --dangerously-skip-permissions Enter');
  assert.equal(calls[2], 'tmux send-keys -t %7 -l fix the "quote" bug');
  assert.equal(calls[3], 'tmux send-keys -t %7 Enter');
  assert.equal(calls[4], '/usr/bin/which tmux');
  assert.match(calls[5], /^osascript -e .*create window with default profile command "\/opt\/homebrew\/bin\/tmux attach -t 42"/s);
  assert.doesNotMatch(calls[5], /write text/, 'never typed into a shell the profile may already have wrapped in tmux');
});

test('launcher: a swallowed Enter (request left in the box) is pressed again until it submits', async () => {
  const enters = [];
  let draft = false;
  const exec = async (bin, args) => {
    if (args[0] === 'new-session') return '42\t%7\n';
    if (args[0] === 'send-keys' && args.includes('-l')) draft = true; // request typed into the box
    if (args[0] === 'send-keys' && args[args.length - 1] === 'Enter' && !args.includes('exec claude --chrome --dangerously-skip-permissions')) {
      enters.push(enters.length);
      if (enters.length >= 2) draft = false; // the first Enter after the paste is swallowed, like live
    }
    return '';
  };
  const box = () => (draft ? '───────\n❯ [Pasted text #1 +4 lines]\n───────\n' : '───────\n❯ \n───────\n  ⏵⏵ bypass permissions on');
  const launcher = createSessionLauncher({
    exec, tmux: { capture: async () => box(), sendKey: async () => {} },
    acceptDialogs: async () => [], sleep: async () => {},
  });
  await launcher.launch({ cwd: '/h/p', request: 'a long request', openWindow: false });
  assert.equal(enters.length, 2, 'Enter was pressed again after the first was swallowed');
  assert.equal(draft, false, 'request submitted');
});

test('launcher: never types the request if Claude is not ready', async () => {
  const calls = [];
  const launcher = createSessionLauncher({
    exec: async (bin, args) => { calls.push(args[0]); return args[0] === 'new-session' ? '3\t%1' : ''; },
    tmux: { capture: async () => 'zsh: command not found: claude', sendKey: async () => {} },
    acceptDialogs: async () => [],
    sleep: async () => {},
  });
  await assert.rejects(launcher.launch({ cwd: '/h', request: 'hi' }), /did not reach its input box/);
  assert.ok(!calls.includes('-l') && calls.filter(c => c === 'send-keys').length === 1);
});

function fakeApp() {
  const routes = {};
  return { post: (p, h) => { routes[p] = h; }, call: async (p, body) => {
    let status = 200; let json;
    await routes[p]({ body }, { status(s) { status = s; return this; }, json(j) { json = j; return this; } });
    return { status, json };
  } };
}

test('route: a new project gets its folder and a projects.conf line before Claude starts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsess-'));
  const conf = path.join(dir, 'projects.conf');
  const launched = [];
  const app = fakeApp();
  newSessionRoutes.mount(app, {
    router: { route: async () => ({ name: 'garden', path: path.join(dir, 'garden'), created: true }) },
    launcher: { launch: async opts => { launched.push(opts); return { session: '9' }; } },
    confPath: conf, readConf: () => [], readHistory: () => [], readFolders: () => [], readSessions: () => [],
  });
  const r = await app.call('/api/sessions/new', { request: 'plan my garden' });
  assert.equal(r.status, 200);
  assert.equal(r.json.session, '9');
  assert.ok(fs.statSync(path.join(dir, 'garden')).isDirectory());
  assert.equal(fs.readFileSync(conf, 'utf8'), `garden|${path.join(dir, 'garden')}|server|\n`);
  assert.deepEqual(launched, [{ cwd: path.join(dir, 'garden'), request: 'plan my garden', parts: null, windowRequired: false }]);
});

// The Mac Studio's screen locked (the user is on the laptop): iTerm2 answers scripting but cannot
// create a window, so osascript hangs until the launcher's timeout kills it. The session is
// already running with the request typed in: the start must be reported as started, not failed,
// or the user retries and gets the same request running twice.
test('route: a window that cannot open does not turn a started session into a failure', async () => {
  const calls = [];
  const launcher = createSessionLauncher({
    exec: async (bin, args) => {
      calls.push(bin === 'osascript' ? 'osascript' : `${bin} ${args[0]}`);
      if (bin === '/usr/bin/which') return '/opt/homebrew/bin/tmux\n';
      if (bin === 'osascript') throw new Error('osascript -e failed: Command failed: osascript -e tell application "iTerm"');
      return args[0] === 'new-session' ? '12\t%20\n' : '';
    },
    tmux: { capture: async () => '❯ \n  ⏵⏵ bypass permissions on', sendKey: async () => {} },
    acceptDialogs: async () => [],
    sleep: async () => {},
  });
  const app = fakeApp();
  newSessionRoutes.mount(app, {
    router: { route: async () => ({ name: 'p', path: '/h/Projects/p', created: false }) },
    launcher, readConf: () => [], readHistory: () => [], readFolders: () => [], readSessions: () => [],
  });
  const r = await app.call('/api/sessions/new', { request: 'build the invoice' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.session, '12');
  assert.match(r.json.window, /iTerm2 window could not be opened/);
  assert.ok(calls.includes('tmux send-keys') && calls.includes('osascript'), 'the request was typed before the window was tried');
  assert.ok(!calls.includes('tmux kill-session'), 'the started session is kept');
});

test('route: empty request is refused and a failure names its step', async () => {
  const app = fakeApp();
  newSessionRoutes.mount(app, {
    router: { route: async () => { throw new Error('claude CLI timed out'); } },
    launcher: { launch: async () => { throw new Error('unreachable'); } },
    readConf: () => [], readHistory: () => [], readFolders: () => [], readSessions: () => [],
  });
  assert.equal((await app.call('/api/sessions/new', { request: '  ' })).status, 400);
  const r = await app.call('/api/sessions/new', { request: 'x' });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'Failed while choosing the project: claude CLI timed out');
});
