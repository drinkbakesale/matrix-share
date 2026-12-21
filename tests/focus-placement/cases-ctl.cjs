'use strict';
// Placement::authentication and Placement::failures_and_bounds.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { L, makeRig, recorder, C, IDS, ORIGIN, sleep, clone, bridgeCore, ChromeDouble, unhandled } = require('./lib.cjs');
const { boundsCalls, same } = require('./cases-place.cjs');

const touchesChrome = D => D.trace.length;

function localRequest(rig, { origin, cookie, host, body = {} }) {
  const port = Number(new URL(rig.helper.shellOrigin).port);
  const data = JSON.stringify(body);
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: '/__vc/api/placement', method: 'POST', headers: { host: host || new URL(rig.helper.shellOrigin).host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-vc-local': '1', ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}) } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve(0)); req.end(data);
  });
}

async function authentication() {
  const r = recorder('Placement::authentication');
  const rigs = [];
  try {
    const rig = await makeRig({ tag: 'auth' }); rigs.push(rig);
    const D = rig.double; const w = rig.w;
    await rig.addSession('A'); await rig.addSession('B');
    await rig.openUi(); const br = rig.makeBridge(); await br.bridge.hello();
    const bodies = [];                                                       // every helper local-API reply the page saw
    const shell = await rig.openShell();
    shell.on('response', async res => { if (/\/__vc\/api\/(surface|placement)/.test(res.url())) { try { bodies.push(await res.text()); } catch { /* navigated */ } } });
    await rig.claim(br);
    const take = async () => (await rig.poll()).json.commands;
    const cmdOf = async (sel) => { await rig.dpage.click(`#sel${sel}`); return rig.until(async () => { const c = await take(); return c.length ? clone(c[0]) : false; }, `command for ${sel}`, 15000); };
    const cmd = await cmdOf('A');
    r.ok('the server-minted command is complete and signed', cmd.kind === 'placement' && cmd.v === 1 && /^[0-9a-f]{64}$/.test(cmd.mac) && cmd.tuck.length >= 1 && cmd.target && cmd.surface && cmd.surface.url.includes('#vcs='), JSON.stringify(cmd).slice(0, 240));

    // ---- every effect-bearing field, mutated independently after signing
    const mut = [];
    const add = (name, fn) => mut.push([name, c => { fn(c); return c; }]);
    for (const k of ['id', 'v', 'revision', 'seq', 'mode', 'focus', 'expiresAt', 'generation', 'browserId']) add(`${k}`, c => { c[k] = typeof c[k] === 'number' ? c[k] + 1 : (typeof c[k] === 'boolean' ? !c[k] : (k === 'mode' ? (c[k] === 'browser' ? 'documents' : 'browser') : (k === 'browserId' ? '111111111111' : `${c[k]}x`))); });
    add('operation (kind)', c => { c.kind = 'placement2'; });
    add('operation (legacy focus kind)', c => { c.kind = 'focus'; });
    for (const k of ['id', 'url', 'instance']) add(`surface.${k}`, c => { c.surface[k] = `${c.surface[k]}x`; });
    add('surface.leaseExpiresAt', c => { c.surface.leaseExpiresAt += 60000; });
    add('target.tabId', c => { c.target.tabId += 1; }); add('target.groupId', c => { c.target.groupId += 1; }); add('target.url', c => { c.target.url += 'x'; }); add('target removed', c => { c.target = null; });
    add('tuck entry added', c => { c.tuck.push({ key: 'k', tabId: 910, groupId: -1, url: 'https://personal.test/inbox' }); });
    add('tuck entry removed', c => { c.tuck.pop(); });
    for (const k of ['key', 'tabId', 'groupId', 'url']) add(`tuck[0].${k}`, c => { c.tuck[0][k] = typeof c.tuck[0][k] === 'number' ? c.tuck[0][k] + 1 : `${c.tuck[0][k]}x`; });
    add('an unsigned extra field (bounds)', c => { c.bounds = { left: 0, top: 0, width: 100, height: 100 }; });
    add('mac', c => { c.mac = '0'.repeat(64); });
    add('mac removed', c => { delete c.mac; });
    const before = touchesChrome(D); const reasons = {};
    for (const [name, fn] of mut) {
      const res = await br.bridge.handleCommand(fn(clone(cmd)));
      reasons[name] = res.reason;
      r.ok(`mutated ${name}: refused (${res.reason}) before any Chrome access`, res.ok === false && !['placed', 'documents'].includes(res.reason) && touchesChrome(D) === before, JSON.stringify(res));
    }
    r.eq('across all mutations the double saw zero calls (not even reads) and no effects', [touchesChrome(D), D.effects().length], [before, 0]);
    const unknown = await br.bridge.handleCommand({ ...clone(cmd), kind: 'rearrange' });
    r.ok('an unknown command kind fails closed', unknown.ok === false && unknown.reason === 'unknown_command' && touchesChrome(D) === before, JSON.stringify(unknown));

    // ---- expiry, wrong browser, wrong generation
    let off = 0;
    const lateD = new ChromeDouble();
    const lateSess = br.sess;                        // the same browser (same boot id): only its clock differs
    const late = bridgeCore.createBridge({ chrome: lateD.chrome, fetch: (u, i) => fetch(u, { ...i, headers: { ...i.headers, Origin: ORIGIN } }), storage: { get: async () => ({ config: rig.cfg }), set: async () => {}, getSession: async k => (lateSess[k] === undefined ? {} : { [k]: clone(lateSess[k]) }), setSession: async o => { for (const [k, v] of Object.entries(o)) lateSess[k] = clone(v); } }, now: () => Date.now() + off });
    await late.hello(); off = 120000;
    const exp = await late.handleCommand(clone(cmd));
    r.ok('expired command: refused, no effect', exp.ok === false && exp.reason === 'expired' && lateD.trace.length === 0, JSON.stringify(exp));
    const b2 = await w.pairBrowser('Profile Y', 'other-device'); const DY = new ChromeDouble();
    const y = rig.makeBridge(b2, DY); await y.bridge.hello();
    const wrong = await y.bridge.handleCommand(clone(cmd));
    r.ok('wrong browser (another paired profile): refused, no Chrome access', wrong.ok === false && wrong.reason === 'wrong_browser' && DY.trace.length === 0, JSON.stringify(wrong));
    const ok = await rig.deliver(br, cmd);
    r.ok('positive control: the unmodified command (same fields, same signature) executes', ok.ok === true && ok.reason === 'placed' && same(D.bounds(IDS.A.win), C), JSON.stringify(ok));
    const afterOk = touchesChrome(D);
    const gen2 = rig.makeBridge(rig.cfg, D, { sessionStore: {} });          // a restarted browser: new boot id, so a new connection generation
    await gen2.bridge.hello();
    const wrongGen = await gen2.bridge.handleCommand(clone(cmd));
    r.ok('wrong generation (browser restarted): refused, no Chrome access', wrongGen.ok === false && wrongGen.reason === 'generation_mismatch' && touchesChrome(D) === afterOk, JSON.stringify(wrongGen));

    // ---- Matrix-side authority: read-only, produce-only, forged origin, stale incarnation, revoked credential
    const s = rig.surface();
    const ro = await w.env.pair(['visual:read']); const prod = await w.env.pair(['visual:produce']);
    const post = (route, token, body, headers = {}) => w.env.req('POST', route, { token, body, headers });
    const surfaceBody = { surface: { shellOrigin: s.shellOrigin, marker: s.marker, instance: s.instance } };
    const sel = { binding: { incarnation: rig.sessions.A.inc }, ...surfaceBody, revision: Date.now() + 1e6, mode: 'documents' };
    for (const [name, route, body] of [['register', '/browser/surface', surfaceBody], ['accept', '/browser/placement/accept', { ...surfaceBody, revision: Date.now() + 2e6 }], ['select', '/browser/placement', sel], ['release', '/browser/surface/release', surfaceBody]]) {
      const a = await post(route, ro, body); const b = await post(route, prod, body);
      r.ok(`read-only and produce-only credentials cannot ${name} (403)`, a.status === 403 && b.status === 403, JSON.stringify([a.status, b.status]));
    }
    const nCmds = rig.placementCommands().length;
    const forged = await post('/browser/placement', rig.token, sel, { origin: 'http://evil.test' });
    r.ok('a forged page origin on a valid credential is refused', forged.status === 403 && rig.placementCommands().length === nCmds, JSON.stringify(forged.json));
    const badShell = await post('/browser/surface', rig.token, { surface: { shellOrigin: 'http://evil.test', marker: s.marker, instance: s.instance } });
    r.ok('registering a surface for an origin that is not a helper shell origin is refused', badShell.status === 422, JSON.stringify(badShell));
    const roStatus = await post('/browser/placement/status', ro, { surface: { shellOrigin: s.shellOrigin } });
    r.ok('a read credential that did not register the surface sees no state for it', roStatus.status === 200 && roStatus.json.status.state === 'unregistered', JSON.stringify(roStatus.json));
    const stolen = await post('/browser/placement/accept', rig.token, { ...surfaceBody, revision: Date.now() + 3e6 });
    r.ok('another credential (even with write) cannot act on the helper\'s surface', stolen.status === 404 && s.revision === rig.surface().revision, JSON.stringify(stolen));
    const old = await post('/browser/placement', rig.token, { ...sel, surface: { ...surfaceBody.surface, marker: '0'.repeat(32) } });
    r.ok('...and the helper\'s own credential with a wrong marker is refused', old.status === 404 || old.status === 409, JSON.stringify(old.status));
    // stale incarnation
    const deadInc = rig.sessions.B.inc; w.env.tmux('kill-session', '-t', '=sB');
    const nC2 = rig.placementCommands().length;
    const staleCall = await shell.evaluate(async inc => {
      const acc = await (await fetch('/__vc/api/placement-accept', { method: 'POST', headers: { 'X-VC-Local': '1', 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ marker: window.__vcPlacement.marker() }) })).json();
      const r = await fetch('/__vc/api/placement', { method: 'POST', headers: { 'X-VC-Local': '1', 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ marker: window.__vcPlacement.marker(), incarnation: inc, revision: acc.revision, mode: 'browser' }) });
      return r.status;
    }, deadInc);
    r.ok('a stale (closed) session incarnation is refused with no command', [404, 409, 410].includes(staleCall) && rig.placementCommands().length === nC2, String(staleCall));

    // ---- the shell's handshake: forged source / nonce / origin never change anything
    const rev0 = rig.surface().revision; const mode0 = (await rig.status()).mode;
    const nonce = await shell.evaluate(() => window.__vcHandshakeNonce);
    const shellOrigin = rig.helper.shellOrigin;
    const attacker = await rig.ctx.newPage(); await attacker.goto(`${rig.desktop.url}attacker`);
    await attacker.evaluate(([o, n]) => { const w = window.open('', 'matrix-companion'); w.postMessage({ type: 'vc-documents', nonce: n, seq: 9e9 }, o); w.postMessage({ type: 'vc-select', nonce: n, seq: 9e9 + 1, session: 'sB', project: 'x' }, o); }, [shellOrigin, nonce]).catch(() => {});
    await shell.evaluate(n => { window.postMessage({ type: 'vc-documents', nonce: n, seq: 9e9 + 2 }, '*'); }, nonce);   // same window: not the opener
    await rig.dpage.evaluate(o => { const w = window.open('', 'matrix-companion'); w.postMessage({ type: 'vc-documents', nonce: 'forged-nonce-0000', seq: 9e9 + 3 }, o); }, shellOrigin);
    await sleep(800); await attacker.close();
    r.ok('forged source, forged nonce and a non-opener window cannot change mode or selection (even with the real nonce)', rig.surface().revision === rev0 && (await rig.status()).mode === mode0 && (await shell.locator('#session-name').innerText()) === 'sA', JSON.stringify([rev0, rig.surface().revision, mode0]));
    const eff0 = D.effects().length;
    await sleep(600);
    r.eq('...and no window was touched meanwhile', D.effects().length, eff0);
    const wrongOrigin = await localRequest(rig, { origin: 'http://evil.test' });
    const noSession = await localRequest(rig, {});
    const wrongHost = await localRequest(rig, { host: 'evil.localhost' });
    r.ok('the helper\'s local API refuses a wrong origin, a request without the page session, and an unknown host', wrongOrigin === 403 && noSession === 403 && wrongHost === 404, JSON.stringify([wrongOrigin, noSession, wrongHost]));

    // ---- no credential reaches the page, URL, command, trace or any local API reply
    const helperCfg = JSON.parse(fs.readFileSync(rig.helper.cfgFile, 'utf8'));
    const secrets = [rig.cfg.token, rig.cfg.token.split('_')[2], helperCfg.token, helperCfg.token.split('_')[2], rig.token, ro, prod];
    const haystacks = {
      'page URL': shell.url(), 'page cookie/localStorage': await shell.evaluate(() => document.cookie + JSON.stringify(Object.entries(localStorage)) + JSON.stringify(Object.keys(window.__vcPlacement))),
      'placement DOM': await shell.evaluate(() => document.getElementById('placement').outerHTML), 'helper local-API replies': bodies.join('\n'),
      'signed command': JSON.stringify(cmd), 'Matrix surface record': JSON.stringify(rig.surface()), 'Chrome call trace': JSON.stringify(D.trace), 'Matrix state file': fs.readFileSync(w.store().file, 'utf8'),
      'page HTML source': await shell.content(),
    };
    for (const [name, text] of Object.entries(haystacks)) r.ok(`no credential in the ${name}`, !secrets.some(sec => sec && text.includes(sec)) && !/mv[bc]_[0-9a-f]{12}_[0-9a-f]{20,}/.test(text), text.slice(0, 120));
    r.ok('the helper replies were actually observed (the check above is not vacuous)', bodies.length >= 3, String(bodies.length));

    // ---- revocation: the paired credential is revoked while a command is queued
    await rig.dpage.click('#selA');
    const un = await w.browserCli(['unpair', '--home', w.env.home, '--browser-id', rig.cfg.browserId]);
    const h = await br.bridge.hello(); const polled = await br.bridge.pollOnce(200);
    r.ok('revoked credential: unpair succeeds, hello and poll are refused, nothing runs', un.code === 0 && h.ok === false && polled.ok === false && D.effects().length === eff0, JSON.stringify([h.reason, polled.reason]));
    r.ok('...queued placement commands for it failed as unpaired and the surface is unbound', rig.placementCommands().every(c => !['queued', 'delivered'].includes(c.state)) && rig.surface().browserId === null, JSON.stringify(rig.surface().browserId));
    r.eq('no forbidden Chrome call', D.forbidden, []);
    r.ok('no unhandled rejection', unhandled.length === 0, unhandled.join('|').slice(0, 200));
    r.ok('the case recorded its mutation reasons for the diagnostics', Object.keys(reasons).length === mut.length && mut.length >= 28, String(Object.keys(reasons).length));
    r.diag = { reasons };

    // ---- capability scope: a helper credential scoped to A alone can neither select nor tuck B
    const scoped = await makeRig({ tag: 'authscope' }); rigs.push(scoped);
    await scoped.addSession('A'); await scoped.addSession('B');
    await scoped.openUi({ scopeSessions: [scoped.sessions.A.inc] }); const sb = scoped.makeBridge(); await sb.start();
    await scoped.select('A'); await scoped.quiesce();
    r.ok('scope: with a credential limited to A, A is placed', same(scoped.double.bounds(IDS.A.win), C));
    r.eq('scope: B (outside the credential\'s scope) is not tucked', scoped.double.win(IDS.B.win).state, 'normal');
    const nS = scoped.placementCommands().length; const mS = scoped.double.trace.length;
    await scoped.dpage.click('#selB'); await sleep(1500); await scoped.quiesce({ quietMs: 600 });
    r.ok('scope: selecting B is refused (no command, no window effect on B)', scoped.placementCommands().length === nS && scoped.double.trace.slice(mS).filter(e => e.op.endsWith('.update') && e.args.id === IDS.B.win).length === 0, String(scoped.placementCommands().length - nS));
    const stS = await scoped.status();
    r.ok('scope: the companion says the session is not available to it', stS.state !== 'browser' || /session|available/.test(stS.message || ''), JSON.stringify(stS));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { for (const g of rigs.reverse()) await g.close(); }
  const res = r.result();
  return { ...res, subs: r.subs, diag: r.diag };
}

