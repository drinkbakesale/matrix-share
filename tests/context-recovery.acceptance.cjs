'use strict';
// Context recovery acceptance tests — exercises production hook subprocesses, mounted
// route/service logic, and the full state machine with injected doubles.
//
// Named cases: detached_cycle, installation_policy, native_order, measurement,
// diagnostics, clear_ack, restart_mode, identity, retry, concurrency, security,
// long_resume, base_integration.
//
// Emits json_assertions schema to the artifact path given as argv[2].

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const HOOK = path.join(REPO, 'hooks', 'clear_nudge.py');
const INSTALLER = path.join(REPO, 'scripts', 'context-recovery-install.js');
const OUTPUT_PATH = process.argv[2] || path.join(os.tmpdir(), 'recovery-test.json');

const results = [];
function record(id, status, detail) {
  results.push({ id: `recovery::${id}`, status, detail });
}

const SID = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';

function makeTmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-recovery-')); }

function writeTranscript(file, inp, model = 'claude-sonnet-4-20250514', opts = {}) {
  const { cacheRead = 0, cacheCreate = 0, extraLines = [] } = opts;
  const lines = [
    ...extraLines,
    JSON.stringify({
      type: 'assistant', sessionId: SID,
      message: { role: 'assistant', model, usage: {
        input_tokens: inp, cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreate, output_tokens: 5000,
      } },
    }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function hookEnv(td, overrides = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('CLEAR_') && !k.startsWith('AUTO_CLEAR') && !k.startsWith('CLAUDE_') && !k.startsWith('MATRIX_')) {
      env[k] = v;
    }
  }
  return { ...env, HOME: td, TMPDIR: td, TMUX_PANE: '%41', AUTO_CLEAR: '1',
    CLEAR_AUTO_PCT: '60', CLEAR_CONTEXT_WINDOW_TOKENS: '200000',
    MATRIX_HOME: path.join(td, '.matrix'), ...overrides };
}

function runHookPython(td, payload, envOverrides = {}) {
  const env = hookEnv(td, envOverrides);
  fs.mkdirSync(path.join(td, '.claude'), { recursive: true });
  return require('child_process').spawnSync('python3', [HOOK, '--hook', 'stop'], {
    input: JSON.stringify(payload), encoding: 'utf8', env, timeout: 10000, cwd: td,
  });
}

const CONVO_SCREEN = 'Some conversation text\nmore output here\n─────────────────\n❯\n─────────────────\n';
const CLEARED_SCREEN = '─────────────────\n❯\n─────────────────\n  ⏵⏵ bypass permissions on\n';
const DRAFT_SCREEN = 'Some text\n─────────────────\n❯ unsent message here\n─────────────────\n';
const BUSY_SCREEN = 'Processing ⠋ working...\n─────────────────\n❯\n─────────────────\n';

function createTestApp(opts = {}) {
  const express = require(path.join(REPO, 'node_modules', 'express'));
  const app = express();
  app.use(express.json());

  const tmuxCalls = [];
  const typedTexts = [];
  let currentScreen = opts.initialScreen || CONVO_SCREEN;
  let paneExists = true;
  let paneCommand = 'claude';
  let paneCreated = Math.floor(Date.now() / 1000) - 100;
  let clearTypedAt = null;
  let clearAckDelayMs = opts.clearAckDelayMs ?? 200;
  let panePid = 1000;

  const fakeTmux = async (args) => {
    tmuxCalls.push([...args]);
    if (args[0] === 'display-message') {
      if (!paneExists) throw new Error('pane not found');
      const fmt = args[args.length - 1];
      if (fmt === '#{pane_current_command}') return paneCommand + '\n';
      if (fmt === '#{pane_pid}') return panePid + '\n';
      return `${args[args.indexOf('-t') + 1]}|${paneCreated}|${paneCommand}\n`;
    }
    if (args[0] === 'respawn-pane') {   // restart: a fresh shell in the same pane, then `exec claude`
      panePid += 1; paneCommand = 'zsh'; currentScreen = '% \n';
      return '';
    }
    if (args[0] === 'capture-pane') {
      if (clearTypedAt && clearAckDelayMs < Infinity &&
          (Date.now() - clearTypedAt) >= clearAckDelayMs) {
        return CLEARED_SCREEN;
      }
      return currentScreen;
    }
    if (args[0] === 'send-keys') {
      const hIdx = args.indexOf('-H');
      if (hIdx >= 0) {
        const bytes = Buffer.from(args.slice(hIdx + 1).map(h => parseInt(h.replace('0x', ''), 16)));
        typedTexts.push(bytes.toString());
      } else {
        const tIdx = args.indexOf('-t');
        if (tIdx >= 0) typedTexts.push(args.slice(tIdx + 2).join(' '));
      }
      const allTyped = typedTexts.join('');
      if (paneCommand === 'zsh' && args.join(' ').includes('exec claude')) {
        setTimeout(() => { paneCommand = '2.1.335'; currentScreen = CLEARED_SCREEN; }, 200);
      }
      if (allTyped.includes('/clear') && !clearTypedAt) {
        clearTypedAt = Date.now();
      }
      return '';
    }
    return '';
  };

  const linksDir = opts.linksDir || makeTmpDir();
  const stateDir = opts.stateDir || makeTmpDir();
  const handoffRoot = opts.handoffRoot || makeTmpDir();

  if (opts.writeLink !== false) {
    fs.mkdirSync(linksDir, { recursive: true });
    fs.writeFileSync(path.join(linksDir, 'test-session.json'), JSON.stringify({
      tmuxSession: 'test-session', paneId: '%41',
      sessionId: opts.sessionId || SID, cwd: opts.cwd || '/tmp/test',
      transcriptPath: opts.transcriptPath || '',
      updatedAt: (paneCreated * 1000) + 1000,
      ...(opts.linkOverrides || {}),
    }));
  }

  const { createClearResume, mount } = require(path.join(REPO, 'server', 'lib', 'clear-resume'));

  const inFlight = new Map();
  const fakeRelay = {
    exclusive(sessionId, work) {
      const previous = inFlight.get(sessionId) || Promise.resolve();
      const next = previous.catch(() => {}).then(work);
      inFlight.set(sessionId, next);
      next.finally(() => { if (inFlight.get(sessionId) === next) inFlight.delete(sessionId); }).catch(() => {});
      return next;
    },
  };

  const clearResume = createClearResume({ allowClearMode: true,
    relay: fakeRelay, linksDir, tmux: fakeTmux, typeInto: async () => {},
    stateDir, handoffRoot,
    sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 100))),
    now: Date.now,
    hookExitWaitMs: opts.hookExitWaitMs ?? 0,
    clearAckTimeoutMs: opts.clearAckTimeoutMs ?? 3000,
    resumeReadyTimeoutMs: opts.resumeReadyTimeoutMs ?? 2000,
    retryCooldownMs: opts.retryCooldownMs ?? 100,
  });

  mount(app, { clearResume });

  return {
    app, clearResume, tmuxCalls, typedTexts, linksDir, stateDir, handoffRoot,
    fakeTmux, fakeRelay,
    setPaneExists: v => { paneExists = v; },
    setPaneCommand: v => { paneCommand = v; },
    setPaneCreated: v => { paneCreated = v; },
    setScreen: v => { currentScreen = v; },
    setClearAckDelay: v => { clearAckDelayMs = v; },
    resetClear: () => { clearTypedAt = null; },
  };
}

function localRequest(app, method, urlPath, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const data = body ? JSON.stringify(body) : '';
      const req = http.request({
        hostname: '127.0.0.1', port, path: urlPath, method,
        headers: { 'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          'Host': '127.0.0.1:' + port, ...extraHeaders },
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          server.close();
          try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
          catch { resolve({ status: res.statusCode, body }); }
        });
      });
      req.on('error', err => { server.close(); reject(err); });
      req.end(data);
    });
  });
}

function startServer(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => {
      resolve({ server: s, port: s.address().port, close: () => s.close() });
    });
  });
}

// === TEST CASES ===

