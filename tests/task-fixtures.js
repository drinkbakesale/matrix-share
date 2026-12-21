'use strict';
// Fixtures for the task acceptance tests: temporary transcript folders, session-links records
// and Claude Code transcript records shaped like the real ones (origin, stop_reason, uuid).
// The production observer, tracker, analyzer and routes are used as shipped; only the model
// (analyze / the claude CLI) and tmux are replaced.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const uuid = () => crypto.randomUUID();
const conversation = () => crypto.randomUUID();

function sandbox(label = 'tasks') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `matrix-${label}-`));
  const root = path.join(dir, 'claude-projects');
  const links = path.join(dir, 'session-links');
  fs.mkdirSync(path.join(root, '-Users-me-Projects-alpha'), { recursive: true });
  fs.mkdirSync(links, { recursive: true });
  return {
    dir, root, links,
    tasksFile: path.join(dir, 'tasks', 'tasks.json'),
    stateFile: path.join(dir, 'tasks', 'observer.json'),
    transcript(id, folder = '-Users-me-Projects-alpha') {
      fs.mkdirSync(path.join(root, folder), { recursive: true });
      return path.join(root, folder, `${id}.jsonl`);
    },
  };
}

function link(box, { tmux, sessionId, transcriptPath, project = 'alpha', updatedAt = Date.now() }) {
  const file = path.join(box.links, `${encodeURIComponent(tmux)}.json`);
  fs.writeFileSync(file, JSON.stringify({ tmuxSession: tmux, windowId: `@${tmux}`, paneId: `%${tmux}`, transcriptPath, sessionId, cwd: '/x', project, updatedAt }));
  return file;
}

const user = (text, extra = {}) => ({
  type: 'user', uuid: uuid(), isSidechain: false, timestamp: new Date().toISOString(),
  origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...extra,
});
const reply = (text, stop = 'end_turn', extra = {}) => ({
  type: 'assistant', uuid: uuid(), isSidechain: false, timestamp: new Date().toISOString(),
  message: { id: `msg_${uuid()}`, role: 'assistant', stop_reason: stop, content: [{ type: 'text', text }] }, ...extra,
});
const toolResult = text => ({
  type: 'user', uuid: uuid(), isSidechain: false, timestamp: new Date().toISOString(), origin: { kind: 'human' },
  // Tool output can arrive with text blocks beside the result; none of it is the human's request.
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: text }, { type: 'text', text }] },
});
const notification = text => ({
  type: 'user', uuid: uuid(), isSidechain: false, origin: { kind: 'task-notification' }, promptSource: 'system',
  message: { role: 'user', content: `<task-notification>${text}</task-notification>` },
});
const title = text => ({ type: 'ai-title', aiTitle: text });

const line = rec => `${JSON.stringify(rec)}\n`;
function append(file, ...recs) { fs.appendFileSync(file, recs.map(line).join('')); }

// An analyzer standing in for the model: every user message is one small request titled with
// its text; replies complete nothing unless `complete` says so. Records every call.
function scriptedAnalyzer({ complete = () => [], size = () => 'small' } = {}) {
  const calls = [];
  const analyze = async (event, context) => {
    calls.push({ event: { ...event }, context });
    if (event.role === 'user') return { requests: [{ title: event.text.split('\n')[0].slice(0, 150), size: size(event) }], completions: [] };
    return { requests: [], completions: complete(event, context) };
  };
  return { analyze, calls };
}

// A copy of fs whose writes or renames can be made to fail on demand.
function faultyFs({ failRename = () => false, failWrite = () => false } = {}) {
  return {
    ...fs,
    writeFileSync(file, ...rest) { if (failWrite(file)) { const e = new Error('disk full'); e.code = 'ENOSPC'; throw e; } return fs.writeFileSync(file, ...rest); },
    renameSync(from, to) { if (failRename(to)) { const e = new Error('rename refused'); e.code = 'EIO'; throw e; } return fs.renameSync(from, to); },
  };
}

// A copy of fs whose reads can come back short — fewer bytes than were asked for, as a real
// read may — for the reads `when` selects. Both the promise and the synchronous read are
// affected, so the fault lands whichever one the code under test uses.
function shortReadFs({ when = () => false } = {}) {
  const asked = length => (when(length) ? Math.max(1, length - 1) : length);
  const base = fs.promises;
  return {
    ...fs,
    readSync(fd, buf, offset, length, position) { return fs.readSync(fd, buf, offset, asked(length), position); },
    promises: {
      ...base,
      async open(file, flags) {
        const handle = await base.open(file, flags);
        return {
          stat: (...a) => handle.stat(...a), // the real identity of the file: only reads are faulty
          read: (buf, offset, length, position) => handle.read(buf, offset, asked(length), position),
          close: () => handle.close(),
        };
      },
    },
  };
}

module.exports = { sandbox, link, user, reply, toolResult, notification, title, line, append, scriptedAnalyzer, faultyFs, shortReadFs, uuid, conversation };
