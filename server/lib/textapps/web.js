// Web provider for the RM2 Web app: anonymous search and page reading, fetched by
// the Mac. A page address typed on the tablet is a request for THIS Mac to make
// a connection, so every destination is checked before it is dialled:
//   - http/https only, no credentials, ports 80/443 only;
//   - every address the name resolves to must be a public address, and the
//     connection is made to exactly the address that was checked (no second lookup);
//   - every redirect goes through the same checks; https never falls to http;
//   - nothing of the Mac's (cookies, tokens, proxy settings) is sent along.
// The outside world is reached through `lookup` and `dial` only.
const net = require('net');
const tls = require('tls');
const http = require('http');
const zlib = require('zlib');
const dns = require('dns');
const parse5 = require('parse5');
const { extractHTML } = require('./extract');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEADLINE_MS = 15000;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux armv7l) MatrixTextReader/1.0';
const SEARCH_URL = 'https://html.duckduckgo.com/html/';
const SEARCH_PROVIDER = 'DuckDuckGo (html.duckduckgo.com)';

class WebError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'WebError';
    this.status = status;
    this.code = code;
  }
}

// ---- destination policy -------------------------------------------------------------------

const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, p, 'ipv4');
const global6 = new net.BlockList(); // the only IPv6 space that is ever allowed
global6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new net.BlockList(); // special-purpose ranges inside it
for (const [a, p] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked6.addSubnet(a, p, 'ipv6');

// Returns null when the address is a public unicast address, otherwise why it is refused.
function refusal(address) {
  const fam = net.isIP(address);
  if (fam === 4) return blocked.check(address, 'ipv4') ? 'a private, local or reserved address' : null;
  if (fam === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address) || /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (mapped) {
      const v4 = mapped[2] === undefined ? mapped[1] : [parseInt(mapped[1], 16) >> 8, parseInt(mapped[1], 16) & 255, parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255].join('.');
      return refusal(v4) || 'an IPv4 address written as IPv6';
    }
    if (!global6.check(address, 'ipv6')) return 'a private, local or reserved address';
    if (blocked6.check(address, 'ipv6')) return 'a special-purpose address';
    return null;
  }
  return 'not an IP address';
}