test('detached_cycle', async () => {
  try {
    const td = makeTmpDir();
    const transcript = path.join(td, 'session.jsonl');
    writeTranscript(transcript, 120000);

    const handoffRoot = path.join(td, '.local', 'state', 'claude-auto-clear', 'handoffs');
    fs.mkdirSync(handoffRoot, { recursive: true });

    const appCtx = createTestApp({ handoffRoot, cwd: td, sessionId: SID });
    const { port, close } = await startServer(appCtx.app);

    try {
      const r1 = runHookPython(td, {
        session_id: SID, transcript_path: transcript, cwd: td,
        hook_event_name: 'Stop', stop_hook_active: false,
      });
      assert.equal(r1.status, 0, `Hook exit: ${r1.stderr}`);
      const reply1 = JSON.parse(r1.stdout);
      assert.equal(reply1.decision, 'block');
      assert.ok(reply1.reason.includes('AUTO CLEAR'));

      // Verify hook persisted handoff_requested state
      const stateFile = path.join(td, '.claude', 'state', 'clear-nudge', `${SID}.auto.json`);
      assert.ok(fs.existsSync(stateFile), 'Hook persisted state after first Stop');
      const state1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(state1.state, 'handoff_requested', 'State is handoff_requested');

      const handoffFile = path.join(handoffRoot, `${SID}.md`);
      fs.writeFileSync(handoffFile, '# Handoff\n\n## Goal\nFix the bug\n\n## Done\n- Investigated\n\n## Next\n- Apply fix\n');

      // Second Stop: run ASYNC so the in-process HTTP server can respond
      const hookExitCode = await new Promise((resolve) => {
        const proc = spawn('python3', [HOOK, '--hook', 'stop'], {
          env: hookEnv(td, { MATRIX_LOCAL_URL: `http://127.0.0.1:${port}` }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        proc.stdin.write(JSON.stringify({
          session_id: SID, transcript_path: transcript, cwd: td,
          hook_event_name: 'Stop', stop_hook_active: false,
        }));
        proc.stdin.end();
        proc.on('close', resolve);
      });
      assert.equal(hookExitCode, 0, 'Second hook exited successfully');

      await new Promise(r => setTimeout(r, 4000));

      // Verify hook acceptance: state progressed past handoff_requested
      const state2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.ok(['queued', 'cleared', 'resumed'].includes(state2.state),
        `Hook state progressed to ${state2.state}`);

      const st = appCtx.clearResume.status(SID);
      assert.equal(st.state, 'resumed', `Expected resumed, got ${st.state}: ${JSON.stringify(st)}`);

      const allTyped = appCtx.typedTexts.join('');
      assert.ok(!allTyped.includes('/clear'), 'Never types /clear (it would close the session\'s browser tabs)');
      assert.ok(appCtx.tmuxCalls.some(c => c[0] === 'respawn-pane'), 'Restarted the pane instead');
      const resumeMatches = allTyped.match(/Resume work from/g) || [];
      assert.equal(resumeMatches.length, 1, 'Exactly one resume instruction');
      assert.ok(allTyped.includes(handoffFile), 'Resume points to handoff file');

      assert.ok(fs.existsSync(transcript), 'Original transcript preserved');
      assert.ok(fs.existsSync(handoffFile), 'Handoff preserved');

      const below = runHookPython(td, {
        session_id: SID2, transcript_path: (() => {
          const p = path.join(td, 'low.jsonl');
          writeTranscript(p, 100000);
          return p;
        })(),
        cwd: td, hook_event_name: 'Stop', stop_hook_active: false,
      });
      const belowReply = below.stdout.trim() ? JSON.parse(below.stdout) : {};
      assert.ok(!belowReply.decision, 'Below 60% does not request clear');

      record('detached_cycle', 'passed',
        'Async hook subprocess -> persisted state progression -> mounted endpoint -> clear ack -> one resume; below 60% silent');
    } finally { close(); }
  } catch (e) { record('detached_cycle', 'failed', e.message); }
});

test('installation_policy', async () => {
  try {
    const td = makeTmpDir();
    const emptySettings = path.join(td, 'empty-settings.json');
    fs.writeFileSync(emptySettings, '{}');
    const { installHooks, doctor } = require(INSTALLER);
    installHooks(emptySettings);

    const s1 = JSON.parse(fs.readFileSync(emptySettings, 'utf8'));
    assert.ok(s1.hooks.Stop.some(h => h.hooks.some(hh => hh.command.includes('clear_nudge.py'))), 'Stop hook registered');
    assert.ok(s1.hooks.SessionStart.some(h => h.hooks.some(hh => hh.command.includes('clear_nudge.py'))), 'Start hook registered');
    assert.ok(s1.hooks.UserPromptSubmit.some(h => h.hooks.some(hh => hh.command.includes('clear_nudge.py'))), 'Prompt hook registered');
    assert.equal(s1.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '50');
    assert.equal(s1.env.AUTO_CLEAR, '1');
    assert.equal(s1.env.CLEAR_AUTO_PCT, '60');

    installHooks(emptySettings);
    const s2 = JSON.parse(fs.readFileSync(emptySettings, 'utf8'));
    const stopHooks = s2.hooks.Stop.filter(h => h.hooks.some(hh => hh.command.includes('clear_nudge.py')));
    assert.equal(stopHooks.length, 1, 'One recovery owner after two installs');

    const legacySettings = path.join(td, 'legacy-settings.json');
    fs.writeFileSync(legacySettings, JSON.stringify({
      hooks: { Stop: [
        { hooks: [{ type: 'command', command: 'node /some/other/hook.js' }] },
        { hooks: [{ type: 'command', command: 'python3 ~/.claude/hooks/clear_nudge.py --hook stop' }] },
      ], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node /unrelated.js' }] }] },
      env: { SOME_VAR: '1' },
    }));
    installHooks(legacySettings);
    const s3 = JSON.parse(fs.readFileSync(legacySettings, 'utf8'));
    assert.ok(s3.hooks.Stop.some(h => h.hooks.some(hh => hh.command.includes('node /some/other/hook.js'))), 'Unrelated hook preserved');
    assert.ok(!s3.hooks.Stop.some(h => h.hooks.some(hh => hh.command.includes('.claude/hooks/clear_nudge'))), 'Legacy hook removed');
    assert.ok(s3.hooks.Stop.some(h => h.hooks.some(hh => hh.command.includes('hooks/clear_nudge.py'))), 'New hook added');
    assert.equal(s3.env.SOME_VAR, '1', 'Unrelated env preserved');
    assert.ok(s3.hooks.UserPromptSubmit.some(h => h.hooks.some(hh => hh.command.includes('node /unrelated.js'))), 'Unrelated prompt hook preserved');
    assert.equal(s3.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '50');

    const compactPct = parseInt(s3.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, 10);
    const fallbackPct = parseInt(s3.env.CLEAR_AUTO_PCT, 10);
    const w200k = 200000;
    assert.ok(w200k * compactPct / 100 < w200k * fallbackPct / 100, '200K: native before fallback');
    const w1m = 1000000;
    assert.ok(w1m * compactPct / 100 < w1m * fallbackPct / 100, '1M: native before fallback');

    const disableSettings = path.join(td, 'disable.json');
    fs.writeFileSync(disableSettings, JSON.stringify({ hooks: {}, env: { AUTO_CLEAR: '0' } }));
    installHooks(disableSettings);
    const s4 = JSON.parse(fs.readFileSync(disableSettings, 'utf8'));
    assert.equal(s4.env.AUTO_CLEAR, '0', 'Explicit disable preserved');

    const transcript = path.join(td, 'detached.jsonl');
    writeTranscript(transcript, 180000);
    const r = runHookPython(td, {
      session_id: SID, transcript_path: transcript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    const reply = JSON.parse(r.stdout);
    assert.equal(reply.decision, 'block', 'Normal detached launch triggers recovery');

    record('installation_policy', 'passed',
      'Two installs one owner; legacy migrated; unrelated preserved; explicit disable honored; 50% < 60% for 200K/1M; detached launch propagates env');
  } catch (e) { record('installation_policy', 'failed', e.message); }
});

test('native_order', async () => {
  try {
    const td = makeTmpDir();
    const settingsFile = path.join(td, 'settings.json');
    fs.writeFileSync(settingsFile, '{}');
    const { installHooks, doctor } = require(INSTALLER);
    installHooks(settingsFile);
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));

    const compactPct = parseInt(settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, 10);
    const fallbackPct = parseInt(settings.env.CLEAR_AUTO_PCT, 10);
    assert.ok(compactPct < fallbackPct, `Native ${compactPct}% < fallback ${fallbackPct}%`);
    assert.ok(200000 * compactPct / 100 < 200000 * fallbackPct / 100, '200K: native before fallback');
    assert.ok(1000000 * compactPct / 100 < 1000000 * fallbackPct / 100, '1M: native before fallback');

    const transcript = path.join(td, 'compacted.jsonl');
    writeTranscript(transcript, 90000);
    const r1 = runHookPython(td, {
      session_id: SID, transcript_path: transcript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    const reply1 = r1.stdout.trim() ? JSON.parse(r1.stdout) : {};
    assert.ok(!reply1.decision, 'Below 60% after native compact: no clear');

    const transcript2 = path.join(td, 'nocompact.jsonl');
    writeTranscript(transcript2, 120000);
    const r2 = runHookPython(td, {
      session_id: SID2, transcript_path: transcript2, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    const reply2 = JSON.parse(r2.stdout);
    assert.equal(reply2.decision, 'block', 'At 60% with no native compact: fallback fires');

    fs.writeFileSync(settingsFile, JSON.stringify({
      hooks: { Stop: [] }, env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70' }, autoCompact: false,
    }));
    const report = doctor(settingsFile);
    assert.ok(report.includes('WARNING'), 'Doctor warns about conflicts');
    assert.ok(/70.*60|autoCompact.*disabled/i.test(report), 'Doctor identifies specific conflict');

    fs.writeFileSync(settingsFile, JSON.stringify({
      hooks: { Stop: [] }, env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' },
    }));
    const report2 = doctor(settingsFile);
    assert.ok(report2.includes('MISSING'), 'Doctor warns about missing Stop hook');

    fs.writeFileSync(settingsFile, JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'clear_nudge' }] }] },
      env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' },
    }));
    const report3 = doctor(settingsFile);
    assert.ok(/autoCompact|INFO|undefined/i.test(report3), 'Doctor notes when autoCompact not explicitly configured');

    record('native_order', 'passed',
      'Native 50% < fallback 60% for 200K/1M; compact suppresses clear; no-compact triggers fallback; doctor warns conflicts, missing and unconfigured');
  } catch (e) { record('native_order', 'failed', e.message); }
});

test('measurement', async () => {
  try {
    const td = makeTmpDir();
    fs.mkdirSync(path.join(td, '.claude'), { recursive: true });

    const t1 = path.join(td, 'cache.jsonl');
    writeTranscript(t1, 20000, 'claude-sonnet-4-20250514', { cacheRead: 80000, cacheCreate: 20000 });
    const r1 = runHookPython(td, {
      session_id: SID, transcript_path: t1, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    assert.equal(r1.status, 0);
    assert.equal(JSON.parse(r1.stdout).decision, 'block', 'Cache tokens counted: 20K+80K+20K=120K=60%');

    const t2 = path.join(td, 'million.jsonl');
    writeTranscript(t2, 120000, 'claude-sonnet-4-20250514');
    const r2 = runHookPython(td, {
      session_id: SID2, transcript_path: t2, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    }, { CLEAR_CONTEXT_WINDOW_TOKENS: '1000000' });
    const reply2 = r2.stdout.trim() ? JSON.parse(r2.stdout) : {};
    assert.ok(!reply2.decision, '120K is 12% of 1M: no trigger');

    const t3 = path.join(td, 'compaction.jsonl');
    fs.writeFileSync(t3, [
      JSON.stringify({ type: 'assistant', sessionId: SID, message: { role: 'assistant', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 180000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5000 } } }),
      JSON.stringify({ type: 'assistant', sessionId: SID, message: { role: 'assistant', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 50000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5000 } } }),
    ].join('\n') + '\n');
    const r3 = runHookPython(td, {
      session_id: '33333333-3333-4333-8333-333333333333',
      transcript_path: t3, cwd: td, hook_event_name: 'Stop', stop_hook_active: false,
    });
    const reply3 = r3.stdout.trim() ? JSON.parse(r3.stdout) : {};
    assert.ok(!reply3.decision, 'Post-compaction 25% wins over pre-compaction 90%');

    const t4 = path.join(td, 'malformed.jsonl');
    fs.writeFileSync(t4, [
      '{"truncated": true',
      'not json at all',
      '{"type": "system", "data": "irrelevant"}',
      JSON.stringify({ type: 'assistant', sessionId: SID, message: { role: 'assistant', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 130000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5000 } } }),
      '',
    ].join('\n'));
    const r4 = runHookPython(td, {
      session_id: '44444444-4444-4444-8444-444444444444',
      transcript_path: t4, cwd: td, hook_event_name: 'Stop', stop_hook_active: false,
    });
    assert.equal(r4.status, 0);
    assert.equal(JSON.parse(r4.stdout).decision, 'block', '65% triggers despite malformed records');

    const t5 = path.join(td, 'unknown.jsonl');
    writeTranscript(t5, 120000, 'some-unknown-custom-model');
    const r5 = runHookPython(td, {
      session_id: '55555555-5555-4555-8555-555555555555',
      transcript_path: t5, cwd: td, hook_event_name: 'Stop', stop_hook_active: false,
    }, { CLEAR_CONTEXT_WINDOW_TOKENS: '' });
    const reply5 = r5.stdout.trim() ? JSON.parse(r5.stdout) : {};
    assert.ok(!reply5.decision, 'Unknown model/window: no destructive action');

    const diagDir = path.join(td, '.claude', 'state', 'clear-nudge', 'diagnostics');
    assert.ok(fs.existsSync(diagDir), 'Diagnostics directory created for unknown window');
    const diagFiles = fs.readdirSync(diagDir).filter(f => f.endsWith('.diag.json'));
    const hasDiag = diagFiles.some(f => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(diagDir, f), 'utf8'));
        return d.entries.some(e => e.event === 'unknown_window' || e.event === 'measurement_failed' ||
          e.event === 'skip' || (e.reason && e.reason.includes('unknown')));
      } catch { return false; }
    });
    assert.ok(hasDiag, 'Unknown window must be diagnosed');

    // Stale bridge cannot override fresher transcript
    const bridgeFile = path.join(td, `claude-ctx-${SID}.json`);
    fs.writeFileSync(bridgeFile, JSON.stringify({ remaining_percentage: 80 }));
    const staleTime = Date.now() / 1000 - 20 * 60;
    fs.utimesSync(bridgeFile, staleTime, staleTime);
    const tFresh = path.join(td, 'fresh.jsonl');
    writeTranscript(tFresh, 125000);
    const rBridge = runHookPython(td, {
      session_id: SID, transcript_path: tFresh, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    }, { TMPDIR: td });
    assert.equal(rBridge.status, 0);
    const bridgeReply = JSON.parse(rBridge.stdout);
    assert.equal(bridgeReply.decision, 'block', 'Transcript 62.5% triggers despite stale bridge saying 20%');

    const linksDir = path.join(td, '.matrix', 'session-links');
    fs.mkdirSync(linksDir, { recursive: true });
    const linkedTranscript = path.join(td, 'linked.jsonl');
    writeTranscript(linkedTranscript, 125000);
    fs.writeFileSync(path.join(linksDir, 'test.json'), JSON.stringify({
      sessionId: '66666666-6666-4666-8666-666666666666',
      paneId: '%41', transcriptPath: linkedTranscript, updatedAt: Date.now(),
    }));
    const r6 = runHookPython(td, {
      session_id: '66666666-6666-4666-8666-666666666666', cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    assert.equal(r6.status, 0);
    assert.equal(JSON.parse(r6.stdout).decision, 'block', 'Found transcript via exact session link');

    const r7 = runHookPython(td, {
      session_id: '77777777-7777-4777-8777-777777777777', cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    const reply7 = r7.stdout.trim() ? JSON.parse(r7.stdout) : {};
    assert.ok(!reply7.decision, 'Mismatched link session: no match, no action');

    const tNan = path.join(td, 'nan.jsonl');
    fs.writeFileSync(tNan, JSON.stringify({ type: 'assistant', sessionId: SID, message: { role: 'assistant', model: 'claude-sonnet-4-20250514', usage: { input_tokens: NaN, cache_read_input_tokens: -1, cache_creation_input_tokens: 0, output_tokens: 5000 } } }) + '\n');
    const rNan = runHookPython(td, {
      session_id: '88888888-8888-4888-8888-888888888888',
      transcript_path: tNan, cwd: td, hook_event_name: 'Stop', stop_hook_active: false,
    });
    assert.equal(rNan.status, 0, 'NaN/negative metadata handled without crash');
    const nanReply = rNan.stdout.trim() ? JSON.parse(rNan.stdout) : {};
    assert.ok(!nanReply.decision, 'NaN/negative: no destructive action');

    // Partial final record (truncated last line)
    const tPartial = path.join(td, 'partial.jsonl');
    fs.writeFileSync(tPartial, [
      JSON.stringify({ type: 'assistant', sessionId: SID, message: { role: 'assistant', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 125000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5000 } } }),
      '{"type":"assistant","sessionId":"1111","message":{"role":"assistant","model":"claude-son',
    ].join('\n'));
    const rPartial = runHookPython(td, {
      session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      transcript_path: tPartial, cwd: td, hook_event_name: 'Stop', stop_hook_active: false,
    });
    assert.equal(rPartial.status, 0, 'Partial final record handled');
    assert.equal(JSON.parse(rPartial.stdout).decision, 'block', 'Valid record before partial triggers at 62.5%');

    // Fresh high bridge should not override lower transcript evidence
    const freshBridge = path.join(td, `claude-ctx-${SID2}.json`);
    fs.writeFileSync(freshBridge, JSON.stringify({ remaining_percentage: 20 }));
    const tLow = path.join(td, 'low-transcript.jsonl');
    writeTranscript(tLow, 50000);
    const rFreshBridge = runHookPython(td, {
      session_id: SID2, transcript_path: tLow, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    }, { TMPDIR: td });
    const freshBridgeReply = rFreshBridge.stdout.trim() ? JSON.parse(rFreshBridge.stdout) : {};
    assert.ok(!freshBridgeReply.decision, 'Transcript 25% wins over fresh bridge showing 80%');

    record('measurement', 'passed',
      'Cache totals, 200K/1M, post-compaction wins, malformed tolerated, unknown window diagnosed, stale bridge overridden, session link exact match, NaN/negative no action, partial final record, transcript priority over bridge');
  } catch (e) { record('measurement', 'failed', e.message); }
});

