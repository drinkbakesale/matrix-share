'use strict';
// Canonical, validated locators for visual outputs. Nothing here fetches a URL, follows a link
// at render time or executes a file: a locator is a server-side record the later adapters
// resolve by opaque output ID.
//
//   file    : realpath contained in an approved scope; real content sniffed (HTML, PDF, PNG, JPEG,
//             GIF, WebP, SVG); size-bounded; revision = streamed SHA-256 of the bytes.
//   runtime : exact numeric loopback origin + meaningful path/query/fragment; never a control port.
//   deployed: http(s) URL; no userinfo, control characters, credential-bearing query parameters
//             or literal private/link-local/metadata/loopback hosts; path, query order and
//             fragment preserved exactly.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');

const LIMITS = Object.freeze({ maxFileBytes: 32 * 1024 * 1024, sniffBytes: 64 * 1024, maxUrlLength: 4096 });

class LocatorError extends Error {
  constructor(code, message) { super(message); this.name = 'LocatorError'; this.code = code; this.status = 422; }
}

const EXT_KIND = Object.freeze({
  '.html': 'html', '.htm': 'html', '.pdf': 'pdf',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image', '.svg': 'image',
});

// Content sniff over the first bytes. -> { kind, mime } or null.
function sniff(buf, ext) {
  const b = buf;
  const ascii = (o, s) => b.length >= o + s.length && b.toString('latin1', o, o + s.length) === s;
  if (ascii(0, '%PDF-')) return { kind: 'pdf', mime: 'application/pdf' };
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 'PNG\r\n\x1a\n')) return { kind: 'image', mime: 'image/png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', mime: 'image/jpeg' };
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return { kind: 'image', mime: 'image/gif' };
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return { kind: 'image', mime: 'image/webp' };
  let text = b.toString('utf8').replace(/^﻿/, '');
  if (text.includes('\u0000')) return null;
  text = text.replace(/^\s+/, '').toLowerCase();
  if (ext === '.svg') {
    const body = text.replace(/^<\?xml[^>]*>\s*/, '').replace(/^(<!--[\s\S]*?-->\s*)*/, '').replace(/^<!doctype svg[^>]*>\s*/, '');
    if (body.startsWith('<svg')) return { kind: 'image', mime: 'image/svg+xml', active: true };
    return null;
  }
  const head = text.replace(/^(<!--[\s\S]*?-->\s*)*/, '');
  if (/^<!doctype html/.test(head) || /^<html[\s>]/.test(head) || /^<head[\s>]/.test(head) || /^<body[\s>]/.test(head)) {
    return { kind: 'html', mime: 'text/html' };
  }
  return null;
}

// Validates and fingerprints a real file inside one of `scopes` (realpaths). Reads at most
// `sniffBytes` for type and streams at most `maxFileBytes` for the hash.
async function inspectFile(rawPath, { scopes, limits = LIMITS, realpath = fs.realpathSync.native || fs.realpathSync } = {}) {
  if (typeof rawPath !== 'string' || !path.isAbsolute(rawPath) || rawPath.includes('\u0000') || rawPath.length > 4096) {
    throw new LocatorError('invalid_path', 'file locator must be an absolute path');
  }
  let real;
  try { real = realpath(rawPath); } catch { throw new LocatorError('file_missing', 'file does not exist'); }
  const scope = (scopes || []).find(s => real === s || real.startsWith(s + path.sep));
  if (!scope) throw new LocatorError('outside_scope', 'file is outside every approved output scope');
  const ext = path.extname(real).toLowerCase();
  const expected = EXT_KIND[ext];
  if (!expected) throw new LocatorError('unsupported_type', 'unsupported output type');
  const st = fs.statSync(real);
  if (!st.isFile()) throw new LocatorError('unsupported_type', 'not a regular file');
  if (st.size > limits.maxFileBytes) throw new LocatorError('too_large', 'file exceeds the size bound');
  const fd = fs.openSync(real, 'r');
  let head;
  try {
    head = Buffer.alloc(Math.min(limits.sniffBytes, st.size));
    fs.readSync(fd, head, 0, head.length, 0);
  } finally { fs.closeSync(fd); }
  const type = sniff(head, ext);
  if (!type || type.kind !== expected) throw new LocatorError('mime_mismatch', 'file content does not match a supported type');
  const fingerprint = await hashFile(real, limits.maxFileBytes);
  // Filesystem creation time. Some filesystems report none (0, negative or non-finite): that is
  // honestly unknown (null), never replaced by ctime or an observation time.
  const birthtimeMs = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : null;
  return { path: real, scope, kind: type.kind, mime: type.mime, active: !!type.active, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs, fingerprint };
}

