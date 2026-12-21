'use strict';
// The production reuse gate. decidePre() is called from the PreToolUse hook (hooks/matrix-browser-*.js)
// inside store.update(), so a decision and its reservation are one atomic step. It uses chooseTab()
// from browser-reuse.js, the same selector the frozen oracle tests, and nothing else decides reuse.
//
// It never fabricates a tool result, never renames a tool and never says "allow": a permitted call
// is simply not answered, so Claude's own permission handling stays in force. A reservation is NOT a
// confirmed effect: it stays unresolved until a fresh tabs_context_mcp shows the effect (or a failed
// result resolves it), and an unresolved reservation blocks any further mutation for that intent.

const path = require('path');
const { chooseTab, canonicalTarget } = require('./browser-reuse');
const { NAMES } = require('./browser-protocol');
const S = require('./browser-state');

// The model runs these through a shell, so they are absolute, quoted paths (never assumed to be on PATH).
const shq = x => `'${String(x).replace(/'/g, `'\\''`)}'`;
const CLI = shq(path.join(__dirname, '..', '..', '..', 'scripts', 'matrix-browser'));
const href = u => { try { return new URL(u).href; } catch { return null; } };
const BLANK = u => /^(about:blank|chrome:\/\/new-?tab(-page)?\/?)$/.test(String(u));

function names(prefix) {
  return { context: `${prefix}${NAMES.context}`, create: `${prefix}${NAMES.create}`, navigate: `${prefix}${NAMES.navigate}` };
}

function refreshText(n, code) {
  const why = {
    no_inventory: 'The tabs this conversation controls have not been observed yet.',
    stale_inventory: 'The last observation of your tabs is older than 5 seconds.',
    context_failed: 'The last tabs_context_mcp call failed, so the tab list is unknown (an unknown list is never treated as empty).',
    create_failed: 'The last tab creation failed, so the tab list is unknown (an unknown list is never treated as empty).',
    navigate_failed: 'The last navigation failed, so the tab list is unknown (an unknown list is never treated as empty).',
    unsupported_format: 'The tab list came back in a format Matrix does not recognise, so it cannot be trusted.',
    matrix_unreachable: 'Matrix could not be reached to record your last tab observation.',
    generation_changed: 'The browser connection changed since your tabs were observed.',
    binding_mismatch: 'The recorded tabs belong to a different session or browser.',
    incomplete_inventory: 'The recorded tab list was incomplete.',
    future_observation: 'The recorded observation has an impossible timestamp.',
    conflicting_tab_ids: 'The recorded tab list contained conflicting tab IDs.',
    malformed_inventory: 'The recorded tab list was malformed.',
  }[code] || 'The tab list is not current.';
  return `${why} First call ${n.context} with createIfEmpty:false (never true for a refresh), then retry. Do not create a tab or window to work around this.`;
}

const deny = (code, reason, extra = {}) => ({ decision: 'deny', code, reason, ...extra });
const allow = (code, extra = {}) => ({ decision: 'allow', code, ...extra });

function inventoryFor(b) {
  if (b.inventory) return b.inventory;
  if (b.noGroup) return { binding: { incarnation: b.incarnation, conversationId: b.conversationId, browserId: b.browserId }, complete: true, observedAt: b.noGroup.observedAt, generation: b.noGroup.generation, groupId: null, tabs: [] };
  return null;
}

function whyNoInventory(b) {
  if (b.postFailure && b.failure && b.postFailure.at >= b.failure.at) return 'matrix_unreachable';
  if (b.failure) return b.failure.code;       // unsupported_format | context_failed | create_failed | navigate_failed
  return 'no_inventory';
}

function plan(intent, result, now) { intent.planned = { action: result.action, tabId: result.tabId, reason: result.reason, at: now }; }

function select(draft, ctx, now) {
  const b = S.ensureBinding(draft, ctx.binding, now);
  const inv = inventoryFor(b);
  const br = S.browserOf(draft, ctx.binding.browserId);
  if (!br) return { b, result: { action: 'refresh', tabId: null, reason: 'browser_unpaired' } };
  if (!inv) return { b, result: { action: 'refresh', tabId: null, reason: whyNoInventory(b) } };
  const result = chooseTab({ url: b.intent.url, binding: ctx.binding, now, inventory: inv, current: { generation: br.generation } });
  return { b, result };
}

function decidePre(draft, ctx, now) {
  const n = names(ctx.prefix);
  const { kind, input } = ctx;
  const b = S.ensureBinding(draft, ctx.binding, now);
  const intent = b.intent;
  const op = intent && intent.op;
  const unresolved = !!(op && op.state === 'reserved');
  if (!S.browserOf(draft, ctx.binding.browserId)) {
    return deny('browser_unpaired', 'The configured browser is not paired with Matrix (or was unpaired), so Matrix cannot track or reuse its tabs. Ask the user to run matrix-browser pair-browser, or disable browser integration.');
  }

  if (kind === 'context') {
    if (!input || input.createIfEmpty !== true) return allow('noncreating_refresh');
    if (!intent || intent.state !== 'declared') return deny('no_intent', `Declare the page first so a window is only created when needed: run \`${CLI} request '<url>'\`, then call ${n.context} with createIfEmpty:false.`);
    if (unresolved) return deny('operation_unresolved', `An earlier ${op.kind} for ${intent.url} has no confirmed outcome. Do not create anything again: call ${n.context} with createIfEmpty:false and check the result.`);
    if (!b.noGroup) return deny('refresh_first', b.inventory && b.inventory.groupId !== null
      ? `A browser group already exists (group ${b.inventory.groupId}); never bootstrap another. Use its tabs: ${n.context} with createIfEmpty:false, then follow the reuse guidance.`
      : refreshText(n, whyNoInventory(b)));
    if (now - b.noGroup.observedAt > 5000 || b.noGroup.generation !== S.generationOf(draft, ctx.binding.browserId)) return deny('refresh_first', refreshText(n, 'stale_inventory'));
    // One window and tab group per conversation, for its lifetime. A group that existed and is gone (lost,
    // or emptied by the session closing its last tab) is never replaced, whatever the request, `--recover`
    // or bridge connection says; a bootstrap whose outcome was never proven to be "no group" stays counted.
    const had = [...new Set([...b.groupHistory, ...(b.closedGroups || [])])];
    // Session windows (docs/spec-session-windows.md): when the SESSION has no live group left (the user closed its
    // window), one new bootstrap is allowed per lost set, and that window becomes the session window.
    const sessionLive = Object.values(draft.bindings).some(x => x.incarnation === b.incarnation && x.browserId === b.browserId && x.inventory && Number.isInteger(x.inventory.groupId) && !x.groupLostAt);
    const lostKey = had.slice().sort((x, y) => x - y).join(',');
    if (had.length > 0 && !sessionLive && b.rebootstrapFor !== lostKey) {
      b.rebootstrapFor = lostKey;
      intent.bootstraps += 1; b.lifetimeBootstraps = (b.lifetimeBootstraps || 0) + 1;
      intent.op = { kind: 'bootstrap', state: 'reserved', reservedAt: now, toolUseId: ctx.toolUseId || null, beforeTabIds: [], groupId: null };
      plan(intent, { action: 'create', tabId: null, reason: 'session_window_reopen' }, now);
      return allow('bootstrap_reserved');
    }
    if (had.length > 0) {
      return deny('group_lost', `This conversation's browser group (${had.join(', ')}) is gone. A conversation gets one browser window and tab group, and Matrix never creates a replacement. Tell the user the group is gone; do not open another window. You can still observe with ${n.context} (createIfEmpty:false).`);
    }
    if ((b.lifetimeBootstraps || 0) >= 1 || intent.bootstraps >= 1) return deny('bootstrap_used', `This conversation's one permitted window bootstrap was already used. Call ${n.context} with createIfEmpty:false and use the result; Matrix will not permit another.`);
    intent.bootstraps += 1; b.lifetimeBootstraps = (b.lifetimeBootstraps || 0) + 1;
    intent.op = { kind: 'bootstrap', state: 'reserved', reservedAt: now, toolUseId: ctx.toolUseId || null, beforeTabIds: [], groupId: null };
    plan(intent, { action: 'create', tabId: null, reason: 'bootstrap' }, now);
    return allow('bootstrap_reserved');
  }

  if (kind === 'create') {
    const noIntent = () => deny('no_intent', `${n.create} takes no URL, so Matrix needs the target first: run \`${CLI} request '<url>'\` (this reuses an existing tab when one fits), then follow its instructions.`);
    if (!intent || (intent.state !== 'declared' && intent.state !== 'satisfied')) return noIntent();
    if (unresolved) return deny('operation_unresolved', `A ${op.kind} for ${intent.url} was already permitted and its outcome is not confirmed. Never retry it: call ${n.context} with createIfEmpty:false to see what happened.`);
    const { result } = select(draft, ctx, now);
    plan(intent, result, now);
    if (result.action === 'refresh') return deny('refresh_required', refreshText(n, result.reason));
    if (intent.state === 'satisfied' && result.action === 'create') return noIntent();    // a satisfied request is consumed; creating again needs a new one
    if (result.action === 'reject') return deny('invalid_url', `The declared URL was rejected: ${result.reason}.`);
    if (result.action === 'reuse') return deny('reuse_existing', `Tab ${result.tabId} already shows ${intent.url}. Use tab ${result.tabId}; do not create a tab.`, { tabId: result.tabId });
    if (result.action === 'navigate') {
      const how = result.reason === 'empty_tab' ? 'an empty tab' : 'a tab on the same site';
      return deny('reuse_existing', `Tab ${result.tabId} is ${how}. Call ${n.navigate} with tabId ${result.tabId} and url ${intent.url} instead of creating a tab.`, { tabId: result.tabId });
    }
    if (result.bootstrap) return deny('no_group', `${n.create} refuses to run without a group. The session has none yet: call ${n.context} with createIfEmpty:true exactly once (Matrix permits that one bootstrap for this request).`);
    intent.op = { kind: 'create', state: 'reserved', reservedAt: now, toolUseId: ctx.toolUseId || null, beforeTabIds: b.inventory.tabs.map(t => t.tabId), groupId: b.inventory.groupId,
      generation: b.inventory.generation };
    return allow('create_reserved');
  }

  if (kind === 'navigate') {
    const tabId = input && input.tabId;
    const target = input && input.url;
    if (!Number.isInteger(tabId)) return deny('invalid_tab', 'navigate needs the numeric tabId of one of your own tabs; list them with tabs_context_mcp (createIfEmpty:false).');
    const known = b.inventory && b.inventory.generation === S.generationOf(draft, ctx.binding.browserId) ? b.inventory : null;
    if (!known) {
      // The tab list is unknown (a create clears it). The one thing that is known: the tab id the matching create
      // just returned, in this conversation's group. Only the declared URL may be navigated there, and only once.
      const made = S.createdTabFor(draft, b, tabId);
      if (made) {
        const t = canonicalTarget(target);
        if (!intent || intent.state !== 'declared' || !t.ok || intent.url !== t.url) {
          return deny('created_tab_target', `Tab ${tabId} was just created for ${intent && intent.state === 'declared' ? intent.url : 'a declared request'}. Navigate it to exactly that URL, or refresh with ${n.context} (createIfEmpty:false) first.`);
        }
        intent.op = { kind: 'navigate', state: 'reserved', reservedAt: now, toolUseId: ctx.toolUseId || null, beforeTabIds: [], groupId: made.groupId, tabId, url: t.url, createdBy: made.toolUseId };
        b.provisional = null;                                 // consumed: a second navigate needs a real observation
        plan(intent, { action: 'navigate', tabId, reason: 'created_tab' }, now);
        return allow('navigate_created_tab');
      }
    }
    if (!known || !known.tabs.some(t => t.tabId === tabId)) return deny('unowned_tab', `Tab ${tabId} is not in the observed group for this conversation. ${refreshText(n, known ? 'no_inventory' : whyNoInventory(b))}`);
    if (target === 'back' || target === 'forward') return allow('history_navigation');
    const t = canonicalTarget(target);
    if (!t.ok) return allow('unchecked_navigation');   // the native tool reports its own URL errors
    // Is there a better home for this URL than the tab being asked for?
    const fresh = chooseTab({ url: t.url, binding: ctx.binding, now, inventory: known, current: { generation: S.generationOf(draft, ctx.binding.browserId) } });
    const tabUrl = (known.tabs.find(x => x.tabId === tabId) || {}).url;
    if ((fresh.action === 'reuse' || fresh.action === 'navigate') && fresh.tabId !== tabId && BLANK(tabUrl)) {
      return deny('use_selected_tab', `Tab ${fresh.tabId} is already the right home for ${t.url} (${fresh.reason === 'exact_url' ? 'it shows this exact URL' : 'same site'}). Navigate tab ${fresh.tabId}, not the blank tab ${tabId}.`, { tabId: fresh.tabId });
    }
    if (intent && intent.state === 'declared' && intent.url === t.url) {
      if (unresolved && op.kind !== 'bootstrap') return deny('operation_unresolved', `A ${op.kind} for this request is unresolved; call ${n.context} with createIfEmpty:false first.`);
      if (fresh.action === 'refresh') return deny('refresh_required', refreshText(n, fresh.reason));
      if ((fresh.action === 'reuse' || fresh.action === 'navigate') && fresh.tabId !== tabId) {
        return deny('use_selected_tab', `Navigate tab ${fresh.tabId}, which already ${fresh.reason === 'exact_url' ? 'shows this URL' : 'is on this site'}, not tab ${tabId}.`, { tabId: fresh.tabId });
      }
      intent.op = { kind: 'navigate', state: 'reserved', reservedAt: now, toolUseId: ctx.toolUseId || null, beforeTabIds: [], groupId: known.groupId, tabId, url: t.url };
      plan(intent, { action: 'navigate', tabId, reason: 'declared_target' }, now);
    }
    return allow('navigate_owned_tab');
  }
  return allow('not_gated');
}

module.exports = { decidePre, names, refreshText, inventoryFor, href };
