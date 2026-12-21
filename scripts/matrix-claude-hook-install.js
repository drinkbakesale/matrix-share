#!/usr/bin/env node
'use strict';
// Registers Matrix's Claude Code hooks: project tagging after tool use, and the alert when Claude needs
// input or stops. Idempotent; every other setting and hook is left alone.
//
//   node scripts/matrix-claude-hook-install.js [--settings PATH] [--uninstall]

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_DIR = path.resolve(__dirname, '..');
const TAG = path.join(REPO_DIR, 'hooks', 'matrix-project-tag.js');
const NOTIFY = path.join(REPO_DIR, 'bin', 'matrix-notify');

// Paths go inside double quotes in a shell command: escape the characters the shell would still act on.
const dq = p => String(p).replace(/([\\"$`])/g, '\\$1');
const ours = h => typeof h.command === 'string' && (h.command.includes('matrix-project-tag') || h.command.includes('matrix-notify'));

const WANTED = [
  ['PostToolUse', { type: 'command', command: `node "${dq(TAG)}"`, timeout: 2000, async: true }],
  ['Notification', { type: 'command', command: `"${dq(NOTIFY)}"` }],
  ['Stop', { type: 'command', command: `"${dq(NOTIFY)}" "Task finished"` }],
];

function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  let data;
  try { data = JSON.parse(text); } catch (err) { throw new Error(`${file} is not valid JSON (${err.message}); not touching it`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not a JSON object; not touching it`);
  if (data.hooks !== undefined && (typeof data.hooks !== 'object' || data.hooks === null || Array.isArray(data.hooks))) throw new Error(`${file} has an unexpected "hooks" shape; not touching it`);
  return data;
}

function apply(data, { uninstall }) {
  data.hooks = data.hooks || {};
  for (const event of new Set(WANTED.map(w => w[0]))) {
    const groups = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
    const cleaned = groups
      .map(g => ({ ...g, hooks: (Array.isArray(g.hooks) ? g.hooks : []).filter(h => !ours(h)) }))
      .filter(g => g.hooks.length > 0);
    if (!uninstall) for (const [e, hook] of WANTED) if (e === event) cleaned.push({ hooks: [hook] });
    if (cleaned.length) data.hooks[event] = cleaned; else delete data.hooks[event];
  }
  if (!Object.keys(data.hooks).length) delete data.hooks;
  return data;
}

function run(file, options) {
  const next = apply(load(file), options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--settings');
  const file = at >= 0 && args[at + 1] ? args[at + 1] : path.join(os.homedir(), '.claude', 'settings.json');
  const uninstall = args.includes('--uninstall');
  try {
    run(file, { uninstall });
    console.log(uninstall ? `Removed the Matrix hooks from ${file}` : `Claude hooks installed in ${file}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { run, apply, load };
