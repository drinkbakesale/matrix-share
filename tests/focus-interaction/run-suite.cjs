#!/usr/bin/env node
'use strict';
// Runs ONE interaction suite against the production tree this file sits in and writes its observations as JSON.
//   node tests/focus-interaction/run-suite.cjs --suite capabilities|angles --out <file.json> [--label base|candidate]
// The orchestrator (acceptance.cjs) runs it once in a pristine copy of the base and once in the candidate, so the very
// same scenario is observed on both. Real Chromium, the real helper process, the shipped shell, the real registry.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const I = require('./lib.cjs');
const { L, H } = I;
const S = require('./scenarios.cjs');
const A = require('./angles.cjs');
const Iso = require('./isolation.cjs');
const Embed = require('./embed.cjs');

function arg(n, d) { const i = process.argv.indexOf(`--${n}`); return i === -1 ? d : process.argv[i + 1]; }
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const PRODUCTION_FILES = ['server/public/companion/companion.js', 'server/public/companion/index.html', 'scripts/matrix-companion', 'server/lib/visual/render.js', 'server/lib/visual/headers.js', 'server/lib/visual/grants.js'];

async function withTmp(fn) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-run-')); try { return await fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } }

// ---- fixture capabilities: normal tab vs focus frame ---------------------------------------------------
async function capabilities() {
  return withTmp(async tmp => {
    L.installNetGuard(path.join(tmp, 'net.log'));
    const w = await I.makeWorld({ tag: 'cap' });
    w.session('desk', w.proj);
    const ctlApp = await I.startPaneApp(w, 'ctl');
    const focApp = await I.startPaneApp(w, 'foc');
    await w.startHelper();
    const out = { files: Object.fromEntries(PRODUCTION_FILES.map(f => [f, sha(path.join(I.ROOT, f))])), apps: { control: ctlApp.port, focus: focApp.port } };
    const n = await I.openNormalTab(ctlApp.url);
    out.normal = await S.capabilities({ kind: 'normal', page: n.page, topPage: n.page, root: n.page, ctx: n.ctx, appPort: ctlApp.port, tmp });
    const f = await I.openFocus(w, 'foc');
    out.frame = await I.frameState(f.page);
    out.hit = await S.hitTesting({ root: f.root, topPage: f.page }, ['#count-btn', '#text', '#menu-btn', '#form-submit']);
    out.shellFrames = f.page.frames().map(fr => fr.url().replace(/:\d+/, ':PORT').replace(/vc-[a-z0-9]+-[0-9a-f]+/, 'vc-<label>-<nonce>'));
    out.focus = await S.capabilities({ kind: 'focus', page: f.page, topPage: f.page, root: f.root, ctx: f.ctx, appPort: focApp.port, tmp,
      recover: async () => { await f.page.reload(); await f.page.waitForFunction(() => document.getElementById('render-state').dataset.state === 'rendered', null, { timeout: 30000 }); await f.root.locator('#title').waitFor({ timeout: 15000 }); } });
    out.focusTopUrlAfter = f.page.url().replace(/:\d+/, ':PORT');
    await L.cleanupAll();
    return out;
  });
}

