'use strict';
// Launch an already-created Codex thread in tmux.  tmux receives an argv vector, so the request
// is never pasted into a shell; Codex receives it as the positional prompt to `resume`.

const { execFile } = require('child_process');

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TMUX_SESSION = /^\d+$/;
const PANE_ID = /^%\d+$/;
const BROWSER_OWNER_LANE = 'ruth-browser-owner';

function run(bin, args, execFileImpl = execFile) {
  return new Promise((resolve, reject) => execFileImpl(bin, args,
    { timeout: 10000, maxBuffer: 1024 * 1024, shell: false }, (err, stdout) => {
      if (err) reject(new Error(`${bin} ${args[0]} failed: ${err.message.split('\n')[0]}`));
      else resolve(String(stdout || ''));
    }));
}

function optionValue(value, field) {
  // The prompt is passed as an argv element, so newlines and tabs are data, not shell syntax.
  if (typeof value !== 'string' || !value || value.includes('\u0000')) throw new Error(`${field} is invalid`);
  return value;
}

function createCodexSessionLauncher({ exec = run } = {}) {
  return {
    async launch({ cwd, threadId, request, model, project, lane = 'coordinator' }) {
      if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\u0000-\u001f]/.test(cwd)) throw new Error('cwd must be an absolute folder');
      if (!THREAD_ID.test(threadId || '')) throw new Error('threadId is not a Codex thread id');
      if (request !== null && request !== undefined) optionValue(request, 'request');
      optionValue(model, 'model'); optionValue(project, 'project'); optionValue(lane, 'lane');
      // The persistent Ruth profile permits one Playwright MCP owner.  Disable it
      // in the shared config and enable it only for that explicitly named lane.
      const command = ['codex', '-c', 'check_for_update_on_startup=false'];
      if (lane === BROWSER_OWNER_LANE) command.push('-c', 'mcp_servers.playwright-ruth.enabled=true');
      command.push('--enable', 'multi_agent', 'resume', '--include-non-interactive', '--approve-for-me', '-m', model, threadId);
      if (request) command.push(request);
      const out = await exec('tmux', ['new-session', '-d', '-P', '-F', '#{session_name}\t#{pane_id}', '-c', cwd,
        ...command]);
      const [session, pane] = out.trim().split('\t');
      if (!TMUX_SESSION.test(session || '') || !PANE_ID.test(pane || '')) throw new Error('tmux returned an unexpected Codex session');
      try {
        await Promise.all([
          exec('tmux', ['set-option', '-t', session, '@matrix_provider', 'codex']),
          exec('tmux', ['set-option', '-t', session, '@matrix_model', model]),
          exec('tmux', ['set-option', '-t', session, '@matrix_project', project]),
          exec('tmux', ['set-option', '-t', session, '@matrix_thread', threadId]),
          exec('tmux', ['set-option', '-t', session, '@matrix_lane', lane]),
        ]);
      } catch (err) {
        await exec('tmux', ['kill-session', '-t', session]).catch(() => {});
        throw err;
      }
      return { session, pane, threadId };
    },
  };
}

module.exports = { createCodexSessionLauncher, THREAD_ID, BROWSER_OWNER_LANE };
