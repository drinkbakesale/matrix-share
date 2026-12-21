// Synthetic fixtures for the text apps system tests. Nothing here is real
// user data: the chat database, the "internet" and the pages are generated.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BODIES = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'attributed-bodies.json'), 'utf8'));
export const body = (i) => Buffer.from(BODIES.bodies[i].base64, 'base64');

export const SCHEMA = `
CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT UNIQUE, chat_identifier TEXT, display_name TEXT, style INTEGER, service_name TEXT);
CREATE TABLE handle(ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT UNIQUE, text TEXT, attributedBody BLOB, handle_id INTEGER, is_from_me INTEGER, date INTEGER, cache_has_attachments INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER__DATECOL__);
CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, mime_type TEXT, transfer_name TEXT);
CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);`;

export const T0 = 800000000000000000n; // nanoseconds since 2001-01-01: 2026-05-09T06:13:20Z

// A Messages-shaped SQLite database. The writer connection stays open (as Messages keeps it),
// in WAL mode with checkpoints off, so committed rows can live only in the -wal file.
export function makeChatDb(L, { wal = true, dateOnJoin = true, name = 'chat.db' } = {}) {
  const { DatabaseSync } = L.require('node:sqlite');
  const dir = L.tmp('chatdb');
  const file = path.join(dir, name);
  const w = new DatabaseSync(file);
  if (wal) w.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  w.exec(SCHEMA.replace('__DATECOL__', dateOnJoin ? ', message_date INTEGER' : ''));
  let mid = 0; let aid = 0;
  const db = {
    file, dir, w,
    handle: (rowid, id, service = 'iMessage') => w.prepare('INSERT INTO handle VALUES(?,?,?)').run(rowid, id, service),
    chat: (rowid, guid, { ident = guid, name: display = null, group = false, service = 'iMessage', handles = [] } = {}) => {
      w.prepare('INSERT INTO chat VALUES(?,?,?,?,?,?)').run(rowid, guid, ident, display, group ? 43 : 45, service);
      for (const h of handles) w.prepare('INSERT INTO chat_handle_join VALUES(?,?)').run(rowid, h);
    },
    // msg(chat, {text, blob, handle, me, date, attachments:[{mime,name}], item})
    msg: (chat, { text = null, blob = null, handle = 0, me = false, date, attachments = [], item = 0, guid } = {}) => {
      mid++;
      const g = guid || `msg-${mid}`;
      w.prepare('INSERT INTO message(ROWID,guid,text,attributedBody,handle_id,is_from_me,date,cache_has_attachments,item_type) VALUES(?,?,?,?,?,?,?,?,?)').run(mid, g, text, blob, handle, me ? 1 : 0, date, attachments.length ? 1 : 0, item);
      if (dateOnJoin) w.prepare('INSERT INTO chat_message_join VALUES(?,?,?)').run(chat, mid, date); else w.prepare('INSERT INTO chat_message_join VALUES(?,?)').run(chat, mid);
      for (const a of attachments) { aid++; w.prepare('INSERT INTO attachment VALUES(?,?,?)').run(aid, a.mime, a.name); w.prepare('INSERT INTO message_attachment_join VALUES(?,?)').run(mid, aid); }
      return g;
    },
    close: () => { try { w.close(); } catch { /* already closed */ } },
  };
  L.onCleanup(() => db.close());
  return db;
}

// The production Mac provider over a generated database, with osascript replaced by a recorder.
// `answer(file, args)` decides what the recorder returns for each run.
export function macMessages(L, db, { answer = () => ({ stdout: 'SUBMITTED\n' }), osascript = '/usr/bin/osascript' } = {}) {
  const { createMacMessages } = L.require(path.join(L.candidate, 'server/lib/textapps/messages-mac'));
  const runs = [];
  const provider = createMacMessages({
    dbPath: db.file,
    osascript,
    run: async (file, args, opts) => {
      const rec = { file, args: [...args], opts: { timeout: opts.timeout, killSignal: opts.killSignal }, at: Date.now() };
      runs.push(rec);
      const a = await answer(file, args, rec);
      return { error: a.error || null, stdout: a.stdout || '', stderr: a.stderr || '' };
    },
  });
  // Only runs of the send script are sends; the probe script never sends.
  const sends = () => runs.filter((r) => /send-message\.applescript$/.test(r.args[0]));
  return { provider, runs, sends };
}

