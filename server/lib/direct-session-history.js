'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const MAX_BYTES = 512 * 1024;
const MAX_MESSAGES = 50;
const MAX_MSG_CHARS = 3000;

function encodePath(sessionPath) {
  return sessionPath.replace(/\//g, '-');
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n');
}

function readHistory(sessionPath) {
  const encoded = encodePath(sessionPath);
  const dir = path.join(CLAUDE_PROJECTS_DIR, encoded);

  let entries;
  try { entries = fs.readdirSync(dir); } catch { return { title: null, messages: [], file: null }; }

  const jsonls = entries.filter(f => f.endsWith('.jsonl'));
  if (!jsonls.length) return { title: null, messages: [], file: null };

  let best = null;
  let bestMtime = 0;
  for (const f of jsonls) {
    const full = path.join(dir, f);
    try {
      const mt = fs.statSync(full).mtimeMs;
      if (mt > bestMtime) { bestMtime = mt; best = full; }
    } catch { /* skip */ }
  }
  if (!best) return { title: null, messages: [], file: null };

  let buf;
  try {
    const stat = fs.statSync(best);
    const size = stat.size;
    if (size <= MAX_BYTES) {
      buf = fs.readFileSync(best, 'utf8');
    } else {
      const fd = fs.openSync(best, 'r');
      try {
        const b = Buffer.alloc(MAX_BYTES);
        fs.readSync(fd, b, 0, MAX_BYTES, size - MAX_BYTES);
        buf = b.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) buf = buf.slice(nl + 1);
      } finally { fs.closeSync(fd); }
    }
  } catch { return { title: null, messages: [], file: best }; }

  let title = null;
  const messages = [];

  for (const line of buf.split('\n')) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }

    if (rec.aiTitle && !title) title = rec.aiTitle;

    if (rec.type !== 'user' && rec.type !== 'assistant') continue;
    const msg = rec.message;
    if (!msg) continue;

    const text = extractText(msg.content);
    if (!text.trim()) continue;

    const role = rec.type === 'user' ? 'user' : 'assistant';
    messages.push({ role, text: text.length > MAX_MSG_CHARS ? text.slice(0, MAX_MSG_CHARS) + '…' : text });
  }

  const trimmed = messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
  return { title, messages: trimmed, file: best };
}

module.exports = { readHistory };
