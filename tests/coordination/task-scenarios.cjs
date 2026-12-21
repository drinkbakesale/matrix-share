'use strict';
// Session task list scenarios. Both shipped clients (desktop.html and the phone's index.html) run in
// a real Chromium against the real task routes; only the task data and unrelated endpoints are scripted.

const fs = require('fs');
const path = require('path');
const E = require('./env.cjs');
const U = require('./ui.cjs');

const { Lab, SESSIONS, agree } = E;
const P = 'proj-p'; const Q = 'proj-q';
const CLIENT_NAMES = ['desktop', 'phone'];
const XSS = '<img src=x onerror="window.__xss=1">Fix <b>footer</b>';

async function fixture({ long = false } = {}) {
  const lab = new Lab('tasks'); lab.repo = lab.root;
  const book = new U.TaskBook();
  const link = (n, project) => lab.session(n, { project, cwd: lab.root });
  link('A', P); link('B', P); link('C', Q); link('D', P); link('E', '');
  lab.tmux.pane('%20', 'sess-u');                                  // U is a live tmux session with no conversation record
  const a = SESSIONS.A.uuid; const b = SESSIONS.B.uuid; const c = SESSIONS.C.uuid; const e = SESSIONS.E.uuid;
  const t = (id, title, status, conversationId, projectId, extra = {}) => book.add({ id, title, status, conversationId, projectId, ...extra });
  t('a1', long ? 'L'.repeat(180) : 'Build the uploader', 'open', a, P);
  t('a2', 'Add retry to uploads', 'awaiting_confirmation', a, P);
  t('a3', 'Rename the label', 'done', a, P);
  t('a4', 'Old unfinished migration', 'open', a, P, { archived: true });
  t('b1', 'Fix the footer', 'open', b, P);
  t('c1', 'Other project work', 'open', c, Q);
  t('e1', 'Unassigned chore', 'open', e, null);
  book.sessionRows = [
    { conversationId: a, projectId: P, title: long ? 'S'.repeat(90) : 'Uploader work', tmuxSession: 'sess-a' }, { conversationId: b, projectId: P, title: 'Footer work', tmuxSession: 'sess-b' },
    { conversationId: c, projectId: Q, title: 'Other work', tmuxSession: 'sess-c' }, { conversationId: SESSIONS.D.uuid, projectId: P, title: 'Idle work', tmuxSession: 'sess-d' },
    { conversationId: e, projectId: null, title: 'Chore work', tmuxSession: 'sess-e' },
  ];
  const label = { A: long ? 'alpha-'.repeat(12) : 'alpha', B: 'beta', C: 'gamma', D: 'delta', E: 'epsilon' };
  const sessions = [...Object.keys(label).map(n => ({ name: SESSIONS[n].tmux, label: label[n] })), { name: 'sess-u', label: 'unlinked' }];
  const ui = await U.startUi({ lab, sessions, book });
  return { lab, book, ui, a, b };
}
const forClients = async (fn) => {
  const browser = await U.launch();
  try { const out = {}; for (const client of CLIENT_NAMES) { const f = await fixture(); out[client] = await fn(client, browser, f).finally(() => f.ui.close()); } return out; } finally { await browser.close(); }
};
const tasksOnly = rows => rows.sort();

async function expandAndRead(h) {
  await h.page.evaluate(() => document.querySelectorAll('#session-tasks-body details').forEach(d => { d.open = true; }));
  return (await U.taskState(h));
}

