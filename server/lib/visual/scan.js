'use strict';
// Bounded, resumable reconciliation of approved output scopes (registered project roots).
//
// Each tick visits at most `entriesPerTick` directory entries across all scopes, spends at most
// `timeBudgetMs` of filesystem work, never descends past `maxDepth`, never follows a symlink and
// never reads excluded directories or secret-looking files (they are filtered by name before any
// open). Budgets are checked before every entry. Each root keeps its own cursor (down to the
// position inside a directory listing) and gets an equal share of each tick, so a huge tree cannot
// starve a small one, and a pass that runs out of budget resumes exactly where it stopped.
// Completed scopes are re-walked after `minPassIntervalMs`, which is how changes that produced
// no event (a missed watcher event, a file copied in by hand) are recovered.

const fs = require('fs');
const path = require('path');
const { EXT_KIND } = require('./locators');

const DEFAULT_LIMITS = Object.freeze({
  maxDepth: 6, entriesPerTick: 2000, timeBudgetMs: 500, maxFileBytes: 32 * 1024 * 1024, minPassIntervalMs: 30000,
});

// Directories never entered: VCS, dependencies, vendored code, caches, virtual environments and
// every hidden directory (which covers .ssh, .aws, .gnupg, .config, .env stores and the like).
const EXCLUDED_DIRS = new Set(['node_modules', 'vendor', 'bower_components', 'jspm_packages', '__pycache__', 'venv', 'env',
  'site-packages', 'cache', 'caches', 'tmp', 'Pods', 'DerivedData', 'target', 'secrets', 'credentials']);
const SECRET_FILE = /(^\.|\.pem$|\.key$|\.p12$|\.pfx$|^id_(rsa|dsa|ecdsa|ed25519)|credential|secret)/i;

function excludedDir(name) {
  return name.startsWith('.') || EXCLUDED_DIRS.has(name) || /^\.?venv/i.test(name);
}

function createScanner({ limits = {}, now = Date.now, fsImpl = fs } = {}) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  // root -> { stack: [{ dir, depth, entries: Dirent[]|null, index }], completedAt, passes }.
  // A frame keeps its directory listing and position, so a wide directory resumes mid-way.
  const cursors = new Map();
  let rotate = 0;

  function cursorFor(root) {
    if (!cursors.has(root)) cursors.set(root, { stack: [{ dir: root, depth: 0, entries: null, index: 0 }], completedAt: null, passes: 0 });
    return cursors.get(root);
  }

  function hasWork(c) {
    if (c.stack.length) return true;
    if (c.completedAt !== null && now() - c.completedAt < L.minPassIntervalMs) return false;
    return true;
  }

  // -> { files: [{root, path, size, mtimeMs}], partial: [{root, reason}], failures: [{root, reason}], counters }
  function tick(roots) {
    const started = now();
    const files = [];
    const partial = [];
    const perRoot = {};
    const counters = { entries: 0, dirs: 0, excluded: 0, depthLimited: 0, oversized: 0, symlinks: 0, unreadable: 0, roots: roots.length, completedPasses: 0, failedPasses: 0 };
    const failures = [];
    for (const known of [...cursors.keys()]) if (!roots.includes(known)) cursors.delete(known);
    if (roots.length === 0) return { files, partial, failures, counters, perRoot };
    const order = roots.slice(rotate % roots.length).concat(roots.slice(0, rotate % roots.length));
    rotate += 1;
    let stop = null;
    const finished = new Set(); // a root completes at most one pass per tick
    const outOfBudget = () => {
      if (counters.entries >= L.entriesPerTick) return 'entry_budget';
      if (now() - started >= L.timeBudgetMs) return 'time_budget';
      return null;
    };

    // Processes at most `quota` entries of one root; returns how many it used.
    function step(root, c, quota) {
      let used = 0;
      if (c.stack.length === 0) { c.stack.push({ dir: root, depth: 0, entries: null, index: 0 }); c.failed = false; }
      while (c.stack.length && used < quota) {
        stop = outOfBudget();
        if (stop) return used;
        const frame = c.stack[c.stack.length - 1];
        if (frame.entries === null) {
          try { frame.entries = fsImpl.readdirSync(frame.dir, { withFileTypes: true }); counters.dirs += 1; } catch {
            // A directory that cannot be read is a failed traversal, never a clean pass.
            counters.unreadable += 1; c.failed = true; failures.push({ root, reason: 'unreadable_directory' }); c.stack.pop(); continue;
          }
        }
        if (frame.index >= frame.entries.length) { c.stack.pop(); continue; }
        const e = frame.entries[frame.index];
        frame.index += 1;
        counters.entries += 1;
        used += 1;
        perRoot[root] = (perRoot[root] || 0) + 1;
        const full = path.join(frame.dir, e.name);
        if (e.isSymbolicLink()) { counters.symlinks += 1; continue; }
        if (e.isDirectory()) {
          if (excludedDir(e.name)) { counters.excluded += 1; continue; }
          if (frame.depth + 1 > L.maxDepth) { counters.depthLimited += 1; continue; }
          c.stack.push({ dir: full, depth: frame.depth + 1, entries: null, index: 0 });
          continue;
        }
        if (!e.isFile()) continue;
        if (SECRET_FILE.test(e.name)) { counters.excluded += 1; continue; }
        if (!EXT_KIND[path.extname(e.name).toLowerCase()]) continue;
        let st;
        try { st = fsImpl.lstatSync(full); } catch { counters.unreadable += 1; c.failed = true; failures.push({ root, reason: 'unreadable_entry' }); continue; }
        if (st.size > L.maxFileBytes) { counters.oversized += 1; partial.push({ root, reason: 'oversized_file' }); continue; }
        files.push({ root, path: full, size: st.size, mtimeMs: st.mtimeMs });
      }
      if (c.stack.length === 0) {
        c.completedAt = now(); finished.add(root);
        if (c.failed) counters.failedPasses += 1; else { c.passes += 1; counters.completedPasses += 1; }
        c.lastPassFailed = c.failed;
      }
      return used;
    }

    // Fair shares: every root with work gets an equal slice of the remaining entry budget per
    // round; budget a finished root leaves unused goes to the others in the next round.
    for (;;) {
      const active = order.filter(r => !finished.has(r) && hasWork(cursorFor(r)));
      if (active.length === 0) break;
      const share = Math.max(1, Math.ceil((L.entriesPerTick - counters.entries) / active.length));
      let progressed = 0;
      for (const root of active) {
        progressed += step(root, cursorFor(root), share);
        if (stop) break;
      }
      if (stop || progressed === 0) break;
    }
    for (const root of order) {
      if (cursorFor(root).stack.length) partial.push({ root, reason: stop || 'in_progress' });
    }
    if (counters.depthLimited) partial.push({ root: null, reason: 'depth_limited' });
    // A root whose last finished pass failed stays failed until a clean pass completes.
    for (const root of order) {
      const c = cursorFor(root);
      if ((c.lastPassFailed || c.failed) && !failures.some(f => f.root === root)) failures.push({ root, reason: 'last_pass_failed' });
    }
    return { files, partial, failures, counters, perRoot };
  }

  return { tick, limits: L, cursors };
}

module.exports = { createScanner, DEFAULT_LIMITS, EXCLUDED_DIRS, excludedDir, SECRET_FILE };
