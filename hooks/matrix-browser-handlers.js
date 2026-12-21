'use strict';
// Handlers behind hooks/matrix-browser-dispatch.js: the PreToolUse reuse gate, the PostToolUse
// observer and the SessionStart instructions. Independent of the file-evidence hook
// (matrix-visual-dispatch.js discards its stdout and always exits 0; this one must not).
//
// handle(input, env) -> { stdout: string|null }. It prints a decision ONLY to deny. It never prints
// "allow" (Claude's own permission handling stays in force), never returns updatedInput (no tool is
// renamed or rewritten) and never invents a tool result.

const path = require('path');
const { createBrowserStore } = require('../server/lib/visual/browser-store');
const S = require('../server/lib/visual/browser-state');
const { decidePre } = require('../server/lib/visual/browser-gate');
const P = require('../server/lib/visual/browser-protocol');
const L = require('../server/lib/visual/browser-local');
const Access = require('../server/lib/project-access');
const OPEN_CMD = path.join(require('os').homedir(), '.claude', 'hooks', 'matrix_open.sh');

function denyJson(reason) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: String(reason).slice(0, 1500) } });
}

// -> { inst, cfg, evidence, binding, store } or null (not a configured Matrix pane: do nothing).
async function context(input, env) {
  const tmux = String(env.TMUX || '').split(',')[0];
  if (!tmux || !env.TMUX_PANE) return null;
  const inst = L.mappedInstance(tmux, env);
  if (!inst) return null;
  const cfg = L.readBrowserConfig(inst.home);
  if (!cfg) return null;
  const evidence = await L.paneEvidence(env);
  if (!evidence || L.real(evidence.socketPath) !== L.real(inst.socket)) return null;
  if (typeof input.session_id !== 'string' || !input.session_id) return null;
  const store = createBrowserStore({ dir: path.join(inst.home, 'visual') });
  const binding = { incarnation: L.incarnationOf(evidence), conversationId: input.session_id, browserId: S.drivingBrowserId(store.read(), cfg.browserId) };
  return { inst, cfg, evidence, binding, store };
}

const shq = x => `'${String(x).replace(/'/g, `'\\''`)}'`;
const CLI = shq(path.join(__dirname, '..', 'scripts', 'matrix-browser'));
const OPEN = shq(path.join(__dirname, '..', 'scripts', 'matrix-open'));

function instructions(cfg, conversationId) {
  const n = `${cfg.toolPrefix}tabs_context_mcp`;
  return [
    'Matrix browser reuse is ON for this session. The user wants you to REUSE browser tabs you already control instead of opening new windows. This explicit preference overrides any default advice to start with a fresh tab for a new conversation.',
    `Your conversation id for browser requests is ${conversationId}.`,
    'Before you open or navigate to a page in Chrome:',
    `1. Declare the target (the native create tool has no URL): run  ${CLI} request --conversation ${conversationId} '<absolute http(s) url>'`,
    `2. Observe without creating: call ${n} with createIfEmpty:false.`,
    '3. Follow the guidance Matrix returns: if a tab already shows the URL, use it; if a tab is on the same site (same scheme, host and port) navigate THAT tab to the full URL; only when neither exists create one tab. This Matrix session has ONE Chrome window for its whole life, shared by every conversation in it (after /clear or a restart Matrix moves your new tab group into that window and hands you the earlier tabs). Your first group is created only by your own tabs_context_mcp createIfEmpty:true, which Matrix permits once; if the user closed the session window Matrix permits one more.',
    `4. After tabs_create_mcp succeeds you may navigate the tab it returned straight away, to the URL you declared (no tabs_context_mcp needed in between). After any navigate, call ${n} again (createIfEmpty:false) so the loaded page is confirmed. A request, a reservation or a create acknowledgement is not proof the page loaded.`,
    `A denied tool call tells you the exact next step. Do not work around a denial by opening other windows. To show the user a page they must see, run  ${OPEN_CMD} <url>  (it opens in this session's window) instead of opening a browser yourself.`,
  ].join('\n');
}

async function sessionStart(input, env) {
  const c = await context(input, env);
  if (!c) return { stdout: null };
  c.store.update((draft, now) => S.registerConversation(draft, { conversationId: input.session_id, incarnation: c.binding.incarnation, paneId: c.evidence.paneId, socketPath: c.evidence.socketPath }, now));
  let access = '';
  try { access = Access.sessionText(Access.projectOf(input.cwd || process.cwd()), env); } catch { access = ''; }
  const text = access ? `${instructions(c.cfg, input.session_id)}\n\n${access}` : instructions(c.cfg, input.session_id);
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }) };
}

async function pre(input, env, kind, c) {
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const out = c.store.update((draft, now) => {
    S.registerConversation(draft, { conversationId: c.binding.conversationId, incarnation: c.binding.incarnation, paneId: c.evidence.paneId, socketPath: c.evidence.socketPath }, now);
    return decidePre(draft, { binding: c.binding, kind, input: ti, toolUseId: input.tool_use_id, prefix: c.cfg.toolPrefix }, now);
  });
  return { stdout: out.decision === 'deny' ? denyJson(out.reason) : null, decision: out };
}

