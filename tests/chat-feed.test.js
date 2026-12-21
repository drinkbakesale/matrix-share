'use strict';
// Chat view: transcript records → bubbles + status, the file follower's three change paths, and
// the Matrix-only hook that turns option pickers into plain-text questions.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createChatState, createChatFeed, describeTool, poke } = require('../server/lib/chat-feed');
const { decide, approvedSincePlan } = require('../hooks/matrix-plain-questions');

const T = n => new Date(Date.UTC(2026, 11, 3, 12, 0, n)).toISOString();
const user = (text, extra = {}) => ({ type: 'user', uuid: 'u' + text.length + text.slice(0, 5), timestamp: T(0), message: { role: 'user', content: text }, ...extra });
const asst = (content, stop = 'tool_use', extra = {}) => ({ type: 'assistant', uuid: 'a' + Math.random(), timestamp: T(5), message: { role: 'assistant', model: 'claude', content, stop_reason: stop }, ...extra });

test('typed prompts become right-side bubbles; injected and tool records do not', () => {
  const s = createChatState();
  s.apply(user('Build the chat view'));
  s.apply(user('<system-reminder>noise</system-reminder>'));
  s.apply(user('Base directory for this skill: /x\n# Skill'));
  s.apply({ type: 'user', timestamp: T(1), message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
  s.apply(user('hidden', { isMeta: true }));
  s.apply(user('\n\n<pasted_content id="ab">\nhello there\n</pasted_content id="ab">'));
  assert.deepStrictEqual(s.items.map(i => [i.role, i.text]), [['user', 'Build the chat view'], ['user', 'hello there']]);
});

test('assistant text is a left bubble; tool calls only move the status line', () => {
  const s = createChatState();
  s.apply(user('go'));
  assert.strictEqual(s.status.state, 'working');
  const since = s.status.since;
  s.apply(asst([{ type: 'text', text: 'On it.' }]));
  s.apply(asst([{ type: 'tool_use', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }]));
  assert.deepStrictEqual([s.status.state, s.status.activity, s.status.since], ['working', 'Run the tests', since]);
  s.apply(asst([{ type: 'tool_use', name: 'Edit', input: { file_path: '/a/b/app.js' } }]));
  assert.strictEqual(s.status.activity, 'Editing app.js');
  s.apply(asst([{ type: 'text', text: 'Done.' }], 'end_turn'));
  assert.strictEqual(s.status.state, 'waiting');
  assert.deepStrictEqual(s.items.map(i => [i.role, i.text]), [['user', 'go'], ['assistant', 'On it.'], ['assistant', 'Done.']]);
});

test('subagent records and synthetic replies are ignored; turn_duration ends a turn', () => {
  const s = createChatState();
  s.apply(user('go'));
  s.apply(asst([{ type: 'text', text: 'subagent chatter' }], 'end_turn', { isSidechain: true }));
  s.apply({ type: 'assistant', timestamp: T(2), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }], stop_reason: 'end_turn' } });
  assert.strictEqual(s.items.length, 1);
  assert.strictEqual(s.status.state, 'working');
  s.apply({ type: 'system', subtype: 'turn_duration', timestamp: T(9) });
  assert.strictEqual(s.status.state, 'waiting');
});

test('a picker call is not a bubble (the hook makes Claude re-ask in text); status says it is asking', () => {
  const s = createChatState();
  s.apply(asst([{ type: 'tool_use', name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] } }]));
  assert.strictEqual(s.items.length, 0);
  assert.strictEqual(s.status.activity, 'Asking you a question');
  s.apply(asst([{ type: 'tool_use', name: 'ExitPlanMode', input: { plan: 'the plan' } }]));
  assert.strictEqual(s.items.length, 0);
});

test('narration blocks (messages Claude Code stored as thinking) are shown; real reasoning is not', () => {
  const tag = kind => Buffer.concat([Buffer.from([8, 20, 24, 2, 56, 1, 66, kind.length]), Buffer.from(kind), Buffer.alloc(24, 7)]).toString('base64');
  const s = createChatState();
  s.apply(asst([{ type: 'thinking', thinking: 'Tests pass; checking the page now.', signature: tag('narration') }]));
  s.apply(asst([{ type: 'thinking', thinking: 'private reasoning', signature: tag('thinking') }]));
  s.apply(asst([{ type: 'thinking', thinking: '', signature: tag('narration') }]));
  assert.deepStrictEqual(s.items.map(i => [i.role, i.text]), [['assistant', 'Tests pass; checking the page now.']]);
});