function parseTarget(input, { from } = {}) {
  let text = String(input).trim();
  if (!from && !/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  let u;
  try { u = from ? new URL(text, from) : new URL(text); } catch { throw new WebError(400, 'bad_url', 'That is not a web address.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new WebError(400, 'bad_scheme', `Only http and https pages can be opened (not ${u.protocol.replace(':', '')}).`);
  if (u.username || u.password) throw new WebError(400, 'credentials_in_url', 'Addresses that contain a user name or password are refused.');
  if (u.port && !((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443'))) throw new WebError(400, 'bad_port', `Only the standard web ports are allowed (not ${u.port}).`);
  if (!u.hostname) throw new WebError(400, 'bad_url', 'That is not a web address.');
  u.hash = '';
  return u;
}

function createWeb({
  lookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
  dial = ({ address, port }) => net.connect({ host: address, port }),
  tlsOptions = {},
  now = () => Date.now(),
  deadlineMs = DEADLINE_MS,
  maxBytes = MAX_BYTES,
  searchUrl = SEARCH_URL,
} = {}) {
  // Validates the destination and returns the one address that will be dialled.
  async function pin(u) {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) {
      const why = refusal(host);
      if (why) throw new WebError(403, 'forbidden_address', `${u.hostname} is ${why}; this reader only opens public web sites.`);
      return { address: host, family: net.isIP(host) };
    }
    let answers;
    try { answers = await lookup(host); } catch (err) {
      throw new WebError(502, 'dns', `The name ${host} could not be found (${err.code || err.message}).`);
    }
    if (!Array.isArray(answers) || answers.length === 0) throw new WebError(502, 'dns', `The name ${host} has no address.`);
    for (const a of answers) {
      const why = refusal(a.address);
      if (why) throw new WebError(403, 'forbidden_address', `${host} resolves to ${why}; this reader only opens public web sites.`);
    }
    return { address: answers[0].address, family: net.isIP(answers[0].address) };
  }

  // One request to one validated address. Resolves with { status, headers, body } (body decompressed, capped).
  function request(u, target, { signal, deadline, method = 'GET', body = null, headers = {} }) {
    return new Promise((resolve, reject) => {
      const secure = u.protocol === 'https:';
      const port = Number(u.port) || (secure ? 443 : 80);
      let raw;
      try { raw = dial({ address: target.address, port, hostname: u.hostname }); } catch (err) { return reject(new WebError(502, 'connect', `Could not connect to ${u.hostname} (${err.message}).`)); }
      let socket = raw;
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) { socket.destroy(); raw.destroy(); reject(err); } else resolve(value);
      };
      const left = deadline - now();
      const timer = setTimeout(() => finish(new WebError(504, 'timeout', `${u.hostname} did not answer in time.`)), Math.max(1, left));
      const onAbort = () => finish(new WebError(499, 'cancelled', 'Cancelled.'));
      if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort); }
      if (left <= 0) return finish(new WebError(504, 'timeout', `${u.hostname} did not answer in time.`));
      const connectFailed = (err) => finish(tlsFailure(err, u) || new WebError(502, 'connect', `Could not connect to ${u.hostname} (${err.code || err.message}).`));
      raw.once('error', connectFailed);
      // The request is written only once the connection (and, for https, the verified TLS session) exists.
      const ready = () => {
        if (done) return;
        if (!secure) return send();
        socket = tls.connect({ socket: raw, servername: net.isIP(u.hostname.replace(/^\[|\]$/g, '')) ? undefined : u.hostname, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'], ...tlsOptions });
        socket.once('error', connectFailed);
        socket.once('secureConnect', send);
      };
      if (raw.connecting || raw.pending) raw.once('connect', ready); else ready();
      function send() {
      if (done) return;
      const req = http.request({
        createConnection: () => socket, // with no agent given, Node uses exactly this connection and opens none of its own
        method,
        host: u.hostname,
        port,
        path: `${u.pathname}${u.search}`,
        setHost: false,
        headers: {
          Host: u.host,
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.8',
          'Accept-Language': 'en',
          'Accept-Encoding': 'gzip, deflate, br',
          Connection: 'close',
          ...headers,
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      });
      req.on('error', (err) => finish(tlsFailure(err, u) || new WebError(502, 'connect', `The connection to ${u.hostname} failed (${err.code || err.message}).`)));
      req.on('response', (res) => {
        const enc = String(res.headers['content-encoding'] || 'identity').toLowerCase().trim();
        let stream = res;
        if (res.statusCode >= 300 && res.statusCode < 400) { res.resume(); return finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) }); }
        if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
        else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
        else if (enc !== 'identity' && enc !== '') { res.resume(); return finish(new WebError(502, 'unsupported_encoding', `${u.hostname} sent the page in an encoding this reader does not support (${enc}).`)); }
        const chunks = [];
        let size = 0;
        stream.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) return finish(new WebError(413, 'too_large', `This page is larger than ${Math.round(maxBytes / 1024 / 1024)} MB and was not loaded. Nothing is shown rather than a cut-off page.`));
          chunks.push(c);
        });
        stream.on('error', (err) => finish(new WebError(502, 'bad_response', `${u.hostname} sent a damaged response (${err.code || err.message}).`)));
        stream.on('end', () => finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.end(body || undefined);
      }
    });
  }

  function tlsFailure(err, u) {
    const code = String(err.code || '');
    if (/CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|EPROTO/.test(code)) return new WebError(502, 'tls', `${u.hostname} could not prove its identity (${code}). The page was not loaded.`);
    return null;
  }

  // Follows redirects by hand so each hop is validated before it is dialled.
  async function fetchPage(input, { signal, method = 'GET', body = null, headers = {} } = {}) {
    const deadline = now() + deadlineMs;
    let u = parseTarget(input);
    for (let hop = 0; ; hop++) {
      const target = await pin(u);
      const res = await request(u, target, { signal, deadline, method, body, headers });
      if (res.status >= 300 && res.status < 400) {
        if (hop >= MAX_REDIRECTS) throw new WebError(502, 'too_many_redirects', `${u.hostname} redirected more than ${MAX_REDIRECTS} times.`);
        const loc = res.headers.location;
        if (!loc) throw new WebError(502, 'bad_redirect', `${u.hostname} sent a redirect without a destination.`);
        const next = parseTarget(loc, { from: u.href });
        if (u.protocol === 'https:' && next.protocol === 'http:') throw new WebError(502, 'downgrade', `${u.hostname} redirected from https to an unencrypted http page; that was refused.`);
        if (res.status !== 307 && res.status !== 308) { method = 'GET'; body = null; headers = {}; }
        u = next;
        continue;
      }
      return { url: u, ...res };
    }
  }

  function decode(res) {
    const type = String(res.headers['content-type'] || '').toLowerCase();
    const mime = type.split(';')[0].trim();
    if (mime && !['text/html', 'application/xhtml+xml', 'text/plain'].includes(mime)) throw new WebError(415, 'unsupported_type', `This address is not a web page (${mime}). Only text pages can be shown.`);
    let label = (/charset\s*=\s*"?([^";\s]+)/.exec(type) || [])[1];
    const b = res.body;
    if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) label = 'utf-8';
    else if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)) label = b[0] === 0xff ? 'utf-16le' : 'utf-16be';
    if (!label) label = (/<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_:.-]+)/i.exec(b.subarray(0, 4096).toString('latin1')) || [])[1];
    if (!label) label = 'utf-8';
    let decoder;
    try { decoder = new TextDecoder(label); } catch { throw new WebError(415, 'unsupported_charset', `This page uses a text encoding this reader does not know (${label}). It was not shown, to avoid garbled text.`); }
    const text = decoder.decode(b);
    const damaged = text.includes('�');
    return { text, mime: mime || 'text/html', damaged, charset: decoder.encoding };
  }

  function statusError(res, host) {
    const s = res.status;
    if (s === 429) return new WebError(429, 'rate_limited', `${host} is refusing requests for now (too many requests). Try again later.`);
    if (s === 401 || s === 407) return new WebError(502, 'login_required', `${host} requires signing in. Signed-in pages are not supported here.`);
    if (s === 403 || s === 451) return new WebError(502, 'blocked', `${host} refused to show this page to this reader (${s}).`);
    if (s === 404 || s === 410) return new WebError(404, 'not_found', `${host} has no page at this address (${s}).`);
    return new WebError(502, 'site_error', `${host} answered with an error (${s}). No page is shown.`);
  }

  const CHALLENGE = /(cf-challenge|challenge-platform|g-recaptcha|h-captcha|captcha-delivery|anomaly-modal|Just a moment\.\.\.|Attention Required!|verify (?:that )?you are (?:a )?human)/i;

  async function open({ url, signal } = {}) {
    const res = await fetchPage(url, { signal });
    const host = res.url.hostname;
    if (res.status < 200 || res.status >= 300) throw statusError(res, host);
    const d = decode(res);
    let doc;
    if (d.mime === 'text/plain') {
      const blocks = d.text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map((t) => t.replace(/\s+$/, '')).filter((t) => t.trim()).map((text) => ({ type: 'code', text }));
      doc = { url: res.url.href, title: res.url.pathname.split('/').pop() || host, blocks, links: [], notices: res.url.protocol === 'http:' ? ['This page was loaded without encryption (http).'] : [] };
    } else {
      doc = extractHTML(d.text, res.url.href);
    }
    const words = doc.blocks.reduce((n, b) => n + b.text.length, 0);
    if (CHALLENGE.test(d.text) && words < 2000) throw new WebError(502, 'challenge', `${host} asked for a human check (CAPTCHA) instead of showing the page. It cannot be completed here.`);
    if (words === 0) {
      throw new WebError(502, 'no_readable_text', /<script/i.test(d.text)
        ? `${host} shows this page only through JavaScript, which this reader does not run. There is no text to show.`
        : `${host} sent a page with no readable text.`);
    }
    if (d.damaged) doc.notices.push(`Some characters could not be read in the page's declared encoding (${d.charset}) and are shown as �.`);
    return { ...doc, fetched_at: new Date(now()).toISOString() };
  }

  // The default provider: DuckDuckGo's plain HTML results page. No key, no account, no cookies.
  async function search({ query, signal } = {}) {
    const u = new URL(searchUrl);
    u.searchParams.set('q', query);
    const res = await fetchPage(u.href, { signal });
    if (res.status === 429 || res.status === 202 || res.status === 403) throw new WebError(429, 'search_rate_limited', `${SEARCH_PROVIDER} is refusing searches from this Mac for now. Try again in a few minutes, or type the address of the page.`);
    if (res.status < 200 || res.status >= 300) throw new WebError(502, 'search_unavailable', `${SEARCH_PROVIDER} answered with an error (${res.status}). No results are shown.`);
    const d = decode(res);
    if (d.mime !== 'text/html' && d.mime !== 'application/xhtml+xml') throw new WebError(502, 'search_changed', `${SEARCH_PROVIDER} did not send a results page.`);
    return { query, provider: SEARCH_PROVIDER, ...parseResults(d.text, res.url.href) };
  }

  return { search, open, fetchPage };
}

