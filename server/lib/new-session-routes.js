'use strict';
// POST /api/sessions/new {request}: "Start a new session". Picks the project the request
// belongs to (or a new folder under ~/Projects), starts Claude there in bypass mode, types
// the request in and opens the session in iTerm2 when it can (see windowRequired below).

const fs = require('fs');
const path = require('path');
const { CONF_PATH, MATRIX_HOME } = require('./matrix-config');
const { readProjects, readClaudeProjectHistory } = require('./projects');
const { checkParts } = require('./type-parts');
const { listCandidates, readProjectFolders, readSessionFolders } = require('./session-router');

const MAX_REQUEST_CHARS = 4000;

function mount(app, {
  router, launcher, confPath = CONF_PATH, readConf = readProjects, readHistory = readClaudeProjectHistory,
  readFolders = () => readProjectFolders(), readSessions = () => readSessionFolders(path.join(MATRIX_HOME, 'session-links')),
}) {
  app.post('/api/sessions/new', async (req, res) => {
    const request = typeof (req.body && req.body.request) === 'string' ? req.body.request.trim() : '';
    // With attached files the request also comes as parts (text typed, paths pasted).
    let parts = null;
    if (req.body && req.body.parts !== undefined) {
      try { parts = checkParts(req.body.parts); } catch (err) { return res.status(400).json({ error: err.message }); }
    }
    if (!request) return res.status(400).json({ error: 'Say what you want to work on.' });
    if (request.length > MAX_REQUEST_CHARS) return res.status(400).json({ error: `Keep it under ${MAX_REQUEST_CHARS} characters.` });
    let step = 'choosing the project';
    try {
      const candidates = listCandidates({ readProjects: readConf, readHistory, readFolders, readSessions });
      const project = await router.route({ request, candidates });
      if (project.created) {
        step = 'creating the project folder';
        fs.mkdirSync(project.path, { recursive: true });
        if (!readConf().some(p => p.path === project.path)) {
          fs.mkdirSync(path.dirname(confPath), { recursive: true });
          fs.appendFileSync(confPath, `${project.name}|${project.path}|server|\n`);
        }
      }
      step = 'starting Claude';
      // The iTerm2 window is a convenience: the session is in Matrix either way. It cannot open
      // while the Mac's screen is locked (the user is on another device), and by then Claude is
      // already running with the request typed in, so a window failure is a note, not a failure.
      const { session, windowError } = await launcher.launch({ cwd: project.path, request, parts, windowRequired: false });
      console.log(`[new-session] ${session} in ${project.path}${project.created ? ' (new project)' : ''}${windowError ? ` (no iTerm2 window: ${windowError})` : ''}`);
      res.json({ ok: true, session, project, ...(windowError ? { window: `Started. The iTerm2 window could not be opened on the Mac (is its screen locked?): ${windowError}` } : {}) });
    } catch (err) {
      console.error(`[new-session] failed while ${step}: ${err.message}`);
      res.status(500).json({ error: `Failed while ${step}: ${err.message}` });
    }
  });
}

module.exports = { mount };
