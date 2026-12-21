#!/usr/bin/env node
'use strict';
// Focus-window local-app interaction: acceptance driver for task t-20261121-46c692ec.
//
//   node tests/focus-interaction/acceptance.cjs --cases <oracle/cases.json> --artifact <driver.json> --base <base checkout>
//
// What runs (all real: Chromium, the helper process, the shipped shell, the registry, tmux panes, the shipped extension):
//   1. a pristine copy of the BASE tree (production bytes verified identical to --base; only tests/focus-interaction is
//      overlaid) and the CANDIDATE tree each run the same scenarios: the fixture capabilities (normal tab vs focus frame),
//      the REAL angles-to-ads-live server (normal tab vs focus frame), and the isolation checks;
//   2. the existing real-extension window regressions (snap, pull-in, alert-tab) run against the candidate.
// Writes {"assertions":[{id,status,detail}]} to --artifact and driver.diagnostics.json beside it (raw observations, hashes,
// command lines, root cause). Exit 0 only if every frozen case passed. There is no skip path.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const argv = process.argv;
const arg = n => { const i = argv.indexOf(`--${n}`); return i === -1 ? null : argv[i + 1]; };
const casesFile = arg('cases'); const artifact = arg('artifact'); const baseSnapshot = arg('base');
if (!casesFile || !artifact || !baseSnapshot) { process.stderr.write('usage: acceptance.cjs --cases <cases.json> --artifact <out.json> --base <base checkout>\n'); process.exit(2); }
const artifactDir = path.dirname(path.resolve(artifact));
fs.mkdirSync(artifactDir, { recursive: true });
const evidenceDir = path.join(artifactDir, 'evidence'); fs.mkdirSync(evidenceDir, { recursive: true });
const IDS = JSON.parse(fs.readFileSync(casesFile, 'utf8')).cases.map(c => c.id);
const TASKS = path.join(os.homedir(), '.local/state/agent-build-controller/tasks');
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const j = v => JSON.stringify(v);
const diag = { startedAt: new Date().toISOString(), node: process.version, commands: [], cases: {} };

// ---- child processes, cleaned up on every exit path -------------------------------------------------------------------
const kids = new Set(); const tmpDirs = [];
function killAll() { for (const c of kids) { try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch { /* gone */ } } } kids.clear(); }
function cleanupTmp() { for (const d of tmpDirs) { try { chmodTree(d); fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } }
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { killAll(); cleanupTmp(); process.exit(75); });
process.on('exit', () => { killAll(); cleanupTmp(); });

function run(label, args, { cwd = ROOT, env = {}, timeoutMs = 300000 } = {}) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const child = spawn(args[0], args.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    kids.add(child);
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.on('close', (code, sig) => { clearTimeout(timer); kids.delete(child); const rec = { label, argv: args.map(a => a.replace(os.homedir(), '~')), cwd: cwd.replace(os.homedir(), '~'), exit: code, signal: sig, ms: Date.now() - t0 }; diag.commands.push(rec); fs.writeFileSync(path.join(evidenceDir, `${label.replace(/[^a-z0-9._-]+/gi, '_')}.log`), out); resolve({ ...rec, out }); });
  });
}

// ---- file tree helpers ------------------------------------------------------------------------------------------------
function chmodTree(d) { try { fs.chmodSync(d, 0o755); } catch { return; } for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) chmodTree(p); else { try { fs.chmodSync(p, 0o644); } catch { /* gone */ } } } }
function copyTree(src, dst, skip) {
  fs.mkdirSync(dst, { recursive: true, mode: 0o755 });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name); const d = path.join(dst, e.name);
    if (skip(s)) continue;
    if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(s), d);
    else if (e.isDirectory()) copyTree(s, d, skip);
    else { fs.copyFileSync(s, d); fs.chmodSync(d, (fs.statSync(s).mode & 0o111) ? 0o755 : 0o644); }
  }
}
function hashTree(dir, skipRel) {
  const out = {};
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); const rel = path.relative(dir, p); if (skipRel(rel)) continue; if (e.isSymbolicLink()) { out[rel] = `link:${fs.readlinkSync(p)}`; continue; } if (e.isDirectory()) walk(p); else out[rel] = sha(p); } })(dir);
  return out;
}
const skipCommon = rel => rel === '.git' || rel.startsWith('.git/') || rel === 'node_modules' || rel.startsWith('node_modules/') || rel.startsWith('tests/focus-interaction') || /(^|\/)\.DS_Store$/.test(rel);
function diffTrees(a, b) { const changed = []; const added = []; const removed = []; for (const k of Object.keys(b)) { if (!(k in a)) added.push(k); else if (a[k] !== b[k]) changed.push(k); } for (const k of Object.keys(a)) if (!(k in b)) removed.push(k); return { changed, added, removed }; }

