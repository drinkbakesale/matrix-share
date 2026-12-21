'use strict';
// R5/R6: structured registration validation, the real optional hook and generic producer,
// independent background discovery and bounded reconciliation.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { makeEnv, mkdirs, HTML, PDF, PNG, tmpBase, startListener, waitFor, birthOf, ROOT, sleep } = require('./harness.cjs');
const { createScanner } = require('../../server/lib/visual/scan.js');
const { createRunner } = require('../../server/lib/visual/probes.js');

const HOOK = path.join(ROOT, 'hooks', 'matrix-visual-evidence.js');
const listing = d => (fs.existsSync(d) ? fs.readdirSync(d).sort().map(n => `${n}:${fs.readFileSync(path.join(d, n)).toString('base64')}`) : []);

function paneFacts(env, name) {
  const [serverPid, paneId, sessionId, created] = env.tmux('display-message', '-p', '-t', `=${name}:`, '#{pid}|#{pane_id}|#{session_id}|#{session_created}').trim().split('|');
  return { serverPid: Number(serverPid), paneId, sessionId, sessionCreated: Number(created) };
}

// Child processes that call back into the in-process server must not block its event loop.
function runNode(args, { input, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input || '');
  });
}

// Runs the real hook as Claude Code would: JSON on stdin, inside the pane's tmux environment.
function runHook(env, name, input) {
  const f = paneFacts(env, name);
  return runNode([HOOK], { input: JSON.stringify(input),
    env: { MATRIX_HOME: env.home, MATRIX_PORT: String(env.port), TMUX: `${env.sock},${f.serverPid},0`, TMUX_PANE: f.paneId } });
}

const post = (file, extra = {}) => ({ hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: 'sess-1', tool_use_id: `tu-${path.basename(file)}-${Date.now()}`, tool_input: { file_path: file }, tool_response: { success: true }, ...extra });

