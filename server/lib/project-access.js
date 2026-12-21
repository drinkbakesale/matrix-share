'use strict';
// Per-project access record (docs/spec-session-windows.md, Part 2): which sites a project is signed in to and as whom,
// and which automation-runner credentials apply. METADATA ONLY: never a password, token, cookie or code.
// Stored at <home>/access/<project>.json (0600). Read by the SessionStart hook so every session starts knowing it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PROJECT_RE = /^[A-Za-z0-9._-]{1,100}$/;
const SECRETISH = /(pass(word)?|token|secret|cookie|bearer|otp|session[-_]?id)\s*[:=]/i;
const STALE_MS = 30 * 24 * 3600 * 1000;

const homeDir = env => env.MATRIX_HOME || path.join(os.homedir(), '.claude-remote');
const dirOf = env => path.join(homeDir(env), 'access');

// The project a working directory belongs to: its git top-level folder name, else the folder name.
function projectOf(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  let top = cwd;
  try { top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || cwd; } catch { top = cwd; }
  const name = path.basename(top);
  return PROJECT_RE.test(name) ? name : null;
}

function fileFor(project, env = process.env) {
  if (!PROJECT_RE.test(String(project || ''))) throw new Error(`invalid project name: ${project}`);
  return path.join(dirOf(env), `${project}.json`);
}

function read(project, env = process.env) {
  try {
    const j = JSON.parse(fs.readFileSync(fileFor(project, env), 'utf8'));
    return { project, sites: Array.isArray(j.sites) ? j.sites : [], credentials: Array.isArray(j.credentials) ? j.credentials : [], notes: Array.isArray(j.notes) ? j.notes : [], updatedAt: j.updatedAt || null };
  } catch { return { project, sites: [], credentials: [], notes: [], updatedAt: null }; }
}

function write(rec, env = process.env) {
  const dir = dirOf(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = fileFor(rec.project, env);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...rec, updatedAt: Date.now() }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function cleanText(v, n, what) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > n) throw new Error(`${what} must be 1-${n} characters`);
  if (SECRETISH.test(s)) throw new Error(`${what} looks like it contains a secret; record only names, never passwords or tokens`);
  return s;
}

function originOf(site) {
  let u; try { u = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`); } catch { throw new Error(`not a site: ${site}`); }
  if (u.username || u.password) throw new Error('site must not contain credentials');
  return u.origin;
}

// Records (or refreshes) "this project is signed in to <site> as <account>".
function recordSite(project, { site, account, method = 'chrome-session', credentialId = null, note = null }, env = process.env, now = Date.now()) {
  const rec = read(project, env);
  const origin = originOf(site);
  const acct = cleanText(account, 120, 'account');
  if (!['chrome-session', 'automation-runner'].includes(method)) throw new Error('method must be chrome-session or automation-runner');
  const row = { origin, account: acct, method, credentialId: credentialId ? cleanText(credentialId, 64, 'credential id') : null, note: note ? cleanText(note, 200, 'note') : null, lastVerifiedAt: now };
  rec.sites = [...rec.sites.filter(s => !(s.origin === origin && s.account === acct)), row].sort((a, b) => a.origin.localeCompare(b.origin));
  return { file: write(rec, env), row };
}

function forgetSite(project, site, env = process.env) {
  const rec = read(project, env);
  const origin = originOf(site);
  const before = rec.sites.length;
  rec.sites = rec.sites.filter(s => s.origin !== origin);
  write(rec, env);
  return before - rec.sites.length;
}

function addNote(project, text, env = process.env) {
  const rec = read(project, env);
  rec.notes = [...rec.notes.filter(n => n !== text), cleanText(text, 300, 'note')].slice(-20);
  return write(rec, env);
}

// Imports automation-runner's credential METADATA for this project (id, site, account, status, kind).
function syncCredentials(project, { runner = 'automation-runner', env = process.env } = {}) {
  const out = execFileSync(runner, ['credential', 'list'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  const list = (JSON.parse(out).credentials || []).filter(c => Array.isArray(c.projects) && c.projects.includes(project));
  const rec = read(project, env);
  rec.credentials = list.map(c => ({ id: String(c.id), site: String(c.site || c.provider || ''), account: String(c.account || ''), kind: String(c.kind || ''), status: String(c.status || ''),
    allowedActions: Array.isArray(c.allowed_actions) ? c.allowed_actions.map(String) : null })).slice(0, 50);
  write(rec, env);
  return rec.credentials.length;
}

// The text a session sees at startup. Empty string when nothing is recorded.
function sessionText(project, env = process.env, now = Date.now()) {
  if (!project) return '';
  const rec = read(project, env);
  const lines = [];
  if (rec.sites.length) {
    lines.push(`Project access (${project}): already signed in through this Chrome profile (every window shares these logins):`);
    for (const s of rec.sites.slice(0, 20)) {
      const age = now - (s.lastVerifiedAt || 0) > STALE_MS ? ' (unverified for 30+ days)' : '';
      lines.push(`- ${s.origin} as ${s.account}${s.method === 'automation-runner' && s.credentialId ? ` (automation-runner ${s.credentialId})` : ''}${s.note ? ` - ${s.note}` : ''}${age}`);
    }
  }
  if (rec.credentials.length) {
    lines.push(`automation-runner credentials for ${project}: ${rec.credentials.slice(0, 15).map(c => `${c.account} (${c.site}${c.allowedActions ? `, ${c.allowedActions.join('/')}` : ''})`).join(', ')}.`);
  }
  for (const n of rec.notes.slice(0, 5)) lines.push(`Note: ${n}`);
  lines.push('Before asking the user to log in: 1) open the page in your session window and check whether it is already signed in; 2) if a login wall appears and an automation-runner credential is listed for that site, run `automation-runner auth start` for it; 3) only then ask the user. After any sign-in is confirmed, record it (account name only, never a password): '
    + `${path.join(__dirname, '..', '..', 'scripts', 'matrix-access')} record --project ${project} --site <origin> --account <name>`);
  return lines.join('\n');
}

module.exports = { projectOf, read, recordSite, forgetSite, addNote, syncCredentials, sessionText, fileFor };
