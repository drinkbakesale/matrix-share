'use strict';
// Durable JSON file for the task tracker and its transcript observer.
//
// - Private: the file and its temporary are created 0600 (task text is the user's own words).
// - Atomic: every write goes to a temporary in the same folder and is renamed over the file, so
//   a crash leaves either the old document or the new one, never half of one.
// - Never reset: a file that exists but cannot be read, parsed or understood is reported as
//   unavailable. Callers must not write over it, because doing so would replace the user's
//   tasks with an empty list.

const fs = require('fs');
const path = require('path');

class TaskStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TaskStoreError';
    this.code = code;
  }
}

function createJsonFile({ file, version, fsImpl = fs }) {
  if (!file || typeof file !== 'string') throw new TaskStoreError('invalid_config', 'a store file path is required');

  // { data } for a readable document, { data: null } when there is no file yet, or
  // { error } when a file is present but unusable.
  function load() {
    let text;
    try {
      text = fsImpl.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return { data: null };
      return { error: new TaskStoreError('unreadable', `task storage unreadable (${err.code || err.message})`) };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { error: new TaskStoreError('corrupt', 'task storage is corrupt; it was left untouched') };
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== version) {
      return { error: new TaskStoreError('unsupported', `task storage version ${parsed && parsed.version} is not supported; it was left untouched`) };
    }
    return { data: parsed };
  }

  function write(data) {
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
    try {
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fsImpl.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
    } catch (err) {
      try { fsImpl.unlinkSync(tmp); } catch { /* the temporary may never have been created */ }
      throw new TaskStoreError('write_failed', `task storage could not be saved (${err.code || err.message})`);
    }
  }

  return { load, write, file };
}

module.exports = { createJsonFile, TaskStoreError };
