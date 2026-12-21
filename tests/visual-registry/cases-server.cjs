'use strict';
// R8/R9: opt-in composition in the real server entry point, fault isolation, coverage report.
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { mkdirs, HTML, tmpBase, sleep, waitFor, bootServer, ROOT } = require('./harness.cjs');

function processes() {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' }).split('\n').map(l => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return m && { pid: +m[1], ppid: +m[2], pgid: +m[3], command: m[4] };
  }).filter(Boolean);
}

const listing = d => (fs.existsSync(d) ? fs.readdirSync(d).sort().map(n => `${n}:${fs.statSync(path.join(d, n)).isFile() ? fs.readFileSync(path.join(d, n)).toString('base64') : 'dir'}`) : []);

function cli(home, port, ...args) {
  return new Promise(resolve => {
    const c = spawn(process.execPath, [path.join(ROOT, 'scripts', 'visual-pair'), ...args], { env: { ...process.env, MATRIX_HOME: home, MATRIX_PORT: String(port) } });
    let out = '';
    c.stdout.on('data', d => { out += d; });
    c.on('close', status => resolve({ status, out }));
  });
}

function world(tag) {
  const base = tmpBase(tag);
  const [root] = mkdirs(base, 'proj');
  fs.writeFileSync(path.join(root, 'page.html'), HTML('page'));
  const sock = path.join(base, 'tmux.sock');
  execFileSync('tmux', ['-S', sock, 'new-session', '-d', '-s', 's', '-c', root, 'sleep 600']);
  const home = dir => { const h = path.join(base, dir); fs.mkdirSync(h); fs.writeFileSync(path.join(h, 'projects.conf'), `proj|${root}|||\n`); return h; };
  const sessions = () => execFileSync('tmux', ['-S', sock, 'list-sessions', '-F', '#{session_id}:#{session_name}'], { encoding: 'utf8' });
  return { base, root, sock, home, sessions, done: () => { try { execFileSync('tmux', ['-S', sock, 'kill-server']); } catch { /* gone */ } fs.rmSync(base, { recursive: true, force: true }); } };
}

async function pairWith(srv, home) {
  const code = (await cli(home, srv.port, 'issue', '--perms', 'read,write,produce')).out.split('\n')[0];
  const r = await srv.post('/api/visual/v1/pair', { code });
  return r.json && r.json.token;
}