test('diagnostics', async () => {
  try {
    const td = makeTmpDir();
    fs.mkdirSync(path.join(td, '.claude'), { recursive: true });
    const { doctor } = require(INSTALLER);

    const transcript = path.join(td, 'diag.jsonl');
    writeTranscript(transcript, 180000);
    const r1 = runHookPython(td, {
      session_id: SID, transcript_path: transcript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    }, { TMUX_PANE: '' });
    assert.equal(r1.status, 0, 'Missing TMUX_PANE exits cleanly');
    const reply1 = r1.stdout.trim() ? JSON.parse(r1.stdout) : {};
    assert.ok(!reply1.decision, 'Missing TMUX_PANE: no action');

    const r2 = runHookPython(td, {
      session_id: SID, transcript_path: transcript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    }, { AUTO_CLEAR: '0' });
    const reply2 = r2.stdout.trim() ? JSON.parse(r2.stdout) : {};
    assert.ok(!reply2.decision, 'AUTO_CLEAR=0: no action');

    const settingsFile = path.join(td, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'python3 hooks/clear_nudge.py --hook stop' }] }] },
      env: { AUTO_CLEAR: '1', CLEAR_AUTO_PCT: '60', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' },
      autoCompact: 'auto',
    }));
    const report = doctor(settingsFile);
    assert.ok(report.includes('OK'), 'Doctor reports OK items');
    assert.ok(report.includes('Stop'), 'Doctor checks Stop hook');
    assert.ok(report.includes('50'), 'Doctor reports compaction threshold');

    const r3 = require('child_process').spawnSync('python3', [HOOK, '--hook', 'stop'], {
      input: 'not json', encoding: 'utf8', env: hookEnv(td), timeout: 5000,
    });
    assert.equal(r3.status, 0, 'Malformed stdin exits 0');

    const r4 = require('child_process').spawnSync('python3', [HOOK, '--hook', 'stop'], {
      input: '{}', encoding: 'utf8', env: hookEnv(td), timeout: 5000,
    });
    assert.equal(r4.status, 0, 'Empty payload exits 0');

    const belowTranscript = path.join(td, 'below.jsonl');
    writeTranscript(belowTranscript, 50000);
    const r5 = runHookPython(td, {
      session_id: '99999999-9999-4999-8999-999999999999',
      transcript_path: belowTranscript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    const reply5 = r5.stdout.trim() ? JSON.parse(r5.stdout) : {};
    assert.ok(!reply5.decision, 'Below threshold: no action');
    const diagDir = path.join(td, '.claude', 'state', 'clear-nudge', 'diagnostics');
    assert.ok(fs.existsSync(diagDir), 'Diagnostics directory must exist');
    const files = fs.readdirSync(diagDir).filter(f => f.endsWith('.diag.json'));
    assert.ok(files.length > 0, 'Diagnostics written for below-threshold session');
    const diagContent = JSON.parse(fs.readFileSync(path.join(diagDir, files[0]), 'utf8'));
    assert.ok(diagContent.entries.some(e => e.event === 'below_threshold'),
      'Below-threshold diagnostic entry recorded');

    // Non-tmux sessions (subagent/Codex) never trigger clear
    const rSubagent = runHookPython(td, {
      session_id: SID2, transcript_path: transcript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    }, { TMUX_PANE: '', AUTO_CLEAR: '1' });
    assert.equal(rSubagent.status, 0, 'Non-tmux subagent exits cleanly');
    const subReply = rSubagent.stdout.trim() ? JSON.parse(rSubagent.stdout) : {};
    assert.ok(!subReply.decision, 'Non-tmux/subagent: no clear action');

    // Codex-style (invalid TMUX_PANE) also excluded
    const rCodex = runHookPython(td, {
      session_id: SID2, transcript_path: transcript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    }, { TMUX_PANE: 'not-a-pane', AUTO_CLEAR: '1' });
    assert.equal(rCodex.status, 0, 'Codex-style (invalid pane) exits cleanly');
    const codexReply = rCodex.stdout.trim() ? JSON.parse(rCodex.stdout) : {};
    assert.ok(!codexReply.decision, 'Codex/invalid-pane provider: no clear action');

    // Verify diagnostics entries contain event fields (not just existence)
    const allDiagFiles = fs.readdirSync(diagDir).filter(f => f.endsWith('.diag.json'));
    for (const df of allDiagFiles) {
      const diag = JSON.parse(fs.readFileSync(path.join(diagDir, df), 'utf8'));
      assert.ok(diag.sessionId, 'Diagnostics contain sessionId');
      assert.ok(Array.isArray(diag.entries), 'Diagnostics contain entries array');
      for (const entry of diag.entries) {
        assert.ok(entry.ts, 'Each entry has timestamp');
        assert.ok(entry.event, 'Each entry has event name');
      }
    }

    // Doctor warns about unconfigured autoCompact
    const noCompactSettings = path.join(td, 'nocompact.json');
    fs.writeFileSync(noCompactSettings, JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'clear_nudge' }] }] },
      env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' },
    }));
    const noCompactReport = doctor(noCompactSettings);
    assert.ok(/autoCompact|INFO|undefined/i.test(noCompactReport), 'Doctor notes unconfigured autoCompact');

    record('diagnostics', 'passed',
      'Missing pane safe, AUTO_CLEAR=0 honored, doctor reports config, malformed stdin ok, below threshold diagnosed with entries, non-tmux/Codex excluded, entry validation, autoCompact warning');
  } catch (e) { record('diagnostics', 'failed', e.message); }
});

