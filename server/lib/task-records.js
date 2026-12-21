'use strict';
// Which Claude Code transcript records are task evidence. Pure functions over one parsed JSONL
// record; the observer handles files, cursors and identity.
//
// Evidence is only:
//   - a prompt the human typed in the main conversation (origin "human"; older transcripts that
//     carry no origin are accepted unless they are one of Claude Code's own wrappers), and
//   - the main agent's FINAL reply of a turn (stop_reason "end_turn"): replies that stop to run
//     a tool are progress, not an answer.
// Never: subagent (sidechain) records, meta records, compaction summaries, tool results,
// task notifications, local command output, API error messages.

const crypto = require('crypto');

const WRAPPERS = /^\s*<(task-notification|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr|user-memory-input)\b/;

function textBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some(b => b && b.type === 'tool_result')) return null;
  const texts = content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text);
  return texts.length ? texts.join('\n') : null;
}

// "/graphify docs" typed as a slash command is a request; "/clear" alone is not.
function slashCommand(text) {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (!name) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  const rest = args ? args[1].trim() : '';
  return rest ? `${name[1].trim()} ${rest}` : null;
}

function humanPrompt(rec) {
  if (rec.isMeta === true || rec.isCompactSummary === true || rec.isVisibleInTranscriptOnly === true) return null;
  // Records a tool produced (its result, or text it injected) are never the human's words.
  if (rec.toolUseResult !== undefined || rec.sourceToolUseID !== undefined || rec.sourceToolAssistantUUID !== undefined) return null;
  if (rec.origin && typeof rec.origin === 'object' && rec.origin.kind !== 'human') return null;
  const msg = rec.message;
  // Only the user role is a human prompt; an omitted role (older transcripts) is still accepted.
  if (!msg || typeof msg !== 'object' || (msg.role !== undefined && msg.role !== 'user')) return null;
  let text = textBlocks(msg.content);
  if (!text || !text.trim()) return null;
  const command = slashCommand(text);
  if (command !== undefined) return command;
  if (WRAPPERS.test(text)) return null;
  return text;
}

function finalReply(rec) {
  if (rec.isApiErrorMessage === true) return null;
  // Synthetic or display-only assistant records are not the agent's answer.
  if (rec.isMeta === true || rec.isCompactSummary === true || rec.isVisibleInTranscriptOnly === true) return null;
  const msg = rec.message;
  if (!msg || typeof msg !== 'object' || msg.role !== 'assistant' || msg.stop_reason !== 'end_turn' || !Array.isArray(msg.content)) return null;
  if (msg.content.some(b => b && b.type === 'tool_result')) return null; // tool output is never the agent's answer
  if (msg.content.some(b => b && b.type === 'tool_use')) return null; // still working, not answering
  if (msg.model === '<synthetic>') return null; // Claude Code's own placeholder, not the model's reply
  const text = msg.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n\n');
  return text.trim() ? text : null;
}

// The event a record contributes, or null. `line` is the record's raw text, used for a stable
// id when the record has no uuid.
function eventFromRecord(rec, line, fallbackAt) {
  if (!rec || typeof rec !== 'object' || rec.isSidechain === true) return null;
  let role;
  let text;
  if (rec.type === 'user') { role = 'user'; text = humanPrompt(rec); }
  else if (rec.type === 'assistant') { role = 'assistant'; text = finalReply(rec); }
  else return null;
  if (!text) return null;
  const id = typeof rec.uuid === 'string' && rec.uuid ? rec.uuid
    : `h:${crypto.createHash('sha256').update(line).digest('hex').slice(0, 32)}`;
  const at = Date.parse(rec.timestamp);
  return { id, role, text, at: Number.isFinite(at) ? at : fallbackAt };
}

function titleFromRecord(rec) {
  return rec && rec.type === 'ai-title' && typeof rec.aiTitle === 'string' ? rec.aiTitle.slice(0, 120) : null;
}

module.exports = { eventFromRecord, titleFromRecord, humanPrompt, finalReply };
