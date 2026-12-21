'use strict';
// The local (Matrix host) side shared by the browser hooks and CLIs: which tmux pane am I in, which
// explicitly configured Matrix instance owns this tmux server, what incarnation is this pane, which
// browser connection was explicitly paired, and how to reach the instance as a scoped producer.
//
// Nothing here guesses: an unmapped or ambiguous tmux socket, a pane that cannot be identified or a
// missing browser pairing all return null/err and the caller does nothing (hooks) or fails visibly
// (CLIs). The Matrix credential is read from the instance's producer-token file and is only ever
// sent to 127.0.0.1:<port>; it is never printed or logged.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { createSystem } = require('./probes');
const { incarnationId } = require('./identity');

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function run(file, args) {
  return new Promise(resolve => {
    execFile(file, args, { timeout: 2500, maxBuffer: 64 * 1024, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (err, stdout) => resolve(err ? null : String(stdout).trim())).on('error', () => resolve(null));
  });
}

function birthOf(pid, lstart) {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(String(lstart || '').trim());
  if (!m || MONTHS[m[1]] === undefined) return null;
  return `${pid}@${Date.UTC(+m[6], MONTHS[m[1]], +m[2], +m[3], +m[4], +m[5]) / 1000}`;
}

// The exact tmux/process facts of the pane this process runs in (the same shape the capture hook
// sends), or null. `env` defaults to process.env so tests can pass a pane explicitly.
async function paneEvidence(env = process.env) {
  const parts = String(env.TMUX || '').split(',');
  const pane = env.TMUX_PANE || '';
  if (parts.length < 2 || !parts[0] || !/^\d+$/.test(parts[1]) || !/^%\d+$/.test(pane)) return null;
  const socketPath = parts[0];
  const info = await run('tmux', ['-S', socketPath, 'display-message', '-p', '-t', pane, '#{pid}|#{session_id}|#{session_created}|#{session_name}']);
  if (!info) return null;
  const [serverPid, sessionId, created, name] = info.split('|');
  if (!/^\d+$/.test(serverPid) || !/^\$\d+$/.test(sessionId) || !/^\d+$/.test(created)) return null;
  const serverBirth = birthOf(serverPid, await run('ps', ['-o', 'lstart=', '-p', serverPid]));
  if (!serverBirth) return null;
  return { socketPath, serverPid: Number(serverPid), serverBirth, sessionId, sessionCreated: Number(created), paneId: pane, sessionName: name || '' };
}

function incarnationOf(evidence) {
  const system = createSystem({ tmuxArgs: ['-S', evidence.socketPath] });
  const socketIdentity = system.socketIdentity(evidence.socketPath);
  return incarnationId({ socketIdentity, serverPid: evidence.serverPid, serverBirth: evidence.serverBirth, sessionId: evidence.sessionId, sessionCreated: evidence.sessionCreated });
}

const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } };
function configPath(env = process.env) { return env.MATRIX_VISUAL_DISPATCH_CONFIG || path.join(os.homedir(), '.config', 'matrix-visual', 'dispatch.json'); }

// -> the single configured instance {home, port, socket} that owns this tmux socket, or null.
function mappedInstance(socketPath, env = process.env) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(configPath(env), 'utf8')); } catch { return null; }
  const list = doc && Array.isArray(doc.instances) ? doc.instances : [];
  const want = real(socketPath);
  const hits = list.filter(i => i && typeof i.socket === 'string' && typeof i.home === 'string' && Number.isInteger(i.port) && real(i.socket) === want);
  return hits.length === 1 ? hits[0] : null;
}

