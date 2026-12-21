'use strict';
// Session windows (docs/spec-session-windows.md): one Chrome window per Matrix session, click-to-focus, adoption of a
// restarted Claude's new group, and the per-project access record.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const S = require('../server/lib/visual/browser-state');
const SW = require('../server/lib/visual/session-window');
const G = require('../server/lib/visual/browser-gate');
const P = require('../server/lib/visual/browser-protocol');
const Core = require('../browser/matrix-focus/session-core.js');
const A = require('../server/lib/project-access');

const blank = () => ({ schema: 1, rev: 0, browsers: {}, bindings: {}, refs: {}, commands: {}, registrations: {}, views: {} });

function world() {
  const draft = blank();
  let now = 1000;
  const { id } = S.createBrowser(draft, { label: 'Chrome', device: 'Studio', origin: 'http://127.0.0.1:7778' }, now);
  S.bridgeHello(draft, id, { bootId: 'boot-0001', protocol: '1', capabilities: ['inventory/1', 'open/1', 'session/1'], browserSession: 'run-000001' }, now);
  const tick = (ms = 100) => (now += ms);
  const conv = (conversationId, paneId = '%1') => {
    const binding = { incarnation: 'si_a', conversationId, browserId: id };
    S.registerConversation(draft, { conversationId, incarnation: 'si_a', paneId, socketPath: '/tmp/s' }, tick());
    return binding;
  };
  const show = (binding, groupId, tabs) => {
    const parsed = { state: 'inventory', groupId, selectedTabId: tabs[0], tabs: tabs.map(t => ({ tabId: t, url: `https://x.test/${t}`, title: 't' })) };
    S.applyContext(draft, binding, parsed, tick());
    return SW.maybeAdopt(draft, binding, groupId, tick());
  };
  return { draft, id, tick, conv, show, now: () => now };
}

test('first group of a session: one adopt check (it may sit in another session\'s window), nothing to merge', () => {
  const w = world();
  const c = w.show(w.conv('c1'), 11, [1, 2]);
  assert.deepEqual([c.op, c.primary, c.groups, c.superseded], ['adopt', 11, [11], []]);
  assert.equal(w.show(w.conv('c1'), 11, [1, 2]), null, 'seen again: no second check');
});

test('a restarted Claude in the same pane: its new group is adopted into the session window and inherits the old tabs', () => {
  const w = world();
  w.show(w.conv('c1'), 11, [1, 2]);
  const c = w.show(w.conv('c2'), 22, [3]);
  assert.ok(c, 'an adopt command is queued');
  assert.equal(c.op, 'adopt');
  assert.equal(c.primary, 22);
  assert.deepEqual(c.groups, [22, 11]);
  assert.deepEqual(c.superseded, [11]);
  // Seen again (a later observation of the same group): no second adopt.
  assert.equal(w.show(w.conv('c2'), 22, [3, 1, 2]), null);
});

test('/clear closed the old tabs: the next conversation in the pane re-opens them once; a window closed long before stays closed', () => {
  // Live 2026-12-03: /clear in swt-b and swt-c closed the conversation's tabs within 3 s (a restart leaves them), so the
  // new conversation saw nothing and Claude made a new window.
  const w = world();
  const c1 = w.conv('c1');
  w.show(c1, 11, [1, 2]);
  const b1 = w.draft.bindings[`si_a|c1|${w.id}`];
  b1.lastTabs = { groupId: 11, at: w.tick(), urls: ['https://x.test/1', 'https://x.test/2'] };   // what group_gone records
  const c = w.show(w.conv('c2'), 22, [3]);
  assert.deepEqual(c.reopen, ['https://x.test/1', 'https://x.test/2']);
  assert.ok(SW.wire(c).reopen, 'sent to the bridge');
  assert.match(SW.canonical(c), /x\.test\/1/, 'signed');
  assert.equal(w.show(w.conv('c3'), 33, [4]).reopen, undefined, 'handed to one conversation only');

  const v = world();
  v.show(v.conv('c1'), 11, [1]);
  v.draft.bindings[`si_a|c1|${v.id}`].lastTabs = { groupId: 11, at: v.tick(), urls: ['https://x.test/1'] };
  v.tick(120000);                                                    // the user closed it two minutes before
  assert.equal(v.show(v.conv('c2'), 22, [3]).reopen, undefined);
});