// ---- a private internet --------------------------------------------------------------------
// Fixture sites live on loopback ports; the production fetcher reaches them only through its
// two boundaries: lookup (name -> public-looking address) and dial (address:port -> socket).
export function makeInternet(L, { names = ['example.test', 'www.example.test', 'other.test', 'news.test', 'html.duckduckgo.com', 'duckduckgo.com', 'big.test', 'slow.test', 'redirect.test', 'plain.test'] } = {}) {
  const cert = L.makeCert(names);
  const sites = new Map(); // "ip:port" -> local port
  const dns = new Map(); // name -> [addresses]
  const log = { lookups: [], dials: [], requests: [] };
  let next = 10;
  const servers = [];
  function site(name, handler, { secure = true, ip, cert: other } = {}) {
    const address = ip || `93.184.216.${next++}`;
    const wrap = (req, res) => {
      const rec = { host: name, method: req.method, url: req.url, headers: { ...req.headers }, secure, at: Date.now() };
      log.requests.push(rec);
      handler(req, res, rec);
    };
    const c = other || cert;
    const srv = secure ? https.createServer({ key: c.keyPem, cert: c.pem }, wrap) : http.createServer(wrap);
    servers.push(srv);
    srv.listen(0, '127.0.0.1');
    const ready = new Promise((r) => srv.once('listening', r)).then(() => { sites.set(`${address}:${secure ? 443 : 80}`, srv.address().port); });
    if (!dns.has(name)) dns.set(name, []);
    if (!dns.get(name).includes(address)) dns.get(name).push(address);
    return { address, ready, srv };
  }
  const lookup = async (host) => {
    log.lookups.push(host);
    const a = dns.get(host);
    if (!a) { const e = new Error(`getaddrinfo ENOTFOUND ${host}`); e.code = 'ENOTFOUND'; throw e; }
    return a.map((address) => ({ address, family: net.isIP(address) }));
  };
  const dial = ({ address, port }) => {
    log.dials.push(`${address}:${port}`);
    const local = sites.get(`${address}:${port}`);
    if (!local) { const s = new net.Socket(); process.nextTick(() => s.destroy(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))); return s; }
    return net.connect({ host: '127.0.0.1', port: local });
  };
  const close = () => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } };
  L.onCleanup(close);
  const web = (extra = {}) => L.require(path.join(L.candidate, 'server/lib/textapps/web')).createWeb({ lookup, dial, tlsOptions: { ca: cert.pem }, ...extra });
  return { cert, site, dns, lookup, dial, log, web, close };
}

export const html = (res, text, { status = 200, type = 'text/html; charset=utf-8', headers = {} } = {}) => { res.writeHead(status, { 'Content-Type': type, ...headers }); res.end(text); };
export const gz = (res, text) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' }); res.end(zlib.gzipSync(text)); };

// Search results in the shape of DuckDuckGo's plain HTML results page (synthetic bytes).
export function ddgPage(items, { ad = true } = {}) {
  const row = (it) => `<div class="result results_links results_links_deep web-result"><div class="links_main links_deep result__body">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="${it.href}">${it.title}</a></h2>
<div class="result__extras"><div class="result__extras__url"><a class="result__url" href="${it.href}">${it.shown || ''}</a></div></div>
<a class="result__snippet" href="${it.href}">${it.snippet}</a><div class="clear"></div></div></div>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${'q'} at DuckDuckGo</title></head><body><div id="links" class="results">
${ad ? '<div class="result results_links result--ad"><h2 class="result__title"><a class="result__a" href="https://ads.test/buy">Sponsored thing</a></h2><a class="result__snippet">Buy now</a></div>' : ''}
${items.map(row).join('\n')}
<div class="nav-link"><form action="/html/" method="post"><input type="submit" class="btn" value="Next"></form></div></div></body></html>`;
}
export const ddgNoResults = '<!DOCTYPE html><html><body><div id="links" class="results"><div class="result result--no-result"><div class="no-results">No results found for your search.</div></div></div></body></html>';

