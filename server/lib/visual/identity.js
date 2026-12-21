'use strict';
// Live identity snapshots and canonical project roots.
//
// A session incarnation is an opaque hash of: canonical tmux socket identity, tmux server PID,
// that PID's start time, the tmux `$id` and `session_created`. Renaming a session keeps it; a
// recreated session, a restarted server (even reusing the PID or socket path) or a replaced
// socket produces a different incarnation, so nothing private carries over.
//
// A project is a registered root resolved through realpath and matched on directory boundaries,
// most specific root first. Labels, git metadata and the home directory are never project keys.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ProbeError } = require('./probes');

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function incarnationId({ socketIdentity, serverPid, serverBirth, sessionId, sessionCreated }) {
  return 'si_' + sha(`v1|${socketIdentity}|${serverPid}|${serverBirth}|${sessionId}|${sessionCreated}`).slice(0, 32);
}

// One coherent snapshot of every live session. Throws ProbeError when any fact is missing or
// uncertain: a partial answer must never look like "these are all the sessions".
async function takeSnapshot(system, { now = Date.now } = {}) {
  const [sessions, panes, table] = await Promise.all([system.tmuxSessions(), system.tmuxPanes(), system.processTable()]);
  const out = [];
  const servers = new Map();
  for (const s of sessions) {
    const key = `${s.socketPath}|${s.serverPid}`;
    if (!servers.has(key)) {
      const proc = table.get(s.serverPid);
      if (!proc) throw new ProbeError('probe_uncertain_birth', 'tmux server start time is unknown');
      servers.set(key, { socketIdentity: system.socketIdentity(s.socketPath), serverPid: s.serverPid, serverBirth: proc.birth });
    }
    const server = servers.get(key);
    const own = panes.filter(p => p.sessionId === s.sessionId).map(p => {
      const proc = table.get(p.panePid);
      return { paneId: p.paneId, windowId: p.windowId, pid: p.panePid, birth: proc ? proc.birth : null,
        cwd: p.cwd, active: p.windowActive && p.paneActive };
    });
    const main = own.find(p => p.active) || own[0] || null;
    out.push({
      incarnation: incarnationId({ ...server, sessionId: s.sessionId, sessionCreated: s.sessionCreated }),
      name: s.name, sessionId: s.sessionId, sessionCreated: s.sessionCreated,
      server, panes: own, cwd: main ? main.cwd : null,
    });
  }
  return { at: now(), sessions: out, table };
}

// Registered roots -> realpaths. `roots()` returns configured paths (projects.conf and
// project-paths.conf in production). The home directory, filesystem root and anything missing
// are dropped; symlink aliases collapse onto one realpath.
function createRootRegistry({ roots, home = os.homedir(), realpath = fs.realpathSync.native || fs.realpathSync } = {}) {
  let homeReal = home;
  try { homeReal = realpath(home); } catch { /* keep as given */ }
  function canonicalRoots() {
    const set = new Set();
    let list = [];
    try { list = roots() || []; } catch { list = []; }
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw) continue;
      let real;
      try { real = realpath(raw); } catch { continue; }
      try { if (!fs.statSync(real).isDirectory()) continue; } catch { continue; }
      if (real === '/' || real === homeReal || homeReal.startsWith(real + path.sep)) continue;
      set.add(real);
    }
    return [...set].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  }
  return {
    canonicalRoots,
    // -> realpath of the most specific registered root containing `cwd`, or null.
    resolve(cwd) {
      if (typeof cwd !== 'string' || !cwd) return null;
      let real;
      try { real = realpath(cwd); } catch { return null; }
      for (const root of canonicalRoots()) {
        if (real === root || real.startsWith(root + path.sep)) return root;
      }
      return null;
    },
    contains(root, file) {
      return file === root || file.startsWith(root + path.sep);
    },
  };
}

// Production root source: the same configuration files the rest of Matrix reads.
function configuredRoots() {
  const { readProjects, buildPathRegistry } = require('../projects');
  const paths = new Set();
  for (const p of readProjects()) if (p.path) paths.add(p.path);
  for (const e of buildPathRegistry()) if (e.prefix) paths.add(e.prefix);
  return [...paths];
}

module.exports = { incarnationId, takeSnapshot, createRootRegistry, configuredRoots, sha };
