'use strict';
// Discover Claude Code sessions running outside tmux (direct iTerm windows).
// These appear as rows in the Matrix sidebar but lack tmux pane streaming.

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { resolveProjectIdentity } = require('./session-identity');
const { buildPathRegistry, detectDescription } = require('./projects');

const CLAUDE_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const TITLE_SCAN_BYTES = 256 * 1024;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function tmuxPaneTtys() {
  try {
    const raw = await run('tmux', ['list-panes', '-a', '-F', '#{pane_tty}']);
    return new Set(raw.split('\n').filter(Boolean).map(t => t.replace(/^\/dev\//, '')));
  } catch { return new Set(); }
}

async function processCwd(pid) {
  try {
    const raw = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
    const line = raw.split('\n').find(l => l.startsWith('n/'));
    return line ? line.slice(1) : null;
  } catch { return null; }
}

function readSessionMeta(pid) {
  try {
    return JSON.parse(fs.readFileSync(path.join(CLAUDE_SESSIONS_DIR, `${pid}.json`), 'utf8'));
  } catch { return null; }
}

function readAiTitle(cwd, sessionId) {
  if (!sessionId) return null;
  const encoded = cwd.replace(/\//g, '-');
  const jsonlPath = path.join(CLAUDE_PROJECTS_DIR, encoded, `${sessionId}.jsonl`);
  let stat;
  try { stat = fs.statSync(jsonlPath); } catch { return null; }
  const readBytes = Math.min(stat.size, TITLE_SCAN_BYTES);
  const start = Math.max(0, stat.size - readBytes);
  const fd = fs.openSync(jsonlPath, 'r');
  try {
    const buf = Buffer.alloc(readBytes);
    fs.readSync(fd, buf, 0, readBytes, start);
    let title = null;
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line || !line.includes('aiTitle')) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.aiTitle) title = rec.aiTitle;
      } catch {}
    }
    return title;
  } finally { fs.closeSync(fd); }
}

// True only when the command itself is the claude CLI: its first word is `claude`. Matching the word
// anywhere in the line also caught `tmux attach -t claude-auto` windows and `node -e ...claude...` helpers.
// `bg-spare` / `bg-pty-host` are background-daemon workers, not conversations anyone is using.
function isClaudeCli(args) {
  const words = String(args).trim().split(/\s+/);
  if (path.basename(words[0] || '') !== 'claude') return false;
  return !words.slice(1).some(w => /^(bg-spare|bg-pty-host|--bg-spare|--bg-pty-host)$/.test(w));
}

async function collectDirectSessions() {
  let psRaw;
  try {
    psRaw = await run('ps', ['axww', '-o', 'pid=,tty=,command=']);
  } catch { return []; }

  const paneTtys = await tmuxPaneTtys();
  const homeDir = os.homedir();
  const username = os.userInfo().username;
  const registry = buildPathRegistry();

  const candidates = [];
  for (const line of psRaw.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const [, pidStr, tty, args] = m;
    if (tty === '??' || paneTtys.has(tty)) continue;
    // Match the claude CLI binary, not hooks/extensions/workers/subagents.
    if (!isClaudeCli(args)) continue;
    if (/hooks\/|claude-in-chrome|claude-mem|context-mode|mcp-search|stream-json/.test(args)) continue;
    candidates.push({ pid: parseInt(pidStr), tty, args });
  }

  // One session per TTY (keep the lowest PID — the parent process).
  const byTty = new Map();
  for (const c of candidates) {
    const prev = byTty.get(c.tty);
    if (!prev || c.pid < prev.pid) byTty.set(c.tty, c);
  }

  const sessions = [];
  const cwdJobs = [...byTty.values()].map(async proc => {
    const meta = readSessionMeta(proc.pid);
    const cwd = meta?.cwd || (await processCwd(proc.pid)) || homeDir;
    const aiTitle = readAiTitle(cwd, meta?.sessionId);

    const atHome = cwd === homeDir;
    const identity = resolveProjectIdentity({
      sessionName: `direct:${proc.pid}`, explicitProject: '', cwd, homeDir, username, registry,
    });

    sessions.push({
      name: `direct:${proc.pid}`,
      targetSession: null,
      projectName: (atHome && aiTitle) ? aiTitle : identity.projectName,
      projectSource: (atHome && aiTitle) ? 'ai-title' : identity.source,
      description: (atHome && aiTitle) ? '' : (aiTitle || detectDescription(cwd)),
      windows: 1,
      attached: true,
      path: cwd,
      windowList: [],
      claudeRunning: true,
      codexRunning: false,
      provider: 'direct',
      model: null,
      codexThreadId: null,
      matrixBindingId: null,
      matrixProject: null,
      lane: null,
      needsAttention: false,
      alert: null,
      lastActivity: Math.floor(Date.now() / 1000),
      projectConfirmed: (atHome && aiTitle) ? false : identity.confirmed,
      sessionId: `$direct:${proc.pid}`,
      createdAt: null,
      directPid: proc.pid,
      directTty: `/dev/${proc.tty}`,
    });
  });
  await Promise.all(cwdJobs);

  return sessions;
}

module.exports = { collectDirectSessions, isClaudeCli };