const configFile = home => path.join(home, 'visual', 'browser', 'config.json');
function readBrowserConfig(home) {
  try {
    const c = JSON.parse(fs.readFileSync(configFile(home), 'utf8'));
    if (c && c.enabled === true && typeof c.browserId === 'string' && /^[0-9a-f]{12}$/.test(c.browserId)) {
      return { enabled: true, browserId: c.browserId, toolPrefix: typeof c.toolPrefix === 'string' && c.toolPrefix ? c.toolPrefix : 'mcp__claude-in-chrome__' };
    }
  } catch { /* not configured */ }
  return null;
}
function writeBrowserConfig(home, cfg) {
  const file = configFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function producerToken(home) { try { return fs.readFileSync(path.join(home, 'visual', 'producer-token'), 'utf8').trim() || null; } catch { return null; } }

// POST/GET JSON to the instance's visual API on loopback. -> { status, json } ; status 0 = unreachable.
function callMatrix(inst, method, route, body, { timeoutMs = 4000 } = {}) {
  const token = producerToken(inst.home);
  if (!token) return Promise.resolve({ status: 0, json: { error: { code: 'not_paired', message: 'no producer credential for this Matrix instance' } } });
  return new Promise(resolve => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: inst.port, path: `/api/visual/v1${route}`, method, timeout: timeoutMs,
      headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; } resolve({ status: res.statusCode, json }); });
    });
    // A timeout is an unknown outcome (Matrix may have stored the request after we gave up); a refused
    // or failed connection means it never arrived. Callers treat the two differently.
    let timedOut = false;
    req.on('timeout', () => { timedOut = true; req.destroy(new Error('timeout')); });
    req.on('error', () => resolve({ status: 0, json: { error: timedOut
      ? { code: 'matrix_timeout', message: 'Matrix did not answer in time; the request may still have been applied' }
      : { code: 'matrix_unreachable', message: 'Matrix could not be reached' } } }));
    if (data) req.end(data); else req.end();
  });
}

class BindingError extends Error { constructor(code, message) { super(message); this.code = code; } }

// Resolve "where am I" for the CLIs. In a mapped tmux pane everything comes from the pane. Outside
// one, an explicit {home, port, incarnation} is required (and is validated by Matrix, which only
// accepts a live incarnation); nothing is guessed. -> { inst, cfg, incarnation, evidence|null, conversationId|null, store }
async function resolveBinding({ env = process.env, conversation = null, explicit = null, needBrowser = false } = {}) {
  const { createBrowserStore } = require('./browser-store');
  let inst; let evidence = null; let incarnation;
  if (env.TMUX && env.TMUX_PANE && !(explicit && explicit.incarnation)) {
    inst = mappedInstance(String(env.TMUX).split(',')[0], env);
    if (!inst) throw new BindingError('unknown_instance', 'this tmux server is not mapped to a Matrix instance (run matrix-visual-setup install, or pass --home/--port/--incarnation)');
    evidence = await paneEvidence(env);
    if (!evidence || real(evidence.socketPath) !== real(inst.socket)) throw new BindingError('pane_unidentified', 'this tmux pane could not be identified');
    incarnation = incarnationOf(evidence);
  } else if (explicit && explicit.home && Number.isInteger(explicit.port) && /^si_[0-9a-f]{32}$/.test(String(explicit.incarnation))) {
    inst = { home: explicit.home, port: explicit.port, socket: null };
    incarnation = explicit.incarnation;
  } else {
    throw new BindingError('no_binding', 'not inside a Matrix tmux pane: pass --home <dir> --port <n> --incarnation <si_...> (Matrix validates it) or run this from the session');
  }
  const cfg = readBrowserConfig(inst.home);
  if (needBrowser && !cfg) throw new BindingError('browser_not_configured', 'browser reuse is not enabled for this Matrix instance (matrix-visual-setup install-browser)');
  const store = createBrowserStore({ dir: path.join(inst.home, 'visual') });
  let conversationId = null;
  const regs = Object.values(store.read().registrations).filter(r => r.incarnation === incarnation && (!evidence || r.paneId === evidence.paneId));
  if (conversation) {
    const r = store.read().registrations[conversation];
    if (!r || r.incarnation !== incarnation || (evidence && r.paneId !== evidence.paneId)) throw new BindingError('conversation_not_in_pane', 'that Claude conversation is not registered in this pane (its hook has not run here: call tabs_context_mcp once with createIfEmpty:false, or start a new session after browser setup)');
    conversationId = conversation;
  } else if (regs.length === 1) conversationId = regs[0].conversationId;
  else if (regs.length > 1) throw new BindingError('ambiguous_conversation', `several Claude conversations are registered in this pane (${regs.map(r => r.conversationId).join(', ')}); pass --conversation <id>`);
  return { inst, cfg, incarnation, evidence, conversationId, store };
}

module.exports = { BindingError, resolveBinding, paneEvidence, incarnationOf, mappedInstance, readBrowserConfig, writeBrowserConfig, configFile, callMatrix, producerToken, configPath, birthOf, real };
