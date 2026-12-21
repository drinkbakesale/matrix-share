'use strict';
// Which live sessions a coordinator controls. Claude's build controller keeps its registry in
// ~/.claude; Matrix-native providers may keep an equivalent registry beside Matrix state. Only adds fields: every session stays in the list and stays
// addressable by its own name, so nothing that looks sessions up changes. The sidebar uses the
// fields to draw lanes nested under their coordinator.
//
//   coordinator row: laneGroup = { run, total, lanes: [tmux names], offline: [{ id, wps, status }] }
//   lane row:        laneParent = coordinator's tmux name, lane = { id, wps, status, wave }
//
// A lane whose coordinator is not live is left as an ordinary top-level row, so closing a
// coordinator can never hide the sessions it was controlling.

const fs = require('fs');
const os = require('os');
const path = require('path');

const defaultPath = () => process.env.BUILDCTL_LANE_REGISTRY
  || path.join(process.env.BUILDCTL_CLAUDE_HOME || path.join(os.homedir(), '.claude'), 'lane-registry.json');
const defaultCodexPath = () => process.env.MATRIX_CODEX_LANE_REGISTRY
  || path.join(process.env.MATRIX_HOME || path.join(os.homedir(), '.matrix'), 'codex-lane-registry.json');

let memo = { file: null, stamp: null, value: null, error: null };

function readRegistry(file = defaultPath()) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { registry: {}, error: null };
    return { registry: {}, error: `lane registry unreadable: ${err.message}` };
  }
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  if (memo.file === file && memo.stamp === stamp) return { registry: memo.value, error: memo.error };
  let value = {};
  let error = null;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
  } catch (err) {
    value = {};
    error = `lane registry is malformed: ${err.message}`;
    console.error(`[lane-groups] ${file}: ${error}`);
  }
  memo = { file, stamp, value, error };
  return { registry: value, error };
}

function laneInfo(id, record) {
  return {
    id,
    wps: Array.isArray(record.wps) ? record.wps.map(String) : [],
    status: typeof record.status === 'string' ? record.status : 'unknown',
    wave: Number.isInteger(record.wave) ? record.wave : null,
  };
}

// A tmux number can be reused after a session closes. Codex registry records carry the durable
// provider/thread identity when available, so a reused number can never make an unrelated row
// appear beneath an old coordinator.
function matchesLaneRecord(session, record) {
  if (record.provider !== 'codex') return true;
  if (!session || session.provider !== 'codex') return false;
  return !record.threadId || session.codexThreadId === record.threadId;
}

// Both registries deliberately use the same small record vocabulary. The outer grouping is
// provider-owned (a Claude project path or a Codex run id), so walk it rather than make Matrix
// depend on either provider's top-level keys.
function recordGroups(registry) {
  if (!registry || typeof registry !== 'object') return [];
  const groups = [];
  function walk(value, depth) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return;
    const children = Object.values(value).filter(x => x && typeof x === 'object' && !Array.isArray(x));
    // A group is any object whose immediate children are lane records. This accepts the
    // historical { project: { lane: record } } layout and { runs: { run: { lane: record } } }.
    if (children.some(x => typeof x.role === 'string')) {
      groups.push(value);
      return;
    }
    for (const child of children) walk(child, depth + 1);
  }
  walk(registry, 0);
  return groups;
}

function annotateRegistry(out, registry) {
  const byName = new Map(out.map(s => [s.name, s]));
  for (const lanes of recordGroups(registry)) {
    if (!lanes || typeof lanes !== 'object') continue;
    const entries = Object.entries(lanes).filter(([, r]) => r && typeof r === 'object');
    for (const [, coordinator] of entries) {
      if (coordinator.role !== 'coordinator' || !coordinator.run) continue;
      const parent = byName.get(coordinator.tmux_session);
      if (!parent || !matchesLaneRecord(parent, coordinator)) continue;
      const group = { run: coordinator.run, total: 0, lanes: [], offline: [] };
      for (const [id, record] of entries) {
        if (record.role !== 'builder' || record.run !== coordinator.run) continue;
        group.total += 1;
        const child = byName.get(record.tmux_session);
        if (child && child !== parent && matchesLaneRecord(child, record)) {
          child.laneParent = parent.name;
          child.lane = laneInfo(id, record);
          group.lanes.push(child.name);
        } else {
          group.offline.push(laneInfo(id, record));
        }
      }
      if (group.total) parent.laneGroup = group;
    }
  }
}

function annotate(sessions, { registryPath, codexRegistryPath, registryPaths } = {}) {
  // registryPath remains the single-registry injection point used by existing callers/tests.
  // Normal production reads Claude's registry plus Matrix's Codex registry independently: one
  // missing or malformed provider registry cannot hide rows belonging to the other.
  const sources = Array.isArray(registryPaths) ? registryPaths
    : (registryPath ? [registryPath] : [defaultPath(), codexRegistryPath || defaultCodexPath()]);
  const loaded = sources.map(readRegistry);
  const errors = loaded.map(x => x.error).filter(Boolean);
  const out = sessions.map(s => (errors.length ? { ...s, laneRegistryError: errors.join('; ') } : { ...s }));
  for (const { registry } of loaded) annotateRegistry(out, registry);
  return out;
}

// Small provider-neutral writer for the Codex launch route. It stores the same records the
// reader consumes, but keeps binding/thread identity in codex-session-bindings.json; this file
// contains only display grouping metadata and tmux routing names.
function upsertCodexLane({ run, id, role, tmuxSession, threadId = null, wps = [], status = 'active', wave = null }, { file = defaultCodexPath() } = {}) {
  if (typeof run !== 'string' || !run || typeof id !== 'string' || !id || typeof tmuxSession !== 'string' || !tmuxSession) {
    throw new Error('Codex lane needs run, id and tmuxSession');
  }
  const laneRole = role === 'coordinator' ? 'coordinator' : 'builder';
  const { registry } = readRegistry(file);
  const root = registry && typeof registry === 'object' && !Array.isArray(registry) ? registry : {};
  if (!root.runs || typeof root.runs !== 'object' || Array.isArray(root.runs)) root.runs = {};
  if (!root.runs[run] || typeof root.runs[run] !== 'object' || Array.isArray(root.runs[run])) root.runs[run] = {};
  const record = {
    provider: 'codex', role: laneRole, run, tmux_session: tmuxSession,
    ...(typeof threadId === 'string' && threadId ? { threadId } : {}),
    wps: Array.isArray(wps) ? wps.map(String) : [], status: String(status || 'active'),
    wave: Number.isInteger(wave) ? wave : null,
  };
  root.runs[run][id] = record;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(root, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
  memo = { file: null, stamp: null, value: null, error: null };
  return record;
}

module.exports = { annotate, readRegistry, defaultCodexPath, upsertCodexLane };
