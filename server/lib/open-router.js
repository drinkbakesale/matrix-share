'use strict';
// Files and links a session opens go to its Chrome window on the computer the user is using
// (docs/spec-session-windows.md, "Opening files and links").
//   POST /api/open {session, target}   this Mac only; target is an http(s) URL or an absolute file path
//   GET  /o/<token>/<name>             that one file, to this Mac and the tailnet only
const fs = require('fs');
const os = require('os');
const net = require('net');
const { execFile } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const SW = require('./visual/session-window');

const TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_LINKS = 500;
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  json: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', svg: 'image/svg+xml',
};
// Documents that can run script get an opaque origin, so a page cannot act on Matrix.
const SANDBOXED = new Set(['html', 'htm', 'svg']);

const ext = p => path.extname(p).slice(1).toLowerCase();
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const tailnet = a => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a) || a.startsWith('fd7a:115c:a1e0:');

// A program on this Mac, not a web page and not something a proxy forwarded.
const fromThisProgram = req => LOOPBACK.has(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers.origin
  && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(String(req.headers.host || ''));

function tailnetAddress(interfaces = os.networkInterfaces()) {
  const hit = Object.values(interfaces).flat().find(i => i && i.family === 'IPv4' && tailnet(i.address));
  return hit ? hit.address : null;
}

const reachable = (host, port) => new Promise(resolve => {
  const s = net.connect({ host, port, timeout: 1500 });
  const done = ok => { s.destroy(); resolve(ok); };
  s.once('connect', () => done(true)).once('timeout', () => done(false)).once('error', () => done(false));
});

// "localhost" means this Mac, so on another computer the link must use this Mac's tailnet address instead.
async function localUrl(target, { address = tailnetAddress(), probe = reachable } = {}) {
  let u;
  try { u = new URL(target); } catch { return () => target; }
  if (!/^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$|\.localhost$/.test(u.hostname)) return () => target;
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  const shared = !!address && await probe(address, port);
  return host => {
    if (host === 'local') return target;
    if (!shared) throw Object.assign(new Error(`port ${port} only answers on this Mac; serve it over Tailscale first`), { status: 409, code: 'local_only' });
    const out = new URL(u); out.hostname = address; return out.href;
  };
}

// What the Chrome tab group is called: the session's name, with its folder when the name is only a number.
function sessionLabel(name) {
  return new Promise(resolve => {
    if (typeof name !== 'string' || !/^\d+$/.test(name)) return resolve(String(name || ''));
    execFile('tmux', ['display-message', '-p', '-t', `=${name}:`, '#{b:pane_current_path}'], { timeout: 3000 }, (err, out) => resolve(err || !out.trim() ? name : `${out.trim()} · ${name}`));
  });
}

function createLinks({ dir, now = Date.now }) {
  const file = path.join(dir, 'links.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  return {
    add(target) {
      const real = fs.realpathSync(target);
      if (!fs.statSync(real).isFile()) throw Object.assign(new Error('not a regular file'), { status: 400, code: 'not_a_file' });
      const live = Object.entries(read()).filter(([, v]) => now() - v.at < TTL_MS).slice(-(MAX_LINKS - 1));
      const token = crypto.randomBytes(16).toString('hex');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries([...live, [token, { path: real, at: now() }]])), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
      return { token, name: path.basename(real) };
    },
    get(token) { const v = read()[token]; return v && now() - v.at < TTL_MS ? v.path : null; },
  };
}

function mount(app, { dir, port, service, json }) {
  const links = createLinks({ dir });

  app.get('/o/:token/:name', (req, res) => {
    const host = SW.clientHost(req);
    let target = (host === 'local' || tailnet(host)) && /^[0-9a-f]{32}$/.test(req.params.token) ? links.get(req.params.token) : null;
    if (target && path.basename(target) !== req.params.name) target = null;
    if (!target || !fs.existsSync(target)) return res.status(404).type('text/plain').send('This link has expired or the file is gone.');
    const type = TYPES[ext(target)];
    const headers = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
      'Content-Type': type || 'application/octet-stream',
      'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(path.basename(target))}` };
    if (SANDBOXED.has(ext(target))) headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-popups';
    res.sendFile(target, { headers, dotfiles: 'allow' }, err => { if (err && !res.headersSent) res.status(404).end(); });
  });

  app.post('/api/open', json, async (req, res) => {
    if (!fromThisProgram(req)) return res.status(403).json({ ok: false, reason: 'this_mac_only' });
    const svc = service();
    if (!svc) return res.status(503).json({ ok: false, reason: 'visual_disabled', message: 'browser integration is off' });
    const { session, target } = req.body || {};
    try {
      if (typeof target !== 'string' || !target) return res.status(400).json({ ok: false, reason: 'no_target' });
      let urlFor;
      if (/^https?:\/\//i.test(target)) urlFor = await localUrl(target);
      else {
        if (!path.isAbsolute(target)) return res.status(400).json({ ok: false, reason: 'not_absolute' });
        const { token, name } = links.add(target);
        // The link must be reachable from the computer it opens on.
        urlFor = host => {
          const address = host === 'local' ? '127.0.0.1' : tailnetAddress();
          if (!address) throw Object.assign(new Error('this Mac has no tailnet address'), { status: 503, code: 'no_tailnet' });
          return `http://${address}:${port}/o/${token}/${encodeURIComponent(name)}`;
        };
      }
      res.set('Cache-Control', 'no-store').json(await svc.openForUser(session, urlFor, { label: await sessionLabel(session) }));
    } catch (e) {
      const missing = e.code === 'ENOENT';
      res.status(missing ? 404 : e.status || 500).json({ ok: false, reason: missing ? 'no_such_file' : e.code || 'error', message: String(e.message || e).slice(0, 200) });
    }
  });
}

module.exports = { mount, sessionLabel, localUrl, createLinks, tailnetAddress, fromThisProgram };
