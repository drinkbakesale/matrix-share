'use strict';
// Browser workflow for tests/task-acceptance.cjs: the delivered desktop and phone pages in a real
// Chromium (Playwright from tests/acceptance), served with the production task routes over a
// production tracker. Only Matrix's unrelated endpoints (session list, notifications) are stubbed.

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const express = require('express');
const { createTaskTracker } = require('../server/lib/task-tracker');
const routes = require('../server/lib/task-routes');
const F = require('./task-fixtures');

function loadPlaywright() {
  const where = require.resolve('playwright', { paths: [path.join(__dirname, 'acceptance')] });
  return require(where);
}

const XSS = '<img src=x onerror="window.__xss=1">Fix <b>footer</b>';

async function seed(file) {
  const plan = new Map();
  const tracker = await createTaskTracker({ file, analyze: async e => plan.get(e.id) || { requests: [], completions: [] } });
  const ids = {};
  const say = async (id, role, conversationId, projectId, text, reply, at = Date.now()) => {
    plan.set(id, reply);
    await tracker.ingest({ id, role, conversationId, projectId, text, at });
  };
  const find = async title => (await tracker.snapshot()).tasks.find(t => t.title === title).id;
  await say('a1', 'user', 'conv-a', 'alpha', 'Build the uploader', { requests: [{ title: 'Build the uploader', size: 'large' }] });
  ids.uploader = await find('Build the uploader');
  await say('a2', 'assistant', 'conv-a', 'alpha', 'Uploader built.', { requests: [], completions: [ids.uploader] });
  await say('a3', 'user', 'conv-a', 'alpha', 'Rename the label', { requests: [{ title: 'Rename the label', size: 'small' }] });
  ids.label = await find('Rename the label');
  await say('a4', 'assistant', 'conv-a', 'alpha', 'Renamed.', { requests: [], completions: [ids.label] });
  await say('b1', 'user', 'conv-b', 'alpha', XSS, { requests: [{ title: XSS, size: 'small' }] });
  await say('c1', 'user', 'conv-c', 'beta', 'Add retry to uploads', { requests: [{ title: 'Add retry to uploads', size: 'unknown' }] });
  ids.retry = await find('Add retry to uploads');
  await say('c2', 'assistant', 'conv-c', 'beta', 'Retry added.', { requests: [], completions: [ids.retry] });
  await say('d1', 'user', 'conv-d', 'alpha', 'Old unfinished migration', { requests: [{ title: 'Old unfinished migration', size: 'large' }] });
  // A conversation quiet for 20 days: its big task waits for confirmation but is listed as older.
  const old = Date.now() - 20 * 86400000;
  await say('e1', 'user', 'conv-e', 'beta', 'Ancient export feature', { requests: [{ title: 'Ancient export feature', size: 'large' }] }, old);
  ids.ancient = await find('Ancient export feature');
  await say('e2', 'assistant', 'conv-e', 'beta', 'Export done.', { requests: [], completions: [ids.ancient] }, old + 1000);
  return { tracker, ids, say };
}

