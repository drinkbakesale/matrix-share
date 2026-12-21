'use strict';
// Closing a session from the sidebar: only a live session can be closed, its name reaches tmux
// as an exact-match target (never through a shell), and a tmux failure is reported, not hidden.
const test = require('node:test');
const assert = require('node:assert/strict');
const { closeSession } = require('../server/lib/project-routes');

const live = names => async () => names.map(name => ({ name }));

test('a live session is closed with an exact-match tmux target', async () => {
  const calls = [];
  const r = await closeSession('ruth-inbox', { list: live(['ruth-inbox', '3']), run: async a => { calls.push(a); } });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, [['kill-session', '-t', '=ruth-inbox']]);
});

test('a name that is not a live session is refused and nothing is killed', async () => {
  const calls = [];
  const r = await closeSession("x'; rm -rf ~; '", { list: live(['3']), run: async a => { calls.push(a); } });
  assert.equal(r.status, 404);
  assert.deepEqual(calls, []);
});

test('a prefix of a live session name does not close it', async () => {
  const calls = [];
  const r = await closeSession('ruth', { list: live(['ruth-inbox']), run: async a => { calls.push(a); } });
  assert.equal(r.status, 404);
  assert.deepEqual(calls, []);
});

test('a tmux failure is returned as an error', async () => {
  const r = await closeSession('3', { list: live(['3']), run: async () => { throw Object.assign(new Error('exit 1'), { stderr: "can't find session" }); } });
  assert.equal(r.status, 500);
  assert.match(r.body.error, /can't find session/);
});
