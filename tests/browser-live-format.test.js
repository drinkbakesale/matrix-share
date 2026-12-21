'use strict';
// The live Claude-in-Chrome extension (recorded 2026-11-18, session 48 and a test session) sends
// the envelope plus trailers: a "Tab Context:" summary block and sometimes a <system-reminder>.
// The reader joined every block and parsed the result as JSON, so every real tab list was
// "unsupported" and the gate refused every navigate. These are the recorded outputs, verbatim.
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../server/lib/visual/browser-protocol');

const REMINDER = { type: 'text', text: '<system-reminder>You used a single tool call this turn. Prefer browser_batch to execute multiple actions in one call — it is significantly faster. Batch your next sequence of clicks, types, navigations, and screenshots together.</system-reminder>' };
const CONTEXT = [
  { type: 'text', text: '{"availableTabs":[{"tabId":1756474126,"title":"New Tab","url":"chrome://newtab/"}],"selectedTabId":1756474126,"tabGroupId":1444526727}' },
  { type: 'text', text: '\n\nTab Context:\n- Available tabs:\n  • tabId 1756474126: "New Tab" ("chrome://newtab/")' },
];
const CREATED = [
  { type: 'text', text: 'Created new tab. Tab ID: 1756474138' },
  { type: 'text', text: '\n\nTab Context:\n- Executed on tabId: 1756474138\n- Available tabs:\n  • tabId 1756474137: "Example Domain" ("https://example.com/")\n  • tabId 1756474138: "New Tab" ("chrome://newtab/")' },
];
const NO_GROUP = [{ type: 'text', text: "This session has no tab group of its own. Any tabs opened earlier in this conversation may still be open in Chrome, in a group this session cannot see or control. Use createIfEmpty: true to create this session's group." }];

const inventory = { state: 'inventory', groupId: 1444526727, selectedTabId: 1756474126,
  tabs: [{ tabId: 1756474126, url: 'chrome://newtab/', title: 'New Tab' }] };

test('a live tab list is read, with or without the reminder, as blocks or one string', () => {
  assert.deepEqual(P.parseContext(CONTEXT), inventory);
  assert.deepEqual(P.parseContext([...CONTEXT, REMINDER]), inventory);
  assert.deepEqual(P.parseContext({ content: [...CONTEXT, REMINDER] }), inventory);
  assert.deepEqual(P.parseContext(CONTEXT.map(b => b.text).join('')), inventory);
});

test('a live "created" result yields its tab id', () => {
  assert.equal(P.parseCreated(CREATED), 1756474138);
  assert.equal(P.parseCreated([...CREATED, REMINDER]), 1756474138);
});

test('the live no-group message is still no_group', () => {
  assert.deepEqual(P.parseContext([...NO_GROUP, REMINDER]), { state: 'no_group', reason: 'no_group' });
});

test('anything else is still refused', () => {
  assert.equal(P.parseContext([{ type: 'text', text: '{"availableTabs":[{"tabId":"x"}]}' }, CONTEXT[1]]).state, 'unsupported');
  assert.equal(P.parseContext([{ type: 'text', text: 'Some other prose' }, CONTEXT[1]]).state, 'unsupported');
  assert.equal(P.parseContext([{ type: 'text', text: '{"availableTabs":[] , broken' }, CONTEXT[1]]).state, 'unsupported');
});
