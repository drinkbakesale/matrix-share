// The RM2's copy of the desktop page (server/lib/eink/desk.js): rows as the
// desktop sidebar shows them, dismiss, the selected session's terminal, and
// starting a new session from the tablet.
const test = require('node:test');
const assert = require('node:assert');
const { createDesk } = require('../server/lib/eink/desk');

function fakeService() {
  const sent = [];
  const st = {
    selection: { session_id: 's_000000000001', revision: 1 },
    sessions: new Map([
      ['s_000000000001', { id: 's_000000000001', present: true, panes: [{ sessionName: 'matrix', paneId: '%1', command: 'claude', dead: false }] }],
      ['s_000000000002', { id: 's_000000000002', present: true, panes: [{ sessionName: 'a2a', paneId: '%2', command: 'claude', dead: false }] }],
    ]),
  };
  return {
    st, sent,
    broadcast: (type, data) => sent.push({ type, data }),
    agentPane: (sess) => ({ pane: sess.panes[0], binding: {} }),
    select: ({ session_id }) => { st.selection = { session_id, revision: st.selection.revision + 1 }; },
  };
}

function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, opts = {}) => {
    const path = url.replace('http://mac', '');
    calls.push({ method: opts.method || 'GET', path, body: opts.body ? JSON.parse(opts.body) : null });
    const key = `${opts.method || 'GET'} ${path}`;
    if (!(key in routes)) return { ok: false, status: 404, json: async () => ({ error: `no route ${key}` }) };
    const out = typeof routes[key] === 'function' ? await routes[key]() : routes[key];
    return { ok: true, status: 200, json: async () => out };
  };
  return { fetch, calls };
}

const sessions = [
  { name: 'matrix', projectName: 'matrix', goal: 'desktop layout', claudeRunning: true, needsAttention: false, windows: 2 },
  { name: 'a2a', projectName: 'angles-to-ads-v4', goal: 'protein angle', claudeRunning: true, needsAttention: true, windows: 1 },
];
const brief = { brief: { goal: 'Match the desktop', current: 'Testing', status: 'ok', generatedAt: 1 } };

test('rows are the desktop sidebar: waiting first, goal line, Waiting badge, linked to the e-ink session', async () => {
  const service = fakeService();
  const { fetch } = fakeFetch({ 'GET /api/sessions': { sessions }, 'GET /api/projects/inactive': { projects: [] }, 'GET /api/sessions/matrix/brief': brief });
  const desk = createDesk({ service, tmux: {}, base: 'http://mac', fetch, now: () => 120001 });
  await desk.refresh();
  const v = desk.view();
  assert.strictEqual(v.ok, true, v.error);
  assert.deepStrictEqual(v.rows.map((r) => [r.name, r.badge, r.goal, r.session_id]), [
    ['a2a', 'Waiting', 'protein angle', 's_000000000002'],
    ['matrix', 'Claude', 'desktop layout', 's_000000000001'],
  ]);
  assert.strictEqual(v.brief.goal, 'Match the desktop');
  assert.strictEqual(v.brief.age, '2m ago');
});

test('dismiss uses the desktop dismiss, greys the row and puts it last until a new alert', async () => {
  const service = fakeService();
  let live = sessions.map((s) => ({ ...s }));
  const { fetch, calls } = fakeFetch({
    'GET /api/sessions': () => ({ sessions: live }), 'GET /api/projects/inactive': { projects: [] },
    'GET /api/sessions/matrix/brief': brief, 'POST /api/dismiss': { ok: true },
  });
  const desk = createDesk({ service, tmux: {}, base: 'http://mac', fetch, now: () => 0 });
  await desk.refresh();
  await desk.dismiss({ name: 'a2a' });
  assert.deepStrictEqual(calls.find((c) => c.path === '/api/dismiss').body, { session: 'a2a' });
  live = live.map((s) => (s.name === 'a2a' ? { ...s, needsAttention: false } : s));
  await desk.refresh();
  let rows = desk.view().rows;
  assert.deepStrictEqual(rows.map((r) => [r.name, r.dismissed, r.attention]), [['matrix', false, false], ['a2a', true, false]]);
  live = live.map((s) => (s.name === 'a2a' ? { ...s, needsAttention: true } : s)); // a new alert
  await desk.refresh();
  rows = desk.view().rows;
  assert.deepStrictEqual(rows[0].name, 'a2a');
  assert.strictEqual(rows[0].attention, true);
});

test('an unreachable desktop API is reported, never an empty list', async () => {
  const service = fakeService();
  const desk = createDesk({ service, tmux: {}, base: 'http://mac', fetch: async () => { throw new Error('ECONNREFUSED'); } });
  await desk.refresh();
  assert.strictEqual(desk.view().ok, false);
  assert.match(desk.view().error, /unreachable: ECONNREFUSED/);
});

test('the terminal appends history lines once, rejoins lines the pane wrapped, and replaces the screen', async () => {
  const service = fakeService();
  let snap = { history: 2, width: 10, lines: ['first line', ' of text', 'second', 'screen'], historyInCapture: 2 };
  const tmux = { snapshotPane: async () => snap };
  const desk = createDesk({ service, tmux, base: null });
  await desk.follow();
  let t = desk.termView();
  // 'first line' fills the 10-column pane, so tmux wrapped it: joined with the next line.
  assert.deepStrictEqual(t.lines, ['first line of text']);
  assert.deepStrictEqual(t.screen, ['second', 'screen']);
  snap = { history: 4, width: 10, lines: ['first line', ' of text', 'second', 'screen', 'now'], historyInCapture: 4 };
  service.sent.length = 0;
  await desk.follow();
  const msg = service.sent.find((m) => m.type === 'terminal').data.terminal;
  assert.deepStrictEqual(msg.append, ['second', 'screen']);
  assert.deepStrictEqual(msg.screen, ['now']);
  assert.deepStrictEqual(desk.termView().lines, ['first line of text', 'second', 'screen']);
});

