'use strict';
// R5/R7: HTTP contract and errors, pairing and capabilities, Origin/CSRF, SSE subscriptions.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { makeEnv, mkdirs, HTML, tmpBase, paneListener, waitFor, sleep, ROOT } = require('./harness.cjs');
const { requestRevoke } = require('../../server/lib/visual/auth.js');
const { createEventHub } = require('../../server/lib/visual/events.js');

const DAY = 24 * 3600 * 1000;
const capIdOf = token => token.split('_')[1];

function runNode(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', d => { stdout += d; });
    child.on('close', status => resolve({ status, stdout }));
  });
}

async function project(tag, opts = {}) {
  const base = tmpBase(tag);
  const [root, other] = mkdirs(base, 'proj', 'other');
  for (const n of ['a', 'b']) fs.writeFileSync(path.join(root, `${n}.html`), HTML(n));
  fs.writeFileSync(path.join(other, 'f.html'), HTML('foreign'));
  const env = await makeEnv({ roots: [root, other], tag, ...opts });
  env.newSession('keep', root);
  env.newSession('s', root);
  env.newSession('o', other);
  const tok = await env.pair();
  const inc = (await env.catalog(tok, 's')).json.binding.incarnation;
  const incO = (await env.catalog(tok, 'o')).json.binding.incarnation;
  const reg = (id, locator, i = inc, extra = {}) => env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: i }, event: { id, source: 'export' }, locator, ...extra } });
  return { base, root, other, env, tok, inc, incO, reg, done: async () => { await env.close(); fs.rmSync(base, { recursive: true, force: true }); } };
}