module.exports = {
  async 'Registry::registration_validation'(t) {
    const base = tmpBase('rv');
    const [root, outside] = mkdirs(base, 'proj', 'outside');
    fs.writeFileSync(path.join(root, 'page.html'), HTML('page'));
    fs.writeFileSync(path.join(root, 'doc.pdf'), PDF('doc'));
    fs.writeFileSync(path.join(root, 'img.png'), PNG);
    fs.writeFileSync(path.join(root, 'bad.html'), 'just some text, not html');
    fs.writeFileSync(path.join(outside, 'secret.html'), HTML('secret'));
    fs.symlinkSync(path.join(outside, 'secret.html'), path.join(root, 'escape.html'));
    const hits = path.join(base, 'hits');
    const env = await makeEnv({ roots: [root], tag: 'rv' });
    const h = await startListener(base, { hitsFile: hits });
    try {
      env.newSession('s', root);
      const tok = await env.pair();
      const inc = (await env.catalog(tok, 's')).json.binding.incarnation;
      const reg = (id, body) => env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id, source: 'export' }, ...body } });
      const valid = {
        page: { locator: { type: 'file', path: path.join(root, 'page.html') } },
        doc: { locator: { type: 'file', path: path.join(root, 'doc.pdf') } },
        img: { locator: { type: 'file', path: path.join(root, 'img.png') } },
        web: { locator: { type: 'url', url: 'https://example.com/p/q?a=1&b=2#frag' } },
      };
      const ids = {};
      for (const [k, b] of Object.entries(valid)) {
        const r = await reg(`v-${k}`, b);
        t.check(r.status === 201 && r.json.eligible, `valid ${k} registered`);
        ids[k] = r.json.outputId;
      }
      const cat = (await env.catalog(tok, inc)).json;
      const kinds = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, cat.outputs.find(o => o.id === id).kind]));
      t.check(kinds.page === 'html' && kinds.doc === 'pdf' && kinds.img === 'image' && kinds.web === 'web', 'html/pdf/image/web records usable by the catalog');
      const dup = await reg('v-page', valid.page);
      t.check(dup.status === 200 && dup.json.duplicate && dup.json.outputId === ids.page, 'duplicate event idempotent');
      t.check(env.state().outputs[ids.web].locator.url === 'https://example.com/p/q?a=1&b=2#frag', 'public URL path/query/fragment preserved server-side');
      const count = Object.keys(env.state().outputs).length;
      const invalid = {
        command: [{ command: 'rm -rf /', locator: { type: 'file', path: path.join(root, 'page.html') } }, 'unknown_field'],
        fileUrl: [{ locator: { type: 'url', url: 'file:///etc/passwd' } }, 'unsupported_scheme'],
        unixUrl: [{ locator: { type: 'url', url: 'unix:/tmp/docker.sock' } }, 'unsupported_scheme'],
        unixType: [{ locator: { type: 'unix', path: '/tmp/docker.sock' } }, 'unsupported_scheme'],
        userinfo: [{ locator: { type: 'url', url: 'https://user:pw@example.com/' } }, 'userinfo'],
        secretQuery: [{ locator: { type: 'url', url: 'https://example.com/cb?access_token=abc' } }, 'secret_query'],
        metadata: [{ locator: { type: 'url', url: 'http://169.254.169.254/latest/meta-data' } }, 'private_target'],
        privateNet: [{ locator: { type: 'url', url: 'http://10.0.0.5/' } }, 'private_target'],
        internalName: [{ locator: { type: 'url', url: 'https://metadata.google.internal/' } }, 'private_target'],
        symlinkEscape: [{ locator: { type: 'file', path: path.join(root, 'escape.html') } }, 'outside_scope'],
        traversal: [{ locator: { type: 'file', path: `${root}/../outside/secret.html` } }, 'outside_scope'],
        controlListener: [{ locator: { type: 'url', url: `http://127.0.0.1:${env.port}/api/sessions` } }, 'control_listener'],
        badMime: [{ locator: { type: 'file', path: path.join(root, 'bad.html') } }, 'mime_mismatch'],
      };
      const seen = {};
      for (const [k, [b, code]] of Object.entries(invalid)) {
        const r = await reg(`bad-${k}`, b);
        seen[k] = `${r.status} ${r.json && r.json.error && r.json.error.code}`;
        t.check(r.status === 422 && r.json.error.code === code, `${k} -> 422 ${code}`);
      }
      t.check(Object.keys(env.state().outputs).length === count, 'no record created by any invalid registration');
      const local = await reg('loopback-hint', { locator: { type: 'url', url: `http://127.0.0.1:${h.port}/probe-me` } });
      await sleep(200);
      t.check(local.status === 201 && !fs.existsSync(hits), 'registration never connects to the registered URL');
      const text = (await env.catalog(tok, inc)).text;
      t.check(!text.includes(root) && !text.includes(base) && !text.includes('locator'), 'catalog exposes no paths or locators');
      t.observe('invalid', seen);
    } finally { await h.kill(); await env.close(); fs.rmSync(base, { recursive: true, force: true }); }
  },

  async 'Registry::typed_evidence'(t) {
    const base = tmpBase('te');
    const [root] = mkdirs(base, 'proj');
    // OS-boundary injection for the hashing race: shift one session's session_created on demand.
    const race = { shiftFor: null };
    const wrapSystem = sys => ({ ...sys, async tmuxSessions() {
      const rows = await sys.tmuxSessions();
      return rows.map(r => (race.shiftFor === r.sessionId ? { ...r, sessionCreated: r.sessionCreated + 1 } : r));
    } });
    const env = await makeEnv({ roots: [root], tag: 'te', wrapSystem });
    try {
      const einkSpool = path.join(env.home, 'eink', 'spool');
      fs.mkdirSync(einkSpool, { recursive: true });
      fs.writeFileSync(path.join(einkSpool, '000-existing.json'), JSON.stringify({ v: 1, event_id: 'keep-me' }));
      const einkBefore = listing(einkSpool);
      env.newSession('keep', root);
      env.newSession('s', root);
      // Producer credential through the real CLI against the running instance.
      const cli = await runNode([path.join(ROOT, 'scripts', 'visual-pair'), 'producer'], { env: { MATRIX_HOME: env.home, MATRIX_PORT: String(env.port) } });
      t.check(cli.status === 0 && fs.existsSync(path.join(env.home, 'visual', 'producer-token')), 'producer token created by visual-pair');
      const tok = await env.pair(['visual:read', 'visual:write']);
      const inc = (await env.catalog(tok, 's')).json.binding.incarnation;
      const spool = path.join(env.home, 'visual', 'spool');
      fs.writeFileSync(path.join(root, 'hook.html'), HTML('hook'));
      let r = await runHook(env, 's', post(path.join(root, 'hook.html')));
      t.check(r.status === 0 && r.stdout === '', 'hook exits 0 silently');
      let cat = (await env.catalog(tok, inc)).json;
      const hooked = cat.outputs.find(o => o.title === 'hook.html');
      t.check(hooked && hooked.owner === 'this_session' && hooked.provenance.strength === 'strong', 'successful write attributed after live validation');
      // Failed-write and PreToolUse events on EXISTING valid HTML files that are already known as
      // project-level records (reconciled, no creator): they must neither attribute nor enrich them.
      for (const n of ['fail', 'pre', 'ctrl']) fs.writeFileSync(path.join(root, `${n}.html`), HTML(n));
      await env.tick();
      const before = (await env.catalog(tok, inc)).json;
      const rec = (c, title) => c.outputs.find(o => o.title === title);
      t.check(['fail.html', 'pre.html', 'ctrl.html'].every(x => rec(before, x) && rec(before, x).owner === null && rec(before, x).provenance.strength === 'weak'), 'existing files start as unattributed project-level records');
      await runHook(env, 's', post(path.join(root, 'fail.html'), { tool_response: { error: 'permission denied' } }));
      await runHook(env, 's', { ...post(path.join(root, 'pre.html')), hook_event_name: 'PreToolUse', tool_response: undefined });
      cat = (await env.catalog(tok, inc)).json;
      const same = x => JSON.stringify([rec(cat, x).id, rec(cat, x).owner, rec(cat, x).provenance, rec(cat, x).contentRevision, rec(cat, x).revisionObservedAt])
        === JSON.stringify([rec(before, x).id, rec(before, x).owner, rec(before, x).provenance, rec(before, x).contentRevision, rec(before, x).revisionObservedAt]);
      t.check(same('fail.html') && same('pre.html'), 'failed and pre-tool events neither attribute nor enrich existing records');
      t.check(cat.revision === before.revision && JSON.stringify(cat.preferences) === JSON.stringify(before.preferences), 'catalog revision and preferences unchanged by ignored events');
      t.check(listing(spool).length === 0, 'nothing spooled for ignored events');
      // Control: the same kind of existing record IS enriched by a successful PostToolUse.
      await runHook(env, 's', post(path.join(root, 'ctrl.html')));
      cat = (await env.catalog(tok, inc)).json;
      t.check(rec(cat, 'ctrl.html').id === rec(before, 'ctrl.html').id && rec(cat, 'ctrl.html').owner === 'this_session' && rec(cat, 'ctrl.html').provenance.strength === 'strong', 'control: a successful write enriches the existing record');
      // Stale envelope: facts of a session that is then recreated under the same name.
      env.newSession('old', root);
      const f = paneFacts(env, 'old');
      fs.writeFileSync(path.join(root, 'stale.html'), HTML('stale'));
      const envelope = { evidence: { socketPath: env.sock, serverPid: f.serverPid, serverBirth: birthOf(f.serverPid), sessionId: f.sessionId, sessionCreated: f.sessionCreated, paneId: f.paneId }, event: { id: 'stale-1', source: 'write' }, locator: { type: 'file', path: path.join(root, 'stale.html') } };
      env.killSession('old');
      env.newSession('old', root);
      fs.mkdirSync(spool, { recursive: true });
      fs.writeFileSync(path.join(spool, '0001-stale.json'), JSON.stringify(envelope));
      await env.tick();
      t.check(listing(spool).length === 0 && env.registry.health.counters.staleEvidence === 1, 'stale spool envelope consumed and counted as stale');
      const oldInc = (await env.catalog(tok, 'old')).json.binding.incarnation;
      const staleRec = Object.values(env.state().outputs).find(o => o.locator.path && o.locator.path.endsWith('stale.html'));
      t.check(!staleRec || (staleRec.ownerIncarnation !== oldInc && staleRec.provenance.strength !== 'strong'), 'stale evidence not re-attributed to the recreated session');
      // Hook without a token spools to the visual spool (never the e-ink spool); the collector ingests it.
      fs.renameSync(path.join(env.home, 'visual', 'producer-token'), path.join(env.home, 'visual', 'producer-token.off'));
      fs.writeFileSync(path.join(root, 'spooled.html'), HTML('spooled'));
      await runHook(env, 's', post(path.join(root, 'spooled.html')));
      t.check(listing(spool).length === 1, 'offline/unpaired hook spools to the visual spool');
      await env.tick();
      cat = (await env.catalog(tok, inc)).json;
      t.check(cat.outputs.some(o => o.title === 'spooled.html' && o.owner === 'this_session'), 'spooled evidence validated and attributed');
      fs.renameSync(path.join(env.home, 'visual', 'producer-token.off'), path.join(env.home, 'visual', 'producer-token'));
      // Generic producer, no matrix-open involved.
      fs.writeFileSync(path.join(root, 'export.pdf'), PDF('export'));
      const g = await runNode([path.join(ROOT, 'scripts', 'visual-register'), '--incarnation', inc, '--file', path.join(root, 'export.pdf'), '--source', 'export'], { env: { MATRIX_HOME: env.home, MATRIX_PORT: String(env.port) } });
      t.check(g.status === 0 && g.stdout.startsWith('201'), 'generic producer registration succeeds');
      cat = (await env.catalog(tok, inc)).json;
      t.check(cat.outputs.some(o => o.title === 'export.pdf' && o.kind === 'pdf' && o.owner === 'this_session'), 'generic export catalogued');
      t.check(JSON.stringify(listing(einkSpool)) === JSON.stringify(einkBefore), 'e-ink spool untouched');
      // Race: the session is recreated (session_created changes) exactly when the registration's
      // file hash stream opens. The registration must be refused with nothing recorded.
      fs.writeFileSync(path.join(root, 'race.html'), HTML('race'));
      const sid = paneFacts(env, 's').sessionId;
      const sub = await env.subscribe(tok, inc);
      await waitFor(() => sub.events.some(e => e.event === 'resync'), { what: 'resync' });
      const pre = env.state();
      const counts = { outputs: Object.keys(pre.outputs).length, events: Object.keys(pre.sourceEvents).length, revision: pre.revision, project: pre.projects[pre.sessions[inc].projectId].revision };
      const realOpen = fs.createReadStream;
      let opened = false;
      fs.createReadStream = function patched(p, ...rest) {
        if (String(p).endsWith(`${path.sep}race.html`)) { opened = true; race.shiftFor = sid; }
        return realOpen.call(this, p, ...rest);
      };
      let raced;
      try {
        raced = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'race-hash', source: 'export' }, locator: { type: 'file', path: path.join(root, 'race.html') } } });
      } finally { fs.createReadStream = realOpen; }
      await sleep(500);
      const after = env.state();
      t.check(opened, 'the registration actually opened the file hash stream');
      t.check(raced.status === 409 && raced.json.error.code === 'stale_binding', 'incarnation changed during hashing -> 409');
      t.check(Object.keys(after.outputs).length === counts.outputs && Object.keys(after.sourceEvents).length === counts.events
        && after.revision === counts.revision && after.projects[after.sessions[inc].projectId].revision === counts.project, 'no output, source event or revision recorded');
      t.check(!sub.events.some(e => e.event === 'catalog'), 'no change notification published');
      sub.close();
      race.shiftFor = null;
      t.observe('hashRace', { status: raced.status, code: raced.json && raced.json.error.code });
      t.observe('hook', { hooked: !!hooked, staleCounted: env.registry.health.counters.staleEvidence, producer: g.stdout.slice(0, 3) });
    } finally { await env.close(); fs.rmSync(base, { recursive: true, force: true }); }
  },

  async 'Registry::background'(t) {
    const base = tmpBase('bg');
    const [ra, rb] = mkdirs(base, 'a', 'b');
    const env = await makeEnv({ roots: [ra, rb], collector: true, intervalMs: 5000, tag: 'bg' });
    try {
      env.newSession('A', ra);
      env.newSession('B', rb);
      const tok = await env.pair();
      const catA = await env.catalog(tok, 'A');
      t.check(catA.status === 200, 'only session A is ever requested');
      const snap = await env.registry.snapshot();
      const incB = snap.sessions.find(s => s.name === 'B').incarnation;
      const incA = catA.json.binding.incarnation;
      const ownedByB = () => Object.values(env.state().outputs).filter(o => o.ownerIncarnation === incB && o.provenance.strength === 'strong');
      // Every planned episode is in the shared evidence before anything can fail, then updated in
      // place with its timestamps and outcome; an episode that never ran stays "not_run".
      const episodes = ['html', 'pdf', 'html-change'].map(label => ({ label, status: 'not_run', observableAt: null, discoveredAt: null, latencyMs: null, outputId: null }));
      t.context.evidence.background = episodes;
      const observe = async (file, body, label, prior) => {
        const ep = episodes.find(e => e.label === label);
        ep.status = 'running';
        fs.writeFileSync(file, body);
        await runHook(env, 'B', post(file)); // no producer token: typed evidence goes through the spool
        const observable = performance.now();
        ep.observableAt = Date.now();
        const rec = await waitFor(() => {
          const r = ownedByB().find(o => o.locator.path === fs.realpathSync(file));
          return r && (!prior || r.revisionObservedAt > prior.revisionObservedAt) ? r : null;
        }, { timeoutMs: 10000, everyMs: 50, what: `${label} discovery` }).catch(() => null);
        ep.status = rec ? 'detected' : 'missed';
        ep.latencyMs = rec ? Math.round(performance.now() - observable) : null;
        ep.discoveredAt = rec ? Date.now() : null;
        ep.outputId = rec ? rec.id : null;
        return rec;
      };
      const html = await observe(path.join(rb, 'b.html'), HTML('b1'), 'html');
      const pdf = await observe(path.join(rb, 'b.pdf'), PDF('b'), 'pdf');
      t.check(html && pdf && ownedByB().length === 2, 'two B entries within 10 s without any B catalog request');
      await sleep(30);
      const changed = await observe(path.join(rb, 'b.html'), HTML('b2'), 'html-change', html);
      t.check(changed && changed.id === html.id && ownedByB().length === 2, 'changed HTML updates the same ID, no duplicate');
      t.check(episodes.every(r => r.status === 'detected' && r.latencyMs <= 10000), 'every supported detection within 10 s');
      t.check(!Object.values(env.state().outputs).some(o => o.ownerIncarnation === incA && o.locator.path && o.locator.path.startsWith(rb)), 'no A ownership of B outputs');
      const a = (await env.catalog(tok, incA)).json;
      t.check(!a.outputs.some(o => [html.id, pdf.id].includes(o.id)), 'B outputs not in A catalog');
      t.check(env.collector.stats.ticks >= 1, 'periodic collector actually ran');
      t.observe('detections', episodes);
    } finally { await env.close(); fs.rmSync(base, { recursive: true, force: true }); }
  },

  async 'Registry::scan_bounds'(t) {
    const base = tmpBase('sb');
    const [root, outside] = mkdirs(base, 'proj', 'outside');
    const excluded = ['.git', 'node_modules', 'cache', 'secrets', '.venv', 'vendor'];
    for (const d of excluded) { fs.mkdirSync(path.join(root, d)); fs.writeFileSync(path.join(root, d, 'x.html'), HTML(d)); }
    fs.writeFileSync(path.join(root, '.hidden.html'), HTML('hidden'));
    fs.writeFileSync(path.join(root, 'id_rsa.html'), HTML('key'));
    fs.writeFileSync(path.join(outside, 'o.html'), HTML('outside'));
    fs.symlinkSync(outside, path.join(root, 'link'));
    const deep = path.join(root, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'deep.html'), HTML('deep'));
    fs.writeFileSync(path.join(root, 'd1', 'shallow.html'), HTML('shallow'));
    fs.writeFileSync(path.join(root, 'big.html'), Buffer.concat([Buffer.from(HTML('big')), Buffer.alloc(2 * 1024 * 1024, 32)]));
    fs.mkdirSync(path.join(root, 'wide'));
    for (let i = 0; i < 120; i += 1) fs.writeFileSync(path.join(root, 'wide', `w${i}.html`), HTML(`w${i}`));
    const limits = { entriesPerTick: 40, maxFileBytes: 1024 * 1024, maxDepth: 6, timeBudgetMs: 500 };
    // Production scanner with a recording filesystem: proves excluded trees are never opened.
    const touched = [];
    const fsRec = { readdirSync: (d, o) => { touched.push(d); return fs.readdirSync(d, o); }, lstatSync: p => { touched.push(p); return fs.lstatSync(p); } };
    const scanner = createScanner({ limits: { ...limits, minPassIntervalMs: 0 }, fsImpl: fsRec });
    const perTick = [];
    const seenFiles = [];
    for (let i = 0; i < 40; i += 1) {
      const r = scanner.tick([root]);
      perTick.push(r.counters.entries);
      seenFiles.push(...r.files.map(f => f.path));
      if (r.counters.completedPasses) break;
    }
    const realOutside = fs.realpathSync(outside);
    t.check(!touched.some(p => excluded.some(d => p.startsWith(path.join(root, d)))), 'excluded directories never read');
    t.check(!touched.some(p => p.startsWith(realOutside) || p.startsWith(path.join(root, 'link'))), 'symlink never followed');
    t.check(!touched.some(p => p.includes(`${path.sep}d7`)), 'nothing beyond the depth bound is read');
    t.check(perTick.length > 3 && perTick.every(n => n <= limits.entriesPerTick), `every tick within the ${limits.entriesPerTick}-entry bound (max ${Math.max(...perTick)})`);
    const wide = seenFiles.filter(f => f.includes(`${path.sep}wide${path.sep}`));
    t.check(wide.length === 120 && new Set(wide).size === 120, 'wide directory resumed across ticks: all 120 entries, none repeated');
    // Deterministic time budget: a clock that advances 1 ms per reading exhausts a 25 ms budget.
    let tick = 0;
    const timed = createScanner({ limits: { ...limits, timeBudgetMs: 25, minPassIntervalMs: 0 }, now: () => (tick += 1) });
    const tb = timed.tick([root]);
    t.check(tb.partial.some(x => x.reason === 'time_budget') && tb.counters.entries < limits.entriesPerTick, `time budget stops the tick early (${tb.counters.entries} entries)`);
    const tb2 = timed.tick([root]);
    t.check(tb2.counters.entries > 0 && !tb2.files.some(f => tb.files.some(g => g.path === f.path)), 'the next tick resumes after the time-budget stop without repeating');
    // Fairness across roots: a huge root cannot starve a small one.
    const [small] = mkdirs(base, 'small');
    for (let i = 0; i < 10; i += 1) fs.writeFileSync(path.join(small, `s${i}.html`), HTML(`s${i}`));
    const fair = createScanner({ limits: { ...limits, minPassIntervalMs: 60000 } });
    const f1 = fair.tick([root, small]);
    t.check(f1.perRoot[root] >= 15 && f1.perRoot[small] >= 10 && f1.counters.entries <= limits.entriesPerTick, `both roots served in one tick (${JSON.stringify(Object.values(f1.perRoot))})`);
    t.check(f1.counters.completedPasses === 1 && f1.files.filter(f => f.root === small).length === 10, 'the small root completes alongside the large one');
    const mode = { slowLsof: false };
    const fake = path.join(base, 'slow-lsof');
    fs.writeFileSync(fake, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const slowRun = createRunner();
    const wrapSystem = sys => ({ ...sys, listeners: pids => (mode.slowLsof ? slowRun(fake, []) : sys.listeners(pids)) });
    const [root2] = mkdirs(base, 'second-root');
    fs.writeFileSync(path.join(root2, 'page2.html'), HTML('page2'));
    fs.mkdirSync(path.join(root, 'locked'));
    fs.writeFileSync(path.join(root, 'locked', 'inside.html'), HTML('inside'));
    const env = await makeEnv({ roots: [root, root2], scanLimits: limits, wrapSystem, tag: 'sb' });
    try {
      env.newSession('s', root);
      env.newSession('s2', root2);
      const tok = await env.pair();
      const inc = (await env.catalog(tok, 's')).json.binding.incarnation;
      const healths = [];
      for (let i = 0; i < 30; i += 1) {
        await env.tick();
        healths.push(env.registry.health.state);
        if (Object.values(env.state().outputs).length >= 121 && env.registry.health.state === 'healthy') break;
      }
      t.check(healths.includes('partial'), 'budget-limited ticks report partial');
      let cat = (await env.catalog(tok, inc)).json;
      const titles = new Set(cat.outputs.map(o => o.title));
      t.check(titles.has('shallow.html') && [...titles].filter(x => /^w\d+\.html$/.test(x)).length === 120, 'resumed fair scans complete the tree');
      t.check(!['x.html', '.hidden.html', 'id_rsa.html', 'o.html', 'deep.html', 'big.html'].some(x => titles.has(x)), 'excluded, hidden, secret, escaped, too-deep and oversized files never catalogued');
      const pinned = cat.outputs[0];
      await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'project', outputId: pinned.id, expectedRevision: cat.revision } });
      fs.writeFileSync(path.join(root, 'missed.html'), HTML('missed')); // no event, no watcher
      mode.slowLsof = true;
      const started = Date.now();
      await env.tick();
      const tookMs = Date.now() - started;
      const h = env.registry.health;
      t.check(h.state === 'degraded' && h.reasons.includes('listener_probe:probe_timeout'), 'subprocess timeout reported as degraded with reason');
      t.check(tookMs < 2000 + 1500, 'timed-out subprocess bounded at 2 s');
      mode.slowLsof = false;
      const p1 = env.tick();
      const p2 = env.tick();
      t.check(p1 === p2 && env.collector.stats.overlapsSkipped >= 1, 'no overlapping ticks');
      await p1;
      // A bounded re-walk (40 entries per tick over ~160 entries) reaches the unannounced file.
      let recoveryTicks = 0;
      for (; recoveryTicks < 12; recoveryTicks += 1) {
        cat = (await env.catalog(tok, inc)).json;
        if (cat.outputs.some(o => o.title === 'missed.html')) break;
        await env.tick();
      }
      t.check(cat.outputs.some(o => o.title === 'missed.html'), `reconciliation recovers a missed event (${recoveryTicks} ticks)`);
      t.observe('missedEventRecoveryTicks', recoveryTicks);
      t.check(cat.preferences.projectPrimary === pinned.id, 'known choices survive degraded ticks');
      // Unreadable subdirectory and unreadable whole root: degraded, never a clean pass.
      const inc2 = (await env.catalog(tok, 's2')).json.binding.incarnation;
      let healthy = null;
      for (let i = 0; i < 15 && !healthy; i += 1) { await env.tick(); if (env.registry.health.state === 'healthy') healthy = env.registry.health; }
      t.check(!!healthy, 'baseline: a clean healthy pass before the failure');
      const okAt = healthy.lastSuccessAt;
      const page2 = (await env.catalog(tok, inc2)).json.outputs.find(o => o.title === 'page2.html');
      t.check(!!page2, 'second root discovered before it becomes unreadable');
      fs.chmodSync(path.join(root, 'locked'), 0o000);
      fs.chmodSync(root2, 0o000);
      let failed = null;
      try {
        for (let i = 0; i < 15 && !failed; i += 1) {
          await env.tick();
          const hh = env.registry.health;
          if (hh.reasons.includes('scan_failed:unreadable_directory') && hh.reasons.filter(r => r.startsWith('scan_failed')).length >= 1) failed = hh;
        }
        // Keep ticking: the failure must persist until a clean pass, not flip back to healthy.
        const states = [];
        for (let i = 0; i < 4; i += 1) { await env.tick(); states.push(env.registry.health.state); }
        t.check(failed && failed.state === 'degraded', 'unreadable directory/root reported as degraded with scan_failed reasons');
        t.check(failed && failed.lastSuccessAt === okAt && env.registry.health.lastSuccessAt === okAt, 'lastSuccessAt not advanced by failed traversal');
        t.check(states.every(x => x === 'degraded'), `failure persists until a clean pass (${states.join(',')})`);
        const c1 = (await env.catalog(tok, inc)).json;
        const c2 = (await env.catalog(tok, inc2)).json;
        t.check(c1.preferences.projectPrimary === pinned.id && c2.outputs.some(o => o.id === page2.id), 'known choices and outputs kept during failure');
        t.observe('scanFailure', { reasons: failed && failed.reasons, states });
      } finally {
        fs.chmodSync(path.join(root, 'locked'), 0o755);
        fs.chmodSync(root2, 0o755);
      }
      let recovered = null;
      for (let i = 0; i < 20 && !recovered; i += 1) { await env.tick(); if (env.registry.health.state === 'healthy') recovered = env.registry.health; }
      t.check(recovered && recovered.lastSuccessAt > okAt, 'recovers to healthy and advances lastSuccessAt after a clean pass');
      t.observe('bounds', { perTick, healths: healths.slice(0, 8), counters: h.counters, timeoutTickMs: tookMs });
    } finally { await env.close(); fs.rmSync(base, { recursive: true, force: true }); }
  },
};
