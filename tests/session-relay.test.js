'use strict';
// A build question goes into the conversation that started the build: typed into its live pane,
// or, when that conversation is no longer open, into the conversation reopened with --resume.
// Only this Mac may ask, and a stale link (a reused tmux number) is never typed into.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const relayLib = require('../server/lib/session-relay');
const { createSessionLauncher } = require('../server/lib/session-launcher');

const SID = '0cf98cf4-2876-4d8d-b28f-c4bc90b2d531';
const OTHER = '11111111-2222-3333-4444-555555555555';

function linksDir(links) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  links.forEach((l, i) => fs.writeFileSync(path.join(dir, `${l.tmuxSession || i}.json`), JSON.stringify(l)));
  fs.writeFileSync(path.join(dir, 'junk.json'), '{not json');
  return dir;
}

const BOX = 'reply text\n────────────────\n❯ \n────────────────\n  ⏵⏵ bypass permissions on';
// panes: { '%39': 'created|command' }; screens: what capture-pane shows per pane (default: an empty input box)
function fakeTmux(panes, screens = {}) {
  return async args => {
    const pane = args[args.indexOf('-t') + 1];
    if (args[0] === 'capture-pane') return screens[pane] !== undefined ? screens[pane] : BOX;
    if (!(pane in panes)) throw new Error("can't find pane");
    const [created, command] = panes[pane].split('|');
    return `${pane}|${created}|${command}\n`;
  };
}

function relayWith({ links, panes, screens, exists = () => true, clock = { t: NOW } }) {
  const typed = [];
  const launched = [];
  const relay = relayLib.createSessionRelay({
    linksDir: linksDir(links),
    tmux: fakeTmux(panes, screens),
    typeInto: async (pane, data) => typed.push({ pane, data }),
    launcher: { launch: async args => { launched.push(args); return { session: '90', pane: '%90' }; } },
    exists, now: () => clock.t, sleep: async ms => { clock.t += ms; }, readyWaitMs: 5000,
  });
  return { relay, typed, launched };
}

const NOW = 1_800_000_000_000;

const link = (over = {}) => ({ tmuxSession: '39', paneId: '%39', sessionId: SID, cwd: '/p', updatedAt: NOW, ...over });

test('a live session gets the message typed into its pane, with a submitting return', async () => {
  const { relay, typed, launched } = relayWith({ links: [link(), link({ tmuxSession: '5', paneId: '%5', sessionId: OTHER })],
    panes: { '%39': `${NOW / 1000 - 60}|claude`, '%5': `${NOW / 1000 - 60}|claude` } });
  const out = await relay.relay({ sessionId: SID, cwd: '/p', message: 'Build t-1 needs you' });
  assert.deepEqual(out, { delivered: 'typed', session: '39', pane: '%39' });
  assert.deepEqual(typed, [{ pane: '%39', data: 'Build t-1 needs you\r' }]);
  assert.equal(launched.length, 0);
});

test('a closed session, or a pane no longer running Claude, is reopened with --resume and told there', async () => {
  for (const panes of [{}, { '%39': `${NOW / 1000 - 60}|zsh` }]) {
    const { relay, typed, launched } = relayWith({ links: [link()], panes });
    const out = await relay.relay({ sessionId: SID, cwd: '/p', message: 'question' });
    assert.equal(out.delivered, 'reopened');
    assert.deepEqual(launched, [{ cwd: '/p', request: 'question', resume: SID, windowRequired: false }]);
    assert.equal(typed.length, 0);
  }
});

test('a link older than its tmux session (a reused number) is never typed into', async () => {
  const { relay, typed, launched } = relayWith({ links: [link({ updatedAt: NOW - 120_000 })],
    panes: { '%39': `${NOW / 1000 - 60}|claude` } });
  assert.equal((await relay.relay({ sessionId: SID, cwd: '/p', message: 'q' })).delivered, 'reopened');
  assert.equal(typed.length, 0);
  assert.equal(launched.length, 1);
});

test('requests are validated before anything is touched', async () => {
  const { relay, typed, launched } = relayWith({ links: [link()], panes: {} });
  for (const bad of [{ sessionId: 'x; reboot', cwd: '/p', message: 'q' }, { sessionId: SID, cwd: 'rel', message: 'q' },
    { sessionId: SID, cwd: '/p', message: '  ' }, { sessionId: SID, cwd: '/p', message: 'x'.repeat(relayLib.MAX_MESSAGE_CHARS + 1) },
    { sessionId: SID, cwd: '/p', message: 'failed \u001b[31mred\u001b[0m' }, { sessionId: SID, cwd: '/p', message: 'a\u0003b' }]) {
    assert.throws(() => relay.relay(bad));
  }
  const gone = relayWith({ links: [], panes: {}, exists: () => false });
  await assert.rejects(gone.relay.relay({ sessionId: SID, cwd: '/gone', message: 'q' }), /no longer exists/);
  assert.equal(typed.length + launched.length + gone.launched.length, 0);
});

