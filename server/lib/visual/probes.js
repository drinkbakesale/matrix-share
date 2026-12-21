'use strict';
// Bounded, shell-free OS probes for the visual registry (macOS is the production host).
//
// Every probe is a fixed executable with array argv, `shell: false`, a two-second timeout and a
// bounded stdout. A failed or timed-out probe throws a typed ProbeError; it is never flattened
// into "no sessions" or "no listeners", because an empty answer would read as healthy absence.
//
// The facts collected here are the only authority for identity:
//   tmux server  = canonical socket (realpath + dev/inode) + server PID + that PID's start time
//   session      = server identity + tmux `$id` + `session_created`
//   pane         = tmux `%id` + pane PID + that PID's start time
//   listener     = a TCP LISTEN socket owned by an exact PID whose start time is known
// Display names are carried for lookup and display only.

const fs = require('fs');
const { execFile } = require('child_process');

const TIMEOUT_MS = 2000;
// tmux's answer when no server exists at all. A socket that exists but refuses (permissions, a
// non-socket file, a wedged server) is a failure, not an empty session list.
const NO_SERVER = /no server running|error connecting to [^\n]*\(No such file or directory\)/i;
const MAX_BUFFER = 4 * 1024 * 1024;

class ProbeError extends Error {
  constructor(code, message) { super(message); this.name = 'ProbeError'; this.code = code; }
}

// run(file, args) -> stdout string. `allowExit1` treats exit status 1 with empty stderr as "no
// rows" (lsof's convention when nothing matches), never any other failure.
function createRunner({ execFileImpl = execFile, timeoutMs = TIMEOUT_MS, maxBuffer = MAX_BUFFER } = {}) {
  const bound = Math.min(timeoutMs, TIMEOUT_MS);
  return function run(file, args, { allowExit1 = false, env } = {}) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      execFileImpl(file, args, {
        timeout: bound, maxBuffer, encoding: 'utf8', windowsHide: true, shell: false,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC', ...(env || {}) },
      }, (err, stdout, stderr) => {
        if (err) {
          if (err.killed || err.signal || Date.now() - started >= bound) {
            return reject(new ProbeError('probe_timeout', `${file} timed out after ${bound}ms`));
          }
          if (err.code === 'ENOENT') return reject(new ProbeError('probe_missing', `${file} is not installed`));
          // lsof exits 1 when any listed PID has no match (or has exited) yet still prints the
          // matches it found; keep them.
          if (allowExit1 && err.code === 1) return resolve(String(stdout || ''));
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new ProbeError('probe_overflow', `${file} output exceeded its bound`));
          const failure = new ProbeError('probe_failed', `${file} failed`);
          // Kept off the message so it is never logged; used only to classify tmux's answer.
          Object.defineProperty(failure, 'stderr', { value: String(stderr || '').slice(0, 512), enumerable: false });
          return reject(failure);
        }
        resolve(String(stdout || ''));
      }).on('error', () => { /* reported through the callback */ });
    });
  };
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

// `ps -o lstart=` under LC_ALL=C TZ=UTC: "Fri Oct 23 17:11:52 2026". -> epoch seconds or null.
function parseLstart(text) {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(String(text).trim());
  if (!m || MONTHS[m[1]] === undefined) return null;
  return Date.UTC(+m[6], MONTHS[m[1]], +m[2], +m[3], +m[4], +m[5]) / 1000;
}

// -> Map(pid -> { pid, ppid, birth }) where birth is "pid@epochSeconds".
function parseProcessTable(raw) {
  const table = new Map();
  for (const line of String(raw).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const start = parseLstart(m[3]);
    if (start === null) continue;
    const pid = Number(m[1]);
    table.set(pid, { pid, ppid: Number(m[2]), start, birth: `${pid}@${start}` });
  }
  return table;
}

const SESSION_FORMAT = '#{socket_path}|#{pid}|#{session_id}|#{session_created}|#{session_name}';
const PANE_FORMAT = '#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{window_active}|#{pane_active}|#{pane_current_path}';