module.exports = {
  async 'Registry::opt_in'(t) {
    const w = world('oi');
    try {
      const offHome = w.home('off');
      const off = await bootServer({ home: offHome, env: { MATRIX_VISUAL_TMUX_SOCKET: w.sock } });
      let offObs;
      try {
        await sleep(1500);
        const route = await off.get('/api/visual/v1/catalog?session=s', { authorization: 'Bearer x' });
        const page = await off.get('/');
        const desktop = await off.get('/desktop.html');
        const eink = await off.get('/api/eink/v1/snapshot');
        offObs = { visualDir: fs.existsSync(path.join(offHome, 'visual')), route: route.status, page: page.status, desktop: desktop.status, eink: eink.status };
        t.check(!offObs.visualDir, 'flag absent: no visual state created');
        t.check(route.status === 404, 'flag absent: no visual routes');
        t.check(page.status === 200 && desktop.status === 200 && eink.status !== 404, 'flag absent: existing clients operate');
        t.check(!/\[visual\]/.test(off.output()), 'flag absent: no visual timer or log activity');
      } finally { await off.stop(); }
      const onHome = w.home('on');
      const on = await bootServer({ home: onHome, env: { MATRIX_VISUAL_ENABLED: '1', MATRIX_VISUAL_TMUX_SOCKET: w.sock } });
      let onObs;
      try {
        const token = await pairWith(on, onHome);
        t.check(!!token, 'enabled: paired through the real entry point');
        const auth = { authorization: `Bearer ${token}` };
        const first = await on.get('/api/visual/v1/catalog?session=s', auth);
        t.check(first.status === 200 && first.json.identity.state === 'confirmed', 'enabled: authenticated catalog route works');
        const unauth = await on.get('/api/visual/v1/catalog?session=s');
        t.check(unauth.status === 401, 'enabled: route requires credentials');
        const found = await waitFor(async () => {
          const c = await on.get(`/api/visual/v1/catalog?incarnation=${first.json.binding.incarnation}`, auth);
          return c.json && c.json.outputs.some(o => o.title === 'page.html') && c.json;
        }, { timeoutMs: 12000, what: 'background discovery through the real server' });
        t.check(found && found.discovery.lastSuccessAt, 'enabled: background collector discovered the project file');
        const group = processes().filter(p => p.pgid === on.pgid).map(p => p.command);
        t.check(!group.some(c => /visual-spike|spike\.js|gateway/.test(c)), 'no gateway or spike process started');
        t.check(!group.some(c => /claude|ollama|python.*model/i.test(c) && !/sound-server|whisper/.test(c)), 'no model process started');
        onObs = { catalog: first.status, unauth: unauth.status, discovered: !!found, group: group.length };
        // Shutdown: signal the server only, then look for leftover collector children.
        process.kill(on.child.pid, 'SIGTERM');
        const code = await Promise.race([on.exited, sleep(5000).then(() => 'timeout')]);
        t.check(code !== 'timeout', 'server exits on SIGTERM');
        await sleep(300);
        const leftovers = processes().filter(p => p.ppid === on.child.pid && /^(\/\S+\/)?(ps|lsof|tmux)\b/.test(p.command));
        t.check(leftovers.length === 0, 'no collector children left after shutdown');
        t.check(!fs.existsSync(path.join(onHome, 'visual', 'writer.lock')), 'store lock released on clean shutdown');
      } finally { await on.stop(); }
      t.observe('optIn', { off: offObs, on: onObs });
    } finally { w.done(); }
  },

  async 'Registry::integration_fault_isolation'(t) {
    const w = world('fi');
    try {
      const seedEink = h => {
        fs.mkdirSync(path.join(h, 'eink', 'spool'), { recursive: true });
        fs.writeFileSync(path.join(h, 'eink', 'spool', '000000000000001-1-aaaaaa.json'), JSON.stringify({ v: 1, event_id: 'pending', hook_event_name: 'Stop' }));
        fs.writeFileSync(path.join(h, 'eink', 'marker.txt'), 'untouched');
      };
      // 1. corrupt visual store.
      const h1 = w.home('corrupt');
      seedEink(h1);
      fs.mkdirSync(path.join(h1, 'visual'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(h1, 'visual', 'state.json'), '{ not json');
      const sessionsBefore = w.sessions();
      const s1 = await bootServer({ home: h1, env: { MATRIX_VISUAL_ENABLED: '1', MATRIX_VISUAL_TMUX_SOCKET: w.sock } });
      let r1;
      try {
        // Baseline after boot: the e-ink module owns its spool and may have ingested it already;
        // what must not change is anything during the visual collector's attempts.
        await sleep(500);
        const einkSpool1 = listing(path.join(h1, 'eink', 'spool'));
        const einkDir1 = listing(path.join(h1, 'eink'));
        const marker1 = fs.readFileSync(path.join(h1, 'eink', 'marker.txt'), 'utf8');
        const vis = await s1.get('/api/visual/v1/catalog?session=s', { authorization: 'Bearer x' });
        const legacy = { page: (await s1.get('/')).status, desktop: (await s1.get('/desktop.html')).status, eink: (await s1.get('/api/eink/v1/snapshot')).status };
        await sleep(6000);
        r1 = { visual: vis.status, code: vis.json && vis.json.error.code, legacy };
        t.check(vis.status === 503 && vis.json.error.code === 'store_corrupt', 'corrupt store: typed visual failure');
        t.check(legacy.page === 200 && legacy.desktop === 200 && legacy.eink !== 404, 'corrupt store: legacy routes operational');
        t.check(JSON.stringify(listing(path.join(h1, 'eink', 'spool'))) === JSON.stringify(einkSpool1) && JSON.stringify(listing(path.join(h1, 'eink'))) === JSON.stringify(einkDir1), 'e-ink spool and state unchanged during visual attempts');
        t.check(fs.readFileSync(path.join(h1, 'eink', 'marker.txt'), 'utf8') === marker1, 'e-ink files untouched');
        t.check(w.sessions() === sessionsBefore, 'no tmux session created or killed');
      } finally { await s1.stop(); }
      // 2. failing collector (the tmux "socket" is a regular file) with a valid store.
      const h2 = w.home('failing');
      seedEink(h2);
      const badSock = path.join(w.base, 'not-a-socket');
      fs.writeFileSync(badSock, 'plain file');
      const s2 = await bootServer({ home: h2, env: { MATRIX_VISUAL_ENABLED: '1', MATRIX_VISUAL_TMUX_SOCKET: badSock } });
      let r2;
      try {
        const token = await pairWith(s2, h2);
        await sleep(500);
        const before = listing(path.join(h2, 'eink', 'spool'));
        const beforeDir = listing(path.join(h2, 'eink'));
        await sleep(6000);
        const vis = await s2.get('/api/visual/v1/catalog?session=s', { authorization: `Bearer ${token}` });
        const legacy = { page: (await s2.get('/')).status, desktop: (await s2.get('/desktop.html')).status, eink: (await s2.get('/api/eink/v1/snapshot')).status };
        r2 = { visual: vis.status, code: vis.json && vis.json.error.code, legacy };
        t.check(vis.status === 503 && vis.json.error.code === 'probe_unavailable', 'failing collector: typed probe failure, not a healthy empty catalog');
        t.check(legacy.page === 200 && legacy.desktop === 200 && legacy.eink !== 404, 'failing collector: legacy routes operational');
        t.check(JSON.stringify(listing(path.join(h2, 'eink', 'spool'))) === JSON.stringify(before) && JSON.stringify(listing(path.join(h2, 'eink'))) === JSON.stringify(beforeDir), 'e-ink spool and state not consumed or mutated by the failing collector');
        t.check(fs.readFileSync(badSock, 'utf8') === 'plain file', 'no tmux server or session launched');
      } finally { await s2.stop(); }
      t.observe('isolation', { corrupt: r1, failingCollector: r2 });
    } finally { w.done(); }
  },

  async 'Registry::coverage_report'(t) {
    const { results, evidence, shared } = t.context;
    const others = Object.keys(results).filter(id => id !== 'Registry::coverage_report');
    const episodes = evidence.background || [];
    const detected = episodes.filter(e => e.status === 'detected');
    const latencies = detected.map(e => e.latencyMs).sort((a, b) => a - b);
    const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)] : null;
    const ratio = (n, d) => (d === 0 ? null : n / d);
    const supported = ['Registry::background', 'Registry::typed_evidence', 'Registry::listener_ancestry', 'Registry::dedup_revision', 'Registry::registration_validation', 'Registry::detached_registration', 'Registry::scan_bounds'];
    const report = {
      kind: 'controlled synthetic coverage - not a real-world accuracy measurement',
      cases: { denominator: others.length, passed: others.filter(id => results[id].status === 'passed').length,
        failed: others.filter(id => results[id].status !== 'passed'), perCase: Object.fromEntries(others.map(id => [id, results[id].status])) },
      supportedDetection: {
        cases: supported.map(id => [id, results[id] ? results[id].status : 'not_run']),
        episodes: episodes.map(e => ({ label: e.label, status: e.status, observableAt: e.observableAt, discoveredAt: e.discoveredAt, latencyMs: e.latencyMs, outputId: e.outputId })),
        planned: episodes.length, executed: episodes.filter(e => e.status !== 'not_run').length,
        detected: detected.length, misses: episodes.filter(e => e.status === 'missed').length, notRun: episodes.filter(e => e.status === 'not_run').length,
        detectionRate: ratio(detected.length, episodes.filter(e => e.status !== 'not_run').length), p95LatencyMs: p95,
      },
      // Aggregated from every catalog actually served during the run.
      unknownAndAmbiguous: { candidatesByReason: shared.candidateReasons, unconfirmedContexts: shared.unconfirmedContexts },
      exposure: { wrongSessionExposures: shared.exposures, outputsEvaluatedAgainstFixtures: shared.outputsEvaluated,
        outputsWithoutFixtureOwnership: shared.outputsUnattributed, catalogsAudited: shared.catalogsChecked, details: shared.exposureDetails.slice(0, 20) },
      deferredNative: { episodes: 0, rate: ratio(0, 0) },
    };
    t.observe('report', report);
    evidence.coverage = report;
    t.check(others.length === 24 && others.every(id => results[id] && results[id].checks > 0), 'per-case results recorded for every other frozen case');
    t.check(report.supportedDetection.planned === 3 && report.supportedDetection.executed + report.supportedDetection.notRun === 3, 'every planned detection episode accounted for (executed, missed or not run)');
    t.check(report.supportedDetection.episodes.every(e => e.status === 'not_run' || e.observableAt), 'executed episodes carry observable timestamps');
    t.check(shared.outputsEvaluated > 0 && shared.catalogsChecked > 0, 'exposure audit evaluated outputs against independently recorded fixture ownership');
    t.check(shared.exposures === 0, `zero wrong-session exposures (${shared.exposures})`);
    t.check(Object.keys(shared.candidateReasons).length > 0 && shared.unconfirmedContexts > 0, 'unknown ownership and unconfirmed contexts aggregated from real observations');
    t.check(report.deferredNative.rate === null, 'zero denominators are undefined, not 0% or 100%');
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'visual-registry.md'), 'utf8');
    const pending = ['>=40', '>=20', '98%', '95%', '10 s', 'zero wrong-session', 'pending'];
    t.check(pending.every(x => doc.includes(x)), 'documentation keeps the phase-4 corpus and empirical gates as pending');
    t.check(!/(precision|recall) (is|was|of) \d/i.test(JSON.stringify(report)), 'no real-world accuracy claim made');
  },
};
