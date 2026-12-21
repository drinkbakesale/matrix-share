'use strict';
// Project discovery reads its folders synchronously on the server's only thread.
// ~/Documents can hang in open() (iCloud / privacy prompt), which froze the server.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { searchDirs } = require('../server/lib/matrix-config');

test('project discovery never scans ~/Documents', () => {
  const dirs = searchDirs();
  assert.ok(dirs.length > 0);
  assert.ok(!dirs.includes(path.join(os.homedir(), 'Documents')), dirs.join(', '));
});
