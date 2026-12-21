// Pairing codes (server/lib/eink/auth.js): 10 minutes by default, or no expiry; always single use.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../server/lib/eink/store');
const { createAuth } = require('../server/lib/eink/auth');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eink-pair-'));
  let t = 1_000_000;
  const auth = createAuth({ store: createStore({ dir }), now: () => t });
  return { auth, later: (ms) => { t += ms; }, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const YEAR = 365 * 24 * 3600 * 1000;

test('a default code expires after 10 minutes', () => {
  const x = setup();
  const c = x.auth.issuePairCode('controller');
  x.later(10 * 60 * 1000);
  assert.deepEqual(x.auth.redeemPairCode(c.code, 'phone'), { error: 'pairing code expired' });
  x.done();
});

test('a --no-expiry code still works a year later, once, and gives a token that does not expire', () => {
  const x = setup();
  const c = x.auth.issuePairCode('controller', { noExpiry: true });
  assert.equal(c.expires_at, null);
  // Issuing other codes meanwhile must not sweep it away.
  x.later(YEAR);
  x.auth.issuePairCode('controller');
  const got = x.auth.redeemPairCode(c.code.toLowerCase(), 'phone');
  assert.equal(got.scope, 'controller');
  assert.deepEqual(x.auth.redeemPairCode(c.code, 'second phone'), { error: 'pairing code already used' });
  x.later(YEAR);
  assert.equal(x.auth.list().find((r) => r.id === got.id).expires_at, null, 'the paired token has no expiry');
  x.done();
});
