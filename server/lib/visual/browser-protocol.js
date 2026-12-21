'use strict';
// Strict readers for the Claude-in-Chrome tool surface. Grounded in the PUBLIC code of Claude in
// Chrome 1.0.107 (assets/ShortcutExecutionService-FTpnYIC4.js, sha256 d7cc3c4c...ad1d), read, not
// executed, in this build:
//
//   tabs_context_mcp {createIfEmpty?:boolean}  -> text = JSON {availableTabs:[{tabId,title,url}],
//        selectedTabId?, tabGroupId?, checkedUrls?} (internal tabContext.availableTabs uses `id`).
//        No group: one of three fixed English messages (see NO_GROUP) instead of JSON.
//   tabs_create_mcp {}                          -> "Created new tab. Tab ID: <n>" (no URL parameter!)
//   navigate {url, tabId, force?}               -> text; errors are {error} results.
//
// Only these envelopes are recognised. Anything else is `unsupported` and surfaces as such: tab IDs
// are NEVER extracted from arbitrary prose or page titles, and disagreement between the text
// envelope and a structured tabContext is rejected, not reconciled.

const DEFAULT_PREFIX = 'mcp__claude-in-chrome__';
const NAMES = { context: 'tabs_context_mcp', create: 'tabs_create_mcp', navigate: 'navigate', close: 'tabs_close_mcp' };
const MAX_TABS = 100;
const MAX_URL = 2048;
const MAX_TITLE = 200;

// Fixed no-group outputs of tabs_context_mcp (createIfEmpty false). They carry no IDs.
const NO_GROUP = [
  { prefix: 'This session has no tab group of its own.', reason: 'no_group' },
  { prefix: "This session's tab group no longer exists.", reason: 'group_gone' },
  { prefix: 'No MCP tab groups found.', reason: 'no_group' },
];

function toolKind(toolName, prefix = DEFAULT_PREFIX) {
  if (typeof toolName !== 'string' || !toolName.startsWith(prefix)) return null;
  const short = toolName.slice(prefix.length);
  for (const [kind, n] of Object.entries(NAMES)) if (short === n) return kind;
  return null;
}

const isChromeToolName = (toolName, prefix = DEFAULT_PREFIX) => typeof toolName === 'string' && toolName.startsWith(prefix);

function clip(s, n) { return typeof s === 'string' ? s.slice(0, n) : ''; }

// The live extension (observed 2026-11-18) appends trailers after the envelope, as extra text
// blocks or joined into one string: a human-readable "Tab Context:" summary of the same tabs, and
// sometimes a <system-reminder> note. They carry nothing the envelope does not, so they are cut off
// here; the envelope itself is still parsed strictly. A JSON envelope cannot contain the marker:
// newlines inside JSON strings are escaped, so a page title can never fake the cut.
const TAB_CONTEXT_TRAILER = /(^|\n)[ \t]*Tab Context:[ \t]*\n[\s\S]*$/;
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
function stripTrailers(text) {
  return text.replace(REMINDER, '').replace(TAB_CONTEXT_TRAILER, '').trim();
}

// -> { text:string|null, structured:object|null, error:string|null }
function readResponse(resp) {
  const out = { text: null, structured: null, error: null };
  if (resp === undefined || resp === null) { out.error = 'empty_response'; return out; }
  const fromBlocks = blocks => {
    const texts = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text);
    return texts.length ? stripTrailers(texts.join('\n')) : null;
  };
  if (typeof resp === 'string') { out.text = stripTrailers(resp); return out; }
  if (Array.isArray(resp)) { out.text = fromBlocks(resp); return out; }
  if (typeof resp === 'object') {
    if (resp.is_error === true || resp.isError === true || (resp.error !== undefined && resp.error !== null && resp.error !== false)) {
      out.error = typeof resp.error === 'string' ? clip(resp.error, 300) : 'tool_error';
    }
    if (Array.isArray(resp.content)) out.text = fromBlocks(resp.content);
    else if (typeof resp.output === 'string') out.text = stripTrailers(resp.output);
    else if (typeof resp.text === 'string') out.text = stripTrailers(resp.text);
    if (resp.tabContext && typeof resp.tabContext === 'object') out.structured = resp.tabContext;
    else if (resp.structuredContent && typeof resp.structuredContent === 'object' && resp.structuredContent.tabContext) out.structured = resp.structuredContent.tabContext;
    return out;
  }
  out.error = 'unreadable_response';
  return out;
}

