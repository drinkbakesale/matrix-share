'use strict';
// Browser fixtures: the shipped desktop.html and index.html served next to the REAL task routes and
// collision routes, in a real Chromium. Only the data behind the routes is scripted (a task book
// standing in for the tracker's store, a lab for the collision service) and Matrix's unrelated
// endpoints (session list, notifications) are stubbed.

const fs = require('fs');
const path = require('path');
const E = require('./env.cjs');

const PUBLIC = path.join(E.REPO, 'server', 'public');
const express = () => require('express');

// A scripted stand-in for the task tracker's store: task-routes' own GET filters run over it.
class TaskBook {
  constructor() { this.tasks = []; this.revision = 1; this.confirmCalls = []; this.confirmHandler = null; this.sessionRows = []; }
  add(t) { this.tasks.push({ size: 'small', analysis: 'done', revision: `r-${t.id}`, updatedAt: Date.now(), archived: false, projectId: null, ...t }); return this; }
  get(id) { return this.tasks.find(t => t.id === id); }
  tracker() {
    return {
      get revision() { return 1; },
      snapshot: async () => ({ revision: this.revision, tasks: this.tasks.map(t => ({ ...t })), archiveDays: 8, health: { pending: 0, retrying: 0, failed: 0 } }),
      confirm: async body => { this.confirmCalls.push(body); if (!this.confirmHandler) throw new Error('no confirmation handler'); return this.confirmHandler(body, this); },
    };
  }
  observer() { return { sessions: () => this.sessionRows, health: () => ({ conversations: this.sessionRows.length, coverage: {}, problems: [], error: null }) }; }
}

// Gate: holds, fails or answers matching requests, to make races reproducible at the HTTP boundary.
class Gate {
  constructor() { this.rules = []; this.log = []; }
  rule(match, action = 'hold', extra = {}) {
    const r = { match, action, hits: 0, released: false, ...extra };
    r.promise = new Promise(res => { r.release = () => { r.released = true; res(); }; });
    this.rules.push(r); return r;
  }
  middleware = async (req, res, next) => {
    if (req.headers['x-gate-bypass']) return next();
    this.log.push({ method: req.method, url: req.originalUrl, marker: req.headers['x-matrix-client'] || '', body: null });
    const r = this.rules.find(x => (!x.once || !x.used) && x.match(req));
    if (!r) return next();
    r.hits += 1; r.used = true;
    if (r.action === 'stale') {   // answer with what the route said when the request arrived, but only after release
      const got = await E.request({ port: req.socket.localPort, path: req.originalUrl, headers: { 'x-gate-bypass': '1' } });
      await r.promise; return res.status(got.status).type('json').send(got.text);
    }
    await r.promise;
    if (r.action === 'respond') return res.status(r.status).json(r.body);
    return next();
  };
}

async function startUi({ lab, sessions, book = new TaskBook(), service = lab.service(), extra }) {
  const gate = new Gate();
  const app = express()();
  const state = { sessions: sessions.slice(), deleted: [] };
  const taskRoutes = require(path.join(E.REPO, 'server/lib/task-routes'));
  app.use('/api/tasks', gate.middleware);
  app.use('/api/collisions', (req, res, next) => { gate.log.push({ method: req.method, url: req.originalUrl, marker: '' }); next(); });
  taskRoutes.mount(app, { ready: Promise.resolve({ tracker: book.tracker(), observer: book.observer() }), liveSessions: async () => state.sessions.map(s => s.name), linksDir: lab.linksDir });
  if (service) require(path.join(E.REPO, 'server/lib/collision-routes')).mount(app, { service });
  app.get('/api/sessions', (req, res) => res.json({ sessions: state.sessions.map(s => ({ name: s.name, projectName: s.label, windows: 1, claudeRunning: true, attached: true, needsAttention: false })) }));
  app.delete('/api/sessions/:name', (req, res) => { state.sessions = state.sessions.filter(s => s.name !== req.params.name); state.deleted.push(req.params.name); res.json({ ok: true }); });
  app.get('/api/projects/inactive', (req, res) => res.json({ projects: [] }));
  app.get('/api/notifications/stream', (req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"type":"connected"}\n\n'); });
  app.post('/api/dismiss', express().json(), (req, res) => res.json({ ok: true }));
  if (extra) extra(app);
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'not part of this fixture' }));
  app.use(express().static(PUBLIC));
  const srv = await E.serve(app);
  return { ...srv, gate, book, state };
}

