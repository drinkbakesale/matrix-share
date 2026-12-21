'use strict';
// Harness for tests/focus-interaction. It reuses the production-composed world of tests/focus-outputs (real visual
// stack on loopback, real tmux, real helper process scripts/matrix-companion, the shipped shell in real Chromium)
// and adds what that world lacks: a local app running as a verified pane descendant (the same runtime ownership
// path a developer's dev server takes), render WebSocket routing exactly as server/server.js does it, and
// Playwright surfaces for "a normal tab" and "the focus window".
//
// The production tree under test is whichever checkout this file sits in (tests/focus-interaction/ is overlaid
// onto a pristine copy of the base to run the same scenarios there).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const L = require(path.join(ROOT, 'tests', 'focus-outputs', 'lib.cjs'));
const H = L.H;
const FIXTURE_APP = path.join(__dirname, 'fixture-app.cjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A world = Matrix visual stack + real helper, with render upgrades routed like server/server.js routes them
// (the harness world composes only the HTTP router).
async function makeWorld({ tag, projects = 1 } = {}) {
  const orig = http.createServer; let captured = null;
  http.createServer = function patched(...a) { const s = orig.apply(this, a); captured = s; return s; };
  let w;
  try { w = await L.makeWorld({ tag, projects }); } finally { http.createServer = orig; }
  const server = captured;
  const attach = () => {
    server.on('upgrade', (req, socket, head) => {
      const up = w.env.visual.upgrade;
      if (up && up.handles(req)) {
        if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
        up.handle(req, socket, head); return;
      }
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
  };
  attach();
  w.matrixServer = server;
  return w;
}

// Runs `script` (a Node file that writes "<port> <pid>" to its first argument) as a descendant of a tmux pane
// owned by `name`. This is the verified-runtime path: the registry discovers the listener through pane ancestry.
async function startPaneApp(w, name, { script = FIXTURE_APP, args = [], cwd = w.proj, env = {}, inSession = null } = {}) {
  const portFile = path.join(w.base || w.tmpHome, `app-port-${name}-${Math.random().toString(16).slice(2, 8)}`);
  const envPart = Object.entries(env).map(([k, v]) => `${k}='${String(v).replace(/'/g, '')}'`).join(' ');
  const cmd = `${envPart} ${script.startsWith('/') && script.endsWith('.cjs') ? `${process.execPath} ${script}` : script} ${portFile} ${args.join(' ')}`;
  const shellCmd = `sh -c '${cmd.replace(/'/g, "'\\''")}; sleep 600'`;
  if (inSession) w.env.tmux('new-window', '-d', '-t', `=${inSession}:`, '-c', cwd, shellCmd);
  else w.env.tmux('new-session', '-d', '-s', name, '-c', cwd, shellCmd);
  const [port, pid] = await H.waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split(' '), { what: `app ${name}`, timeoutMs: 60000 });
  w.env.panePids.add(Number(pid));
  const snap = await w.env.registry.snapshot({ fresh: true });
  const owner = snap.sessions.find(x => x.name === (inSession || name));
  if (owner) { H.shared.paneOwners.set(Number(port), owner.incarnation); H.shared.paneEndpoints.set(`127.0.0.1 ${Number(port)}`, owner.incarnation); }
  await w.env.tick();
  return { port: Number(port), pid: Number(pid), url: `http://127.0.0.1:${port}` };
}

// Catalog outputs for a session as the focus shell sees them.
async function catalogOf(w, token, name) { const r = await w.env.catalog(token, name); if (r.status !== 200) throw new Error(`catalog ${r.status}`); return r.json; }

// The normal-tab control: the same app opened directly in a plain page of the same real Chromium.
async function openNormalTab(url, { viewport = { width: 1280, height: 800 } } = {}) {
  const b = await L.browser();
  const ctx = await L.guardedContext(b, { viewport, acceptDownloads: true });
  L.onCleanup(() => ctx.close());
  const page = await ctx.newPage();
  await page.goto(url);
  return { ctx, page, root: page, kind: 'normal-tab' };
}

// The focus window: the shipped companion shell (served by the real helper) showing `name`'s output in its preview frame.
async function openFocus(w, name, { viewport } = {}) {
  const sh = await L.openShell(w, name, viewport ? { viewport } : {});
  await sh.shell.waitForFunction(() => { const r = document.getElementById('render-state'); return r && ['rendered', 'unknown', 'error', 'offline', 'missing'].includes(r.dataset.state); }, null, { timeout: 30000 });
  return { ...sh, page: sh.shell, root: sh.shell.frameLocator('#preview'), kind: 'focus-frame' };
}

const frameState = page => page.evaluate(() => {
  const p = document.getElementById('preview');
  return { sandbox: p.getAttribute('sandbox'), allow: p.getAttribute('allow'), outputId: p.dataset.outputId || null, state: document.getElementById('render-state').dataset.state, src: p.src };
});

module.exports = { ROOT, L, H, FIXTURE_APP, sleep, makeWorld, startPaneApp, catalogOf, openNormalTab, openFocus, frameState };