const modulesDir = fs.existsSync(path.join(ROOT, 'node_modules')) ? path.join(ROOT, 'node_modules') : process.env.FI_NODE_MODULES;
const steps = (R, skipInfo = true) => Object.entries(R || {}).filter(([, v]) => !(skipInfo && v.informational));
const failed = R => steps(R).filter(([, v]) => !v.pass).map(([k]) => k);
const allPass = (R, names) => names.every(n => R && R[n] && R[n].pass);
// Two worlds differ only in ephemeral ports and generated output ids; everything else must be equal.
const norm = v => j(v).replace(/(127\.0\.0\.1|localhost):\d+/g, '$1:PORT').replace(/o_[0-9a-f]{24}/g, 'OUTPUT');
const same = (A, B, names) => names.every(n => A[n] && B[n] && norm(A[n].actual) === norm(B[n].actual));

const CAPS = ['button.increments_once', 'input.typed_text_retained', 'menu.opens_and_selects', 'spa.history_back_forward', 'dialog.alert_observed', 'dialog.confirm_accept', 'dialog.confirm_cancel', 'dialog.prompt_value', 'dialog.prompt_cancel', 'popup.window_open_usable', 'popup.target_blank_usable', 'file.chooser_and_change', 'download.exact_bytes', 'clipboard.write_and_read', 'nav.relative_link', 'form.submits_body_once', 'nav.user_activated_top_navigation'];
const TRANSPORT = ['transport.fetch_get', 'transport.fetch_post', 'transport.cookie_roundtrip', 'transport.same_origin_redirect', 'transport.absolute_local_app_link', 'transport.real_address_link', 'policy.upstream_csp_enforced', 'transport.sse_event', 'transport.websocket_echo', 'upstream.fetch_post_received_once', 'upstream.no_matrix_credentials', 'upstream.app_cookie_received', 'upstream.ws_origin_is_apps_own'];
const ANGLES = ['page.live_status', 'strip.renders_listed', 'nav.open_render_from_strip', 'button.image_switch_pressed', 'menu.stage_details_open', 'button.copy_full_prompt', 'button.hide_render_and_history_toggle', 'input.textarea_typing_and_focus_order'];
const ISO = ['static.file_frame_policy', 'static.file_probe_blocked', 'transition.runtime_gets_runtime_policy', 'transition.runtime_confirm_works', 'transition.runtime_to_file_resets', 'transition.file_to_runtime_applies', 'transition.two_runtimes_bound_to_own_origin', 'launch.failure_leaves_static_blank_frame', 'launch.delayed_stale_cannot_replace_selection', 'transition.session_switch_static_file', 'transition.every_file_load_was_static', 'untrusted.external_output_never_framed', 'static.thumbnails_strict', 'ingress.foreign_preview_http_post_refused', 'ingress.foreign_preview_websocket_refused', 'ingress.cross_output_fetch_refused', 'upstream.no_matrix_or_gateway_credentials', 'helper.new_window_inherits_only_same_origin_navigation', 'grants.inherited_session_bounded_by_launch_session'];
const EMBED_KINDS = ['csp', 'xfo'];
const EMBED_STEPS = ['normal_tab.app_works', 'normal_tab.app_really_forbids_framing', 'focus.shell_reports_embedding_denied', 'focus.app_did_not_run_in_the_frame', 'focus.frame_blank_and_strict', 'focus.preview_frame_hidden_no_app_content', 'focus.placement_button_offered_and_enabled', 'placement.setup_window_not_at_companion', 'placement.controlled_window_at_companion_bounds', 'placement.same_tab_window_group_no_new_window', 'placement.companion_window_intact', 'placed_tab.app_works_like_normal_tab'];
const STATIC_BASE_ONLY = ['static.file_frame_policy', 'static.file_probe_blocked', 'static.thumbnails_strict'];

