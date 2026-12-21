'use strict';
// "direct:<pid>" rows must be real Claude conversations, not any process whose command line mentions claude.
const test = require('node:test');
const assert = require('node:assert/strict');
const { isClaudeCli } = require('../server/lib/direct-sessions');

test('real claude CLI processes are sessions', () => {
  assert.equal(isClaudeCli('claude --chrome --dangerously-skip-permissions'), true);
  assert.equal(isClaudeCli('/Users/x/.local/bin/claude --resume abc'), true);
});

test('tmux attach windows, node helpers and daemon spares are not sessions', () => {
  assert.equal(isClaudeCli('tmux attach -t claude-auto'), false);
  assert.equal(isClaudeCli("node -e const C=process.env.CLAUDE_CONFIG_DIR; claude"), false);
  assert.equal(isClaudeCli('claude bg-spare --bg-spare /tmp/cc-daemon-501/x/spare/y'), false);
  assert.equal(isClaudeCli('claude bg-pty-host --bg-pty-host /tmp/cc-daemon-501/x'), false);
});
