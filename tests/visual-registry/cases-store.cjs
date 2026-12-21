'use strict';
// R2: durable schema-v1 state, serialized CAS, injected write/rename failures, corruption.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SECOND_WRITER = path.join(__dirname, 'fixtures', 'second-writer.cjs');
const { makeEnv, mkdirs, HTML, tmpBase, sleep, bootServer } = require('./harness.cjs');

const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const mode = f => (fs.statSync(f).mode & 0o777).toString(8);

function listOutside(home) {
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (p === path.join(home, 'visual')) continue;
    if (e.isDirectory()) walk(p); else out.push(`${path.relative(home, p)}:${fs.statSync(p).size}`);
  } };
  walk(home);
  return out.sort();
}

async function seeded(tag, extra = {}) {
  const base = tmpBase(tag);
  const [root] = mkdirs(base, 'proj');
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(root, `${n}.html`), HTML(n));
  const env = await makeEnv({ roots: [root], tag, ...extra });
  env.newSession('keep', root);
  env.newSession('s', root);
  const tok = await env.pair();
  const c = await env.catalog(tok, 's');
  const inc = c.json.binding.incarnation;
  const reg = async (id, loc) => (await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id, source: 'export' }, locator: loc } })).json;
  return { base, root, env, tok, inc, reg, done: async () => { await env.close(); fs.rmSync(base, { recursive: true, force: true }); } };
}


const { createStore, emptyState } = require('../../server/lib/visual/store.js');
const { createSystem } = require('../../server/lib/visual/probes.js');
const CONTENDER = path.join(__dirname, 'fixtures', 'store-contender.cjs');
const realBirth = (() => { const sys = createSystem(); return pid => sys.processTable().then(tb => (tb.get(pid) ? tb.get(pid).birth : null)); })();

