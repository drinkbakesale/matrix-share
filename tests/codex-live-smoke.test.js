'use strict';
// Opt-in only: creates a durable, harmless Codex bootstrap thread through the logged-in local
// CLI. It is intentionally excluded from ordinary CI.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { startThread } = require('../server/lib/codex-app-server');
const { createCodexSessionLauncher } = require('../server/lib/codex-session-launcher');

function run(bin, args, timeout = 120000) {
  return new Promise((resolve, reject) => execFile(bin, args, { shell: false, timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${bin} failed: ${String(stderr || err.message).trim()}`));
    else resolve(String(stdout || ''));
  }));
}

async function waitForReply(session, marker, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let lastScreen = '';
  while (Date.now() < deadline) {
    const screen = await run('tmux', ['capture-pane', '-p', '-t', session], 10000);
    lastScreen = screen;
    if ((screen.match(new RegExp(marker, 'g')) || []).length >= 2) return screen;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error(`Codex did not display queued reply ${marker}; screen: ${lastScreen.slice(-2000)}`);
}

test('Codex bootstrap resumes and accepts two queued Terra turns', { skip: process.env.MATRIX_CODEX_LIVE_SMOKE === '1' ? false : 'set MATRIX_CODEX_LIVE_SMOKE=1', timeout: 300000 }, async () => {
  const result = await startThread({ cwd: process.cwd(), model: 'gpt-5.6-terra', timeoutMs: 120000 });
  assert.match(result.threadId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(result.model, 'gpt-5.6-terra');
  const launched = await createCodexSessionLauncher().launch({
    cwd: process.cwd(), threadId: result.threadId, request: null, model: result.model,
    project: 'matrix-live-smoke', lane: 'smoke',
  });
  try {
    await run('codex', ['queue', '--thread', result.threadId, '--message', 'Reply exactly MATRIX_QUEUE_ONE. Do not run tools or edit files.']);
    if (process.env.MATRIX_CODEX_DIAGNOSTIC === '1') {
      await new Promise(resolve => setTimeout(resolve, 3000));
      const screen = await run('tmux', ['capture-pane', '-p', '-t', launched.session], 10000);
      throw new Error(`diagnostic thread ${result.threadId}; screen: ${screen.slice(-4000)}`);
    }
    await waitForReply(launched.session, 'MATRIX_QUEUE_ONE');
    await run('codex', ['queue', '--thread', result.threadId, '--message', 'Reply exactly MATRIX_QUEUE_TWO. Do not run tools or edit files.']);
    await waitForReply(launched.session, 'MATRIX_QUEUE_TWO');
  } finally {
    await run('tmux', ['kill-session', '-t', launched.session], 10000).catch(() => {});
  }
});
