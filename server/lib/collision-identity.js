'use strict';
// Which file did a tool touch? The answer a collision is built on: the repository (its real git
// common directory, shared by every worktree of it), the worktree (its real top-level folder) and
// the path relative to that worktree. Display names, folder basenames and tmux names are never
// part of it, so two repositories that share a name never collide, while a symlink or a `..`
// route to the same file in one repository always does.
//
// Everything here is synchronous and bounded: git runs as an argument vector (never a shell)
// with a timeout, and a path that cannot be placed inside a git work tree yields { error }
// rather than an invented repository.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const GIT_TIMEOUT_MS = 700;
const MAX_PATH_CHARS = 4096;

// The deepest ancestor of `abs` that exists, and the (not yet existing) names below it.
function splitExisting(abs) {
  const below = [];
  let cur = abs;
  for (;;) {
    try { fs.lstatSync(cur); return { existing: cur, below }; } catch { /* keep climbing */ }
    const parent = path.dirname(cur);
    if (parent === cur) return { existing: cur, below };
    below.unshift(path.basename(cur));
    cur = parent;
  }
}

// The real location of a path that may not exist yet (a new Write target): the real path of its
// deepest existing ancestor, with the new names appended.
function realTarget(abs) {
  const { existing, below } = splitExisting(abs);
  let real;
  try { real = fs.realpathSync(existing); } catch (err) { throw new Error(`cannot resolve ${existing}: ${err.code || err.message}`); }
  return path.join(real, ...below);
}

function gitInfo(dir, timeoutMs, run = execFileSync) {
  const out = run('git', ['-C', dir, 'rev-parse', '--git-common-dir', '--show-toplevel'],
    { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  const [common, top] = String(out).split('\n');
  if (!common || !top) throw new Error('git did not name a repository');
  return { commonDir: fs.realpathSync(path.resolve(dir, common)), worktree: fs.realpathSync(path.resolve(dir, top)) };
}

// resolveEdit({cwd, filePath, timeoutMs}) -> { repoKey, worktree, rel } | { error }
function resolveEdit({ cwd, filePath, timeoutMs = GIT_TIMEOUT_MS, run }) {
  try {
    if (typeof filePath !== 'string' || !filePath || filePath.length > MAX_PATH_CHARS || filePath.includes('\0')) return { error: 'no usable file path' };
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return { error: 'no absolute working directory' };
    const target = realTarget(path.resolve(cwd, filePath));
    // git must be asked from a folder that exists: the nearest existing ancestor of the target.
    let dir = path.dirname(target);
    for (let i = 0; i < 64 && !fs.existsSync(dir); i += 1) dir = path.dirname(dir);
    const { commonDir, worktree } = gitInfo(dir, timeoutMs, run);
    const rel = path.relative(worktree, target);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return { error: 'the file is outside the git work tree' };
    if (rel === '.git' || rel.startsWith('.git' + path.sep)) return { error: 'git internals are not tracked' };
    return { repoKey: commonDir, worktree, rel: rel.split(path.sep).join('/') };
  } catch (err) {
    return { error: String((err && err.message) || err).split('\n')[0].slice(0, 200) };
  }
}

module.exports = { resolveEdit, realTarget, gitInfo, GIT_TIMEOUT_MS };