module.exports = {
  async 'Registry::http_contract'(t) {
    const fault = { write: false };
    const storeIo = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, unlinkSync: fs.unlinkSync, renameSync: fs.renameSync,
      writeFileSync: (fd, x) => { if (fault.write) throw new Error('injected EIO'); return fs.writeFileSync(fd, x); } };
    const p = await project('hc', { storeIo });
    const { env, tok, inc, incO, root } = p;
    const texts = [];
    const req = async (...a) => { const r = await env.req(...a); texts.push(r.text); return r; };
    try {
      const X = (await p.reg('x', { type: 'file', path: path.join(root, 'a.html') })).json;
      const F = (await p.reg('f', { type: 'file', path: path.join(p.other, 'f.html') }, incO)).json;
      const pane = await paneListener(env, 'w', root);
      const incW = (await env.catalog(tok, 'w')).json.binding.incarnation;
      const R = (await p.reg('r', { type: 'url', url: `http://127.0.0.1:${pane.port}/` }, incW)).json;
      env.newSession('dead', root);
      const incDead = (await env.catalog(tok, 'dead')).json.binding.incarnation;
      env.killSession('dead');
      const cat = await req('GET', `/catalog?incarnation=${inc}`, { token: tok });
      const c = cat.json;
      const top = ['binding', 'identity', 'projectId', 'revision', 'outputs', 'candidates', 'preferences', 'selectedOutputId', 'resolutionReason', 'availability', 'notices', 'discovery'];
      t.check(top.every(k => k in c) && c.binding.incarnation === inc && typeof c.binding.session === 'string' && Number.isInteger(c.revision), 'catalog has every documented top-level field');
      t.check(['sessionPrimary', 'projectPrimary', 'lastViewed'].every(k => k in c.preferences) && ['state', 'lastSuccessAt', 'counters', 'reasons'].every(k => k in c.discovery), 'preferences and discovery health present');
      const o = c.outputs.find(x => x.id === X.outputId);
      const fields = ['id', 'kind', 'title', 'variant', 'adapter', 'visibility', 'owner', 'provenance', 'availability', 'eligible', 'firstObserved', 'lastObserved', 'revisionObservedAt', 'contentRevision'];
      t.check(fields.every(k => k in o) && ['state', 'reason', 'checkedAt', 'renderVerified'].every(k => k in o.availability), 'every documented output field present');
      const rev = c.revision;
      const unchanged = async label => { const now = (await env.catalog(tok, inc)).json; t.check(now.revision === rev && JSON.stringify(now.preferences) === JSON.stringify(c.preferences), `${label}: no state advancement`); };
      const put = (body, i = inc) => req('PUT', '/primary', { token: tok, body: { binding: { incarnation: i }, ...body } });
      const codes = {};
      let r = await put({ scope: 'session', outputId: X.outputId, expectedRevision: rev - 1 });
      codes.staleRevision = r.status; t.check(r.status === 409 && r.json.error.code === 'stale_revision', 'stale revision -> 409'); await unchanged('stale revision');
      r = await put({ scope: 'session', outputId: X.outputId, expectedRevision: rev }, incDead);
      codes.staleBinding = r.status; t.check(r.status === 409 && r.json.error.code === 'stale_binding', 'stale binding -> 409'); await unchanged('stale binding');
      const unknown = await put({ scope: 'session', outputId: 'o_ffffffffffffffffffffffff', expectedRevision: rev });
      const foreign = await put({ scope: 'session', outputId: F.outputId, expectedRevision: rev });
      codes.unknown = unknown.status; codes.foreign = foreign.status;
      t.check(unknown.status === 404 && foreign.status === 404, 'unknown and foreign IDs -> 404');
      t.check(JSON.stringify(unknown.json) === JSON.stringify(foreign.json), 'foreign ID response discloses nothing beyond unknown');
      await unchanged('unknown/foreign');
      const wcat = (await env.catalog(tok, incW)).json;
      r = await put({ scope: 'project', outputId: R.outputId, expectedRevision: wcat.revision }, incW);
      codes.privateProject = r.status; t.check(r.status === 422 && r.json.error.code === 'private_output', 'private runtime as project primary -> 422');
      r = await put({ scope: 'galaxy', outputId: X.outputId, expectedRevision: rev });
      t.check(r.status === 422, 'invalid scope -> 422');
      fault.write = true;
      r = await put({ scope: 'session', outputId: X.outputId, expectedRevision: rev });
      fault.write = false;
      codes.persistence = r.status; t.check(r.status === 503 && r.json.error.code === 'store_write_failed', 'failed persistence -> 503'); await unchanged('failed persistence');
      r = await req('POST', '/view', { token: tok, body: { binding: { incarnation: inc }, outputId: X.outputId, expectedRevision: rev - 1, acknowledgement: 'rendered' } });
      t.check(r.status === 409, 'stale View -> 409');
      r = await req('DELETE', '/outputs/o_ffffffffffffffffffffffff', { token: tok, body: { binding: { incarnation: inc }, expectedRevision: rev } });
      t.check(r.status === 404, 'Forget unknown -> 404');
      await unchanged('view/forget errors');
      r = await put({ scope: 'session', outputId: X.outputId, expectedRevision: rev });
      t.check(r.status === 200 && r.json.revision === rev + 1, 'valid mutation still succeeds with exactly one revision');
      const all = texts.join('\n');
      const leaks = [root, p.base, os.homedir() + '/', tok, '"pid"', 'birth', 'locator', 'dedupKey', incO, incW].filter(s => all.includes(s));
      t.check(leaks.length === 0, `responses leak nothing (found: ${leaks.length})`);
      t.observe('codes', codes);
    } finally { await p.done(); }
  },

  async 'Registry::pairing'(t) {
    const p = await project('pa', { bindAll: true });
    const { env, inc } = p;
    const cli = (...args) => runNode([path.join(ROOT, 'scripts', 'visual-pair'), ...args], { MATRIX_HOME: env.home, MATRIX_PORT: String(env.port) });
    try {
      const issued = await cli('issue', '--perms', 'read,write', '--projects', 'all');
      const code = issued.stdout.split('\n')[0];
      t.check(issued.status === 0 && /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(code), 'local CLI issues a pairing code');
      const pairing = fs.readdirSync(path.join(env.home, 'visual', 'pairing')).map(n => fs.readFileSync(path.join(env.home, 'visual', 'pairing', n), 'utf8')).join();
      t.check(!pairing.includes(code), 'pending code stored only as a hash');
      const both = await Promise.all([env.req('POST', '/pair', { body: { code } }), env.req('POST', '/pair', { body: { code } })]);
      const statuses = both.map(r => r.status).sort();
      t.check(statuses[0] === 201 && statuses[1] === 401, 'exactly one concurrent redemption wins');
      const winner = both.find(r => r.status === 201).json;
      const expiring = (await cli('issue', '--perms', 'read', '--ttl', '1')).stdout.split('\n')[0];
      await sleep(1300);
      const late = await env.req('POST', '/pair', { body: { code: expiring } });
      t.check(late.status === 401 && late.json.error.code === 'code_expired', 'expired code -> 401');
      t.check((await env.catalog(winner.token, inc)).status === 200, 'redeemed token works');
      await cli('revoke', winner.capability.id);
      const revoked = await env.req('GET', `/catalog?incarnation=${inc}`, { token: winner.token });
      t.check(revoked.status === 401 && revoked.json.error.code === 'revoked', 'revoked capability -> 401');
      const aging = await env.pair(['visual:read']);
      env.clock.offset = 31 * DAY;
      const expired = await env.req('GET', `/catalog?incarnation=${inc}`, { token: aging });
      env.clock.offset = 0;
      t.check(expired.status === 401 && expired.json.error.code === 'expired', 'expired capability -> 401');
      const otherProject = (await env.catalog(p.tok, p.incO)).json.projectId;
      const scoped = await env.pair(['visual:read', 'visual:write'], [otherProject]);
      const readOnly = await env.pair(['visual:read']);
      const wrong = await env.req('GET', `/catalog?incarnation=${inc}`, { token: scoped });
      const ro = await env.req('PUT', '/primary', { token: readOnly, body: { binding: { incarnation: inc }, scope: 'session', outputId: 'o_x', expectedRevision: 1 } });
      t.check(wrong.status === 403 && wrong.json.error.code === 'scope_denied', 'other-project token -> 403');
      t.check(ro.status === 403 && ro.json.error.code === 'permission_denied', 'read-only token cannot write -> 403');
      const valid = await env.pair(['visual:read']);
      const foreign = {
        eink: await env.req('GET', `/catalog?incarnation=${inc}`, { headers: { authorization: `Bearer ${'a'.repeat(64)}` } }),
        spike: await env.req('GET', `/catalog?incarnation=${inc}`, { headers: { authorization: 'Bearer vcgw_s_0123456789abcdef' } }),
        query: await env.req('GET', `/catalog?incarnation=${inc}&token=${valid}`),
        cookie: await env.req('GET', `/catalog?incarnation=${inc}`, { headers: { cookie: `vc_token=${valid}; authorization=Bearer ${valid}` } }),
      };
      t.check(Object.values(foreign).every(r => r.status === 401), 'e-ink, spike, query and cookie credentials all -> 401');
      const issueRoute = await env.req('POST', '/issue', { body: { perms: ['visual:read'] } });
      t.check(issueRoute.status === 404, 'no network issuance route');
      const lan = Object.values(os.networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal);
      t.check(!!lan, 'a non-loopback interface exists for the network check');
      const fresh = (await cli('issue', '--perms', 'read')).stdout.split('\n')[0];
      const remote = await fetch(`http://${lan.address}:${env.port}/api/visual/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: fresh }) });
      t.check(remote.status === 403, 'network caller without a trusted browser origin cannot redeem');
      const authDoc = fs.readFileSync(path.join(env.home, 'visual', 'auth.json'), 'utf8');
      const secrets = [winner.token, aging, scoped, readOnly, valid].map(x => x.split('_')[2]);
      t.check(!secrets.some(s => authDoc.includes(s)) && authDoc.includes('"hash"'), 'auth store holds hashes only');
      t.check(!env.logs.some(l => secrets.some(s => l.includes(s)) || l.includes(code)), 'no token or code in logs');
      await runNode([path.join(ROOT, 'scripts', 'visual-pair'), 'producer', '--projects', (await env.catalog(p.tok, inc)).json.projectId], { MATRIX_HOME: env.home, MATRIX_PORT: String(env.port) });
      const reg = await runNode([path.join(ROOT, 'scripts', 'visual-register'), '--incarnation', inc, '--file', path.join(p.root, 'b.html')], { MATRIX_HOME: env.home, MATRIX_PORT: String(env.port) });
      t.check(reg.status === 0 && reg.stdout.startsWith('201'), 'valid scoped CLI registration succeeds');
      // Malformed persisted auth state fails closed (A5-3): every variant is a typed 503 on both
      // authentication and redemption, with the original bytes untouched; a valid control works.
      const authFile = path.join(env.home, 'visual', 'auth.json');
      const ctlToken = await env.pair(['visual:read']);
      const ctlId = capIdOf(ctlToken);
      const validAuth = fs.readFileSync(authFile, 'utf8');
      const mutate = f => { const d = JSON.parse(validAuth); f(d); return JSON.stringify(d); };
      const authVariants = {
        missing_expiry: mutate(d => { delete d.caps[ctlId].expiresAt; }),
        string_expiry: mutate(d => { d.caps[ctlId].expiresAt = 'never'; }),
        bad_hash: mutate(d => { d.caps[ctlId].hash = 'zz'; }),
        bad_scope: mutate(d => { d.caps[ctlId].projects = 'all'; }),
        unknown_permission: mutate(d => { d.caps[ctlId].perms = ['visual:admin']; }),
        caps_null: mutate(d => { d.caps = null; }),
        caps_array: mutate(d => { d.caps = []; }),
      };
      const authSeen = {};
      for (const [name, bytes] of Object.entries(authVariants)) {
        await env.restart({}, () => { fs.writeFileSync(authFile, bytes); });
        const g = await env.req('GET', `/catalog?incarnation=${inc}`, { token: ctlToken });
        const { code: c2 } = require('../../server/lib/visual/auth.js').issueCode(path.join(env.home, 'visual'), { perms: ['visual:read'] });
        const pr = await env.req('POST', '/pair', { body: { code: c2 } });
        authSeen[name] = [g.status, g.json && g.json.error.code, pr.status];
        t.check(g.status === 503 && g.json.error.code === 'auth_store_corrupt' && pr.status === 503, `${name}: authentication and pairing refused (auth_store_corrupt)`);
        t.check(fs.readFileSync(authFile, 'utf8') === bytes, `${name}: auth bytes preserved`);
      }
      await env.restart({}, () => { fs.writeFileSync(authFile, validAuth); });
      t.check((await env.req('GET', `/catalog?incarnation=${inc}`, { token: ctlToken })).status === 200, 'valid auth state control authenticates');
      t.observe('authVariants', authSeen);
      let limited = 0;
      for (let i = 0; i < 12; i += 1) if ((await env.req('POST', '/pair', { body: { code: 'AAAA-AAAA-AAAA' } })).status === 429) limited += 1;
      t.check(limited > 0, 'redemption attempts are rate limited');
      t.observe('pairing', { concurrent: statuses, late: late.status, revoked: revoked.status, expired: expired.status, wrongScope: wrong.status, remote: remote.status, rateLimited: limited });
    } finally { await p.done(); }
  },

  async 'Registry::origin_csrf'(t) {
    const p = await project('oc');
    const { env, tok, inc } = p;
    try {
      const X = (await p.reg('x', { type: 'file', path: path.join(p.root, 'a.html') })).json;
      const Y = (await p.reg('y', { type: 'file', path: path.join(p.root, 'b.html') })).json;
      const rev0 = (await env.catalog(tok, inc)).json.revision;
      const body = (id, rev) => ({ binding: { incarnation: inc }, scope: 'session', outputId: id, expectedRevision: rev });
      const ok = await env.req('PUT', '/primary', { token: tok, headers: { origin: env.origin }, body: body(X.outputId, rev0) });
      t.check(ok.status === 200, 'trusted Origin + header credential succeeds');
      t.check(!ok.headers.get('access-control-allow-origin'), 'no CORS approval sent');
      const rev1 = ok.json.revision;
      const cases = {
        foreignOrigin: await env.req('PUT', '/primary', { token: tok, headers: { origin: 'http://evil.example' }, body: body(Y.outputId, rev1) }),
        nullOrigin: await env.req('PUT', '/primary', { token: tok, headers: { origin: 'null' }, body: body(Y.outputId, rev1) }),
        crossSiteNoOrigin: await env.req('PUT', '/primary', { token: tok, headers: { 'sec-fetch-site': 'cross-site' }, body: body(Y.outputId, rev1) }),
        noAuth: await env.req('PUT', '/primary', { headers: { origin: env.origin }, body: body(Y.outputId, rev1) }),
        cookieOnly: await env.req('PUT', '/primary', { headers: { origin: env.origin, cookie: `authorization=Bearer ${tok}; vc=${tok}` }, body: body(Y.outputId, rev1) }),
        oversized: await env.req('PUT', '/primary', { token: tok, raw: JSON.stringify({ ...body(Y.outputId, rev1), pad: 'x'.repeat(70 * 1024) }) }),
        malformedLocator: await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'm', source: 'export' }, locator: { type: 'file' } } }),
        invalidJson: await env.req('PUT', '/primary', { token: tok, raw: '{"binding":' }),
      };
      const st = Object.fromEntries(Object.entries(cases).map(([k, r]) => [k, r.status]));
      t.observe('statuses', st);
      t.check(st.foreignOrigin === 403 && st.nullOrigin === 403 && st.crossSiteNoOrigin === 403, 'foreign, null and cross-site browser requests -> 403 even with a valid credential');
      t.check(!cases.foreignOrigin.headers.get('access-control-allow-origin'), 'no CORS approval to a foreign origin');
      t.check(st.noAuth === 401 && st.cookieOnly === 401, 'missing header credential (cookies only) -> 401');
      t.check(st.oversized === 413 && st.malformedLocator === 422 && st.invalidJson === 400, '413/422/400 for body problems');
      t.check((await env.catalog(tok, inc)).json.revision === rev1, 'rejected requests had no side effects');
      const cli = await env.req('PUT', '/primary', { token: tok, body: body(Y.outputId, rev1) });
      t.check(cli.status === 200, 'originless CLI with a scoped header credential succeeds');
    } finally { await p.done(); }
  },

  async 'Registry::events'(t) {
    const base = tmpBase('ev');
    const [ra, rb] = mkdirs(base, 'a', 'b');
    const env = await makeEnv({ roots: [ra, rb], heartbeatMs: 2000, maxSubscribers: 4, tag: 'ev' });
    try {
      env.newSession('keep', ra);
      env.newSession('A', ra);
      env.newSession('A2', ra);
      env.newSession('B', rb);
      const tok = await env.pair();
      const incA = (await env.catalog(tok, 'A')).json.binding.incarnation;
      const incA2 = (await env.catalog(tok, 'A2')).json.binding.incarnation;
      const incB = (await env.catalog(tok, 'B')).json.binding.incarnation;
      const reg = (id, i, url, extra = {}) => env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: i }, event: { id, source: 'export' }, locator: { type: 'url', url }, ...extra } });
      let sub = await env.subscribe(tok, incA);
      await waitFor(() => sub.events.some(e => e.event === 'resync'), { what: 'resync' });
      await reg('a1', incA, 'https://example.com/a1');
      const own = await waitFor(() => sub.events.find(e => e.event === 'catalog'), { what: 'catalog event' });
      t.check(Object.keys(own.data).every(k => ['revision', 'health'].includes(k)), 'notice carries only revision and health');
      const n = sub.events.length;
      await reg('b1', incB, 'https://example.com/b1');
      await sleep(800);
      t.check(!sub.events.slice(n).some(e => e.event === 'catalog'), 'unrelated project change sends nothing');
      const m = sub.events.length;
      const privReg = await reg('a2p', incA2, 'https://example.com/a2-private', { visibility: 'session' });
      t.check(privReg.status === 201, 'another session in the same project registered a private output');
      await sleep(1000);
      t.check(!sub.events.slice(m).some(e => e.event === 'catalog' || e.event === 'health'), "another session's private change in the same project sends nothing");
      t.check(!JSON.stringify(sub.events).includes(incA2) && !JSON.stringify(sub.events).includes(privReg.json.outputId), 'no foreign identifiers in the stream');
      await reg('a2shared', incA2, 'https://example.com/a2-shared');
      const shared = await waitFor(() => sub.events.slice(m).find(e => e.event === 'catalog'), { what: 'visible same-project notice' });
      t.check(!!shared, 'a project-visible change by another session is announced');
      t.check(!sub.events.some(e => ['select', 'selected', 'view'].includes(e.event) || (e.data && 'selectedOutputId' in e.data)), 'no output-selection commands');
      t.check((await env.catalog(tok, incA)).json.preferences.lastViewed === null, 'subscribing wrote no preferences');
      sub.close();
      await waitFor(() => env.visual.hub.size() === 0, { timeoutMs: 3000, what: 'subscription cleanup' });
      sub = await env.subscribe(tok, incA);
      const resync = await waitFor(() => sub.events.find(e => e.event === 'resync'), { what: 'reconnect resync' });
      t.check(resync.data.revision === (await env.catalog(tok, incA)).json.revision, 'reconnect resyncs to the current revision');
      sub.close();
      const timed = async (label, act, reason) => {
        const s = await env.subscribe(tok2(), incA);
        await waitFor(() => s.events.some(e => e.event === 'resync'), { what: 'resync' });
        const t0 = Date.now();
        await act(s);
        const closed = await waitFor(() => s.events.find(e => e.event === 'closed'), { timeoutMs: 6000, what: `${label} close` }).catch(() => null);
        const ms = Date.now() - t0;
        s.close();
        t.check(closed && closed.data.reason === reason && ms <= 5000, `${label} closes the stream within 5 s (${ms} ms)`);
        return ms;
      };
      let current = tok;
      const tok2 = () => current;
      current = await env.pair();
      const revokeMs = await timed('revocation', async () => { requestRevoke(path.join(env.home, 'visual'), capIdOf(current)); }, 'revoked');
      current = await env.pair();
      const expiryMs = await timed('expiry', async () => { env.clock.offset = 31 * DAY; }, 'expired');
      env.clock.offset = 0;
      current = await env.pair();
      const incarnationMs = await timed('incarnation change', async () => { env.killSession('A'); env.newSession('A', ra); }, 'incarnation_changed');
      const incNewA = (await env.catalog(tok, 'A')).json.binding.incarnation;
      const subs = [];
      for (let i = 0; i < 4; i += 1) subs.push(await env.subscribe(tok, incNewA));
      const fifth = await env.subscribe(tok, incNewA);
      t.check(subs.every(s => s.status === 200) && fifth.status === 503, 'subscriber count is bounded');
      subs.forEach(s => s.close());
      // Slow reader: the production hub against a socket that stops draining (OS boundary stub).
      const stubRes = { writableLength: 0, chunks: 0, ended: false, writeHead() {}, write(x) { this.chunks += 1; this.writableLength += Buffer.byteLength(x); return false; }, end() { this.ended = true; }, on() {} };
      const stubReq = { headers: { authorization: `Bearer ${tok}` }, on() {} };
      const hub = createEventHub({ registry: env.registry, auth: env.visual.auth, heartbeatMs: 60000, maxBufferedBytes: 2048 });
      const projA = (await env.catalog(tok, incNewA)).json.projectId;
      hub.subscribe(stubReq, stubRes, { projectId: projA, incarnation: incNewA });
      for (let i = 0; i < 40 && !stubRes.ended; i += 1) { await reg(`slow-${i}`, incNewA, `https://example.com/slow/${i}`); await sleep(20); }
      await waitFor(() => stubRes.ended, { timeoutMs: 3000, what: 'slow client cut' }).catch(() => null);
      t.check(stubRes.ended && hub.size() === 0 && stubRes.writableLength < 2048 + 512, 'slow client disconnected at the buffer bound');
      hub.dispose();
      t.observe('closeLatencyMs', { revokeMs, expiryMs, incarnationMs });
    } finally { await env.close(); }
    // Delivery-time validation: with a 60 s heartbeat, a revoked token or a recreated session
    // must close the stream at the next change instead of receiving it.
    const env2 = await makeEnv({ roots: [ra], heartbeatMs: 60000, tag: 'ev2' });
    try {
      env2.newSession('keep', ra);
      env2.newSession('A', ra);
      env2.newSession('W', ra);
      const admin = await env2.pair();
      const incW = (await env2.catalog(admin, 'W')).json.binding.incarnation;
      const incA = (await env2.catalog(admin, 'A')).json.binding.incarnation;
      const change = id => env2.req('POST', '/outputs', { token: admin, body: { binding: { incarnation: incW }, event: { id, source: 'export' }, locator: { type: 'url', url: `https://example.com/${id}` } } });
      const victim = await env2.pair();
      const s1 = await env2.subscribe(victim, incA);
      await waitFor(() => s1.events.some(e => e.event === 'resync'), { what: 'resync' });
      requestRevoke(path.join(env2.home, 'visual'), capIdOf(victim));
      const t1 = Date.now();
      await change('after-revoke');
      const c1 = await waitFor(() => s1.events.find(e => e.event === 'closed'), { timeoutMs: 3000, what: 'delivery-time revocation' }).catch(() => null);
      t.check(c1 && c1.data.reason === 'revoked' && Date.now() - t1 < 2000, 'revoked token closed at the next delivery, long before the heartbeat');
      t.check(!s1.events.some(e => e.event === 'catalog'), 'nothing delivered to the revoked subscriber');
      s1.close();
      const s2 = await env2.subscribe(admin, incA);
      await waitFor(() => s2.events.some(e => e.event === 'resync'), { what: 'resync' });
      env2.killSession('A');
      env2.newSession('A', ra);
      const t2 = Date.now();
      await change('after-recreate');
      const c2 = await waitFor(() => s2.events.find(e => e.event === 'closed'), { timeoutMs: 3000, what: 'delivery-time incarnation' }).catch(() => null);
      t.check(c2 && c2.data.reason === 'incarnation_changed' && Date.now() - t2 < 2000, 'recreated session closed at the next delivery');
      t.check(!s2.events.some(e => e.event === 'catalog'), 'nothing delivered to the stale incarnation');
      s2.close();
    } finally { await env2.close(); fs.rmSync(base, { recursive: true, force: true }); }
  },
};