test('bridge adopt: re-opens the cleared pages inside the new group, in the session window', async () => {
  const f = fakeChrome();
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'adopt', groups: [11], primary: 11, superseded: [], reopen: ['https://x.test/a', 'javascript:alert(1)', 'https://x.test/b'] });
  assert.equal(r.ok, true); assert.equal(r.reopened, 2, 'only http(s) pages');
  const created = f.calls.filter(c => c[0] === 'tabs.create');
  assert.deepEqual(created.map(c => [c[1].url, c[1].windowId]), [['https://x.test/a', 1], ['https://x.test/b', 1]]);
  assert.equal(f.calls.find(c => c[0] === 'tabs.group')[1].groupId, 11);
  const bad = await core.handle({ op: 'adopt', groups: [11], primary: 11, superseded: [], reopen: 'https://x.test/a' });
  assert.equal(bad.reason, 'malformed_command');
});

test('a second Claude in ANOTHER pane of the session shares the window but keeps its own tabs', () => {
  const w = world();
  w.show(w.conv('c1', '%1'), 11, [1]);
  const c = w.show(w.conv('c2', '%2'), 22, [3]);
  assert.deepEqual(c.superseded, []);
});

test('focus: no window yet, then newest click wins and the command is signed in the bridge canonical form', () => {
  const w = world();
  const none = SW.requestFocus(w.draft, 'si_a', w.now());
  assert.equal(none.ok, false); assert.equal(none.code, 'no_window');
  w.show(w.conv('c1'), 11, [1]);
  const a = SW.requestFocus(w.draft, 'si_a', w.tick());
  const b = SW.requestFocus(w.draft, 'si_a', w.tick());
  assert.ok(b.command.revision > a.command.revision);
  assert.equal(w.draft.commands[a.command.id].state, 'failed', 'an older queued click is dropped');
  const out = S.takeCommands(w.draft, w.id, w.tick()).filter(c => c.op === 'focus');
  assert.equal(out.length, 1);
  const br = w.draft.browsers[w.id];
  const mac = crypto.createHmac('sha256', br.tokenHash).update(Core.canonical(out[0])).digest('hex');
  assert.equal(out[0].mac, mac);
  // The answer's bounds become the remembered rectangle.
  S.completeCommand(w.draft, w.id, out[0].id, { ok: true, windowId: 7, bounds: { left: 10, top: 20, width: 900, height: 700 } }, w.tick());
  assert.deepEqual(br.focusBounds, { left: 10, top: 20, width: 900, height: 700 });
});

test('a browser that does not speak session/1 is never sent session commands', () => {
  const w = world();
  w.show(w.conv('c1'), 11, [1]);
  S.bridgeHello(w.draft, w.id, { bootId: 'boot-0001', protocol: '1', capabilities: ['inventory/1'], browserSession: 'run-000001' }, w.tick());
  assert.equal(SW.requestFocus(w.draft, 'si_a', w.tick()).code, 'bridge_unavailable');
});

