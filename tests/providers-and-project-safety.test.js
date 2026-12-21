'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { bootMatrix } = require('./visual-spike/lib/matrix-boot.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-prov-'));

test('Codex models come from settings.json, else from what Codex itself lists, hidden ones left out', () => {
  const home = tmp();
  const cache = path.join(home, 'models_cache.json');
  fs.writeFileSync(cache, JSON.stringify({ models: [
    { slug: 'b-model', display_name: 'B', visibility: 'list', priority: 2 },
    { slug: 'hidden', display_name: 'H', visibility: 'hide', priority: 0 },
    { slug: 'a-model', display_name: 'A', visibility: 'list', priority: 1 },
    { slug: 'bad name!', visibility: 'list', priority: 3 },
  ] }));
  process.env.MATRIX_HOME = home;
  process.env.MATRIX_CODEX_MODELS_CACHE = cache;
  const providers = require('../server/lib/providers');
  assert.deepStrictEqual(providers.codexModels(), [{ id: 'a-model', label: 'A' }, { id: 'b-model', label: 'B' }]);
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ codexModels: ['mine'] }));
  assert.deepStrictEqual(providers.codexModels(), [{ id: 'mine', label: 'mine' }]);
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ codexModels: ['has space'] }));
  assert.throws(() => providers.codexModels(), /list of model names/);
  fs.writeFileSync(path.join(home, 'settings.json'), '{broken');
  assert.throws(() => providers.codexModels(), /unreadable/);
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ claudeChrome: false }));
  assert.deepStrictEqual(providers.claudeFlags(), []);
  fs.rmSync(path.join(home, 'settings.json'));
  assert.deepStrictEqual(providers.claudeFlags(), ['--chrome']);
});

test('project start and open-iterm refuse names and folders that could run commands', async () => {
  const matrix = await bootMatrix({ tls: false });
  const marker = path.join(tmp(), 'PWNED');
  try {
    const post = (p, body) => fetch(matrix.origin + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.status);
    assert.strictEqual(await post('/api/projects/start', { name: `x'; touch ${marker}; '`, projectPath: os.tmpdir() }), 400);
    assert.strictEqual(await post('/api/projects/start', { name: 'ok', projectPath: `${os.tmpdir()}'; touch ${marker}; '` }), 400);
    assert.strictEqual(await post('/api/projects/start', { name: 'ok', projectPath: 'relative/dir' }), 400);
    assert.strictEqual(await post('/api/projects/open-iterm', { session: `x'; touch ${marker}; '` }), 400);
    assert.strictEqual(fs.existsSync(marker), false);
    const providers = await fetch(matrix.origin + '/api/providers').then(r => r.json());
    assert.strictEqual(typeof providers.claude.available, 'boolean');
    assert.ok(Array.isArray(providers.codex.models));
  } finally { await matrix.stop(); }
});
