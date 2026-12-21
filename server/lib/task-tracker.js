'use strict';
// The durable task lifecycle behind Matrix's Tasks panel.
//
// One canonical record per task. Project and session lists are views over the same records,
// never separately editable copies. The lifecycle:
//
//   a human prompt   -> captured durably first, as a provisional open task titled with the
//                       prompt itself; then interpreted (split into several tasks, folded into
//                       an earlier one as a refinement, or hidden as not-a-request)
//   a final reply    -> may complete tasks of the SAME conversation it names: a small task
//                       becomes done, a large or unknown one awaits the user's confirmation
//   the user's Yes   -> done;  Not yet -> open again, and that completion never re-prompts
//
// Interpretation is the injected `analyze(event, context)` boundary (a model in production).
// Everything it proposes is validated here, deterministically: a proposal can never create
// tasks from a reply, complete from a prompt, reach another conversation, shrink a large task
// below confirmation, or overwrite a later human decision. Its failure leaves the raw
// request open and visible, and the event is retried later.
//
// Ordering: every captured event gets a sequence number. A task remembers the sequence of the
// last thing that changed what "done" means for it (its creation, a refinement, the user's
// decision); evidence older than that is stale and ignored.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createJsonFile, TaskStoreError } = require('./task-store');

const VERSION = 1;
const SIZES = Object.freeze(['small', 'unknown', 'large']); // ordered by how much confirmation they need
const ROLES = Object.freeze(['user', 'assistant']);
const MAX_ID = 200;
const MAX_TITLE = 200;
const UNREAD_PREVIEW = 4000; // characters of a partly read request shown in the panel
// Longer texts are kept whole in a private file beside the store; the document holds the head
// (far more than the analyzer reads), so one huge paste is not rewritten on every save.
const INLINE_TEXT = 256 * 1024;
const MAX_REQUESTS = 12;
const RETRY_DELAYS_MS = Object.freeze([5000, 30000, 120000, 600000, 1800000, 3600000]);
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

class TaskConflictError extends Error {
  constructor(message) { super(message); this.name = 'TaskConflictError'; this.code = 'conflict'; }
}
class TaskInputError extends Error {
  constructor(message) { super(message); this.name = 'TaskInputError'; this.code = 'invalid'; }
}

const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const eventKey = (conversationId, id) => `${conversationId}\u0000${id}`;
const sizeRank = size => SIZES.indexOf(size);
const clean = text => String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');

// The title a request has before (or without) interpretation: its own first line.
// Lines that are only a wrapper tag (e.g. <pasted_content id="...">) are skipped.
function fallbackTitle(text) {
  const lines = clean(text).split('\n').map(l => l.trim()).filter(Boolean);
  const line = lines.find(l => !/^<\/?[\w-]+(\s[^<>]*)?>$/.test(l)) || lines[0] || '(empty request)';
  return shorten(line, 120);
}

// A long title is cut at a word, not refused: its length is no reason to drop the request.
function shorten(text, max) {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf(' ', max - 1);
  return `${text.slice(0, cut > max / 2 ? cut : max - 1)}…`;
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object') throw new TaskInputError('event must be an object');
  const { id, role, conversationId, projectId, text, at } = event;
  if (!isText(id, MAX_ID)) throw new TaskInputError('event id is missing or too long');
  if (!isText(conversationId, MAX_ID)) throw new TaskInputError('event conversationId is missing or too long');
  if (typeof role !== 'string') throw new TaskInputError('event role is missing');
  if (typeof text !== 'string') throw new TaskInputError('event text is missing');
  const project = typeof projectId === 'string' && projectId && projectId.length <= MAX_ID ? projectId : null;
  return {
    id, role, conversationId, projectId: project,
    text, // kept whole: the analyzer reads a bounded part, the rest must stay recoverable
    at: Number.isFinite(at) ? at : Date.now(),
  };
}

