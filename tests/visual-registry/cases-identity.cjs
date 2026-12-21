'use strict';
// R1: canonical roots, exact incarnations, typed probe failure.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeEnv, mkdirs, HTML, tmpBase, paneListener } = require('./harness.cjs');
const { ProbeError, createSystem } = require('../../server/lib/visual/probes.js');

module.exports = {
  async 'Registry::roots'(t) {
    const base = tmpBase('r');
    const [one, two] = mkdirs(base, 'one/same', 'two/same');
    const sibling = `${one}-other`;
    fs.mkdirSync(sibling);
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x']);
    const wt = path.join(base, 'repo-wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt]);
    const alias = path.join(base, 'alias');
    fs.symlinkSync(one, alias);
    const home = os.homedir();
    // Registered: two roots sharing the label "same", a repo and its worktree, a symlink alias of
    // root A, and the real home directory (which must be dropped). The home sessions only read
    // their cwd; nothing under home is scanned.
    const env = await makeEnv({ roots: [one, two, repo, wt, alias, home, path.dirname(home)], tag: 'r' });
    try {
      const sessions = { A: one, ALIAS: alias, B: two, W1: repo, W2: wt, H1: home, H2: home, AO: sibling };
      for (const [n, cwd] of Object.entries(sessions)) env.newSession(n, cwd);
      const token = await env.pair();
      const ids = {};
      for (const n of Object.keys(sessions)) {
        const r = await env.catalog(token, n);
        t.check(r.status === 200, `catalog ${n} 200`);
        ids[n] = { projectId: r.json.projectId, identity: r.json.identity.state };
      }
      t.observe('projects', ids);
      t.check(ids.A.projectId === ids.ALIAS.projectId, 'symlink alias shares root A');
      t.check(ids.A.projectId !== ids.B.projectId, 'same label, different roots stay distinct');
      t.check(ids.W1.projectId !== ids.W2.projectId, 'git worktrees stay distinct');
      t.check(ids.H1.identity === 'unconfirmed' && ids.H2.identity === 'unconfirmed', 'home sessions are unconfirmed');
      t.check(ids.H1.projectId !== ids.H2.projectId, 'two home sessions do not share a project');
      t.check(ids.AO.identity === 'unconfirmed' && ids.AO.projectId !== ids.A.projectId, 'prefix sibling A-other never matches A');
      const st = env.state();
      const roots = Object.values(st.projects).filter(p => p.kind === 'root').map(p => p.root);
      t.check(!roots.includes(fs.realpathSync(home)) && !roots.includes(path.dirname(fs.realpathSync(home))), 'home (and its ancestors) never become a root');
      t.check(roots.includes(fs.realpathSync(one)) && !roots.includes(alias), 'project keyed by realpath, not alias');
      t.check(Object.values(st.projects).every(p => !('label' in p)), 'no label stored as a key');
      // The collector scans only registered roots of live sessions: never home.
      await env.tick();
      const h = await env.catalog(token, 'H1');
      t.check(h.json.outputs.length === 0 && h.json.candidates.length === 0, 'nothing under home catalogued (no home traversal)');
      t.check(!Object.values(env.state().outputs).some(o => o.locator.type === 'file' && o.locator.path.startsWith(fs.realpathSync(home) + path.sep) && !o.locator.path.startsWith(base)), 'no output from home');
    } finally {
      await env.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  },

  async 'Registry::incarnations'(t) {
    // Injection at the OS-fact boundary only, each fact varied independently of the others:
    // session_created (same $id, server and socket), server start time (same PID and socket) and
    // socket identity (same path, PID and birth). Recreation is real tmux.
    const flags = { createdShift: 0, createdSession: null, birthShift: 0, serverPid: null, socketSalt: '' };
    const wrapSystem = sys => ({
      ...sys,
      async tmuxSessions() {
        const rows = await sys.tmuxSessions();
        return rows.map(r => (flags.createdShift && r.sessionId === flags.createdSession ? { ...r, sessionCreated: r.sessionCreated + flags.createdShift } : r));
      },
      async processTable() {
        const table = await sys.processTable();
        if (!flags.birthShift) return table;
        const copy = new Map(table);
        const p = table.get(flags.serverPid);
        if (p) copy.set(p.pid, { ...p, start: p.start + flags.birthShift, birth: `${p.pid}@${p.start + flags.birthShift}` });
        return copy;
      },
      socketIdentity(p) { return sys.socketIdentity(p) + flags.socketSalt; },
    });
    const base = tmpBase('i');
    const [root] = mkdirs(base, 'proj');
    fs.writeFileSync(path.join(root, 'shared.html'), HTML('shared'));
    const env = await makeEnv({ roots: [root], wrapSystem, tag: 'i' });
    try {
      // A keeper session holds the tmux server (same PID and socket) while n1 is recreated.
      env.newSession('keep', root);
      let pane = await paneListener(env, 'n1', root);
      const tok = await env.pair();
      let c = await env.catalog(tok, 'n1');
      const inc0 = c.json.binding.incarnation;
      flags.serverPid = Number(env.tmux('display-message', '-p', '#{pid}').trim());
      const body = (inc, id, locator, extra = {}) => ({ binding: { incarnation: inc }, event: { id, source: 'export' }, locator, ...extra });
      const shared = await env.req('POST', '/outputs', { token: tok, body: body(inc0, 'shared', { type: 'file', path: path.join(root, 'shared.html') }) });
      const pp = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc0 }, scope: 'project', outputId: shared.json.outputId, expectedRevision: shared.json.catalogRevision } });
      t.check(pp.status === 200, 'project pin set on a project-visible output');

      // Seeds a session-private runtime (verified pane descendant) and pins it as the session primary.
      const seed = async (inc, label) => {
        const rt = await env.req('POST', '/outputs', { token: tok, body: body(inc, `rt-${label}`, { type: 'url', url: `http://127.0.0.1:${pane.port}/${label}` }) });
        t.check(rt.status === 201 && rt.json.eligible, `${label}: private runtime seeded`);
        const pin = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: rt.json.outputId, expectedRevision: rt.json.catalogRevision } });
        const view = (await env.catalog(tok, inc)).json;
        t.check(pin.status === 200 && view.preferences.sessionPrimary === rt.json.outputId && view.selectedOutputId === rt.json.outputId, `${label}: session pin set on it`);
        return rt.json.outputId;
      };
      const stale = async (inc, label) => {
        const g = await env.catalog(tok, inc);
        const w = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: shared.json.outputId, expectedRevision: 1 } });
        const e = await env.req('POST', '/outputs', { token: tok, body: body(inc, `replay-${label}`, { type: 'url', url: 'https://example.com/replay' }) });
        const s = await env.req('GET', `/events?incarnation=${inc}`, { token: tok, statusOnly: true });
        t.check(g.status === 409 && w.status === 409 && e.status === 409 && s.status === 409, `${label}: old read/write/event/subscription all 409`);
        return { read: g.status, write: w.status, event: e.status, subscribe: s.status };
      };
      const notInherited = async (oldInc, privateId, label) => {
        const now = (await env.catalog(tok, 'n1')).json;
        t.check(now.binding.incarnation !== oldInc, `${label}: a new incarnation`);
        t.check(now.preferences.sessionPrimary === null, `${label}: no inherited session pin`);
        t.check(![...now.outputs, ...now.candidates].some(o => o.id === privateId) && now.selectedOutputId !== privateId, `${label}: no inherited private runtime`);
        t.check(now.preferences.projectPrimary === shared.json.outputId, `${label}: eligible project preference retained`);
        return now.binding.incarnation;
      };

      // Rename keeps everything.
      const renamedPrivate = await seed(inc0, 'rename');
      env.tmux('rename-session', '-t', '=n1', 'n1-renamed');
      c = await env.catalog(tok, inc0);
      t.check(c.status === 200 && c.json.binding.session === 'n1-renamed' && c.json.preferences.sessionPrimary === renamedPrivate, 'rename keeps the incarnation, pin and private runtime');
      env.tmux('rename-session', '-t', '=n1-renamed', 'n1');

      const obs = {};
      let inc = inc0;
      // 1. session_created alone changes ($id, server PID/birth and socket fixed).
      let priv = await seed(inc, 'created');
      flags.createdSession = env.tmux('display-message', '-p', '-t', '=n1:', '#{session_id}').trim();
      flags.createdShift = 1;
      obs.created = await stale(inc, 'session_created');
      inc = await notInherited(inc, priv, 'session_created');
      // 2. recreation under the same name (new $id and creation time).
      priv = await seed(inc, 'recreated');
      flags.createdShift = 0;
      env.killSession('n1');
      pane = await paneListener(env, 'n1', root);
      obs.recreated = await stale(inc, 'recreated');
      inc = await notInherited(inc, priv, 'recreated');
      // 3. same server PID and socket, different server start time.
      priv = await seed(inc, 'birth');
      flags.birthShift = 7;
      obs.serverBirth = await stale(inc, 'server-birth');
      inc = await notInherited(inc, priv, 'server-birth');
      // 4. socket identity alone.
      priv = await seed(inc, 'socket');
      flags.socketSalt = ':replaced';
      obs.socket = await stale(inc, 'socket');
      inc = await notInherited(inc, priv, 'socket');
      t.observe('stale', obs);
    } finally { await env.close(); fs.rmSync(base, { recursive: true, force: true }); }
  },

  async 'Registry::probe_failure'(t) {
    const mode = { fail: null };
    const fakeTmux = path.join(tmpBase('pf'), 'tmux');
    fs.writeFileSync(fakeTmux, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    let slowSystem = null;
    const wrapSystem = sys => ({
      ...sys,
      async tmuxSessions() {
        if (mode.fail === 'missing') throw new ProbeError('probe_missing', 'tmux is not installed');
        if (mode.fail === 'timeout') return slowSystem.tmuxSessions();
        return sys.tmuxSessions();
      },
      async processTable() {
        const table = await sys.processTable();
        if (mode.fail !== 'birth') return table;
        const copy = new Map(table);
        copy.delete(mode.serverPid);
        return copy;
      },
    });
    const base = tmpBase('p');
    const [root] = mkdirs(base, 'proj');
    fs.writeFileSync(path.join(root, 'a.html'), HTML('a'));
    const env = await makeEnv({ roots: [root], wrapSystem, tag: 'p' });
    slowSystem = createSystem({ tmuxBinary: fakeTmux, tmuxArgs: ['-S', env.sock] });
    try {
      env.newSession('s', root);
      mode.serverPid = Number(env.tmux('display-message', '-p', '#{pid}').trim());
      const tok = await env.pair();
      let c = await env.catalog(tok, 's');
      const inc = c.json.binding.incarnation;
      const reg = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'a', source: 'export' }, locator: { type: 'file', path: path.join(root, 'a.html') } } });
      const pin = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'project', outputId: reg.json.outputId, expectedRevision: reg.json.catalogRevision } });
      t.check(pin.status === 200, 'pin set before failures');
      const before = fs.readFileSync(env.registry.store.file);
      const results = {};
      for (const m of ['missing', 'timeout', 'birth']) {
        mode.fail = m;
        const started = Date.now();
        const byInc = await env.catalog(tok, inc);
        const byName = await env.catalog(tok, 's');
        const write = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: reg.json.outputId, expectedRevision: pin.json.revision } });
        await env.tick();
        const health = env.registry.health;
        results[m] = { byInc: byInc.status, code: byInc.json && byInc.json.error.code, byName: byName.status, write: write.status, health: health.state, reasons: health.reasons, elapsedMs: Date.now() - started };
        t.check(byInc.status === 503 && byInc.json.error.code === 'probe_unavailable', `${m}: catalog is typed 503, not a healthy empty`);
        t.check(byName.status === 503, `${m}: no fallback by name`);
        t.check(write.status === 503, `${m}: writes refused`);
        t.check(health.state === 'degraded' && health.reasons.some(x => x.startsWith('probe_unavailable')), `${m}: collector reports degraded`);
        if (m === 'timeout') t.check(results[m].elapsedMs < 2000 * 4 + 1500, 'timeout bounded by 2 s probes');
      }
      t.check(Buffer.compare(before, fs.readFileSync(env.registry.store.file)) === 0, 'no state written during failures');
      mode.fail = null;
      c = await env.catalog(tok, inc);
      t.check(c.status === 200 && c.json.preferences.projectPrimary === reg.json.outputId, 'pin intact after recovery');
      t.check(c.json.binding.incarnation === inc, 'same identity after recovery (nothing invented)');
      t.observe('failures', results);
    } finally { await env.close(); fs.rmSync(base, { recursive: true, force: true }); }
  },
};
