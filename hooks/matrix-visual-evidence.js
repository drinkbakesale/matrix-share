#!/usr/bin/env node
// matrix-visual-evidence.js - optional Claude Code PostToolUse hook for the visual registry.
//
// When a Write/Edit/MultiEdit/NotebookEdit tool SUCCEEDS on an HTML, PDF or image file inside a
// tmux pane, this sends Matrix one typed envelope: the file path plus the exact tmux/process facts
// of the pane it ran in (socket, server PID and start time, session $id and creation time). Matrix
// re-validates all of it (live incarnation, approved scope, real content) before anything becomes
// an output. Failed tools, PreToolUse and every other event are ignored.
//
// It only observes: it prints nothing, always exits 0 and never blocks or approves anything.
// A successful `Artifact` tool call whose structured response carries a published claude.ai artifact
// link is sent the same way as a session-private external link (server/lib/visual/artifact-evidence.js
// lists the supported response shapes; nothing else is read).
// Delivery: POST with the producer token in $MATRIX_HOME/visual/producer-token; if Matrix is down
// or not paired, the envelope goes to $MATRIX_HOME/visual/spool (never the e-ink spool).
// Setup: docs/visual-registry.md, "Optional Claude hook".

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { extractArtifact } = require('../server/lib/visual/artifact-evidence');

const HOME = process.env.MATRIX_HOME || path.join(os.homedir(), '.matrix');
const VISUAL = path.join(HOME, 'visual');
const PORT = parseInt(process.env.MATRIX_PORT, 10) || 7778;
const TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const EXTENSIONS = new Set(['.html', '.htm', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 1000, maxBuffer: 64 * 1024, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (err, stdout) => resolve(err ? null : String(stdout).trim())).on('error', () => resolve(null));
  });
}

function birthOf(pid, lstart) {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(String(lstart || '').trim());
  if (!m || MONTHS[m[1]] === undefined) return null;
  return `${pid}@${Date.UTC(+m[6], MONTHS[m[1]], +m[2], +m[3], +m[4], +m[5]) / 1000}`;
}

// The exact pane facts, read from tmux and ps - not from names.
async function paneEvidence() {
  const parts = (process.env.TMUX || '').split(',');
  const pane = process.env.TMUX_PANE || '';
  if (parts.length < 2 || !parts[0] || !/^\d+$/.test(parts[1]) || !/^%\d+$/.test(pane)) return null;
  const socketPath = parts[0];
  const info = await run('tmux', ['-S', socketPath, 'display-message', '-p', '-t', pane, '#{pid}|#{session_id}|#{session_created}']);
  if (!info) return null;
  const [serverPid, sessionId, created] = info.split('|');
  if (!/^\d+$/.test(serverPid) || !/^\$\d+$/.test(sessionId) || !/^\d+$/.test(created)) return null;
  const serverBirth = birthOf(serverPid, await run('ps', ['-o', 'lstart=', '-p', serverPid]));
  if (!serverBirth) return null;
  return { socketPath, serverPid: Number(serverPid), serverBirth, sessionId, sessionCreated: Number(created), paneId: pane };
}

function sameFile(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return a === b; }
}

function succeeded(input) {
  if (input.hook_event_name !== 'PostToolUse' || !TOOLS.has(input.tool_name)) return false;
  const r = input.tool_response;
  if (r && typeof r === 'object' && (r.error || r.is_error === true || r.success === false)) return false;
  return true;
}

function spool(body) {
  const dir = path.join(VISUAL, 'spool');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${Date.now().toString().padStart(15, '0')}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const tmp = path.join(dir, `${name}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, `${name}.json`));
}

function post(body, token) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/api/visual/v1/outputs', method: 'POST', timeout: 1500,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: `Bearer ${token}` },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(0));
    req.end(data);
  });
}

// Evidence dropped when the tmux server is not the one the dispatcher named.
async function paneFor() {
  const evidence = await paneEvidence();
  if (!evidence) return null; // not inside a tmux pane: not a Matrix session
  // When the dispatcher names the instance's tmux socket, evidence from any other server is dropped.
  if (process.env.MATRIX_VISUAL_TMUX_SOCKET && !sameFile(process.env.MATRIX_VISUAL_TMUX_SOCKET, evidence.socketPath)) return null;
  return evidence;
}

async function deliver(body) {
  let token = null;
  try { token = fs.readFileSync(path.join(VISUAL, 'producer-token'), 'utf8').trim(); } catch { /* not paired: spool */ }
  const status = token ? await post(body, token) : 0;
  // 2xx applied; any other 4xx refused for good (stale session, invalid file, revoked or
  // out-of-scope token - the spool is not a way around a refusal). Offline/5xx: keep it.
  if (status >= 200 && status < 500) return;
  spool(body);
}

async function main() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  let input;
  try { input = JSON.parse(text); } catch { return; }
  if (input && input.hook_event_name === 'PostToolUse' && input.tool_name === 'Artifact') {
    const art = extractArtifact(input);
    if (!art) return;
    const evidence = await paneFor();
    if (!evidence) return;
    const id = crypto.createHash('sha256').update(`${input.session_id}|${input.tool_use_id || ''}|${art.url}`).digest('hex').slice(0, 40);
    await deliver({ evidence, event: { id: `claude-artifact-${id}`, source: 'export' }, locator: { type: 'url', url: art.url }, visibility: 'session', ...(art.title ? { title: art.title } : {}) });
    return;
  }
  if (!input || !succeeded(input)) return;
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  let file = ti.file_path || ti.notebook_path;
  if (typeof file !== 'string' || !file) return;
  if (!path.isAbsolute(file)) file = path.resolve(typeof input.cwd === 'string' ? input.cwd : process.cwd(), file);
  if (!EXTENSIONS.has(path.extname(file).toLowerCase())) return;
  const evidence = await paneFor();
  if (!evidence) return;
  const id = crypto.createHash('sha256').update(`${input.session_id}|${input.tool_use_id || ''}|${file}`).digest('hex').slice(0, 40);
  await deliver({ evidence, event: { id: `claude-${id}`, source: 'write' }, locator: { type: 'file', path: file } });
}

main().catch((err) => {
  try { fs.appendFileSync(path.join(VISUAL, 'hook-errors.log'), `${new Date().toISOString()} ${err && err.name}\n`); } catch { /* nothing else to do */ }
}).finally(() => process.exit(0));
