'use strict';
// A session that closes its own last tab makes Chrome remove its group and window. Closing is recorded
// (so a pending operation resolves), but since 2026-11-19 it does NOT earn the conversation another window:
// a conversation gets one browser window and tab group for its lifetime ("tabs ... new windows opening with
// abandon"). The old behaviour - a new window after the session tidied up, and `--recover` for a vanished
// group - is gone; these cases now pin that no path recreates a window.
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../server/lib/visual/browser-state');
const G = require('../server/lib/visual/browser-gate');
const P = require('../server/lib/visual/browser-protocol');

const blank = () => ({ schema: 1, rev: 0, browsers: {}, bindings: {}, refs: {}, commands: {}, registrations: {}, views: {} });

function world() {
  const draft = blank();
  let now = 1000;
  const { id } = S.createBrowser(draft, { label: 'Chrome', device: 'Studio', origin: 'http://127.0.0.1:7778' }, now);
  const binding = { incarnation: 'si_test', conversationId: 'conv-1', browserId: id };
  const ctx = (input) => ({ kind: 'context', input, binding, prefix: P.DEFAULT_PREFIX });
  const observe = parsed => S.applyContext(draft, binding, parsed, now);
  const tick = (ms = 100) => { now += ms; return now; };
  // Open a first page: request -> no group -> one bootstrap -> inventory.
  const openFirst = (url, groupId, tabId) => {
    assert.equal(S.declareIntent(draft, binding, url, {}, tick()).ok, true);
    observe({ state: 'no_group', reason: 'no_group' });
    const d = G.decidePre(draft, ctx({ createIfEmpty: true }), tick());
    observe({ state: 'inventory', groupId, selectedTabId: tabId, tabs: [{ tabId, url, title: 't' }] });
    return d;
  };
  return { draft, binding, ctx, observe, tick, openFirst, now: () => now };
}


// Session windows (docs/spec-session-windows.md, 2026-12-03): a session whose window is gone may get exactly ONE new
// window (it becomes the session window); a second bootstrap for the same loss is refused, so windows never pile up.
function reopenOnceThenRefuse(w) {
  const first = G.decidePre(w.draft, w.ctx({ createIfEmpty: true }), w.tick());
  assert.equal(first.decision, 'allow', `${first.code}: ${first.reason || ''}`);
  w.observe({ state: 'no_group', reason: 'no_group' });             // that bootstrap showed nothing yet
  const second = G.decidePre(w.draft, w.ctx({ createIfEmpty: true }), w.tick());
  assert.equal(second.decision, 'deny');
  return second;
}

const CLOSED_LAST = [{ type: 'text', text: 'Closed tab 11. Group is now empty (auto-removed).' }, { type: 'text', text: '\n\nTab Context:\n- Available tabs:\n' }];

test('the live close results are read', () => {
  assert.deepEqual(P.parseClosed(CLOSED_LAST), { tabId: 11, groupEmptied: true });
  assert.deepEqual(P.parseClosed([{ type: 'text', text: 'Closed tab 12. 1 tab(s) remain.' }]), { tabId: 12, groupEmptied: false });
  assert.equal(P.toolKind('mcp__claude-in-chrome__tabs_close_mcp'), 'close');
});

test('after the session closes its own last tab, the next page gets ONE new session window, not two', () => {
  const w = world();
  assert.equal(w.openFirst('https://example.com/', 500, 11).decision, 'allow');
  S.noteClosed(w.draft, w.binding, P.parseClosed(CLOSED_LAST), w.tick());
  assert.equal(S.declareIntent(w.draft, w.binding, 'https://zapier.com/app/zaps', {}, w.tick()).ok, true);
  w.observe({ state: 'no_group', reason: 'no_group' });
  reopenOnceThenRefuse(w);
  assert.equal(G.decidePre(w.draft, w.ctx({ createIfEmpty: false }), w.tick()).decision, 'allow', 'a noncreating refresh stays available');
});

test('a group that vanishes is replaced at most once, and --recover cannot ask for one', () => {
  const w = world();
  w.openFirst('https://example.com/', 600, 31);
  S.declareIntent(w.draft, w.binding, 'https://example.org/', {}, w.tick());
  w.observe({ state: 'no_group', reason: 'group_gone' });
  const rec = S.declareIntent(w.draft, w.binding, 'https://example.org/again', { recovery: true }, w.tick());
  assert.equal(rec.ok, false);
  assert.equal(rec.code, 'recovery_unavailable');
  reopenOnceThenRefuse(w);
});

test('closing a tab that is not one of this session\'s observed tabs changes nothing', () => {
  const w = world();
  w.openFirst('https://example.com/', 700, 41);
  assert.equal(S.noteClosed(w.draft, w.binding, { tabId: 999, groupEmptied: true }, w.tick()).recorded, false);
  S.declareIntent(w.draft, w.binding, 'https://example.org/', {}, w.tick());
  w.observe({ state: 'no_group', reason: 'group_gone' });
  reopenOnceThenRefuse(w);
});

// 2026-11-19, conversation 2ae26b8e: navigate (which clears the tab list until the next refresh), then close
// the last tab. The close must still be recorded (the pending navigate resolves), but it earns no new window.
test('closing the last tab right after a navigate is recorded and allows only one replacement window', () => {
  const w = world();
  w.openFirst('https://example.com/', 800, 51);
  S.noteMutationResult(w.draft, w.binding, 'navigate', 51, w.tick());      // tab list cleared
  assert.equal(S.noteClosed(w.draft, w.binding, { tabId: 51, groupEmptied: true }, w.tick()).recorded, true);
  S.declareIntent(w.draft, w.binding, 'https://example.org/', {}, w.tick());
  w.observe({ state: 'no_group', reason: 'group_gone' });
  reopenOnceThenRefuse(w);
});