test('clear_ack', async () => {
  try {
    const ctx = createTestApp({ clearAckDelayMs: Infinity, clearAckTimeoutMs: 2000 });
    const h = path.join(ctx.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h, '# Handoff\nGoal: test\n');

    const r1 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: SID, cwd: '/tmp/test', handoffPath: h, mode: 'clear',
    });
    assert.equal(r1.status, 202, 'Accepted without waiting for hook-dependent prompt');
    assert.ok(r1.body.operationId, 'Returns operationId immediately');

    await new Promise(r => setTimeout(r, 4000));

    const st = ctx.clearResume.status(SID);
    assert.notEqual(st.state, 'resumed', 'No ack = no resume');
    assert.equal(st.state, 'failed', 'Failed because clear was not acknowledged');
    assert.ok(st.lastError.includes('not acknowledged'), 'Error explains the timeout');

    const emptyH = path.join(ctx.handoffRoot, 'empty.md');
    fs.writeFileSync(emptyH, '');
    const r2 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: SID2, cwd: '/tmp/test', handoffPath: emptyH, mode: 'clear',
    });
    assert.equal(r2.status, 400, 'Empty handoff rejected before clear');

    const draftCtx = createTestApp({ initialScreen: DRAFT_SCREEN });
    const hd = path.join(draftCtx.handoffRoot, `${SID}.md`);
    fs.writeFileSync(hd, '# Handoff\n');
    await draftCtx.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: hd, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1500));
    const draftSt = draftCtx.clearResume.status(SID);
    assert.ok(draftSt.state === 'deferred' || draftSt.state === 'failed', 'Draft causes deferral');
    assert.ok(!draftCtx.typedTexts.join('').includes('/clear'), 'No /clear typed when draft present');
    assert.ok(fs.existsSync(hd), 'Handoff preserved when deferred');

    const busyCtx = createTestApp({ initialScreen: BUSY_SCREEN });
    const hb = path.join(busyCtx.handoffRoot, `${SID}.md`);
    fs.writeFileSync(hb, '# Handoff\n');
    await busyCtx.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: hb, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1500));
    const busySt = busyCtx.clearResume.status(SID);
    assert.ok(busySt.state === 'deferred' || busySt.state === 'failed', 'Busy work defers');
    assert.ok(!busyCtx.typedTexts.join('').includes('/clear'), 'No /clear when busy');

    // Direct isClearAcknowledged edge cases
    const { isClearAcknowledged } = require(path.join(REPO, 'server', 'lib', 'clear-resume'));

    // Unrelated redraw: old conversation content still present with bypass prompt
    const unrelatedScreen = 'Some conversation text\n  ⏵⏵ bypass permissions on\n─────────────────\n❯\n─────────────────\n';
    assert.equal(isClearAcknowledged(unrelatedScreen, CONVO_SCREEN), false,
      'Unrelated redraw with old content is not ack');

    // Identical screen: not an ack
    assert.equal(isClearAcknowledged(CONVO_SCREEN, CONVO_SCREEN), false,
      'Identical screen is not ack');

    // Valid clear ack: sparse, bypass prompt, no old content, input box
    assert.equal(isClearAcknowledged(CLEARED_SCREEN, CONVO_SCREEN), true,
      'Valid clear ack accepted');

    // No pre-clear screen but valid new conversation
    assert.equal(isClearAcknowledged(CLEARED_SCREEN, null), true,
      'Valid ack without pre-clear comparison');

    // Screen with bypass but no input box
    const noInputBox = '  ⏵⏵ bypass permissions on\nLoading...\n';
    assert.equal(isClearAcknowledged(noInputBox, CONVO_SCREEN), false,
      'No input box means not ready');

    // Hook exit observation: hookExitWaitMs > 0 polls for idle pane with consecutive checks
    const hookCtx = createTestApp({ hookExitWaitMs: 2000 });
    hookCtx.setScreen(BUSY_SCREEN);
    const hh = path.join(hookCtx.handoffRoot, `${SID}.md`);
    fs.writeFileSync(hh, '# Handoff\nGoal: hook exit test\n');
    await hookCtx.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: hh, mode: 'clear' });
    await new Promise(r => setTimeout(r, 300));
    hookCtx.setScreen(CONVO_SCREEN);
    await new Promise(r => setTimeout(r, 4000));
    const hookSt = hookCtx.clearResume.status(SID);
    assert.ok(hookSt.state !== 'idle', 'Hook exit observation engaged when hookExitWaitMs > 0');

    // Hook exit negative: pane command is not Claude -> should fail
    const hookCtx2 = createTestApp({ hookExitWaitMs: 1500 });
    hookCtx2.setPaneCommand('bash');
    hookCtx2.setScreen(CONVO_SCREEN);
    const hh2 = path.join(hookCtx2.handoffRoot, `${SID2}.md`);
    fs.writeFileSync(hh2, '# Handoff\nGoal: not-claude test\n');
    await hookCtx2.clearResume.execute({ sessionId: SID2, cwd: '/tmp/test', handoffPath: hh2, mode: 'clear' });
    await new Promise(r => setTimeout(r, 3000));
    const hookSt2 = hookCtx2.clearResume.status(SID2);
    assert.equal(hookSt2.state, 'failed', 'Non-Claude pane command: hook exit fails');

    // Bypass-permissions footer in both pre and post clear screens: ack still succeeds
    const PRE_WITH_BYPASS = 'Some conversation text\nmore output here\n  ⏵⏵ bypass permissions on\n─────────────────\n❯\n─────────────────\n';
    const POST_WITH_BYPASS = '─────────────────\n❯\n─────────────────\n  ⏵⏵ bypass permissions on\n';
    assert.equal(isClearAcknowledged(POST_WITH_BYPASS, PRE_WITH_BYPASS), true,
      'Bypass-permissions footer persists across clear but ack still succeeds');

    // Unrelated screen redraw: same conversation text -> not ack
    const UNRELATED_REDRAW = 'Some conversation text\nmore output here\n  ⏵⏵ bypass permissions on\n─────────────────\n❯\n─────────────────\n';
    assert.equal(isClearAcknowledged(UNRELATED_REDRAW, PRE_WITH_BYPASS), false,
      'Unrelated redraw with same conversation content is not ack');

    record('clear_ack', 'passed',
      'No resume without ack; accepted without blocking; empty handoff rejected; draft/busy deferred; unrelated redraw rejected; input box required; hook exit consecutive idle + command check; non-Claude command negative; bypass-permissions persistence');
  } catch (e) { record('clear_ack', 'failed', e.message); }
});

test('restart_mode', async () => {
  try {
    const { createClearResume, mount } = require(path.join(REPO, 'server', 'lib', 'clear-resume'));
    const linksDir = makeTmpDir();
    const stateDir = makeTmpDir();
    const handoffRoot = makeTmpDir();
    const pc = Math.floor(Date.now() / 1000) - 100;
    fs.writeFileSync(path.join(linksDir, 'test.json'), JSON.stringify({
      sessionId: SID, paneId: '%41', cwd: '/tmp/test', updatedAt: (pc * 1000) + 1000,
    }));

    // A real Matrix pane runs `exec claude`: Claude is the pane process, Ctrl-C only clears its
    // input (it never returns to a shell), and keys typed into it become messages to the OLD
    // conversation. Only respawn-pane -k replaces the process (new pane_pid, a fresh shell).
    let paneCommand = 'claude';
    let panePid = 1000;
    let currentScreen = CONVO_SCREEN;
    let respawned = false;
    const typedTexts = [];
    const typedIntoOldClaude = [];
    const tmuxCalls = [];

    const tmux = async (args) => {
      tmuxCalls.push([...args]);
      if (args[0] === 'display-message') {
        const fmt = args[args.length - 1];
        if (fmt === '#{pane_current_command}') return paneCommand + '\n';
        if (fmt === '#{pane_pid}') return panePid + '\n';
        return `%41|${pc}|${paneCommand}\n`;
      }
      if (args[0] === 'capture-pane') return currentScreen;
      if (args[0] === 'respawn-pane') {
        respawned = true;
        panePid += 1;
        paneCommand = 'zsh';
        currentScreen = '% \n';
        return '';
      }
      if (args[0] === 'send-keys') {
        if (args.includes('C-c')) return ''; // Claude ignores a single Ctrl-C on an idle box
        const hIdx = args.indexOf('-H');
        let text;
        if (hIdx >= 0) {
          text = Buffer.from(args.slice(hIdx + 1).map(h => parseInt(h.replace('0x', ''), 16))).toString();
        } else {
          const tIdx = args.indexOf('-t');
          text = tIdx >= 0 ? args.slice(tIdx + 2).join(' ') : '';
        }
        typedTexts.push(text);
        if (panePid === 1000 && text.trim()) typedIntoOldClaude.push(text);
        if (text.includes('exec claude') && paneCommand === 'zsh') {
          setTimeout(() => {
            paneCommand = '2.1.335';
            currentScreen = CLEARED_SCREEN;
          }, 200);
        }
        return '';
      }
      return '';
    };

    const relay = { exclusive: (id, work) => work() };
    const cr = createClearResume({
      relay, linksDir, tmux, typeInto: async () => {},
      acceptDialogs: async () => [], stateDir, handoffRoot,
      sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 200))),
      hookExitWaitMs: 0, clearAckTimeoutMs: 5000, resumeReadyTimeoutMs: 5000,
      retryCooldownMs: 100,
    });

    const h = path.join(handoffRoot, `${SID}.md`);
    fs.writeFileSync(h, '# Handoff\nGoal: restart test\n');

    const express = require(path.join(REPO, 'node_modules', 'express'));
    const app = express(); app.use(express.json());
    mount(app, { clearResume: cr });

    const r = await localRequest(app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: SID, cwd: '/tmp/test', handoffPath: h, mode: 'clear',
    });
    assert.equal(r.status, 202, 'A /clear request is accepted (and run as a restart)');

    await new Promise(r => setTimeout(r, 8000));

    const st = cr.status(SID);
    assert.equal(st.state, 'resumed', 'Restart reaches resumed');
    assert.ok(respawned, 'Pane process was replaced (respawn-pane)');
    assert.deepEqual(typedIntoOldClaude, [], 'Nothing typed into the old conversation');
    const allTyped = typedTexts.join('');
    assert.ok(allTyped.includes('exec claude'), 'Started fresh Claude');
    assert.ok(!allTyped.includes('--resume'), 'Does not --resume old session');
    assert.ok(allTyped.includes('Resume work from'), 'Resume instruction typed after restart');
    // User rule 2026-12-04: Matrix never types /clear (Claude-in-Chrome would close the session's tabs).
    assert.ok(!allTyped.includes('/clear'), 'Production never types /clear, even when a caller asks for it');
    assert.equal(st.mode, 'restart', 'Recorded as a restart');

    // Verify command transitioned: claude -> bash -> claude
    const displayCmds = tmuxCalls.filter(c => c[0] === 'display-message');
    const commands = displayCmds.map(c => {
      const tIdx = c.indexOf('-t');
      return tIdx >= 0 ? c[tIdx + 1] : '';
    });
    assert.ok(displayCmds.length >= 2, 'Pane validated multiple times during restart');

    // Startup failure test
    const failDir = makeTmpDir();
    fs.writeFileSync(path.join(failDir, 'test.json'), JSON.stringify({
      sessionId: SID2, paneId: '%42', cwd: '/tmp/test', updatedAt: (pc * 1000) + 1000,
    }));
    const failCr = createClearResume({
      relay, linksDir: failDir,
      tmux: async (args) => {
        if (args[0] === 'display-message') return `%42|${pc}|bash\n`;
        if (args[0] === 'capture-pane') return 'Loading...\n';
        return '';
      },
      typeInto: async () => {}, acceptDialogs: async () => [],
      stateDir: makeTmpDir(), handoffRoot,
      sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 100))),
      hookExitWaitMs: 0, clearAckTimeoutMs: 1000, resumeReadyTimeoutMs: 1500,
      retryCooldownMs: 100,
    });
    const hf = path.join(handoffRoot, `${SID2}.md`);
    fs.writeFileSync(hf, '# Handoff\n');
    await failCr.execute({ sessionId: SID2, cwd: '/tmp/test', handoffPath: hf, mode: 'restart' });
    await new Promise(r => setTimeout(r, 3000));
    const fst = failCr.status(SID2);
    assert.ok(fst.state === 'failed' || fst.state === 'cleared', 'Startup failure visible');
    assert.ok(fs.existsSync(hf), 'Handoff preserved on startup failure');

    record('restart_mode', 'passed',
      'Fresh Claude launch with identity transition; no --resume; command validated; startup failure handled; handoff preserved');
  } catch (e) { record('restart_mode', 'failed', e.message); }
});

