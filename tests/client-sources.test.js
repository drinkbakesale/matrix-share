'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scriptsFor, scriptsFromHtml } = require('./client-sources');

test('the delivered mobile page loads each dependency once in browser order', () => {
  assert.deepEqual(scriptsFor('index.html'), [
    'pair-watch.js', 'matrix-transcript.js', 'matrix-chat.js', 'matrix-provider.js', 'matrix-copy.js', 'matrix-brief.js',
    'app-notifications.js', 'app-panels.js', 'matrix-files.js', 'matrix-tasks.js',
    'matrix-session-tasks.js', 'matrix-collisions.js', 'app.js', 'build-inbox-entry.js',
  ]);
});

test('source loading follows HTML raw-text parsing, not a script-tag regex', () => {
  const malformed = '<script src="first.js"><script src="second.js"></script>';
  assert.deepEqual(scriptsFromHtml(malformed), ['first.js']);
});