// ---- content fidelity pages ----------------------------------------------------------------
// Each fixture names the exact text that must come through (anchors), the links that must be
// reachable, and strings that must never appear.
const li = (n, f) => Array.from({ length: n }, (_, i) => `<li>${f(i + 1)}</li>`).join('\n');
export const PAGES = [
  {
    name: 'article',
    url: 'https://example.test/guide/reading',
    html: `<!doctype html><html><head><title>Reading &amp; paper</title><style>.x{color:red} /* STYLE_LEAK */</style><script>var SCRIPT_LEAK = 1;</script></head><body>
<header><a href="/">Example Home</a><nav><a href="/guides">All guides</a> <a href="/about">About us</a></nav></header>
<main><h1>Reading on paper</h1>
<p>This method does <strong>not</strong> replace medical advice. It may help some readers, but it is not proven.</p>
<blockquote><p>We never recommend stopping treatment.</p><cite>— Dr. Amara Lee, 2024</cite></blockquote>
<h2>Before you start</h2>
<p>Unless your doctor says otherwise, keep the dose unchanged. See <a href="/guide/dose?x=1&amp;y=2">the dose table</a> and <a href="https://other.test/study">the 2024 study</a>.</p>
<ol>${li(24, (i) => `Step ${String(i).padStart(2, '0')}: turn to page ${i * 3}.`)}</ol>
<table><caption>Results by city</caption><tr><th>City</th><th>Readers</th></tr><tr><td>Boise</td><td>17</td></tr><tr><td>Reno</td><td>no data</td></tr></table>
<pre>if (pages &lt; 3) {\n  return "too short";\n}</pre>
<figure><img src="/img/desk.jpg" alt="a desk by a window"><figcaption>The desk used in the study.</figcaption></figure>
<p hidden>HIDDEN_LEAK one</p><div style="display:none">HIDDEN_LEAK two</div><span aria-hidden="true">HIDDEN_LEAK three</span>
<p>Do not skip <a href="javascript:alert('x')">this warning</a>. <a href="#top">Back to top</a></p>
<template><p>TEMPLATE_LEAK</p></template>
</main><footer><a href="/privacy">Privacy</a> © Example</footer></body></html>`,
    anchors: ['Reading on paper', 'This method does not replace medical advice. It may help some readers, but it is not proven.', 'We never recommend stopping treatment.', '— Dr. Amara Lee, 2024', 'Before you start', 'Unless your doctor says otherwise, keep the dose unchanged.', ...Array.from({ length: 24 }, (_, i) => `Step ${String(i + 1).padStart(2, '0')}: turn to page ${(i + 1) * 3}.`), 'Results by city', 'City', 'Readers', 'Boise', '17', 'Reno', 'no data', 'if (pages < 3) {', 'return "too short";', '[image: a desk by a window]', 'The desk used in the study.', 'this warning'],
    links: ['https://example.test/guide/dose?x=1&y=2', 'https://other.test/study', 'https://example.test/', 'https://example.test/guides', 'https://example.test/about', 'https://example.test/privacy'],
    never: ['STYLE_LEAK', 'SCRIPT_LEAK', 'HIDDEN_LEAK', 'TEMPLATE_LEAK', 'javascript:'],
    title: 'Reading & paper',
  },
  {
    name: 'no-main-with-chrome',
    url: 'https://news.test/2026/quiet',
    html: `<html><head><title>Quiet news</title></head><body><nav><ul><li><a href="/world">World</a></li><li><a href="/local">Local</a></li></ul></nav>
<div class="story"><h1>Council did not approve the plan</h1><p>The council voted 4–3 <em>against</em> the plan, according to the clerk.</p>
<p>"It was never funded," said Maria Ortiz, the treasurer.</p>
<ul>${li(22, (i) => `Ward ${i} reported ${i % 2 ? 'no' : 'two'} objections.`)}</ul>
<p>Read the <a href="minutes.html">minutes</a>.</p></div><aside><a href="/subscribe">Subscribe</a></aside></body></html>`,
    anchors: ['Council did not approve the plan', 'The council voted 4–3 against the plan, according to the clerk.', '"It was never funded," said Maria Ortiz, the treasurer.', ...Array.from({ length: 22 }, (_, i) => `Ward ${i + 1} reported ${(i + 1) % 2 ? 'no' : 'two'} objections.`), 'Read the minutes.'],
    links: ['https://news.test/2026/minutes.html', 'https://news.test/world', 'https://news.test/local', 'https://news.test/subscribe'],
    never: [],
    title: 'Quiet news',
  },
  {
    name: 'malformed',
    url: 'https://example.test/broken',
    html: '<html><title>Broken</title><body><main><h1>Unclosed <b>tags<p>First paragraph is not closed<p>Second says: do not rely on this.<ul><li>one<li>two <a href=/three>three</a></ul><table><tr><td>cell A<td>cell B</table>',
    anchors: ['Unclosed tags', 'First paragraph is not closed', 'Second says: do not rely on this.', 'one', 'two three', 'cell A', 'cell B'],
    links: ['https://example.test/three'],
    never: [],
    title: 'Broken',
  },
];

// A long page: more than two tablet screens of text.
export const LONG = {
  url: 'https://example.test/long',
  html: `<html><head><title>Long read</title></head><body><main><h1>Long read</h1>${Array.from({ length: 90 }, (_, i) => `<p>Paragraph ${String(i + 1).padStart(3, '0')} keeps its own number and is not shortened, with <a href="/ref/${i + 1}">reference ${i + 1}</a> inside it.</p>`).join('')}</main></body></html>`,
  anchors: Array.from({ length: 90 }, (_, i) => `Paragraph ${String(i + 1).padStart(3, '0')} keeps its own number and is not shortened, with reference ${i + 1} inside it.`),
};