function parseResults(html, base) {
  if (/anomaly-modal|g-recaptcha|h-captcha|bots use DuckDuckGo too/i.test(html)) throw new WebError(429, 'search_blocked', `${SEARCH_PROVIDER} asked for a human check instead of answering. Try again later, or type the address of the page.`);
  const doc = parse5.parse(html, { scriptingEnabled: false });
  const cls = (n) => { const a = n.attrs && n.attrs.find((x) => x.name === 'class'); return a ? a.value.split(/\s+/) : []; };
  const text = (n) => (n.childNodes || []).map((c) => (c.nodeName === '#text' ? c.value : (c.tagName ? text(c) : ''))).join('');
  const all = (n, pred, out = []) => { for (const c of n.childNodes || []) { if (c.tagName) { if (pred(c)) out.push(c); all(c, pred, out); } } return out; };
  const items = [];
  const containers = all(doc, (n) => cls(n).includes('result') && !cls(n).includes('result--ad') && !cls(n).includes('result--no-result'));
  for (const box of containers) {
    const a = all(box, (n) => n.tagName === 'a' && cls(n).includes('result__a'))[0];
    if (!a) continue;
    const href = (a.attrs.find((x) => x.name === 'href') || {}).value;
    const url = unwrap(href, base);
    if (!url) continue;
    const sn = all(box, (n) => cls(n).includes('result__snippet'))[0];
    items.push({ title: text(a).replace(/\s+/g, ' ').trim(), url, snippet: sn ? text(sn).replace(/\s+/g, ' ').trim() : '' });
  }
  if (items.length === 0) {
    const none = all(doc, (n) => cls(n).includes('no-results') || cls(n).includes('result--no-result')).length > 0;
    if (!none) throw new WebError(502, 'search_changed', `${SEARCH_PROVIDER} sent a page this reader does not recognise as search results. No results are shown; type the address of the page instead.`);
    return { items: [], no_results: true };
  }
  return { items };
}

// The provider wraps each destination in its own redirect link; the destination itself is what is kept.
function unwrap(href, base) {
  if (!href) return null;
  let u;
  try { u = new URL(href, base); } catch { return null; }
  if (/(^|\.)duckduckgo\.com$/i.test(u.hostname) && u.pathname === '/l/') {
    const inner = u.searchParams.get('uddg');
    if (!inner) return null;
    try { u = new URL(inner); } catch { return null; }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  return u.href;
}

module.exports = { createWeb, WebError, refusal, parseTarget, parseResults, MAX_BYTES, MAX_REDIRECTS, DEADLINE_MS, SEARCH_URL, SEARCH_PROVIDER };
