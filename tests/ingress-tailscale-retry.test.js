'use strict';
// The phone reaches Matrix through Tailscale Serve (Host <machine>.<tailnet>.ts.net). That name is
// trusted only once `tailscale status --json` answers. Detection used to run once: a single failure
// at startup (tailscaled still coming up, a timed-out call) refused the phone until the next restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createIngressGuard } = require('../server/lib/visual/ingress-guard');

const NAME = 'mac.tailnet-x.ts.net';
const status = JSON.stringify({ Self: { DNSName: `${NAME}.` } });

function fakeExecFile(results) {
  let calls = 0;
  const fn = (_cmd, _args, _opts, cb) => {
    const r = results[Math.min(calls, results.length - 1)];
    calls += 1;
    setImmediate(() => (r instanceof Error ? cb(r) : cb(null, r)));
    return { on() { return this; } };
  };
  fn.calls = () => calls;
  return fn;
}

const base = { env: {}, interfaces: () => ({}), hostname: () => 'mac', log: () => {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a failed first tailscale status is retried and the ts.net name becomes trusted', async () => {
  const execFile = fakeExecFile([new Error('tailscaled not running'), status]);
  const guard = createIngressGuard({ ...base, execFile, tailscaleRetryMs: 5 });
  assert.equal(guard.hostTrusted(NAME), false);
  await wait(60);
  assert.equal(execFile.calls(), 2);
  assert.equal(guard.hostTrusted(NAME), true);
  assert.equal(guard.originAllowed(`https://${NAME}`, NAME, true), true);
});

test('retries stop after the cap and leave the name untrusted', async () => {
  const execFile = fakeExecFile([new Error('down')]);
  const guard = createIngressGuard({ ...base, execFile, tailscaleRetryMs: 2, tailscaleMaxAttempts: 3 });
  await wait(80);
  assert.equal(execFile.calls(), 3);
  assert.equal(guard.hostTrusted(NAME), false);
});

test('a successful first answer is not repeated', async () => {
  const execFile = fakeExecFile([status]);
  const guard = createIngressGuard({ ...base, execFile, tailscaleRetryMs: 2 });
  await wait(40);
  assert.equal(execFile.calls(), 1);
  assert.equal(guard.hostTrusted(NAME), true);
});

test('when `tailscale` is not on PATH (Mac app install) the app-bundled CLI is used', async () => {
  const seen = [];
  const execFile = (cmd, _args, _opts, cb) => {
    seen.push(cmd);
    setImmediate(() => (cmd === 'tailscale' ? cb(Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' })) : cb(null, status)));
    return { on() { return this; } };
  };
  const guard = createIngressGuard({ ...base, execFile, tailscaleRetryMs: 5 });
  await wait(60);
  assert.deepEqual(seen.slice(0, 2), ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
  assert.equal(guard.hostTrusted(NAME), true);
});
