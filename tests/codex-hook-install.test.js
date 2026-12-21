'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('../scripts/matrix-codex-hook-install');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hooks-')), 'hooks.json');
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const mine = d => (d.hooks.Stop || []).flatMap(g => g.hooks).filter(h => h.command.includes('matrix-notify'));

test('installs into a missing file, once, even when run twice', () => {
  const f = tmpFile();
  run(f, {}); run(f, {});
  assert.strictEqual(mine(read(f)).length, 1);
});

test("keeps the user's other hooks untouched", () => {
  const f = tmpFile();
  const other = { matcher: '^Bash$', hooks: [{ type: 'command', command: 'echo keep-me', timeout: 5 }] };
  fs.writeFileSync(f, JSON.stringify({ hooks: { Stop: [other], PreToolUse: [other] } }));
  run(f, {});
  const d = read(f);
  assert.deepStrictEqual(d.hooks.PreToolUse, [other]);
  assert.deepStrictEqual(d.hooks.Stop[0], other);
  assert.strictEqual(mine(d).length, 1);
  run(f, { uninstall: true });
  assert.deepStrictEqual(read(f).hooks, { Stop: [other], PreToolUse: [other] });
});

test('refuses to overwrite a file it cannot read as hooks', () => {
  const f = tmpFile();
  fs.writeFileSync(f, '{not json');
  assert.throws(() => run(f, {}), /not valid JSON/);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{not json');
});

test('Claude hook installer: adds Matrix hooks, keeps everything else, removes cleanly', () => {
  const claude = require('../scripts/matrix-claude-hook-install');
  const f = tmpFile();
  const original = { model: 'sonnet', permissions: { allow: ['Bash(ls)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo keep-me' }] }] } };
  fs.writeFileSync(f, JSON.stringify(original));
  claude.run(f, {}); claude.run(f, {});
  const d = read(f);
  assert.strictEqual(d.model, 'sonnet');
  assert.deepStrictEqual(d.permissions, original.permissions);
  const all = Object.values(d.hooks).flat().flatMap(g => g.hooks);
  assert.strictEqual(all.filter(h => h.command.includes('matrix-notify') || h.command.includes('matrix-project-tag')).length, 3);
  assert.ok(all.some(h => h.command === 'echo keep-me'));
  claude.run(f, { uninstall: true });
  assert.deepStrictEqual(read(f), original);
  fs.writeFileSync(f, '[1]');
  assert.throws(() => claude.run(f, {}), /not a JSON object/);
});