// ---- bridge side, against a Chrome double -------------------------------------------------------------------------
function fakeChrome() {
  const windows = new Map([[1, { id: 1, state: 'normal', left: 0, top: 0, width: 800, height: 600 }], [2, { id: 2, state: 'minimized', left: 50, top: 50, width: 500, height: 400 }], [3, { id: 3, state: 'normal', left: 5, top: 5, width: 1000, height: 900 }]]);
  const groups = new Map([[11, { id: 11, windowId: 1 }], [22, { id: 22, windowId: 2 }]]);
  const tabs = new Map([[101, { id: 101, groupId: 11, windowId: 1 }], [102, { id: 102, groupId: 11, windowId: 1 }], [201, { id: 201, groupId: 22, windowId: 2 }]]);
  const calls = [];
  const chrome = {
    windows: {
      get: async id => { const w = windows.get(id); if (!w) throw new Error('No window'); return { ...w }; },
      create: async p => {
        if (p.tabId !== undefined) throw new Error('a window must not be made from a grouped tab (it can empty the group)');
        const id = 10 + windows.size; windows.set(id, { id, state: 'normal', left: 0, top: 0, width: 800, height: 600 });
        const blank = { id: 500 + id, groupId: -1, windowId: id }; tabs.set(blank.id, blank); calls.push(['windows.create', p]);
        return { id, tabs: [{ id: blank.id }] };
      },
      update: async (id, p) => {
        calls.push(['windows.update', id, p]);
        if ('state' in p && ('left' in p || 'width' in p)) throw new Error('state with bounds');
        Object.assign(windows.get(id), p);
        return { ...windows.get(id) };
      },
    },
    tabGroups: {
      get: async id => { const g = groups.get(id); if (!g) throw new Error('No group'); return { ...g }; },
      move: async (id, p) => { calls.push(['tabGroups.move', id, p]); groups.get(id).windowId = p.windowId; for (const t of tabs.values()) if (t.groupId === id) t.windowId = p.windowId; },
    },
    tabs: {
      query: async q => [...tabs.values()].filter(t => ('groupId' in q ? t.groupId === q.groupId : t.windowId === q.windowId)).map(t => ({ ...t })),
      move: async (ids, p) => { calls.push(['tabs.move', ids, p]); for (const i of ids) tabs.get(i).windowId = p.windowId; },
      group: async p => { calls.push(['tabs.group', p]); for (const i of p.tabIds) tabs.get(i).groupId = p.groupId; },
      remove: async id => { calls.push(['tabs.remove', id]); tabs.delete(id); },
      create: async p => { calls.push(['tabs.create', p]); const t = { id: 900 + calls.length, groupId: -1, windowId: p.windowId, url: p.url }; tabs.set(t.id, t); return t; },
    },
  };
  const sess = {};
  const storage = { getSession: async k => (k in sess ? { [k]: sess[k] } : {}), setSession: async o => { Object.assign(sess, o); } };
  return { chrome, storage, calls, windows, groups, tabs, sess };
}

test('bridge focus: restores, takes the previous front window\'s rectangle, focuses; an older revision is dropped', async () => {
  const f = fakeChrome();
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r1 = await core.handle({ op: 'focus', groups: [11], revision: 1, bounds: null });
  assert.equal(r1.ok, true); assert.equal(r1.windowId, 1);
  const r2 = await core.handle({ op: 'focus', groups: [99, 22], revision: 2, bounds: null });   // 99 is gone: falls through to 22
  assert.equal(r2.ok, true); assert.equal(r2.windowId, 2);
  assert.equal(f.windows.get(2).state, 'normal');
  assert.deepEqual([f.windows.get(2).left, f.windows.get(2).width], [0, 800], 'window 2 took window 1\'s rectangle');
  assert.deepEqual(f.calls.filter(c => c[0] === 'windows.update' && c[1] === 2).map(c => Object.keys(c[2]).join()), ['state', 'left,top,width,height', 'focused']);
  const stale = await core.handle({ op: 'focus', groups: [11], revision: 1 });
  assert.equal(stale.reason, 'superseded');
  const none = await core.handle({ op: 'focus', groups: [99], revision: 3 });
  assert.equal(none.reason, 'no_window');
});