// What the analyzer may say, checked before anything is applied. Anything else is a failure,
// which keeps the raw request and retries; it never closes or creates anything.
function validateProposal(raw, role, eligible) {
  if (!raw || typeof raw !== 'object') throw new Error('analysis is not an object');
  const requests = raw.requests === undefined ? [] : raw.requests;
  const completions = raw.completions === undefined ? [] : raw.completions;
  if (!Array.isArray(requests) || !Array.isArray(completions)) throw new Error('analysis requests/completions must be arrays');
  if (requests.length > MAX_REQUESTS) throw new Error('analysis proposed too many requests');
  // `wholeMessageJudged` says the analyzer judged the entire message in one piece; only such a
  // judgment may close anything. The interpretation boundary is {requests, completions}, so an
  // analyzer that says nothing about it judged one whole message: the field has to be an explicit
  // false to withhold a completion. The shipped adapter always states it.
  const out = { requests: [], completions: [], truncated: raw.truncated === true,
    wholeMessageJudged: raw.wholeMessageJudged !== false,
    readChars: Number.isInteger(raw.readChars) && raw.readChars >= 0 ? raw.readChars : null };
  for (const req of requests) {
    if (!req || typeof req !== 'object') throw new Error('analysis request is not an object');
    const title = typeof req.title === 'string' ? shorten(clean(req.title).trim(), MAX_TITLE) : '';
    if (!title) throw new Error('analysis request title is empty');
    if (!SIZES.includes(req.size)) throw new Error(`analysis request size "${req.size}" is not small, large or unknown`);
    if (req.refinesTaskId !== undefined && req.refinesTaskId !== null && !eligible.has(req.refinesTaskId)) {
      throw new Error('analysis refers to a task outside this conversation');
    }
    out.requests.push({ title, size: req.size, refinesTaskId: req.refinesTaskId || null });
  }
  for (const id of completions) {
    if (typeof id !== 'string' || !eligible.has(id)) throw new Error('analysis completes a task outside this conversation');
    if (!out.completions.includes(id)) out.completions.push(id);
  }
  if (role === 'user' && out.completions.length) throw new Error('a prompt cannot complete tasks');
  if (role === 'assistant' && out.requests.length) out.requests = []; // a reply never creates work
  return out;
}

// Tasks of a conversation with no new message for this long are listed as older (2026-11-10: 8 days).
const ARCHIVE_DAYS = 8;