async function tasks_scope({ artifactDir }) {
  const per = await forClients(async (client, browser, f) => {
    const h = await U.openClient(browser, f.ui, client);
    await U.pick(h, 'sess-a');
    const s0 = await U.waitTasks(h, s => s.button === 'Tasks (2)', 'Tasks (2) for A');
    await h.page.click('#session-tasks-btn');
    const own = await U.waitTasks(h, s => s.expanded === 'true' && s.ids.length === 4, 'A session list');
    const sessionIds = (await expandAndRead(h)).ids;
    await h.page.click('#st-tab-project');
    const proj = await U.waitTasks(h, s => s.project === 'true' && s.ids.length === 5, 'P project list');
    const projectIds = (await expandAndRead(h)).ids;
    const labels = await h.page.evaluate(() => { const meta = id => (document.querySelector(`#session-tasks-body [data-task-id="${id}"] .task-meta`) || {}).textContent || ''; return { a1: meta('a1'), b1: meta('b1') }; });
    await h.page.click('#st-tab-session');
    const back = await U.waitTasks(h, s => s.session === 'true' && s.ids.length === 4, 'back on Session');
    // D: linked, no tasks of its own, still a member of project P
    await U.pick(h, 'sess-d');
    await U.waitTasks(h, s => s.button === 'Tasks (0)' && s.session === 'true', 'D has no tasks');
    await U.ensureOpen(h);
    const dOwn = (await expandAndRead(h)).ids;
    await h.page.click('#st-tab-project');
    const dProj = (await U.waitTasks(h, s => s.project === 'true' && s.ids.length === 5, 'D project list')).ids;
    // U: no conversation record: empty, no Project tab, never everybody's tasks
    await U.pick(h, 'sess-u');
    await U.ensureOpen(h);
    const u = await U.waitTasks(h, s => s.button === 'Tasks (0)' && s.session === 'true' && s.ids.length === 0 && /No task list/.test(s.empty), 'unlinked is empty');
    // E: known unassigned project: asks for project= (empty), not for everything
    await U.pick(h, 'sess-e');
    await U.waitTasks(h, s => s.button === 'Tasks (1)', 'E count');
    await U.ensureOpen(h);
    await h.page.click('#st-tab-project');
    const e = await U.waitTasks(h, s => s.project === 'true' && s.ids.length === 1, 'E project list');
    const marked = f.ui.gate.log.filter(r => r.marker === 'session-tasks' && r.method === 'GET');
    const scoped = marked.every(r => /^\/api\/tasks\/scope\?tmux=/.test(r.url) || /^\/api\/tasks\?(conversation|project)=/.test(r.url));
    const emptyProject = marked.some(r => r.url === '/api/tasks?project=');
    await h.page.screenshot({ path: path.join(artifactDir, `scope-${client}.png`) });
    await h.context.close();
    return { count: Number(/\((\d+)\)/.exec(s0.button)[1]), sessionIds, projectIds, labels: labels.b1.includes('sess-b') && labels.a1.includes('sess-a'), linkedEmpty: dOwn.length === 0 && dProj.length === 5,
      unlinked: u.ids, projectTabOffForUnlinked: u.projectDisabled === true, unassigned: e.ids, scoped, emptyProject, unassignedOnly: e.ids.join() === 'e1', own: own.ids.length, back: back.ids.length };
  });
  const vals = CLIENT_NAMES.map(n => per[n]);
  return {
    clients: CLIENT_NAMES, count: agree(vals, v => v.count), sessionIds: agree(vals, v => v.sessionIds), projectIds: agree(vals, v => v.projectIds),
    projectSessionLabels: vals.every(v => v.labels), linkedEmptyProjectWorks: vals.every(v => v.linkedEmpty), unlinkedIds: agree(vals, v => v.unlinked),
    unassignedNotWildcard: vals.every(v => v.emptyProject && v.unassignedOnly), scopedRequests: vals.every(v => v.scoped && v.projectTabOffForUnlinked),
  };
}

