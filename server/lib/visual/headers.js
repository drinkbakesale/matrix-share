'use strict';
// Header and cookie filtering between a browser and a registered preview upstream.

const SESSION_COOKIE = 'vcgw_s';

// Hop-by-hop headers (RFC 9110 §7.6.1) and their legacy relatives. Never forwarded either way,
// together with every header the Connection header nominates.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'proxy-authenticate', 'proxy-authorization', 'http2-settings',
]);

// Credentials and authority claims that must never reach an upstream app: Matrix and gateway
// credentials, generic authorization, and forwarding headers a client could use to spoof origin.
function isStrippedRequestHeader(name) {
  return name === 'authorization' || name === 'proxy-authorization' || name === 'cookie' || name === 'host'
    || name === 'forwarded' || name === 'x-real-ip' || name === 'via'
    || name.startsWith('x-forwarded-') || name.startsWith('x-matrix') || name.startsWith('x-vc-')
    || name.startsWith('tailscale-');
}

// Cookie names the preview may never send upstream or have set by an upstream: the gateway's own
// credential namespace and Matrix control names.
function isReservedCookie(name) {
  const n = String(name).trim().toLowerCase();
  return n.startsWith('vcgw') || n.startsWith('__vc') || n.startsWith('matrix-') || n.startsWith('matrix_');
}

function connectionNominated(value) {
  const out = new Set();
  for (const v of [].concat(value || [])) {
    for (const token of String(v).split(',')) {
      const t = token.trim().toLowerCase();
      if (t) out.add(t);
    }
  }
  return out;
}

function parseCookieHeader(value) {
  const pairs = [];
  for (const part of String(value || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    pairs.push([part.slice(0, eq).trim(), part.slice(eq + 1).trim()]);
  }
  return pairs;
}

function sessionValues(cookieHeader) {
  return parseCookieHeader(cookieHeader).filter(([k]) => k === SESSION_COOKIE).map(([, v]) => v);
}

function appCookieHeader(cookieHeader) {
  const kept = parseCookieHeader(cookieHeader).filter(([k]) => !isReservedCookie(k));
  return kept.length ? kept.map(([k, v]) => `${k}=${v}`).join('; ') : null;
}

// Request headers for the upstream. `rawHeaders` is the Node flat [name, value, ...] list.
// keepUpgrade keeps Connection/Upgrade for a WebSocket handshake.
function upstreamRequestHeaders(rawHeaders, { target, previewOrigin, keepUpgrade = false }) {
  const lower = [];
  for (let i = 0; i < rawHeaders.length; i += 2) lower.push([rawHeaders[i], rawHeaders[i + 1], rawHeaders[i].toLowerCase()]);
  const nominated = connectionNominated(lower.filter(([, , n]) => n === 'connection').map(([, v]) => v));
  const out = {};
  let cookie = null;
  for (const [name, value, n] of lower) {
    if (n === 'cookie') { cookie = cookie ? `${cookie}; ${value}` : value; continue; }
    if (isStrippedRequestHeader(n)) continue;
    if (keepUpgrade && (n === 'connection' || n === 'upgrade')) continue; // re-added below
    if (HOP_BY_HOP.has(n) || nominated.has(n)) continue;
    if (n === 'origin') {
      // Already checked: absent or exactly the preview origin. The app sees its own origin.
      out.origin = value === previewOrigin ? target.origin : value;
      continue;
    }
    if (n === 'referer') {
      if (value === previewOrigin || value.startsWith(previewOrigin + '/')) out.referer = target.origin + value.slice(previewOrigin.length);
      continue; // a foreign Referer is dropped
    }
    out[name] = out[name] === undefined ? value : [].concat(out[name], value);
  }
  out.host = target.hostHeader;
  const app = appCookieHeader(cookie);
  if (app) out.cookie = app;
  if (keepUpgrade) { out.connection = 'Upgrade'; out.upgrade = 'websocket'; }
  return out;
}

// Upstream Set-Cookie rewritten to host-only scope on the preview host. A reserved name is dropped.
function rewriteSetCookie(value) {
  const parts = String(value).split(';');
  const first = parts.shift();
  const eq = first.indexOf('=');
  const name = eq > 0 ? first.slice(0, eq).trim() : '';
  if (!name || isReservedCookie(name)) return null;
  const attrs = parts.map(p => p.trim()).filter(p => p && !/^domain\s*=/i.test(p));
  return [first.trim(), ...attrs].join('; ');
}

// Location: an absolute URL on exactly the registered target (or already on the preview origin)
// maps to the preview origin; a relative reference is resolved the way a browser resolves it
// (WHATWG URL, so "/\host", tabs and "//host" are caught) and must stay on the preview origin.
// Anything else (foreign host, scheme or port, protocol-relative pivot, malformed) is refused.
function rewriteLocation(value, { target, previewOrigin, requestPath = '/' }) {
  const v = String(value);
  if (!v.trim() || /[\r\n\0]/.test(v)) return { ok: false };
  const absolute = /^[\s]*[a-z][a-z0-9+.-]*:/i.test(v);
  let u;
  try { u = absolute ? new URL(v) : new URL(v, previewOrigin + requestPath); } catch { return { ok: false }; }
  if (u.username || u.password) return { ok: false };
  if (absolute && u.origin === target.origin) return { ok: true, value: previewOrigin + u.pathname + u.search + u.hash };
  if (u.origin === previewOrigin) return { ok: true, value: absolute ? u.href : u.pathname + u.search + u.hash };
  return { ok: false };
}

// Response headers for the browser as a flat list, or { blocked } when the redirect is refused.
function browserResponseHeaders(rawHeaders, { target, previewOrigin, requestPath }) {
  const connValues = [];
  for (let i = 0; i < rawHeaders.length; i += 2) if (rawHeaders[i].toLowerCase() === 'connection') connValues.push(rawHeaders[i + 1]);
  const drop = connectionNominated(connValues);
  const flat = [];
  let blocked = false;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const n = name.toLowerCase();
    const value = rawHeaders[i + 1];
    if (HOP_BY_HOP.has(n) || drop.has(n)) continue;
    if (n === 'set-cookie') {
      const rewritten = rewriteSetCookie(value);
      if (rewritten) flat.push(name, rewritten);
      continue;
    }
    if (n === 'location') {
      const r = rewriteLocation(value, { target, previewOrigin, requestPath });
      if (!r.ok) { blocked = true; continue; }
      flat.push(name, r.value);
      continue;
    }
    flat.push(name, value);
  }
  return { flat, blocked };
}

module.exports = {
  SESSION_COOKIE, HOP_BY_HOP, isReservedCookie, sessionValues, appCookieHeader,
  upstreamRequestHeaders, browserResponseHeaders, rewriteSetCookie, rewriteLocation,
};
