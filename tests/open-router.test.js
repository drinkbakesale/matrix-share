'use strict';
// Opening files and links on the computer in use (docs/spec-session-windows.md, "Opening files and links").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const S = require('../server/lib/visual/browser-state');
const SW = require('../server/lib/visual/session-window');
const R = require('../server/lib/open-router');
const Core = require('../browser/matrix-focus/session-core.js');
const { redirectTargets } = require('../scripts/shims/open');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mx-open-'));

test('the open shim redirects viewable files and links, and leaves the rest to /usr/bin/open', () => {
  const dir = tmp(); const png = path.join(dir, 'a.png'); fs.writeFileSync(png, 'x');
  assert.deepEqual(redirectTargets([png]), [png]);
  assert.deepEqual(redirectTargets(['-a', 'Preview', png]), [png]);
  assert.deepEqual(redirectTargets(['https://x.test/']), ['https://x.test/']);
  for (const argv of [['-R', png], ['-a', 'Xcode', png], ['-a', 'Terminal'], [dir], [path.join(dir, 'missing.png')], []]) assert.equal(redirectTargets(argv), null, argv.join(' '));
});

test('file links: only this Mac can mint them; they serve that one file, sandboxing pages', async () => {
  const dir = tmp(); const page = path.join(dir, '.hidden', 'r.html'); fs.mkdirSync(path.dirname(page)); fs.writeFileSync(page, '<p>hi</p>');
  const seen = [];
  const app = express();
  R.mount(app, { dir: path.join(dir, 'open'), port: 1, json: express.json(), service: () => ({ openForUser: async (s, urlFor) => { seen.push(urlFor('local')); return { ok: true }; } }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const call = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, res => {
      let out = ''; res.on('data', c => { out += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
    });
    req.on('error', reject); req.end(body);
  });
  try {
    const body = JSON.stringify({ session: 's', target: page });
    const json = { 'content-type': 'application/json' };
    assert.equal((await call('POST', '/api/open', { ...json, 'x-forwarded-for': '100.64.0.9' }, body)).status, 403);
    assert.equal((await call('POST', '/api/open', { ...json, origin: 'null' }, body)).status, 403);
    assert.equal((await call('POST', '/api/open', json, body)).status, 200);
    const link = new URL(seen[0]).pathname;
    const got = await call('GET', link);
    assert.equal(got.body, '<p>hi</p>');
    assert.match(got.headers['content-security-policy'], /^sandbox /);
    assert.equal((await call('GET', link, { 'x-forwarded-for': '203.0.113.5' })).status, 404, 'not for an address outside the tailnet');
    assert.equal((await call('GET', `/o/${'0'.repeat(32)}/r.html`)).status, 404);
    assert.equal((await call('GET', link.replace('r.html', 'style.css'))).status, 404, 'only the file itself');
  } finally { server.close(); }
});

function world() {
  const draft = { schema: 1, rev: 0, browsers: {}, bindings: {}, refs: {}, commands: {}, registrations: {}, views: {} };
  const { id } = S.createBrowser(draft, { label: 'C', device: 'Laptop', origin: 'x' }, 1000);
  const hello = now => { S.bridgeHello(draft, id, { bootId: 'boot-0001', protocol: '1', capabilities: ['session/1'], browserSession: 'run-000001' }, now); draft.browsers[id].host = '100.64.0.9'; };
  return { draft, id, hello };
}
const urlFor = host => `http://x.test/${host}`;

test('opens on the computer last clicked, and waits for it when it is away', () => {
  const w = world(); w.hello(1000);
  SW.requestFocus(w.draft, 'si_a', 1100, { host: '100.64.0.9' });
  const now = SW.openForUser(w.draft, 'si_a', urlFor, 1200);
  assert.equal(now.command.url, 'http://x.test/100.64.0.9');
  assert.deepEqual(now.command.groups, [], 'no window yet: the bridge makes one');
  const asleep = SW.openForUser(w.draft, 'si_a', urlFor, 900000);
  assert.equal(asleep.pending, true);
  w.hello(900100);
  const before = Object.keys(w.draft.commands).length;
  SW.flushPending(w.draft, w.draft.browsers[w.id], 900200);
  assert.equal(Object.keys(w.draft.commands).length, before + 1);
  assert.deepEqual(w.draft.pendingOpens, []);
});

test('the window the bridge creates belongs to the session afterwards', async () => {
  const w = world(); w.hello(1000);
  const made = SW.openForUser(w.draft, 'si_a', urlFor, 1100);
  const grouped = [];
  const chrome = {
    tabGroups: { get: async () => { throw new Error('gone'); }, update: async () => {} },
    tabs: { group: async o => { grouped.push(o); return 77; }, create: async () => assert.fail('no existing window') },
    windows: { create: async () => ({ id: 5, tabs: [{ id: 9 }] }) },
  };
  const mem = {};
  const core = Core.create({ chrome, storage: { getSession: async k => ({ [k]: mem[k] }), setSession: async o => Object.assign(mem, o) } });
  const result = await core.handle(SW.wire(made.command));
  assert.equal(result.groupId, 77);
  SW.complete(w.draft, made.command, result, 1200);
  assert.deepEqual(SW.sessionGroups(w.draft, w.draft.browsers[w.id], 'si_a'), [77]);
});

test('a localhost link opened on another computer uses this Mac\'s tailnet address, or is refused', async () => {
  const served = await R.localUrl('http://localhost:5173/a?b=1', { address: '100.64.0.1', probe: async () => true });
  assert.equal(served('100.64.0.9'), 'http://100.64.0.1:5173/a?b=1');
  assert.equal(served('local'), 'http://localhost:5173/a?b=1');
  const closed = await R.localUrl('http://127.0.0.1:5173/', { address: '100.64.0.1', probe: async () => false });
  assert.throws(() => closed('100.64.0.9'), /only answers on this Mac/);
  assert.equal((await R.localUrl('https://x.test/'))('100.64.0.9'), 'https://x.test/');
});

test('opening finds the same window a click would, including tabs recorded while the bridge was missing', () => {
  const w = world(); w.hello(100000);
  const old = S.createBrowser(w.draft, { label: 'C', device: 'Studio', origin: 'x' }, 1000).id;
  w.draft.bindings.k = { incarnation: 'si_a', conversationId: 'c', browserId: old, inventory: { groupId: 42, observedAt: 2000 } };
  SW.requestFocus(w.draft, 'si_a', 100100, { host: '100.64.0.9' });
  assert.deepEqual(SW.openForUser(w.draft, 'si_a', urlFor, 100200).command.groups, [42]);
});

test('a tab opened into the window Matrix made joins its group; Claude\'s groups are left alone', async () => {
  for (const [title, joined] of [['Matrix', 1], ['Claude', 0]]) {
    const grouped = [];
    const chrome = {
      tabGroups: { get: async () => ({ windowId: 5, title }) },
      tabs: { create: async () => ({ id: 9 }), group: async o => grouped.push(o) },
    };
    const mem = {};
    const core = Core.create({ chrome, storage: { getSession: async k => ({ [k]: mem[k] }), setSession: async o => Object.assign(mem, o) } });
    await core.handle({ op: 'open', id: 'cmd1', groups: [77], url: 'https://x.test/' });
    assert.equal(grouped.length, joined, title);
  }
});

test('the Matrix Desktop window is never resized or given pages, even if its tab sits in a session\'s group', async () => {
  const touched = [];
  const chrome = {
    tabGroups: { get: async () => ({ windowId: 1, title: 'Claude' }), update: async () => {} },
    tabs: { query: async () => [{ url: 'http://100.64.0.1:7778/desktop.html' }], create: async () => assert.fail('page put in Matrix window'), group: async () => 77 },
    windows: { create: async () => ({ id: 5, tabs: [{ id: 9 }] }), update: async id => touched.push(id), getAll: async () => [] },
  };
  const mem = {};
  const core = Core.create({ chrome, storage: { getSession: async k => ({ [k]: mem[k] }), setSession: async o => Object.assign(mem, o) } });
  assert.equal((await core.handle({ op: 'focus', id: 'c1', groups: [3], revision: 1 })).reason, 'no_window');
  assert.equal((await core.handle({ op: 'open', id: 'c2', groups: [3], url: 'https://x.test/' })).windowId, 5);
  assert.deepEqual(touched, []);
});

test('a window whose group is gone is re-linked by its pages, labelled, and remembered; ambiguity links nothing', async () => {
  const w = world(); w.hello(1000);
  w.draft.bindings.k = { incarnation: 'si_a', conversationId: 'c', browserId: w.id, inventory: { groupId: 3, observedAt: 900, tabs: [{ url: 'https://x.test/p#a' }] } };
  const made = SW.requestFocus(w.draft, 'si_a', 1100, { label: 'pottery' });
  assert.deepEqual(made.command.hints, ['https://x.test/p#a']);
  const wire = SW.wire(made.command);
  assert.equal(Core.canonical(wire), SW.canonical(wire));
  const run = async windows => {
    const titles = []; const mem = {};
    const chrome = {
      tabGroups: { get: async () => { throw new Error('gone'); }, update: async (id, o) => titles.push(o.title) },
      tabs: { query: async () => [], group: async () => 88 },
      windows: { getAll: async o => (o.populate ? windows : []), get: async id => ({ id, state: 'normal', left: 0, top: 0, width: 800, height: 600 }), update: async () => {}, getLastFocused: async () => null },
    };
    const core = Core.create({ chrome, storage: { getSession: async k => ({ [k]: mem[k] }), setSession: async o => Object.assign(mem, o) } });
    return { result: await core.handle(wire), titles };
  };
  const page = (id, groupId = -1) => ({ id, tabs: [{ id: id * 10, groupId, url: 'https://x.test/p' }] });
  const one = await run([page(1, 5), page(2)]);
  assert.deepEqual([one.result.windowId, one.result.groupId, one.titles], [2, 88, ['◆ pottery']]);
  assert.equal((await run([page(2), page(3)])).result.reason, 'no_window', 'two candidates');
  SW.complete(w.draft, made.command, one.result, 1200);
  assert.ok(SW.sessionGroups(w.draft, w.draft.browsers[w.id], 'si_a').includes(88));
});

test('clicking a session does not wait for a new tmux scan once one has been made', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../server/lib/visual/browser-service.js'), 'utf8');
  assert.match(src, /async function focusSession[^\n]*\n\s*const incarnation = await sessionIncarnation\(name, \{ quick: true \}\)/);
  const fn = fs.readFileSync(path.join(__dirname, '../server/lib/visual/registry.js'), 'utf8').match(/async function lastKnownByName[\s\S]*?\n  }\n/)[0];
  let scans = 0; let live = 0;
  const cached = { snap: { sessions: [{ name: 'a', incarnation: 'si_a' }] } };
  const lastKnown = new Function('cached', 'snapshot', 'liveByName', `return (${fn.trim()})`)(cached, () => { scans++; return new Promise(() => {}); }, async () => { live++; return 'scanned'; });
  assert.equal((await lastKnown('a')).live.incarnation, 'si_a', 'answers while the scan is still running');
  assert.equal(await lastKnown('new'), 'scanned', 'an unknown name waits for a scan');
  assert.deepEqual([scans, live], [1, 1]);
});