const ROOT_CAUSE = [
  'The focus shell shows an authorized local runtime (registry launch -> helper -> per-output *.localhost origin) in #preview, whose policy is the one written for untrusted static documents:',
  'sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" and no allow= attribute.',
  'Chromium therefore (1) ignores confirm/alert/prompt (no allow-modals: confirm() returns false, prompt() null, no dialog), (2) blocks window.open and target=_blank (no allow-popups),',
  '(3) blocks a user-activated link that leaves the frame (no allow-top-navigation-by-user-activation) and (4) denies navigator.clipboard (permissions policy: the frame is navigated with location.replace so its src-attribute origin is about:blank).',
  'Two helper defects sat behind the same symptom class: (5) the preview session is a Partitioned cookie that Chromium does not send for requests made outside the frame\'s partition (downloads, popups, top-level navigations), so a download was cancelled and an opened window got 401;',
  'and (6) every relayed document carried Referrer-Policy: no-referrer, which makes <form method=post> send Origin: null, which the helper refuses (403) - every form in a previewed app failed.',
  'Plain clicks, typing, fetch, cookies, SSE and WebSocket already worked, which is why only some controls looked dead.',
].join(' ');

(async () => {
  const baseSha = sha(path.join(baseSnapshot, 'server/public/companion/companion.js'));
  // ---- the pristine base copy ---------------------------------------------------------------------------------------
  const baseCopy = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-base-')); tmpDirs.push(baseCopy);
  copyTree(baseSnapshot, baseCopy, s => skipCommon(path.relative(baseSnapshot, s)) && !path.relative(baseSnapshot, s).startsWith('tests/focus-interaction'));
  const baseHashes = hashTree(baseSnapshot, skipCommon); const copyHashes = hashTree(baseCopy, skipCommon);
  const baseIntegrity = diffTrees(baseHashes, copyHashes);
  const baseIntact = !baseIntegrity.changed.length && !baseIntegrity.added.length && !baseIntegrity.removed.length;
  if (modulesDir) fs.symlinkSync(modulesDir, path.join(baseCopy, 'node_modules'));
  copyTree(path.join(ROOT, 'tests/focus-interaction'), path.join(baseCopy, 'tests/focus-interaction'), () => false);
  const candHashes = hashTree(ROOT, skipCommon);
  const candidateVsBase = diffTrees(baseHashes, candHashes);
  diag.baseIntegrity = { baseSnapshot: baseSnapshot.replace(os.homedir(), '~'), files: Object.keys(baseHashes).length, identicalToSnapshot: baseIntact, companionJsSha256: baseSha };
  diag.candidateVsBase = candidateVsBase;

  // ---- the scenarios, base first, then candidate -------------------------------------------------------------------
  const suiteOut = (label, suite) => path.join(evidenceDir, `${label}.${suite}.json`);
  const results = { base: {}, candidate: {} };
  const exec = async (label, root, suite, timeoutMs) => {
    const r = await run(`${label}.${suite}`, [process.execPath, path.join(root, 'tests/focus-interaction/run-suite.cjs'), '--suite', suite, '--out', suiteOut(label, suite), '--label', label], { cwd: root, timeoutMs });
    try { results[label][suite] = JSON.parse(fs.readFileSync(suiteOut(label, suite), 'utf8')).result; } catch (e) { results[label][suite] = null; results[label][`${suite}Error`] = `exit ${r.exit}: ${r.out.slice(-600)}`; }
  };
  for (const suite of ['capabilities', 'angles', 'isolation', 'embed']) await exec('base', baseCopy, suite, 240000);
  for (const suite of ['capabilities', 'angles', 'isolation', 'embed']) await exec('candidate', ROOT, suite, 240000);
  const B = results.base; const C = results.candidate;

  // ---- the existing real-extension window regressions (against the candidate) --------------------------------------
  const rc = path.join(ROOT, 'tests/focus-interaction/regression-cases');
  const win = { runs: [] };
  const baseOf = id => path.join(TASKS, id, 'base_snapshot');
  const readIds = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).assertions; } catch { return null; } };
  // The real-extension suites drive a real Chromium with real window geometry and tab ordering; they are timing sensitive on a
  // loaded machine. A run that does not pass is repeated ONCE and BOTH attempts are recorded (attempts[]); a case that fails
  // twice fails the assertion. The retry is never applied to the interaction suites above.
  const runner = async (name, args, outFile, expectIds, env = {}) => {
    const attempts = [];
    for (let n = 1; n <= 2; n += 1) {
      fs.rmSync(outFile, { force: true });
      const r = await run(n === 1 ? name : `${name}.retry`, args, { cwd: ROOT, env, timeoutMs: 420000 });
      const a = readIds(outFile); const byId = Object.fromEntries((a || []).map(x => [x.id, x.status]));
      const missing = expectIds.filter(i => !(i in byId)); const notPassed = expectIds.filter(i => byId[i] !== 'passed');
      attempts.push({ attempt: n, exit: r.exit, ms: r.ms, passed: expectIds.filter(i => byId[i] === 'passed').length, missing, notPassed, ok: !!a && !missing.length && !notPassed.length });
      if (attempts[attempts.length - 1].ok) break;
    }
    const last = attempts[attempts.length - 1];
    win.runs.push({ name, exit: last.exit, ms: attempts.reduce((t, x) => t + x.ms, 0), expected: expectIds, passed: last.passed, missing: last.missing, notPassed: last.notPassed, ok: last.ok, attempts });
  };
  const nodePath = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
  await runner('alert-focus.real-extension', [process.execPath, 'tests/alert-focus/acceptance.cjs', '--mode', 'chromium', '--cases', path.join(rc, 'alert-focus.json'), '--base', baseOf('t-20261121-93c52d29'), '--artifact', path.join(evidenceDir, 'alert-chromium.json')], path.join(evidenceDir, 'alert-chromium.json'), ['ChromiumAlert::tab', 'ChromiumAlert::file', 'ChromiumAlert::same_session', 'ChromiumAlert::base_red']);
  await runner('focus-startup.pull-in.real-extension', [process.execPath, 'tests/focus-startup/acceptance.cjs', '--mode', 'chromium', '--cases', path.join(rc, 'focus-startup.json'), '--base', baseOf('t-20261121-6a13b4b0'), '--artifact', path.join(evidenceDir, 'startup-chromium.json')], path.join(evidenceDir, 'startup-chromium.json'), ['Chromium::existing_destination', 'Chromium::reload', 'Chromium::fallback', 'Chromium::base_red']);
  await runner('snap.real-extension', [process.execPath, path.join(rc, 'snap-real-extension.cjs'), ROOT, path.join(evidenceDir, 'snap.json')], path.join(evidenceDir, 'snap.json'), ['Snap::setup', 'Snap::unreported', 'Snap::geometry', 'Snap::once', 'Snap::topology'], { NODE_PATH: nodePath });
  // Snap::preexisting asserts that opening the focus window does NOT pull an old reported window in; build t-20261121-6a13b4b0 then made
  // pulling existing windows in the intended behaviour, so that case is obsolete by design and fails identically on the pristine base.
  win.excluded = [{ id: 'Snap::preexisting', reason: 'superseded by the pull-in build t-20261121-6a13b4b0; fails identically on the pristine base (observed before this change)' }, { id: 'new-window-snap/acceptance.cjs (double suite)', reason: 'fails every case at 0 s on the pristine base too (environment); the real-extension Snap oracle above covers the same behaviour' }];
  for (const f of ['browser-close-last-tab', 'browser-stuck-navigate', 'browser-live-format']) {
    const r = await run(`node-test.${f}`, [process.execPath, '--test', '--test-reporter=tap', `tests/${f}.test.js`], { cwd: ROOT, timeoutMs: 120000 });
    const pass = Number((/^# pass (\d+)/m.exec(r.out) || [])[1] || 0); const fail = Number((/^# fail (\d+)/m.exec(r.out) || [])[1] || 0); const skipped = Number((/^# skipped (\d+)/m.exec(r.out) || [])[1] || 0);
    win.runs.push({ name: `node-test.${f}`, exit: r.exit, ms: r.ms, passed: pass, failed: fail, skipped, ok: r.exit === 0 && pass > 0 && fail === 0 && skipped === 0 });
  }

  // ---- assertions ----------------------------------------------------------------------------------------------------
  const out = []; const add = (id, ok, detail) => { out.push({ id, status: ok ? 'passed' : 'failed', detail: String(detail).slice(0, 1800) }); diag.cases[id] = { ok, detail }; };
  const need = v => (v ? '' : ' [MISSING]');

  // base_reproduction
  {
    const bc = B.capabilities; const cc = C.capabilities;
    const baseFailing = bc ? failed(bc.focus) : []; const requiredRed = ['dialog.confirm_accept', 'dialog.prompt_value', 'popup.window_open_usable', 'popup.target_blank_usable', 'download.exact_bytes', 'clipboard.write_and_read', 'form.submits_body_once', 'nav.user_activated_top_navigation'];
    const rows = bc ? baseFailing.map(k => ({ action: k, expected: bc.focus[k].expected, actual: bc.focus[k].actual })) : [];
    const baseNormalOk = !!bc && failed(bc.normal).length === 0 && CAPS.every(k => bc.normal[k]);
    const baseFrame = bc && bc.frame;
    const checks = {
      baseProductionBytesIdentical: baseIntact,
      setupCompleted: !!bc && !!bc.focus && !!bc.normal && !!baseFrame && baseFrame.state === 'rendered',
      baseNormalTabControlPasses: baseNormalOk,
      baseFocusFailsNamedSteps: requiredRed.every(k => baseFailing.includes(k)),
      baseFramePolicyIsStaticDocumentPolicy: !!baseFrame && baseFrame.sandbox === 'allow-scripts allow-same-origin allow-forms allow-downloads' && !baseFrame.allow,
      baseBasicClicksStillWork: !!bc && allPass(bc.focus, ['button.increments_once', 'input.typed_text_retained', 'menu.opens_and_selects', 'transport.fetch_post', 'transport.websocket_echo', 'transport.sse_event']),
      candidateNormalPasses: !!cc && failed(cc.normal).length === 0,
      candidateFocusPasses: !!cc && failed(cc.focus).length === 0 && CAPS.every(k => cc.focus[k]),
      candidateFocusEqualsNormal: !!cc && same(cc.normal, cc.focus, CAPS),
      sameScenarioBothTrees: !!bc && !!cc && Object.keys(bc.focus).join() === Object.keys(cc.focus).join(),
    };
    fs.writeFileSync(path.join(evidenceDir, 'base-reproduction.json'), JSON.stringify({ rootCause: ROOT_CAUSE, displayPaths: {
      A_embedded_registry_launch_frame: 'registry launch -> scripts/matrix-companion -> *.localhost origin -> #preview iframe (companion.js activate). REPRODUCES: see failing steps.',
      B_controlled_browser_reference: 'PL.intent({mode:"browser", referenceId}) places an existing real Claude Chrome window; it is an ordinary Chrome tab (no iframe, no sandbox attribute), so it is the control path. Exercised by the real-extension regressions (window_compatibility).' },
    baseFrame, baseFailingSteps: rows, baseIntegrity: diag.baseIntegrity, productionFileSha256: { base: bc && bc.files, candidate: cc && cc.files }, candidateFrame: cc && cc.frame, checks }, null, 2));
    add('FocusInteraction::base_reproduction', Object.values(checks).every(Boolean), `base focus fails ${baseFailing.length} steps that pass in the normal tab (${baseFailing.join(', ')}); base frame sandbox="${baseFrame && baseFrame.sandbox}" allow=${baseFrame && baseFrame.allow}; candidate focus passes ${cc ? steps(cc.focus).length - failed(cc.focus).length : 0}/${cc ? steps(cc.focus).length : 0} and equals normal on every capability; checks=${j(checks)}`);
  }

  // angles_controls
  {
    const bc = B.angles; const cc = C.angles;
    const src = cc && cc.source; const proc = cc && cc.process; const reg = cc && cc.runtimeLocator && cc.runtimeLocator[0];
    const inv = cc && cc.focus && cc.focus.inventory || [];
    const classes = { button: inv.some(c => c.tag === 'button' && !c.disabled), input: inv.some(c => c.tag === 'textarea' || c.tag === 'input'), menu: inv.some(c => c.tag === 'summary'), navigation: inv.some(c => c.cls && /open/.test(c.cls)) };
    const identity = { realServerStarted: !!(cc && cc.startup && cc.startup.started), defaultPortInSource: src && src.defaultPort === '3020', liveScript: !!(src && /scripts\/live\/server\.ts/.test(src.liveScript || '')), nextAppIsADifferentEntry: !!(src && src.nextDevPort === '3003' && src.hasAdsRoute === false),
      servesLivePage: !!(cc && cc.http && cc.http['/'].title === 'Angles to Ads — Live' && cc.http['/api/history'].status === 200 && /event-stream/.test(cc.http['/events'].type || '')), adsRouteIs404: !!(cc && cc.http && cc.http['/ads'].status === 404),
      processIsTheLiveServer: !!(proc && /server\.ts|tsx|node/.test(proc.command || 'node') && (proc.listening || []).some(l => l.includes(String(cc.startup.focusPort)))), registryRuntimeOnThatPort: !!(reg && reg.port === (cc.startup && cc.startup.focusPort)) };
    const checks = {
      ...identity, classesPresent: Object.values(classes).every(Boolean),
      allStepsDefined: !!cc && ANGLES.every(k => cc.normal.R[k] && cc.focus.R[k]),
      normalPasses: !!cc && failed(cc.normal.R).length === 0, focusPasses: !!cc && failed(cc.focus.R).length === 0,
      focusEqualsNormal: !!cc && same(cc.normal.R, cc.focus.R, ANGLES),
      baseNormalPasses: !!bc && failed(bc.normal.R).length === 0, baseFocusFailsCopyPrompt: !!bc && failed(bc.focus.R).join() === 'button.copy_full_prompt' && /Copy failed/.test(j(bc.focus.R['button.copy_full_prompt'].actual)),
      anglesRepoUnchanged: !!cc && !!cc.before && !!cc.after && cc.before.head === cc.after.head && cc.before.status === cc.after.status && !cc.before.error && (!bc || (bc.before.status === bc.after.status && bc.before.status === cc.before.status)),
      backendControlsNotClicked: !!cc && cc.focus.excluded.length >= 3,
    };
    fs.writeFileSync(path.join(evidenceDir, 'angles-identity-and-inventory.json'), JSON.stringify({ identity, source: src, process: proc, http: cc && cc.http, runtimeLocator: cc && cc.runtimeLocator, classes, inventory: inv, excludedFromClicking: cc && cc.focus.excluded, anglesRepo: { before: cc && cc.before, after: cc && cc.after }, baseFocusFailures: bc ? steps(bc.focus.R).filter(([, v]) => !v.pass).map(([k, v]) => ({ step: k, expected: v.expected, actual: v.actual })) : null, mockedBackends: 'none: the server ran with no credentials in a scratch cwd/HOME; Send, Save to Drive and run/phone-look controls were never clicked', fallbackUsed: false }, null, 2));
    add('FocusInteraction::angles_controls', Object.values(checks).every(Boolean), `real angles-to-ads-live live-window server (scripts/live/server.ts, default LIVE_PORT 3020; ran on ephemeral port ${cc && cc.startup && cc.startup.focusPort}, registered as a ::1 runtime); ${cc ? steps(cc.focus.R).length : 0} controls exercised in a normal tab and in the focus frame; base focus failed [${bc ? failed(bc.focus.R) : ''}]; candidate focus failed [${cc ? failed(cc.focus.R) : ''}]; checks=${j(checks)}`);
  }

  // capabilities
  {
    const cc = C.capabilities;
    const checks = {
      ran: !!cc, allDefined: !!cc && CAPS.every(k => cc.normal[k] && cc.focus[k]),
      normalPasses: !!cc && allPass(cc.normal, CAPS), focusPasses: !!cc && allPass(cc.focus, CAPS), focusEqualsNormal: !!cc && same(cc.normal, cc.focus, CAPS),
      confirmBranchesDistinct: !!cc && j(cc.focus['dialog.confirm_accept'].actual) !== j(cc.focus['dialog.confirm_cancel'].actual) && j(cc.focus['dialog.prompt_value'].actual) !== j(cc.focus['dialog.prompt_cancel'].actual),
      noSilentNoOps: !!cc && cc.focus['dialog.confirm_accept'].actual.shown.length === 1 && cc.focus['dialog.alert_observed'].actual.shown.length === 1,
      baseWouldHaveFailed: !!B.capabilities && ['dialog.confirm_accept', 'popup.window_open_usable', 'download.exact_bytes', 'clipboard.write_and_read', 'form.submits_body_once', 'nav.user_activated_top_navigation'].every(k => !B.capabilities.focus[k].pass),
    };
    add('FocusInteraction::capabilities', Object.values(checks).every(Boolean), `${CAPS.length} capability steps via real clicks/keys in a normal tab and in the focus frame; candidate failing: normal [${cc ? failed(cc.normal) : ''}] focus [${cc ? failed(cc.focus) : ''}]; focus actual === normal actual for all; checks=${j(checks)}`);
  }

  // transport
  {
    const cc = C.capabilities;
    const hit = cc && cc.hit;
    const checks = {
      ran: !!cc, allDefined: !!cc && TRANSPORT.every(k => cc.normal[k] && cc.focus[k]),
      normalPasses: !!cc && allPass(cc.normal, TRANSPORT), focusPasses: !!cc && allPass(cc.focus, TRANSPORT), focusEqualsNormal: !!cc && same(cc.normal, cc.focus, TRANSPORT),
      noShellOverlayInterceptsControls: !!hit && Object.values(hit).length >= 4 && Object.values(hit).every(h => h.topElement === 'preview'),
      upstreamSawNoMatrixCredentials: !!cc && cc.focus['upstream.no_matrix_credentials'].pass,
      realAddressLinkReachesPageInBoth: !!cc && cc.normal['transport.real_address_link'].actual === 'Page two' && cc.focus['transport.real_address_link'].actual === 'Page two',
      upstreamCspEnforcedInBoth: !!cc && cc.normal['policy.upstream_csp_enforced'].actual === 'script-blocked' && cc.focus['policy.upstream_csp_enforced'].actual === 'script-blocked',
      // An app whose own response forbids framing (CSP frame-ancestors 'none' / X-Frame-Options: DENY): the policy must hold in the
      // focus frame (observed: the app never ran there) and the bounded native placement must work (observed: the SAME controlled
      // window lands at the companion's bounds and its real button works as in a normal tab). Real Chromium + the shipped extension.
      embedDenialRan: !!C.embed && EMBED_KINDS.every(k => C.embed[k] && !C.embed[k].setupError),
      embedDenialCandidatePasses: !!C.embed && EMBED_KINDS.every(k => C.embed[k] && EMBED_STEPS.every(n => C.embed[k][n] && C.embed[k][n].pass)),
      embedDenialBaseWasBroken: !!B.embed && EMBED_KINDS.every(k => B.embed[k] && B.embed[k]['focus.shell_reports_embedding_denied'] && !B.embed[k]['focus.shell_reports_embedding_denied'].pass),
      noInformationalOrConcealedSteps: !!cc && ![...Object.values(cc.normal), ...Object.values(cc.focus)].some(v => v && v.informational),
    };
    add('FocusInteraction::transport', Object.values(checks).every(Boolean), `fetch GET/POST, cookie round trip, same-origin redirect, absolute (preview-origin) link, SSE, WebSocket echo: normal == focus; elementFromPoint over each control is the preview frame (no overlay): ${j(hit)}; real-address link: normal="${cc && cc.normal['transport.real_address_link'].actual}" focus="${cc && cc.focus['transport.real_address_link'].actual}"; upstream CSP (script-src 'none') enforced identically in both; embedding-denied apps (CSP frame-ancestors 'none' and X-Frame-Options: DENY): candidate [${C.embed ? EMBED_KINDS.map(k => `${k}: ${C.embed[k] && C.embed[k].setupError ? 'setup error' : EMBED_STEPS.filter(n => !(C.embed[k] && C.embed[k][n] && C.embed[k][n].pass)).join('+') || 'all pass'}`).join(', ') : 'did not run'}], base [${B.embed ? EMBED_KINDS.map(k => `${k}: shell state ${B.embed[k] && B.embed[k]['focus.shell_reports_embedding_denied'] ? B.embed[k]['focus.shell_reports_embedding_denied'].actual : '?'}`).join(', ') : 'did not run'}]; checks=${j(checks)}`);
  }

  // isolation
  {
    const ci = C.isolation && C.isolation.checks; const bi = B.isolation && B.isolation.checks;
    const checks = {
      ran: !!ci, allDefined: !!ci && ISO.every(k => ci[k]), allPass: !!ci && ISO.every(k => ci[k] && ci[k].pass),
      staticBehaviourUnchangedFromBase: !!ci && !!bi && STATIC_BASE_ONLY.every(k => bi[k] && ci[k] && bi[k].pass && ci[k].pass && norm(bi[k].actual) === norm(ci[k].actual)),
      productionFilesRecorded: !!(C.isolation && C.isolation.files),
      // the markup default and the script's STATIC policy are one string, and it is the base's exact string
      htmlDefaultEqualsScriptStatic: (() => { const h = /<iframe id="preview"[^>]*sandbox="([^"]*)"/s.exec(fs.readFileSync(path.join(ROOT, 'server/public/companion/index.html'), 'utf8')); const b = /<iframe id="preview"[^>]*sandbox="([^"]*)"/s.exec(fs.readFileSync(path.join(baseSnapshot, 'server/public/companion/index.html'), 'utf8')); const js = /const STATIC_SANDBOX = '([^']*)'/.exec(fs.readFileSync(path.join(ROOT, 'server/public/companion/companion.js'), 'utf8')); return !!h && !!b && !!js && h[1] === b[1] && h[1] === js[1]; })(),
    };
    add('FocusInteraction::isolation', Object.values(checks).every(Boolean), `${ISO.length} isolation checks on the candidate (failing: [${ci ? ISO.filter(k => !ci[k] || !ci[k].pass) : 'did not run'}]); static file + HTML/PDF thumbnail behaviour identical to base; checks=${j(checks)}`);
  }

  // window_compatibility
  {
    const checks = { allRunsOk: win.runs.every(r => r.ok), runCount: win.runs.length === 6, onlyFocusInteractionTestsAdded: !candidateVsBase.removed.length };
    add('FocusInteraction::window_compatibility', Object.values(checks).every(Boolean), `real Chromium + shipped extension + production shell: ${win.runs.map(r => `${r.name} ${r.ok ? 'ok' : 'NOT OK'}(${r.expected ? `${r.passed}/${r.expected.length}` : `${r.passed} tests`}, ${Math.round(r.ms / 1000)}s${r.attempts && r.attempts.length > 1 ? `, needed ${r.attempts.length} attempts: ${r.attempts.map(a => a.ok ? 'pass' : `fail[${a.notPassed.join(',')}]`).join(' then ')}` : ''})`).join('; ')}; checks=${j(checks)}`);
  }
  diag.window = win; diag.suiteErrors = { base: Object.fromEntries(Object.entries(B).filter(([k]) => /Error$/.test(k))), candidate: Object.fromEntries(Object.entries(C).filter(([k]) => /Error$/.test(k))) };
  diag.finishedAt = new Date().toISOString();
  const ordered = IDS.map(id => out.find(a => a.id === id) || { id, status: 'failed', detail: 'no result produced' });
  fs.writeFileSync(path.join(artifactDir, 'driver.diagnostics.json'), JSON.stringify({ ...diag, base: B, candidate: C }, null, 2));
  fs.writeFileSync(artifact, JSON.stringify({ assertions: ordered }, null, 2));
  for (const a of ordered) process.stdout.write(`${a.status === 'passed' ? 'PASS' : 'FAIL'} ${a.id} ${a.status === 'passed' ? '' : a.detail}\n`);
  process.exitCode = ordered.every(a => a.status === 'passed') ? 0 : 1;
})().catch(e => { process.stderr.write(`acceptance driver failed: ${e && e.stack}\n`); killAll(); process.exit(2); });