async function tasks_races({ artifactDir }) {
  const per = await forClients(async (client, browser, f) => {
    const h = await U.openClient(browser, f.ui, client);
    const A_IDS = new Set(['a1', 'a2', 'a3', 'a4']);
    const leaks = [];
    const isConv = id => req => req.method === 'GET' && req.query && req.query.conversation === id;
    const check = async (m, wrongIds, wrongText) => {
      for (const s of await U.seen(h, m)) {
        if (s.ids.some(i => wrongIds.has(i))) leaks.push({ m, kind: 'task', s });
        if (wrongText.test(s.status)) leaks.push({ m, kind: 'text', s });
      }
    };
    // 1. A's fetch is held; B is selected and loads; A's late answer arrives
    const held = f.ui.gate.rule(isConv(f.a), 'hold', { once: true });
    await U.pick(h, 'sess-a');
    await E.until(() => held.hits > 0, { what: 'A fetch held' });
    await U.mark(h, 'afterB1');
    await U.pick(h, 'sess-b');
    await U.waitTasks(h, s => s.button === 'Tasks (1)', 'B count');
    held.release(); await E.sleep(400);
    const afterLate = await U.taskState(h);
    await check('afterB1', A_IDS, /./);
    // 2. A's request fails after B is selected
    const failing = f.ui.gate.rule(isConv(f.a), 'respond', { once: true, status: 503, body: { ok: false, unavailable: true, error: 'task storage is corrupt' } });
    await U.pick(h, 'sess-a');
    await E.until(() => failing.hits > 0, { what: 'A request held for failure' });
    await U.mark(h, 'afterB2');
    await U.pick(h, 'sess-b');
    await U.waitTasks(h, s => s.button === 'Tasks (1)', 'B count again');
    failing.release(); await E.sleep(400);
    await check('afterB2', A_IDS, /unavailable|corrupt/i);
    const afterError = await U.taskState(h);
    // 3. a confirmation answered after the user moved on (its reply is a 409 that would show a notice if applied)
    await U.pick(h, 'sess-a');
    await U.waitTasks(h, s => s.button === 'Tasks (2)', 'A back');
    await U.ensureOpen(h);
    await U.waitTasks(h, s => s.ids.includes('a2'), 'a2 listed');
    f.book.confirmHandler = async () => { throw new (require(path.join(E.REPO, 'server/lib/task-tracker')).TaskConflictError)('changed'); };
    const confirm = f.ui.gate.rule(req => req.method === 'POST' && req.path === '/confirm', 'hold', { once: true });
    await h.page.click('[data-task-id="a2"] .task-yes');
    await E.until(() => confirm.hits > 0, { what: 'confirmation held' });
    await U.mark(h, 'afterB3');
    await U.pick(h, 'sess-b');
    await U.waitTasks(h, s => s.button === 'Tasks (1)', 'B after confirm switch');
    confirm.release(); await E.sleep(500);
    await check('afterB3', A_IDS, /changed|Could not save/);
    const afterConfirm = await U.taskState(h);
    // 4. overlapping polls: an older reply arrives after a newer one
    await U.pick(h, 'sess-a');
    await U.waitTasks(h, s => s.button === 'Tasks (2)', 'A for overlap');
    const stale = f.ui.gate.rule(isConv(f.a), 'stale', { once: true });
    h.page.evaluate(() => sessionTasks.refresh());
    await E.until(() => stale.hits > 0, { what: 'first poll held' });
    f.book.get('a2').status = 'done';                                  // the task was confirmed elsewhere meanwhile
    await h.page.evaluate(() => sessionTasks.refresh());
    await U.waitTasks(h, s => s.button === 'Tasks (1)', 'newer poll applied');
    stale.release(); await E.sleep(400);
    const overlap = await U.taskState(h);
    // 5. closing the session clears the disclosure; reopening starts on Session
    await U.ensureOpen(h);
    await h.page.click('#st-tab-project');
    await U.waitTasks(h, s => s.project === 'true', 'project tab');
    if (client === 'desktop') {
      await h.page.click('.close-btn[data-close="sess-a"]'); await h.page.click('.close-btn[data-close="sess-a"]');
      await E.until(() => f.ui.state.deleted.includes('sess-a'), { what: 'close request' });
    } else { await h.page.click('#back-btn'); }
    await E.sleep(300);
    const closed = await U.taskState(h);
    f.ui.state.sessions.unshift({ name: 'sess-a', label: 'alpha' });
    if (client === 'desktop') await h.page.evaluate(() => loadSessions()); else await h.page.evaluate(() => loadSessions());
    await h.page.waitForSelector(h.c.row('sess-a'));
    await U.pick(h, 'sess-a');
    const reopened = await U.waitTasks(h, s => !s.buttonHidden && s.button !== 'Tasks (…)', 'reopened');
    await h.page.screenshot({ path: path.join(artifactDir, `races-${client}.png`) });
    await h.context.close();
    return { leaked: leaks.length > 0, leaks, lateIgnored: afterLate.button === 'Tasks (1)' && afterLate.ids.join() === 'b1' || afterLate.ids.join() === 'b1',
      errorShown: /unavailable|corrupt/i.test(afterError.status), confirmNotice: /changed|Could not save/.test(afterConfirm.status), overlapKept: overlap.button === 'Tasks (1)',
      closedClear: closed.buttonHidden === true && closed.bodyHidden === true && closed.ids.length === 0, reopensSession: reopened.session === 'true' && reopened.project === 'false' };
  });
  const vals = CLIENT_NAMES.map(n => per[n]);
  fs.writeFileSync(path.join(artifactDir, 'races.json'), JSON.stringify(per, null, 2));
  return { clients: CLIENT_NAMES, oldTaskEverVisibleAfterSwitch: vals.some(v => v.leaked || !v.lateIgnored || !v.overlapKept), oldErrorShown: vals.some(v => v.errorShown || v.confirmNotice),
    closedCleared: vals.every(v => v.closedClear), reopensSessionTab: vals.every(v => v.reopensSession) };
}

