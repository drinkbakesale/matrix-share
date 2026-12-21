#!/usr/bin/env node
// matrix-browser-dispatch.js - the ONE Claude hook command installed (for SessionStart, PreToolUse
// and PostToolUse) by `matrix-visual-setup install-browser`.
//
// Unlike matrix-visual-dispatch.js (an observer that discards its stdout and always exits 0), this
// hook must be able to DENY, so its stdout is passed straight to Claude. It does nothing unless the
// tool is one of the configured Claude-in-Chrome tools (or SessionStart), the pane belongs to an
// explicitly mapped Matrix instance and browser integration was explicitly enabled for it. It never
// prints "allow", never rewrites tool input and exits 0 on every error (a broken hook must not
// block unrelated work); a gated create without usable state is denied by the gate itself.

const { handle } = require('./matrix-browser-handlers');

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return; }
  const out = await handle(input, process.env);
  if (out && out.stdout) process.stdout.write(`${out.stdout}\n`);
}

main().catch(err => {
  process.stderr.write(`matrix-browser: ${err && err.code ? err.code : 'hook error'}\n`);
}).finally(() => process.exit(0));
