'use strict';
// FocusOutputs::host_actions, ::action_authority, ::action_failures (see acceptance.cjs).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

async function settle(w, n = 4) { for (let i = 0; i < n; i += 1) { await w.env.tick(); await new Promise(r => setTimeout(r, 30)); } }
const NAME = 'spaced it\'s $HOME; name & "x".html';
const OPEN_BIN = '/usr/bin/open';
const openPanel = async shell => { if (await shell.locator('#project-panel').isHidden()) await shell.click('#project-outputs'); await shell.waitForSelector('#project-panel:not([hidden])'); };
const outId = async (w, tok, inc, title) => (await w.companion(tok, inc)).inventory.outputs.find(o => o.title === title).id;
const cardBtn = (id, action) => `#project-gallery .thumb[data-output-id="${id}"] button[data-action="${action}"]`;
const listBtn = (id, action) => `#project-list li[data-output-id="${id}"] button[data-action="${action}"]`;
const msgOf = (shell, id) => shell.evaluate(i => { const m = document.querySelector(`#project-list li[data-output-id="${i}"] .file-msg`); return m ? { state: m.dataset.state, text: m.textContent } : null; }, id);

async function host_actions(ctx, L) {
  const r = L.recorder('host_actions');
  const w = await L.makeWorld({ tag: 'act' });
  w.session('hA');
  const file = w.write(NAME, L.htmlDoc('HOST ACTION FILE'));
  await settle(w);
  const tok = await w.token(); const inc = await w.incarnation('hA');
  const id = await outId(w, tok, inc, NAME);
  const canonical = fs.realpathSync(file);
  await w.startHelper();
  const ui = await L.openShell(w, 'hA'); const shell = ui.shell;
  await openPanel(shell);
  await shell.waitForSelector(cardBtn(id, 'open'));
  await L.sleep(800);
  r.eq('no native command ran before any click (listing, thumbnails and the panel are passive)', w.native.calls.length, 0);
  r.ok('the panel says the actions act on the Matrix host', /Matrix host/.test(await shell.locator('#project-panel').innerText()) && (await shell.locator('.host-note').count()) >= 2, '');
  // Open
  await shell.click(cardBtn(id, 'open'));
  await L.H.waitFor(() => w.native.calls.length >= 1, { timeoutMs: 8000, everyMs: 50, what: 'native open' });
  await L.sleep(300);
  r.eq('Open invoked exactly one fixed /usr/bin/open array call with the canonical path, shell disabled', w.native.calls.map(c => ({ file: c.file, args: c.args, shell: c.shell })), [{ file: OPEN_BIN, args: [canonical], shell: false }]);
  const m1 = await msgOf(shell, id);
  r.ok('success says the request was accepted, never that a window appeared', !!m1 && m1.state === 'ok' && /Requested/.test(m1.text) && !/window|appeared|observed|displayed|opened it/i.test(m1.text), JSON.stringify(m1));
  // Show in Finder
  await shell.click(listBtn(id, 'reveal'));
  await L.H.waitFor(() => w.native.calls.length >= 2, { timeoutMs: 8000, everyMs: 50, what: 'native reveal' });
  await L.sleep(300);
  r.eq('Show in Finder invoked exactly one call with -R and the canonical path intact', w.native.calls.slice(1).map(c => ({ file: c.file, args: c.args, shell: c.shell })), [{ file: OPEN_BIN, args: ['-R', canonical], shell: false }]);
  const m2 = await msgOf(shell, id);
  r.ok('reveal success is also only "requested"', !!m2 && m2.state === 'ok' && /Finder/.test(m2.text) && !/window|appeared|observed/i.test(m2.text), JSON.stringify(m2));
  // the helper itself ran nothing
  let kids = '';
  try { kids = execFileSync('pgrep', ['-P', String(w.helper.pid)], { encoding: 'utf8' }).trim(); } catch { kids = ''; }
  r.eq('the helper process has no child processes (it only relays intent)', kids, '');
  // busy double click
  w.native.delayMs = 700;
  const before = w.native.calls.length;
  await shell.evaluate(sel => { const b = document.querySelector(sel); b.click(); b.click(); document.querySelector(sel).click(); }, cardBtn(id, 'open'));
  await L.sleep(150);
  const disabled = await shell.evaluate(([a, b]) => [document.querySelector(a).disabled, document.querySelector(b).disabled], [cardBtn(id, 'open'), cardBtn(id, 'reveal')]);
  r.eq('while a request is in flight both actions of that file are disabled (busy state)', disabled, [true, true]);
  await L.sleep(1400);
  r.eq('a double click invoked the native action once', w.native.calls.length - before, 1);
  w.native.delayMs = 0;
  // The raw helper route: no command before a deliberate request, typed refusal for bad input, no process either
  ctx.evidence.host_actions = { calls: w.native.calls };
  return r.result();
}