function loadPlaywright() { return require('playwright'); }
async function launch() { return loadPlaywright().chromium.launch({ headless: true }); }

const CLIENTS = {
  desktop: { page: 'desktop.html', viewport: { width: 1280, height: 860 }, row: name => `.project-item[data-session="${name}"] .project-content`, rowAny: '.project-item[data-session]', header: '#chat-header', view: '#chat-view', input: '#chat-input' },
  phone: { page: 'index.html', viewport: { width: 400, height: 860 }, row: name => `.session-card[data-session="${name}"]`, rowAny: '.session-card[data-session]', header: '#term-header', view: '#term-view', input: '#text-input' },
};

// Opens a client page. A recorder keeps every state the task list and banner pass through, so a
// stale value that shows for one frame cannot hide behind a later correct one.
async function openClient(browser, ui, client, { artifactDir } = {}) {
  const c = CLIENTS[client];
  const context = await browser.newContext({ viewport: c.viewport, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.routeWebSocket(/.*/, ws => { ws.onMessage(() => {}); });
  await page.addInitScript(() => {
    window.__seen = []; window.__mark = '';
    const snap = () => {
      const btn = document.getElementById('session-tasks-btn'); const body = document.getElementById('session-tasks-body');
      if (!btn || !body) return;
      window.__seen.push({ mark: window.__mark, count: btn.textContent, ids: [...body.querySelectorAll('[data-task-id]')].map(n => n.getAttribute('data-task-id')),
        status: (body.querySelector('.st-status') || {}).textContent || '', empty: (body.querySelector('.st-empty') || {}).textContent || '' });
    };
    document.addEventListener('DOMContentLoaded', () => new MutationObserver(snap).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true }));
  });
  await page.goto(`${ui.base}/${c.page}`);
  await page.waitForSelector(c.rowAny);
  return { page, context, client, c, errors };
}
// The phone shows either the list or one session: picking from a session goes back to the list first.
async function pick(h, name) {
  if (h.client === 'phone' && await h.page.evaluate(() => document.getElementById('list-view').style.display === 'none')) await h.page.click('#back-btn');
  await h.page.click(h.c.row(name));
}
async function mark(h, m) { await h.page.evaluate(v => { window.__mark = v; }, m); }
// Opens the header disclosure if it is closed (a phone session starts closed after going back to the list).
async function ensureOpen(h) { if (await h.page.getAttribute('#session-tasks-btn', 'aria-expanded') !== 'true') await h.page.click('#session-tasks-btn'); }
const seen = (h, m) => h.page.evaluate(v => window.__seen.filter(s => s.mark === v), m);

const taskState = h => h.page.evaluate(() => {
  const btn = document.getElementById('session-tasks-btn'); const body = document.getElementById('session-tasks-body');
  const tab = n => document.getElementById(`st-tab-${n}`);
  return { button: btn.textContent, buttonHidden: btn.hidden, expanded: btn.getAttribute('aria-expanded'), controls: btn.getAttribute('aria-controls'), bodyHidden: body.hidden,
    ids: [...body.querySelectorAll('[data-task-id]')].map(n => n.getAttribute('data-task-id')).sort(), status: (body.querySelector('.st-status') || {}).textContent || '',
    empty: (body.querySelector('.st-empty') || {}).textContent || '', session: tab('session') && tab('session').getAttribute('aria-selected'), project: tab('project') && tab('project').getAttribute('aria-selected'),
    projectDisabled: tab('project') ? tab('project').disabled : null, text: body.textContent };
});
async function waitTasks(h, pred, what) { return E.until(async () => { const s = await taskState(h); return pred(s) ? s : null; }, { timeout: 8000, what }); }

module.exports = { TaskBook, Gate, startUi, launch, CLIENTS, openClient, pick, ensureOpen, mark, seen, taskState, waitTasks, PUBLIC };
