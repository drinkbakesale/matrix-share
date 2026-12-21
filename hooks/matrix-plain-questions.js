#!/usr/bin/env node
// matrix-plain-questions.js — Claude Code hook (PreToolUse, matcher AskUserQuestion|ExitPlanMode)
// In a Matrix session, every question must be answerable by typing. Option pickers and the
// plan-approval dialog only exist in the terminal: Matrix's chat cannot show or answer them, so
// the user had to go to the terminal by hand.
//
// - AskUserQuestion: denied, with an instruction to ask the same thing as plain text.
// - ExitPlanMode: the first call is denied with an instruction to post the plan as text and ask
//   for approval. Once the user has replied after that, the next call is allowed, so plan mode
//   can still be left after a typed "go".
//
// A Matrix session is one running in tmux ($TMUX_PANE set): that is what Matrix streams. Set
// MATRIX_ALLOW_PICKERS=1 to opt a session out. Purely mechanical; no model calls.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { humanPrompt } = require('../server/lib/task-records');

const TAIL_BYTES = 2 * 1024 * 1024;

const ASK_REASON = [
  'This session is driven from Matrix chat, which cannot show option pickers or checkboxes.',
  'Ask the same question(s) as an ordinary text message instead: number the questions, list any',
  'options inline (e.g. "1) A  2) B  3) C"), say which you recommend, invite a free-text answer,',
  'then end your turn and wait for the reply. Do not call AskUserQuestion again in this session.',
].join(' ');

const PLAN_REASON = [
  'This session is driven from Matrix chat, which cannot show the plan-approval dialog.',
  'Post the full plan as an ordinary text message, ask the user to reply "go" to approve or to',
  'say what to change, then end your turn. After the user approves in their reply, call',
  'ExitPlanMode again and it will be allowed.',
].join(' ');

function readTail(file) {
  const root = path.join(os.homedir(), '.claude', 'projects') + path.sep;
  const resolved = path.resolve(file);
  if (!resolved.startsWith(root) || !resolved.endsWith('.jsonl')) return [];
  const fd = fs.openSync(resolved, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const out = [];
    for (const l of lines) { if (l.trim()) { try { out.push(JSON.parse(l)); } catch {} } }
    return out;
  } finally { fs.closeSync(fd); }
}

// True when an earlier ExitPlanMode call (not the current one) was followed by a typed reply.
function approvedSincePlan(records, currentId) {
  let sawEarlierPlan = false;
  for (const rec of records) {
    if (!rec || rec.isSidechain === true) continue;
    if (rec.type === 'assistant' && rec.message && Array.isArray(rec.message.content)) {
      for (const part of rec.message.content) {
        if (part && part.type === 'tool_use' && part.name === 'ExitPlanMode' && part.id !== currentId) sawEarlierPlan = true;
      }
    } else if (sawEarlierPlan && rec.type === 'user' && humanPrompt(rec)) {
      return true;
    }
  }
  return false;
}

function decide(input, env = process.env, read = readTail) {
  if (!env.TMUX_PANE || env.MATRIX_ALLOW_PICKERS === '1') return null;
  if (!input || typeof input !== 'object') return null;
  if (input.tool_name === 'AskUserQuestion') return { decision: 'deny', reason: ASK_REASON };
  if (input.tool_name === 'ExitPlanMode') {
    let records = [];
    try { records = typeof input.transcript_path === 'string' ? read(input.transcript_path) : []; } catch {}
    if (approvedSincePlan(records, input.tool_use_id)) return { decision: 'allow', reason: 'The user approved the plan in Matrix chat.' };
    return { decision: 'deny', reason: PLAN_REASON };
  }
  return null;
}

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { raw += c; });
  process.stdin.on('end', () => {
    try {
      const verdict = decide(JSON.parse(raw));
      if (verdict) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason },
        }));
      }
    } catch (err) {
      process.stderr.write(`matrix-plain-questions: ${err.message}\n`);
    }
  });
}

module.exports = { decide, approvedSincePlan };
