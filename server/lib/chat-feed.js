'use strict';
// The conversational view of a Claude session: the human's prompts, Claude's own words, and one
// status line saying what Claude is doing and since when. Built mechanically from the session's
// Claude Code transcript (no model calls), which the matrix-project-tag hook links to the tmux
// session in <MATRIX_HOME>/session-links/<session>.json.
//
// Change detection, in order of what normally catches a change:
//   1. fs.watch on the transcript: the OS reports each append, so a new line is pushed at once.
//   2. poke(session): the Claude Code hook (UserPromptSubmit / PostToolUse / Stop) tells the
//      server directly, so a missed watch event is caught at the next hook.
//   3. a backstop timer that only compares the file size (and the link's transcript path, which
//      changes after /clear), so a dropped event costs at most BACKSTOP_MS.
// Every path ends in the same refresh(), which reads only the bytes past its cursor.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { humanPrompt } = require('./task-records');

const BACKSTOP_MS = 10000;
const WATCH_DEBOUNCE_MS = 40;
const INITIAL_TAIL_BYTES = 4 * 1024 * 1024;
const INITIAL_ITEMS = 200;
const MAX_TEXT_CHARS = 20000;

// ── Record → chat ────────────────────────────────────────────────────────────

function base(p) { return typeof p === 'string' && p ? path.basename(p) : ''; }
function clip(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

// The plain-English line for what a tool call is doing. Mechanical: Bash already carries a
// human description, and file tools name their file.
function describeTool(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  switch (name) {
    case 'Bash': return clip(i.description || 'Running a command', 80);
    case 'Read': return `Reading ${base(i.file_path) || 'a file'}`;
    case 'Edit': case 'MultiEdit': return `Editing ${base(i.file_path) || 'a file'}`;
    case 'Write': return `Writing ${base(i.file_path) || 'a file'}`;
    case 'NotebookEdit': return `Editing ${base(i.notebook_path) || 'a notebook'}`;
    case 'Grep': case 'Glob': return 'Searching the code';
    case 'WebSearch': return clip(`Searching the web${i.query ? ': ' + i.query : ''}`, 80);
    case 'WebFetch': return 'Reading a web page';
    case 'Agent': case 'Task': return clip(`Running a helper${i.description ? ': ' + i.description : ''}`, 80);
    case 'Skill': return `Loading ${i.skill || 'a skill'}`;
    case 'AskUserQuestion': return 'Asking you a question';
    case 'ExitPlanMode': return 'Presenting a plan';
    case 'TodoWrite': return 'Updating its to-do list';
  }
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name || '');
  if (mcp) return `Using ${mcp[1].replace(/^plugin_[^_]+_/, '').replace(/[-_]+/g, ' ')}`;
  return `Using ${name || 'a tool'}`;
}

// The text of a picker question (used only to recognise a real one).
function questionText(input) {
  const qs = input && Array.isArray(input.questions) ? input.questions : [];
  return qs.map(q => {
    const opts = Array.isArray(q.options) ? q.options.map((o, n) => `  ${n + 1}. ${o.label}${o.description ? ' — ' + o.description : ''}`) : [];
    return [q.question, ...opts].filter(Boolean).join('\n');
  }).join('\n\n');
}

function isNarration(part) {
  if (typeof part.thinking !== 'string' || !part.thinking.trim() || typeof part.signature !== 'string') return false;
  try { return Buffer.from(part.signature.slice(0, 64), 'base64').includes('narration'); } catch { return false; }
}

