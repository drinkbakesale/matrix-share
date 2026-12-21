'use strict';
// F-095: a navigate whose page redirected (sign-in pages, trailing paths) never matched its exact URL,
// so it stayed "reserved" forever; once the session's tabs were closed every later request was
// refused ("an earlier navigate for <url> has no confirmed outcome"), and --recover too.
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
  const binding = { incarnation: 'si_nav', conversationId: 'conv-nav', browserId: id };
  const tick = (ms = 100) => { now += ms; return now; };
  const observe = parsed => S.applyContext(draft, binding, parsed, tick());
  const pre = (kind, input) => G.decidePre(draft, { kind, input, binding, prefix: P.DEFAULT_PREFIX }, tick());
  // a session with one tab on example.com
  S.declareIntent(draft, binding, 'https://example.com/', {}, tick());
  observe({ state: 'no_group', reason: 'no_group' });
  pre('context', { createIfEmpty: true });
  observe({ state: 'inventory', groupId: 7, selectedTabId: 70, tabs: [{ tabId: 70, url: 'https://example.com/', title: 'e' }] });
  return { draft, binding, tick, observe, pre };
}

function navigateWithRedirect(w) {
  assert.equal(S.declareIntent(w.draft, w.binding, 'https://app.test/login', {}, w.tick()).ok, true);
  w.observe({ state: 'inventory', groupId: 7, selectedTabId: 70, tabs: [{ tabId: 70, url: 'https://example.com/', title: 'e' }] });
  const d = w.pre('navigate', { tabId: 70, url: 'https://app.test/login' });
  assert.equal(d.decision, 'allow', `${d.code}: ${d.reason || ''}`);
  // the page redirected to the sign-in provider
  w.observe({ state: 'inventory', groupId: 7, selectedTabId: 70, tabs: [{ tabId: 70, url: 'https://accounts.test/signin?continue=x', title: 's' }] });
}

test('a navigate that redirected is resolved, so the next request is not refused', () => {
  const w = world();
  navigateWithRedirect(w);
  const op = w.draft.bindings[Object.keys(w.draft.bindings)[0]].intent.op;
  assert.notEqual(op.state, 'reserved');
  assert.equal(S.declareIntent(w.draft, w.binding, 'https://example.org/', {}, w.tick()).ok, true);
});

test('a pending navigate on a tab that is then closed does not block later requests', () => {
  const w = world();
  assert.equal(S.declareIntent(w.draft, w.binding, 'https://app.test/next', {}, w.tick()).ok, true);
  w.observe({ state: 'inventory', groupId: 7, selectedTabId: 70, tabs: [{ tabId: 70, url: 'https://example.com/', title: 'e' }] });
  assert.equal(w.pre('navigate', { tabId: 70, url: 'https://app.test/next' }).decision, 'allow');
  S.noteClosed(w.draft, w.binding, { tabId: 70, groupEmptied: true }, w.tick());
  const r = S.declareIntent(w.draft, w.binding, 'https://example.org/', {}, w.tick());
  assert.equal(r.ok, true, r.message);
});

// Session 48, 2026-11-18: its first-window request (createIfEmpty:true) was reserved, the result was
// never recorded (the old 4 s timeout), and every later createIfEmpty:true was refused for good with
// "An earlier bootstrap ... has no confirmed outcome" even though Chrome then reported no group.
test('a bootstrap whose window never appeared does not block the next one', () => {
  const draft = blank();
  let now = 1000;
  const tick = () => { now += 100; return now; };
  const { id } = S.createBrowser(draft, { label: 'Chrome', device: 'Studio', origin: 'http://127.0.0.1:7778' }, now);
  const binding = { incarnation: 'si_boot', conversationId: 'conv-boot', browserId: id };
  S.declareIntent(draft, binding, 'https://zapier.com/app/zaps', {}, tick());
  S.applyContext(draft, binding, { state: 'no_group', reason: 'no_group' }, tick());
  assert.equal(G.decidePre(draft, { kind: 'context', input: { createIfEmpty: true }, binding, prefix: P.DEFAULT_PREFIX }, tick()).decision, 'allow');
  // the create's own result was lost; a later refresh shows there is still no group
  S.applyContext(draft, binding, { state: 'no_group', reason: 'no_group' }, tick());
  const d = G.decidePre(draft, { kind: 'context', input: { createIfEmpty: true }, binding, prefix: P.DEFAULT_PREFIX }, tick());
  assert.equal(d.decision, 'allow', `${d.code}: ${d.reason || ''}`);
});

test('a pending navigate when the group is gone does not block later requests', () => {
  const w = world();
  assert.equal(S.declareIntent(w.draft, w.binding, 'https://app.test/again', {}, w.tick()).ok, true);
  w.observe({ state: 'inventory', groupId: 7, selectedTabId: 70, tabs: [{ tabId: 70, url: 'https://example.com/', title: 'e' }] });
  assert.equal(w.pre('navigate', { tabId: 70, url: 'https://app.test/again' }).decision, 'allow');
  w.observe({ state: 'no_group', reason: 'group_gone' });
  const r = S.declareIntent(w.draft, w.binding, 'https://example.org/', {}, w.tick());
  assert.equal(r.ok, true, r.message);
});
