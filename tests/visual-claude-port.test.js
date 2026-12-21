'use strict';
// Claude Code listens on a random loopback port of its own. Once listener discovery worked, that
// port became a blank "localhost:<port>" app tab in every session's focus window. The listener
// probe now records each listener's command, and the collector skips (and removes) Claude's own.
// The lsof outputs below were recorded live on 2026-11-18.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseListeners } = require('../server/lib/visual/probes');

const CLAUDE = 'p19636\nc2.1.327\nf20\ntIPv4\nn127.0.0.1:57510\n';
const APP = 'p3102\ncpython3.11\nf3\ntIPv4\nn127.0.0.1:8771\n';

test('the listener probe keeps each listener\'s command name', () => {
  assert.deepEqual(parseListeners(CLAUDE + APP), [
    { pid: 19636, command: '2.1.327', address: '127.0.0.1', port: 57510 },
    { pid: 3102, command: 'python3.11', address: '127.0.0.1', port: 8771 },
  ]);
});

test('the probe asks lsof for the command field', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'lib', 'visual', 'probes.js'), 'utf8');
  assert.equal((src.match(/'-Fpctn'/g) || []).length, 2);
  assert.equal(src.includes("'-Fptn'"), false);
});

test('the collector never treats Claude\'s own port as an app, and removes ones it registered', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'lib', 'visual', 'collector.js'), 'utf8');
  const rule = /const isClaudeCli = command => (.+);/.exec(src);
  assert.ok(rule, 'isClaudeCli rule present');
  const isClaudeCli = eval(`(command => ${rule[1]})`); // the exact rule the collector uses
  assert.equal(isClaudeCli('2.1.327'), true);
  assert.equal(isClaudeCli('claude'), true);
  assert.equal(isClaudeCli('python3.11'), false);
  assert.equal(isClaudeCli('node'), false);
  assert.match(src, /excluded\.includes\(l\.port\) \|\| isClaudeCli\(l\.command\)/);
  assert.match(src, /isClaudeCli\(l\.command\)\)\) \{\s*records\.forget\(draft, o, t\)/);
});