// ---- helper-level requests (real HTTP to the helper, explicit Host/cookie/headers) -----------------------
function rawRequest(port, { method = 'GET', pathname, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, res => {
      const chunks = []; res.on('data', d => chunks.push(d));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, json, text, headers: res.headers }); });
    });
    req.on('error', reject); req.end(body);
  });
}

async function action_authority(ctx, L) {
  const r = L.recorder('action_authority');
  const w = await L.makeWorld({ tag: 'auth', projects: 2 });
  w.session('sA', w.roots[0]); w.session('sB', w.roots[0]); w.session('sC', w.roots[1]); w.session('sX', w.roots[0]);
  const outside = path.join(w.base, 'outside-secret.html'); fs.writeFileSync(outside, L.htmlDoc('OUTSIDE'));
  const files = {};
  for (const n of ['good', 'priv', 'cand', 'del', 'link', 'forget', 'rev']) files[n] = w.write(`${n}.html`, L.htmlDoc(n));
  const tok = await w.token();
  const incA = await w.incarnation('sA'); const incB = await w.incarnation('sB'); const incC = await w.incarnation('sC'); const incX = await w.incarnation('sX');
  const reg = async (name, file, extra) => (await w.register(tok, name, file, extra)).json;
  const good = await reg('sA', files.good); const priv = await reg('sA', files.priv, { visibility: 'session' });
  const evA = await w.paneEvidence('sA'); const evPart = { socketPath: evA.socketPath, serverPid: evA.serverPid, serverBirth: evA.serverBirth, sessionId: evA.sessionId, sessionCreated: evA.sessionCreated };
  const cand = (await w.env.req('POST', '/outputs', { token: tok, body: { evidence: evPart, event: { id: 'cand-1', source: 'write' }, locator: { type: 'file', path: files.cand }, strength: 'hint' } })).json;
  const urlOut = (await w.env.req('POST', '/outputs', { token: tok, body: { evidence: evPart, event: { id: 'url-1', source: 'export' }, locator: { type: 'url', url: 'https://example.com/x' }, visibility: 'session' } })).json;
  const del = await reg('sA', files.del); const link = await reg('sA', files.link); const forget = await reg('sA', files.forget); const rev = await reg('sA', files.rev);
  await w.companion(tok, incB);
  const cmp = await w.companion(tok, incA);
  const cmpC = await w.companion(tok, incC);
  const meta = id => { const o = [...cmp.inventory.outputs, ...cmp.inventory.candidates].find(x => x.id === id); return o; };
  const revOf = id => meta(id).contentRevision;
  r.ok('fixtures are registered (good eligible, candidate unconfirmed)', !!good.outputId && !!cand.outputId && cand.eligible === false && !!urlOut.outputId, JSON.stringify([good, cand]));
  const body = (inc, outputId, over = {}) => ({ binding: { incarnation: inc }, outputId, contentRevision: revOf(outputId), action: 'open', ...over });
  // fixtures that mutate AFTER registration
  fs.unlinkSync(files.del);
  fs.unlinkSync(files.link); fs.symlinkSync(outside, files.link);
  fs.appendFileSync(files.rev, '<!-- changed -->');
  const forgetRevision = (await w.companion(tok, incA)).revision;
  const fr = await w.api('DELETE', `/outputs/${forget.outputId}`, tok, { binding: { incarnation: incA }, expectedRevision: forgetRevision });
  r.eq('forget fixture removed', fr.status, 200);

  const roTok = await w.token(['visual:read']); const prodTok = await w.token(['visual:produce']);
  const wrongProj = await w.token(['visual:read', 'visual:write'], [cmpC.projectId]);
  const revokedTok = await w.token(['visual:read', 'visual:write']);
  w.env.visual.auth.revoke(/^mvc_([0-9a-f]{16})_/.exec(revokedTok)[1]);
  await w.session('sKill'); const incKill = await w.incarnation('sKill'); w.env.killSession('sKill');
  const table = [
    ['missing credentials', null, body(incA, good.outputId), 401],
    ['revoked credentials', revokedTok, body(incA, good.outputId), 401],
    ['read-only credentials', roTok, body(incA, good.outputId), 403],
    ['produce-only credentials', prodTok, body(incA, good.outputId), 403],
    ['credentials for another project', wrongProj, body(incA, good.outputId), 403],
    ['another session\'s private output', tok, body(incB, priv.outputId), 404],
    ['stale incarnation (session ended)', tok, body(incKill, good.outputId), 409],
    ['stale revision (wrong hash)', tok, body(incA, good.outputId, { contentRevision: '0000000000000000' }), 409],
    ['stale revision (file changed since it was recorded)', tok, body(incA, rev.outputId), 409],
    ['forgotten output', tok, { ...body(incA, good.outputId), outputId: forget.outputId, contentRevision: '0000000000000000' }, 404],
    ['candidate', tok, body(incA, cand.outputId), 422],
    ['deployed URL output', tok, body(incA, urlOut.outputId), 422],
    ['deleted file', tok, body(incA, del.outputId), 410],
    ['symlink replaced to a file outside the root', tok, body(incA, link.outputId), 403],
    ['extra field: path', tok, body(incA, good.outputId, { path: '/etc/passwd' }), 422],
    ['extra field: url', tok, body(incA, good.outputId, { url: 'https://example.com' }), 422],
    ['extra field: command', tok, body(incA, good.outputId, { command: 'rm -rf /' }), 422],
    ['extra field: argv', tok, body(incA, good.outputId, { argv: ['-a', 'Calculator'] }), 422],
    ['extra field inside binding', tok, body(incA, good.outputId, { binding: { incarnation: incA, path: '/etc' } }), 422],
    ['invalid action', tok, body(incA, good.outputId, { action: 'delete' }), 422],
    ['action in the wrong case', tok, body(incA, good.outputId, { action: 'OPEN' }), 422],
    ['missing action', tok, body(incA, good.outputId, { action: undefined }), 422],
    ['output id that is not an id', tok, body(incA, good.outputId, { outputId: '../../etc/passwd' }), 422],
    ['untrusted Origin', tok, body(incA, good.outputId), 403, { Origin: 'http://evil.example' }],
    ['"null" Origin', tok, body(incA, good.outputId), 403, { Origin: 'null' }],
  ];
  const rows = [];
  for (const [name, token, b, status, headers] of table) {
    const res = await w.env.req('POST', '/files/action', { token: token || undefined, body: b, headers: headers || {} });
    // typed error: {error:{code}} from the registry, or the ingress guard's own {error:'...'} refusal of foreign Origins
    const typed = !!(res.json && res.json.error && (typeof res.json.error.code === 'string' || typeof res.json.error === 'string'));
    rows.push({ name, status: res.status, code: res.json && res.json.error && res.json.error.code });
    r.ok(`refused: ${name}`, res.status === status && typed, `${res.status} ${res.text.slice(0, 120)}`);
  }
  r.eq('every refusal above invoked ZERO native calls', w.native.calls.length, 0);
  // positive controls
  const pos = await w.env.req('POST', '/files/action', { token: tok, body: body(incA, good.outputId) });
  r.ok('positive control: the same request for the valid file succeeds', pos.status === 200 && pos.json.accepted === true && w.native.calls.length === 1 && w.native.calls[0].args[0] === fs.realpathSync(files.good), `${pos.status} ${pos.text}`);
  const posReveal = await w.env.req('POST', '/files/action', { token: tok, body: body(incB, good.outputId, { action: 'reveal' }) });
  r.ok('positive control: a project file is also actionable from another session of the project', posReveal.status === 200 && w.native.calls.length === 2 && w.native.calls[1].args[0] === '-R', `${posReveal.status} ${posReveal.text}`);

  // helper route (real process): Host, Origin, cookie and local header
  await w.startHelper();
  const H = w.helper;
  const shellHost = H.shellHost; const shellOrigin = H.shellOrigin;
  const idx = await rawRequest(H.port, { pathname: '/', headers: { host: shellHost } });
  const cookie = String(idx.headers['set-cookie'] || '').split(';')[0];
  r.ok('the helper issues a local session cookie for its own shell host', /^vcl_s=/.test(cookie), String(idx.headers['set-cookie']));
  const goodBody = JSON.stringify({ incarnation: incA, outputId: good.outputId, contentRevision: revOf(good.outputId), action: 'open' });
  const hdr = (over = {}) => ({ host: shellHost, origin: shellOrigin, cookie, 'x-vc-local': '1', 'content-type': 'application/json', 'content-length': Buffer.byteLength(goodBody), ...over });
  const call = (over, bodyText = goodBody) => rawRequest(H.port, { method: 'POST', pathname: '/__vc/api/file-action', headers: { ...hdr(over), 'content-length': Buffer.byteLength(bodyText) }, body: bodyText });
  const hTable = [
    ['helper: wrong Host', { host: `evil.localhost:${H.port}` }, undefined, 404],
    ['helper: missing local cookie', { cookie: undefined }, undefined, 401],
    ['helper: wrong local cookie', { cookie: 'vcl_s=deadbeef' }, undefined, 401],
    ['helper: missing X-VC-Local header', { 'x-vc-local': undefined }, undefined, 403],
    ['helper: foreign Origin', { origin: 'http://evil.example' }, undefined, 403],
    ['helper: extra path field', {}, JSON.stringify({ incarnation: incA, outputId: good.outputId, contentRevision: revOf(good.outputId), action: 'open', path: '/etc/passwd' }), 422],
    ['helper: invalid action', {}, JSON.stringify({ incarnation: incA, outputId: good.outputId, contentRevision: revOf(good.outputId), action: 'rm' }), 422],
  ];
  const callsBefore = w.native.calls.length;
  for (const [name, over, b, status] of hTable) {
    const headers = { ...hdr(over) }; for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k];
    const text = b === undefined ? goodBody : b;
    const res = await rawRequest(H.port, { method: 'POST', pathname: '/__vc/api/file-action', headers: { ...headers, 'content-length': Buffer.byteLength(text) }, body: text });
    r.ok(`refused: ${name}`, res.status === status && !!(res.json && res.json.error && res.json.error.code), `${res.status} ${res.text.slice(0, 100)}`);
  }
  r.eq('every refused helper request invoked ZERO native calls', w.native.calls.length, callsBefore);
  const hp = await call({});
  r.ok('positive control through the helper: accepted, one native call with the canonical path', hp.status === 200 && hp.json.accepted === true && w.native.calls.length === callsBefore + 1 && w.native.calls[callsBefore].args[0] === fs.realpathSync(files.good), `${hp.status} ${hp.text}`);

  // delayed requests are revalidated right before the OS call: revoke / end the session while one waits
  const reg0 = w.env.registry; const orig = reg0.liveByIncarnation;
  const delayed = async (mutate, expectStatus, label, token) => {
    let release; const gate = new Promise(res => { release = res; }); let reached = false;
    reg0.liveByIncarnation = async (i, o) => { if (o && o.fresh) { reached = true; await gate; } return orig(i, o); };
    const n0 = w.native.calls.length;
    try {
      const p = w.env.req('POST', '/files/action', { token, body: body(incA, good.outputId) });
      await L.H.waitFor(() => reached, { timeoutMs: 8000, everyMs: 20, what: 'the delayed recheck' });
      await mutate();
      release();
      const res = await p;
      r.ok(`delayed request revalidated: ${label}`, res.status === expectStatus && w.native.calls.length === n0, `${res.status} ${res.text.slice(0, 100)} calls ${w.native.calls.length - n0}`);
    } finally { reg0.liveByIncarnation = orig; }
  };
  const tok2 = await w.token(); const cap2 = /^mvc_([0-9a-f]{16})_/.exec(tok2)[1];
  await delayed(async () => { w.env.visual.auth.revoke(cap2); }, 401, 'the credential was revoked while waiting', tok2);
  await delayed(async () => { w.env.killSession('sA'); await w.env.registry.snapshot({ fresh: true }); }, 409, 'the session ended while waiting', tok);
  r.eq('delayed refusals invoked no native calls beyond the earlier controls', w.native.calls.length, callsBefore + 1);
  ctx.evidence.action_authority = { refused: rows, nativeCallsTotal: w.native.calls.length };
  return r.result();
}

