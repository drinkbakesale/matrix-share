'use strict';
// Which AI tools this Mac has, and which Codex models its account offers. Nothing here is hard-coded to
// one person's subscription:
//   Codex models: $MATRIX_HOME/settings.json {"codexModels": ["slug", ...]} if present, otherwise the
//   models Codex itself lists (~/.codex/models_cache.json entries with visibility "list").
//   settings.json {"claudeChrome": false} starts Claude without --chrome (default true, as before).
// GET /api/providers answers the New Session and Start Project screens.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const homeDir = () => process.env.MATRIX_HOME || path.join(os.homedir(), '.matrix');
const codexCachePath = () => process.env.MATRIX_CODEX_MODELS_CACHE || path.join(os.homedir(), '.codex', 'models_cache.json');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`${file} is unreadable: ${err.message}`); // a damaged file is reported, not ignored
  }
}

function settings() {
  const data = readJson(path.join(homeDir(), 'settings.json'));
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function onPath(bin, env = process.env) {
  return String(env.PATH || '').split(path.delimiter).filter(Boolean).some((dir) => {
    try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return true; } catch { return false; }
  });
}

function codexModels() {
  const configured = settings().codexModels;
  if (configured !== undefined) {
    if (!Array.isArray(configured) || !configured.every(m => typeof m === 'string' && MODEL_ID.test(m))) {
      throw new Error('settings.json codexModels must be a list of model names');
    }
    return configured.map(id => ({ id, label: id }));
  }
  const cache = readJson(codexCachePath());
  const list = cache && Array.isArray(cache.models) ? cache.models : [];
  return list
    .filter(m => m && typeof m.slug === 'string' && MODEL_ID.test(m.slug) && m.visibility === 'list')
    .sort((a, b) => (a.priority || 0) - (b.priority || 0))
    .map(m => ({ id: m.slug, label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug }));
}

function describe() {
  const claude = onPath('claude');
  const codex = onPath('codex');
  return { claude: { available: claude }, codex: { available: codex, models: codex ? codexModels() : [] } };
}

const claudeFlags = () => (settings().claudeChrome === false ? [] : ['--chrome']);

function mount(app) {
  app.get('/api/providers', (req, res) => {
    try { res.json(describe()); } catch (err) { res.status(500).json({ error: err.message }); }
  });
}

module.exports = { describe, codexModels, claudeFlags, settings, onPath, mount };
