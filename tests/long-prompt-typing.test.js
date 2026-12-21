'use strict';
// tmux refuses one command over ~16 KB ("command too long"); a prompt typed as one
// `send-keys -H` of more than ~3,270 bytes was dropped whole (live log, 2026-10-22: 12.6 KB).
// Long text must be typed as several bounded writes, in order, never splitting a character,
// with the return still last and on its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { typeInto, ENTER_GAP_MS } = require('../server/lib/pane-stream');
const { typeParts, MAX_KEYS_BYTES, sendText } = require('../server/lib/type-parts');

const bytesOf = args => Buffer.from(args.slice(args.indexOf('-H') + 1).map(h => parseInt(h, 16)));

function recorder() {
  const writes = [];
  return {
    writes,
    run: async args => {
      if (args[0] === 'display-message') return '0\n';
      writes.push(bytesOf(args));
      return '';
    },
    wait: async () => {},
  };
}

// 12.6 KB with multi-byte characters (é = 2 bytes, — = 3, 🙂 = 4) spread across chunk edges.
const LONG = Array.from({ length: 700 }, (_, i) => `line ${i} é — 🙂 x\n`).join('');

test('a long message is typed as bounded writes that reassemble exactly, then the return', async () => {
  assert.ok(Buffer.byteLength(LONG) > 12000);
  const r = recorder();
  await typeInto('@4', LONG + '\r', r);
  const last = r.writes.pop();
  assert.equal(last.toString(), '\r');
  assert.ok(r.writes.length > 1, 'split into several writes');
  for (const w of r.writes) {
    assert.ok(w.length <= MAX_KEYS_BYTES, `write of ${w.length} bytes`);
    assert.equal(Buffer.from(w.toString()).equals(w), true, 'no write splits a character');
  }
  assert.equal(Buffer.concat(r.writes).toString(), LONG);
});

test('long text in a message with attachments is also bounded', async () => {
  const r = recorder();
  await typeParts('@4', [{ text: LONG }], { run: r.run, wait: r.wait });
  r.writes.pop();
  assert.ok(r.writes.every(w => w.length <= MAX_KEYS_BYTES));
  assert.equal(Buffer.concat(r.writes).toString(), LONG);
});

test('a short message is still one write plus the return', async () => {
  const r = recorder();
  await typeInto('@4', 'hello\r', r);
  assert.deepEqual(r.writes.map(String), ['hello', '\r']);
  assert.ok(ENTER_GAP_MS > 0);
});

// Real tmux, on a private server socket: the bytes that reach the pane are exactly the text.
test('real tmux receives a 12 KB prompt byte-exact', { skip: !hasTmux() && 'tmux not installed' }, async () => {
  const sock = `matrix-long-${process.pid}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-long-'));
  const out = path.join(dir, 'out');
  const t = (...a) => execFileSync('tmux', ['-L', sock, ...a], { encoding: 'utf8' });
  // The pane runs a raw-mode reader so the terminal driver neither echoes nor edits the bytes.
  const reader = `stty raw -echo; exec head -c ${Buffer.byteLength(LONG)} > ${out}`;
  t('new-session', '-d', '-s', 's', '-x', '200', '-y', '50', reader);
  try {
    const run = async args => t(...args);
    await sendText('s', LONG, run);
    for (let i = 0; i < 100 && !(fs.existsSync(out) && fs.statSync(out).size >= Buffer.byteLength(LONG)); i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(fs.readFileSync(out, 'utf8'), LONG);
  } finally {
    try { t('kill-server'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function hasTmux() {
  try { execFileSync('tmux', ['-V']); return true; } catch { return false; }
}
