'use strict';
// protocol, opener, setup and regression integration cases.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const L = require('./lib.cjs');
const P = require(path.join(L.ROOT, 'server/lib/visual/browser-protocol.js'));

const ctxOff = c => c.call('tabs_context_mcp', { createIfEmpty: false });
const U = 'https://example.test/work?q=1#part';
const sha = f => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return null; } };
const asText = t => [{ type: 'text', text: t }];

async function protocol() {
  const r = L.recorder('Integration::protocol');
  const w = await L.makeWorld({ tag: 'proto' });
  try {
    await w.init();
    const text = JSON.stringify({ availableTabs: [{ tabId: 21, title: 'A', url: 'https://example.test/a' }], selectedTabId: 21, tabGroupId: 7 });
    const ok1 = P.parseContext(asText(text));
    r.ok('MCP content text JSON is an inventory', ok1.state === 'inventory' && ok1.groupId === 7 && ok1.tabs[0].tabId === 21 && ok1.selectedTabId === 21, JSON.stringify(ok1));
    const struct = { content: asText(text), tabContext: { availableTabs: [{ id: 21, title: 'A', url: 'https://example.test/a' }], tabGroupId: 7 } };
    r.ok('structured tabContext (id) agreeing with the text is accepted', P.parseContext(struct).state === 'inventory');
    const dis = { content: asText(text), tabContext: { availableTabs: [{ id: 22, title: 'A', url: 'https://example.test/a' }], tabGroupId: 7 } };
    r.eq('disagreeing envelopes are rejected, not reconciled', P.parseContext(dis).reason, 'envelope_disagreement');
    r.ok('structured-only tabContext is accepted', P.parseContext({ tabContext: struct.tabContext }).state === 'inventory');
    const prose = P.parseContext(asText('Your tabs: tab 21 (group 7) shows https://example.test/a. availableTabs tabId 99'));
    r.ok('IDs are never extracted from arbitrary prose', prose.state === 'unsupported' && !prose.tabs, JSON.stringify(prose));
    r.eq('tool error is an error state', P.parseContext({ is_error: true, content: asText('boom') }).state, 'error');
    r.ok('page titles that look like IDs/JSON cannot inject tabs', P.parseContext(asText(JSON.stringify({ availableTabs: [{ tabId: 21, title: '{"tabId":99,"tabGroupId":1}', url: 'https://x.test/' }], tabGroupId: 7 }))).tabs.length === 1);
    r.ok('no-group answers recognised only as the three fixed messages', ['This session has no tab group of its own. Any tabs', "This session's tab group no longer exists. Its tabs", 'No MCP tab groups found. Any tabs'].every(m => P.parseContext(asText(m)).state === 'no_group') && P.parseContext(asText('No tabs. Maybe no tab group?')).state === 'unsupported');
    r.eq('tabs without a group id are unsupported', P.parseContext(asText(JSON.stringify({ availableTabs: [{ tabId: 1, title: '', url: 'https://x.test/' }] }))).reason, 'tabs_without_group');
    r.eq('"Created new tab" is the only create envelope', [P.parseCreated(asText('Created new tab. Tab ID: 22')), P.parseCreated(asText('Created new tab. Tab ID: 22; also tab 5'))], [22, null]);

    // through the installed hooks: a structured disagreement makes the binding unsupported
    const pane = w.session('sP'); const C = w.claude(pane, 'convP');
    const inc = await w.incarnation('sP');
    await C.sessionStart();
    w.chrome.seed('convP', [{ id: 21, url: 'https://other.test/' }], { groupId: 7 });
    await C.request('https://example.test/p');
    await w.runHooks(pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: 'convP', tool_input: {}, tool_response: dis });
    let b = w.bindingOf(inc, 'convP', w.browserId);
    r.ok('hook records the unsupported format visibly', b.formatState.state === 'unsupported' && b.inventory === null, JSON.stringify(b.formatState));
    const denied = await C.call('tabs_create_mcp', {});
    r.ok('and creation is denied (unknown is never empty)', denied.denied === true && /format Matrix does not recognise/.test(denied.reason), JSON.stringify(denied));
    // bounded data
    const big = 'T'.repeat(10000); const bigUrl = `https://example.test/${'u'.repeat(5000)}`;
    await w.runHooks(pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: 'convP', tool_input: {}, tool_response: asText(JSON.stringify({ availableTabs: [{ tabId: 21, title: big, url: bigUrl }, { tabId: 22, title: '<img src=x onerror=window.__xss=1>', url: 'https://example.test/x' }], tabGroupId: 7 })) });
    b = w.bindingOf(inc, 'convP', w.browserId);
    r.ok('stored URLs and titles are bounded', b.inventory && b.inventory.tabs.every(t => t.title.length <= 200 && t.url.length <= 2048), JSON.stringify(b.inventory && b.inventory.tabs.map(t => [t.title.length, t.url.length])));
    // successful creation requires a fresh context before any further action
    await C.call('tabs_context_mcp', { createIfEmpty: false });
    const c1 = await C.call('tabs_create_mcp', {});
    r.ok('create permitted once for a different origin', c1.denied === false && w.chrome.count('tab.create') === 1, JSON.stringify(c1));
    const bAfter = w.bindingOf(inc, 'convP', w.browserId);
    r.ok('after a create result the inventory is withdrawn until a fresh context', bAfter.inventory === null && bAfter.intent.op.state === 'reserved', JSON.stringify(bAfter.intent.op));
    // The tab id the create RETURNED may be navigated at once (Flow::create_hook covers that); any other tab - here the
    // earlier, now unobserved tab 21 - stays unowned until a fresh context.
    const early = await C.call('navigate', { url: 'https://example.test/p', tabId: 21 });
    r.ok('acting on any other tab before the refresh is denied', early.denied === true, JSON.stringify(early));
    await ctxOff(C);
    r.eq('the refresh confirms the effect', w.bindingOf(inc, 'convP', w.browserId).intent.op.state, 'confirmed');
    // exact tool names only
    const rev = w.state().rev;
    const outs = [];
    for (const [ev, tool] of [['PreToolUse', `${L.PREFIX}computer`], ['PreToolUse', `${L.PREFIX}tabs_close_mcp`], ['PreToolUse', 'Bash'], ['PreToolUse', 'Write'], ['PreToolUse', `${L.PREFIX}tabs_create_mcp_extra`], ['PostToolUse', `${L.PREFIX}read_page`]]) {
      const res = await w.runHooks(pane, ev, tool, { session_id: 'convP', tool_input: { file_path: '/tmp/x.html', createIfEmpty: true } }, { force: true });
      outs.push(...res.map(x => x.stdout.trim()));
    }
    r.ok('unrelated tools: no output and no state change even if the matcher is bypassed', outs.every(o => o === '') && w.state().rev === rev, JSON.stringify(outs));
    // file-evidence hooks are untouched and still silent
    let same = true;
    for (const f of ['hooks/matrix-visual-dispatch.js', 'hooks/matrix-visual-evidence.js', 'hooks/matrix-evidence.js']) {
      let head = null; try { head = execFileSync('git', ['show', `HEAD:${f}`], { cwd: L.ROOT, encoding: 'utf8' }); } catch { head = null; }
      if (head !== null && head !== fs.readFileSync(path.join(L.ROOT, f), 'utf8')) same = false;
    }
    r.ok('existing file-evidence hooks are byte-identical to the base', same);
    const vis = spawnSync(process.execPath, [path.join(L.ROOT, 'hooks/matrix-visual-dispatch.js')], { input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: '/tmp/none.html' } }), env: { ...process.env, ...w.baseEnv, TMUX: '', TMUX_PANE: '' }, encoding: 'utf8' });
    r.ok('the observer still prints nothing and exits 0', vis.status === 0 && vis.stdout === '', JSON.stringify(vis));
    // no allow, no updatedInput, no synthetic result anywhere in everything hooks ever printed
    let bad = null; let denyCount = 0;
    for (const o of w.hookOutputs) {
      for (const line of o.stdout.split('\n').filter(Boolean)) {
        let j; try { j = JSON.parse(line); } catch { bad = `non-JSON stdout: ${line.slice(0, 80)}`; continue; }
        const h = j.hookSpecificOutput || {};
        if (h.permissionDecision === 'deny') denyCount += 1;
        else if (h.permissionDecision !== undefined) bad = `unexpected decision ${h.permissionDecision}`;
        if (/updatedInput|tool_response|"allow"|"continue"|"decision"/.test(line)) bad = `forbidden field in ${line.slice(0, 100)}`;
      }
    }
    r.ok(`all hook output (${w.hookOutputs.length} runs, ${denyCount} denials) is deny-only or SessionStart context`, bad === null && denyCount > 0, bad);
    const srcs = ['hooks/matrix-browser-handlers.js', 'hooks/matrix-browser-dispatch.js', 'server/lib/visual/browser-gate.js'].map(f => fs.readFileSync(path.join(L.ROOT, f), 'utf8')).join('\n');
    r.ok('source never emits permissionDecision "allow" or updatedInput', !/permissionDecision['"]?\s*:\s*['"](allow|ask)/.test(srcs) && !/updatedInput\s*:/.test(srcs));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await w.close(); }
  return { ...r.result(), subs: r.subs };
}

async function opener() {
  const r = L.recorder('Integration::opener');
  const w = await L.makeWorld({ tag: 'opener' });
  const realLegacy = path.join(os.homedir(), '.claude', 'hooks', 'matrix_open.sh');
  const legacyBefore = sha(realLegacy);
  try {
    await w.init();
    const shim = path.join(w.tmpHome, 'shim'); fs.mkdirSync(shim);
    const shimLog = path.join(w.tmpHome, 'shim.log');
    for (const n of ['open', 'osascript', 'xdg-open', 'google-chrome', 'chromium']) { fs.writeFileSync(path.join(shim, n), `#!/bin/sh\necho "${n} $*" >> '${shimLog}'\n`, { mode: 0o755 }); }
    const shimEnv = { PATH: `${shim}:${process.env.PATH}`, BROWSER: path.join(shim, 'open') };
    const pane = w.session('sO'); const C = w.claude(pane, 'convO');
    await C.sessionStart();
    const inc = await w.incarnation('sO');
    w.chrome.seed('convO', [{ id: 21, url: U }], { groupId: 7 });
    await ctxOff(C);
    const open = (args, env = pane.env) => w.cli(L.OPEN_CLI, args, { env: { ...env, ...shimEnv } });
    const controlled = async () => (await w.refs(inc)).json.references;
    const o1 = await open([U]);
    r.ok('exact controlled URL: shown/selected in the focus window', o1.code === 0 && /SHOWN/.test(o1.stdout) && /tab 21/.test(o1.stdout), o1.stdout + o1.stderr);
    const o2 = await open([U]);
    const refs = await controlled();
    r.ok('repeating the exact URL: still one reference, no duplicate', o2.code === 0 && refs.filter(x => x.kind === 'controlled').length === 1 && refs.length === 1, JSON.stringify(refs.map(x => x.kind)));
    const same = 'https://example.test/else?z=1#h';
    const o3 = await open([same]);
    const ref3 = (await controlled()).find(x => x.kind === 'controlled');
    r.ok('same origin: requested destination recorded, confirmed URL unchanged', o3.code === 0 && /REQUEST/.test(o3.stdout) && ref3.requestedUrl === same && ref3.confirmedUrl === U, JSON.stringify(ref3) + o3.stdout);
    r.ok('...the Claude navigation workflow is requested (this tool never drives the browser)', /navigate with tabId 21/.test(o3.stdout) && w.chrome.count('tab.navigate') === 0, o3.stdout);
    await open([same]);
    r.eq('repeat same-origin request: no duplicate reference', (await controlled()).length, 1);
    const ext = 'https://brand-new.test/page';
    const o4 = await open([ext]);
    const refs4 = await controlled();
    const xr = refs4.find(x => x.kind === 'external');
    r.ok('uncontrolled URL: plainly external reference, not a controlled tab', o4.code === 0 && /EXTERNAL/.test(o4.stdout) && xr && xr.status === 'external' && xr.tabId === null && xr.confirmedUrl === null, JSON.stringify(refs4));
    r.eq('no native window or tab created by any open', [w.chrome.count('window.create'), w.chrome.count('tab.create')], [0, 0]);
    // multi-URL reports each outcome
    const multi = await open([U, 'https://other-one.test/', 'not a url']);
    r.ok('multi-URL: every outcome reported; failure makes exit non-zero', multi.code === 1 && /SHOWN/.test(multi.stdout) && /EXTERNAL/.test(multi.stdout) && /FAILED\s+not a url/.test(multi.stdout), multi.stdout);
    const bad = await open(['javascript:alert(1)']);
    r.ok('invalid scheme fails visibly', bad.code === 1 && /FAILED/.test(bad.stdout), bad.stdout);
    // absent / ambiguous / unknown instance / unavailable companion
    const none = await w.cli(L.OPEN_CLI, [U], { env: { TMUX: '', TMUX_PANE: '', ...shimEnv } });
    r.ok('no binding: error, nothing guessed', none.code === 1 && /no_binding/.test(none.stderr), none.stderr);
    const C2 = w.claude(pane, 'convO2'); await C2.sessionStart();
    const amb = await open([U]);
    r.ok('ambiguous conversation: error', amb.code === 1 && /ambiguous_conversation/.test(amb.stderr), amb.stderr);
    const named = await open(['--conversation', 'convO', U]);
    r.ok('explicit conversation resolves the ambiguity', named.code === 0, named.stdout + named.stderr);
    const sock2 = path.join(w.tmpHome, 'o.sock');
    execFileSync('tmux', ['-S', sock2, 'new-session', '-d', '-s', 'foreign2', 'sleep 600']);
    const pid2 = execFileSync('tmux', ['-S', sock2, 'display-message', '-p', '#{pid}'], { encoding: 'utf8' }).trim();
    const pn2 = execFileSync('tmux', ['-S', sock2, 'list-panes', '-t', '=foreign2', '-F', '#{pane_id}'], { encoding: 'utf8' }).trim();
    const unk = await open(['--conversation', 'convO', U], { TMUX: `${sock2},${pid2},0`, TMUX_PANE: pn2 });
    spawnSync('tmux', ['-S', sock2, 'kill-server']);
    r.ok('unknown instance: error', unk.code === 1 && /unknown_instance/.test(unk.stderr), unk.stderr);
    const explicitBad = await w.cli(L.OPEN_CLI, ['--home', w.env.home, '--port', String(w.env.port), '--incarnation', `si_${'0'.repeat(32)}`, U], { env: { TMUX: '', TMUX_PANE: '', ...shimEnv } });
    r.ok('explicit but dead binding is refused by Matrix', explicitBad.code === 1, explicitBad.stdout + explicitBad.stderr);
    const explicitOk = await w.cli(L.OPEN_CLI, ['--home', w.env.home, '--port', String(w.env.port), '--incarnation', inc, '--conversation', 'convO', U], { env: { TMUX: '', TMUX_PANE: '', ...shimEnv } });
    r.ok('explicit validated binding works outside a pane', explicitOk.code === 0, explicitOk.stdout + explicitOk.stderr);
    const map = JSON.parse(fs.readFileSync(w.mapping, 'utf8')); const good = JSON.stringify(map);
    map.instances[0].port = 1; fs.writeFileSync(w.mapping, JSON.stringify(map));
    const down = await open(['--conversation', 'convO', U]);
    fs.writeFileSync(w.mapping, good);
    r.ok('Matrix unreachable: visible failure', down.code === 1 && /not reachable/.test(down.stderr), down.stderr);
    r.ok('no browser/opener process was invoked by any failure or success path', !fs.existsSync(shimLog) || fs.readFileSync(shimLog, 'utf8').trim() === '', fs.existsSync(shimLog) ? fs.readFileSync(shimLog, 'utf8') : '');
    // legacy destination migration, only at a temporary path
    const dest = path.join(w.tmpHome, 'legacy dir', 'matrix_open.sh'); fs.mkdirSync(path.dirname(dest));
    const original = '#!/bin/sh\necho legacy-append-tab "$@"\n'; fs.writeFileSync(dest, original, { mode: 0o755 });
    const i1 = await w.setup(['install-opener', '--destination', dest]);
    const wrapped = fs.readFileSync(dest, 'utf8');
    r.ok('install-opener wraps matrix-open and backs up the old file', i1.code === 0 && /matrix-open/.test(wrapped) && fs.readFileSync(`${dest}.matrix-backup`, 'utf8') === original, i1.stderr);
    const i2 = await w.setup(['install-opener', '--destination', dest]);
    r.ok('install is idempotent (backup keeps the ORIGINAL file)', i2.code === 0 && fs.readFileSync(`${dest}.matrix-backup`, 'utf8') === original && fs.readFileSync(dest, 'utf8') === wrapped);
    const viaWrapper = spawnSync('/bin/sh', [dest, 'not a url'], { env: { ...process.env, ...w.baseEnv, TMUX: '', TMUX_PANE: '', ...shimEnv }, encoding: 'utf8' });
    r.ok('the wrapper routes legacy calls to matrix-open (and fails visibly)', viaWrapper.status === 1 && /matrix-open/.test(viaWrapper.stderr), viaWrapper.stderr);
    const u1 = await w.setup(['uninstall-opener', '--destination', dest]);
    r.ok('uninstall restores the original bytes', u1.code === 0 && fs.readFileSync(dest, 'utf8') === original && !fs.existsSync(`${dest}.matrix-backup`));
    const u2 = await w.setup(['uninstall-opener', '--destination', dest]);
    r.ok('uninstall twice is a no-op', u2.code === 0 && fs.readFileSync(dest, 'utf8') === original);
    r.ok('the real ~/.claude opener was never touched', sha(realLegacy) === legacyBefore);
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await w.close(); }
  return { ...r.result(), subs: r.subs };
}

async function setup() {
  const r = L.recorder('Integration::setup');
  const w = await L.makeWorld({ tag: 'setup' });
  const real = [path.join(os.homedir(), '.claude', 'settings.json'), path.join(os.homedir(), '.config', 'matrix-visual', 'dispatch.json')];
  const realBefore = real.map(sha);
  try {
    await w.pairProducer();
    const b = await w.pairBrowser();
    // capture hook first (existing feature), then browser reuse on top
    const cap = await w.setup(['install', '--home', w.env.home, '--port', String(w.env.port), '--tmux-socket', w.env.sock, '--settings', w.settings, '--dispatch-config', w.mapping]);
    r.ok('capture install still works', cap.code === 0, cap.stderr);
    const S0 = JSON.parse(fs.readFileSync(w.settings, 'utf8'));
    const st0 = JSON.parse((await w.setup(['status', '--home', w.env.home, '--port', String(w.env.port), '--settings', w.settings, '--dispatch-config', w.mapping, '--json'])).stdout);
    r.ok('before opt-in: browser reuse is not configured', st0.browser.configured.enabled === false);
    w.browserId = b.browserId;
    const i1 = await w.installBrowser(b.browserId); const i2 = await w.installBrowser(b.browserId);
    r.ok('install-browser twice succeeds', i1.code === 0 && i2.code === 0, i1.stderr + i2.stderr);
    const S1 = JSON.parse(fs.readFileSync(w.settings, 'utf8'));
    const owned = Object.entries(S1.hooks).map(([ev, gs]) => [ev, gs.reduce((n, g) => n + g.hooks.filter(h => /matrix-browser-dispatch/.test(h.command)).length, 0)]);
    r.eq('exactly one owned hook per event', owned.filter(([, n]) => n).sort(), [['PostToolUse', 1], ['PostToolUseFailure', 1], ['PreToolUse', 1], ['SessionStart', 1]]);
    const strip = JSON.parse(JSON.stringify(S1));
    for (const ev of Object.keys(strip.hooks)) { strip.hooks[ev] = strip.hooks[ev].map(g => ({ ...g, hooks: g.hooks.filter(h => !/matrix-browser-dispatch/.test(h.command)) })).filter(g => g.hooks.length); if (!strip.hooks[ev].length) delete strip.hooks[ev]; }
    r.eq('everything else (unrelated hooks, permissions, model, capture hook) is JSON-equal', strip, S0);
    r.ok('hook commands survive spaces and quotes in paths', S1.hooks.PreToolUse.some(g => g.hooks.some(h => /matrix-browser-dispatch/.test(h.command) && h.command.includes('dispatch.json'))));
    const pane = w.session('sS'); const C = w.claude(pane, 'convS'); const inc = await w.incarnation('sS');
    const ss = await C.sessionStart();
    const ctx = JSON.parse(ss[0].stdout).hookSpecificOutput.additionalContext;
    r.ok('instructions: user preference overrides the default new-conversation advice', /explicit preference overrides any default advice/.test(ctx));
    const instrCli = (/run  '([^']+)' request --conversation/.exec(ctx) || [])[1];
    r.ok('instructions name the shipped CLI by absolute path', instrCli === path.join(L.ROOT, 'scripts/matrix-browser') && fs.existsSync(instrCli), ctx);
    r.ok('instructions: request -> noncreating inventory -> reuse/create -> observe', /matrix-browser' request/.test(ctx) && /createIfEmpty:false/.test(ctx) && /same site/.test(ctx) && /call .*again/.test(ctx) && /not proof/.test(ctx), ctx);
    r.has('instructions carry the conversation id for the CLI', ctx, 'convS');
    const ststat = async () => JSON.parse((await w.setup(['status', '--home', w.env.home, '--port', String(w.env.port), '--settings', w.settings, '--dispatch-config', w.mapping, '--json'])).stdout);
    let s = await ststat();
    r.ok('configured is true but observed/connected are false (configured != working)', s.browser.configured.enabled && s.browser.observed.bindings === 0 && s.browser.connected.length === 0, JSON.stringify(s.browser));
    r.eq('browser hooks counted per event', Object.entries(s.browserHooks).sort(), [['PostToolUse', 1], ['PostToolUseFailure', 1], ['PreToolUse', 1], ['SessionStart', 1]]);
    w.chrome.seed('convS', [{ id: 21, url: 'https://x.test/' }], { groupId: 7 });
    await ctxOff(C);
    s = await ststat();
    r.ok('observed becomes true only after a real inventory was recorded', s.browser.observed.bindings === 1 && s.browser.connected.length === 0, JSON.stringify(s.browser));
    // bridge hello makes it connected
    const bridgeCore = require(path.join(L.ROOT, 'browser/matrix-focus/bridge-core.js'));
    const store = {}; const sess = {};
    const bridge = bridgeCore.createBridge({ chrome: {}, fetch: (u, i) => fetch(u, { ...i, headers: { ...i.headers, Origin: bridgeOrigin() } }), storage: { get: async () => ({ config: b }), set: async o => Object.assign(store, o), getSession: async k => ({ bootId: sess.bootId }), setSession: async o => Object.assign(sess, o) } });
    await bridge.loadConfig();
    const hello = await bridge.hello();
    s = await ststat();
    r.ok('connected becomes true once the bridge has said hello', hello.ok && s.browser.connected.length === 1, JSON.stringify([hello, s.browser.connected]));
    w.chrome.garbageContext = true; await ctxOff(C); w.chrome.garbageContext = false;
    s = await ststat();
    r.ok('unsupported format is reported separately', s.browser.unsupported.length === 1 && /unsupported format/.test(s.browser.notes.join(' ')), JSON.stringify(s.browser.unsupported));
    // paths with spaces/quotes in URL arguments: no shell interpolation
    await ctxOff(C);
    const weird = "https://example.test/a b?x='1'&y=\"2\"$(touch /tmp/pwned)#f";
    const rq = await C.request(weird, ['--json']);
    const rqj = JSON.parse(rq.stdout || '{}');
    r.ok('quotes, spaces and shell metacharacters in a URL are data, not shell', rq.code === 0 && rqj.ok && !fs.existsSync('/tmp/pwned') && rqj.url === new URL(weird).href, rq.stdout + rq.stderr);
    // disable
    const un = await w.setup(['uninstall-browser', '--home', w.env.home, '--settings', w.settings]);
    const S2 = JSON.parse(fs.readFileSync(w.settings, 'utf8'));
    r.ok('uninstall-browser restores the exact earlier settings (capture hook intact)', un.code === 0 && JSON.stringify(S2) === JSON.stringify(S0), JSON.stringify(S2).slice(0, 300));
    const off = await w.runHooks(pane, 'PreToolUse', `${L.PREFIX}tabs_create_mcp`, { session_id: 'convS', tool_input: {} }, { force: true });
    r.ok('with the hooks gone nothing is gated', off.length === 0);
    const direct = spawnSync(process.execPath, [path.join(L.ROOT, 'hooks/matrix-browser-dispatch.js')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: `${L.PREFIX}tabs_create_mcp`, session_id: 'convS', tool_input: {} }), env: { ...process.env, ...w.baseEnv, ...pane.env }, encoding: 'utf8' });
    r.ok('even a stray invocation does nothing once disabled (config removed)', direct.status === 0 && direct.stdout === '', JSON.stringify(direct));
    const st3 = await ststat();
    r.ok('capture status unchanged by disabling browser reuse', st3.configured.installed === true && st3.browser.configured.enabled === false);
    // unpair revokes bridge access
    const un2 = await w.browserCli(['unpair', '--home', w.env.home, '--browser-id', b.browserId]);
    const after = await bridge.hello();
    r.ok('unpair revokes the bridge credential', un2.code === 0 && after.ok === false, JSON.stringify(after));
    r.ok('no global files were written or changed', real.every((f, i) => sha(f) === realBefore[i]));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await w.close(); }
  return { ...r.result(), subs: r.subs };
}

