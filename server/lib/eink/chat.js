// The conversation of one Claude Code session, for the RM2's right panel: what the
// user typed and what Claude answered in text, in order. Tool calls, tool output,
// thinking, subagents and Claude Code's own injected blocks are left out. Read from
// the transcript's tail and only re-read when the file has changed.
const path = require('path');

const SCAN_BYTES = 4 * 1024 * 1024;
const MAX_TURNS = 80;
const MAX_TURN_CHARS = 6000;

// What the user typed, or null when the record is not a typed message (tool output,
// slash-command plumbing, hook and reminder blocks Claude Code injects).
function typed(content) {
  let text;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    if (content.some((b) => b && b.type === 'tool_result')) return null;
    text = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  } else return null;
  text = text.trim().replace(/^<bash-input>([\s\S]*)<\/bash-input>$/, '! $1').trim();
  if (!text || text.startsWith('<') || text.startsWith('[Request interrupted')) return null;
  return text;
}

const cap = (s) => (s.length > MAX_TURN_CHARS ? s.slice(0, MAX_TURN_CHARS) + ' …[cut]' : s);

// turns of the transcript text (JSONL); a partial first line from reading a tail is skipped.
function turnsOf(text) {
  const turns = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.isSidechain === true || !rec.message) continue;
    if (rec.type === 'user') {
      if (rec.isMeta === true || rec.isCompactSummary === true) continue;
      const t = typed(rec.message.content);
      if (t) turns.push({ role: 'user', text: cap(t) });
    } else if (rec.type === 'assistant' && Array.isArray(rec.message.content)) {
      const t = rec.message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n')
        .replace(/^\s*Route: [^\n]*\n*/, '').trim(); // the route declaration this setup's hooks ask for, not part of the answer
      if (!t) continue; // only tool use or thinking
      // Everything Claude says between two user messages is one reply, however many tool calls split it.
      const prev = turns[turns.length - 1];
      if (prev && prev.role === 'assistant') prev.text = cap(prev.text + '\n\n' + t);
      else turns.push({ role: 'assistant', text: cap(t) });
    }
  }
  return turns.slice(-MAX_TURNS);
}

// createChat({ linksDir, transcriptRoot, fs }).read(tmuxName) -> { turns, note }.
// note says, in words, why there is no conversation to show; it is never left blank
// when turns is empty.
function createChat({ linksDir, transcriptRoot, fs = require('fs') }) {
  const root = path.resolve(transcriptRoot) + path.sep;
  let cache = { file: '', size: -1, mtime: 0, turns: [] };
  function read(name) {
    if (!name) return { turns: [], note: 'no session selected' };
    if (!linksDir) return { turns: [], note: 'conversation view is not connected on this server' };
    let link;
    try {
      link = JSON.parse(fs.readFileSync(path.join(linksDir, encodeURIComponent(name) + '.json'), 'utf8'));
    } catch (err) {
      return { turns: [], note: err.code === 'ENOENT' ? 'no Claude conversation is linked to this session' : `session link unreadable: ${err.message}` };
    }
    const file = typeof link.transcriptPath === 'string' ? path.resolve(link.transcriptPath) : '';
    if (!file) return { turns: [], note: 'no Claude conversation is linked to this session' };
    if (!file.startsWith(root) || !file.endsWith('.jsonl')) return { turns: [], note: 'the linked transcript is outside the Claude projects folder' };
    let st;
    try { st = fs.statSync(file); } catch (err) {
      return { turns: [], note: err.code === 'ENOENT' ? 'the linked transcript file is missing' : `transcript unreadable: ${err.message}` };
    }
    if (cache.file !== file || cache.size !== st.size || cache.mtime !== st.mtimeMs) {
      const fd = fs.openSync(file, 'r');
      let text;
      try {
        const start = Math.max(0, st.size - SCAN_BYTES);
        const buf = Buffer.alloc(st.size - start);
        const n = fs.readSync(fd, buf, 0, buf.length, start);
        text = buf.subarray(0, n).toString('utf8');
        if (start > 0) text = text.slice(text.indexOf('\n') + 1);
      } finally { fs.closeSync(fd); }
      cache = { file, size: st.size, mtime: st.mtimeMs, turns: turnsOf(text) };
    }
    return { turns: cache.turns, note: cache.turns.length ? '' : 'nothing said in this conversation yet' };
  }
  return { read };
}

module.exports = { createChat, turnsOf };