test('describeTool names MCP servers and helpers plainly', () => {
  assert.strictEqual(describeTool('mcp__claude-in-chrome__navigate', {}), 'Using claude in chrome');
  assert.strictEqual(describeTool('Agent', { description: 'review diff' }), 'Running a helper: review diff');
  assert.strictEqual(describeTool('Read', { file_path: '/x/y.md' }), 'Reading y.md');
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatfeed-'));
  const projects = path.join(root, 'projects') + path.sep;
  const linksDir = path.join(root, 'links');
  fs.mkdirSync(projects, { recursive: true });
  fs.mkdirSync(linksDir);
  const transcript = path.join(projects, 't1.jsonl');
  fs.writeFileSync(transcript, JSON.stringify(user('first')) + '\n');
  const link = p => fs.writeFileSync(path.join(linksDir, 's1.json'), JSON.stringify({ transcriptPath: p }));
  link(transcript);
  return { root, projects, linksDir, transcript, link };
}

test('feed: reset on open, appends only new complete lines, follows a /clear to a new transcript', () => {
  const f = fixture();
  const resets = []; const updates = [];
  const feed = createChatFeed({
    session: 's1', linksDir: f.linksDir, projectsRoot: f.projects,
    onReset: p => resets.push(p), onUpdate: p => updates.push(p),
    watch: () => ({ close() {} }), setTimer: () => 0, clearTimer: () => {},
  });
  assert.strictEqual(resets.length, 1);
  assert.deepStrictEqual(resets[0].items.map(i => i.text), ['first']);

  const line = JSON.stringify(asst([{ type: 'text', text: 'reply' }], 'end_turn'));
  fs.appendFileSync(f.transcript, line.slice(0, 20));           // half-written line
  feed.refresh();
  assert.strictEqual(updates.length, 0);
  fs.appendFileSync(f.transcript, line.slice(20) + '\n');
  assert.strictEqual(poke('s1'), 1);                           // the hook path
  assert.deepStrictEqual(updates.map(u => u.items.map(i => i.text)), [['reply']]);
  assert.strictEqual(updates[0].status.state, 'waiting');

  const t2 = path.join(f.projects, 't2.jsonl');
  fs.writeFileSync(t2, JSON.stringify(user('after clear')) + '\n');
  f.link(t2);
  feed.refresh();
  assert.strictEqual(resets.length, 2);
  assert.deepStrictEqual(resets[1].items.map(i => i.text), ['after clear']);
  feed.close();
  assert.strictEqual(poke('s1'), 0);
});

test('feed: refuses a link pointing outside the transcripts folder', () => {
  const f = fixture();
  f.link('/etc/passwd');
  const resets = [];
  const feed = createChatFeed({ session: 's1', linksDir: f.linksDir, projectsRoot: f.projects, onReset: p => resets.push(p), onUpdate: () => {}, setTimer: () => 0, clearTimer: () => {} });
  assert.strictEqual(resets[0].available, false);
  feed.close();
});

test('feed: a real append is pushed by the OS file watcher, with no poke and no timer', async () => {
  const f = fixture();
  let resolveUpdate;
  const got = new Promise(r => { resolveUpdate = r; });
  const feed = createChatFeed({
    session: 's1', linksDir: f.linksDir, projectsRoot: f.projects,
    onReset: () => {}, onUpdate: p => resolveUpdate(p),
    setTimer: () => 0, clearTimer: () => {},
  });
  try {
    await new Promise(r => setTimeout(r, 150));   // macOS arms a new watcher asynchronously
    const started = Date.now();
    fs.appendFileSync(f.transcript, JSON.stringify(asst([{ type: 'text', text: 'pushed' }], 'end_turn')) + '\n');
    const p = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error('watcher never fired')), 3000))]);
    assert.deepStrictEqual(p.items.map(i => i.text), ['pushed']);
    assert.ok(Date.now() - started < 1000, 'pushed promptly');
  } finally { feed.close(); }
});

test('hook: pickers are denied with a plain-text instruction inside tmux only', () => {
  const tmux = { TMUX_PANE: '%3' };
  assert.strictEqual(decide({ tool_name: 'AskUserQuestion' }, tmux).decision, 'deny');
  assert.match(decide({ tool_name: 'AskUserQuestion' }, tmux).reason, /ordinary text message/);
  assert.strictEqual(decide({ tool_name: 'AskUserQuestion' }, {}), null);
  assert.strictEqual(decide({ tool_name: 'AskUserQuestion' }, { ...tmux, MATRIX_ALLOW_PICKERS: '1' }), null);
  assert.strictEqual(decide({ tool_name: 'Bash' }, tmux), null);
});

test('hook: plan approval is denied until the user replies, then allowed', () => {
  const tmux = { TMUX_PANE: '%3' };
  const plan1 = asst([{ type: 'tool_use', id: 'p1', name: 'ExitPlanMode', input: { plan: 'x' } }]);
  const plan2 = asst([{ type: 'tool_use', id: 'p2', name: 'ExitPlanMode', input: { plan: 'x' } }]);
  const first = decide({ tool_name: 'ExitPlanMode', tool_use_id: 'p1', transcript_path: 'x' }, tmux, () => [user('plan it'), plan1]);
  assert.strictEqual(first.decision, 'deny');
  assert.strictEqual(approvedSincePlan([user('plan it'), plan1, plan2], 'p2'), false);   // no reply yet
  const second = decide({ tool_name: 'ExitPlanMode', tool_use_id: 'p2', transcript_path: 'x' }, tmux, () => [user('plan it'), plan1, user('go'), plan2]);
  assert.strictEqual(second.decision, 'allow');
});