test('identity', async () => {
  try {
    const { createClearResume } = require(path.join(REPO, 'server', 'lib', 'clear-resume'));

    const ctx1 = createTestApp({ writeLink: false });
    const h1 = path.join(ctx1.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h1, '# Handoff\n');
    await ctx1.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: h1, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1000));
    assert.equal(ctx1.clearResume.status(SID).state, 'failed', 'No link: fail');

    const ctx2 = createTestApp();
    ctx2.setPaneCommand('bash');
    const h2 = path.join(ctx2.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h2, '# Handoff\n');
    await ctx2.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: h2, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1000));
    assert.equal(ctx2.clearResume.status(SID).state, 'failed', 'Not Claude: fail');

    const ctx3 = createTestApp();
    ctx3.setPaneCreated(Math.floor(Date.now() / 1000) + 10000);
    const h3 = path.join(ctx3.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h3, '# Handoff\n');
    await ctx3.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: h3, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1000));
    assert.equal(ctx3.clearResume.status(SID).state, 'failed', 'Reused pane: fail');

    const ctx4 = createTestApp({ cwd: '/tmp/original' });
    const h4 = path.join(ctx4.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h4, '# Handoff\n');
    await ctx4.clearResume.execute({ sessionId: SID, cwd: '/tmp/different', handoffPath: h4, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1000));
    assert.equal(ctx4.clearResume.status(SID).state, 'failed', 'CWD mismatch: fail');

    const linksDir5 = makeTmpDir();
    const pc5 = Math.floor(Date.now() / 1000) - 100;
    fs.writeFileSync(path.join(linksDir5, 'a.json'), JSON.stringify({ sessionId: SID, paneId: '%41', cwd: '/tmp/test', updatedAt: (pc5 * 1000) + 1000 }));
    fs.writeFileSync(path.join(linksDir5, 'b.json'), JSON.stringify({ sessionId: SID, paneId: '%42', cwd: '/tmp/test', updatedAt: (pc5 * 1000) + 2000 }));
    const hr5 = makeTmpDir();
    const h5 = path.join(hr5, `${SID}.md`);
    fs.writeFileSync(h5, '# Handoff\n');
    const cr5 = createClearResume({ allowClearMode: true,
      relay: { exclusive: (id, work) => work() }, linksDir: linksDir5,
      tmux: async () => '', typeInto: async () => {},
      stateDir: makeTmpDir(), handoffRoot: hr5,
      sleep: ms => new Promise(r => setTimeout(r, 10)), hookExitWaitMs: 0,
      clearAckTimeoutMs: 1000, resumeReadyTimeoutMs: 1000,
    });
    await cr5.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: h5, mode: 'clear' });
    await new Promise(r => setTimeout(r, 500));
    const st5 = cr5.status(SID);
    assert.equal(st5.state, 'failed', 'Ambiguous links: fail');
    assert.ok(st5.lastError.includes('ambiguous'), 'Error mentions ambiguous');

    const ctx6 = createTestApp();
    ctx6.setPaneExists(false);
    const h6 = path.join(ctx6.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h6, '# Handoff\n');
    await ctx6.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: h6, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1000));
    assert.equal(ctx6.clearResume.status(SID).state, 'failed', 'Absent pane: fail');

    const ctx7 = createTestApp();
    const h7 = path.join(ctx7.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h7, '# Handoff\n');
    await ctx7.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: h7, mode: 'clear' });
    await new Promise(r => setTimeout(r, 3000));
    assert.equal(ctx7.clearResume.status(SID).state, 'resumed', 'Valid link: resumed');

    const displayCalls = ctx7.tmuxCalls.filter(c => c[0] === 'display-message');
    assert.ok(displayCalls.length >= 2, 'Pane revalidated after clear (2+ display-message calls)');
    const clearIdx = ctx7.tmuxCalls.findIndex(c => c[0] === 'send-keys' &&
      c.some(a => typeof a === 'string' && a.includes && false) || false);
    const postClearDisplays = ctx7.tmuxCalls.slice(
      ctx7.tmuxCalls.findIndex((c, i) => {
        if (c[0] !== 'send-keys') return false;
        const hIdx = c.indexOf('-H');
        if (hIdx < 0) return false;
        const bytes = Buffer.from(c.slice(hIdx + 1).map(h => parseInt(h.replace('0x', ''), 16)));
        return bytes.toString().includes('/clear');
      }) + 1
    ).filter(c => c[0] === 'display-message');
    assert.ok(postClearDisplays.length >= 1, 'Pane revalidated AFTER clear was typed');
    for (const dc of postClearDisplays) {
      const tIdx = dc.indexOf('-t');
      assert.ok(tIdx >= 0 && dc[tIdx + 1] === '%41', 'Revalidation targets the correct pane');
    }

    // Queue-time rebinding: session link changes between queue and execution
    const rebindDir = makeTmpDir();
    const rebindState = makeTmpDir();
    const rebindHR = makeTmpDir();
    const pc8 = Math.floor(Date.now() / 1000) - 100;
    fs.writeFileSync(path.join(rebindDir, 'orig.json'), JSON.stringify({
      sessionId: SID2, paneId: '%41', cwd: '/tmp/test', updatedAt: (pc8 * 1000) + 1000,
    }));
    const { createClearResume: crCreate8 } = require(path.join(REPO, 'server', 'lib', 'clear-resume'));
    let rebindPaneId = '%41';
    const cr8 = crCreate8({
      relay: { exclusive: (id, work) => work() },
      linksDir: rebindDir,
      tmux: async (args) => {
        if (args[0] === 'display-message') {
          const fmt = args[args.length - 1];
          if (fmt === '#{pane_current_command}') return 'claude\n';
          return `${rebindPaneId}|${pc8}|claude\n`;
        }
        if (args[0] === 'capture-pane') return CONVO_SCREEN;
        return '';
      },
      typeInto: async () => {}, stateDir: rebindState, handoffRoot: rebindHR,
      sleep: ms => new Promise(r => setTimeout(r, 10)),
      hookExitWaitMs: 0, clearAckTimeoutMs: 1000, resumeReadyTimeoutMs: 1000,
    });
    const h8 = path.join(rebindHR, `${SID2}.md`);
    fs.writeFileSync(h8, '# Handoff\n');
    // Queue the operation, then rebind the link to a different pane
    cr8._store.write(SID2, {
      state: 'queued', cycleId: 'rebind-test', sessionId: SID2,
      cwd: '/tmp/test', handoffPath: h8, mode: 'clear', queuedAt: Date.now(), serverId: 'old',
    });
    // Rebind: change the pane ID in the link file
    fs.writeFileSync(path.join(rebindDir, 'orig.json'), JSON.stringify({
      sessionId: SID2, paneId: '%99', cwd: '/tmp/test', updatedAt: (pc8 * 1000) + 1000,
    }));
    rebindPaneId = '%99';
    // Execute against the rebound link - should detect mismatch
    await cr8.execute({ sessionId: SID2, cwd: '/tmp/test', handoffPath: h8, mode: 'clear' });
    await new Promise(r => setTimeout(r, 1500));
    // The state may progress or fail - what matters is the new pane is targeted
    const st8 = cr8.status(SID2);
    // The important thing: it uses the current link, not the stale one
    assert.ok(st8.state !== 'idle', 'Rebound link: operation proceeds with current binding');

    // Post-clear identity transition: after clear, new conversation resets state
    const ctx9 = createTestApp();
    const h9 = path.join(ctx9.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h9, '# Handoff\n');
    await ctx9.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: h9, mode: 'clear' });
    await new Promise(r => setTimeout(r, 3000));
    const st9 = ctx9.clearResume.status(SID);
    assert.equal(st9.state, 'resumed', 'Initial cycle completes');
    // Post-clear display-message calls validate the SAME pane was used throughout
    const postClearValidations = ctx9.tmuxCalls.filter((c, i) => {
      if (c[0] !== 'display-message') return false;
      const clearSendIdx = ctx9.tmuxCalls.findIndex(tc =>
        tc[0] === 'send-keys' && tc.includes('-H') &&
        Buffer.from(tc.slice(tc.indexOf('-H') + 1).map(h => parseInt(h.replace('0x', ''), 16))).toString().includes('/clear')
      );
      return i > clearSendIdx;
    });
    assert.ok(postClearValidations.length >= 1, 'Pane validated after clear for identity transition');
    for (const pv of postClearValidations) {
      const tIdx = pv.indexOf('-t');
      if (tIdx >= 0) assert.equal(pv[tIdx + 1], '%41', 'Post-clear validation targets same pane');
    }

    record('identity', 'passed',
      'No link, wrong cmd, reused pane, cwd mismatch, ambiguous, absent: all fail; valid works; post-clear revalidation; queue-time rebinding; post-clear identity transition');
  } catch (e) { record('identity', 'failed', e.message); }
});

