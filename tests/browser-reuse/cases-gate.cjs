'use strict';
// Integration cases that drive the INSTALLED hooks: reuse_workflow, create_once, refresh_and_failure, isolation.
const fs = require('fs');
const path = require('path');
const L = require('./lib.cjs');

const U = 'https://example.test/work?q=1#part';
const ctxOff = c => c.call('tabs_context_mcp', { createIfEmpty: false });

async function reuse_workflow() {
  const r = L.recorder('Integration::reuse_workflow');
  const w = await L.makeWorld({ tag: 'reuse' });
  try {
    w.enableTrace();
    const b = await w.init();
    const pane = w.session('sA'); const A = w.claude(pane, 'convA');
    const inc = await w.incarnation('sA');
    // Settings really contain the installed browser hooks, one per event.
    const doc = JSON.parse(fs.readFileSync(w.settings, 'utf8'));
    r.ok('hooks installed for 4 events', ['SessionStart', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure'].every(e => doc.hooks[e].filter(g => g.hooks.some(h => /matrix-browser-dispatch/.test(h.command))).length === 1), JSON.stringify(Object.keys(doc.hooks)));
    w.chrome.seed('convA', [{ id: 21, url: U }], { groupId: 7 });
    const first = await ctxOff(A);
    r.ok('non-creating context call is allowed', first.denied === false, JSON.stringify(first));
    const noIntent = await A.call('tabs_create_mcp', {});
    const cmdPath = (/run `'([^']+)' request/.exec(noIntent.reason || '') || [])[1];
    let executable = false; try { fs.accessSync(cmdPath, fs.constants.X_OK); executable = true; } catch { /* reported below */ }
    r.ok('a create with no declared target is denied, and the denial names an executable absolute CLI path', noIntent.denied === true && executable && cmdPath === path.join(L.ROOT, 'scripts/matrix-browser'), JSON.stringify(noIntent));
    const usage = await L.runNode(cmdPath, [], {});
    r.ok('...which runs (usage exit 2) when invoked exactly as written', usage.code === 2 && /usage: matrix-browser/.test(usage.stderr), usage.stderr);
    const req = await A.request(U, ['--json']);
    const reqJson = JSON.parse(req.stdout || '{}');
    r.ok('CLI request records a pending request', req.code === 0 && reqJson.ok === true && /^req_/.test(reqJson.requestId || ''), req.stdout + req.stderr);
    r.ok('context observed after the request', (await ctxOff(A)).denied === false);
    const denied = await A.call('tabs_create_mcp', {});
    r.ok('tabs_create_mcp is denied with reusable-tab guidance', denied.denied === true && /Tab 21/.test(denied.reason), JSON.stringify(denied));
    const trace = w.trace();
    r.ok('the production gate decided with chooseTab (traced in the hook child)', trace.some(t => t.url === U && t.action === 'reuse' && t.tabId === 21), JSON.stringify(trace.slice(-3)));
    r.eq('exact URL: zero browser creations', [w.chrome.count('tab.create'), w.chrome.count('window.create'), w.chrome.count('tab.navigate')], [0, 0, 0]);
    // repeat request: same pending intent semantics, no duplicate reference
    const again = JSON.parse((await A.request(U, ['--json'])).stdout);
    r.ok('repeating the satisfied request does not create anything', again.ok === true, JSON.stringify(again));
    const refs1 = (await w.refs(inc)).json.references.filter(x => x.kind === 'controlled');
    r.eq('exactly one controlled reference for tab 21', refs1.map(x => x.tabId), [21]);
    // same origin, different path/query/fragment: navigate tab 21 to the FULL url
    const U2 = 'https://example.test/other/page?x=2&y=%20z#frag';
    const rq2 = await A.request(U2);
    r.ok('second request recorded', rq2.code === 0, rq2.stderr);
    await ctxOff(A);
    const d2 = await A.call('tabs_create_mcp', {});
    r.ok('create is denied; guidance names navigate with tab 21 and the full URL', d2.denied === true && /tabId 21/.test(d2.reason) && d2.reason.includes(new URL(U2).href), JSON.stringify(d2));
    const wrongTab = await A.call('navigate', { url: U2, tabId: 99 });
    r.ok('navigating an unowned tab is denied', wrongTab.denied === true && /not in the observed group/.test(wrongTab.reason), JSON.stringify(wrongTab));
    const nav = await A.call('navigate', { url: U2, tabId: 21 });
    r.ok('navigation of selected tab 21 is permitted and executed once', nav.denied === false && w.chrome.count('tab.navigate') === 1, JSON.stringify(nav));
    const nc = w.chrome.calls.find(c => c.kind === 'tab.navigate');
    r.ok('navigation target retained query and fragment', nc && nc.tabId === 21 && nc.url === U2, JSON.stringify(nc));
    await ctxOff(A);
    const refs2 = (await w.refs(inc)).json.references.filter(x => x.kind === 'controlled');
    r.ok('still one reference; confirmed URL now the navigated page', refs2.length === 1 && refs2[0].confirmedUrl === new URL(U2).href, JSON.stringify(refs2));
    r.eq('no tab or window was ever created', [w.chrome.count('tab.create'), w.chrome.count('window.create')], [0, 0]);
    const b0 = w.bindingOf(inc, 'convA', b.browserId);
    r.ok('persisted intent records the planned action', b0 && b0.intent && b0.intent.planned && ['navigate', 'reuse'].includes(b0.intent.planned.action), JSON.stringify(b0 && b0.intent));
    const src = fs.readFileSync(path.join(L.ROOT, 'server/lib/visual/browser-gate.js'), 'utf8');
    r.ok('browser-gate.js imports chooseTab from browser-reuse.js', /const \{[^}]*chooseTab[^}]*\} = require\('\.\/browser-reuse'\)/.test(src));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await w.close(); }
  return { ...r.result(), subs: r.subs };
}

async function create_once() {
  const r = L.recorder('Integration::create_once');
  const w = await L.makeWorld({ tag: 'once' });
  try {
    await w.init();
    // 1) no group: bootstrap exactly once, then navigate the blank tab (never tabs_create)
    const pb = w.session('sB'); const B = w.claude(pb, 'convB');
    const incB = await w.incarnation('sB');
    const early = await B.call('tabs_context_mcp', { createIfEmpty: true });
    r.ok('bootstrap without intent or observation is denied', early.denied === true, JSON.stringify(early));
    await ctxOff(B);
    r.ok('fresh empty observation recorded as no-group (not unknown)', !!(w.bindingOf(incB, 'convB', w.browserId) || {}).noGroup);
    await B.request(U);
    const [x, y] = await Promise.all([
      w.runHooks(pb, 'PreToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: 'convB', tool_input: { createIfEmpty: true }, tool_use_id: 'dup' }),
      w.runHooks(pb, 'PreToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: 'convB', tool_input: { createIfEmpty: true }, tool_use_id: 'dup' }),
    ]);
    const denies = [x[0], y[0]].filter(h => h.stdout.includes('"deny"')).length;
    r.eq('concurrent/replayed bootstrap attempts: exactly one allowed', denies, 1);
    w.chrome.exec('convB', 'tabs_context_mcp', { createIfEmpty: true });          // the one permitted bootstrap, executed once
    await w.runHooks(pb, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: 'convB', tool_input: { createIfEmpty: true }, tool_response: [{ type: 'text', text: w.chrome.contextJson(w.chrome.groups.get('convB')) }] });
    r.eq('one window created by the bootstrap', w.chrome.count('window.create'), 1);
    const again = await B.call('tabs_context_mcp', { createIfEmpty: true });
    r.ok('a second bootstrap is refused', again.denied === true, JSON.stringify(again));
    const createBlank = await B.call('tabs_create_mcp', {});
    r.ok('blank bootstrap tab is to be navigated, not followed by tabs_create', createBlank.denied === true && /Call .*navigate with tabId \d+/.test(createBlank.reason), JSON.stringify(createBlank));
    await ctxOff(B);
    const blankId = w.chrome.groups.get('convB').tabs[0].id;
    const nv = await B.call('navigate', { url: U, tabId: blankId });
    r.ok('blank tab navigated once', nv.denied === false && w.chrome.count('tab.navigate') === 1, JSON.stringify(nv));
    await ctxOff(B);
    r.eq('window=1, tabs created=0 after the whole flow', [w.chrome.count('window.create'), w.chrome.count('tab.create')], [1, 0]);

    // 2) group exists, different origin only: precisely one tabs_create permitted
    const pc = w.session('sC'); const C = w.claude(pc, 'convC');
    w.chrome.seed('convC', [{ id: 31, url: 'https://other.test/' }], { groupId: 9 });
    await ctxOff(C); await C.request('https://example.test/new');
    await ctxOff(C);
    const [p1, p2] = await Promise.all([
      w.runHooks(pc, 'PreToolUse', `${L.PREFIX}tabs_create_mcp`, { session_id: 'convC', tool_input: {}, tool_use_id: 'c1' }),
      w.runHooks(pc, 'PreToolUse', `${L.PREFIX}tabs_create_mcp`, { session_id: 'convC', tool_input: {}, tool_use_id: 'c1' }),
    ]);
    r.eq('concurrent/replayed create attempts: exactly one allowed', [p1[0], p2[0]].filter(h => h.stdout.includes('"deny"')).length, 1);
    const ex = w.chrome.exec('convC', 'tabs_create_mcp', {});       // executed once; the result is then LOST (timeout)
    r.ok('exactly one tab created so far', w.chrome.count('tab.create') === 1 && /Created new tab/.test(ex.text), JSON.stringify(ex));
    const retry = await C.call('tabs_create_mcp', {});
    r.ok('after an unknown outcome a retry is denied as unresolved', retry.denied === true && /no confirmed outcome|outcome is not confirmed|Never retry/.test(retry.reason), JSON.stringify(retry));
    r.eq('still exactly one creation', w.chrome.count('tab.create'), 1);
    await ctxOff(C);
    const incC = await w.incarnation('sC');
    const opC = (w.bindingOf(incC, 'convC', w.browserId).intent || {}).op;
    r.ok('a fresh context confirms the reserved create', opC && opC.state === 'confirmed' && opC.kind === 'create', JSON.stringify(opC));
    // 3) a different-origin request after observed success may create another tab in that group
    const blankC = w.chrome.groups.get('convC').tabs.find(t => /newtab/.test(t.url)).id;
    const navC = await C.call('navigate', { url: 'https://example.test/new', tabId: blankC });
    r.ok('the created blank tab is then navigated to the requested page', navC.denied === false, JSON.stringify(navC));
    await ctxOff(C);
    await C.request('https://third.test/'); await ctxOff(C);
    const c2 = await C.call('tabs_create_mcp', {});
    r.ok('new request after confirmed success may create again', c2.denied === false && w.chrome.count('tab.create') === 2, JSON.stringify(c2));
    r.eq('creating inside an existing group never creates a window', w.chrome.count('window.create'), 1);
    // 4) a create whose effect never happened and whose outcome is unknown stays ambiguous
    const pd = w.session('sD'); const D = w.claude(pd, 'convD');
    w.chrome.seed('convD', [{ id: 61, url: 'https://other.test/' }]);
    await ctxOff(D); await D.request('https://example.test/d'); await ctxOff(D);
    w.chrome.timeoutNext = true; w.chrome.loseCreate = true;
    const lost = await D.call('tabs_create_mcp', {}, { timeout: true });
    r.ok('timeout is reported as no result', lost.timeout === true, JSON.stringify(lost));
    await ctxOff(D);
    const d1 = await D.call('tabs_create_mcp', {});
    r.ok('unknown (nothing visible) result is NOT treated as failure: no second creation', d1.denied === true, JSON.stringify(d1));
    // survives a Matrix restart
    await w.env.restart();
    const d2 = await D.call('tabs_create_mcp', {});
    r.ok('ambiguity persists across a Matrix process restart', d2.denied === true, JSON.stringify(d2));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await w.close(); }
  return { ...r.result(), subs: r.subs };
}

async function refresh_and_failure() {
  const r = L.recorder('Integration::refresh_and_failure');
  const w = await L.makeWorld({ tag: 'refresh' });
  try {
    await w.init();
    const pane = w.session('sR'); const R = w.claude(pane, 'convR');
    await R.sessionStart();
    const inc = await w.incarnation('sR');
    w.chrome.seed('convR', [{ id: 41, url: 'https://other.test/' }], { groupId: 5 });
    await R.request('https://example.test/r');
    // no inventory at all
    const noInv = await R.call('tabs_create_mcp', {});
    r.ok('no inventory: refresh instruction', noInv.denied && /have not been observed yet/.test(noInv.reason) && /createIfEmpty:false/.test(noInv.reason), JSON.stringify(noInv));
    // stale
    await ctxOff(R);
    await L.sleep(5400);
    const stale = await R.call('tabs_create_mcp', {});
    r.ok('stale (>5 s) inventory: distinct refresh instruction', stale.denied && /older than 5 seconds/.test(stale.reason), JSON.stringify(stale));
    // malformed response
    w.chrome.garbageContext = true;
    await ctxOff(R);
    w.chrome.garbageContext = false;
    const mal = await R.call('tabs_create_mcp', {});
    r.ok('malformed response: unsupported-format state, never empty', mal.denied && /format Matrix does not recognise/.test(mal.reason), JSON.stringify(mal));
    // failed context call + browser disconnected
    w.chrome.disconnected = true;
    await ctxOff(R);
    const fail = await R.call('tabs_create_mcp', {});
    r.ok('failed context call: unknown list is not empty', fail.denied && /failed, so the tab list is unknown/.test(fail.reason), JSON.stringify(fail));
    w.chrome.disconnected = false;
    r.eq('nothing was created through all refresh states', [w.chrome.count('tab.create'), w.chrome.count('window.create')], [0, 0]);
    // Matrix unreachable at observation time
    const map = JSON.parse(fs.readFileSync(w.mapping, 'utf8'));
    const good = JSON.stringify(map);
    map.instances[0].port = 1; fs.writeFileSync(w.mapping, JSON.stringify(map));
    // (the mapping now points the hook at a closed port; Post cannot record the observation)
    await ctxOff(R);
    fs.writeFileSync(w.mapping, good);
    const unreachable = await R.call('tabs_create_mcp', {});
    r.ok('observation not recorded (Matrix unreachable): distinct state', unreachable.denied && /Matrix could not be reached|failed, so the tab list is unknown|not been observed/.test(unreachable.reason), JSON.stringify(unreachable));
    // selected tab closed between plan and action
    await ctxOff(R);
    await R.request('https://other.test/page');
    await ctxOff(R);
    const plan = await R.call('tabs_create_mcp', {});
    r.ok('plan: navigate tab 41', plan.denied && /tabId 41/.test(plan.reason), JSON.stringify(plan));
    w.chrome.closeTab('convR', 41);
    const act = await R.call('navigate', { url: 'https://other.test/page', tabId: 41 });
    r.ok('action on a vanished tab fails visibly', act.error !== undefined, JSON.stringify(act));
    const after = await R.call('tabs_create_mcp', {});
    r.ok('after the failure: refresh required, no silent replacement', after.denied && /failed, so the tab list is unknown/.test(after.reason), JSON.stringify(after));
    r.eq('still zero creations', w.chrome.count('tab.create'), 0);
    // group lost after creation: a conversation gets ONE window for its lifetime; --recover cannot buy another
    const pg = w.session('sG'); const G = w.claude(pg, 'convG');
    await G.sessionStart();
    await ctxOff(G);
    await G.request('https://example.test/g');
    const boot = await G.call('tabs_context_mcp', { createIfEmpty: true });
    r.ok('first bootstrap permitted (this conversation never had a group)', boot.denied === false && w.chrome.count('window.create') === 1, JSON.stringify(boot));
    await ctxOff(G);
    w.chrome.dropGroup('convG');                                                  // the group disappears
    const lost = await ctxOff(G);
    r.ok('lost group observed as a clean no-group', lost.denied === false && /no tab group|no longer exists/.test(lost.text), JSON.stringify(lost));
    await G.request('https://example.test/g2');
    const noAuto = await G.call('tabs_context_mcp', { createIfEmpty: true });
    r.ok('no automatic replacement window after group loss', noAuto.denied === true && /gone/.test(noAuto.reason), JSON.stringify(noAuto));
    r.eq('window count unchanged by the denied bootstrap', w.chrome.count('window.create'), 1);
    const rec0 = await G.request('https://example.test/g3', ['--recover']);
    r.ok('--recover is still parsed but rejected, with an explanation', rec0.code !== 0 && /one browser window/.test(rec0.stdout + rec0.stderr), JSON.stringify(rec0));
    await ctxOff(G);
    const rec1 = await G.call('tabs_context_mcp', { createIfEmpty: true });
    r.ok('--recover does not permit a replacement window', rec1.denied === true && w.chrome.count('window.create') === 1, JSON.stringify(rec1));
    const bad = await G.request('https://example.test/never', ['--recover', '--conversation', 'convG']);
    r.ok('recover outside a lost group is rejected too', typeof bad.code === 'number' && bad.code !== 0);
    // pending state persisted across restart of the hook process boundary (file-backed)
    const persisted = w.bindingOf(inc, 'convR', w.browserId);
    r.ok('binding state is file-backed and readable by a fresh process', !!persisted && !!persisted.intent, JSON.stringify(persisted && persisted.intent));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await w.close(); }
  return { ...r.result(), subs: r.subs };
}

async function isolation() {
  const r = L.recorder('Integration::isolation');
  const w = await L.makeWorld({ tag: 'iso' });
  try {
    const b1 = await w.init();
    const b2 = await w.pairBrowser('Second browser', 'other-device');
    const pA = w.session('isoA'); const pB = w.session('isoB'); const A = w.claude(pA, 'convA'); const B = w.claude(pB, 'convB');
    const incA = await w.incarnation('isoA'); const incB = await w.incarnation('isoB');
    w.chrome.seed('convA', [{ id: 21, url: U }], { groupId: 7 });
    w.chrome.seed('convB', [{ id: 51, url: 'https://elsewhere.test/' }], { groupId: 8 });
    await ctxOff(A); await ctxOff(B);
    await B.request(U); await ctxOff(B);
    const bDeny = await B.call('tabs_create_mcp', {});
    r.ok('same URL open in A is NOT offered to B (B may create in its own group)', bDeny.denied === false && !/21/.test(JSON.stringify(bDeny)), JSON.stringify(bDeny));
    r.eq('B created exactly its own tab', w.chrome.calls.filter(c => c.kind === 'tab.create').map(c => c.conv), ['convB']);
    // another Claude conversation in A's pane
    const A2 = w.claude(pA, 'convA2');
    await A2.request(U, ['--conversation', 'convA2']).catch(() => {});
    const noReg = await A2.request(U);
    r.ok('an unregistered conversation cannot request in this pane', noReg.code !== 0, noReg.stdout + noReg.stderr);
    await A2.sessionStart();
    const rq = await A2.request(U);
    r.ok('registered second conversation can request', rq.code === 0, rq.stderr);
    const a2 = await A2.call('tabs_create_mcp', {});
    r.ok('A2 has no inventory: it is told to refresh, tab 21 is not offered', a2.denied === true && !/Tab 21/.test(a2.reason) && /not been observed yet/.test(a2.reason), JSON.stringify(a2));
    // unmapped tmux server = another Matrix socket
    const sock2 = path.join(w.tmpHome, 'other.sock');
    require('child_process').execFileSync('tmux', ['-S', sock2, 'new-session', '-d', '-s', 'foreign', 'sleep 600']);
    const pid2 = require('child_process').execFileSync('tmux', ['-S', sock2, 'display-message', '-p', '#{pid}'], { encoding: 'utf8' }).trim();
    const pane2 = require('child_process').execFileSync('tmux', ['-S', sock2, 'list-panes', '-t', '=foreign', '-F', '#{pane_id}'], { encoding: 'utf8' }).trim();
    const foreign = { env: { TMUX: `${sock2},${pid2},0`, TMUX_PANE: pane2 } };
    const revBefore = w.state().rev;
    const fh = await w.runHooks(foreign, 'PreToolUse', `${L.PREFIX}tabs_create_mcp`, { session_id: 'convF', tool_input: {} });
    r.ok('unmapped tmux server: hook does nothing', fh.every(h => h.stdout.trim() === '') && w.state().rev === revBefore);
    const fcli = await w.cli(L.BROWSER_CLI, ['request', '--conversation', 'convF', U], { env: foreign.env });
    r.ok('unmapped tmux server: CLI refuses', fcli.code !== 0 && /unknown_instance/.test(fcli.stderr), fcli.stderr);
    require('child_process').spawnSync('tmux', ['-S', sock2, 'kill-server']);
    // recreated same-name tmux session
    const oldEvidence = await w.paneEvidence(pA);
    w.env.killSession('isoA'); await L.sleep(200);
    const pA2 = w.session('isoA');
    const incA2 = await w.incarnation('isoA');
    r.ok('recreated same-name session has a different incarnation', incA2 !== incA);
    const tok = await w.env.pair(['visual:produce']);
    const stale = await w.env.req('POST', '/browser/observe', { token: tok, body: { evidence: oldEvidence, conversationId: 'convA', browserId: w.browserId, observation: { state: 'no_group', reason: 'no_group' } } });
    r.ok('observation from the OLD incarnation is rejected, nothing recorded', stale.status === 409 && stale.json.error.code === 'stale_binding', JSON.stringify(stale.json));
    const A3 = w.claude(pA2, 'convA');
    await A3.sessionStart(); await A3.request(U);
    const a3 = await A3.call('tabs_create_mcp', {});
    r.ok('new session with the same name and conversation id does not inherit tab 21', a3.denied === true && !/Tab 21/.test(a3.reason), JSON.stringify(a3));
    // live rename preserves the binding
    w.chrome.seed('convA', [{ id: 21, url: U }], { groupId: 7 });
    await ctxOff(A3); w.env.tmux('rename-session', '-t', '=isoA', 'isoA-renamed'); await L.sleep(150);
    const afterRename = await A3.call('tabs_create_mcp', {});
    r.ok('rename keeps the binding: tab 21 is reused', afterRename.denied === true && /Tab 21/.test(afterRename.reason), JSON.stringify(afterRename));
    // another browser connection
    const invB1 = w.state().bindings;
    const before = JSON.stringify(Object.keys(invB1).sort());
    const evA = await w.paneEvidence(w.panes.isoA);
    await w.env.req('POST', '/browser/observe', { token: tok, body: { evidence: evA, conversationId: 'convA', browserId: b2.browserId, observation: { state: 'inventory', groupId: 99, selectedTabId: 99, tabs: [{ tabId: 99, url: 'https://example.test/other-browser', title: 't' }] } } });
    const keyOf = (inc, conv, br) => `${inc}|${conv}|${br}`;
    const own = w.state().bindings[keyOf(incA2, 'convA', w.browserId)];
    r.ok('another browser connection never contributes tabs to this binding', own && own.inventory && !own.inventory.tabs.some(t => t.tabId === 99), JSON.stringify(own && own.inventory));
    r.ok('...it is a separate binding', JSON.stringify(Object.keys(w.state().bindings).sort()) !== before);
    // changed group invalidates ownership; conflicting tab ids refuse
    w.chrome.dropGroup('convA'); w.chrome.seed('convA', [{ id: 77, url: 'https://example.test/new-group' }], { groupId: 12 });
    await ctxOff(A3);
    const oldRefs = (await w.refs(incA2)).json.references.filter(x => x.kind === 'controlled' && x.conversationId === 'convA' && x.device && x.device.label === 'Test browser');
    const ref21 = oldRefs.find(x => x.tabId === 21); const ref77 = oldRefs.find(x => x.tabId === 77);
    r.ok('a changed group makes the old reference stale and the new one observed', ref21 && ref21.status === 'stale' && ref21.reason === 'group_changed' && ref77 && ref77.status === 'observed', JSON.stringify(oldRefs.map(x => [x.tabId, x.status, x.reason])));
    const staleFocus = await w.api('POST', '/browser/focus', { binding: { incarnation: incA2 }, referenceId: ref21.id });
    r.ok('focusing the stale reference is refused before any command exists', staleFocus.status === 409 && staleFocus.json.error.code === 'stale_reference', JSON.stringify(staleFocus.json));
    w.chrome.groups.get('convA').tabs.push({ id: 77, title: 'dupe', url: 'https://different.test/' });
    await ctxOff(A3);
    await A3.request('https://yet.test/');
    const dup = await A3.call('tabs_create_mcp', {});
    r.ok('conflicting tab IDs: refresh, not creation', dup.denied === true && /conflicting tab IDs/.test(dup.reason), JSON.stringify(dup));
    // a generic project output on the same URL authorises nothing
    const out = await w.env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: incB }, event: { id: 'iso-1', source: 'manual' }, locator: { type: 'url', url: U } } });
    const oid = out.json && out.json.outputId;
    r.ok('generic web output registered for the same URL', out.status === 201 || out.status === 200, JSON.stringify(out.json));
    const f = await w.api('POST', '/browser/focus', { binding: { incarnation: incB }, referenceId: oid });
    r.ok('...its id is not a controllable browser reference', f.status === 404, JSON.stringify(f.json));
    // focus commands only for the exact binding's reference; wrong incarnation rejected
    const refB = (await w.refs(incB)).json.references.find(x => x.kind === 'controlled');
    const wrong = await w.api('POST', '/browser/focus', { binding: { incarnation: incA2 }, referenceId: refB.id });
    r.ok('B reference cannot be focused through A', wrong.status === 404, JSON.stringify(wrong.json));
    r.eq('no focus command was ever queued', Object.keys(w.state().commands).length, 0);
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await w.close(); }
  return { ...r.result(), subs: r.subs };
}

module.exports = { reuse_workflow, create_once, refresh_and_failure, isolation, U };