test('launcher: --resume reopens the conversation, and a bad id is refused before tmux runs', async () => {
  const calls = [];
  const launcher = createSessionLauncher({
    exec: async (bin, args) => { calls.push([bin, ...args].join(' ')); return bin === '/usr/bin/which' ? '/opt/homebrew/bin/tmux' : (args[0] === 'new-session' ? '7\t%3' : ''); },
    tmux: { capture: async () => '❯ \n  ⏵⏵ bypass permissions on', sendKey: async () => {} },
    acceptDialogs: async () => [], sleep: async () => {},
  });
  await launcher.launch({ cwd: '/p', request: 'q', resume: SID });
  assert.equal(calls[1], `tmux send-keys -t %3 exec claude --chrome --dangerously-skip-permissions --resume ${SID} Enter`);
  calls.length = 0;
  await assert.rejects(launcher.launch({ cwd: '/p', request: 'q', resume: `${SID}; reboot` }), /not a Claude Code session id/);
  assert.equal(calls.length, 0);
});

test('route: only loopback callers may relay; bad input is a 400', async () => {
  const app = express();
  app.use(express.json());
  const seen = [];
  relayLib.mount(app, { relay: { relay: async body => { seen.push(body); if (!body.sessionId) throw new Error('sessionId is not a Claude Code session id'); return { delivered: 'typed', session: '1', pane: '%1' }; } } });
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/claude-sessions/relay`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const ok = await post({ sessionId: SID, cwd: '/p', message: 'q' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, delivered: 'typed', session: '1', pane: '%1' });
    assert.equal((await post({})).status, 400);
  } finally { server.close(); }
  // A LAN address is refused before the relay runs.
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  let handler;
  relayLib.mount({ post: (_p, h) => { handler = h; } }, { relay: { relay: async () => { throw new Error('must not run'); } } });
  await handler({ socket: { remoteAddress: '192.168.1.20' }, headers: { host: '127.0.0.1:7778' }, body: { sessionId: SID, cwd: '/p', message: 'q' } }, res);
  assert.equal(res.code, 403);
  // Loopback under a foreign Host: a Tailscale Serve proxy or a DNS-rebinding page.
  for (const host of ['mac-studio.tail1234.ts.net', 'evil.example:7778', '']) {
    res.code = undefined;
    await handler({ socket: { remoteAddress: '127.0.0.1' }, headers: { host }, body: { sessionId: SID, cwd: '/p', message: 'q' } }, res);
    assert.equal(res.code, 403, host);
  }
});

test('launcher: a relay reopen still succeeds when the iTerm2 window cannot be opened; a new session does not', async () => {
  const exec = async (bin, args) => {
    if (bin === 'osascript') throw new Error('osascript -e failed: not authorised to send Apple events to iTerm');
    return bin === '/usr/bin/which' ? '/opt/homebrew/bin/tmux' : (args[0] === 'new-session' ? '80\t%9' : '');
  };
  const launcher = createSessionLauncher({ exec, tmux: { capture: async () => '❯ \n  ⏵⏵ bypass permissions on', sendKey: async () => {} },
    acceptDialogs: async () => [], sleep: async () => {} });
  const out = await launcher.launch({ cwd: '/p', request: 'q', resume: SID, windowRequired: false });
  assert.equal(out.session, '80');
  assert.match(out.windowError, /not authorised/);
  await assert.rejects(launcher.launch({ cwd: '/p', request: 'q' }), /not authorised/);
});

test('a live chat is typed into only at an empty input box: a menu or a draft waits, then fails', async () => {
  const menu = 'Which one?\n❯ 1. Approve\n  2. Reject\n\nEnter to select';
  const draft = '────────────────\n❯ half a thought\n────────────────\n  ⏵⏵ bypass permissions on';
  for (const screen of [menu, draft]) {
    const { relay, typed, launched } = relayWith({ links: [link()], panes: { '%39': `${NOW / 1000 - 60}|claude` }, screens: { '%39': screen } });
    await assert.rejects(relay.relay({ sessionId: SID, cwd: '/p', message: 'q' }), /not at an empty input box/);
    assert.equal(typed.length + launched.length, 0);
  }
  assert.ok(relayLib.atEmptyInputBox(BOX));
});

test('a conversation this relay just reopened is typed into, not reopened again, before its link is written', async () => {
  const clock = { t: NOW };
  const { relay, typed, launched } = relayWith({ links: [], panes: { '%90': `${NOW / 1000 - 1}|claude` }, clock });
  assert.equal((await relay.relay({ sessionId: SID, cwd: '/p', message: 'first' })).delivered, 'reopened');
  const second = await relay.relay({ sessionId: SID, cwd: '/p', message: 'second' });
  assert.deepEqual(second, { delivered: 'typed', session: '90', pane: '%90' });
  assert.equal(launched.length, 1);
  assert.deepEqual(typed, [{ pane: '%90', data: 'second\r' }]);
});

test('launcher: a reopen that never reaches the input box is closed, not left holding the conversation', async () => {
  const calls = [];
  const launcher = createSessionLauncher({
    exec: async (bin, args) => { calls.push([bin, ...args].join(' ')); return args[0] === 'new-session' ? '81\t%12' : ''; },
    tmux: { capture: async () => 'Resume which session? ❯ 1.', sendKey: async () => {} },
    acceptDialogs: async () => [], sleep: async () => {},
  });
  await assert.rejects(launcher.launch({ cwd: '/p', request: 'q', resume: SID, windowRequired: false }), /did not reach its input box/);
  assert.equal(calls.at(-1), 'tmux kill-session -t %12');
});

// "Open chat" on the build dashboard shows the conversation in Matrix desktop: Matrix names the
// tmux session holding it, reopening it with --resume when closed, typing nothing and opening no terminal.
test('open: a live conversation is named, not typed into; a closed one is reopened quietly', async () => {
  const live = relayWith({ links: [link()], panes: { '%39': `${NOW / 1000 - 60}|claude` } });
  assert.deepEqual(await live.relay.open({ sessionId: SID, cwd: '/p' }), { opened: 'live', session: '39', pane: '%39' });
  assert.equal(live.typed.length + live.launched.length, 0);

  const closed = relayWith({ links: [link()], panes: {} });
  assert.deepEqual(await closed.relay.open({ sessionId: SID, cwd: '/p' }), { opened: 'reopened', session: '90', pane: '%90' });
  assert.deepEqual(closed.launched, [{ cwd: '/p', resume: SID, request: '', openWindow: false }]);
  assert.equal(closed.typed.length, 0);

  await assert.rejects(closed.relay.open({ sessionId: `${SID}; reboot`, cwd: '/p' }), /not a Claude Code session id/);
  await assert.rejects(closed.relay.open({ sessionId: SID, cwd: 'relative' }), /absolute folder/);
  const gone = relayWith({ links: [], panes: {}, exists: () => false });
  await assert.rejects(gone.relay.open({ sessionId: SID, cwd: '/p' }), /no longer exists/);
});

test('launcher: a quiet reopen types nothing and opens no iTerm2 window; a new session still needs a request', async () => {
  const calls = [];
  const launcher = createSessionLauncher({
    exec: async (bin, args) => { calls.push([bin, ...args].join(' ')); return args[0] === 'new-session' ? '82\t%13' : ''; },
    tmux: { capture: async () => '❯ \n  ⏵⏵ bypass permissions on', sendKey: async () => {} },
    acceptDialogs: async () => [], sleep: async () => {},
  });
  assert.deepEqual(await launcher.launch({ cwd: '/p', request: '', resume: SID, openWindow: false }), { session: '82', pane: '%13' });
  assert.deepEqual(calls.slice(1), [`tmux send-keys -t %13 exec claude --chrome --dangerously-skip-permissions --resume ${SID} Enter`]);
  calls.length = 0;
  await assert.rejects(launcher.launch({ cwd: '/p', request: '' }), /needs a request/);
  assert.equal(calls.length, 0);
});

test('route: only this Mac may open a session; bad input is a 400', async () => {
  const app = express();
  app.use(express.json());
  relayLib.mount(app, { relay: { open: async body => { if (!body.sessionId) throw new Error('sessionId is not a Claude Code session id'); return { opened: 'live', session: '39', pane: '%39' }; } } });
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/claude-sessions/open`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const ok = await post({ sessionId: SID, cwd: '/p' });
    assert.deepEqual(await ok.json(), { ok: true, opened: 'live', session: '39', pane: '%39' });
    assert.equal((await post({})).status, 400);
  } finally { server.close(); }
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  const handlers = {};
  relayLib.mount({ post: (p, h) => { handlers[p] = h; } }, { relay: { open: async () => { throw new Error('must not run'); } } });
  await handlers['/api/claude-sessions/open']({ socket: { remoteAddress: '192.168.1.20' }, headers: { host: '127.0.0.1:7778' }, body: { sessionId: SID, cwd: '/p' } }, res);
  assert.equal(res.code, 403);
});