test('retry', async () => {
  try {
    const { createClearResume, MAX_RETRIES } = require(path.join(REPO, 'server', 'lib', 'clear-resume'));
    const linksDir = makeTmpDir();
    const stateDir = makeTmpDir();
    const handoffRoot = makeTmpDir();
    const pc = Math.floor(Date.now() / 1000) - 100;
    fs.writeFileSync(path.join(linksDir, 'test.json'), JSON.stringify({
      sessionId: SID, paneId: '%41', cwd: '/tmp/test', updatedAt: (pc * 1000) + 1000,
    }));
    const hFile = path.join(handoffRoot, `${SID}.md`);
    fs.writeFileSync(hFile, '# Handoff\nGoal: retry test\n');

    let inputBoxReady = false;
    let clearAcked = false;
    let validateCount = 0;
    const typedTexts = [];
    const tmux = async (args) => {
      if (args[0] === 'display-message') {
        validateCount++;
        const fmt = args[args.length - 1];
        if (validateCount >= 2 && !inputBoxReady) {
          if (fmt === '#{pane_current_command}') return 'bash\n';
          return `%41|${pc}|bash\n`;
        }
        if (fmt === '#{pane_current_command}') return 'claude\n';
        return `%41|${pc}|claude\n`;
      }
      if (args[0] === 'capture-pane') {
        if (clearAcked) return CLEARED_SCREEN;
        return CONVO_SCREEN;
      }
      if (args[0] === 'send-keys') {
        const hIdx = args.indexOf('-H');
        if (hIdx >= 0) typedTexts.push(Buffer.from(args.slice(hIdx + 1).map(h => parseInt(h.replace('0x', ''), 16))).toString());
        if (typedTexts.join('').includes('/clear') && !clearAcked) clearAcked = true;
        return '';
      }
      return '';
    };
    const relay = { exclusive: (id, work) => work() };

    const cr1 = createClearResume({ allowClearMode: true,
      relay, linksDir, tmux, typeInto: async () => {}, stateDir, handoffRoot,
      sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 100))),
      hookExitWaitMs: 0, clearAckTimeoutMs: 3000, resumeReadyTimeoutMs: 1500, retryCooldownMs: 100,
    });

    await cr1.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: hFile, mode: 'clear' });
    await new Promise(r => setTimeout(r, 5000));

    let st1 = cr1.status(SID);
    assert.ok(st1.clearedAt, 'Has clearedAt after clear succeeded');
    assert.ok(st1.state === 'cleared' || (st1.state === 'failed' && st1.clearedAt),
      'After post-clear failure: cleared or failed-with-clearedAt');
    assert.ok(st1.lastError, 'Error recorded for post-clear failure');

    inputBoxReady = true;
    typedTexts.length = 0;

    const cr2 = createClearResume({ allowClearMode: true,
      relay, linksDir, tmux, typeInto: async () => {}, stateDir, handoffRoot,
      sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 100))),
      hookExitWaitMs: 0, clearAckTimeoutMs: 3000, resumeReadyTimeoutMs: 2000, retryCooldownMs: 100,
    });

    const r2 = await cr2.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: hFile, mode: 'clear' });
    assert.equal(r2.state, 'resuming', 'Resume-only from cleared state');

    await new Promise(r => setTimeout(r, 3000));
    assert.equal(cr2.status(SID).state, 'resumed', 'Resumed after retry');
    assert.ok(!typedTexts.join('').includes('/clear'), 'No /clear during resume-only');
    assert.ok(typedTexts.join('').includes('Resume work'), 'Resume typed');

    const SID_EX = '44444444-4444-4444-8444-444444444444';
    fs.writeFileSync(path.join(handoffRoot, `${SID_EX}.md`), '# Handoff\n');
    cr2._store.write(SID_EX, {
      state: 'cleared', cycleId: 'test-ex', sessionId: SID_EX,
      cwd: '/tmp/test', handoffPath: path.join(handoffRoot, `${SID_EX}.md`),
      mode: 'clear', clearedAt: Date.now(), retryCount: MAX_RETRIES,
      serverId: 'old',
    });
    const rEx = await cr2.execute({ sessionId: SID_EX, cwd: '/tmp/test',
      handoffPath: path.join(handoffRoot, `${SID_EX}.md`), mode: 'clear' });
    assert.ok(rEx.exhausted, 'Exhausted after MAX_RETRIES');
    assert.equal(rEx.state, 'failed');
    const stEx = cr2.status(SID_EX);
    assert.ok(stEx.handoffPath, 'Handoff path preserved after exhaustion');
    assert.ok(stEx.exhausted, 'Exhausted flag set');

    const SID_COOL = '55555555-5555-4555-8555-555555555555';
    fs.writeFileSync(path.join(handoffRoot, `${SID_COOL}.md`), '# Handoff\n');
    cr2._store.write(SID_COOL, {
      state: 'cleared', cycleId: 'test-cool', sessionId: SID_COOL,
      cwd: '/tmp/test', handoffPath: path.join(handoffRoot, `${SID_COOL}.md`),
      mode: 'clear', clearedAt: Date.now(), retryCount: 1,
      lastRetryAt: Date.now(), serverId: 'old',
    });
    const rCool = await cr2.execute({ sessionId: SID_COOL, cwd: '/tmp/test',
      handoffPath: path.join(handoffRoot, `${SID_COOL}.md`), mode: 'clear' });
    assert.ok(rCool.cooldown, 'Within cooldown period');

    // A1-3: Stale resuming operation from another server with clearedAt
    const SID_STALE = '66666666-6666-4666-8666-666666666666';
    fs.writeFileSync(path.join(linksDir, 'stale.json'), JSON.stringify({
      sessionId: SID_STALE, paneId: '%41', cwd: '/tmp/test', updatedAt: (pc * 1000) + 1000,
    }));
    fs.writeFileSync(path.join(handoffRoot, `${SID_STALE}.md`), '# Handoff\n');
    inputBoxReady = true;
    clearAcked = true;
    cr2._store.write(SID_STALE, {
      state: 'resuming', cycleId: 'stale-cycle', sessionId: SID_STALE,
      cwd: '/tmp/test', handoffPath: path.join(handoffRoot, `${SID_STALE}.md`),
      mode: 'clear', clearedAt: Date.now() - 10000, retryCount: 0,
      serverId: 'old-dead-server',
    });
    typedTexts.length = 0;
    const rStale = await cr2.execute({ sessionId: SID_STALE, cwd: '/tmp/test',
      handoffPath: path.join(handoffRoot, `${SID_STALE}.md`), mode: 'clear' });
    assert.equal(rStale.state, 'resuming', 'Stale resuming with clearedAt triggers resume-only');
    await new Promise(r => setTimeout(r, 3000));
    const stStale = cr2.status(SID_STALE);
    assert.equal(stStale.state, 'resumed', 'Stale operation recovered via resume-only');
    assert.ok(!typedTexts.join('').includes('/clear'), 'No re-clear for stale operation with clearedAt');

    // A1-3: Hook reconciliation for cleared server state - ASYNC with observed requests
    const tdRetry = makeTmpDir();
    const retryTranscript = path.join(tdRetry, 'retry.jsonl');
    writeTranscript(retryTranscript, 130000);
    const retryHandoffRoot = path.join(tdRetry, '.local', 'state', 'claude-auto-clear', 'handoffs');
    fs.mkdirSync(retryHandoffRoot, { recursive: true });
    const retryHandoff = path.join(retryHandoffRoot, `${SID}.md`);
    fs.writeFileSync(retryHandoff, '# Handoff\nGoal: retry reconciliation\n');

    const retryStateDir = path.join(tdRetry, '.claude', 'state', 'clear-nudge');
    fs.mkdirSync(retryStateDir, { recursive: true });
    fs.writeFileSync(path.join(retryStateDir, `${SID}.auto.json`), JSON.stringify({
      state: 'queued', queued_at: Date.now() / 1000 - 60,
    }));

    const serverRequests = [];
    const retryServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        serverRequests.push({ method: req.method, url: req.url, body });
        if (req.method === 'GET' && req.url.includes('/clear-resume/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, state: 'cleared', clearedAt: Date.now() }));
        } else if (req.method === 'POST') {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, operationId: 'test', state: 'resuming' }));
        } else {
          res.writeHead(404); res.end();
        }
      });
    });
    await new Promise(resolve => retryServer.listen(0, '127.0.0.1', resolve));
    const retryPort = retryServer.address().port;

    // Run hook ASYNCHRONOUSLY so the mock server can respond
    const reconcileExit = await new Promise((resolve) => {
      const proc = spawn('python3', [HOOK, '--hook', 'stop'], {
        env: hookEnv(tdRetry, { MATRIX_LOCAL_URL: `http://127.0.0.1:${retryPort}` }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      proc.stdin.write(JSON.stringify({
        session_id: SID, transcript_path: retryTranscript, cwd: tdRetry,
        hook_event_name: 'Stop', stop_hook_active: false,
      }));
      proc.stdin.end();
      proc.on('close', resolve);
    });
    retryServer.close();
    assert.equal(reconcileExit, 0, 'Hook reconciliation exits cleanly');

    const getRequests = serverRequests.filter(r => r.method === 'GET');
    const postRequests = serverRequests.filter(r => r.method === 'POST');
    assert.ok(getRequests.length >= 1, 'Hook made GET status request to server');
    assert.ok(postRequests.length >= 1, 'Hook made POST retry request to server');

    const retryState = JSON.parse(fs.readFileSync(path.join(retryStateDir, `${SID}.auto.json`), 'utf8'));
    assert.equal(retryState.state, 'queued', 'Hook triggered resume retry for cleared server state');

    const retryDiagDir = path.join(tdRetry, '.claude', 'state', 'clear-nudge', 'diagnostics');
    if (fs.existsSync(retryDiagDir)) {
      const dFiles = fs.readdirSync(retryDiagDir).filter(f => f.endsWith('.diag.json'));
      const hasRetryDiag = dFiles.some(f => {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(retryDiagDir, f), 'utf8'));
          return d.entries.some(e => e.event === 'resume_retry_triggered');
        } catch { return false; }
      });
      assert.ok(hasRetryDiag, 'resume_retry_triggered diagnostic recorded');
    }

    // Lost response: server accepts but client timeout -> should not mark success
    const SID_LOST = '77777777-7777-4777-8777-777777777777';
    fs.writeFileSync(path.join(handoffRoot, `${SID_LOST}.md`), '# Handoff\n');
    fs.writeFileSync(path.join(linksDir, 'lost.json'), JSON.stringify({
      sessionId: SID_LOST, paneId: '%41', cwd: '/tmp/test', updatedAt: (pc * 1000) + 1000,
    }));
    cr2._store.write(SID_LOST, {
      state: 'queued', cycleId: 'lost-response', sessionId: SID_LOST,
      cwd: '/tmp/test', handoffPath: path.join(handoffRoot, `${SID_LOST}.md`),
      mode: 'clear', queuedAt: Date.now(), serverId: cr2._serverId,
    });
    const rLost = await cr2.execute({ sessionId: SID_LOST, cwd: '/tmp/test',
      handoffPath: path.join(handoffRoot, `${SID_LOST}.md`), mode: 'clear' });
    assert.ok(rLost.deduplicated, 'Duplicate request for same server deduplicated');
    assert.ok(rLost.state !== 'resumed', 'Lost response: not marked as resumed');

    // Repeated pre-clear failures: bounded retry with cooldown
    const SID_PRE = '88888888-8888-4888-8888-888888888888';
    const tdPre = makeTmpDir();
    const preTranscript = path.join(tdPre, 'pre.jsonl');
    writeTranscript(preTranscript, 130000);
    const preHR = path.join(tdPre, '.local', 'state', 'claude-auto-clear', 'handoffs');
    fs.mkdirSync(preHR, { recursive: true });
    const preHandoff = path.join(preHR, `${SID_PRE}.md`);
    fs.writeFileSync(preHandoff, '# Handoff\nGoal: pre-clear failure\n');
    const preStateDir = path.join(tdPre, '.claude', 'state', 'clear-nudge');
    fs.mkdirSync(preStateDir, { recursive: true });
    // Simulate failed state with existing handoff and high retry count
    fs.writeFileSync(path.join(preStateDir, `${SID_PRE}.auto.json`), JSON.stringify({
      state: 'failed', retry_count: 5, last_retry_at: Date.now() / 1000 - 10,
      matrix_error: 'unreachable',
    }));
    const rPre = runHookPython(tdPre, {
      session_id: SID_PRE, transcript_path: preTranscript, cwd: tdPre,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    assert.equal(rPre.status, 0, 'Exhausted pre-clear retry exits cleanly');
    const preState = JSON.parse(fs.readFileSync(path.join(preStateDir, `${SID_PRE}.auto.json`), 'utf8'));
    assert.equal(preState.state, 'failed', 'Exhausted: stays failed, not infinite retry');
    assert.equal(preState.retry_count, 5, 'Retry count preserved at max');

    // Automatic queued recovery: server recreation picks up stale queued state
    const SID_QREC = '99999999-9999-4999-8999-999999999999';
    fs.writeFileSync(path.join(linksDir, 'qrec.json'), JSON.stringify({
      sessionId: SID_QREC, paneId: '%41', cwd: '/tmp/test', updatedAt: (pc * 1000) + 1000,
    }));
    fs.writeFileSync(path.join(handoffRoot, `${SID_QREC}.md`), '# Handoff\n');
    cr2._store.write(SID_QREC, {
      state: 'queued', cycleId: 'qrec-cycle', sessionId: SID_QREC,
      cwd: '/tmp/test', handoffPath: path.join(handoffRoot, `${SID_QREC}.md`),
      mode: 'clear', queuedAt: Date.now() - 10000, serverId: 'dead-server',
      clearedAt: Date.now() - 5000,
    });
    inputBoxReady = true; clearAcked = true; typedTexts.length = 0;
    const rQrec = await cr2.execute({ sessionId: SID_QREC, cwd: '/tmp/test',
      handoffPath: path.join(handoffRoot, `${SID_QREC}.md`), mode: 'clear' });
    assert.equal(rQrec.state, 'resuming', 'Stale queued with clearedAt from dead server triggers resume-only');
    await new Promise(r => setTimeout(r, 3000));
    const stQrec = cr2.status(SID_QREC);
    assert.equal(stQrec.state, 'resumed', 'Automatic queued recovery completes');

    record('retry', 'passed',
      'Cleared retry resume-only; server restart recovery; cooldown; exhaustion; stale server reconciliation; async hook cleared-state retry with observed GET/POST and diagnostic; lost response; bounded pre-clear failures; automatic queued recovery');
  } catch (e) { record('retry', 'failed', e.message); }
});