// A cheap fingerprint of the checkout (path, size, mtime), independent of git, excluding dependencies and the artifact directory.
function fingerprint(root, skip) {
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (['node_modules', '.git'].includes(e.name)) continue; const p = path.join(d, e.name); if (skip.some(x => p === x || p.startsWith(x + path.sep))) continue; if (e.isDirectory()) walk(p); else if (e.isFile()) { const st = fs.statSync(p); out.push(`${path.relative(root, p)}:${st.size}:${Math.floor(st.mtimeMs)}`); } } };
  walk(root);
  return out.sort().join('\n');
}

async function failures_and_bounds() {
  const r = recorder('Placement::failures_and_bounds');
  const repo = path.resolve(__dirname, '..', '..');
  const skip = [process.env.PLACEMENT_ARTIFACT_DIR].filter(Boolean).map(x => path.resolve(x));
  const gitBefore = fingerprint(repo, skip);
  const rig = await makeRig({ tag: 'fail' });
  try {
    const D = rig.double; const A = IDS.A.win; const B = IDS.B.win;
    await rig.addSession('A'); await rig.addSession('B');
    await rig.openUi(); const br = rig.makeBridge(); await br.start();
    const shell = await rig.select('A'); await rig.quiesce();
    r.eq('baseline: A exactly at the seeded rectangle', D.bounds(A), C);

    // the companion moves: the next selection uses its CURRENT outer bounds, negative coordinates included
    for (const nb of [{ left: 2100, top: -30, width: 1000, height: 700 }, { left: -2500, top: -200, width: 900, height: 600 }, { left: 10, top: 10, width: 640, height: 480 }]) {
      Object.assign(D.windows.get(100), nb);
      const target = D.focusedWindowId === A ? 'B' : 'A';
      await rig.select(target); await rig.quiesce();
      r.eq(`companion moved to ${JSON.stringify(nb)}: ${target} follows it exactly`, D.bounds(IDS[target].win), nb);
    }
    Object.assign(D.windows.get(100), C);

    // malformed / nonfinite / nonpositive bounds: no placement, an honest state, recoverable
    const cur = () => (D.focusedWindowId === A ? 'B' : 'A');
    let lastSel = D.focusedWindowId === A ? 'A' : 'B';   // selection (not focus) decides whether a command is created
    for (const [name, bad] of [['zero width', { width: 0 }], ['negative height', { height: -5 }], ['NaN width', { width: NaN }], ['infinite left', { left: Infinity }], ['non-number top', { top: 'x' }]]) {
      // A successful placement first, so the bad attempt below selects a DIFFERENT session than the focused
      // one: a selection of the already-selected session creates no command and would prove nothing.
      Object.assign(D.windows.get(100), C);
      lastSel = lastSel === 'A' ? 'B' : 'A'; await rig.select(lastSel); await rig.quiesce();
      Object.assign(D.windows.get(100), C, bad);
      const next = lastSel === 'A' ? 'B' : 'A'; lastSel = next; const m = D.trace.length; const nCmd = rig.placementCommands().length;
      await rig.select(next); await rig.quiesce();
      const st = await rig.status();
      const fresh = rig.placementCommands().slice(nCmd);
      r.ok(`${name}: a fresh placement command was issued for ${next} and the companion's bounds were re-read from Chrome`, fresh.length >= 1 && fresh.every(c => c.wire.target && c.wire.target.tabId === IDS[next].tab) && D.trace.slice(m).some(e => e.op === 'windows.get' && e.args.id === 100), JSON.stringify(fresh.map(c => [c.state, c.revision, c.result])));
      r.ok(`${name}: rejected with bad_bounds, no geometry call, no tuck, state says so`, boundsCalls(D, IDS[next].win, m) === 0 && D.trace.slice(m).filter(e => e.op === 'windows.update').length === 0 && st.state === 'failed' && st.reason === 'bad_bounds' && fresh.some(c => c.result && c.result.reason === 'bad_bounds'), JSON.stringify({ st, fresh: fresh.map(c => [c.state, c.result]) }));
    }
    Object.assign(D.windows.get(100), C);
    const fix = cur();
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 20000 }); await rig.quiesce();
    r.ok('repairing the bounds and clicking Show controlled tab once recovers', ['A', 'B'].some(n => same(D.bounds(IDS[n].win), C) && D.focusedWindowId === IDS[n].win));

    // selected window/tab missing, then another valid selection, then a repaired inventory
    await rig.select('B'); await rig.quiesce();
    D.removeWindow(A); w3(rig);
    const m1 = D.trace.length;
    await rig.select('A'); await rig.quiesce();
    const stMissing = await rig.status();
    r.ok('selected tab/window gone: refused with a reason, no geometry call, nothing falsely reported', stMissing.state === 'failed' && stMissing.reason === 'tab_missing' && boundsCalls(D, A, m1) === 0, JSON.stringify(stMissing));
    r.ok('...the companion remains usable (documents are one click away)', await shell.locator('#companion').count() === 1);
    await rig.select('B'); await rig.quiesce();
    r.eq('another valid selection (B) still works afterwards', [D.bounds(B), (await rig.status()).state], [C, 'browser']);
    rig.openWindow('A'); await rig.select('A'); await rig.quiesce();
    r.ok('retry works once Claude has repaired the inventory (A restored and placed)', same(D.bounds(A), C) && D.focusedWindowId === A, JSON.stringify([D.bounds(A), (await rig.status())]));

    // the selected windows.update rejects
    D.windows.get(B).left = 10;                                  // fixture: B was moved away, so placing it needs a geometry call
    D.fail('windows.update', a => a.id === B && a.props.left !== undefined, 'The window is busy');
    const m2 = D.trace.length;
    await rig.select('B'); await rig.quiesce();
    const stBusy = await rig.status();
    r.ok('a rejected windows.update: no false success, the reason is reported, nothing further was attempted', stBusy.state === 'failed' && stBusy.reason === 'window_update_failed' && /busy/.test(stBusy.message) && D.trace.slice(m2).filter(e => e.op === 'windows.update').length >= 1 && stBusy.result && stBusy.result.ok === false, JSON.stringify(stBusy));
    await shell.click('#browser-list li[data-kind="controlled"] button:has-text("Show controlled tab")');
    await shell.waitForSelector('.ref-msg[data-state="ok"]', { timeout: 20000 }); await rig.quiesce();
    r.eq('...and one retry (Show controlled tab) succeeds', [D.bounds(B), (await rig.status()).state], [C, 'browser']);

    // a tuck candidate disappears between the inventory and the tuck
    D.windows.get(B).state = 'normal';
    D.fail('tabs.get', a => a.id === IDS.B.tab, 'No tab with id: 51.');
    await rig.select('A'); await rig.quiesce();
    const lastTuck = rig.surface().last; const stTuck = await rig.status();
    r.ok('a disappearing tuck candidate is skipped and reported, the valid selection is placed exactly', lastTuck.ok === true && same(D.bounds(A), C) && lastTuck.skipped.some(x => x.reason === 'candidate_missing') && D.win(B).state === 'normal', JSON.stringify([lastTuck.skipped, D.win(B)]));
    r.ok('...and the companion says so instead of claiming everything was tucked', /could not be tucked away/.test(stTuck.message || ''), stTuck.message);

    // OS geometry clamping is never reported as exact
    D.windows.get(B).left = 10;                                  // fixture: B was moved away, so placing it needs a geometry call
    D.clamp = b => ({ ...b, width: Math.min(b.width, 1000) });
    await rig.select('B'); await rig.quiesce();
    const stClamp = await rig.status();
    r.ok('OS clamping: reported as placed-but-adjusted with the actual rectangle, never exact', stClamp.state === 'placed_inexact' && stClamp.result.exact === false && stClamp.result.actual.width === 1000 && stClamp.result.requested.width === C.width && /adjusted/.test(stClamp.message), JSON.stringify(stClamp));
    D.clamp = null;

    // closing the companion: it stays closed, and its lease can no longer move windows
    const eff = D.effects().length;
    await shell.close();
    await sleep(1800);                                                    // the desktop notices the closed window
    r.ok('the surface lease ended with the page (placement is off)', rig.surface().expiresAt === 0, JSON.stringify(rig.surface().expiresAt));
    await rig.observe('A'); await rig.observe('B');
    await rig.dpage.click('#selA'); await sleep(1500);
    r.ok('closed companion stays closed: a selection does not reopen it', rig.ctx.pages().filter(p => !p.isClosed()).length === 1);
    r.eq('...and no window was moved on behalf of the closed companion', D.effects().length, eff);
    r.eq('no forbidden Chrome call in any failure scenario', D.forbidden, []);
    r.ok('no unhandled promise rejection', unhandled.length === 0, unhandled.join('|').slice(0, 300));
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally { await rig.close(); }
  const gitAfter = fingerprint(repo, skip);
  r.ok('no writes outside the isolated profiles and temporary homes (no file in the checkout changed size or mtime during this case)', gitBefore === gitAfter, gitBefore.split('\n').filter(x => !gitAfter.split('\n').includes(x)).slice(0, 4).join(' | '));
  return { ...r.result(), subs: r.subs };
}
function w3(rig) { rig.w.chrome.dropGroup('convA'); }

module.exports = { authentication, failures_and_bounds };
