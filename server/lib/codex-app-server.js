'use strict';

// Codex's normal CLI owns durable thread persistence.  Bootstrap a harmless,
// completed turn through `exec --json` and retain the provider UUID it emits.
// Matrix binds and resumes that UUID before it queues the caller's real task.
const { spawn } = require('child_process');

const START_TIMEOUT_MS = 120000;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;
const BOOTSTRAP_REQUEST = 'Reply exactly MATRIX_SESSION_READY. Do not run tools or edit files.';

function capped(text, max = 4000) {
  return String(text || '').slice(-max);
}

function findThread(event) {
  if (!event || event.type !== 'thread.started') return null;
  const threadId = event.thread_id || event.threadId || (event.thread && event.thread.id);
  if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) return null;
  return {
    threadId,
    model: typeof event.model === 'string'
      ? event.model
      : (event.thread && typeof event.thread.model === 'string' ? event.thread.model : null),
  };
}

function startThread({ cwd, model, spawnImpl = spawn, timeoutMs = START_TIMEOUT_MS } = {}) {
  if (typeof cwd !== 'string' || !cwd) return Promise.reject(new Error('Codex bootstrap requires cwd'));
  if (typeof model !== 'string' || !model) return Promise.reject(new Error('Codex bootstrap requires model'));

  return new Promise((resolve, reject) => {
    const args = [
      'exec', '--json', '-c', 'check_for_update_on_startup=false', '--enable', 'multi_agent', '--approve-for-me',
      '--skip-git-repo-check', '-m', model, '-C', cwd, BOOTSTRAP_REQUEST,
    ];
    const child = spawnImpl('codex', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let thread = null;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err && child && !child.killed) {
        try { child.kill(); } catch {}
      }
      err ? reject(err) : resolve(value);
    };
    const inspect = line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      const found = findThread(event);
      if (found && !thread) thread = found;
    };
    const receive = chunk => {
      stdout += String(chunk);
      let newline;
      while ((newline = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        if (line) inspect(line);
      }
    };
    const timer = setTimeout(() => finish(new Error(`Codex bootstrap timed out after ${timeoutMs}ms`)), timeoutMs);
    child.stdout.on('data', receive);
    child.stderr.on('data', chunk => { stderr = capped(stderr + String(chunk)); });
    child.once('error', err => finish(new Error(`could not start Codex bootstrap: ${err.message}`)));
    child.once('close', code => {
      if (stdout.trim()) inspect(stdout.trim());
      if (code !== 0) return finish(new Error(`Codex bootstrap failed (${code}): ${capped(stderr) || 'no stderr'}`));
      if (!thread) return finish(new Error(`Codex bootstrap completed without a thread.started UUID: ${capped(stderr) || 'no stderr'}`));
      if (thread.model && thread.model !== model) {
        return finish(new Error(`Codex bootstrap selected ${thread.model} instead of requested ${model}`));
      }
      finish(null, { threadId: thread.threadId, model, cwd });
    });
  });
}

module.exports = { startThread, START_TIMEOUT_MS, BOOTSTRAP_REQUEST };