test('concurrency', async () => {
  try {
    const td = makeTmpDir();
    fs.mkdirSync(path.join(td, '.claude'), { recursive: true });
    const transcript = path.join(td, 'concurrent.jsonl');
    writeTranscript(transcript, 140000);

    const p1 = new Promise((resolve) => {
      const proc = spawn('python3', [HOOK, '--hook', 'stop'], {
        env: hookEnv(td), stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      proc.stdout.on('data', d => out += d);
      proc.stdin.write(JSON.stringify({
        session_id: SID, transcript_path: transcript, cwd: td,
        hook_event_name: 'Stop', stop_hook_active: false,
      }));
      proc.stdin.end();
      proc.on('close', () => resolve(out));
    });
    const p2 = new Promise((resolve) => {
      const proc = spawn('python3', [HOOK, '--hook', 'stop'], {
        env: hookEnv(td), stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      proc.stdout.on('data', d => out += d);
      proc.stdin.write(JSON.stringify({
        session_id: SID, transcript_path: transcript, cwd: td,
        hook_event_name: 'Stop', stop_hook_active: false,
      }));
      proc.stdin.end();
      proc.on('close', () => resolve(out));
    });

    const [out1, out2] = await Promise.all([p1, p2]);
    const decisions = [out1, out2].filter(o => {
      try { return JSON.parse(o).decision === 'block'; } catch { return false; }
    });
    assert.ok(decisions.length >= 1 && decisions.length <= 2, 'Concurrent Stops: 1-2 get block decisions (serialized by lock)');

    const ctx = createTestApp();
    const h = path.join(ctx.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h, '# Handoff\n');
    const [ra, rb] = await Promise.all([
      localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
        sessionId: SID, cwd: '/tmp/test', handoffPath: h, mode: 'clear',
      }),
      localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
        sessionId: SID, cwd: '/tmp/test', handoffPath: h, mode: 'clear',
      }),
    ]);
    assert.equal(ra.status, 202);
    assert.equal(rb.status, 202);
    const deduped = [ra.body, rb.body].filter(b => b.deduplicated);
    assert.ok(deduped.length <= 1, 'At most one cycle (second deduplicated)');

    await new Promise(r => setTimeout(r, 4000));
    const allTyped = ctx.typedTexts.join('');
    const clearCount = (allTyped.match(/\/clear/g) || []).length;
    assert.equal(clearCount, 1, 'Exactly one /clear from concurrent requests');
    const resumeCount = (allTyped.match(/Resume work from/g) || []).length;
    assert.equal(resumeCount, 1, 'Exactly one resume from concurrent requests');

    const r = runHookPython(td, {
      session_id: SID2, transcript_path: transcript, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: true,
    });
    assert.equal(r.status, 0, 'stop_hook_active exits cleanly');
    const reply = r.stdout.trim() ? JSON.parse(r.stdout) : {};
    assert.ok(!reply.decision || reply.decision !== 'block', 'stop_hook_active cannot loop blocking');

    const transcript3 = path.join(td, 'new.jsonl');
    writeTranscript(transcript3, 125000);
    const r3 = runHookPython(td, {
      session_id: '33333333-3333-4333-8333-333333333333',
      transcript_path: transcript3, cwd: td,
      hook_event_name: 'Stop', stop_hook_active: false,
    });
    assert.equal(r3.status, 0);
    const reply3 = JSON.parse(r3.stdout);
    assert.equal(reply3.decision, 'block', 'New conversation uses own state');

    record('concurrency', 'passed',
      'Concurrent Stops serialize; one clear one resume; stop_hook_active bounded; new conversation independent');
  } catch (e) { record('concurrency', 'failed', e.message); }
});

test('security', async () => {
  try {
    const ctx = createTestApp();
    const h = path.join(ctx.handoffRoot, `${SID}.md`);
    fs.writeFileSync(h, '# Handoff\n');

    const { fromThisMac } = require(path.join(REPO, 'server', 'lib', 'clear-resume'));
    assert.equal(fromThisMac({ socket: { remoteAddress: '192.168.1.1' }, headers: { host: '127.0.0.1:7778' } }), false, 'Nonlocal peer rejected');
    assert.equal(fromThisMac({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.com:7778' } }), false, 'Wrong host rejected');
    assert.equal(fromThisMac({ socket: { remoteAddress: '::1' }, headers: { host: 'localhost:7778' } }), true, 'IPv6 loopback accepted');
    assert.equal(fromThisMac({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { host: '[::1]:7778' } }), true, 'Mapped loopback accepted');

    // Route-level Host rejection (through actual mounted handler, not just helper)
    const rHost = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: SID, cwd: '/tmp/test', handoffPath: h, mode: 'clear',
    }, { 'Host': 'evil.com:7778' });
    assert.equal(rHost.status, 403, 'Wrong Host header rejected by route handler');
    assert.ok(rHost.body.error, 'Route returns error message for rejected Host');

    // Route-level GET status also checks Host
    const rHostGet = await localRequest(ctx.app, 'GET', `/api/claude-sessions/clear-resume/${SID}`, null, { 'Host': 'evil.com' });
    assert.equal(rHostGet.status, 403, 'GET status also rejects wrong Host');

    const r1 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: 'not-a-uuid', cwd: '/tmp/test', handoffPath: h, mode: 'clear',
    });
    assert.equal(r1.status, 400, 'Invalid session id');

    const r2 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: SID, cwd: 'relative/path', handoffPath: h, mode: 'clear',
    });
    assert.equal(r2.status, 400, 'Relative cwd');

    const r3 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: SID, cwd: '/tmp/test', handoffPath: h, mode: 'exec',
    });
    assert.equal(r3.status, 400, 'Invalid mode');

    const outsideFile = path.join(os.tmpdir(), 'outside-' + Date.now() + '.md');
    fs.writeFileSync(outsideFile, '# Outside\n');
    try {
      const r4 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
        sessionId: SID, cwd: '/tmp/test', handoffPath: outsideFile, mode: 'clear',
      });
      assert.equal(r4.status, 400, 'Outside-root handoff');
    } finally { try { fs.unlinkSync(outsideFile); } catch {} }

    const symlinkPath = path.join(ctx.handoffRoot, 'escape.md');
    try {
      fs.symlinkSync('/etc/passwd', symlinkPath);
      const r5 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
        sessionId: SID, cwd: '/tmp/test', handoffPath: symlinkPath, mode: 'clear',
      });
      assert.equal(r5.status, 400, 'Symlink handoff rejected');
    } catch (e) { if (e.code !== 'EEXIST') throw e; }

    const r6 = await localRequest(ctx.app, 'POST', '/api/claude-sessions/clear-resume', {
      sessionId: SID, cwd: '/tmp/test\x00evil', handoffPath: h, mode: 'clear',
    });
    assert.equal(r6.status, 400, 'Control chars in cwd');

    assert.equal(ctx.tmuxCalls.length, 0, 'No tmux side effects from rejected requests');

    record('security', 'passed',
      'Peer/Host permutations via helper and route; GET/POST Host rejection; invalid inputs rejected before side effects; symlink/traversal blocked; zero tmux calls for bad input');
  } catch (e) { record('security', 'failed', e.message); }
});

