'use strict';
// Collision UI and route-boundary scenarios: the REAL collision routes and service over evidence
// produced by the shipped hook, with both shipped clients in a real Chromium for the UI case.

const fs = require('fs');
const path = require('path');
const E = require('./env.cjs');
const U = require('./ui.cjs');

const { Lab, SESSIONS, makeRepo, addWorktree, agree } = E;
const MARKUP = '<img src=x onerror="window.__xss=1">B';
const WEIRD = 'src/<i>x</i>.js';
const CLIENT_NAMES = ['desktop', 'phone'];

// A and B edit src/a.js and a file whose name is markup (same worktree); A and C edit src/b.js
// from different worktrees of one repository; D edits a file nobody else touches.
async function collidingLab() {
  const lab = new Lab('cui');
  lab.repo = makeRepo(lab.root, 'proj', ['src/a.js', 'src/b.js', 'src/c.js', WEIRD]);
  lab.linked = addWorktree(lab.repo, path.join(lab.root, 'linked-tree'));
  lab.session('A', { project: 'alpha', cwd: lab.repo }); lab.session('B', { project: MARKUP, cwd: lab.repo });
  lab.session('C', { project: 'gamma', cwd: lab.linked }); lab.session('D', { project: 'delta', cwd: lab.repo });
  for (const f of ['src/a.js', WEIRD, 'src/b.js']) await lab.runHook('post', 'A', { file: f });
  for (const f of ['src/a.js', WEIRD]) await lab.runHook('post', 'B', { file: f });
  await lab.runHook('post', 'C', { file: 'src/b.js', cwd: lab.linked });
  await lab.runHook('post', 'D', { file: 'src/c.js' });
  return lab;
}
const rowsOf = lab => [['A', 'alpha'], ['B', MARKUP], ['C', 'gamma'], ['D', 'delta']].map(([n, label]) => ({ name: SESSIONS[n].tmux, label }));

async function collision_ui({ artifactDir }) {
  const browser = await U.launch();
  const per = {};
  try {
    for (const client of CLIENT_NAMES) {
      const lab = await collidingLab();
      const ui = await U.startUi({ lab, sessions: rowsOf(lab), service: lab.service() });
      const h = await U.openClient(browser, ui, client);
      const page = h.page;
      try {
        const badge = name => page.evaluate(sel => { const b = document.querySelector(sel); return b ? { text: b.textContent, kind: b.getAttribute('data-collision-badge') } : null; }, `${h.c.rowAny.replace('[data-session]', '')}[data-session="${name}"] .collision-badge`);
        // one completed poll puts the badge on both participants' rows
        await E.until(async () => (await badge('sess-a')) && (await badge('sess-b')) && (await badge('sess-c')), { what: 'badges' });
        const polls = ui.gate.log.filter(r => r.url === '/api/collisions').length;
        const badges = { A: await badge('sess-a'), B: await badge('sess-b'), C: await badge('sess-c'), D: await badge('sess-d') };
        const banner = async name => { await U.pick(h, name); await page.evaluate(() => collisionUi.refresh()); return page.evaluate(() => { const b = document.getElementById('collision-banner'); return { hidden: b.hidden, text: b.textContent, items: b.querySelectorAll('.collision-item').length }; }); };
        const seenBanner = {};
        for (const [n, tmux] of [['A', 'sess-a'], ['B', 'sess-b'], ['C', 'sess-c'], ['D', 'sess-d']]) seenBanner[n] = await banner(tmux);
        await page.screenshot({ path: path.join(artifactDir, `collision-${client}-D.png`) });
        await banner('sess-a'); await page.screenshot({ path: path.join(artifactDir, `collision-${client}-A.png`) });
        const markup = await page.evaluate(() => ({ ran: window.__xss === 1, img: Boolean(document.querySelector('#collision-banner img, #project-list img, #sessions img')), literal: document.getElementById('collision-banner').textContent.includes('<img src=x onerror') }));
        // B ends: its badge and its half of the collision go
        lab.end('B');
        await page.evaluate(() => collisionUi.refresh());
        await E.until(async () => !(await badge('sess-b')), { what: 'B badge removed' });
        const afterEnd = await banner('sess-a');
        // dismiss the A-C collision (current revision), then C edits again: a new revision shows again
        const dismissed = await (async () => { await page.click('.collision-dismiss'); await E.until(async () => (await page.evaluate(() => document.getElementById('collision-banner').hidden)), { what: 'banner gone after dismiss' }); return true; })();
        const stillBadge = await badge('sess-a');
        await lab.runHook('post', 'C', { file: 'src/b.js', cwd: lab.linked });
        await page.evaluate(() => collisionUi.refresh());
        const again = await E.until(async () => (await page.evaluate(() => { const b = document.getElementById('collision-banner'); return b.hidden ? null : b.textContent; })), { what: 'banner re-alerts' });
        fs.writeFileSync(path.join(artifactDir, `collision-${client}.json`), JSON.stringify({ polls, badges, seenBanner, afterEnd, again }, null, 2));
        per[client] = {
          within: polls <= 1 && Boolean(badges.A && badges.B), each: ['A', 'B', 'C'].every(n => !seenBanner[n].hidden && seenBanner[n].items >= 1), unrelated: !seenBanner.D.hidden || Boolean(badges.D),
          merge: /will conflict at merge/.test(seenBanner.C.text) && !/colliding now/.test(seenBanner.C.text) && badges.C.kind === 'merge' && /colliding now/.test(seenBanner.B.text) && !/will conflict at merge/.test(seenBanner.B.text)
            && /colliding now/.test(seenBanner.A.text) && /will conflict at merge/.test(seenBanner.A.text) && badges.B.kind === 'now',
          ended: afterEnd.items === 1 && !/colliding now/.test(afterEnd.text) && !stillBadge, realert: dismissed && /will conflict at merge/.test(again),
          markup: markup.ran || markup.img || !markup.literal,
        };
      } finally { await h.context.close(); await ui.close(); }
    }
  } finally { await browser.close(); }
  const v = CLIENT_NAMES.map(n => per[n]);
  return { clients: CLIENT_NAMES, bothRowsBadgedWithinOnePoll: v.every(x => x.within), eachParticipantBanner: v.every(x => x.each), unrelatedBanner: v.some(x => x.unrelated), mergeLabelCorrect: v.every(x => x.merge),
    endedRemoved: v.every(x => x.ended), newRevisionRealerts: v.every(x => x.realert), markupExecuted: v.some(x => x.markup) };
}