// ---- the real angles-to-ads-live app ------------------------------------------------------------------
const ANGLES = process.env.ANGLES_CHECKOUT || '/Users/someuser/Projects/angles-to-ads-live';
const gitState = dir => { try { return { head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(), status: crypto.createHash('sha256').update(execFileSync('git', ['status', '--porcelain=v1', '-uall'], { cwd: dir, encoding: 'utf8' })).digest('hex'), changed: execFileSync('git', ['status', '--porcelain=v1', '-uall'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).length }; } catch (e) { return { error: String(e.message).slice(0, 120) }; } };

async function angles() {
  return withTmp(async tmp => {
    L.installNetGuard(path.join(tmp, 'net.log'));
    const out = { checkout: ANGLES, before: gitState(ANGLES), source: {}, startup: {} };
    try {
      const server = fs.readFileSync(path.join(ANGLES, 'scripts/live/server.ts'), 'utf8');
      const pkg = JSON.parse(fs.readFileSync(path.join(ANGLES, 'package.json'), 'utf8'));
      out.source = { packageName: pkg.name, liveScript: pkg.scripts && pkg.scripts.live, defaultPort: (/LIVE_PORT \|\| (\d+)/.exec(server) || [])[1] || null, nextDevPort: (/-p (\d+)/.exec(pkg.scripts.dev || '') || [])[1] || null, pageRoute: /url\.pathname === '\/'\)/.test(server) ? '/ serves scripts/live/page.html' : 'unknown', hasAdsRoute: fs.existsSync(path.join(ANGLES, 'src/app/ads')) };
    } catch (e) { out.source = { error: String(e.message).slice(0, 200) }; }
    const w = await I.makeWorld({ tag: 'ang' });
    w.session('desk', w.proj);
    let ctl = null; let foc = null;
    try {
      const launcher = path.join(__dirname, 'angles-launcher.cjs');
      ctl = await I.startPaneApp(w, 'ctl', { script: launcher, args: [ANGLES, path.join(tmp, 'angles-ctl')] });
      foc = await I.startPaneApp(w, 'foc', { script: launcher, args: [ANGLES, path.join(tmp, 'angles-foc')] });
      out.startup = { started: true, controlPort: ctl.port, focusPort: foc.port };
    } catch (e) { out.startup = { started: false, error: String(e && e.message).slice(0, 400) }; }
    if (out.startup.started) {
      const ps = (pid, what) => { try { return execFileSync('ps', ['-o', what, '-p', String(pid)], { encoding: 'utf8' }).split('\n')[0].trim(); } catch { return null; } };
      const cwdOf = pid => { try { return (execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find(l => l.startsWith('n')) || '').slice(1); } catch { return null; } };
      out.process = { pid: foc.pid, command: ps(foc.pid, 'command='), cwd: cwdOf(foc.pid), listening: execFileSync('lsof', ['-a', '-p', String(foc.pid), '-iTCP', '-sTCP:LISTEN', '-nP'], { encoding: 'utf8' }).split('\n').slice(1).filter(Boolean).map(l => l.split(/\s+/).slice(-2).join(' ')) };
      const http = require('http');
      const head = p => new Promise(res => http.get({ host: '127.0.0.1', port: foc.port, path: p }, r => { let b = ''; r.on('data', d => { b += d; if (p === '/events' && b.length > 20) r.destroy(); }); r.on('close', () => res({ status: r.statusCode, type: r.headers['content-type'], title: (/<title>([^<]*)/.exec(b) || [])[1] || null, body: p === '/api/history' ? b.slice(0, 80) : undefined })); r.on('end', () => res({ status: r.statusCode, type: r.headers['content-type'], title: (/<title>([^<]*)/.exec(b) || [])[1] || null })); }).on('error', e => res({ error: e.message })));
      out.http = { '/': await head('/'), '/api/history': await head('/api/history'), '/events': await head('/events'), '/ads': await head('/ads') };
      await w.startHelper();
      const cat = await I.catalogOf(w, await w.token(), 'foc');
      out.registry = cat.outputs.filter(o => o.kind === 'web').map(o => ({ title: o.title, availability: o.availability && o.availability.state, owner: o.owner }));
      const stored = Object.values(w.env.state().outputs).filter(o => o.locator && o.locator.type === 'runtime' && o.locator.port === foc.port).map(o => ({ address: o.locator.address, port: o.locator.port, resource: o.locator.resource }));
      out.runtimeLocator = stored;
      const n = await I.openNormalTab(ctl.url);
      out.normal = await A.exercise({ kind: 'normal', page: n.page, topPage: n.page, root: n.page, ctx: n.ctx });
      const f = await I.openFocus(w, 'foc');
      out.frame = await I.frameState(f.page);
      out.focus = await A.exercise({ kind: 'focus', page: f.page, topPage: f.page, root: f.root, ctx: f.ctx });
    }
    out.after = gitState(ANGLES);
    await L.cleanupAll();
    return out;
  });
}

(async () => {
  const suite = arg('suite'); const outFile = arg('out');
  if (!suite || !outFile) throw new Error('usage: run-suite.cjs --suite <name> --out <file> [--label x]');
  const isolation = () => withTmp(async tmp => ({ checks: { ...(await Iso.run(tmp)), ...Iso.grantsUnit() }, files: Object.fromEntries(PRODUCTION_FILES.map(f => [f, sha(path.join(I.ROOT, f))])) }));
  const embed = () => withTmp(tmp => Embed.run(tmp));
  const fns = { capabilities, angles, isolation, embed };
  if (!fns[suite]) throw new Error(`unknown suite ${suite}`);
  const stop = async () => { await L.cleanupAll(); process.exit(75); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop); process.once('SIGHUP', stop);
  const t0 = Date.now();
  const result = await fns[suite]();
  fs.writeFileSync(outFile, JSON.stringify({ suite, label: arg('label', 'unlabelled'), root: I.ROOT, tookMs: Date.now() - t0, result }, null, 2));
  process.stdout.write(`suite ${suite} (${arg('label', '')}) done in ${Date.now() - t0} ms -> ${outFile}\n`);
})().then(() => setTimeout(() => process.exit(0), 200).unref()).catch(async e => { process.stderr.write(`suite failed: ${e && e.stack}\n`); await L.cleanupAll().catch(() => {}); process.exit(2); });