test('bridge focus from Matrix Desktop: the session window sits beside it and the Desktop keeps the keyboard', async () => {
  // Live 2026-12-03 (real mouse clicks): with the session window key, the next click on a Desktop row was spent by macOS
  // on re-activating the Desktop window and never reached the page, so every other click did nothing.
  const f = fakeChrome();
  f.windows.set(4, { id: 4, state: 'normal', left: 0, top: 0, width: 600, height: 900 });            // Matrix Desktop
  f.tabs.set(401, { id: 401, groupId: -1, windowId: 4, active: true, url: 'http://localhost:7778/desktop.html' });
  const populated = id => ({ ...f.windows.get(id), tabs: [...f.tabs.values()].filter(t => t.windowId === id) });
  f.chrome.windows.getAll = async () => [...f.windows.keys()].map(populated);
  let lastFocused = 1;                     // live case: after the first-click rescue Chrome still named the session window
  f.chrome.windows.getLastFocused = async () => populated(lastFocused);
  const update = f.chrome.windows.update;
  f.chrome.windows.update = async (id, p) => { if (p.focused) lastFocused = id; return update(id, p); };
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'focus', groups: [11], revision: 1, bounds: { left: 0, top: 0, width: 1400, height: 900 } });
  assert.equal(r.ok, true); assert.equal(r.windowId, 1); assert.equal(r.desktopKept, true);
  assert.deepEqual([f.windows.get(1).left, f.windows.get(1).width], [600, 800], 'starts at the Desktop\'s right edge, keeps its right edge');
  assert.equal(lastFocused, 4, 'the Desktop window is focused last');
  const focusOrder = f.calls.filter(c => c[0] === 'windows.update' && c[2].focused).map(c => c[1]);
  assert.deepEqual(focusOrder, [1, 4], 'session window raised first, then the Desktop takes the keyboard back');

  // Not beside it (no room): the session window takes focus as before.
  const g = fakeChrome();
  g.windows.set(4, { id: 4, state: 'normal', left: 0, top: 0, width: 1300, height: 900 });
  g.tabs.set(401, { id: 401, groupId: -1, windowId: 4, active: true, url: 'http://localhost:7778/desktop.html' });
  g.chrome.windows.getAll = async () => [...g.windows.keys()].map(id => ({ ...g.windows.get(id), tabs: [...g.tabs.values()].filter(t => t.windowId === id) }));
  const r2 = await Core.create({ chrome: g.chrome, storage: g.storage }).handle({ op: 'focus', groups: [11], revision: 1, bounds: { left: 0, top: 0, width: 1400, height: 900 } });
  assert.equal(r2.desktopKept, false);
  assert.deepEqual(g.calls.filter(c => c[0] === 'windows.update' && c[2].focused).map(c => c[1]), [1]);

  // No window shows the Desktop: unchanged behaviour.
  const h = fakeChrome();
  h.chrome.windows.getAll = async () => [{ ...h.windows.get(3), tabs: [{ id: 9, active: true, url: 'https://example.com/' }] }];
  const r3 = await Core.create({ chrome: h.chrome, storage: h.storage }).handle({ op: 'focus', groups: [11], revision: 1, bounds: null });
  assert.equal(r3.desktopKept, false);
});

test('bridge adopt: the new group moves into the session window and the superseded group\'s tabs join it', async () => {
  const f = fakeChrome();
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'adopt', groups: [22, 11], primary: 22, superseded: [11] });
  assert.equal(r.ok, true);
  assert.equal(f.groups.get(22).windowId, 1, 'new group now lives in the session window');
  assert.deepEqual([...f.tabs.values()].filter(t => t.groupId === 22).map(t => t.id).sort(), [101, 102, 201]);
  assert.ok([...f.tabs.values()].every(t => t.windowId === 1));
});