async function action_failures(ctx, L) {
  const r = L.recorder('action_failures');
  const w = await L.makeWorld({ tag: 'fail' });
  w.session('fA'); w.session('fB');
  const f1 = w.write('one.html', L.htmlDoc('ONE')); w.write('two.html', L.htmlDoc('TWO')); w.write('three.html', L.htmlDoc('THREE'));
  await settle(w);
  const tok = await w.token(); const incA = await w.incarnation('fA');
  const id1 = await outId(w, tok, incA, 'one.html'); const id2 = await outId(w, tok, incA, 'two.html'); const id3 = await outId(w, tok, incA, 'three.html');
  await w.startHelper();
  const ui = await L.openShell(w, 'fA'); const shell = ui.shell;
  await openPanel(shell);
  await shell.waitForSelector(listBtn(id1, 'open'));
  const click = async (id, action, mode) => {
    w.native.mode = mode; const n = w.native.calls.length;
    await shell.click(listBtn(id, action));
    await L.H.waitFor(() => w.native.calls.length > n, { timeoutMs: 8000, everyMs: 30, what: `native ${mode}` });
    await shell.waitForFunction(i => { const m = document.querySelector(`#project-list li[data-output-id="${i}"] .file-msg`); return m && m.dataset.state !== 'working'; }, id, { timeout: 10000 });
    await L.sleep(250);
    return { msg: await msgOf(shell, id), calls: w.native.calls.length - n };
  };
  const nz = await click(id1, 'open', 'nonzero');
  r.ok('non-zero exit: typed failure shown on that file, no success', nz.msg.state === 'error' && /could not do this/.test(nz.msg.text) && nz.calls === 1, JSON.stringify(nz));
  const to = await click(id2, 'open', 'timeout');
  r.ok('timeout: visible timeout feedback, no retry', to.msg.state === 'error' && /did not answer in time/.test(to.msg.text) && /Nothing was retried/.test(to.msg.text) && to.calls === 1, JSON.stringify(to));
  const sp = await click(id3, 'reveal', 'spawn');
  r.ok('process could not start: visible failure, no retry', sp.msg.state === 'error' && /could not do this/.test(sp.msg.text) && sp.calls === 1, JSON.stringify(sp));
  const statuses = ui.responses.filter(x => x.route === 'file-action').map(x => x.status);
  r.eq('the typed statuses reached the shell (502, 504, 502)', statuses, [502, 504, 502]);
  r.eq('no success message exists anywhere after the three failures', await shell.locator('.file-msg[data-state="ok"]').count(), 0);
  await L.sleep(1200);
  r.eq('no automatic retry happened (three clicks, three native calls)', w.native.calls.length, 3);
  // stale / deleted file
  fs.unlinkSync(f1);
  const before = w.native.calls.length;
  w.native.mode = 'ok';
  await shell.click(listBtn(id1, 'open'));
  await shell.waitForFunction(i => { const m = document.querySelector(`#project-list li[data-output-id="${i}"] .file-msg`); return m && m.dataset.state === 'error' && /missing|changed/.test(m.textContent); }, id1, { timeout: 10000 });
  r.eq('a deleted file reports missing and starts no native command', w.native.calls.length, before);
  r.ok('the missing message tells the user it is refreshing', /Refreshing/.test((await msgOf(shell, id1)).text), '');
  await w.env.tick();
  await shell.waitForFunction(i => !document.querySelector(`#project-list li[data-output-id="${i}"] .file-msg`) || true, id1);
  // switching sessions while the response is delayed: nothing attaches to the new session
  w.native.delayMs = 1500; w.native.mode = 'nonzero';
  await shell.click(listBtn(id2, 'open'));
  await L.H.waitFor(() => w.native.calls.length > before, { timeoutMs: 8000, everyMs: 30, what: 'delayed native call' });
  await ui.select('fB');
  await shell.waitForFunction(() => /fB/.test(document.getElementById('session-name').textContent), null, { timeout: 15000 });
  await L.sleep(2500);
  await openPanel(shell);
  await shell.waitForSelector(listBtn(id2, 'open'));
  r.eq('B shows no message from A\'s delayed failure', await shell.locator('#project-panel .file-msg').count(), 0);
  r.eq('B\'s buttons are not stuck busy', await shell.evaluate(sel => document.querySelector(sel).disabled, listBtn(id2, 'open')), false);
  w.native.delayMs = 0;
  // unsupported platform: a separate Matrix host reporting a non-macOS platform
  await L.cleanupAll();
  const w2 = await L.makeWorld({ tag: 'fail2', hostPlatform: 'linux' });
  w2.session('pA'); w2.write('p.html', L.htmlDoc('P')); await settle(w2);
  const tok2 = await w2.token(); const inc2 = await w2.incarnation('pA'); const idp = await outId(w2, tok2, inc2, 'p.html');
  await w2.startHelper();
  const ui2 = await L.openShell(w2, 'pA');
  await openPanel(ui2.shell);
  await ui2.shell.waitForSelector(listBtn(idp, 'open'));
  await ui2.shell.click(listBtn(idp, 'open'));
  await ui2.shell.waitForFunction(i => { const m = document.querySelector(`#project-list li[data-output-id="${i}"] .file-msg`); return m && m.dataset.state === 'error'; }, idp, { timeout: 10000 });
  const um = await msgOf(ui2.shell, idp);
  r.ok('unsupported platform: typed 501 shown as an error, nothing executed', /macOS/.test(um.text) && ui2.responses.some(x => x.route === 'file-action' && x.status === 501) && w2.native.calls.length === 0, JSON.stringify([um, w2.native.calls.length]));
  ctx.evidence.action_failures = { statuses, unsupported: um };
  return r.result();
}

module.exports = { host_actions, action_authority, action_failures };
void os;