// Pasted text is wrapped as <pasted_content id="..">…</pasted_content>: show the words, not tags.
function cleanUserText(text) {
  return String(text).replace(/<\/?pasted_content\b[^>]*>/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

function at(rec, fallback) { const t = Date.parse(rec && rec.timestamp); return Number.isFinite(t) ? t : fallback; }

// Folds records into bubbles and a status. state: idle | working | waiting.
function createChatState() {
  const items = [];
  const status = { state: 'idle', activity: '', since: 0, updatedAt: 0 };
  let seq = 0;

  function push(role, text, ts, id) {
    text = String(text);
    if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + '\n…';
    const item = { id: id || `c${++seq}`, role, text, at: ts };
    items.push(item);
    return item;
  }

  // Returns { items: [new bubbles], statusChanged }.
  function apply(rec, now = Date.now()) {
    const out = { items: [], statusChanged: false };
    if (!rec || typeof rec !== 'object' || rec.isSidechain === true) return out;
    const ts = at(rec, now);
    const setStatus = (state, activity, since) => {
      if (status.state === state && status.activity === activity && status.since === since) return;
      Object.assign(status, { state, activity, since, updatedAt: ts });
      out.statusChanged = true;
    };

    if (rec.type === 'user') {
      const said = humanPrompt(rec);
      if (said && !/^\s*Base directory for this skill:/.test(said)) {
        const text = cleanUserText(said);
        if (text && !/^\[Request interrupted by user/.test(text)) {
          out.items.push(push('user', text, ts, rec.uuid));
          setStatus('working', 'Reading your message', ts);
        }
      }
      return out;
    }

    if (rec.type === 'assistant') {
      const msg = rec.message;
      if (!msg || !Array.isArray(msg.content) || rec.isApiErrorMessage === true || msg.model === '<synthetic>') return out;
      const since = status.state === 'working' ? status.since : ts;
      let activity = status.state === 'working' ? status.activity : 'Thinking';
      msg.content.forEach((part, n) => {
        if (!part || typeof part !== 'object') return;
        const id = rec.uuid ? `${rec.uuid}:${n}` : undefined;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          out.items.push(push('assistant', part.text.trim(), ts, id));
          activity = 'Thinking';
        } else if (part.type === 'tool_use') {
          // Picker questions and the plan dialog are not shown: in a Matrix (tmux) session the
          // matrix-plain-questions hook denies them and Claude re-asks in plain text, which
          // arrives as an ordinary bubble. Showing the denied call too would ask twice.
          if (part.name === 'AskUserQuestion' && questionText(part.input)) activity = 'Asking you a question';
          if (part.name !== 'AskUserQuestion') activity = describeTool(part.name, part.input);
        } else if (part.type === 'thinking') {
          // Claude Code sometimes stores a message written to the user as a "narration" block
          // (a thinking block whose signature is tagged narration) instead of as text. Those are
          // meant for the user, so they are shown; real reasoning is never shown.
          if (isNarration(part)) out.items.push(push('assistant', part.thinking.trim(), ts, id));
          activity = 'Thinking';
        }
      });
      if (msg.stop_reason === 'end_turn') setStatus('waiting', '', ts);
      else setStatus('working', activity, since);
      return out;
    }

    // Claude Code writes turn_duration when a turn ends, including an interrupted one.
    if (rec.type === 'system' && rec.subtype === 'turn_duration') setStatus('waiting', '', status.since || ts);
    return out;
  }

  return { apply, items, status };
}

// ── Transcript follower ─────────────────────────────────────────────────────

const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects') + path.sep;

function safeTranscriptPath(p, root = PROJECTS_ROOT) {
  if (typeof p !== 'string' || !p) return null;
  const resolved = path.resolve(p);
  return resolved.startsWith(root) && resolved.endsWith('.jsonl') ? resolved : null;
}

const feedsBySession = new Map();   // session -> Set<feed>, for poke()

// onReset({items, status}) replaces the client's chat; onUpdate({items, status}) appends.
// onReset with available:false means there is no linked transcript (yet).
function createChatFeed({
  session, linksDir, onReset, onUpdate,
  fsImpl = fs, watch = fs.watch, setTimer = setInterval, clearTimer = clearInterval,
  projectsRoot = PROJECTS_ROOT, backstopMs = BACKSTOP_MS,
}) {
  const linkFile = path.join(linksDir, encodeURIComponent(session) + '.json');
  let file = null;
  let offset = 0;
  let carry = '';
  let state = null;
  let watcher = null;
  let debounce = null;
  let closed = false;
  let announcedUnavailable = false;

  function readLink() {
    try { return safeTranscriptPath(JSON.parse(fsImpl.readFileSync(linkFile, 'utf8')).transcriptPath, projectsRoot); }
    catch { return null; }
  }

  function stopWatch() {
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
  }

  function startWatch() {
    stopWatch();
    try {
      watcher = watch(file, () => {
        if (debounce) return;
        debounce = setTimeout(() => { debounce = null; refresh(); }, WATCH_DEBOUNCE_MS);
      });
      if (watcher && watcher.on) watcher.on('error', () => stopWatch());   // backstop takes over
    } catch { watcher = null; }
  }

  function readRange(start, end) {
    const fd = fsImpl.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(end - start);
      fsImpl.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf8');
    } finally { fsImpl.closeSync(fd); }
  }

  function feed(text, now) {
    const lines = (carry + text).split('\n');
    carry = lines.pop();   // a line still being written waits for its newline
    const added = [];
    let statusChanged = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const r = state.apply(rec, now);
      added.push(...r.items);
      if (r.statusChanged) statusChanged = true;
    }
    return { added, statusChanged };
  }

  function reset() {
    file = readLink();
    stopWatch();
    carry = '';
    state = createChatState();
    if (!file) {
      offset = 0;
      if (!announcedUnavailable) { announcedUnavailable = true; onReset({ available: false, items: [], status: state.status }); }
      return;
    }
    announcedUnavailable = false;
    let size = 0;
    try { size = fsImpl.statSync(file).size; } catch { size = 0; }
    const start = Math.max(0, size - INITIAL_TAIL_BYTES);
    offset = size;
    if (size > start) {
      let text = readRange(start, size);
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);   // drop the partial first line
      feed(text, Date.now());
    }
    startWatch();
    onReset({ available: true, items: state.items.slice(-INITIAL_ITEMS), status: { ...state.status } });
  }

  function refresh() {
    if (closed) return;
    try {
      const linked = readLink();
      if (linked !== file) return reset();          // first link, or /clear started a new transcript
      if (!file) return;
      const size = fsImpl.statSync(file).size;
      if (size < offset) return reset();            // rewritten
      if (size === offset) return;
      const text = readRange(offset, size);
      offset = size;
      const { added, statusChanged } = feed(text, Date.now());
      if (added.length || statusChanged) onUpdate({ available: true, items: added, status: { ...state.status } });
    } catch {
      // A transient read failure: the next watch event, poke or backstop retries from the same cursor.
    }
  }

  const self = { refresh, session };
  if (!feedsBySession.has(session)) feedsBySession.set(session, new Set());
  feedsBySession.get(session).add(self);
  try { reset(); } catch { onReset({ available: false, items: [], status: { state: 'idle', activity: '', since: 0 } }); }
  const backstop = setTimer(refresh, backstopMs);
  if (backstop && backstop.unref) backstop.unref();

  self.close = () => {
    closed = true;
    stopWatch();
    if (debounce) clearTimeout(debounce);
    clearTimer(backstop);
    const set = feedsBySession.get(session);
    if (set) { set.delete(self); if (!set.size) feedsBySession.delete(session); }
  };
  return self;
}

// A hook reported activity in `session`: re-read now rather than wait for the watcher.
function poke(session) {
  const set = feedsBySession.get(session);
  if (!set) return 0;
  for (const f of set) f.refresh();
  return set.size;
}

module.exports = { createChatState, createChatFeed, describeTool, isNarration, poke, safeTranscriptPath, BACKSTOP_MS };
