'use strict';
// Starts a new Claude Code session for "Start a new session": a tmux session in the chosen
// folder running `claude --dangerously-skip-permissions`, start-up dialogs answered, the
// user's request typed in, and an iTerm2 window attached to it. Shell-free throughout;
// every step that does not happen is an error.

const { execFile } = require('child_process');
const { acceptStartupDialogs, isReady, tmuxRunner } = require('./trust-prompt');
const { typeParts: typePartsImpl } = require('./type-parts');
const providers = require('./providers');

const wait = ms => new Promise(r => setTimeout(r, ms));

// True when Claude's input box still holds typed text (not the empty box or the fresh
// `❯ Try "…"` placeholder): the request was typed but its Enter did not submit it.
function hasUnsentDraft(screen) {
  const lines = String(screen).split('\n').map(l => l.replace(/\s+$/, ''));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^\s*❯/.test(lines[i])) {
      const rest = lines[i].replace(/^\s*❯\s*/, '');
      return Boolean(rest) && !/^Try ".*"$/.test(rest);
    }
  }
  return false;
}

// A long request reaches Claude as a paste ("[Pasted text #1 +N lines]") and an Enter that
// follows it within ~150 ms is swallowed (seen live 2026-12-03, session 123). Confirm the box
// emptied; press Enter again if it did not.
async function confirmSubmitted(pane, { tmux, exec, sleep }) {
  for (let i = 0; i < 4; i += 1) {
    await sleep(1500);
    if (!hasUnsentDraft(await tmux.capture(pane))) return;
    await exec('tmux', ['send-keys', '-t', pane, 'Enter']);
  }
  // Claude is running and the text is in its box, so this is a note, not a failed launch (L-002).
  console.error(`[session-launcher] request still unsent in ${pane} after retrying Enter`);
}

function run(bin, args, execFileImpl = execFile) {
  return new Promise((resolve, reject) => {
    execFileImpl(bin, args, { timeout: 10000, maxBuffer: 1024 * 1024, shell: false }, (err, stdout) => {
      if (err) reject(new Error(`${bin} ${args[0]} failed: ${err.message.split('\n')[0]}`)); else resolve(String(stdout || ''));
    });
  });
}

// The new iTerm2 window RUNS the attach in place of the profile's own start-up command
// (this Mac's default profile starts `tmux new-session`, and an attach typed inside that
// tmux is refused as nested). The session name is the number tmux assigned, checked before
// this is built, and the tmux path comes from `which`, so nothing else reaches the command.
const ITERM_SCRIPT = (tmuxBin, name) => [
  'tell application "iTerm"',
  '  activate',
  `  create window with default profile command "${tmuxBin} attach -t ${name}"`,
  'end tell',
].join('\n');

function createSessionLauncher({ exec = run, tmux = tmuxRunner(), acceptDialogs = acceptStartupDialogs, sleep = wait, typeParts = typePartsImpl } = {}) {
  return {
    // resume: a Claude Code session id to reopen that conversation instead of starting a new one.
    // windowRequired false: the iTerm2 window is a convenience (the session is in Matrix either
    // way), so failing to open it is reported in the result instead of failing the launch.
    // openWindow false: no iTerm2 window at all (the conversation is opened to be shown in Matrix).
    // A resume may carry no request: the conversation is reopened and left at its input box.
    async launch({ cwd, request, parts = null, resume = null, windowRequired = true, openWindow = true }) {
      if (resume !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(resume)) {
        throw new Error('resume is not a Claude Code session id');
      }
      if (!resume && !parts && !request) throw new Error('a new session needs a request');
      const [name, pane] = (await exec('tmux', ['new-session', '-d', '-P', '-F', '#{session_name}\t#{pane_id}', '-c', cwd])).trim().split('\t');
      if (!/^\d+$/.test(name || '') || !/^%\d+$/.test(pane || '')) throw new Error(`tmux returned an unexpected session "${name}" / pane "${pane}"`);
      const start = ['exec claude', ...providers.claudeFlags(), '--dangerously-skip-permissions'].join(' ') + (resume ? ` --resume ${resume}` : '');
      try {
        await exec('tmux', ['send-keys', '-t', pane, start, 'Enter']);
        await acceptDialogs(pane, { tmux, timeoutMs: 30000 });
        if (!isReady(await tmux.capture(pane))) throw new Error(`Claude in session ${name} did not reach its input box in bypass mode`);
        if (parts) {
          await typeParts(pane, parts);
        } else if (request) {
          // Text and its Enter go as separate writes: one burst loses long messages.
          await exec('tmux', ['send-keys', '-t', pane, '-l', request]);
          await sleep(150);
          await exec('tmux', ['send-keys', '-t', pane, 'Enter']);
        }
        if (parts || request) await confirmSubmitted(pane, { tmux, exec, sleep });
      } catch (err) {
        // A reopened conversation stuck before its input box would hold the conversation and, once
        // its hook writes a link, take the next relay's keys: close it.
        if (resume) await exec('tmux', ['kill-session', '-t', pane]).catch(() => {});
        throw err;
      }
      if (!openWindow) return { session: name, pane };
      try {
        const tmuxBin = (await exec('/usr/bin/which', ['tmux'])).trim();
        if (!/^\/[\w./-]+$/.test(tmuxBin)) throw new Error(`could not find tmux for iTerm2 (got "${tmuxBin}")`);
        await exec('osascript', ['-e', ITERM_SCRIPT(tmuxBin, name)]);
      } catch (err) {
        if (windowRequired) throw err;
        return { session: name, pane, windowError: err.message };
      }
      return { session: name, pane };
    },
  };
}

module.exports = { createSessionLauncher, ITERM_SCRIPT };
