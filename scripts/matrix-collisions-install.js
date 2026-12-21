#!/usr/bin/env node
'use strict';
// Registers hooks/matrix-collisions.js in a Claude Code settings file, idempotently.
//
//   node scripts/matrix-collisions-install.js [--settings <file>] [--hook <file>] [--check] [--uninstall]
//
// Defaults: --settings ~/.claude/settings.json, --hook <this repo>/hooks/matrix-collisions.js.
// It adds one PreToolUse and one PostToolUse entry for Edit|Write|MultiEdit|NotebookEdit, both
// synchronous (no `async`: the warning must arrive before the edit), and leaves every other hook
// and setting exactly as it was, matrix-project-tag included. Running it again changes nothing;
// running it after the repo moved updates the path. A settings file that is not valid JSON is
// left untouched and reported. --check only reports.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MATCHER = 'Edit|Write|MultiEdit|NotebookEdit';
const MARK = 'matrix-collisions.js';
const TIMEOUT_SECONDS = 3;

const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function wanted(hookPath) {
  return { type: 'command', command: `node ${shellQuote(hookPath)}`, timeout: TIMEOUT_SECONDS };
}

// Makes `event` hold exactly one matrix-collisions entry, returning true if anything changed.
function ensureEvent(settings, event, hookPath) {
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) settings.hooks = {};
  if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];
  const groups = settings.hooks[event];
  const mine = [];
  for (const g of groups) for (const h of (g && Array.isArray(g.hooks) ? g.hooks : [])) if (h && typeof h.command === 'string' && h.command.includes(MARK)) mine.push({ g, h });
  const want = wanted(hookPath);
  if (mine.length === 1 && mine[0].g.matcher === MATCHER && mine[0].g.hooks.length === 1
    && JSON.stringify(mine[0].h) === JSON.stringify(want)) return false;
  // Remove every earlier copy, then add one entry; the other hooks in a shared group stay.
  for (const g of groups) if (g && Array.isArray(g.hooks)) g.hooks = g.hooks.filter(h => !(h && typeof h.command === 'string' && h.command.includes(MARK)));
  settings.hooks[event] = groups.filter(g => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
  settings.hooks[event].push({ matcher: MATCHER, hooks: [want] });
  return true;
}

function install({ settingsPath, hookPath, check = false }) {
  if (!fs.existsSync(hookPath)) throw new Error(`the hook file is missing: ${hookPath}`);
  let settings = {};
  let existed = false;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    existed = true;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('not an object');
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`${settingsPath} is not valid JSON settings (${err.message}); it was left untouched`);
  }
  const changed = [ensureEvent(settings, 'PreToolUse', hookPath), ensureEvent(settings, 'PostToolUse', hookPath)].some(Boolean);
  if (check || !changed) return { changed: false, wouldChange: changed, settingsPath };
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  if (existed) fs.copyFileSync(settingsPath, `${settingsPath}.pre-matrix-collisions`);
  const tmp = `${settingsPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, settingsPath);
  return { changed: true, wouldChange: true, settingsPath };
}

// Removes every matrix-collisions entry, leaving all other hooks alone.
function uninstall(settingsPath) {
  let settings;
  try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw new Error(`${settingsPath} is not valid JSON settings (${err.message}); it was left untouched`);
  }
  let changed = false;
  for (const event of ['PreToolUse', 'PostToolUse']) {
    const groups = settings && settings.hooks && Array.isArray(settings.hooks[event]) ? settings.hooks[event] : null;
    if (!groups) continue;
    for (const g of groups) if (g && Array.isArray(g.hooks)) {
      const kept = g.hooks.filter(h => !(h && typeof h.command === 'string' && h.command.includes(MARK)));
      if (kept.length !== g.hooks.length) { g.hooks = kept; changed = true; }
    }
    settings.hooks[event] = groups.filter(g => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  if (changed) fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return changed;
}

function main(argv) {
  const opt = { settings: path.join(os.homedir(), '.claude', 'settings.json'), hook: path.join(__dirname, '..', 'hooks', MARK), check: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--settings') opt.settings = path.resolve(argv[++i] || '');
    else if (argv[i] === '--hook') opt.hook = path.resolve(argv[++i] || '');
    else if (argv[i] === '--check') opt.check = true;
    else if (argv[i] === '--uninstall') opt.uninstall = true;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (opt.uninstall) { console.log(uninstall(opt.settings) ? `Collision hooks removed from ${opt.settings}` : 'No collision hooks to remove'); return; }
  const out = install({ settingsPath: opt.settings, hookPath: path.resolve(opt.hook), check: opt.check });
  console.log(out.changed ? `Collision hooks registered in ${out.settingsPath}` : (opt.check && out.wouldChange ? `Collision hooks are not fully registered in ${out.settingsPath}` : `Collision hooks already registered in ${out.settingsPath}`));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(`matrix-collisions-install: ${err.message}`); process.exit(1); }
}

module.exports = { install, ensureEvent, MATCHER };
