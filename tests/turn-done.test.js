'use strict';
// A finished turn flags its row only when Claude is done and will not carry on by itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const attention = require('../server/lib/attention');
const { createTurnDone, pendingWork, paneIdle } = require('../server/lib/turn-done');

const SID = '0cf98cf4-2876-4d8d-b28f-c4bc90b2d531';
const IDLE = 'done\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const BUSY = 'working\n✻ Thinking… (3s)\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on · esc to interrupt';

function setup({ screen = IDLE, records = [], crState = null, command = '2.1.335' } = {}) {
  const linksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-links-'));
  const crDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cr-'));
  fs.writeFileSync(path.join(linksDir, '77.json'), JSON.stringify({ tmuxSession: '77', paneId: '%77', sessionId: SID, transcriptPath: '/x.jsonl' }));
  if (crState) fs.writeFileSync(path.join(crDir, `${SID}.clearresume.json`), JSON.stringify({ state: crState }));
  attention.clearForSession('77');
  const td = createTurnDone({
    attention, linksDir, clearResumeStateDir: crDir, log: () => {},
    tmux: async args => (args[0] === 'display-message' ? `${command}\n` : (typeof screen === 'function' ? screen() : screen)),
    readRecords: () => records,
  });
  return td;
}
const user = (content, ts = new Date().toISOString()) => ({ type: 'user', timestamp: ts, message: { content } });
const toolUse = (name, input = {}) => ({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', name, input }] } });

test('an idle session with nothing pending is flagged as waiting', async () => {
  const td = setup();
  const t = Date.now() + 1;
  assert.equal(await td.evaluate('77', t), null);
  assert.equal(attention.pendingAttention['77'], true);
  assert.ok(attention.alertSummary('77'), 'row carries an alert');
});

test('a session that carried on (a Stop hook blocked) is not flagged', async () => {
  const td = setup({ screen: BUSY });
  assert.equal(await td.evaluate('77', Date.now() + 1), 'still working');
  assert.equal(attention.pendingAttention['77'], undefined);
});

test('a session Matrix is clearing or resuming is not flagged', async () => {
  for (const state of ['queued', 'clearing', 'cleared', 'resuming']) {
    const td = setup({ crState: state });
    assert.equal(await td.evaluate('77', Date.now() + 1), 'clear-resume in progress', state);
  }
  const done = setup({ crState: 'resumed' });
  assert.equal(await done.evaluate('77', Date.now() + 1), null, 'a finished cycle does not block');
});

test('running background work keeps the row quiet until it reports back', async () => {
  const launched = [user([{ type: 'tool_result', content: 'Command running in background with ID: b249q4gq0. Output…' }])];
  assert.match(await setup({ records: launched }).evaluate('77', Date.now() + 1), /background work running \(b249q4gq0\)/);
  const agent = [user([{ type: 'tool_result', content: [{ type: 'text', text: 'Async agent launched successfully. agentId: acfd9549af4e511d3 (internal ID)' }] }])];
  assert.match(await setup({ records: agent }).evaluate('77', Date.now() + 1), /background work running/);
  const finished = [...launched, user('<task-notification>\n<task-id>b249q4gq0</task-id>\n<tool-use-id>t</tool-use-id>\n<status>completed</status>')];
  assert.equal(await setup({ records: finished }).evaluate('77', Date.now() + 1), null);
});

test('background work older than 30 minutes no longer holds the flag back', () => {
  const old = new Date(Date.now() - 31 * 60 * 1000).toISOString();
  const recs = [user([{ type: 'tool_result', content: 'Command running in background with ID: srv1' }], old)];
  assert.deepEqual(pendingWork(recs).pending, []);
});

test('a scheduled wake-up keeps the row quiet; a stopped loop or a new prompt does not', () => {
  assert.equal(pendingWork([toolUse('ScheduleWakeup', { delaySeconds: 600 })]).wakeup, true);
  assert.equal(pendingWork([toolUse('ScheduleWakeup', { delaySeconds: 600 }), toolUse('ScheduleWakeup', { stop: true })]).wakeup, false);
  assert.equal(pendingWork([toolUse('ScheduleWakeup', { delaySeconds: 600 }), user('do something else')]).wakeup, false);
});

test('the user acting after the turn ended cancels the flag', async () => {
  const td = setup();
  const t = Date.now() - 10;
  attention.clearForSession('77');   // e.g. they typed a reply in the meantime
  assert.equal(await td.evaluate('77', t), 'user acted');
  assert.equal(attention.pendingAttention['77'], undefined);
});

test('a shell left in the pane (Claude exited, its prompt is also ❯) is not flagged', async () => {
  const td = setup({ screen: '~/Projects/x\n❯ ', command: 'zsh' });
  assert.equal(await td.evaluate('77', Date.now() + 1), 'not running Claude');
  assert.equal(attention.pendingAttention['77'], undefined);
});

test('paneIdle: idle box vs a running turn', () => {
  assert.equal(paneIdle(IDLE), true);
  assert.equal(paneIdle(BUSY), false);
  assert.equal(paneIdle('zsh: command not found'), false);
});