function cleanTabs(list, idKey) {
  if (!Array.isArray(list) || list.length > MAX_TABS) return null;
  const tabs = [];
  for (const t of list) {
    if (!t || typeof t !== 'object' || !Number.isInteger(t[idKey]) || t[idKey] < 0 || typeof t.url !== 'string') return null;
    tabs.push({ tabId: t[idKey], url: clip(t.url, MAX_URL), title: clip(typeof t.title === 'string' ? t.title : '', MAX_TITLE) });
  }
  return tabs;
}

// -> { state:'inventory', groupId, selectedTabId, tabs } | { state:'no_group', reason }
//  | { state:'error', reason } | { state:'unsupported', reason }
function parseContext(resp) {
  const r = readResponse(resp);
  if (r.error) return { state: 'error', reason: r.error };
  if (r.text === null && !r.structured) return { state: 'unsupported', reason: 'no_text_output' };
  let fromText = null;
  if (r.text !== null) {
    const text = r.text.trim();
    const miss = NO_GROUP.find(m => text.startsWith(m.prefix));
    if (miss && !text.startsWith('{')) return { state: 'no_group', reason: miss.reason };
    if (text.startsWith('{')) {
      let j;
      try { j = JSON.parse(text); } catch { return { state: 'unsupported', reason: 'invalid_json' }; }
      if (!j || typeof j !== 'object' || Array.isArray(j)) return { state: 'unsupported', reason: 'unexpected_shape' };
      const tabs = cleanTabs(j.availableTabs, 'tabId');
      if (!tabs) return { state: 'unsupported', reason: 'availableTabs_not_supported' };
      const gid = j.tabGroupId;
      if (gid !== undefined && !Number.isInteger(gid)) return { state: 'unsupported', reason: 'tabGroupId_not_supported' };
      if (tabs.length > 0 && gid === undefined) return { state: 'unsupported', reason: 'tabs_without_group' };
      if (gid === undefined) return { state: 'no_group', reason: 'no_group' };
      if (j.selectedTabId !== undefined && !Number.isInteger(j.selectedTabId)) return { state: 'unsupported', reason: 'selectedTabId_not_supported' };
      fromText = { state: 'inventory', groupId: gid, selectedTabId: j.selectedTabId === undefined ? null : j.selectedTabId, tabs };
    } else {
      return { state: 'unsupported', reason: 'unrecognised_text' };
    }
  }
  let fromStruct = null;
  if (r.structured) {
    const tabs = cleanTabs(r.structured.availableTabs, 'id');
    if (!tabs || !Number.isInteger(r.structured.tabGroupId)) return { state: 'unsupported', reason: 'tabContext_not_supported' };
    fromStruct = { state: 'inventory', groupId: r.structured.tabGroupId, selectedTabId: null, tabs };
  }
  if (fromText && fromStruct) {
    const key = x => JSON.stringify([x.groupId, x.tabs.map(t => [t.tabId, t.url]).sort((a, b) => a[0] - b[0])]);
    if (key(fromText) !== key(fromStruct)) return { state: 'unsupported', reason: 'envelope_disagreement' };
    return fromText;
  }
  return fromText || fromStruct;
}

// "Created new tab. Tab ID: 22" -> 22 | null. Used only as a hint; a context refresh is mandatory.
function parseCreated(resp) {
  const r = readResponse(resp);
  if (r.error || r.text === null) return null;
  const m = /^Created new tab\. Tab ID: (\d{1,12})$/.exec(r.text.trim());
  return m ? Number(m[1]) : null;
}

// Live tabs_close_mcp results (observed 2026-11-18):
//   "Closed tab 1756474138. 1 tab(s) remain."  |  "Closed tab 1756474137. Group is now empty (auto-removed)."
// -> { tabId, groupEmptied } | null. Closing the last tab makes Chrome remove the group (and its window).
function parseClosed(resp) {
  const r = readResponse(resp);
  if (r.error || r.text === null) return null;
  const m = /^Closed tab (\d{1,12})\. (?:(\d{1,4}) tab\(s\) remain\.|(Group is now empty \(auto-removed\)\.))$/.exec(r.text.trim());
  return m ? { tabId: Number(m[1]), groupEmptied: !!m[3] } : null;
}

function responseError(resp) {
  const r = readResponse(resp);
  if (r.error) return r.error;
  if (r.text !== null && /^(Failed to |Error)/.test(r.text.trim())) return clip(r.text.trim(), 300);
  return null;
}

module.exports = { DEFAULT_PREFIX, NAMES, NO_GROUP, toolKind, isChromeToolName, readResponse, parseContext, parseCreated, parseClosed, responseError, clip, MAX_URL, MAX_TITLE, MAX_TABS };