function bridgeOrigin() {
  const m = JSON.parse(fs.readFileSync(path.join(L.ROOT, 'browser/matrix-focus/manifest.json'), 'utf8'));
  const id = crypto.createHash('sha256').update(Buffer.from(m.key, 'base64')).digest().subarray(0, 16).toString('hex').replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)));
  return `chrome-extension://${id}`;
}

// Runs the two existing suites named by the contract and keeps the raw JUnit reports.
async function regression(artifactDir) {
  const r = L.recorder('Integration::regression');
  try {
    fs.mkdirSync(artifactDir, { recursive: true });
    const files = ['tests/visual-companion/units.test.js', 'tests/session-identity.test.js'];
    for (const f of files) {
      const report = path.join(artifactDir, `regression-${path.basename(f)}.xml`);
      const run = spawnSync(process.execPath, ['--test', '--test-reporter=junit', `--test-reporter-destination=${report}`, f], { cwd: L.ROOT, encoding: 'utf8', timeout: 600000 });
      let xml = ''; try { xml = fs.readFileSync(report, 'utf8'); } catch { /* reported below */ }
      // Node's JUnit reporter reports totals as trailing comments; cross-check them against the elements.
      const num = n => { const m = new RegExp(`<!-- ${n} (\\d+) -->`).exec(xml); return m ? Number(m[1]) : null; };
      const tests = num('tests'); const failures = num('fail'); const skipped = num('skipped'); const cancelled = num('cancelled'); const errors = (xml.match(/<(failure|error)\b/g) || []).length + (xml.match(/<skipped\b/g) || []).length;
      const cases = (xml.match(/<testcase\b/g) || []).length;
      r.ok(`${f}: totals match the testcase elements (${cases})`, tests === cases, `${tests} vs ${cases}`);
      fs.writeFileSync(path.join(artifactDir, `regression-${path.basename(f)}.txt`), `${run.stdout.slice(-4000)}\n${run.stderr.slice(-2000)}`);
      r.ok(`${f}: exit 0`, run.status === 0, run.stderr.slice(-300));
      r.ok(`${f}: positive test count (${tests})`, tests > 0, String(tests));
      r.ok(`${f}: zero failed/cancelled/skipped (failures=${failures} cancelled=${cancelled} skipped=${skipped} errors=${errors})`, failures === 0 && cancelled === 0 && skipped === 0 && errors === 0, 'see raw report');
    }
  } catch (e) { r.ok('case ran to completion', false, e.stack); }
  return { ...r.result(), subs: r.subs };
}

module.exports = { protocol, opener, setup, regression, bridgeOrigin };