async function createTaskTracker({ file, analyze, now = Date.now, fsImpl, newId, archiveDays = ARCHIVE_DAYS } = {}) {
  if (typeof analyze !== 'function') throw new TaskInputError('createTaskTracker needs an analyze function');
  const store = createJsonFile({ file, version: VERSION, fsImpl });
  const makeId = newId || (() => `t_${crypto.randomBytes(8).toString('hex')}`);
  const loaded = store.load();
  const unavailable = loaded.error || null;
  let doc = loaded.data || { version: VERSION, seq: 0, revision: 0, tasks: {}, events: {} };
  let lastError = null;

  // Mutations are serialised; each one is written whole before it becomes the live state, so a
  // failed write leaves both the file and memory exactly as they were.
  let chain = Promise.resolve();
  function locked(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }
  function ensureAvailable() {
    if (unavailable) throw new TaskStoreError('unavailable', unavailable.message);
  }
  function mutate(fn) {
    ensureAvailable();
    const draft = structuredClone(doc);
    const result = fn(draft);
    draft.revision += 1;
    store.write(draft);
    doc = draft;
    return result;
  }
  function newTask(d, ev, title, size) {
    const id = makeId();
    d.tasks[id] = {
      id, title, conversationId: ev.conversationId, projectId: ev.projectId, size, status: 'open', revision: 1,
      createdAt: ev.at, updatedAt: now(), createdSeq: ev.seq, guardSeq: ev.seq, sources: [ev.key],
      analysis: 'pending', excluded: null, completion: null, rejections: [], confirmedAt: null,
    };
    return d.tasks[id];
  }
  function touch(task) { task.revision += 1; task.updatedAt = now(); }

  const rawDir = () => path.join(path.dirname(file), 'raw');

  // Writes a long text whole to raw/<hash>.txt (0600, atomic) and returns that file name.
  function keepWhole(key, text) {
    const disk = fsImpl || fs;
    const dir = rawDir();
    const name = `${crypto.createHash('sha256').update(key).digest('hex')}.txt`;
    const target = path.join(dir, name);
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      disk.mkdirSync(dir, { recursive: true, mode: 0o700 });
      disk.writeFileSync(tmp, text, { mode: 0o600 });
      disk.renameSync(tmp, target);
    } catch (err) {
      try { disk.unlinkSync(tmp); } catch { /* never created */ }
      throw new TaskStoreError('write_failed', `task storage could not be saved (${err.code || err.message})`);
    }
    return name;
  }

  // The whole text of one event, as the person actually wrote it. A text too long to keep inside
  // the document was written beside it at capture; the document holds only its head, so every
  // reader that must see the request itself — the analyzer, and the unread remainder shown in the
  // panel — reads the kept file back here instead of judging the head and calling it the message.
  async function wholeText(rec) {
    if (!rec || !rec.textFile) return typeof rec.text === 'string' ? rec.text : '';
    const disk = fsImpl || fs;
    const at = path.join(rawDir(), rec.textFile);
    try {
      return disk.promises && disk.promises.readFile ? await disk.promises.readFile(at, 'utf8') : disk.readFileSync(at, 'utf8');
    } catch (err) {
      // Never silently analyse the head as if it were the message: this is a read failure, so
      // the request stays open and visible and the event is retried.
      throw new TaskStoreError('unreadable', `the stored request text could not be read (${err.code || err.message})`);
    }
  }

  // The unread remainder of a partly read request, read back from the kept file in a bounded
  // window: enough to fill the preview, never the whole of a very large paste on every snapshot.
  // UTF-8 uses at most 4 bytes per UTF-16 code unit, so that many bytes always cover the window.
  function unreadTail(rec, from) {
    if (!rec) return '';
    const head = typeof rec.text === 'string' ? rec.text : '';
    if (!rec.textFile) return head.slice(from);
    const disk = fsImpl || fs;
    const want = (from + UNREAD_PREVIEW) * 4;
    let fd;
    try {
      fd = disk.openSync(path.join(rawDir(), rec.textFile), 'r');
      const buf = Buffer.alloc(want);
      const n = disk.readSync(fd, buf, 0, want, 0);
      return new TextDecoder('utf-8').decode(buf.subarray(0, n)).slice(from);
    } catch {
      return head.slice(from); // the character count still shows the gap
    } finally {
      if (fd !== undefined) try { disk.closeSync(fd); } catch { /* already closed */ }
    }
  }

  // Durably records new events (one write for the batch). A prompt immediately becomes a
  // provisional open task. Returns the keys of the authored events, new or already known.
  function capture(events) {
    return locked(() => {
      ensureAvailable();
      const list = events.map(normalizeEvent).filter(ev => ROLES.includes(ev.role));
      const fresh = list.filter(ev => !doc.events[eventKey(ev.conversationId, ev.id)]);
      if (fresh.length) {
        // Whole texts reach disk before the event that refers to them.
        const kept = new Map(fresh.filter(ev => ev.text.length > INLINE_TEXT)
          .map(ev => [eventKey(ev.conversationId, ev.id), keepWhole(eventKey(ev.conversationId, ev.id), ev.text)]));
        mutate(d => {
          for (const ev of fresh) {
            const key = eventKey(ev.conversationId, ev.id);
            if (d.events[key]) continue;
            d.seq += 1;
            const rec = { key, ...ev, seq: d.seq, state: 'pending', attempts: 0, nextAttemptAt: 0, lastError: null, taskId: null };
            if (kept.has(key)) { rec.textFile = kept.get(key); rec.textLength = ev.text.length; rec.text = ev.text.slice(0, INLINE_TEXT); }
            if (ev.role === 'user') rec.taskId = newTask(d, rec, fallbackTitle(ev.text), 'unknown').id;
            d.events[key] = rec;
          }
        });
      }
      return list.map(ev => eventKey(ev.conversationId, ev.id));
    });
  }

  // One event that produced no decision: counted by health, its text kept whole (it exists
  // nowhere else), and retried only when a retry could answer differently.
  async function markNotInterpreted(key, message, { retry }) {
    lastError = { at: now(), message };
    await locked(() => mutate(d => {
      const r = d.events[key];
      if (!r || r.state === 'applied') return;
      r.attempts += 1;
      r.state = 'failed';
      r.lastError = message;
      r.nextAttemptAt = retry && r.attempts < MAX_ATTEMPTS ? now() + RETRY_DELAYS_MS[r.attempts - 1] : null;
      if (r.taskId && d.tasks[r.taskId] && d.tasks[r.taskId].analysis === 'pending') d.tasks[r.taskId].analysis = 'failed';
    }));
  }

  // Interprets one captured event and applies the validated result. Safe to call again: an
  // applied event is never analysed twice.
  async function process(key) {
    const prepared = await locked(() => {
      ensureAvailable();
      const rec = doc.events[key];
      if (!rec || rec.state === 'applied') return null;
      const tasks = Object.values(doc.tasks).filter(t => t.conversationId === rec.conversationId && !t.excluded
        && (rec.role === 'user' ? t.id !== rec.taskId : t.status === 'open'));
      const context = {
        tasks: tasks.map(t => ({ id: t.id, title: t.title, size: t.size, status: t.status })),
      };
      return { rec: structuredClone(rec), context, eligible: new Set(tasks.map(t => t.id)) };
    });
    if (!prepared) return { status: 'applied' };
    const { rec, context, eligible } = prepared;
    let proposal;
    try {
      // The whole message, not the head the document keeps: a request written past that head
      // would otherwise be handed to nobody and become no task.
      const event = { id: rec.id, role: rec.role, conversationId: rec.conversationId, projectId: rec.projectId, text: await wholeText(rec), at: rec.at };
      proposal = validateProposal(await analyze(event, context), rec.role, eligible);
    } catch (err) {
      const message = String((err && err.message) || err).slice(0, 300);
      await markNotInterpreted(key, message, { retry: true });
      return { status: 'failed', error: message };
    }
    // A reply judged in parts decides nothing (see applyCompletions). It is recorded like any
    // other message that could not be interpreted — counted by health, its text kept whole — so
    // the panel shows that this conversation has evidence nobody read, instead of a silent
    // nothing. Retrying would only reach the same abstention, so it is not retried.
    if (rec.role === 'assistant' && !proposal.wholeMessageJudged) {
      const message = 'this reply was too long to judge in one piece, so nothing was closed from it';
      await markNotInterpreted(key, message, { retry: false });
      return { status: 'abstained', error: message };
    }
    return locked(() => mutate(d => {
      const r = d.events[key];
      if (!r || r.state === 'applied') return { status: 'applied' };
      const result = r.role === 'user' ? applyRequests(d, r, proposal) : applyCompletions(d, r, proposal);
      r.state = 'applied';
      r.lastError = null;
      r.nextAttemptAt = null;
      // The tasks now carry what was asked, so the text goes; a partly read request keeps it whole,
      // because its unread remainder exists nowhere else.
      if (!proposal.truncated) r.text = null;
      r.result = result;
      return { status: 'applied', ...result };
    }));
  }

  function applyRequests(d, r, proposal) {
    const provisional = d.tasks[r.taskId];
    const created = [];
    const refined = [];
    let usedProvisional = false;
    for (const req of proposal.requests) {
      const target = req.refinesTaskId && d.tasks[req.refinesTaskId];
      if (target && target.conversationId === r.conversationId && !target.excluded) {
        if (r.seq <= target.guardSeq) continue; // a later refinement or human decision already superseded this
        target.title = req.title;
        if (sizeRank(req.size) > sizeRank(target.size)) target.size = req.size; // grows, never shrinks
        if (target.status !== 'open') { target.status = 'open'; target.completion = null; target.confirmedAt = null; }
        target.guardSeq = r.seq;
        if (!target.sources.includes(r.key)) target.sources.push(r.key);
        target.analysis = 'analyzed';
        touch(target);
        refined.push(target.id);
        continue;
      }
      if (!usedProvisional && provisional && !proposal.truncated) {
        usedProvisional = true;
        provisional.title = req.title;
        // A provisional that was already completed while it awaited analysis keeps its status;
        // its size may still only grow.
        if (provisional.status === 'open' || sizeRank(req.size) > sizeRank(provisional.size)) provisional.size = req.size;
        provisional.analysis = 'analyzed';
        touch(provisional);
        created.push(provisional.id);
      } else {
        const task = newTask(d, r, req.title, req.size);
        task.analysis = 'analyzed';
        created.push(task.id);
      }
    }
    if (provisional && proposal.truncated) {
      // Only part was read: what was read became tasks of its own above; the original request
      // stays an unresolved task holding the unread remainder, so nothing after the cap is lost.
      provisional.partial = true;
      provisional.unreadFrom = proposal.readChars === null ? 0 : proposal.readChars;
      provisional.analysis = 'partial';
      touch(provisional);
    } else if (provisional && !usedProvisional) {
      provisional.excluded = { reason: proposal.requests.length ? 'merged' : 'not_a_request', at: now() };
      provisional.analysis = 'analyzed';
      touch(provisional);
    }
    return { created, refined };
  }

  function applyCompletions(d, r, proposal) {
    const completed = [];
    // Nothing closes on a judgment of part of a reply, however the proposal arrived here: a
    // later part may contradict an earlier one, and past the analyzer's cap the rest of the
    // reply was never read. The task stays open and the reply stays stored.
    if (!proposal.wholeMessageJudged) return { completed, abstained: 'partial_reply' };
    for (const id of proposal.completions) {
      const task = d.tasks[id];
      if (!task || task.conversationId !== r.conversationId || task.excluded || task.status !== 'open') continue;
      if (r.seq <= task.guardSeq) continue; // older than the task's latest requirement or decision
      if (task.rejections.some(x => x.eventKey === r.key)) continue;
      task.status = task.size === 'small' ? 'done' : 'awaiting_confirmation';
      task.completion = { eventKey: r.key, at: r.at, seq: r.seq };
      touch(task);
      completed.push(task.id);
    }
    return { completed };
  }

  async function ingest(event) {
    const [key] = await capture([event]);
    if (!key) return { status: 'ignored' }; // tool and system text never touches tasks
    return process(key);
  }

  function confirm({ taskId, accepted, revision } = {}) {
    return locked(() => {
      ensureAvailable();
      if (typeof taskId !== 'string' || typeof accepted !== 'boolean' || !Number.isInteger(revision)) {
        throw new TaskInputError('confirm needs taskId, accepted (true/false) and revision');
      }
      const task = doc.tasks[taskId];
      if (!task || task.excluded) throw new TaskConflictError('no such task');
      if (task.status !== 'awaiting_confirmation') throw new TaskConflictError('this task is not waiting for confirmation');
      if (task.revision !== revision) throw new TaskConflictError('this task changed since it was shown; look again');
      return mutate(d => {
        const t = d.tasks[taskId];
        if (accepted) {
          t.status = 'done';
          t.confirmedAt = now();
        } else {
          t.status = 'open';
          t.rejections.push({ eventKey: t.completion && t.completion.eventKey, at: now() });
          t.completion = null;
        }
        t.guardSeq = d.seq; // evidence captured before this decision can no longer re-prompt
        touch(t);
        return publicTask(t);
      });
    });
  }

  function publicTask(t) {
    let unread = null;
    if (t.partial) {
      const ev = doc.events[t.sources[0]];
      const rest = unreadTail(ev, t.unreadFrom || 0);
      const total = ev && Number.isInteger(ev.textLength) ? ev.textLength : (ev && typeof ev.text === 'string' ? ev.text.length : 0);
      unread = { chars: Math.max(0, total - (t.unreadFrom || 0)), preview: rest.slice(0, UNREAD_PREVIEW) };
    }
    return {
      unread,
      id: t.id, title: t.title, conversationId: t.conversationId, projectId: t.projectId, size: t.size,
      status: t.status, revision: t.revision, createdAt: t.createdAt, updatedAt: t.updatedAt,
      analysis: t.analysis, partial: t.partial === true, completedAt: t.completion ? t.completion.at : null,
      confirmedAt: t.confirmedAt, rejected: t.rejections.length,
    };
  }

  function health() {
    let pending = 0; let retrying = 0; let failed = 0;
    for (const r of Object.values(doc.events)) {
      if (r.state === 'pending') pending += 1;
      else if (r.state === 'failed' && r.nextAttemptAt !== null) retrying += 1;
      else if (r.state === 'failed') failed += 1;
    }
    return { pending, retrying, failed, lastError };
  }

  // When each conversation last had a message (its newest captured event).
  function lastActivity() {
    const at = {};
    for (const r of Object.values(doc.events)) {
      if (Number.isFinite(r.at) && !(at[r.conversationId] >= r.at)) at[r.conversationId] = r.at;
    }
    return at;
  }

  async function snapshot() {
    ensureAvailable();
    const at = lastActivity();
    const cutoff = now() - archiveDays * 86400000;
    const tasks = Object.values(doc.tasks).filter(t => !t.excluded).map(t => {
      const lastActiveAt = at[t.conversationId] || t.createdAt || null;
      return { ...publicTask(t), lastActiveAt, archived: Number.isFinite(lastActiveAt) && lastActiveAt < cutoff };
    });
    return { tasks, revision: doc.revision, health: health(), archiveDays };
  }

  // Events to (re)interpret now: never processed (e.g. captured before a restart) or failed
  // with a retry that has come due. In capture order, so a conversation reads forwards.
  function due() {
    if (unavailable) return [];
    const t = now();
    return Object.values(doc.events)
      .filter(r => r.state === 'pending' || (r.state === 'failed' && r.nextAttemptAt !== null && r.nextAttemptAt <= t))
      .sort((a, b) => a.seq - b.seq)
      .map(r => ({ key: r.key, conversationId: r.conversationId }));
  }

  return {
    ingest, capture, process, confirm, snapshot, due, health,
    get unavailable() { return unavailable; },
    get revision() { return doc.revision; },
  };
}

module.exports = {
  createTaskTracker, validateProposal, fallbackTitle, ARCHIVE_DAYS, TaskConflictError, TaskInputError, TaskStoreError, SIZES, INLINE_TEXT,
};
