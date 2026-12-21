#!/usr/bin/env node
'use strict';
// Registers Matrix's phone/desktop alert as a Codex "Stop" hook, so a Codex session that finishes a turn
// notifies the same way a Claude session does. Idempotent; every other hook in the file is left alone.
//
//   node scripts/matrix-codex-hook-install.js [--hooks PATH] [--uninstall]
//
// Codex asks for trust the first time it sees a new hook; approve it once in a Codex session.

const fs = require('fs');
const os = require('os');
const path = require('path');

const NOTIFY = path.resolve(__dirname, '..', 'bin', 'matrix-notify');
const MESSAGE = 'Codex finished a task';

const dq = p => String(p).replace(/([\\"$`])/g, '\\$1');
const isOurs = hook => typeof hook.command === 'string' && hook.command.includes('matrix-notify');

function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return { hooks: {} };
    throw err;
  }
  let data;
  try { data = JSON.parse(text); } catch (err) { throw new Error(`${file} is not valid JSON (${err.message}); not touching it`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not a JSON object; not touching it`);
  if (data.hooks === undefined) data.hooks = {};
  if (typeof data.hooks !== 'object' || data.hooks === null || Array.isArray(data.hooks)) throw new Error(`${file} has an unexpected "hooks" shape; not touching it`);
  return data;
}

function apply(data, { uninstall }) {
  const groups = Array.isArray(data.hooks.Stop) ? data.hooks.Stop : [];
  const cleaned = groups
    .map(g => ({ ...g, hooks: (Array.isArray(g.hooks) ? g.hooks : []).filter(h => !isOurs(h)) }))
    .filter(g => g.hooks.length > 0);
  if (!uninstall) cleaned.push({ hooks: [{ type: 'command', command: `"${dq(NOTIFY)}" "${MESSAGE}"`, timeout: 10 }] });
  if (cleaned.length) data.hooks.Stop = cleaned; else delete data.hooks.Stop;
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
  const at = args.indexOf('--hooks');
  const file = at >= 0 && args[at + 1] ? args[at + 1] : path.join(os.homedir(), '.codex', 'hooks.json');
  const uninstall = args.includes('--uninstall');
  try {
    run(file, { uninstall });
    console.log(uninstall ? `Removed the Matrix alert from ${file}` : `Codex alert hook installed in ${file} (approve it once the first time Codex asks)`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { run, apply, load };
