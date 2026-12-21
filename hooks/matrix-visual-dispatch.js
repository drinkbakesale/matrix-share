#!/usr/bin/env node
// matrix-visual-dispatch.js - the ONE Claude PostToolUse hook installed by scripts/matrix-visual-setup.
//
// It maps the tmux server this pane runs in to exactly one explicitly configured Matrix instance
// (a mapping file, MATRIX_VISUAL_DISPATCH_CONFIG or $HOME/.config/matrix-visual/dispatch.json) and
// runs hooks/matrix-visual-evidence.js with that instance's home, port and socket. An unmapped or
// ambiguous socket drops the event: it never broadcasts and never falls back to a default instance.
// It prints nothing and always exits 0, so it can never block or alter a Claude tool call.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const EVIDENCE = path.join(__dirname, 'matrix-visual-evidence.js');

function real(p) { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } }

function configPath() {
  return process.env.MATRIX_VISUAL_DISPATCH_CONFIG || path.join(os.homedir(), '.config', 'matrix-visual', 'dispatch.json');
}

function mappedInstance(socketPath) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return null; }
  const list = doc && Array.isArray(doc.instances) ? doc.instances : [];
  const want = real(socketPath);
  const hits = list.filter(i => i && typeof i.socket === 'string' && typeof i.home === 'string' && Number.isInteger(i.port) && real(i.socket) === want);
  return hits.length === 1 ? hits[0] : null;
}

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const input = Buffer.concat(chunks);
  const tmux = (process.env.TMUX || '').split(',')[0];
  if (!tmux || !process.env.TMUX_PANE) return;
  const inst = mappedInstance(tmux);
  if (!inst) return;
  await new Promise(resolve => {
    const child = spawn(process.execPath, [EVIDENCE], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...process.env, MATRIX_HOME: inst.home, MATRIX_PORT: String(inst.port), MATRIX_VISUAL_TMUX_SOCKET: inst.socket },
    });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 9000);
    child.on('exit', () => { clearTimeout(timer); resolve(); });
    child.on('error', () => { clearTimeout(timer); resolve(); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

main().catch(() => {}).finally(() => process.exit(0));