async function api_validation({ artifactDir }) {
  const lab = new Lab('api');
  lab.repo = makeRepo(lab.root);
  lab.session('A', { project: 'A', cwd: lab.repo }); lab.session('B', { project: 'B', cwd: lab.repo });
  for (const n of ['A', 'B']) await lab.runHook('post', n, { file: 'src/a.js' });
  const service = lab.service();
  const express = require('express');
  const app = express();
  require(path.join(E.REPO, 'server/lib/collision-routes')).mount(app, { service });
  const srv = await E.serve(app);
  try {
    const c = (await service.snapshot()).collisions[0];
    const host = `127.0.0.1:${srv.port}`;
    const ok = { 'Content-Type': 'application/json', Origin: `http://${host}` };
    const body = (keeper = SESSIONS.A.uuid, revision = c.revision) => JSON.stringify({ keeper, revision });
    const post = (route, headers, payload) => E.request({ port: srv.port, method: 'POST', path: `/api/collisions/${c.id}/${route}`, headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) }, body: payload });
    const state = () => ({ ops: lab.store().readOps().ops.length, typed: lab.typed.length, dismissed: JSON.stringify(lab.store().readState()), launches: lab.launches.length });
    const before = state();
    const origins = [
      { ...ok, Origin: `https://${host}` },                                // wrong scheme
      { ...ok, Origin: `http://127.0.0.1:${srv.port + 1}` },               // wrong port
      { ...ok, Origin: `http://evil.test:${srv.port}` },                   // wrong host
      { 'Content-Type': 'application/json' },                              // no Origin at all
      { ...ok, 'Sec-Fetch-Site': 'cross-site' },                           // browser says cross-site
    ];
    const byRoute = { handoff: [], dismiss: [] }; const traces = [];
    for (const route of ['handoff', 'dismiss']) for (const h of origins) {
      const r = await post(route, h, route === 'handoff' ? body() : JSON.stringify({ revision: c.revision }));
      traces.push({ route, status: r.status }); byRoute[route].push(r.status);
    }
    // each of the five origin cases must be refused by BOTH write routes
    const originStatuses = byRoute.handoff.map((s, i) => (byRoute.dismiss[i] === 403 ? s : byRoute.dismiss[i]));
    const malformed = await post('handoff', ok, '{"keeper":');
    const contentType = await post('handoff', { ...ok, 'Content-Type': 'text/plain' }, body());
    const oversize = await post('handoff', ok, JSON.stringify({ keeper: SESSIONS.A.uuid, revision: c.revision, pad: 'x'.repeat(4000) }));
    const invalidKeeper = await post('handoff', ok, body(SESSIONS.D.uuid));            // a well-formed id that is not in this collision
    const notAnId = await post('handoff', ok, body('not-a-uuid'));
    const extraKey = await post('handoff', ok, JSON.stringify({ keeper: SESSIONS.A.uuid, revision: c.revision, force: true }));
    const stale = await post('handoff', ok, body(SESSIONS.A.uuid, '0000000000000000'));
    const unknown = await E.request({ port: srv.port, method: 'POST', path: '/api/collisions/0000000000000000/handoff', headers: ok, body: body() });
    const staleDismiss = await post('dismiss', ok, JSON.stringify({ revision: '0000000000000000' }));
    await service.whenIdle();
    const after = state();
    const sideEffects = (after.ops - before.ops) + (after.typed - before.typed) + (after.launches - before.launches) + (after.dismissed !== before.dismissed ? 1 : 0);
    const valid = await post('handoff', ok, body());
    await service.whenIdle();
    const accepted = valid.status === 202 && valid.json && valid.json.ok === true && lab.store().readOps().ops.length === 1 && lab.typedTo('B').length === 1;
    fs.writeFileSync(path.join(artifactDir, 'api-validation.json'), JSON.stringify({ traces, malformed: malformed.status, contentType: contentType.status, oversize: oversize.status, invalidKeeper: invalidKeeper.status,
      notAnId: notAnId.status, extraKey: extraKey.status, stale: stale.status, unknown: unknown.status, staleDismiss: staleDismiss.status, before, after, valid: valid.status }, null, 2));
    if (![notAnId, extraKey].every(r => r.status === 400) || unknown.status !== 404 || staleDismiss.status !== 409) throw new Error('route validation answered unexpectedly; see api-validation.json');
    return { originStatuses: originStatuses.slice(0, 5), malformedStatus: malformed.status, contentTypeStatus: contentType.status, oversizeStatus: oversize.status, invalidKeeperStatus: invalidKeeper.status,
      staleStatus: stale.status, rejectedSideEffects: sideEffects, validAccepted: accepted };
  } finally { await srv.close(); }
}

module.exports = { collision_ui, api_validation, collidingLab };