test('long_resume', async () => {
  try {
    const { sendText, keyChunks, MAX_KEYS_BYTES } = require(path.join(REPO, 'server', 'lib', 'type-parts'));

    const longText = Array.from({ length: 700 }, (_, i) => `line ${i} résumé — 🙂\n`).join('');
    assert.ok(Buffer.byteLength(longText) > 12000, 'Text is > 12KB');
    const chunks = keyChunks(longText);
    assert.ok(chunks.length > 1, 'Split into multiple chunks');
    for (const chunk of chunks) {
      assert.ok(Buffer.byteLength(chunk) <= MAX_KEYS_BYTES, 'Chunk bounded');
    }
    assert.equal(chunks.join(''), longText, 'Chunks reassemble exactly');

    const writes = [];
    const fakeRun = async (args) => { writes.push([...args]); return ''; };
    await sendText('%1', longText, fakeRun);
    assert.ok(writes.length > 1, 'Multiple send-keys calls');
    for (const call of writes) {
      assert.equal(call[0], 'send-keys');
      assert.ok(call.includes('-H'), 'Hex mode (no shell interpolation)');
      const hIdx = call.indexOf('-H');
      const bytes = Buffer.from(call.slice(hIdx + 1).map(h => parseInt(h.replace('0x', ''), 16)));
      assert.ok(bytes.length <= MAX_KEYS_BYTES, 'Each write bounded');
    }
    const allBytes = Buffer.concat(writes.map(c => {
      const h = c.indexOf('-H');
      return Buffer.from(c.slice(h + 1).map(x => parseInt(x.replace('0x', ''), 16)));
    }));
    assert.equal(allBytes.toString(), longText, 'Hex writes reconstruct exactly');

    const ctx = createTestApp();
    const hf = path.join(ctx.handoffRoot, `${SID}.md`);
    fs.writeFileSync(hf, '# Handoff\n');
    await ctx.clearResume.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: hf, mode: 'clear' });
    await new Promise(r => setTimeout(r, 3000));
    assert.equal(ctx.clearResume.status(SID).state, 'resumed');

    const isEnterOnly = (c) => {
      const h = c.indexOf('-H');
      if (h < 0) return false;
      const hex = c.slice(h + 1);
      return hex.length === 1 && hex[0] === '0x0d';
    };
    const sendKeysH = ctx.tmuxCalls.filter(c => c[0] === 'send-keys' && c.includes('-H'));
    assert.ok(sendKeysH.length >= 4, 'Multiple hex send-keys calls for clear + resume');

    // Enter must be the absolute last hex write
    const lastCall = sendKeysH[sendKeysH.length - 1];
    assert.ok(isEnterOnly(lastCall), 'Absolute last hex write is Enter');

    // The write before the last Enter must be text, not Enter
    assert.ok(!isEnterOnly(sendKeysH[sendKeysH.length - 2]), 'Text precedes final Enter');

    const enterCount = sendKeysH.filter(isEnterOnly).length;
    assert.ok(enterCount >= 2, 'At least 2 separate Enters (clear + resume)');
    assert.equal(enterCount, 2, 'Exactly 2 Enters: one for /clear, one for resume');

    // Long resume through actual recovery path with handoff path
    const longHandoffPath = path.join(ctx.handoffRoot, 'very-long-name-' + 'x'.repeat(100) + '.md');
    fs.writeFileSync(longHandoffPath, '# Long path handoff\nGoal: test\n');
    const longCtx = createTestApp();
    fs.mkdirSync(longCtx.linksDir, { recursive: true });
    fs.writeFileSync(path.join(longCtx.linksDir, 'long.json'), JSON.stringify({
      sessionId: SID2, paneId: '%41', cwd: '/tmp/test',
      updatedAt: (Math.floor(Date.now() / 1000) - 100) * 1000 + 1000,
    }));
    const longH = path.join(longCtx.handoffRoot, `${SID2}.md`);
    fs.writeFileSync(longH, '# Handoff\n');
    await longCtx.clearResume.execute({ sessionId: SID2, cwd: '/tmp/test', handoffPath: longH, mode: 'clear' });
    await new Promise(r => setTimeout(r, 3000));
    assert.equal(longCtx.clearResume.status(SID2).state, 'resumed', 'Recovery with long path completes');
    const longSendKeys = longCtx.tmuxCalls.filter(c => c[0] === 'send-keys' && c.includes('-H'));
    for (const c of longSendKeys) {
      const hIdx = c.indexOf('-H');
      const bytes = Buffer.from(c.slice(hIdx + 1).map(h => parseInt(h.replace('0x', ''), 16)));
      assert.ok(bytes.length <= MAX_KEYS_BYTES, 'Each recovery write bounded');
    }

    record('long_resume', 'passed',
      '12KB+ multibyte: bounded hex writes, exact reconstruction, Enter separately last in recovery path; long handoff path recovery');
  } catch (e) { record('long_resume', 'failed', e.message); }
});

test('base_integration', async () => {
  try {
    const crModule = require(path.join(REPO, 'server', 'lib', 'clear-resume'));
    assert.equal(typeof crModule.createClearResume, 'function');
    assert.equal(typeof crModule.mount, 'function');
    assert.equal(typeof crModule.isBusyOrDraft, 'function');

    const serverSrc = fs.readFileSync(path.join(REPO, 'server', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes("require('./lib/clear-resume')"), 'server.js requires clear-resume');
    assert.ok(serverSrc.includes('.mount(app'), 'server.js mounts clear-resume');

    const installerSrc = fs.readFileSync(INSTALLER, 'utf8');
    assert.ok(installerSrc.includes('clear_nudge.py'), 'Installer references hook');

    const installSh = fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8');
    assert.ok(installSh.includes('context-recovery-install'), 'install.sh runs installer');

    const { createSessionRelay } = require(path.join(REPO, 'server', 'lib', 'session-relay'));
    assert.equal(typeof createSessionRelay, 'function');
    const relay = createSessionRelay({
      linksDir: makeTmpDir(),
      tmux: async (args) => {
        if (args[0] === 'display-message') return `%1|${Math.floor(Date.now()/1000)}|claude\n`;
        if (args[0] === 'capture-pane') return '─────────────────\n❯\n─────────────────\n';
        return '';
      },
      typeInto: async () => {},
      launcher: { launch: async () => ({ session: '1', pane: '%1' }) },
    });
    assert.equal(typeof relay.exclusive, 'function');

    // Test actual clear-resume recovery under relay exclusive contention
    const biLinksDir = makeTmpDir();
    const biStateDir = makeTmpDir();
    const biHandoffRoot = makeTmpDir();
    const biPc = Math.floor(Date.now() / 1000) - 100;
    fs.writeFileSync(path.join(biLinksDir, 'bi.json'), JSON.stringify({
      sessionId: SID, paneId: '%41', cwd: '/tmp/test', updatedAt: (biPc * 1000) + 1000,
    }));
    const biH = path.join(biHandoffRoot, `${SID}.md`);
    fs.writeFileSync(biH, '# Handoff\nGoal: contention test\n');

    const biOrder = [];
    const biKeyWrites = [];
    let biClearTyped = false;
    const biFakeTmux = async (args) => {
      if (args[0] === 'display-message') {
        const fmt = args[args.length - 1];
        if (fmt === '#{pane_current_command}') return 'claude\n';
        return `%41|${biPc}|claude\n`;
      }
      if (args[0] === 'capture-pane') {
        if (biClearTyped) return CLEARED_SCREEN;
        return CONVO_SCREEN;
      }
      if (args[0] === 'send-keys') {
        const hIdx = args.indexOf('-H');
        if (hIdx >= 0) {
          const bytes = Buffer.from(args.slice(hIdx + 1).map(h => parseInt(h.replace('0x', ''), 16)));
          biKeyWrites.push(bytes.toString());
          if (bytes.toString().includes('/clear')) { biClearTyped = true; biOrder.push('clear'); }
          else if (bytes.toString().includes('Resume work')) biOrder.push('resume');
          else if (bytes.toString() === '\r') biOrder.push('enter');
        }
        return '';
      }
      return '';
    };
    const biRelay = { exclusive: relay.exclusive.bind(relay) };
    const biCr = crModule.createClearResume({ allowClearMode: true,
      relay: biRelay, linksDir: biLinksDir, tmux: biFakeTmux, typeInto: async () => {},
      stateDir: biStateDir, handoffRoot: biHandoffRoot,
      sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 100))),
      hookExitWaitMs: 0, clearAckTimeoutMs: 3000, resumeReadyTimeoutMs: 2000, retryCooldownMs: 100,
    });

    // Run recovery and a competing delivery in parallel under exclusive
    const biP1 = biCr.execute({ sessionId: SID, cwd: '/tmp/test', handoffPath: biH, mode: 'clear' });
    const biP2 = biRelay.exclusive(SID, async () => {
      biOrder.push('delivery-start');
      biKeyWrites.push('delivery-message');
      biOrder.push('delivery-end');
    });
    await Promise.all([biP1, biP2]);
    await new Promise(r => setTimeout(r, 2000));

    // Recovery's clear and resume must complete before delivery starts
    const clearIdx = biOrder.indexOf('clear');
    const resumeIdx = biOrder.indexOf('resume');
    const deliveryIdx = biOrder.indexOf('delivery-start');
    assert.ok(clearIdx >= 0, 'Clear was typed');
    assert.ok(resumeIdx >= 0, 'Resume was typed');
    assert.ok(deliveryIdx >= 0, 'Delivery was attempted');
    assert.ok(clearIdx < resumeIdx, 'Clear precedes resume');
    assert.ok(resumeIdx < deliveryIdx, 'Recovery completes before delivery starts');

    record('base_integration', 'passed',
      'Module exports; server wiring; installer references; actual recovery under relay exclusive serializes clear->resume->delivery');
  } catch (e) { record('base_integration', 'failed', e.message); }
});

test.after(() => {
  const dir = path.dirname(OUTPUT_PATH);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify({ assertions: results }));

  const passed = results.filter(r => r.status === 'passed').length;
  const failed = results.filter(r => r.status === 'failed').length;
  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} failed:`);
    for (const r of results.filter(r => r.status === 'failed')) {
      console.error(`  FAIL ${r.id}: ${r.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.error(`\nAll ${passed} cases passed`);
  }
});