async function serveApp(box) {
  const main = await seed(box.tasksFile);
  const empty = await createTaskTracker({ file: path.join(box.dir, 'empty.json'), analyze: async () => ({ requests: [] }) });
  const mode = { current: 'main' };
  const observer = {
    sessions: () => [
      { conversationId: 'conv-a', projectId: 'alpha', title: 'Uploader work', tmuxSession: '5' },
      { conversationId: 'conv-b', projectId: 'alpha', title: 'Footer work', tmuxSession: '6' },
      { conversationId: 'conv-c', projectId: 'beta', title: 'Retry work', tmuxSession: '7' },
      { conversationId: 'conv-d', projectId: 'alpha', title: 'Migration', tmuxSession: null },
      { conversationId: 'conv-e', projectId: 'beta', title: 'Old export work', tmuxSession: null },
    ],
    health: () => ({ conversations: 4, coverage: { ok: 4 }, problems: [], error: null }),
  };
  const app = express();
  app.use('/api/tasks', (req, res, next) => (mode.current === 'fail'
    ? res.status(503).json({ ok: false, unavailable: true, error: 'task storage is corrupt; it was left untouched' }) : next()));
  routes.mount(app, {
    ready: Promise.resolve({ get tracker() { return mode.current === 'empty' ? empty : main.tracker; }, observer }),
    liveSessions: async () => ['5', '6', '7'],
  });
  app.get('/api/sessions', (req, res) => res.json({ sessions: ['5', '6', '7'].map(name => ({ name, projectName: { 5: 'alpha', 6: 'alpha', 7: 'beta' }[name], windows: [] })) }));
  app.get('/api/projects/inactive', (req, res) => res.json({ projects: [] }));
  app.get('/api/notifications/stream', (req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"type":"connected"}\n\n'); });
  app.use(express.static(path.join(__dirname, '..', 'server', 'public')));
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  return { base: `http://127.0.0.1:${server.address().port}`, server, main, mode };
}

async function browserWorkflow(artifactDir) {
  const { chromium } = loadPlaywright();
  const box = F.sandbox('browser');
  const { base, server, main, mode } = await serveApp(box);
  const browser = await chromium.launch();
  const evidence = {};
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const posts = [];
    page.on('request', r => { if (r.url().endsWith('/api/tasks/confirm')) posts.push(JSON.parse(r.postData())); });
    await page.goto(`${base}/desktop.html`);
    await page.waitForSelector('#tasks-btn');
    await page.waitForFunction(() => document.getElementById('tasks-badge').textContent === '2' && !document.getElementById('tasks-badge').hidden);

    // Placement: right of MATRIX on its line, above Start a New Session.
    const box2 = sel => page.locator(sel).boundingBox();
    const [h1, btn, head, start] = await Promise.all(['#sidebar-header h1', '#tasks-btn', '#sidebar-header', '#new-project-btn'].map(box2));
    evidence.layout = { h1, btn, head, start };
    assert(btn.x > h1.x + h1.width, 'Tasks is right of MATRIX');
    assert(btn.x + btn.width <= head.x + head.width && btn.x + btn.width > head.x + head.width - 24, 'right-aligned in the header');
    assert(btn.y < h1.y + h1.height && btn.y + btn.height > h1.y, 'on the MATRIX line');
    assert(btn.y + btn.height <= start.y, 'above Start a New Session');
    assert.equal(await page.locator('#tasks-overlay').isHidden(), true, 'badge shows while the panel is closed');
    await page.screenshot({ path: path.join(artifactDir, 'task-desktop-closed.png') });

    // Keyboard open: focus moves into the dialog.
    await page.focus('#tasks-btn');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#tasks-overlay:not([hidden]) .task-row');
    assert.equal(await page.evaluate(() => document.activeElement.className), 'tasks-close');
    const sections = await page.$$eval('.tasks-body > .tasks-section', els => els.map(e => e.className));
    assert.deepEqual(sections.map(c => c.split(' ')[1]), ['tasks-waiting', 'tasks-open', 'tasks-completed', 'tasks-older'],
      'waiting, then open, then completed, then older');
    // A conversation quiet over 8 days: its task is kept, collapsed under Older, and not in the badge (still 2).
    assert.equal(await page.locator('.tasks-older-list').isHidden(), true, 'older collapsed');
    assert.match(await page.locator('.tasks-older-toggle').textContent(), /older, sessions quiet over 8 days \(1\)/);
    assert.equal(await page.locator(`.tasks-waiting [data-task-id="${main.ids.ancient}"]`).count(), 0, 'not among the current questions');
    await page.click('.tasks-older-toggle');
    assert.equal(await page.locator(`.tasks-older-list [data-task-id="${main.ids.ancient}"]`).isVisible(), true);
    await page.click('.tasks-older-toggle');
    assert.equal(await page.locator('.tasks-done-list').isHidden(), true, 'completed collapsed');
    await page.click('.tasks-done-toggle');
    assert.equal(await page.locator('.tasks-done-list').isVisible(), true);
    assert.equal(await page.locator('.tasks-done-list .task-row .task-mark').first().textContent(), '✓');
    assert.match(await page.locator('.tasks-done-list').textContent(), /Rename the label/);

    // A hostile title is text.
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(await page.locator('#tasks-overlay img, #tasks-overlay b').count(), 0);
    assert(await page.locator('.task-title', { hasText: '<img src=x' }).count() === 1, 'markup shown literally');

    // Filters: project, then session (an ended session included).
    const projectOptions = await page.$$eval('#tasks-project option', o => o.map(x => x.textContent));
    assert.deepEqual(projectOptions, ['All projects', 'alpha', 'beta']);
    await page.selectOption('#tasks-project', 'alpha');
    const alphaRows = await page.$$eval('.task-row', r => r.map(x => x.querySelector('.task-title').textContent));
    assert(!alphaRows.includes('Add retry to uploads') && alphaRows.includes('Old unfinished migration'));
    const sessionOptions = await page.$$eval('#tasks-session option', o => o.map(x => x.textContent));
    assert(sessionOptions.includes('Uploader work · 5') && sessionOptions.includes('Migration · ended'), JSON.stringify(sessionOptions));
    await page.selectOption('#tasks-session', 'conv-d');
    assert.deepEqual(await page.$$eval('.task-row .task-title', r => r.map(x => x.textContent)), ['Old unfinished migration']);
    await page.selectOption('#tasks-project', '');
    await page.screenshot({ path: path.join(artifactDir, 'task-desktop-open.png') });

    // Yes and Not yet answer for the revision shown; the canonical views and badge follow.
    const shown = await (await fetch(`${base}/api/tasks`)).json();
    const rev = id => shown.tasks.find(t => t.id === id).revision;
    await page.click(`[data-task-id="${main.ids.uploader}"] .task-yes`);
    await page.waitForFunction(() => document.getElementById('tasks-badge').textContent === '1');
    await page.click(`[data-task-id="${main.ids.retry}"] .task-no`);
    await page.waitForFunction(() => document.getElementById('tasks-badge').hidden);
    assert.deepEqual(posts, [
      { taskId: main.ids.uploader, accepted: true, revision: rev(main.ids.uploader) },
      { taskId: main.ids.retry, accepted: false, revision: rev(main.ids.retry) },
    ]);
    assert.equal(await page.locator(`.tasks-done-list [data-task-id="${main.ids.uploader}"]`).count(), 1, 'Yes moved it to completed');
    assert.equal(await page.locator(`.tasks-open [data-task-id="${main.ids.retry}"]`).count(), 1, 'Not yet left it open');

    // A change made elsewhere shows up within five seconds while the panel is open.
    const t0 = Date.now();
    await main.say('b2', 'user', 'conv-b', 'alpha', 'New request while open', { requests: [{ title: 'New request while open', size: 'small' }] });
    await page.waitForSelector('.task-title:text("New request while open")', { timeout: 5000 });
    evidence.asyncUpdateMs = Date.now() - t0;

    // Escape closes and returns focus to the opener.
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#tasks-overlay').isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'tasks-btn');

    // From a selected session: opens on its project; the draft survives open and close.
    await page.evaluate(() => selectProject('7'));
    await page.fill('#chat-input', 'half typed draft');
    await page.click('#tasks-btn');
    await page.waitForSelector('#tasks-overlay:not([hidden])');
    assert.equal(await page.inputValue('#tasks-project'), 'beta', 'opens on the current session\'s project');
    await page.keyboard.press('Escape');
    assert.equal(await page.inputValue('#chat-input'), 'half typed draft');
    assert.equal(await page.evaluate(() => currentSession), '7', 'session selection unchanged');

    // Unavailable is not empty.
    mode.current = 'fail';
    await page.click('#tasks-btn');
    await page.waitForSelector('.tasks-status.tasks-error', { timeout: 5000 });
    assert.match(await page.locator('.tasks-status').textContent(), /unavailable/);
    mode.current = 'empty';
    await page.waitForSelector('.tasks-empty', { timeout: 6000 });
    assert.match(await page.locator('.tasks-empty').textContent(), /^No tasks (yet|here yet)/);
    assert.equal(await page.locator('.tasks-status.tasks-error').count(), 0);
    mode.current = 'main';
    await page.keyboard.press('Escape');

    // Phone: the shared panel from the pinned Tasks row, full screen, touch-sized controls.
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.goto(`${base}/?phone`);
    await phone.waitForSelector('#tasks-pin');
    await phone.tap('#tasks-pin');
    await phone.waitForSelector('#tasks-overlay:not([hidden]) .task-row');
    const panel = await phone.locator('.tasks-panel').boundingBox();
    assert(Math.abs(panel.width - 390) < 1, `panel fills the phone width (${panel.width})`);
    const close = await phone.locator('.tasks-close').boundingBox();
    assert(close.height >= 44, 'touch-sized close');
    await phone.screenshot({ path: path.join(artifactDir, 'task-phone-open.png') });
    evidence.phonePanel = panel;
    fs.writeFileSync(path.join(artifactDir, 'task-browser-evidence.json'), JSON.stringify(evidence, null, 1));
    return `Chromium: placement right of MATRIX above Start; badge while closed; waiting/open/completed order; collapse/reveal; filters incl. ended session; Yes/Not yet posted shown revisions; update in ${evidence.asyncUpdateMs}ms; XSS inert; Esc restores focus and draft; unavailable != empty; phone full-width. Screenshots: task-desktop-closed.png, task-desktop-open.png, task-phone-open.png`;
  } finally {
    await browser.close();
    server.close();
  }
}

module.exports = { browserWorkflow, serveApp };
