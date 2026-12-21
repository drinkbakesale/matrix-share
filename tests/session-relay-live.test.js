'use strict';
// relayLive (collision handoffs) types only into the conversation's own live pane, and checks
// that again after the wait for the input box, immediately before typing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRelay } = require('../server/lib/session-relay');

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const NOW = 1_800_000_000_000;
const BOX = 'x\n────────────────\n❯ \n────────────────\n';
const BUSY = 'x\n────────────────\n❯ half-typed\n────────────────\n';

function setup(onSleep) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-live-'));
  const write = sid => fs.writeFileSync(path.join(dir, '39.json'),
    JSON.stringify({ tmuxSession: '39', paneId: '%39', sessionId: sid, cwd: '/p', updatedAt: NOW }));
  write(A);
  const typed = [];
  const clock = { t: NOW, busy: true };
  const relay = createSessionRelay({
    linksDir: dir,
    tmux: async args => {
      const pane = args[args.indexOf('-t') + 1];
      if (args[0] === 'capture-pane') return clock.busy ? BUSY : BOX;
      return `${pane}|${NOW / 1000 - 60}|claude\n`;
    },
    typeInto: async (pane, data) => typed.push({ pane, data }),
    launcher: { launch: async () => { throw new Error('must not reopen'); } },
    exists: () => true, now: () => clock.t,
    sleep: async ms => { clock.t += ms; onSleep({ write, clock }); },
    readyWaitMs: 5000,
  });
  return { relay, typed };
}

test('relayLive types into the live pane when nothing changed during the wait', async () => {
  const { relay, typed } = setup(({ clock }) => { clock.busy = false; });
  const out = await relay.relayLive({ sessionId: A, cwd: '/p', message: 'note' });
  assert.equal(out.delivered, 'typed');
  assert.deepEqual(typed, [{ pane: '%39', data: 'note\r' }]);
});

test('relayLive types nothing when the pane is given to another conversation during the wait', async () => {
  const { relay, typed } = setup(({ write, clock }) => { write(B); clock.busy = false; });
  await assert.rejects(relay.relayLive({ sessionId: A, cwd: '/p', message: 'note' }), /nothing was typed/);
  assert.equal(typed.length, 0);
});