async function tasks_actions({ artifactDir }) {
  const per = await forClients(async (client, browser, f) => {
    const a = f.a;
    f.book.add({ id: 'a5', title: 'Second confirmation', status: 'awaiting_confirmation', conversationId: a, projectId: P });
    f.book.add({ id: 'a6', title: 'Third confirmation', status: 'awaiting_confirmation', conversationId: a, projectId: P });
    f.book.add({ id: 'a7', title: XSS, status: 'open', conversationId: a, projectId: P });
    const { TaskConflictError } = require(path.join(E.REPO, 'server/lib/task-tracker'));
    f.book.confirmHandler = async (body, book) => {
      const t = book.get(body.taskId);
      if (body.taskId === 'a6') { t.status = 'done'; t.title = 'Third confirmation (confirmed elsewhere)'; t.revision = 'r-a6-2'; throw new TaskConflictError('that task changed'); }
      t.status = body.accepted ? 'done' : 'open'; t.revision = `${t.revision}+`; return { ...t };
    };
    const expected = ['a2', 'a5'].map(id => ({ id, revision: f.book.get(id).revision }));
    const a6rev = f.book.get('a6').revision;
    const h = await U.openClient(browser, f.ui, client);
    await U.pick(h, 'sess-a');
    await U.waitTasks(h, s => s.button === 'Tasks (5)', 'five open or waiting');
    await U.ensureOpen(h);
    await U.waitTasks(h, s => s.ids.includes('a6'), 'list');
    await h.page.click('[data-task-id="a2"] .task-yes');
    await E.until(() => f.book.confirmCalls.length >= 1, { what: 'first answer' });
    await U.waitTasks(h, s => !s.text.includes('Is this accomplished?') || true, 'refresh');
    await h.page.click('[data-task-id="a5"] .task-no');
    await E.until(() => f.book.confirmCalls.length >= 2, { what: 'second answer' });
    await E.sleep(300);
    const getsBefore = f.ui.gate.log.filter(r => r.method === 'GET' && /conversation=/.test(r.url)).length;
    await h.page.click('[data-task-id="a6"] .task-yes');
    await E.until(() => f.book.confirmCalls.length >= 3, { what: 'third answer' });
    const afterConflict = await U.waitTasks(h, s => /changed/.test(s.status), 'conflict notice');
    await E.sleep(200);
    const getsAfter = f.ui.gate.log.filter(r => r.method === 'GET' && /conversation=/.test(r.url)).length;
    const latest = await h.page.evaluate(() => (document.querySelector('[data-task-id="a6"] .task-title') || {}).textContent || '');
    const bodies = f.book.confirmCalls;
    const okBodies = JSON.stringify(bodies.slice(0, 2)) === JSON.stringify([{ taskId: 'a2', accepted: true, revision: expected[0].revision }, { taskId: 'a5', accepted: false, revision: expected[1].revision }])
      && JSON.stringify(bodies[2]) === JSON.stringify({ taskId: 'a6', accepted: true, revision: a6rev });
    const a2State = await h.page.evaluate(() => (document.querySelector('[data-task-id="a2"]') || {}).dataset.status);
    const a5State = await h.page.evaluate(() => (document.querySelector('[data-task-id="a5"]') || {}).dataset.status);
    // storage unavailable, then back
    const down = f.ui.gate.rule(req => req.method === 'GET' && req.query && req.query.conversation === a, 'respond', { status: 503, body: { ok: false, unavailable: true, error: 'task storage is corrupt; it was left untouched' } });
    down.release();
    await h.page.evaluate(() => sessionTasks.refresh());
    const unavailable = await U.waitTasks(h, s => /unavailable/i.test(s.status) && s.button === 'Tasks (?)' && s.ids.length === 0, 'unavailable shown');
    f.ui.gate.rules.splice(f.ui.gate.rules.indexOf(down), 1);
    await h.page.evaluate(() => sessionTasks.refresh());
    const recovered = await U.waitTasks(h, s => !/unavailable/i.test(s.status) && s.ids.includes('a7') && s.button !== 'Tasks (?)', 'recovered');
    const markup = await h.page.evaluate(() => ({ ran: window.__xss === 1, img: Boolean(document.querySelector('#session-tasks-body img')), bold: Boolean(document.querySelector('#session-tasks-body .task-title b')),
      literal: (document.querySelector('[data-task-id="a7"] .task-title') || {}).textContent }));
    await h.page.screenshot({ path: path.join(artifactDir, `actions-${client}.png`) });
    await h.context.close();
    return { okBodies, conflict: /changed/.test(afterConflict.status), refetched: getsAfter > getsBefore && /confirmed elsewhere/.test(latest), unavailable: Boolean(unavailable), recovered: Boolean(recovered),
      markup: markup.ran || markup.img || markup.bold || markup.literal !== XSS, states: [a2State, a5State], bodies };
  });
  const vals = CLIENT_NAMES.map(n => per[n]);
  fs.writeFileSync(path.join(artifactDir, 'actions.json'), JSON.stringify(per, null, 2));
  return { clients: CLIENT_NAMES, correctConfirmationBodies: vals.every(v => v.okBodies && v.states.join() === 'done,open'), conflictNotice: vals.every(v => v.conflict), refetchedOn409: vals.every(v => v.refetched),
    unavailableVisible: vals.every(v => v.unavailable), recovered: vals.every(v => v.recovered), markupExecuted: vals.some(v => v.markup) };
}

