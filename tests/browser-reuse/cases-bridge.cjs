'use strict';
// Integration::bridge - the production bridge code against Chrome API doubles and the real Matrix
// server, plus the SHIPPED UNPACKED extension in an isolated Chromium profile (no Anthropic
// extension, no login: this validates the bridge only, not live Claude compatibility).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const L = require('./lib.cjs');
const { bridgeOrigin } = require('./cases-misc.cjs');

process.env.MATRIX_BROWSER_FOCUS_WAIT_MS = process.env.MATRIX_BROWSER_FOCUS_WAIT_MS || '1500';
const bridgeCore = require(path.join(L.ROOT, 'browser/matrix-focus/bridge-core.js'));
const ORIGIN = bridgeOrigin();
const U = 'https://example.test/work?q=1#part';

// Records every Chrome API touch; anything outside the four allowed calls is a recorded violation.
function chromeDouble(tabs) {
  const calls = []; const bad = [];
  // The snap/sweep core READS tabs and windows (never recorded as a legacy-command call); every other API touch is a violation.
  const allowed = {
    tabs: { query: async () => [], get: async id => { calls.push(`tabs.get`); const t = tabs[id]; if (!t) throw new Error('No tab with id'); return { ...t }; }, update: async (id, props) => { calls.push('tabs.update'); if (JSON.stringify(Object.keys(props)) !== '["active"]' || props.active !== true) bad.push(`tabs.update ${JSON.stringify(props)}`); return {}; } },
    windows: { getAll: async () => [], getLastFocused: async () => ({ id: 0 }), get: async () => { calls.push('windows.get'); return { state: 'normal' }; }, update: async (id, props) => { calls.push('windows.update'); if (Object.keys(props).some(k => !['focused', 'state'].includes(k))) bad.push(`windows.update ${JSON.stringify(props)}`); return {}; } },
  };
  const guard = (ns, name) => new Proxy(allowed[ns] || {}, { get: (t, k) => (k in t ? t[k] : (...a) => { bad.push(`${ns}.${String(k)}`); return Promise.resolve(); }) });
  return { chrome: { tabs: guard('tabs'), windows: guard('windows'), tabGroups: guard('tabGroups') }, calls, bad };
}

function makeStorage(cfg, sess = {}) { return { get: async () => ({ config: cfg }), set: async () => {}, getSession: async () => ({ bootId: sess.bootId }), setSession: async o => Object.assign(sess, o) }; }

function rawPost(port, route, { headers = {}, body = {} } = {}) {
  return new Promise(resolve => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: `/api/visual/v1${route}`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, res => {
      const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString('utf8') }));
    });
    req.on('error', e => resolve({ status: 0, text: String(e) })); req.end(data);
  });
}