function splitFixed(line, n) {
  const out = [];
  let rest = line;
  for (let i = 0; i < n; i += 1) {
    const at = rest.indexOf('|');
    if (at === -1) return null;
    out.push(rest.slice(0, at));
    rest = rest.slice(at + 1);
  }
  out.push(rest);
  return out;
}

function parseSessions(raw) {
  const rows = [];
  for (const line of String(raw).split('\n')) {
    if (!line) continue;
    const p = splitFixed(line, 4);
    if (!p || !/^\$\d+$/.test(p[2]) || !/^\d+$/.test(p[1]) || !/^\d+$/.test(p[3])) {
      throw new ProbeError('probe_unparseable', 'tmux session listing was not understood');
    }
    rows.push({ socketPath: p[0], serverPid: Number(p[1]), sessionId: p[2], sessionCreated: Number(p[3]), name: p[4] });
  }
  return rows;
}

function parsePanes(raw) {
  const rows = [];
  for (const line of String(raw).split('\n')) {
    if (!line) continue;
    const p = splitFixed(line, 6);
    if (!p || !/^\$\d+$/.test(p[0]) || !/^%\d+$/.test(p[2]) || !/^\d+$/.test(p[3])) {
      throw new ProbeError('probe_unparseable', 'tmux pane listing was not understood');
    }
    rows.push({ sessionId: p[0], windowId: p[1], paneId: p[2], panePid: Number(p[3]),
      windowActive: p[4] === '1', paneActive: p[5] === '1', cwd: p[6] });
  }
  return rows;
}

// lsof -F p/c/t/n output -> [{ pid, command, address, port }] for loopback or wildcard listeners. The address
// keeps its family: '127.0.0.1', '::1', 'any4' (IPv4 wildcard), 'any6' (IPv6 wildcard) or 'any'
// (family unknown, e.g. a 'localhost' name or a wildcard with no type line).
function parseListeners(raw) {
  const out = [];
  let pid = null;
  let command = null;
  let family = null;
  for (const line of String(raw).split('\n')) {
    if (line.startsWith('p')) { pid = Number(line.slice(1)) || null; family = null; command = null; continue; }
    if (line.startsWith('c')) { command = line.slice(1); continue; }
    if (line.startsWith('f')) { family = null; continue; }
    if (line.startsWith('t')) { family = line === 'tIPv4' ? 4 : (line === 'tIPv6' ? 6 : null); continue; }
    if (!line.startsWith('n') || pid === null) continue;
    const m = /^n(\*|127\.0\.0\.1|\[::1\]|\[::\]|0\.0\.0\.0|localhost):(\d{1,5})$/.exec(line);
    if (!m) continue;
    const port = Number(m[2]);
    if (port < 1 || port > 65535) continue;
    let address = 'any';
    if (m[1] === '127.0.0.1') address = '127.0.0.1';
    else if (m[1] === '[::1]') address = '::1';
    else if (m[1] === '0.0.0.0') address = 'any4';
    else if (m[1] === '[::]') address = 'any6';
    else if (m[1] === '*') address = family === 4 ? 'any4' : (family === 6 ? 'any6' : 'any');
    out.push({ pid, command, address, port });
  }
  return out;
}

// True only when a listener certainly accepts connections on the exact loopback `address`.
// A wildcard covers the loopback of its own family; an IPv6 wildcard may or may not be dual-stack,
// and a family-less listener is ambiguous, so neither is taken as proof for another address.
function servesAddress(listener, address) {
  if (!listener || (address !== '127.0.0.1' && address !== '::1')) return false;
  if (listener.address === address) return true;
  if (listener.address === 'any4') return address === '127.0.0.1';
  if (listener.address === 'any6') return address === '::1';
  return false;
}

