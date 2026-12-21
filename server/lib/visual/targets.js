'use strict';
// Preview upstream targets: exact numeric loopback literals only.
//
// A target is accepted only in the canonical form http://127.0.0.1:<port> or http://[::1]:<port>
// (an optional trailing "/" is tolerated). This is a string check that never resolves a name, so a
// DNS name (including "localhost") is refused before any lookup can happen and DNS rebinding has
// nothing to rebind. Alternative encodings (127.1, 0x7f.0.0.1, 2130706433, 127.000.000.001),
// userinfo, paths, queries, fragments, https, file and unix targets all fail the same pattern.
// Every other address (RFC 1918, link-local metadata, tailnet 100.64/10, public) is not loopback
// and is refused for the same reason.

const CANONICAL = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/;

function defaultExcludedPorts(env = process.env) {
  const ports = [parseInt(env.MATRIX_PORT, 10) || 7778, parseInt(env.MATRIX_EINK_TLS_PORT, 10) || 7779];
  return ports.filter(p => Number.isInteger(p) && p > 0);
}

// parseTarget(raw, { excludedPorts }) -> { ok: true, address, port, family, origin, hostHeader }
//                                      | { ok: false, reason }
function parseTarget(raw, { excludedPorts = [] } = {}) {
  if (typeof raw !== 'string' || raw.length > 64) return { ok: false, reason: 'target must be a short string' };
  const m = CANONICAL.exec(raw);
  if (!m) return { ok: false, reason: 'target must be exactly http://127.0.0.1:<port> or http://[::1]:<port>' };
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'target port is out of range' };
  if (excludedPorts.includes(port)) return { ok: false, reason: 'target is a Matrix control or gateway listener' };
  const v6 = m[1] === '[::1]';
  const address = v6 ? '::1' : '127.0.0.1';
  const hostHeader = `${m[1]}:${port}`;
  return { ok: true, address, port, family: v6 ? 6 : 4, origin: `http://${hostHeader}`, hostHeader };
}

module.exports = { parseTarget, defaultExcludedPorts };