function hashFile(file, maxBytes) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    let seen = 0;
    const s = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
    s.on('data', chunk => {
      seen += chunk.length;
      if (seen > maxBytes) { s.destroy(); reject(new LocatorError('too_large', 'file grew past the size bound')); return; }
      h.update(chunk);
    });
    s.on('error', () => reject(new LocatorError('file_missing', 'file could not be read')));
    s.on('end', () => resolve('sha256:' + h.digest('hex')));
  });
}

const SECRET_PARAMS = /^(access_?token|refresh_?token|id_?token|token|auth|authorization|api_?key|apikey|key|secret|client_?secret|password|passwd|pwd|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|credential|credentials|session|sessionid|session_id|jwt|bearer|code)$/i;

function hasControl(s) { return /[\u0000-\u001f\u007f]/.test(s); }

// IPv4/IPv6 literal classification. DNS names are never resolved here.
function literalClass(host) {
  const h = host.replace(/^\[|\]$/g, '');
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 127) return 'loopback';
    if (a === 0 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return 'private';
    if (a === 169 && b === 254) return 'link-local';
    if (a >= 224) return 'reserved';
    return 'public';
  }
  if (net.isIPv6(h)) {
    const l = h.toLowerCase();
    if (l === '::1') return 'loopback';
    if (l === '::' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith('::ffff:')) return 'private';
    return 'public';
  }
  return null;
}

function parseHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > LIMITS.maxUrlLength) throw new LocatorError('invalid_url', 'URL is missing or too long');
  if (hasControl(raw) || /\s/.test(raw)) throw new LocatorError('invalid_url', 'URL contains control characters or whitespace');
  let u;
  try { u = new URL(raw); } catch { throw new LocatorError('invalid_url', 'URL could not be parsed'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new LocatorError('unsupported_scheme', 'only http and https URLs are accepted');
  if (u.username || u.password) throw new LocatorError('userinfo', 'URLs with credentials are refused');
  for (const key of u.searchParams.keys()) {
    if (SECRET_PARAMS.test(key)) throw new LocatorError('secret_query', 'URL carries a credential-bearing query parameter');
  }
  return u;
}

// -> { variant: 'deployed', url } or { variant: 'local', address, port, resource }.
function canonicalUrl(raw, { excludedPorts = [] } = {}) {
  const u = parseHttpUrl(raw);
  const host = u.hostname.toLowerCase();
  const literal = literalClass(host);
  const resource = `${u.pathname}${u.search}${u.hash}`;
  if (literal === 'loopback') {
    if (u.protocol !== 'http:') throw new LocatorError('unsupported_scheme', 'local runtimes are plain http on loopback');
    const port = Number(u.port || 80);
    if (excludedPorts.includes(port)) throw new LocatorError('control_listener', 'that port is a Matrix control listener');
    // Only the two canonical loopback endpoints are runtime origins. Another 127/8 alias is a
    // distinct address a listener may not serve, so it is refused rather than rewritten.
    const bare = host.replace(/^\[|\]$/g, '');
    if (bare !== '::1' && bare !== '127.0.0.1') throw new LocatorError('unsupported_loopback', 'only 127.0.0.1 and [::1] are supported loopback origins');
    return { variant: 'local', address: bare, port, resource };
  }
  if (literal && literal !== 'public') throw new LocatorError('private_target', 'private, link-local or metadata addresses are refused');
  // `name.localhost` is accepted as an EXTERNAL link only (slice 3): it is never fetched, proxied or
  // rendered by Matrix, only offered as an explicit "open in your browser" action. Bare `localhost`,
  // `.local`, `.internal` and single-label names stay refused.
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')
      || host === 'metadata' || !host.includes('.')) {
    throw new LocatorError('private_target', 'local or internal host names are not deployed URLs');
  }
  // URL serialisation lowercases the host and drops a default port; path, query order and
  // fragment are kept byte-for-byte as the producer supplied them.
  return { variant: 'deployed', url: `${u.protocol}//${u.host}${resource}` };
}

module.exports = { inspectFile, hashFile, sniff, canonicalUrl, parseHttpUrl, literalClass, LocatorError, LIMITS, EXT_KIND };