async function post(input, env, kind, c, failed) {
  const resp = input.tool_response !== undefined ? input.tool_response : input.error;
  if (kind === 'context') {
    const parsed = failed ? { state: 'error', reason: String(input.error || 'tool_failed').slice(0, 200) } : P.parseContext(resp);
    if (parsed.state === 'inventory' || parsed.state === 'no_group') {
      // Observations that ENABLE reuse/creation are recorded by Matrix itself, after it re-validates
      // the live tmux identity and this producer credential. If it cannot, nothing is enabled.
      const body = { evidence: c.evidence, conversationId: c.binding.conversationId, browserId: c.binding.browserId, toolUseId: input.tool_use_id || null,
        observation: parsed.state === 'inventory' ? { state: 'inventory', groupId: parsed.groupId, selectedTabId: parsed.selectedTabId, tabs: parsed.tabs } : { state: 'no_group', reason: parsed.reason } };
      // Recording re-validates the pane and repositions open focus windows, which takes seconds on a
      // busy Matrix; 4 s was routinely exceeded and every timeout wiped the session's tab list.
      const r = await L.callMatrix(c.inst, 'POST', '/browser/observe', body, { timeoutMs: 15000 });
      const inh = r.json && r.json.inherited;
      if (inh && (inh.reopened > 0 || inh.merged > 0 || inh.pending)) {
        // Tell Claude BEFORE it acts: otherwise it navigates its blank tab and duplicates a page it already has (measured).
        const what = inh.pending ? 'is moving this session\'s earlier tabs' : `put ${inh.reopened + inh.merged} earlier tab(s) of this session`;
        return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext:
          `Matrix ${what} into your tab group (pages from this session's previous conversation). Call mcp__claude-in-chrome__tabs_context_mcp with createIfEmpty:false now and reuse those tabs: use a tab that already shows the page you need, or navigate one on the same site; do not open a duplicate.` } }) };
      }
      if (r.status !== 200 && r.status !== 201) {
        const code = (r.json && r.json.error && r.json.error.code) || (r.status === 0 ? 'matrix_unreachable' : 'refused');
        // A timeout may still have been stored by Matrix: never overwrite its result with "unknown".
        if (code === 'matrix_timeout') c.store.update((draft, now) => S.notePostFailure(draft, c.binding, code, now));
        else c.store.update((draft, now) => { S.applyContext(draft, c.binding, { state: 'error', reason: `observation not recorded (${code})` }, now); S.notePostFailure(draft, c.binding, code, now); });
      }
    } else {
      c.store.update((draft, now) => S.applyContext(draft, c.binding, parsed, now));
    }
  } else if (kind === 'create' || kind === 'navigate') {
    const err = failed ? String(input.error || 'tool_failed') : P.responseError(resp);
    c.store.update((draft, now) => {
      if (err) S.failOp(draft, c.binding, kind, err, now, { toolUseId: input.tool_use_id || null });
      else S.noteMutationResult(draft, c.binding, kind, kind === 'create' ? P.parseCreated(resp) : null, now, { toolUseId: input.tool_use_id || null });
    });
  } else if (kind === 'close' && !failed) {
    const closed = P.parseClosed(resp);
    if (closed) c.store.update((draft, now) => S.noteClosed(draft, c.binding, closed, now));
  }
  return { stdout: null };
}

async function handle(input, env = process.env) {
  if (!input || typeof input !== 'object') return { stdout: null };
  const ev = input.hook_event_name;
  if (ev === 'SessionStart') return sessionStart(input, env);
  if (ev !== 'PreToolUse' && ev !== 'PostToolUse' && ev !== 'PostToolUseFailure') return { stdout: null };
  // Only the exact configured Claude-in-Chrome tools are ever looked at; the prefix default is used
  // for the cheap pre-filter so unrelated tools never cost a tmux probe.
  const kind = P.toolKind(input.tool_name, env.MATRIX_BROWSER_TOOL_PREFIX || P.DEFAULT_PREFIX);
  if (!kind) return { stdout: null };
  // A close is never gated; only its successful result is recorded (PostToolUse).
  if (kind === 'close' && ev !== 'PostToolUse') return { stdout: null };
  const c = await context(input, env);
  if (!c) return { stdout: null };
  if (P.toolKind(input.tool_name, c.cfg.toolPrefix) !== kind) return { stdout: null };
  if (ev === 'PreToolUse') {
    try { return await pre(input, env, kind, c); } catch (e) {
      // An undecidable gate must not open a window: creating calls are denied visibly, the rest pass.
      const creating = kind === 'create' || (kind === 'context' && input.tool_input && input.tool_input.createIfEmpty === true);
      return { stdout: creating ? denyJson(`Matrix could not record or check this browser request (${e && e.code ? e.code : 'internal_error'}); nothing was created. Retry in a moment, or ask the user to run matrix-browser status.`) : null };
    }
  }
  return post(input, env, kind, c, ev === 'PostToolUseFailure');
}

module.exports = { handle, instructions, denyJson, context };
