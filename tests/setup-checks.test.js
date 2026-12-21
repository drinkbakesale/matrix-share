'use strict';
// The onboarding checklist must never show green for something it could not verify, must give a copyable
// absolute-path command for every Mac-side fix, and must not hand the Mac's commands to a remote device.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { collect, redactForRemote, hooksWired } = require('../server/lib/setup-checks');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'setup-checks-'));
const find = (s, id) => s.checks.find(c => c.id === id);
const base = (over = {}) => ({ home: tmp(), homeDir: tmp(), port: 7778, run: async () => null, probeHttps: async () => false, chromeApp: '/nonexistent.app', ...over });

test('nothing installed: every required check is todo and the fixable ones carry an absolute, copyable command', async () => {
  const s = await collect(base());
  assert.equal(s.complete, false);
  assert.equal(find(s, 'computer.tmux').state, 'todo');
  assert.equal(find(s, 'computer.tmux').action.command, 'brew install tmux');
  assert.equal(find(s, 'phone.published').state, 'todo');
  assert.match(find(s, 'phone.published').action.command, /^'\/.*\/bin\/matrix' phone$/);
  assert.equal(find(s, 'phone.testalert').action.button, 'test-alert');
  for (const c of s.checks) if (c.action && c.action.kind === 'command') assert.doesNotMatch(c.action.command, /\.\.\.|<|>/);
});

test('unverifiable sign-in stays todo: a claude that cannot report status is not marked signed in', async () => {
  const run = async (bin, args) => (bin === 'claude' && args[0] === '--version' ? '2.1.0' : null);
  const s = await collect(base({ run }));
  assert.equal(find(s, 'provider.any').state, 'ok');
  assert.equal(find(s, 'provider.claude.signin').state, 'todo');
});

test('published requires Matrix itself on the Serve list, not just any service', async () => {
  const mk = serveJson => async (bin, args) => {
    if (args[0] === 'version') return '1.0';
    if (args[0] === 'status') return JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac.tn.ts.net.' }, CertDomains: ['mac.tn.ts.net'] });
    if (args[0] === 'serve') return serveJson;
    return null;
  };
  const other = await collect(base({ run: mk('{"Web":{"mac.tn.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8771"}}}}}') }));
  assert.equal(find(other, 'phone.tailscale').state, 'ok');
  assert.equal(find(other, 'phone.published').state, 'todo');
  const mine = await collect(base({ run: mk('{"Web":{"mac.tn.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7778"}}}}}') }));
  assert.equal(find(mine, 'phone.published').state, 'ok');
  assert.equal(find(mine, 'phone.https').state, 'ok');
  assert.equal(mine.phoneUrl, 'https://mac.tn.ts.net/');
});

test('hooks count only when the alert hook is wired to the right events and the file exists', () => {
  const notify = path.join(tmp(), 'matrix-notify'); fs.writeFileSync(notify, '#!/bin/sh\n');
  const wired = JSON.stringify({ hooks: { Notification: [{ hooks: [{ command: `"${notify}"` }] }], Stop: [{ hooks: [{ command: `"${notify}" "done"` }] }] } });
  assert.equal(hooksWired(wired, ['Notification', 'Stop']), true);
  assert.equal(hooksWired(JSON.stringify({ note: 'matrix-notify', hooks: {} }), ['Stop']), false, 'a mention is not a hook');
  assert.equal(hooksWired(wired.replaceAll(notify, '/gone/matrix-notify'), ['Stop']), false, 'a hook pointing at a missing file does not work');
  assert.equal(hooksWired('not json', ['Stop']), false);
});

test('paired devices and subscriptions turn their rows green; a confirmed test alert completes it', async () => {
  const home = tmp(); fs.writeFileSync(path.join(home, 'devices.json'), JSON.stringify([{ id: 'a' }]));
  const s = await collect(base({ home, subscriptionCount: 1, testAlert: { state: 'confirmed' } }));
  assert.equal(find(s, 'phone.paired').state, 'ok');
  assert.equal(find(s, 'phone.push').state, 'ok');
  assert.equal(find(s, 'phone.testalert').state, 'ok');
});

test('a remote device never receives the Mac commands', async () => {
  const s = redactForRemote(await collect(base()));
  for (const c of s.checks) assert.notEqual(c.action && c.action.kind, 'command');
  assert.equal(JSON.stringify(s).includes(os.homedir()), false);
});