// A4-1 regressions: stale-lock recovery is exclusive.
async function lockRaces(t) {
  const out = {};
  // 1. Deterministic interleaving: two contenders observe the same stale holder and their birth
  //    checks are held until BOTH have observed it, then released together.
  const dir = tmpBase('lk');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(emptyState()), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'writer.lock'), JSON.stringify({ pid: 900000, birth: '900000@1' }), { mode: 0o600 });
  const births = new Map([[900001, '900001@11'], [900002, '900002@22']]);
  let waiting = 0; let release; const gate = new Promise(r => { release = r; });
  const processBirth = async pid => {
    if (pid === 900000) { waiting += 1; if (waiting >= 2) release(); await gate; return null; } // stale holder: gone
    return births.get(pid) || null;
  };
  const A = createStore({ dir, processBirth, selfPid: 900001, selfBirth: births.get(900001) });
  const B = createStore({ dir, processBirth, selfPid: 900002, selfBirth: births.get(900002) });
  const [ra, rb] = await Promise.all([A.open(), B.open()]);
  const holder = JSON.parse(fs.readFileSync(path.join(dir, 'writer.lock'), 'utf8'));
  const winners = [ra, rb].filter(r => r.ok).length;
  const loser = [ra, rb].find(r => !r.ok);
  const winnerPid = ra.ok ? 900001 : 900002;
  out.interleaved = { a: ra.ok || ra.code, b: rb.ok || rb.code, lockHolder: holder.pid, birthChecksOverlapped: waiting >= 2 };
  t.check(waiting >= 2, 'both contenders observed the same stale holder before either decided');
  t.check(winners === 1 && loser && loser.code === 'store_locked', 'exactly one contender becomes the writer; the other fails closed');
  t.check(holder.pid === winnerPid, "the winner's replacement lock survives");
  t.check(!fs.existsSync(path.join(dir, 'writer.lock.recover')), 'recovery mutex released');
  (ra.ok ? A : B).close();
  fs.rmSync(dir, { recursive: true, force: true });

  // 2. Separate OS processes racing to recover the same stale lock, the winner committing.
  const dir2 = tmpBase('lk2');
  fs.writeFileSync(path.join(dir2, 'state.json'), JSON.stringify(emptyState()), { mode: 0o600 });
  const dead = spawn(process.execPath, ['-e', '0']);
  await new Promise(r => dead.on('exit', r));
  fs.writeFileSync(path.join(dir2, 'writer.lock'), JSON.stringify({ pid: dead.pid, birth: `${dead.pid}@1` }), { mode: 0o600 });
  const runs = await Promise.all([0, 1, 2, 3].map(() => new Promise(resolve => {
    const c = spawn(process.execPath, [CONTENDER, dir2, '1500', '5'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    c.stdout.on('data', d => { buf += d; });
    c.on('exit', () => resolve(buf.trim().split('\n').filter(Boolean).map(l => JSON.parse(l))));
  })));
  const first = runs.map(r => r[0]);
  const ok = runs.filter(r => r[0] && r[0].status.ok);
  const doc = JSON.parse(fs.readFileSync(path.join(dir2, 'state.json'), 'utf8'));
  const winner = ok.length === 1 ? ok[0] : null;
  const committedKeys = Object.keys(doc.sourceEvents).filter(k => winner && k.startsWith(`contender-${winner[0].pid}-`));
  out.processes = { statuses: first.map(f => (f.status.ok ? 'ok' : f.status.code)), winnerReport: winner && winner[1], committed: committedKeys.length, revision: doc.revision };
  t.check(ok.length === 1 && first.filter(f => !f.status.ok).every(f => f.status.code === 'store_locked'), 'separate processes: exactly one writable owner, the rest store_locked');
  t.check(winner && winner[1] && winner[1].stillOwner === true, 'separate processes: the winner still owns the lock after the race');
  t.check(committedKeys.length === 5 && Object.keys(doc.sourceEvents).length === 5 && doc.revision === 5, 'separate processes: no lost commits and no other writer');
  t.check(!fs.existsSync(path.join(dir2, 'writer.lock')) && !fs.existsSync(path.join(dir2, 'writer.lock.recover')), 'lock released cleanly by its owner');
  fs.rmSync(dir2, { recursive: true, force: true });
  return out;
}

// A4-2 regressions: complete schema-v1 validation on load and before commit.
async function schemaVariants(t, validRaw) {
  const base = JSON.parse(validRaw);
  const out = Object.values(base.outputs)[0];
  const pid = out.projectId;
  const inc = Object.keys(base.sessions)[0];
  const priv = Object.values(base.outputs).find(o => o.visibility === 'session');
  // A second recorded project and session, for cross-project ownership references.
  const FOREIGN_P = 'p_' + '1'.repeat(24);
  const FOREIGN_S = 'si_' + '2'.repeat(32);
  const withForeign = d => {
    d.projects[FOREIGN_P] = { id: FOREIGN_P, kind: 'root', root: '/nonexistent/other-project-root', revision: 1, primary: null, lastViewed: null, lastAck: null, createdAt: 1 };
    d.sessions[FOREIGN_S] = { projectId: FOREIGN_P, name: 'other-project-session', firstSeen: 1, primary: null };
  };
  const variants = {
    foreign_project_owner: d => { withForeign(d); d.outputs[priv.id].ownerIncarnation = FOREIGN_S; },
    foreign_project_creator: d => { withForeign(d); d.outputs[out.id].creator = { incarnation: FOREIGN_S, revision: d.outputs[out.id].revision }; d.outputs[out.id].ownerIncarnation = FOREIGN_S; },
    minimal_output: d => { d.outputs[out.id] = { id: out.id, projectId: out.projectId, visibility: out.visibility, dedupKey: out.dedupKey }; },
    missing_provenance: d => { delete d.outputs[out.id].provenance; },
    bad_availability: d => { d.outputs[out.id].availability.state = 'great'; },
    locator_kind_mismatch: d => { d.outputs[out.id].locator = { type: 'runtime', address: '127.0.0.1', port: 5000, resource: '/', pid: null, birth: 'unbound' }; },
    duplicate_dedup_key: d => { const copy = { ...d.outputs[out.id], id: 'o_' + 'a'.repeat(24) }; d.outputs[copy.id] = copy; },
    foreign_private_session_primary: d => { d.sessions['si_' + 'b'.repeat(32)] = { projectId: pid, name: 'other', firstSeen: 1, primary: priv.id }; },
    session_output_as_project_primary: d => { d.projects[pid].primary = priv.id; },
    dangling_source_event: d => { d.sourceEvents['x:dangling'] = { outputId: 'o_' + 'c'.repeat(24), at: 1 }; },
    bad_tombstone: d => { d.tombstones['not-a-key'] = { revision: 'r', at: 1 }; },
    duplicate_root: d => { const p = d.projects[pid]; d.projects['p_' + 'd'.repeat(24)] = { ...p, id: 'p_' + 'd'.repeat(24), primary: null, lastViewed: null, lastAck: null }; },
    session_output_unknown_owner: d => { d.outputs[priv.id].ownerIncarnation = 'si_' + '9'.repeat(32); },
    creator_unknown_session: d => { d.outputs[out.id].creator = { incarnation: 'si_' + '8'.repeat(32), revision: d.outputs[out.id].revision }; d.outputs[out.id].ownerIncarnation = 'si_' + '8'.repeat(32); },
    dangling_last_ack: d => { d.projects[pid].lastAck = { outputId: 'o_' + 'e'.repeat(24), acknowledgement: 'rendered', outcome: 'rendered', at: 1 }; },
  };
  const seen = {};
  for (const [name, mutate] of Object.entries(variants)) {
    const dir = tmpBase('sv');
    const doc = JSON.parse(validRaw);
    mutate(doc);
    const bytes = JSON.stringify(doc);
    fs.writeFileSync(path.join(dir, 'state.json'), bytes, { mode: 0o600 });
    const store = createStore({ dir, processBirth: realBirth, selfBirth: await realBirth(process.pid) });
    const st = await store.open();
    let txn = 'not-attempted';
    try { await store.transact(d => ({ commit: true })); txn = 'committed'; } catch (e) { txn = e.code; }
    store.close();
    seen[name] = { open: st.ok || st.code, transaction: txn };
    t.check(!st.ok && st.code === 'store_corrupt', `${name}: rejected on load as store_corrupt`);
    t.check(txn === 'store_corrupt' && fs.readFileSync(path.join(dir, 'state.json'), 'utf8') === bytes, `${name}: no transaction runs and the bytes are preserved exactly`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // An invalid transaction result on a valid store is refused without writing anything.
  const dir = tmpBase('st');
  fs.writeFileSync(path.join(dir, 'state.json'), validRaw, { mode: 0o600 });
  const store = createStore({ dir, processBirth: realBirth, selfBirth: await realBirth(process.pid) });
  t.check((await store.open()).ok, 'the valid base state opens');
  const before = JSON.stringify(store.current());
  const results = {};
  for (const [name, bad] of Object.entries({
    drop_locator: d => { delete d.outputs[out.id].locator; },
    dangling_primary: d => { d.projects[pid].primary = 'o_' + 'f'.repeat(24); },
    bad_session_key: d => { d.sessions['nope'] = { ...d.sessions[inc] }; },
    foreign_project_owner: d => { withForeign(d); d.outputs[priv.id].ownerIncarnation = FOREIGN_S; },
    foreign_project_creator: d => { withForeign(d); d.outputs[out.id].creator = { incarnation: FOREIGN_S, revision: d.outputs[out.id].revision }; },
    unknown_owner: d => { d.outputs[priv.id].ownerIncarnation = 'si_' + '7'.repeat(32); },
    unknown_creator: d => { d.outputs[out.id].creator = { incarnation: 'si_' + '6'.repeat(32), revision: d.outputs[out.id].revision }; },
  })) {
    try { await store.transact(d => { bad(d); return { commit: true }; }); results[name] = 'committed'; } catch (e) { results[name] = e.code; }
  }
  t.check(Object.values(results).every(c => c === 'store_invariant'), 'invalid transaction results are refused (store_invariant)');
  t.check(fs.readFileSync(path.join(dir, 'state.json'), 'utf8') === validRaw && JSON.stringify(store.current()) === before, 'refused transactions wrote nothing and changed nothing in memory');
  const okTxn = await store.transact(d => { d.sourceEvents['after:ok'] = { outputId: null, at: 1 }; return { commit: true }; });
  t.check(okTxn.committed, 'the store keeps working after refused transactions');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
  return { variants: seen, transactions: results };
}

module.exports = {
  async 'Registry::durability'(t) {
    const s = await seeded('d');
    const { env, tok, inc } = s;
    try {
      const f = await s.reg('f1', { type: 'file', path: path.join(s.root, 'a.html') });
      const u = await s.reg('u1', { type: 'url', url: 'https://example.com/dash?x=1&y=2#top' });
      let r = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: f.outputId, expectedRevision: u.catalogRevision } });
      r = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'project', outputId: u.outputId, expectedRevision: r.json.revision } });
      r = await env.req('POST', '/view', { token: tok, body: { binding: { incarnation: inc }, outputId: f.outputId, expectedRevision: r.json.revision, acknowledgement: 'rendered' } });
      t.check(r.status === 200 && r.json.lastViewedUpdated, 'explicit view recorded');
      const before = (await env.catalog(tok, inc)).json;
      const eventsBefore = Object.keys(env.state().sourceEvents).sort();
      const outsideBefore = listOutside(env.home);
      await env.restart();
      const after = (await env.catalog(tok, inc)).json;
      const pick = c => ({ revision: c.revision, prefs: c.preferences, outputs: c.outputs.map(o => [o.id, o.revisionObservedAt, o.contentRevision, o.firstObserved]) });
      t.observe('before', pick(before));
      t.observe('after', pick(after));
      t.check(JSON.stringify(pick(before)) === JSON.stringify(pick(after)), 'same opaque IDs, revisions and preferences after restart');
      t.check(JSON.stringify(Object.keys(env.state().sourceEvents).sort()) === JSON.stringify(eventsBefore), 'source-event deduplication persisted');
      const dup = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'f1', source: 'export' }, locator: { type: 'file', path: path.join(s.root, 'a.html') } } });
      t.check(dup.status === 200 && dup.json.duplicate === true && dup.json.outputId === f.outputId, 'replayed event is idempotent after restart');
      const vdir = path.join(env.home, 'visual');
      const doc = JSON.parse(fs.readFileSync(path.join(vdir, 'state.json'), 'utf8'));
      t.check(doc.schema === 1, 'schema version 1');
      const modes = { dir: mode(vdir), state: mode(path.join(vdir, 'state.json')), auth: mode(path.join(vdir, 'auth.json')), lock: mode(path.join(vdir, 'writer.lock')), pairing: mode(path.join(vdir, 'pairing')) };
      t.observe('modes', modes);
      t.check(modes.dir === '700' && modes.pairing === '700' && modes.state === '600' && modes.auth === '600' && modes.lock === '600', '0700 directories and 0600 files');
      t.check(JSON.stringify(listOutside(env.home)) === JSON.stringify(outsideBefore), 'no writes outside $MATRIX_HOME/visual');
    } finally { await s.done(); }
  },

  async 'Registry::atomic_conflict'(t) {
    const fault = { write: false, rename: false };
    const storeIo = {
      openSync: fs.openSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, unlinkSync: fs.unlinkSync,
      writeFileSync: (fd, text) => { if (fault.write) throw new Error('injected EIO on temp write'); return fs.writeFileSync(fd, text); },
      renameSync: (a, b) => { if (fault.rename) throw new Error('injected EIO on rename'); return fs.renameSync(a, b); },
    };
    const s = await seeded('a', { storeIo });
    const { env, tok, inc } = s;
    try {
      const x = await s.reg('x', { type: 'file', path: path.join(s.root, 'a.html') });
      const y = await s.reg('y', { type: 'file', path: path.join(s.root, 'b.html') });
      const rev = (await env.catalog(tok, inc)).json.revision;
      const put = id => env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: id, expectedRevision: rev } });
      const results = await Promise.all([put(x.outputId), put(y.outputId)]);
      const statuses = results.map(r => r.status).sort();
      t.observe('concurrent', statuses);
      t.check(statuses[0] === 200 && statuses[1] === 409, 'exactly one CAS winner and one 409');
      const sub = await env.subscribe(tok, inc);
      await sleep(300);
      const base = (await env.catalog(tok, inc)).json;
      const stateBytes = fs.readFileSync(env.registry.store.file);
      const failures = {};
      for (const kind of ['write', 'rename']) {
        fault[kind] = true;
        const r = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'project', outputId: x.outputId, expectedRevision: base.revision } });
        fault[kind] = false;
        failures[kind] = { status: r.status, code: r.json && r.json.error.code };
        t.check(r.status === 503 && r.json.error.code === 'store_write_failed', `${kind} failure is a typed 503`);
        const now = (await env.catalog(tok, inc)).json;
        t.check(now.revision === base.revision && JSON.stringify(now.preferences) === JSON.stringify(base.preferences), `${kind} failure advanced nothing`);
      }
      await sleep(400);
      t.check(!sub.events.some(e => e.event === 'catalog'), 'no change event published for failed saves');
      sub.close();
      t.check(Buffer.compare(stateBytes, fs.readFileSync(env.registry.store.file)) === 0, 'committed snapshot untouched by failed saves');
      t.check(!fs.readdirSync(path.dirname(env.registry.store.file)).some(n => n.endsWith('.tmp')), 'no temp files left behind');
      const retry = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'project', outputId: x.outputId, expectedRevision: base.revision } });
      t.check(retry.status === 200, 'store remains retryable after failures');
      const committed = (await env.catalog(tok, inc)).json;
      await env.restart();
      const reopened = (await env.catalog(tok, inc)).json;
      t.check(reopened.revision === committed.revision && JSON.stringify(reopened.preferences) === JSON.stringify(committed.preferences), 'valid committed snapshot after restart');
      // A second writer in a separate OS process on the same store must fail closed.
      const bytes = fs.readFileSync(env.registry.store.file);
      const child = spawn(process.execPath, [SECOND_WRITER, env.home, env.sock], { stdio: ['ignore', 'pipe', 'pipe'] });
      let r2; let g2; let st; let childPid;
      try {
        const line = await new Promise((resolve, reject) => {
          let buf = '';
          child.stdout.on('data', d => { buf += d; if (buf.includes('\n')) resolve(buf.split('\n')[0]); });
          child.on('exit', code => reject(new Error(`second writer exited early (${code})`)));
          setTimeout(() => reject(new Error('second writer never became ready')), 15000);
        });
        const info = JSON.parse(line);
        st = info.status; childPid = info.pid;
        r2 = await env.req('PUT', '/primary', { token: tok, port: info.port, body: { binding: { incarnation: inc }, scope: 'session', outputId: y.outputId, expectedRevision: reopened.revision } });
        g2 = await env.req('GET', `/catalog?incarnation=${inc}`, { token: tok, port: info.port });
      } finally { child.kill('SIGKILL'); }
      failures.secondWriter = { separateProcess: childPid !== process.pid, status: st && st.code, put: r2.status, get: g2.status };
      t.check(childPid && childPid !== process.pid, 'second writer ran as a separate OS process');
      t.check(st && st.code === 'store_locked', 'second writer reports store_locked');
      t.check(r2.status === 503 && g2.status === 503 && r2.json.error.code === 'store_locked', 'second writer cannot read or mutate');
      t.check(JSON.parse(fs.readFileSync(path.join(env.home, 'visual', 'writer.lock'), 'utf8')).pid === process.pid, 'the lock still names the live writer');
      t.check(Buffer.compare(bytes, fs.readFileSync(env.registry.store.file)) === 0, 'state unchanged by second writer');
      const still = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: y.outputId, expectedRevision: reopened.revision } });
      t.check(still.status === 200, 'the live writer keeps working');
      failures.lockRaces = await lockRaces(t);
      t.observe('failures', failures);
    } finally { await s.done(); }
  },

  async 'Registry::corruption'(t) {
    const variants = {
      malformed: () => '{"schema":1,"revision":',
      invalid_reference: raw => { const d = JSON.parse(raw); const p = Object.values(d.projects)[0]; p.primary = 'o_doesnotexist000000000000'; return JSON.stringify(d); },
      unknown_schema: raw => { const d = JSON.parse(raw); d.schema = 2; return JSON.stringify(d); },
    };
    const seen = {};
    let legacyHome = null;
    let validRaw = null;
    for (const [name, corrupt] of Object.entries(variants)) {
      const s = await seeded(`c${name.slice(0, 2)}`);
      const { env, tok, inc } = s;
      try {
        const f = await s.reg('f', { type: 'file', path: path.join(s.root, 'a.html') });
        await s.reg('p', { type: 'url', url: 'https://example.com/project-page' });
        await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'priv', source: 'export' }, visibility: 'session', locator: { type: 'url', url: 'https://example.com/session-only' } } });
        await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: f.outputId, expectedRevision: (await env.catalog(tok, inc)).json.revision } });
        const file = path.join(env.home, 'visual', 'state.json');
        let badHash;
        await env.restart({}, () => { if (!validRaw) validRaw = fs.readFileSync(file, 'utf8'); fs.writeFileSync(file, corrupt(fs.readFileSync(file, 'utf8'))); badHash = sha(file); });
        const g = await env.req('GET', `/catalog?incarnation=${inc}`, { token: tok });
        const w = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'g', source: 'export' }, locator: { type: 'file', path: path.join(s.root, 'b.html') } } });
        const p = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: f.outputId, expectedRevision: 1 } });
        const expected = name === 'unknown_schema' ? 'store_unsupported_schema' : 'store_corrupt';
        seen[name] = { read: g.status, code: g.json && g.json.error.code, write: w.status, pin: p.status };
        t.check(g.status === 503 && g.json.error.code === expected, `${name}: explicit ${expected} on read`);
        t.check(w.status === 503 && p.status === 503, `${name}: writes refused`);
        t.check(!('outputs' in (g.json || {})), `${name}: no empty catalog served`);
        t.check(sha(file) === badHash, `${name}: original bad bytes preserved`);
        t.check(fs.readdirSync(path.dirname(file)).filter(n => n.startsWith('state') || n.endsWith('.tmp')).join() === 'state.json', `${name}: no reset or replacement file`);
        if (name === 'malformed') {
          legacyHome = tmpBase('cl');
          fs.cpSync(path.join(env.home, 'visual'), path.join(legacyHome, 'visual'), { recursive: true });
          fs.rmSync(path.join(legacyHome, 'visual', 'writer.lock'), { force: true });
        }
      } finally { await s.done(); }
    }
    // The real server with the malformed store: legacy routes keep working.
    const before = sha(path.join(legacyHome, 'visual', 'state.json'));
    const srv = await bootServer({ home: legacyHome, env: { MATRIX_VISUAL_ENABLED: '1', MATRIX_VISUAL_TMUX_SOCKET: path.join(legacyHome, 'no-tmux.sock') } });
    try {
      const page = await srv.get('/');
      const eink = await srv.get('/api/eink/v1/snapshot');
      const vis = await srv.get('/api/visual/v1/catalog?session=x', { authorization: 'Bearer mvc_0000000000000000_' + '0'.repeat(64) });
      seen.legacy = { page: page.status, eink: eink.status, visual: vis.status, code: vis.json && vis.json.error.code };
      t.check(page.status === 200 && eink.status !== 404, 'legacy server still serves with a corrupt visual store');
      t.check(vis.status === 503 && vis.json.error.code === 'store_corrupt', 'visual routes report store_corrupt');
      t.check(sha(path.join(legacyHome, 'visual', 'state.json')) === before, 'real server preserved the corrupt bytes');
    } finally { await srv.stop(); fs.rmSync(legacyHome, { recursive: true, force: true }); }
    seen.schema = await schemaVariants(t, validRaw);
    t.observe('variants', seen);
  },
};
