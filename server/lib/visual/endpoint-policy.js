'use strict';
// Which Matrix endpoints the laptop helper may be paired with and connect to.
//
// Accepted: a Tailscale address (100.64.0.0/10, fd7a:115c:a1e0::/48) or a MagicDNS name (*.ts.net).
// Loopback only with an explicit development flag. Everything else - public names and addresses,
// private LAN, link-local, cloud metadata, userinfo, paths - is refused. check() is pure (no DNS,
// no network). Names are re-checked at connection time by safeLookup(): whatever a name resolves
// to must itself be inside the tailnet boundary, so a poisoned or rebound name cannot reach LAN
// or public hosts.

const dns = require('dns');
const net = require('net');

function ipv4Parts(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every(n => n <= 255) ? p : null;
}

function classifyAddress(addr) {
  const a = String(addr).toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = ipv4Parts(a.replace(/^::ffff:/, ''));
  if (v4) {
    if (v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127) return 'tailnet';
    if (v4[0] === 127) return 'loopback';
    return 'other';
  }
  if (a === '::1') return 'loopback';
  if (/^fd7a:115c:a1e0:/.test(a)) return 'tailnet';
  return 'other';
}

function check(endpoint, { allowLoopback = false } = {}) {
  const refuse = reason => ({ ok: false, kind: 'refused', reason });
  let u;
  try { u = new URL(String(endpoint)); } catch { return refuse('not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return refuse('the endpoint must be http(s)');
  if (u.username || u.password) return refuse('credentials in the endpoint URL are not accepted');
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return refuse('the endpoint is an origin: no path, query or fragment');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host) || ipv4Parts(host)) {
    const kind = classifyAddress(host);
    if (kind === 'tailnet') return { ok: true, kind: 'tailnet', reason: 'Tailscale address' };
    if (kind === 'loopback') return allowLoopback ? { ok: true, kind: 'loopback', reason: 'loopback (development flag)' } : refuse('loopback endpoints need --allow-loopback (development only)');
    return refuse('only Tailscale addresses are accepted (private LAN, link-local, metadata and public addresses are refused)');
  }
  if (host === 'localhost') return allowLoopback ? { ok: true, kind: 'loopback', reason: 'loopback (development flag)' } : refuse('loopback endpoints need --allow-loopback (development only)');
  if (host.endsWith('.ts.net') && host.length > '.ts.net'.length) return { ok: true, kind: 'tailnet', reason: 'MagicDNS name' };
  return refuse('only Tailscale addresses or *.ts.net names are accepted');
}

// A dns.lookup replacement for http(s).request: refuses any resolved address outside the boundary.
function safeLookup({ allowLoopback = false } = {}) {
  return (hostname, options, cb) => {
    const done = typeof options === 'function' ? options : cb;
    const opts = typeof options === 'function' ? {} : (options || {});
    if (net.isIP(hostname)) {
      const k = classifyAddress(hostname);
      if (k === 'tailnet' || (allowLoopback && k === 'loopback')) return dns.lookup(hostname, opts, done);
      return done(Object.assign(new Error('endpoint address is outside the tailnet boundary'), { code: 'EBOUNDARY' }));
    }
    return dns.lookup(hostname, { ...opts, all: true }, (err, list) => {
      if (err) return done(err);
      const good = list.filter(x => { const k = classifyAddress(x.address); return k === 'tailnet' || (allowLoopback && k === 'loopback' && (hostname === 'localhost')); });
      if (!good.length || good.length !== list.length) return done(Object.assign(new Error('endpoint name resolves outside the tailnet boundary'), { code: 'EBOUNDARY' }));
      return opts.all ? done(null, good) : done(null, good[0].address, good[0].family);
    });
  };
}

module.exports = { check, safeLookup, classifyAddress };