test('bridge adopt: blank tabs from earlier conversations do not pile up; the new conversation keeps its own; no duplicate page', async () => {
  // Live 2026-12-03: every restart left its bootstrap New Tab open and the next adopt carried the old blanks along, so a
  // session window grew 3 -> 6 -> 8 tabs. Closing the NEW conversation's bootstrap tab instead made Claude-in-Chrome drop
  // its group and bootstrap again (live, bridge 2.0.8), so only inherited blanks may close.
  const f = fakeChrome();
  f.tabs.get(101).url = 'https://x.test/a';
  f.tabs.get(102).url = 'chrome://newtab/';                          // the previous conversation's bootstrap tab
  f.tabs.get(201).url = 'chrome://newtab/';                          // this conversation's bootstrap tab
  f.chrome.tabs.get = async id => { const t = f.tabs.get(id); if (!t) throw new Error('No tab'); return { ...t }; };
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'adopt', groups: [22, 11], primary: 22, superseded: [11], reopen: ['https://x.test/a', 'https://x.test/b', 'https://x.test/b'] });
  assert.equal(r.ok, true);
  assert.ok(!f.tabs.has(102), 'the inherited blank closes');
  assert.ok(f.tabs.has(201), 'the new conversation\'s own bootstrap tab stays');
  assert.equal(r.closedBlank, 1);
  assert.deepEqual([...f.tabs.values()].filter(t => t.groupId === 22).map(t => t.url).sort(), ['chrome://newtab/', 'https://x.test/a', 'https://x.test/b']);
  assert.equal(f.calls.filter(c => c[0] === 'tabs.create').length, 1, 'x.test/a is already open, x.test/b once');

  // Repeated restarts: the blank count stays at one, however many conversations came before.
  const g = fakeChrome();
  for (const id of [101, 102]) g.tabs.get(id).url = 'chrome://newtab/';
  g.tabs.get(201).url = 'chrome://newtab/';
  g.chrome.tabs.get = async id => ({ ...g.tabs.get(id) });
  await Core.create({ chrome: g.chrome, storage: g.storage }).handle({ op: 'adopt', groups: [22, 11], primary: 22, superseded: [11] });
  assert.deepEqual([...g.tabs.values()].filter(t => t.groupId === 22).map(t => t.id), [201]);

  // An inherited tab that started loading is not blank and stays.
  const h = fakeChrome();
  Object.assign(h.tabs.get(102), { url: 'chrome://newtab/', pendingUrl: 'https://x.test/c' });
  h.tabs.get(101).url = 'chrome://newtab/'; h.tabs.get(201).url = 'chrome://newtab/';
  h.chrome.tabs.get = async id => ({ ...h.tabs.get(id) });
  await Core.create({ chrome: h.chrome, storage: h.storage }).handle({ op: 'adopt', groups: [22, 11], primary: 22, superseded: [11] });
  assert.ok(h.tabs.has(102), 'a tab mid-navigation is kept');
  assert.ok(!h.tabs.has(101) && h.tabs.has(201));
});

test('bridge adopt: an inherited tab Claude-in-Chrome bounces out of the new group is grouped back once', async () => {
  // Live 2026-12-04 (tab-event log): the previous conversation's main tab joined the new group and was ungrouped 16 ms
  // later by Claude-in-Chrome (bounceSessionTabOutOfGroup); it stayed open in the session window, outside Claude's view.
  const f = fakeChrome();
  for (const [id, u] of [[101, 'https://x.test/a'], [102, 'https://x.test/b'], [201, 'chrome://newtab/']]) f.tabs.get(id).url = u;
  f.chrome.tabs.get = async id => { const t = f.tabs.get(id); if (!t) throw new Error('No tab'); return { ...t }; };
  const group = f.chrome.tabs.group; let bounces = 0;
  f.chrome.tabs.group = async p => { await group(p); if (p.groupId === 22 && p.tabIds.includes(101) && bounces++ === 0) f.tabs.get(101).groupId = -1; };
  const core = Core.create({ chrome: f.chrome, storage: f.storage, sleep: async () => {} });
  const r = await core.handle({ op: 'adopt', groups: [22, 11], primary: 22, superseded: [11] });
  assert.equal(r.ok, true);
  assert.deepEqual([...f.tabs.values()].filter(t => t.groupId === 22).map(t => t.id).sort(), [101, 102, 201], 'the bounced tab is back');
  assert.equal(r.regrouped, 1);

  // A merged tab the user dragged to another window is not pulled back.
  const g = fakeChrome();
  g.chrome.tabs.get = async id => ({ ...g.tabs.get(id) });
  const gg = g.chrome.tabs.group;
  g.chrome.tabs.group = async p => { await gg(p); if (p.groupId === 22 && p.tabIds.includes(101)) Object.assign(g.tabs.get(101), { groupId: -1, windowId: 3 }); };
  const r2 = await Core.create({ chrome: g.chrome, storage: g.storage, sleep: async () => {} }).handle({ op: 'adopt', groups: [22, 11], primary: 22, superseded: [11] });
  assert.equal(r2.regrouped, 0);
  assert.equal(g.tabs.get(101).groupId, -1);
});