test('a new session starts through the desktop route, then is selected once it is listed', async () => {
  const service = fakeService();
  let started = false;
  const { fetch, calls } = fakeFetch({
    'POST /api/sessions/new': () => { started = true; return { ok: true, session: 'a2a' }; },
    'GET /api/sessions': { sessions }, 'GET /api/projects/inactive': { projects: [] },
    'GET /api/sessions/matrix/brief': brief, 'GET /api/sessions/a2a/brief': brief,
  });
  const desk = createDesk({ service, tmux: {}, base: 'http://mac', fetch });
  let cleared = false;
  const out = desk.newSession('  fix the font  ', () => { cleared = true; });
  assert.strictEqual(out.status, 202);
  assert.strictEqual(desk.view().start.status, 'starting');
  assert.throws(() => desk.newSession('again', () => {}), /already starting/);
  for (let i = 0; i < 20 && desk.view().start.status === 'starting'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(started, true);
  assert.deepStrictEqual(calls.find((c) => c.path === '/api/sessions/new').body, { request: 'fix the font' });
  assert.strictEqual(cleared, true);
  assert.strictEqual(desk.view().start.status, 'started');
  await desk.refresh();
  assert.strictEqual(service.st.selection.session_id, 's_000000000002');
});

test('a pane with no history yet has no history lines, only its screen', async () => {
  const service = fakeService();
  const tmux = { snapshotPane: async () => ({ history: 0, width: 80, lines: ['only the screen'], historyInCapture: 0 }) };
  const desk = createDesk({ service, tmux, base: null });
  await desk.follow();
  assert.deepStrictEqual(desk.termView().lines, []);
  assert.deepStrictEqual(desk.termView().screen, ['only the screen']);
});

test('focus names the box typing goes to', () => {
  const service = fakeService();
  const desk = createDesk({ service, tmux: {}, base: null });
  desk.focus({ target: 'new' });
  assert.deepStrictEqual(desk.view().focus, { target: 'new', revision: 1 });
  assert.throws(() => desk.focus({ target: 'elsewhere' }), /focus target/);
});

test('the conversation is what the user typed and what Claude said, sent beside the terminal and again when it grows', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-chat-'));
  const root = path.join(dir, 'projects');
  const links = path.join(dir, 'session-links');
  fs.mkdirSync(path.join(root, 'p'), { recursive: true });
  fs.mkdirSync(links);
  const file = path.join(root, 'p', 'c.jsonl');
  fs.writeFileSync(path.join(links, 'matrix.json'), JSON.stringify({ transcriptPath: file }));
  const rec = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(file, [
    rec({ type: 'user', message: { content: 'make the rows taller' } }),
    rec({ type: 'user', isMeta: true, message: { content: 'hook context' } }),
    rec({ type: 'user', message: { content: '<command-name>/clear</command-name>' } }),
    rec({ type: 'assistant', message: { id: 'm0', content: [{ type: 'tool_use', name: 'Read', input: {} }] } }),
    rec({ type: 'assistant', message: { id: 'm1', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Route: none - x\n\nLooking at the layout.' }, { type: 'tool_use', name: 'Bash', input: {} }] } }),
    rec({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ls output' }, { type: 'text', text: 'hook note beside a tool result' }] } }),
    rec({ type: 'assistant', isSidechain: true, message: { id: 's', content: [{ type: 'text', text: 'subagent talk' }] } }),
    rec({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Rows are taller now.' }] } }),
  ].join(''));
  const service = fakeService();
  const tmux = { snapshotPane: async () => ({ history: 0, width: 80, lines: ['screen'], historyInCapture: 0 }) };
  const desk = createDesk({ service, tmux, base: 'http://mac', fetch: async () => ({}), linksDir: links, transcriptRoot: root });
  await desk.follow();
  assert.deepStrictEqual(desk.termView().chat, { note: '', turns: [
    { role: 'user', text: 'make the rows taller' },
    { role: 'assistant', text: 'Looking at the layout.\n\nRows are taller now.' },
  ] });
  assert.deepStrictEqual(service.sent.pop().data.terminal.chat.turns.length, 2);
  await desk.follow();
  assert.strictEqual(service.sent.length, 0, 'nothing changed, nothing sent');
  fs.appendFileSync(file, rec({ type: 'user', message: { content: 'thanks' } }));
  await desk.follow();
  const msg = service.sent.pop().data.terminal;
  assert.deepStrictEqual(msg.append, []);
  assert.deepStrictEqual(msg.chat.turns.at(-1), { role: 'user', text: 'thanks' });
});

test('a session with no linked conversation says so instead of showing nothing', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const links = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-nochat-'));
  const service = fakeService();
  const tmux = { snapshotPane: async () => ({ history: 0, width: 80, lines: ['screen'], historyInCapture: 0 }) };
  const desk = createDesk({ service, tmux, base: 'http://mac', fetch: async () => ({}), linksDir: links, transcriptRoot: links });
  await desk.follow();
  assert.deepStrictEqual(desk.termView().chat, { turns: [], note: 'no Claude conversation is linked to this session' });
});
