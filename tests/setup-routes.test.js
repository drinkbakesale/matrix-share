'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mount } = require('../server/lib/setup-routes');

async function boot(notify) {
  const app = express(); app.use(express.json());
  mount(app, { notify, home: fs.mkdtempSync(path.join(os.tmpdir(), 'setup-routes-')), port: 7778 });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (p) => fetch(url + p, { method: 'POST' }).then(async r => ({ status: r.status, body: await r.json() }));
  return { url, post, close: () => server.close() };
}

test('status answers with the checklist; the test alert refuses without a subscribed phone and confirms only after a send', async () => {
  let subs = 0, sends = 0;
  const notify = { hasVapid: () => true, subscriptionCount: () => subs, sendTestPush: async () => { sends += 1; return { ok: true, sent: 1, failed: 0 }; } };
  const t = await boot(notify);
  try {
    const st = await fetch(`${t.url}/api/setup/status`).then(r => r.json());
    assert.equal(st.version, 1); assert.ok(Array.isArray(st.checks)); assert.equal(st.local, true);
    assert.equal((await t.post('/api/setup/test-alert')).status, 409);
    assert.equal(sends, 0);
    assert.equal((await t.post('/api/setup/test-alert/confirm')).status, 409, 'cannot confirm what was never sent');
    subs = 1;
    assert.equal((await t.post('/api/setup/test-alert')).status, 200);
    assert.equal(sends, 1);
    assert.equal((await t.post('/api/setup/test-alert/confirm')).status, 200);
    const after = await fetch(`${t.url}/api/setup/status`).then(r => r.json());
    assert.equal(after.checks.find(c => c.id === 'phone.testalert').state, 'ok');
  } finally { t.close(); }
});

test('a push service refusal is reported, not hidden', async () => {
  const notify = { hasVapid: () => true, subscriptionCount: () => 1, sendTestPush: async () => ({ ok: false, sent: 0, failed: 1, errors: [403] }) };
  const t = await boot(notify);
  try {
    const r = await t.post('/api/setup/test-alert');
    assert.equal(r.status, 502); assert.match(r.body.message, /refused/i);
  } finally { t.close(); }
});