test('bridge adopt (gather): other groups are pulled into the primary group\'s window', async () => {
  const f = fakeChrome();
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'adopt', groups: [22, 11], primary: 22, superseded: [], gather: true });
  assert.equal(r.ok, true);
  assert.equal(f.groups.get(11).windowId, 2);
  assert.equal(f.groups.get(22).windowId, 2);
});

test('bridge adopt: a first group that landed in ANOTHER session\'s window is moved to a window of its own', async () => {
  const f = fakeChrome();
  f.groups.get(22).windowId = 1; f.tabs.get(201).windowId = 1;       // Claude put the new session's group next to group 11
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'adopt', groups: [22], primary: 22, superseded: [], foreign: [11] });
  assert.equal(r.ok, true); assert.equal(r.split, true);
  assert.notEqual(f.groups.get(22).windowId, 1);
  assert.equal(f.tabs.get(201).groupId, 22, 'the single-tab group kept its tab (never emptied)');
  assert.equal([...f.tabs.values()].filter(t => t.windowId === f.groups.get(22).windowId).length, 1, 'the blank placeholder was closed');
  assert.equal(f.groups.get(11).windowId, 1, 'the other session is untouched');
  const again = await core.handle({ op: 'adopt', groups: [22], primary: 22, superseded: [], foreign: [11] });
  assert.equal(again.split, false, 'already alone: nothing moves');
});

test('bridge adopt: a first group that landed in the USER\'s window (e.g. Matrix Desktop) is moved to a window of its own', async () => {
  // Live 2026-12-03: Claude-in-Chrome put session swt-a's group into the Matrix Desktop window; adopt accepted that window
  // because it held no OTHER session's group, so clicking swt-a would have moved and resized Matrix Desktop itself.
  const f = fakeChrome();
  f.tabs.set(301, { id: 301, groupId: -1, windowId: 3 });           // the user's own tab (Matrix Desktop), ungrouped
  f.groups.get(22).windowId = 3; f.tabs.get(201).windowId = 3;       // Claude put the session's first group next to it
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'adopt', groups: [22], primary: 22, superseded: [], foreign: [11] });
  assert.equal(r.ok, true); assert.equal(r.split, true);
  assert.notEqual(r.windowId, 3);
  assert.equal(f.groups.get(22).windowId, r.windowId);
  assert.equal(f.tabs.get(301).windowId, 3, 'the user\'s tab stays where it was');
  assert.equal(f.tabs.get(201).groupId, 22, 'the group kept its tab');
});

test('bridge adopt (gather): a closed newest group is skipped; the newest live one leads', async () => {
  const f = fakeChrome();
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'adopt', groups: [99, 22, 11], primary: 99, superseded: [], gather: true });
  assert.equal(r.ok, true); assert.equal(r.windowId, 2);
  assert.equal(f.groups.get(11).windowId, 2);
});

test('bridge open: one ordinary tab in the session window, idempotent per command', async () => {
  const f = fakeChrome();
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ id: 'cmd_1', op: 'open', groups: [11], url: 'https://example.com/a' });
  assert.equal(r.ok, true); assert.equal(r.windowId, 1);
  const again = await core.handle({ id: 'cmd_1', op: 'open', groups: [11], url: 'https://example.com/a' });
  assert.equal(again.reason, 'duplicate');
  assert.equal(f.calls.filter(c => c[0] === 'tabs.create').length, 1);
  assert.equal((await core.handle({ id: 'cmd_2', op: 'open', groups: [11], url: 'javascript:alert(1)' })).reason, 'invalid_url');
});