// The one loopback address a discovered listener can be recorded under, or null when uncertain.
function loopbackOf(listener) {
  if (listener.address === '127.0.0.1' || listener.address === 'any4') return '127.0.0.1';
  if (listener.address === '::1' || listener.address === 'any6') return '::1';
  return null;
}

// System facade. `tmuxArgs` selects the tmux server (e.g. ['-S', socket]); production uses the
// default server, the one Matrix sessions run on. Tests replace individual methods only to
// inject OS failures, timeouts or birth mismatches.
function createSystem({ run = createRunner(), tmuxBinary = 'tmux', tmuxArgs = [], statImpl = fs.statSync, realpathImpl = fs.realpathSync } = {}) {
  return {
    async tmuxSessions() {
      try {
        return parseSessions(await run(tmuxBinary, [...tmuxArgs, 'list-sessions', '-F', SESSION_FORMAT]));
      } catch (e) {
        // "no server running" is the one failure that genuinely means zero sessions; never start
        // a server to find out.
        if (e.code === 'probe_failed' && NO_SERVER.test(e.stderr || '')) return [];
        throw e;
      }
    },
    async tmuxPanes() {
      try {
        return parsePanes(await run(tmuxBinary, [...tmuxArgs, 'list-panes', '-a', '-F', PANE_FORMAT]));
      } catch (e) {
        if (e.code === 'probe_failed' && NO_SERVER.test(e.stderr || '')) return [];
        throw e;
      }
    },
    async processTable() {
      const table = parseProcessTable(await run('ps', ['-axo', 'pid=,ppid=,lstart=']));
      if (table.size === 0) throw new ProbeError('probe_unparseable', 'process table was empty');
      return table;
    },
    async listeners(pids) {
      const list = [...new Set(pids)].filter(p => Number.isInteger(p) && p > 0);
      if (list.length === 0) return [];
      const out = [];
      for (let i = 0; i < list.length; i += 200) {
        const chunk = list.slice(i, i + 200).join(',');
        out.push(...parseListeners(await run('lsof', ['-nP', '-a', '-p', chunk, '-iTCP', '-sTCP:LISTEN', '-Fpctn'], { allowExit1: true })));
      }
      return out;
    },
    // Who listens on one exact, already-known port (never a range).
    async listenersOnPort(port) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
      return parseListeners(await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpctn'], { allowExit1: true }))
        .filter(l => l.port === port);
    },
    socketIdentity(socketPath) {
      try {
        const real = realpathImpl(socketPath);
        const st = statImpl(real);
        return `${st.dev}:${st.ino}:${real}`;
      } catch {
        throw new ProbeError('probe_failed', 'tmux socket could not be identified');
      }
    },
  };
}

function descendantsOf(table, rootPids) {
  const children = new Map();
  for (const p of table.values()) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const seen = new Set();
  const stack = [...rootPids];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const c of children.get(pid) || []) stack.push(c);
  }
  return seen;
}

// True when `pid` (with exactly `birth`) descends from one of `paneRoots` [{pid, birth}], every
// link still present in the same table and every root's birth matching.
function verifiedAncestry(table, pid, birth, paneRoots) {
  const proc = table.get(pid);
  if (!proc || proc.birth !== birth) return false;
  const roots = new Map(paneRoots.map(r => [r.pid, r.birth]));
  let cur = proc;
  for (let hops = 0; cur && hops < 256; hops += 1) {
    if (roots.has(cur.pid)) return roots.get(cur.pid) === cur.birth;
    if (cur.ppid <= 1) return false;
    const parent = table.get(cur.ppid);
    if (!parent || parent.start > cur.start) return false; // a reused parent PID cannot be an ancestor
    cur = parent;
  }
  return false;
}

module.exports = {
  ProbeError, createRunner, createSystem, parseLstart, parseProcessTable, parseSessions, parsePanes,
  parseListeners, servesAddress, loopbackOf, descendantsOf, verifiedAncestry, TIMEOUT_MS, SESSION_FORMAT, PANE_FORMAT,
};