async function tasks_layout({ artifactDir }) {
  const browser = await U.launch();
  const per = {};
  try {
    for (const client of CLIENT_NAMES) {
      const f = await fixture({ long: true });
      try {
        const h = await U.openClient(browser, f.ui, client);
        await U.pick(h, 'sess-a');
        await U.waitTasks(h, s => /^Tasks \(\d+\)$/.test(s.button), 'count');
        const inHeader = await h.page.evaluate(sel => Boolean(document.querySelector(`${sel} #session-tasks-btn`)), h.c.header);
        // keyboard only: focus the header button, Enter opens, Tab reaches both tabs, Enter on Project selects it, Escape closes
        await h.page.focus('#session-tasks-btn'); await h.page.keyboard.press('Enter');
        const opened = await U.waitTasks(h, s => s.expanded === 'true' && s.bodyHidden === false, 'opened by keyboard');
        await h.page.keyboard.press('Tab'); const f1 = await h.page.evaluate(() => document.activeElement.id);
        await h.page.keyboard.press('Tab'); const f2 = await h.page.evaluate(() => document.activeElement.id);
        await h.page.keyboard.press('Enter');
        const projectSel = await U.waitTasks(h, s => s.project === 'true', 'project by keyboard');
        const geometry = await h.page.evaluate(({ header, view, input }) => {
          const r = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height }; };
          const body = document.getElementById('session-tasks-body'); const btn = document.getElementById('session-tasks-btn');
          const hit = el => { const b = el.getBoundingClientRect(); return [[0.5, 0.5], [0.08, 0.15], [0.92, 0.15], [0.08, 0.85], [0.92, 0.85]].every(([fx, fy]) => { const top = document.elementFromPoint(b.left + b.width * fx, b.top + b.height * fy); return Boolean(top && (top === el || el.contains(top))); }); };
          const controls = ['session-tasks-btn', 'st-tab-session', 'st-tab-project'].map(id => document.getElementById(id));
          const cs = getComputedStyle(body);
          let wide = 0; for (const el of document.querySelectorAll(`${view} *`)) { const b = el.getBoundingClientRect(); if (b.width && b.right > innerWidth + 1) wide += 1; }
          return { body: r(body), header: r(document.querySelector(header)), input: r(document.querySelector(input)), button: r(btn), position: cs.position, inDialog: Boolean(body.closest('[role="dialog"], dialog')),
            inView: Boolean(body.closest(view)), controls: controls.map(c => ({ id: c.id, ...r(c), hit: hit(c) })), scrollWidth: document.documentElement.scrollWidth, innerWidth, wideElements: wide,
            back: document.getElementById('back-btn') ? hit(document.getElementById('back-btn')) : null, viewport: { w: innerWidth, h: innerHeight } };
        }, { header: h.c.header, view: h.c.view, input: h.c.input });
        await h.page.screenshot({ path: path.join(artifactDir, `layout-${client}-open.png`) });
        await h.page.keyboard.press('Escape');
        const closed = await U.waitTasks(h, s => s.expanded === 'false' && s.bodyHidden === true, 'closed by Escape');
        const focusBack = await h.page.evaluate(() => document.activeElement.id);
        await h.page.screenshot({ path: path.join(artifactDir, `layout-${client}-closed.png`) });
        fs.writeFileSync(path.join(artifactDir, `layout-${client}.json`), JSON.stringify({ geometry, f1, f2, opened, projectSel, closed }, null, 2));
        const g = geometry;
        per[client] = {
          inHeader, aria: opened.expanded === 'true' && opened.controls === 'session-tasks-body' && closed.expanded === 'false' && closed.bodyHidden,
          keyboard: f1 === 'st-tab-session' && f2 === 'st-tab-project' && projectSel.project === 'true' && closed.expanded === 'false' && focusBack === 'session-tasks-btn',
          inline: !g.inDialog && g.inView && g.position !== 'fixed' && g.position !== 'absolute' && g.body.top >= g.header.bottom - 1 && g.body.bottom <= g.input.top + 1 && g.input.bottom <= g.viewport.h + 1,
          overflow: g.scrollWidth > g.innerWidth || g.wideElements > 0,
          usable: g.controls.every(c => c.hit && c.width >= 24 && c.height >= 24 && c.left >= 0 && c.right <= g.innerWidth) && (g.back === null || g.back === true),
          shots: ['open', 'closed'].every(k => fs.statSync(path.join(artifactDir, `layout-${client}-${k}.png`)).size > 1000),
        };
        await h.context.close();
      } finally { await f.ui.close(); }
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(artifactDir, 'layout-summary.json'), JSON.stringify(per, null, 2));
  const v = CLIENT_NAMES.map(n => per[n]);
  return { clients: CLIENT_NAMES, headerDisclosure: v.every(x => x.inHeader), ariaTracksExpansion: v.every(x => x.aria), keyboardWorks: v.every(x => x.keyboard), inlineNotModal: v.every(x => x.inline),
    phoneHorizontalOverflow: per.phone.overflow, controlsUsable: v.every(x => x.usable), screenshotsSaved: v.every(x => x.shots) };
}

module.exports = { tasks_scope, tasks_races, tasks_actions, tasks_layout };