// ---- gate: closing the session window earns exactly one new window ----------------------------------------------
test('gate: after the user closes the session window one new bootstrap is allowed, not two', () => {
  const w = world();
  const b = w.conv('c1');
  const ctx = input => ({ kind: 'context', input, binding: b, prefix: P.DEFAULT_PREFIX });
  S.declareIntent(w.draft, b, 'https://x.test/1', {}, w.tick());
  S.applyContext(w.draft, b, { state: 'no_group', reason: 'no_group' }, w.tick());
  assert.equal(G.decidePre(w.draft, ctx({ createIfEmpty: true }), w.tick()).decision, 'allow');
  S.applyContext(w.draft, b, { state: 'inventory', groupId: 11, selectedTabId: 1, tabs: [{ tabId: 1, url: 'https://x.test/1', title: 't' }] }, w.tick());
  // The user closes the window.
  S.applyContext(w.draft, b, { state: 'no_group', reason: 'group_gone' }, w.tick());
  S.declareIntent(w.draft, b, 'https://x.test/2', {}, w.tick());
  S.applyContext(w.draft, b, { state: 'no_group', reason: 'no_group' }, w.tick());
  const again = G.decidePre(w.draft, ctx({ createIfEmpty: true }), w.tick());
  assert.equal(again.decision, 'allow', JSON.stringify(again));
  // That bootstrap produced nothing visible yet and is unresolved: a second one is refused.
  S.applyContext(w.draft, b, { state: 'no_group', reason: 'no_group' }, w.tick());
  const third = G.decidePre(w.draft, ctx({ createIfEmpty: true }), w.tick());
  assert.equal(third.decision, 'deny');
});

// ---- project access record ---------------------------------------------------------------------------------------
test('project access: recorded per project, shown at session start, secrets refused', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mx-access-'));
  const env = { MATRIX_HOME: home };
  A.recordSite('proj-a', { site: 'zapier.com', account: 'example-user' }, env);
  const text = A.sessionText('proj-a', env);
  assert.match(text, /https:\/\/zapier\.com as example-user/);
  assert.match(text, /Before asking the user to log in/);
  assert.doesNotMatch(A.sessionText('proj-b', env), /zapier/);
  assert.throws(() => A.recordSite('proj-a', { site: 'x.com', account: 'password: hunter2' }, env), /secret/);
  assert.throws(() => A.recordSite('../etc', { site: 'x.com', account: 'a' }, env), /invalid project/);
  const st = fs.statSync(A.fileFor('proj-a', env));
  assert.equal(st.mode & 0o777, 0o600);
});

test('focus raises the user Chrome process, never an automation Chrome sharing the bundle id', () => {
  const ps = [
    '  497 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ' 1008 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/158/Helpers/chrome_crashpad_handler --monitor-self',
    '10067 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --no-startup-window --remote-debugging-port=58790 --user-data-dir=/tmp/x/student',
    '96134 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/x/teacher --remote-debugging-port=58787',
    '99001 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper --type=renderer',
  ].join('\n');
  assert.equal(SW.userChromePid(ps), 497);
  assert.equal(SW.userChromePid(ps.split('\n').slice(1).join('\n')), null, 'no default-profile Chrome: not guessed');
  assert.equal(SW.userChromePid(ps + '\n  600 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome'), null, 'two candidates: ambiguous');
});

test('bridge focus with the Desktop\'s screen area: beside the Desktop on its display, whatever rectangle was remembered', async () => {
  // Live 2026-12-03: the user moved Matrix Desktop to the other display; the remembered rectangle left the session
  // window under it.
  const f = fakeChrome();
  f.windows.set(4, { id: 4, state: 'normal', left: 0, top: 25, width: 1163, height: 1039 });
  f.tabs.set(401, { id: 401, groupId: -1, windowId: 4, active: true, url: 'http://localhost:7778/desktop.html' });
  f.chrome.windows.getAll = async () => [...f.windows.keys()].map(id => ({ ...f.windows.get(id), tabs: [...f.tabs.values()].filter(t => t.windowId === id) }));
  const core = Core.create({ chrome: f.chrome, storage: f.storage });
  const r = await core.handle({ op: 'focus', groups: [11], revision: 1, bounds: { left: 1163, top: 1114, width: 749, height: 1039 }, area: { left: 0, top: 25, width: 1920, height: 1055 } });
  assert.equal(r.desktopKept, true);
  assert.deepEqual([f.windows.get(1).left, f.windows.get(1).top, f.windows.get(1).width, f.windows.get(1).height], [1163, 25, 757, 1039]);
});