async function bridge() {
  const r = L.recorder('Integration::bridge');
  const w = await L.makeWorld({ tag: 'bridge' });
  const cleanup = [];
  try {
    const b1 = await w.init();
    const b2 = await w.pairBrowser('Other profile', 'other-device');
    const pane = w.session('sBr'); const C = w.claude(pane, 'convBr'); await C.sessionStart();
    const inc = await w.incarnation('sBr');
    w.chrome.seed('convBr', [{ id: 21, url: U }, { id: 22, url: 'https://example.test/second' }], { groupId: 7 });
    await C.call('tabs_context_mcp', { createIfEmpty: false });
    const ref = () => w.refs(inc).then(x => x.json.references.find(q => q.kind === 'controlled' && q.tabId === 21));
    const refId = (await ref()).id;
    const sessions = {};          // one browser-session store per paired browser, like chrome.storage.session
    const mk = (cfg, tabs, opts = {}) => {
      const d = chromeDouble(tabs);
      const br = bridgeCore.createBridge({ chrome: d.chrome, fetch: (u, i) => fetch(u, { ...i, headers: { ...i.headers, Origin: opts.origin || ORIGIN } }), storage: makeStorage(cfg, sessions[cfg.browserId] || (sessions[cfg.browserId] = {})), now: opts.now });
      return { d, br };
    };
    const tab = (over = {}) => ({ 21: { id: 21, groupId: 7, url: U, windowId: 3, ...over } });
    // focus returns when the bridge answers; run it concurrently with one bridge poll
    const focusWith = async (bridgeObj, ref0 = refId) => {
      const p = w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: ref0 });
      await L.sleep(120);
      const polled = bridgeObj ? await bridgeObj.br.pollOnce(1500) : null;
      const res = await p;
      return { res, polled };
    };

    // ---- positive: verify, then activate the tab and its window; never reparent
    const ok = mk(b1, tab());
    r.ok('hello: pairing accepted, generation assigned', (await ok.br.hello()).ok === true);
    const pos = await focusWith(ok);
    r.ok('positive: API reports focused', pos.res.status === 200 && pos.res.json.state === 'focused', JSON.stringify(pos.res.json));
    r.eq('positive: exactly get -> activate tab -> get window -> focus window', ok.d.calls, ['tabs.get', 'tabs.update', 'windows.get', 'windows.update']);
    r.eq('positive: zero move/group/close/create/navigate calls', ok.d.bad, []);
    const again = await focusWith(ok);
    r.ok('repeating Show works the same and still touches nothing else', again.res.status === 200 && ok.d.bad.length === 0, JSON.stringify(again.res.json));

    // ---- refusals: each leaves ZERO effect calls (tabs.get is read-only)
    const refuse = async (name, tabs, reason, mutate) => {
      await C.call('tabs_context_mcp', { createIfEmpty: false });          // a refusal marks the reference stale; Claude re-observes
      const x = mk(b1, tabs); await x.br.hello();
      if (mutate) await mutate(x);
      const out = await focusWith(x);
      const effects = x.d.calls.filter(c => c !== 'tabs.get');
      r.ok(`${name}: refused (${reason}) with no effect`, out.res.status === 409 && out.res.json.error.code === reason && effects.length === 0 && x.d.bad.length === 0, JSON.stringify([out.res.json, x.d.calls, x.d.bad]));
    };
    await refuse('changed group', tab({ groupId: 8 }), 'group_changed');
    await refuse('tab no longer exists', {}, 'tab_missing');
    // forged command: right shape, wrong mac -> no effect
    const forged = mk(b1, tab()); await forged.br.hello();
    const fr = await forged.br.handleCommand({ id: 'cmd_x', browserId: b1.browserId, generation: forged.br.state().generation, tabId: 21, groupId: 7, expectedUrl: U, expiresAt: Date.now() + 10000, mac: '0'.repeat(64) });
    r.ok('forged command: refused, no effect', fr.reason === 'forged_command' && forged.d.calls.length === 0, JSON.stringify([fr, forged.d.calls]));
    const wrongBrowser = await forged.br.handleCommand({ id: 'c', browserId: b2.browserId, generation: forged.br.state().generation, tabId: 21, groupId: 7, expectedUrl: U, expiresAt: Date.now() + 10000, mac: '0'.repeat(64) });
    r.ok('command for another browser: refused, no effect', wrongBrowser.reason === 'wrong_browser' && forged.d.calls.length === 0);
    const malformed = await forged.br.handleCommand({ tabId: '21' });
    r.ok('malformed command: refused', malformed.reason === 'malformed_command' && forged.d.calls.length === 0);
    // expired: the bridge clock moves past the command's expiry AFTER hello (so hello's skew correction
    // cannot absorb it). Re-observe first so the focus is accepted and a command really is queued.
    await C.call('tabs_context_mcp', { createIfEmpty: false });
    let clockOff = 0;
    const late = mk(b1, tab(), { now: () => Date.now() + clockOff });
    await late.br.hello();
    clockOff = 60000;
    const cmdsBeforeExp = Object.keys(w.state().commands).length;
    const expiredOut = await focusWith(late);
    const expCmd = Object.values(w.state().commands).slice(cmdsBeforeExp)[0];
    r.ok('expired command: queued and delivered to the bridge, then refused as expired with no effect',
      !!expCmd && expCmd.state === 'failed' && expiredOut.polled && expiredOut.polled.handled === 1
      && expiredOut.res.status === 409 && expiredOut.res.json.error.code === 'expired'
      && late.d.calls.length === 0 && late.d.bad.length === 0, JSON.stringify([expiredOut.res.json, expCmd && expCmd.state, expiredOut.polled, late.d.calls]));
    // generation: a restarted browser (new bootId) invalidates an in-flight command
    await C.call('tabs_context_mcp', { createIfEmpty: false });
    const g1 = mk(b1, tab()); await g1.br.hello();
    const cmdsBeforeGen = Object.keys(w.state().commands).length;
    const pending = w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: refId });
    await L.sleep(120);
    const queued = Object.values(w.state().commands).slice(cmdsBeforeGen)[0];
    r.ok('generation: the command was really queued for the old generation before the restart', !!queued && queued.state === 'queued', JSON.stringify(queued && queued.state));
    await w.env.req('POST', '/browser/bridge/hello', { headers: { authorization: `Bearer ${b1.token}`, origin: ORIGIN }, body: { bootId: 'restarted-boot-1', protocol: '1' } });
    const oldPoll = await g1.br.pollOnce(300);          // the pre-restart bridge instance still holds the old generation
    // a bridge that has re-said hello (current generation) must still not be handed the old-generation command
    const g2 = mk(b1, tab()); await g2.br.hello();
    const newPoll = await g2.br.pollOnce(300);
    r.ok('the old-generation command is not delivered to the current-generation bridge either', newPoll.ok === true && newPoll.handled === 0 && g2.d.calls.length === 0, JSON.stringify([newPoll, g2.d.calls]));
    const gm = await g2.br.handleCommand({ id: 'cmd_g', browserId: b1.browserId, generation: g2.br.state().generation + 1, tabId: 21, groupId: 7, expectedUrl: U, expiresAt: Date.now() + 10000, mac: '0'.repeat(64) });
    r.ok('bridge-side guard: a command for another generation is refused as generation_mismatch (before any mac or tab access)', gm.reason === 'generation_mismatch' && g2.d.calls.length === 0, JSON.stringify([gm, g2.d.calls]));
    const res = await pending;
    const afterCmd = Object.values(w.state().commands).slice(cmdsBeforeGen)[0];
    r.ok('browser restart (new generation): the old-generation poll is rejected and the queued command is never delivered or run',
      oldPoll.ok === false && oldPoll.reason === 'generation_mismatch' && res.status === 409 && res.json.error.code === 'browser_unresponsive'
      && afterCmd && afterCmd.state === 'failed' && !afterCmd.deliveredAt && g1.d.calls.length === 0, JSON.stringify([oldPoll, res.json, afterCmd && afterCmd.state, g1.d.calls]));
    // After a reconnect the reference is NOT refused up front (user decision 2026-11-18: an extension
    // reload must not make every page unshowable); the queued command carries the CURRENT generation
    // and the bridge verifies the live tab itself.
    const cmdsBeforeRe = Object.keys(w.state().commands).length;
    const reFocus = w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: refId });
    await L.sleep(150);
    const reCmd = Object.values(w.state().commands).slice(cmdsBeforeRe)[0];
    await g2.br.pollOnce(300);                                                  // the current bridge answers it
    const reRes = await reFocus;
    r.ok('after a reconnect the reference is still showable: a command is queued for the current generation and not refused as stale',
      !!reCmd && reCmd.generation === w.state().browsers[b1.browserId].generation && !(reRes.json && reRes.json.error && reRes.json.error.code === 'stale_reference'),
      JSON.stringify([reCmd && { gen: reCmd.generation, state: reCmd.state }, reRes.json]));
    await C.call('tabs_context_mcp', { createIfEmpty: false });                // re-observe under the new generation
    // wrong device / other bridge never receives this reference's command
    const other = mk(b2, tab()); await other.br.hello();
    const wrongDev = await focusWith(other);
    r.ok('another paired browser receives nothing and nothing runs', wrongDev.res.status === 409 && other.d.calls.length === 0, JSON.stringify([wrongDev.res.json, other.d.calls]));
    // disconnected profile
    w.env.clock.offset += 60000;
    const disc = await w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: refId });
    r.ok('disconnected profile: actionable error naming the device', disc.status === 409 && disc.json.error.code === 'browser_disconnected' && /test-laptop/.test(disc.json.error.message), JSON.stringify(disc.json));
    w.env.clock.offset = 0;

    // ---- who may talk to the bridge routes
    const hdr = (o, tok) => ({ ...(o ? { origin: o } : {}), authorization: `Bearer ${tok}` });
    const ev = [
      ['web origin with a valid bridge token', hdr('http://evil.test', b1.token), 403],
      ['Matrix\'s own origin with a valid bridge token', hdr(w.env.origin, b1.token), 403],
      ['a different extension id with a valid token', hdr(`chrome-extension://${'a'.repeat(32)}`, b1.token), 403],
      ['no Origin with a valid bridge token', hdr(null, b1.token), 403],
      ['the right origin but a wrong secret', hdr(ORIGIN, `mvb_${b1.browserId}_${'0'.repeat(64)}`), 401],
      ['the right origin and no credential', { origin: ORIGIN }, 401],
    ];
    for (const [name, headers, want] of ev) { const x = await rawPost(w.env.port, '/browser/bridge/poll', { headers, body: { waitMs: 0, generation: 1 } }); r.ok(`bridge route: ${name} -> ${want}`, x.status === want, JSON.stringify(x)); }
    const visTok = await w.env.pair(['visual:read', 'visual:write', 'visual:produce']);
    const asVisual = await rawPost(w.env.port, '/browser/bridge/hello', { headers: hdr(ORIGIN, visTok), body: { bootId: 'abcdefgh1' } });
    r.ok('a Matrix visual credential cannot act as a bridge', asVisual.status === 401, JSON.stringify(asVisual));
    const bridgeOnVisual = await w.env.req('GET', `/browser/references?incarnation=${inc}`, { token: b1.token });
    const bridgeOnCatalog = await w.env.req('GET', `/catalog?incarnation=${inc}`, { token: b1.token });
    r.ok('a bridge credential cannot read references or the catalog', bridgeOnVisual.status === 401 && bridgeOnCatalog.status === 401, `${bridgeOnVisual.status}/${bridgeOnCatalog.status}`);
    // revocation
    const un = await w.browserCli(['unpair', '--home', w.env.home, '--browser-id', b1.browserId]);
    const afterRevoke = mk(b1, tab());
    const h = await afterRevoke.br.hello();
    r.ok('revoked token: hello and poll fail, nothing runs', un.code === 0 && h.ok === false && h.reason === 'unauthorized' && afterRevoke.d.calls.length === 0, JSON.stringify(h));
    const dead = await w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: refId });
    r.ok('after unpair the reference reads disconnected and cannot be shown', dead.status === 409 && dead.json.error.code === 'browser_unpaired', JSON.stringify(dead.json));
    const credStored = fs.readFileSync(path.join(w.env.home, 'visual/browser/state.json'), 'utf8');
    r.ok('only the credential hash is stored server-side', !credStored.includes(b1.token) && !credStored.includes(b2.token));
    const manifest = JSON.parse(fs.readFileSync(path.join(L.ROOT, 'browser/matrix-focus/manifest.json'), 'utf8'));
    r.ok('manifest: minimal permissions, no content scripts, no broad host access', JSON.stringify(manifest.permissions.sort()) === '["alarms","storage","tabGroups","tabs"]' && !manifest.content_scripts && !(manifest.host_permissions || []).some(p => /<all_urls>|\*:\/\/\*\/|https?:\/\/\*\//.test(p)) && !(manifest.optional_host_permissions || []).some(p => /<all_urls>|https?:\/\/\*\//.test(p)), JSON.stringify(manifest.permissions));
    const coreSrc = fs.readFileSync(path.join(L.ROOT, 'browser/matrix-focus/bridge-core.js'), 'utf8');
    r.ok('bridge source calls no create/move/group/remove/reload API', !/chrome\.(tabs|windows|tabGroups)\.(create|move|group|ungroup|remove|reload|duplicate|discard)\b/.test(coreSrc) && !/chrome\.scripting|executeScript|tabs\.update\(\s*[^,]+,\s*\{\s*url/.test(coreSrc));
    await chromium(w, r, cleanup);
  } catch (e) { r.ok('case ran to completion', false, e.stack); } finally {
    for (const f of cleanup.reverse()) { try { await f(); } catch { /* closing */ } }
    await w.close();
  }
  return { ...r.result(), subs: r.subs };
}

function loadPlaywright() {
  const { execFileSync } = require('child_process');
  for (const base of [path.join(L.ROOT, 'tests', 'acceptance'), L.ROOT]) { try { return require(require.resolve('playwright', { paths: [base] })); } catch { /* next */ } }
  return require(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'playwright'));
}

// Real Chromium + the shipped unpacked bridge. Tab/window/group IDs below are Chrome's own.
async function chromium(w, r, cleanup) {
  const pw = loadPlaywright();
  const site = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(`<title>${q.url}</title><h1>${q.url}</h1>`); });
  await new Promise(res => site.listen(0, '127.0.0.1', res)); cleanup.push(() => new Promise(res => site.close(res)));
  const base = `http://127.0.0.1:${site.address().port}`;
  const ext = path.join(L.ROOT, 'browser', 'matrix-focus');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'br-chromium-')); cleanup.push(async () => fs.rmSync(profile, { recursive: true, force: true }));
  const ctx = await pw.chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  cleanup.push(() => ctx.close());
  let sw = ctx.serviceWorkers()[0]; if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  r.ok('the shipped unpacked extension loads under the pinned id', `chrome-extension://${extId}` === ORIGIN, extId);
  // Pair it through its own options page, the way a user would.
  const b = await w.pairBrowser('Chromium profile', 'ci-machine');
  const opts = await ctx.newPage();
  await opts.goto(`chrome-extension://${extId}/options.html`);
  await opts.fill('#cfg', JSON.stringify(b)); await opts.click('#save');
  await opts.waitForFunction(() => /Paired/.test(document.getElementById('msg').textContent));
  await opts.close();
  const connected = async () => { const s = w.state().browsers[b.browserId]; return s && s.generation > 0 && Date.now() - s.lastSeenAt < 5000; };
  for (let i = 0; i < 60 && !(await connected()); i += 1) await L.sleep(250);
  r.ok('the extension service worker said hello to Matrix (connected, generation assigned)', await connected(), JSON.stringify(w.state().browsers[b.browserId]));
  // Real windows/tabs/groups: window 1 has tab a (grouped) and tab b (active); window 2 is a separate window.
  const pa = await ctx.newPage(); await pa.goto(`${base}/a`);
  const pb = await ctx.newPage(); await pb.goto(`${base}/b`);
  const snap = () => sw.evaluate(async () => (await chrome.tabs.query({})).map(t => ({ id: t.id, windowId: t.windowId, groupId: t.groupId, url: t.url, active: t.active })));
  let tabs = await snap();
  const ta = tabs.find(t => t.url === `${base}/a`); const tb = tabs.find(t => t.url === `${base}/b`);
  const gid = await sw.evaluate(id => chrome.tabs.group({ tabIds: [id] }), ta.id);
  await pb.bringToFront();
  tabs = await snap();
  const before = JSON.stringify(tabs.map(t => [t.id, t.windowId, t.groupId, t.url]));
  r.ok('real Chrome IDs: tab a is in a real group and is NOT the active tab', gid > 0 && tabs.find(t => t.id === ta.id).groupId === gid && tabs.find(t => t.id === tb.id).active === true, JSON.stringify(tabs));
  // Observation through the real hook path with the REAL ids, then Show controlled tab.
  const pane = w.panes.sBr; const C = w.claude(pane, 'convChrome'); await C.sessionStart();
  const inc = await w.incarnation('sBr');
  const content = JSON.stringify({ availableTabs: [{ tabId: ta.id, title: 'a', url: `${base}/a` }], selectedTabId: ta.id, tabGroupId: gid });
  const savedCfg = fs.readFileSync(path.join(w.env.home, 'visual/browser/config.json'), 'utf8');
  fs.writeFileSync(path.join(w.env.home, 'visual/browser/config.json'), JSON.stringify({ enabled: true, browserId: b.browserId, toolPrefix: L.PREFIX }));
  await w.runHooks(pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: 'convChrome', tool_input: {}, tool_response: [{ type: 'text', text: content }] });
  const refs = (await w.refs(inc)).json.references.filter(x => x.conversationId === 'convChrome');
  const real = refs.find(x => x.tabId === ta.id);
  r.ok('Matrix holds a reference carrying Chrome\'s own tab id', !!real && real.status === 'observed', JSON.stringify(refs));
  const out = await w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: real.id });
  tabs = await snap();
  r.ok('Show controlled tab: the real bridge activated the real tab', out.status === 200 && tabs.find(t => t.id === ta.id).active === true && tabs.find(t => t.id === tb.id).active === false, JSON.stringify([out.json, tabs]));
  r.eq('no tab/window/group was created, moved, regrouped or closed', JSON.stringify(tabs.map(t => [t.id, t.windowId, t.groupId, t.url])), before);
  const focusedWin = await sw.evaluate(async () => (await chrome.windows.getLastFocused()).id);
  r.ok('the containing window is the last-focused window', focusedWin === tabs.find(t => t.id === ta.id).windowId, `${focusedWin}`);
  // real-browser negatives: recycle with a different URL first (still grouped), then leave the group
  await pa.goto(`${base}/recycled`); await pb.bringToFront();
  const rec = await w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: real.id });
  tabs = await snap();
  r.ok('tab now shows another page in its group in real Chrome: still shown (identity is tab + group)', rec.status === 200 && tabs.find(t => t.id === ta.id).active === true, JSON.stringify([rec.json, tabs.find(t => t.id === ta.id)]));
  await pa.goto(`${base}/a`); await pb.bringToFront();
  await w.runHooks(pane, 'PostToolUse', `${L.PREFIX}tabs_context_mcp`, { session_id: 'convChrome', tool_input: {}, tool_response: [{ type: 'text', text: content }] });
  await sw.evaluate(id => chrome.tabs.ungroup([id]), ta.id);
  const ung = await w.api('POST', '/browser/focus', { binding: { incarnation: inc }, referenceId: real.id });
  tabs = await snap();
  r.ok('tab left its group in real Chrome: refused, tab not activated', ung.status === 409 && ung.json.error.code === 'group_changed' && tabs.find(t => t.id === ta.id).active === false, JSON.stringify([ung.json, tabs.find(t => t.id === ta.id)]));
  fs.writeFileSync(path.join(w.env.home, 'visual/browser/config.json'), savedCfg);
}

module.exports = { bridge, chromeDouble, rawPost };
