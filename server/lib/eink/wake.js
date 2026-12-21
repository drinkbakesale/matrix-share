// The "hey type" wake phrase for the always-on listener (ported from
// voice-dictation-widget's WakePhrase.swift). Matching is by whole words:
// case and punctuation are ignored, so "Hey, type!" matches while
// "Hey typewriter" and "They type" do not. The phrase only counts at the very
// start of the transcript; a later mention never adds anything.
'use strict';

const WAKE = 'hey type';
const WORD_CHAR = /[\p{L}\p{N}'’]/u;
const CONTENT = /[\p{L}\p{N}]/u;

// Lowercased complete words with where each ends in the original text.
function words(text) {
  const out = [];
  let i = 0;
  const chars = Array.from(text);
  let offset = 0; // code-unit offset of chars[i]
  while (i < chars.length) {
    if (!WORD_CHAR.test(chars[i])) { offset += chars[i].length; i += 1; continue; }
    let raw = '';
    while (i < chars.length && WORD_CHAR.test(chars[i])) { raw += chars[i]; offset += chars[i].length; i += 1; }
    const norm = raw.toLowerCase().replace(/’/g, "'").replace(/^'+|'+$/g, '');
    if (norm) out.push({ text: norm, end: offset });
  }
  return out;
}

const WAKE_TOKENS = words(WAKE).map((w) => w.text);
const hasContent = (text) => CONTENT.test(text);

// Removes the non-speech notes recognisers emit for silence or noise
// ("[BLANK_AUDIO]", "(music)", "*laughs*", "♪") and collapses whitespace.
function clean(raw) {
  let text = String(raw || '');
  for (const re of [/\[[^\]]*\]/g, /\([^)]*\)/g, /\*[^*]*\*/g, /♪[^♪]*♪?/g]) text = text.replace(re, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  return hasContent(text) ? text : '';
}

// Code-unit index just past the leading wake phrase, or -1 when the text does not open with it.
function leadingMatch(text) {
  const ws = words(text).slice(0, WAKE_TOKENS.length);
  if (ws.length !== WAKE_TOKENS.length || !ws.every((w, k) => w.text === WAKE_TOKENS[k])) return -1;
  return ws[ws.length - 1].end;
}

// The words after a leading wake phrase, without the punctuation and space that follow it.
function stripWake(text) {
  const t = String(text || '').trim();
  const end = leadingMatch(t);
  if (end < 0) return t;
  const rest = t.slice(end).replace(/^[^\p{L}\p{N}]+/u, '').trim();
  return hasContent(rest) ? rest : '';
}

// What a transcript means for the listener:
//   { wake: false, text: '' }      no wake phrase: ignore it
//   { wake: true,  text: '' }      the wake phrase alone: the words come next
//   { wake: true,  text: 'words' } the wake phrase and the words to add
// `armed` (the wake phrase was just heard on its own) accepts the words without
// it; a repeated wake phrase is still stripped.
function parse(raw, { armed = false } = {}) {
  const text = clean(raw);
  if (!text) return { wake: false, text: '' };
  const woke = leadingMatch(text) >= 0;
  if (!woke && !armed) return { wake: false, text: '' };
  return { wake: true, text: woke ? stripWake(text) : text };
}

// Whole transcripts recognisers produce from silence or room noise (Whisper
// mostly). Said on their own they are dropped; inside a sentence they stay.
const FILLER = new Set(['thank you', 'thank you so much', 'thanks', 'thanks for watching', 'thank you for watching',
  'thank you so much for watching', 'you', 'bye', 'bye bye', 'subtitles by the amara org community']);

// Listening without the wake phrase: every clip with words is kept, minus
// silence filler; a "hey type" the speaker still says is stripped.
function listen(raw) {
  const text = clean(raw);
  if (!text || FILLER.has(words(text).map((w) => w.text).join(' '))) return '';
  return stripWake(text);
}

module.exports = { WAKE, clean, stripWake, parse, listen, isWake: (t) => leadingMatch(String(t || '').trim()) >= 0 };
