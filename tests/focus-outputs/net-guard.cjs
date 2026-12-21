'use strict';
// Offline enforcement for the acceptance suite. Preloaded (NODE_OPTIONS=--require) into the acceptance
// process itself and, through the inherited environment, into every Node child it starts (the real helper,
// the installed hook commands, the setup script). It does not just record: a connection to any
// non-loopback destination is REFUSED before a socket is opened (the socket errors with ECONNREFUSED) and
// the attempt is appended to $FO_NET_LOG, which the runner reads after every case and fails on.
//
// Every public connect overload funnels into net.Socket.prototype.connect (net.connect, net.createConnection,
// http/https agents, tls.connect), so that is the one choke point. It is entered as:
//   connect(options[, cb])      connect(port[, host][, cb])      connect(path[, cb])
//   connect([options, cb])      (the normalized-args array net and tls pass internally)
const net = require('net');
const fs = require('fs');

const LOOPBACK = /^(127(\.\d{1,3}){3}|::1|\[::1\]|localhost|0\.0\.0\.0|::|(::ffff:)?127(\.\d{1,3}){3}|.*\.localhost)$/i;

function destination(args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0]; // normalized args: [options, cb]
  if (a && typeof a === 'object') {
    if (typeof a.path === 'string' && a.port === undefined && a.host === undefined) return null; // unix socket / pipe
    return { host: a.host === undefined || a.host === null ? 'localhost' : String(a.host), port: a.port };
  }
  if (typeof a === 'number' || (typeof a === 'string' && /^\d+$/.test(a))) {
    return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(a) };
  }
  return null; // string path (IPC)
}

function record(d) {
  const line = `${d.host}:${d.port}\n`;
  if (process.env.FO_NET_LOG) { try { fs.appendFileSync(process.env.FO_NET_LOG, line); } catch { /* best effort */ } }
}

const orig = net.Socket.prototype.connect;
function guarded(...args) {
  const d = destination(args);
  if (d && !LOOPBACK.test(d.host)) {
    record(d);
    const err = Object.assign(new Error(`acceptance net guard: refused non-loopback connection to ${d.host}:${d.port}`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return orig.apply(this, args);
}
guarded.__foGuard = true;
if (!net.Socket.prototype.connect.__foGuard) net.Socket.prototype.connect = guarded;

module.exports = { LOOPBACK, destination, isInstalled: () => net.Socket.prototype.connect.__foGuard === true };
