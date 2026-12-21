'use strict';
// Reads the published-artifact link out of a SUCCESSFUL Claude `Artifact` tool call.
//
// Only the tool RESPONSE is evidence. Never the prompt, the tool input's URL, file contents or free
// text: a URL is accepted only from a structured value, in one of these shapes -
//     { url, title }                      { artifact: { url, title } }
//     { content: [ { type: "text", text: "<JSON of either shape>" }, ... ] }
// - and only when it is exactly https://claude.ai/public/artifacts/<id> or /artifacts/<id>
// (path, query and fragment kept). Failure flags win over any URL; a missing, ambiguous (two
// different URLs) or unsupported response yields nothing. A published URL is never constructed from
// an id. This is deterministic parsing, not inference, and it does not prove every Claude client
// emits Artifact events - only that these shapes are captured and everything else is refused.

const { parseHttpUrl } = require('./locators');

const MAX_TEXT = 64 * 1024;
const MAX_BLOCKS = 8;
const MAX_TITLE = 200;

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function failed(o) { return !!(o.error || o.is_error === true || o.isError === true || o.success === false); }

// -> canonical URL string, or null.
function validateArtifactUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u;
  try { u = parseHttpUrl(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'claude.ai' || u.port !== '' || u.username || u.password) return null;
  const m = /^\/(?:public\/)?artifacts\/([^/]+)(?:\/.*)?$/.exec(u.pathname);
  if (!m || !m[1]) return null;
  return `${u.protocol}//${u.host}${u.pathname}${u.search}${u.hash}`;
}

function cleanTitle(v) {
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE).trim();
  return t || null;
}

// A structured value contributes its own {url,title} and its `artifact` child's.
function collect(o, out) {
  if (typeof o.url === 'string') out.push({ url: o.url, title: o.title });
  if (isObj(o.artifact)) {
    if (failed(o.artifact)) return false;
    if (typeof o.artifact.url === 'string') out.push({ url: o.artifact.url, title: o.artifact.title });
  }
  return true;
}

// -> { url, title|null } | null
function extractArtifact(input) {
  if (!isObj(input) || input.hook_event_name !== 'PostToolUse' || input.tool_name !== 'Artifact') return null;
  const r = input.tool_response;
  if (!isObj(r) || failed(r)) return null;
  const found = [];
  if (!collect(r, found)) return null;
  if (Array.isArray(r.content)) {
    if (r.content.length > MAX_BLOCKS) return null;
    for (const block of r.content) {
      if (!isObj(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
      if (block.text.length > MAX_TEXT) return null;
      let parsed;
      try { parsed = JSON.parse(block.text); } catch { continue; }
      if (!isObj(parsed)) continue;
      if (failed(parsed) || !collect(parsed, found)) return null;
    }
  }
  if (found.length === 0) return null;
  const urls = new Set(found.map(f => f.url));
  if (urls.size !== 1) return null;
  const url = validateArtifactUrl(found[0].url);
  if (!url) return null;
  const fromResponse = found.map(f => cleanTitle(f.title)).find(Boolean) || null;
  const ti = isObj(input.tool_input) ? input.tool_input : {};
  return { url, title: fromResponse || cleanTitle(ti.title) };
}

module.exports = { extractArtifact, validateArtifactUrl, cleanTitle };