test('server: the Desktop\'s screen area rides the signed focus command; junk is dropped', () => {
  const w = world();
  w.show(w.conv('c1'), 11, [1]);
  const ok = SW.requestFocus(w.draft, 'si_a', w.tick(), { area: { left: 0, top: 25, width: 1920, height: 1055 } });
  assert.deepEqual(SW.wire(ok.command).area, { left: 0, top: 25, width: 1920, height: 1055 });
  assert.match(SW.canonical(ok.command), /"width":1920/);
  const junk = SW.requestFocus(w.draft, 'si_a', w.tick(), { area: { left: 'x' } });
  assert.equal(SW.wire(junk.command).area, undefined);
});

test('a click moves only the browser on the computer it came from', () => {
  const w = world();
  w.show(w.conv('c1'), 11, [1]);
  const away = SW.requestFocus(w.draft, 'si_a', w.tick(), { host: '100.64.0.9' });
  assert.equal(away.code, 'no_browser_here');
  assert.equal(Object.values(w.draft.commands).filter(c => c.op === 'focus').length, 0, 'nothing is queued for the other computer');
  assert.equal(SW.requestFocus(w.draft, 'si_a', w.tick(), { host: 'local' }).ok, true);
  const { id } = S.createBrowser(w.draft, { label: 'Chrome', device: 'Laptop', origin: 'x' }, w.tick());
  S.bridgeHello(w.draft, id, { bootId: 'boot-0002', protocol: '1', capabilities: ['session/1'], browserSession: 'run-000002' }, w.tick());
  w.draft.browsers[id].host = '100.64.0.9';
  assert.equal(SW.browserForSession(w.draft, 'si_a', w.tick(), '100.64.0.9').id, id);
  assert.equal(SW.browserForSession(w.draft, 'si_a', w.tick(), 'local').id, w.id);
});

test('clientHost: forwarded address is trusted only from a proxy on this Mac', () => {
  const nics = { en0: [{ address: '192.168.1.5' }], ts: [{ address: '100.64.0.1' }] };
  const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} });
  assert.equal(SW.clientHost(req('127.0.0.1'), nics), 'local');
  assert.equal(SW.clientHost(req('::ffff:100.64.0.1'), nics), 'local');
  assert.equal(SW.clientHost(req('127.0.0.1', '100.64.0.9'), nics), '100.64.0.9');
  assert.equal(SW.clientHost(req('::ffff:100.64.0.9'), nics), '100.64.0.9');
  assert.equal(SW.clientHost(req('100.64.0.9', '127.0.0.1'), nics), '100.64.0.9');
});

test('laptop bridge: tabs recorded while its bridge was missing can still be focused, and new ones attribute to it', () => {
  const w = world();
  w.show(w.conv('c1'), 11, [1]);
  const { id } = S.createBrowser(w.draft, { label: 'Chrome', device: 'Laptop', origin: 'x' }, w.tick());
  const later = w.tick(60000);
  S.bridgeHello(w.draft, id, { bootId: 'boot-0002', protocol: '1', capabilities: ['session/1'], browserSession: 'run-000002' }, later);
  w.draft.browsers[id].host = '100.64.0.9';
  const r = SW.requestFocus(w.draft, 'si_a', later, { host: '100.64.0.9' });
  assert.deepEqual(r.command.groups, [11]);
  assert.equal(S.drivingBrowserId(w.draft, w.id, later), id, 'the only connected bridge');
  w.draft.browsers[w.id].lastSeenAt = later;
  assert.equal(S.drivingBrowserId(w.draft, w.id, later), w.id, 'both connected: the configured one');
});
