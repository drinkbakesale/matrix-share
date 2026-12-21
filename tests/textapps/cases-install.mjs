// System cases for installing on the tablet and setting up the Mac.
import path from 'node:path';
import fs from 'node:fs';
import { makeChatDb, T0 } from './fixtures.mjs';

// A sandbox tablet: a folder that stands in for its filesystem, stand-in ssh/scp binaries (the ones the
// existing RM2 tests use), stand-in dependency archives, and cp/mv wrappers that can be told to fail.
export function sandbox(L, { version = '3.28.0.162' } = {}) {
  const top = L.tmp('tablet');
  const root = path.join(top, 'root');
  const w = (rel, text, mode) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, mode ? { mode } : undefined); };
  w('sys/devices/soc0/machine', 'reMarkable 2.0\n');
  w('etc/os-release', `IMG_VERSION="${version}"\n`);
  w('home/root/.local/share/remarkable/xochitl/doc-1.pdf', 'USER DOCUMENT ONE');
  w('home/root/notes.txt', 'unrelated');
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  const deps = path.join(top, 'deps'); const src = path.join(top, 'src');
  const s = (rel, text, mode = 0o644) => { const f = path.join(src, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, { mode }); };
  s('xovi/xovi.so', 'XOVI-LOADER');
  s('xovi/extensions.d/qt-resource-rebuilder.so', 'QRR');
  s('xovi/inactive-extensions/webserver-remote.so', 'MUST NOT BE INSTALLED');
  s('xovi/rebuild_hashtable', '#!/bin/sh\nexit 0\n', 0o755);
  s('xovi/start', '#!/bin/sh\nmkdir -p "${RM2_ROOT}/var"\necho started >> "${RM2_ROOT}/var/xovi-state"\n', 0o755);
  s('xovi/stock', '#!/bin/sh\nmkdir -p "${RM2_ROOT}/var"\necho stock >> "${RM2_ROOT}/var/xovi-state"\n', 0o755);
  s('xovi/services/xochitl.service/qt-resource-rebuilder.conf', 'CONF');
  fs.symlinkSync('/home/root/xovi/extensions.d', path.join(src, 'xovi/services/xochitl.service/extensions.d'));
  fs.symlinkSync('/home/root/xovi/exthome', path.join(src, 'xovi/services/xochitl.service/exthome'));
  s('appload.so', 'APPLOAD-EXTENSION');
  fs.mkdirSync(deps);
  L.spawnSync('tar', ['czf', path.join(deps, 'xovi-arm32.tar.gz'), '-C', src, 'xovi']);
  L.spawnSync('tar', ['czf', path.join(deps, 'appload-arm32.tar.gz'), '-C', src, 'appload.so']);
  const manifest = path.join(top, 'deps.json');
  const sha = (f) => L.sha256(fs.readFileSync(f));
  fs.writeFileSync(manifest, JSON.stringify({ artifacts: [{ id: 'xovi-bundle', file: 'xovi-arm32.tar.gz', sha256: sha(path.join(deps, 'xovi-arm32.tar.gz')) }, { id: 'appload', file: 'appload-arm32.tar.gz', sha256: sha(path.join(deps, 'appload-arm32.tar.gz')) }] }));
  const home = path.join(top, 'machome');
  const doubles = path.join(top, 'doubles'); fs.mkdirSync(doubles);
  for (const f of ['fake-ssh', 'fake-scp']) { fs.copyFileSync(path.join(L.candidate, 'tests/rm2', f), path.join(doubles, f)); fs.chmodSync(path.join(doubles, f), 0o755); }
  const bin = path.join(top, 'bin'); fs.mkdirSync(bin);
  // The tablet's cp and mv. FAIL_CP / FAIL_MV name a destination: writing or swapping in that file fails
  // (a full disk, a failed rename). Putting a backup back is never made to fail.
  fs.writeFileSync(path.join(bin, 'cp'), '#!/bin/sh\nfor last; do :; done\nif [ -n "${FAIL_CP:-}" ]; then case "$last" in *"$FAIL_CP".matrix-new) echo "cp: write error: No space left on device" >&2; exit 1 ;; esac; fi\nexec /bin/cp "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'mv'), '#!/bin/sh\nfor last; do :; done\nif [ -n "${FAIL_MV:-}" ] && [ "$1" != "-f" ]; then case "$1|$last" in *.matrix-new"|"*"$FAIL_MV") echo "mv: rename failed: Input/output error" >&2; exit 1 ;; esac; fi\nexec /bin/mv "$@"\n', { mode: 0o755 });
  const env = { ...process.env, MATRIX_HOME: home, RM2_SSH: path.join(doubles, 'fake-ssh'), RM2_SCP: path.join(doubles, 'fake-scp'), FAKE_DEVICE_ROOT: root, FAKE_DEVICE_BIN: bin, RM2_DEPS_MANIFEST: manifest, MATRIX_RM2_DEPS: deps };
  const outputs = [];
  const install = (cmd, extra = [], more = {}) => {
    const r = L.spawnSync(process.execPath, [path.join(L.candidate, 'scripts', 'rm2-install'), cmd, '--host', 'tablet.sandbox', '--binary', L.hostBin(), '--report-dir', L.tmp('report'), ...(cmd === 'install' ? ['--url', 'https://192.168.1.63:7779'] : []), ...extra], { encoding: 'utf8', env: { ...env, ...more } });
    outputs.push(r.stdout + r.stderr);
    return r;
  };
  // Everything on the tablet outside /tmp: contents, link targets and modes.
  const tree = () => {
    const out = {};
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); const rel = path.relative(root, p); if (rel === 'tmp' || rel === 'var') continue; const st = fs.lstatSync(p); if (e.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(p)}`; else if (e.isDirectory()) { out[`${rel}/`] = `dir:${(st.mode & 0o777).toString(8)}`; walk(p); } else out[rel] = `${(st.mode & 0o777).toString(8)}:${sha(p)}`; } };
    walk(root);
    return out;
  };
  const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  const stages = () => fs.readdirSync(path.join(root, 'tmp')).filter((n) => /^matrix-rm2\./.test(n));
  const tokens = () => L.require(path.join(L.candidate, 'server/lib/eink/auth')).createAuth({ store: L.require(path.join(L.candidate, 'server/lib/eink/store')).createStore({ dir: path.join(home, 'eink') }) });
  return { top, root, deps, home, env, install, tree, diff, read, exists, stages, tokens, outputs, w, manifest };
}

const APP = 'home/root/xovi/exthome/appload';
const CFG = (id) => `home/root/.config/${id}/config.json`;

export async function install_update_rollback(L, t) {
  const { assert } = L;
  const sb = sandbox(L);
  const pristine = sb.tree();
  // The starting point: Matrix alone is installed and in use; another app and the user's documents are there.
  let r = sb.install('install', ['--apps', 'matrix']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual([sb.exists(`${APP}/matrix-rm2/matrix-rm2`), sb.exists(`${APP}/matrix-messages`), sb.exists(`${APP}/matrix-web`)], [true, false, false]);
  sb.w('home/root/.local/share/matrix-rm2/firstrun-ok-3.28.0.162-1.0.0', 'ok');
  sb.w(`${APP}/other-app/external.manifest.json`, '{"name":"Other"}');
  sb.w('home/root/.config/other-app/settings', 'foreign settings');
  const matrixToken = JSON.parse(sb.read(CFG('matrix-rm2'))).token;
  const T1 = sb.tree();
  const launchable = () => { const v = L.spawnSync(path.join(sb.root, APP, 'matrix-rm2/matrix-rm2'), ['version'], { encoding: 'utf8' }); assert.match(v.stdout, /^matrix-rm2 1\.0\.0 /, 'the installed Matrix client still runs'); };
  // Adding Messages and Web fails in five different ways; each time the tablet is exactly as it was.
  const faults = [
    ['transfer fails', { FAKE_SCP_MODE: 'fail' }, /transfer failed/],
    ['transfer is cut off (checksum)', { FAKE_SCP_MODE: 'truncate' }, /remote step failed|checksum|transfer/i],
    ['disk full while writing the first new app file', { FAIL_CP: 'matrix-messages/external.manifest.json' }, /cannot write .*matrix-messages/],
    ['rename fails at the first commit', { FAIL_MV: 'extensions.d/appload.so' }, /rolled back; the tablet is as it was before/],
    ['rename fails at the first app commit', { FAIL_MV: 'appload/matrix-rm2/matrix-rm2' }, /cannot place .*matrix-rm2\/matrix-rm2/],
    ['rename fails at the final commit', { FAIL_MV: '.config/matrix-web/config.json' }, /cannot place .*matrix-web\/config\.json/],
  ];
  for (const [name, env, why] of faults) {
    r = sb.install('install', [], env);
    assert.notEqual(r.status, 0, `${name}: the install must fail`);
    assert.match(r.stderr, why, `${name}: ${r.stderr.slice(-300)}`);
    assert.deepEqual(sb.diff(sb.tree(), T1), [], `${name}: Matrix, its configuration and token, the other app and the documents are byte-identical`);
    assert.deepEqual(sb.stages(), [], `${name}: the staging directory was removed`);
    launchable();
    const live = sb.tokens().list().filter((x) => !x.revoked);
    assert.equal(live.length, 1, `${name}: the token issued for the failed run was revoked; the working one was not`);
  }
  assert.equal(JSON.parse(sb.read(CFG('matrix-rm2'))).token, matrixToken);
  // The install succeeds: three entries, each with its own launcher, configuration and private folders.
  r = sb.install('install');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /device: installed: matrix-rm2 matrix-messages matrix-web/);
  const names = ['matrix-rm2', 'matrix-messages', 'matrix-web'].map((id) => JSON.parse(sb.read(`${APP}/${id}/external.manifest.json`)).name);
  assert.deepEqual(names, ['Matrix', 'Messages', 'Web']);
  for (const id of ['matrix-messages', 'matrix-web']) {
    assert.equal(sb.read(`${APP}/${id}/launch.sh`), fs.readFileSync(path.join(L.candidate, 'rm2/app/textapp-launch.sh'), 'utf8'));
    assert.equal(fs.statSync(path.join(sb.root, APP, id, 'launch.sh')).mode & 0o111, 0o111);
    assert.ok(!sb.exists(`${APP}/${id}/matrix-rm2`), 'the added apps use the one installed client');
  }
  const cfgs = ['matrix-rm2', 'matrix-messages', 'matrix-web'].map((id) => JSON.parse(sb.read(CFG(id))));
  assert.equal(new Set(cfgs.map((c) => c.token)).size, 1, 'one pairing for the one tablet');
  assert.notEqual(cfgs[0].token, matrixToken, 'a new install pairs anew');
  for (const id of ['matrix-rm2', 'matrix-messages', 'matrix-web']) { assert.equal(fs.statSync(path.join(sb.root, CFG(id))).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(path.join(sb.root, CFG(id)))).mode & 0o777, 0o700); }
  assert.equal(fs.readlinkSync(path.join(sb.root, 'home/root/xovi/services/xochitl.service/extensions.d')), '/home/root/xovi/extensions.d');
  assert.ok(sb.exists(`${APP}/other-app/external.manifest.json`) && sb.read('home/root/.config/other-app/settings') === 'foreign settings');
  assert.deepEqual(Object.keys(sb.tree()).filter((k) => /(^|\/)\._|\.matrix-(new|old)$/.test(k)), [], 'no leftovers');
  // The apps are in use: a draft exists. An update then fails at its last step: everything is as before the update.
  sb.w('home/root/.local/share/matrix-messages/drafts.json', '{"chat-A":"a draft that must survive"}', 0o600);
  const T2 = sb.tree();
  r = sb.install('install', [], { FAIL_MV: '.config/matrix-web/config.json' });
  assert.notEqual(r.status, 0);
  assert.deepEqual(sb.diff(sb.tree(), T2), [], 'a failed update leaves Matrix, Messages and Web, their configuration, token and drafts byte-identical');
  r = sb.install('install', [], { FAIL_MV: 'appload/matrix-messages/launch.sh' });
  assert.notEqual(r.status, 0); assert.deepEqual(sb.diff(sb.tree(), T2), []);
  launchable();
  // A run that was cut off mid-commit (its journal is still there) is undone by the next install before it starts.
  const st = path.join(sb.root, 'home/root/.local/share/matrix-rm2');
  const victim = `/${APP}/matrix-web/launch.sh`;
  fs.renameSync(path.join(sb.root, victim), path.join(sb.root, `${victim}.matrix-old`)); fs.writeFileSync(path.join(sb.root, victim), 'HALF WRITTEN');
  fs.writeFileSync(path.join(st, 'install-journal.txt'), `restore\t${victim}\n`);
  r = sb.install('install');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /an earlier install did not finish; undoing it first/);
  // A successful update: consistent files, the draft kept.
  const after = sb.tree();
  assert.deepEqual(sb.diff(after, T2).filter((k) => !/config\.json$/.test(k)), [], 'an update changes only the configuration (the new pairing)');
  assert.equal(sb.read('home/root/.local/share/matrix-messages/drafts.json'), '{"chat-A":"a draft that must survive"}');
  assert.equal(L.sha256(fs.readFileSync(path.join(sb.root, APP, 'matrix-rm2/matrix-rm2'))), L.sha256(fs.readFileSync(L.hostBin())));
  // Removing one app removes that app only.
  assert.equal(sb.install('remove-app', ['--app', 'matrix']).status, 2);
  assert.equal(sb.install('remove-app', ['--app', 'nope']).status, 2);
  const beforeRemove = sb.tree();
  r = sb.install('remove-app', ['--app', 'web']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /removed matrix-web; Matrix and the other apps were not changed/);
  const gone = sb.diff(sb.tree(), beforeRemove);
  assert.ok(gone.length > 0 && gone.every((k) => /matrix-web|owned\.txt$/.test(k)), `only Web's files changed: ${gone.join(', ')}`);
  assert.deepEqual([sb.exists(`${APP}/matrix-web`), sb.exists('home/root/.config/matrix-web'), sb.exists(`${APP}/matrix-messages/launch.sh`), sb.exists('home/root/xovi/extensions.d/appload.so')], [false, false, true, true]);
  launchable();
  r = sb.install('remove-app', ['--app', 'messages']);
  assert.equal(r.status, 0); assert.ok(!sb.exists('home/root/.local/share/matrix-messages'), 'its drafts go with it');
  // Stock, then everything removed: the tablet is as it was at the very start, plus what was never ours.
  assert.equal(sb.install('activate').status, 0); r = sb.install('stock'); assert.equal(r.status, 0); assert.match(r.stdout, /stock interface restored/);
  r = sb.install('uninstall'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sb.diff(sb.tree(), pristine), [`${APP}/other-app/`, `${APP}/other-app/external.manifest.json`, 'home/root/.config/', 'home/root/.config/other-app/', 'home/root/.config/other-app/settings', 'home/root/xovi/', 'home/root/xovi/exthome/', `${APP}/`].sort(), 'only the foreign app and its folders remain beyond the original tablet');
  // Refusals before anything is changed.
  const old = sandbox(L, { version: '3.31.0.9' }); const oldTree = old.tree();
  r = old.install('install'); assert.notEqual(r.status, 0); assert.match(r.stderr, /NOT SUPPORTED/); assert.deepEqual(old.diff(old.tree(), oldTree), []);
  const hk = sandbox(L); r = hk.install('install', [], { FAKE_SSH_HOSTKEY_FAIL: '1' }); assert.notEqual(r.status, 0); assert.match(r.stderr, /host key is not trusted/);
  const dep = sandbox(L); fs.appendFileSync(path.join(dep.deps, 'xovi-arm32.tar.gz'), 'x'); r = dep.install('install'); assert.equal(r.status, 1); assert.match(r.stderr, /checksum mismatch for xovi-arm32\.tar\.gz.*Refusing to install/s);
  // No secret ever printed.
  const secrets = [matrixToken, ...cfgs.map((c) => c.token)];
  const all = [sb, old, hk, dep].flatMap((x) => x.outputs).join('\n');
  assert.ok(secrets.every((s) => !all.includes(s)) && !/mx_device_[A-Za-z0-9_-]{20,}/.test(all), 'no token in any installer output');
  t.note(`Matrix installed first; ${faults.length} injected failures adding Messages/Web (transfer, checksum, disk full, rename at first/first-app/final commit) each left the tablet byte-identical with staging removed and the new token revoked; install → 3 entries (Matrix, Messages, Web), one pairing, configs 0600 in 0700 folders; 2 failed updates left all three apps, tokens and a draft byte-identical; a cut-off run was undone by the next install; update changed only configuration; remove-app web/messages removed only that app; stock and uninstall returned the tablet to its original files; unsupported firmware, untrusted host key and a bad dependency hash refused; no token printed`);
}

export async function build_and_setup(L, t) {
  const { assert } = L;
  // Reproducible builds from the candidate.
  const b = (target, env) => { const dir = L.tmp('build'); const r = L.spawnSync(path.join(L.candidate, 'scripts/rm2-build'), [target], { encoding: 'utf8', env: { ...process.env, ...env, RM2_BUILD_DIR: dir } }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim().split('\n').pop(); };
  const shas = {};
  for (const [name, target, env] of [['host', 'host', {}], ['arm', 'arm', {}], ['gateway', 'gateway', { GOOS: 'linux', GOARCH: 'amd64' }]]) {
    const one = L.sha256(fs.readFileSync(b(target, env))); const two = L.sha256(fs.readFileSync(b(target, env)));
    assert.equal(one, two, `${name} build is reproducible`); shas[name] = one.slice(0, 16);
  }
  const head = fs.readFileSync(b('arm', {})).subarray(0, 20);
  assert.deepEqual([head[4], head[5], head.readUInt16LE(18)], [1, 1, 0x28], 'the tablet client is a 32-bit little-endian ARM program');
  // New runtime dependencies are locked; the Go client has none.
  const pkg = JSON.parse(fs.readFileSync(path.join(L.candidate, 'package.json'), 'utf8')); const lock = JSON.parse(fs.readFileSync(path.join(L.candidate, 'package-lock.json'), 'utf8'));
  assert.ok(pkg.dependencies.parse5 && lock.packages['node_modules/parse5'].integrity && lock.packages['node_modules/parse5'].version, 'the HTML parser is declared and locked');
  assert.ok(!/^require/m.test(fs.readFileSync(path.join(L.candidate, 'rm2/go.mod'), 'utf8')), 'the Go module has no dependencies');
  // The setup command.
  const home = L.tmp('machome');
  const run = (script, args, env = {}) => L.spawnSync(process.execPath, [path.join(L.candidate, 'scripts', script), ...args], { encoding: 'utf8', env: { ...process.env, MATRIX_HOME: home, ...env } });
  // Asynchronous: the stand-in Matrix runs in this process and must be free to answer while the script runs.
  const runAsync = (script, args, env = {}, nodeArgs = []) => new Promise((resolve) => { const c = L.spawn(process.execPath, [...nodeArgs, path.join(L.candidate, 'scripts', script), ...args], { env: { ...process.env, MATRIX_HOME: home, ...env } }); let stdout = ''; let stderr = ''; c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; }); c.on('close', (status) => resolve({ status, stdout, stderr })); });
  assert.equal(run('textapps-setup', ['status']).status, 3);
  let r = run('textapps-setup', ['bogus']); assert.equal(r.status, 2); assert.match(r.stderr, /usage: textapps-setup <enable/);
  r = run('textapps-setup', ['enable', '--db', 'relative/path']); assert.equal(r.status, 2); assert.match(r.stderr, /absolute path/);
  r = run('textapps-setup', ['enable', '--no-web']); assert.equal(r.status, 0); assert.match(r.stdout, /Messages: on {4}Web: off/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'textapps/config.json'), 'utf8')), { messages: { enabled: true }, web: { enabled: false } });
  assert.equal(fs.statSync(path.join(home, 'textapps/config.json')).mode & 0o777, 0o600);
  r = run('textapps-setup', ['disable']); assert.equal(r.status, 0); assert.match(run('textapps-setup', ['status']).stdout, /Messages: off/);

  // Preflight against stand-ins: a generated database, a recording stand-in for osascript, a local Matrix.
  const db = makeChatDb(L); db.handle(1, '+15550001'); db.chat(1, 'iMessage;-;+15550001', { handles: [1] }); db.msg(1, { text: 'hi', handle: 1, date: T0 });
  const helpers = L.tmp('helpers'); const log = path.join(helpers, 'runs.log');
  const helper = (name, body) => { const f = path.join(helpers, name); fs.writeFileSync(f, `#!/bin/sh\necho "$@" >> "${log}"\n${body}\n`, { mode: 0o755 }); return f; };
  const good = helper('osascript-ok', 'n=$(($# - 1)); echo "ADDRESSABLE $n OF $n"');
  const denied = helper('osascript-denied', 'echo "execution error: MATRIX-NOT-ALLOWED (9003)" >&2; exit 1');
  const { createMacMessages } = L.require(path.join(L.candidate, 'server/lib/textapps/messages-mac'));
  const webOff = null;
  const withMac = async (messages, fn, opts = {}) => { const mac = await L.startMac({ providers: { messages, web: webOff }, ...opts }); fs.writeFileSync(path.join(mac.home, 'eink', 'hook-token'), `${mac.token('hook')}\n`, { mode: 0o600 }); try { return await fn(mac); } finally { await mac.stop(); } };
  const pre = async (mac, osa = good) => { const p = await runAsync('textapps-preflight', ['--json', '--matrix-url', `http://127.0.0.1:${mac.port}`, '--db', db.file, '--osascript', osa], { MATRIX_HOME: mac.home }); let j = null; try { j = JSON.parse(p.stdout); } catch { /* reported by the assertion */ } return { status: p.status, json: j, text: p.stdout + p.stderr }; };
  const failed = (o) => o.json.checks.filter((c) => !c.ok && c.required).map((c) => c.code);
  const seen = {};
  // All good.
  await withMac(createMacMessages({ dbPath: db.file, osascript: good }), async (mac) => {
    const o = await pre(mac); assert.equal(o.status, 0, o.text); assert.deepEqual(failed(o), []);
    assert.ok(o.json.checks.some((c) => /Matrix service: permission to control Messages/.test(c.name) && /can address 1 of the 1/.test(c.detail)));
    const human = await runAsync('textapps-preflight', ['--matrix-url', `http://127.0.0.1:${mac.port}`, '--db', db.file, '--osascript', good], { MATRIX_HOME: mac.home });
    assert.equal(human.status, 0); assert.match(human.stdout, /\[PASS\] Matrix service: Messages database: readable \(1 conversations\)/); assert.match(human.stdout, /All required checks passed\. Nothing was sent\./);
    seen.ok = 'exit 0';
    // Missing helper.
    const mh = await pre(mac, path.join(helpers, 'not-there')); assert.equal(mh.status, 1); assert.deepEqual(failed(mh), ['helper_missing']); seen.helper = failed(mh)[0];
    // Wrong MATRIX_HOME (no hook token there).
    const wrong = await runAsync('textapps-preflight', ['--json', '--matrix-url', `http://127.0.0.1:${mac.port}`, '--db', db.file, '--osascript', good], { MATRIX_HOME: L.tmp('elsewhere') });
    assert.equal(wrong.status, 1); assert.match(wrong.stdout, /"code": "endpoint_unreachable"/); assert.match(wrong.stdout, /MATRIX_HOME=<that folder>/);
  });
  // Automation permission denied to the service.
  await withMac(createMacMessages({ dbPath: db.file, osascript: denied }), async (mac) => { const o = await pre(mac); assert.equal(o.status, 1); assert.deepEqual(failed(o), ['messages_automation_denied']); assert.match(o.text, /Privacy & Security → Automation/); seen.automation = failed(o)[0]; });
  // Database permission denied to the service.
  const dir = L.tmp('dbs'); fs.copyFileSync(db.file, path.join(dir, 'deny.db')); fs.chmodSync(path.join(dir, 'deny.db'), 0);
  await withMac(createMacMessages({ dbPath: path.join(dir, 'deny.db'), osascript: good }), async (mac) => { const o = await pre(mac); assert.equal(o.status, 1); assert.ok(failed(o).includes('messages_permission')); assert.match(o.text, /Full Disk Access → add and turn on: .*node/); seen.database = 'messages_permission'; });
  // Schema mismatch.
  const { DatabaseSync } = L.require('node:sqlite'); const od = new DatabaseSync(path.join(dir, 'old.db')); od.exec('CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT)'); od.close();
  await withMac(createMacMessages({ dbPath: path.join(dir, 'old.db'), osascript: good }), async (mac) => { const o = await pre(mac); assert.equal(o.status, 1); assert.ok(failed(o).includes('messages_schema_unsupported')); seen.schema = 'messages_schema_unsupported'; });
  // Matrix not answering.
  { const port = await L.freePort(); fs.mkdirSync(path.join(home, 'eink'), { recursive: true }); fs.writeFileSync(path.join(home, 'eink', 'hook-token'), 'mx_hook_placeholder-placeholder-0000000000\n'); const p = run('textapps-preflight', ['--json', '--matrix-url', `http://127.0.0.1:${port}`, '--db', db.file, '--osascript', good]); assert.equal(p.status, 1); assert.match(p.stdout, /"code": "endpoint_unreachable"/); assert.match(p.stdout, /Start or restart Matrix/); seen.endpoint = 'endpoint_unreachable'; }
  // Not configured.
  { const mac = await L.startMac({ configured: false }); fs.writeFileSync(path.join(mac.home, 'eink', 'hook-token'), `${mac.token('hook')}\n`); const o = await pre(mac); assert.equal(o.status, 1); assert.deepEqual(failed(o), ['not_configured']); assert.match(o.text, /textapps-setup enable/); seen.configured = 'not_configured'; await mac.stop(); }
  // Runtime without SQLite.
  { const p = L.spawnSync(process.execPath, ['--no-experimental-sqlite', path.join(L.candidate, 'scripts/textapps-preflight'), '--json', '--local-only', '--db', db.file, '--osascript', good], { encoding: 'utf8', env: { ...process.env, MATRIX_HOME: home } }); assert.equal(p.status, 1, p.stderr.slice(0, 300)); assert.match(p.stdout, /"code": "runtime_missing"/); assert.match(p.stdout, /Node 22\.13 or newer/); seen.runtime = 'runtime_missing'; }
  // Nothing was ever sent, and only the probe script was ever run by a health check.
  const runs = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(runs.length >= 4 && runs.every((l) => /probe-messages\.applescript/.test(l) && !/send-message/.test(l)), 'health checks run the probe only');
  assert.ok(!runs.join('\n').includes(' hi'), 'no message text is passed to a helper');
  // No platform-incompatible fallback.
  const lin = createMacMessages({ dbPath: db.file, platform: 'linux', osascript: good });
  await assert.rejects(() => lin.conversations({}), (e) => e.code === 'unsupported_platform'); await assert.rejects(() => lin.send({ conversation_id: 'iMessage;-;+15550001', text: 'x' }), (e) => e.code === 'unsupported_platform' && e.definite === true);
  // The guide's commands exist and take the options it shows; its gateway list is the gateway's list.
  const doc = fs.readFileSync(path.join(L.candidate, 'docs/TEXT_APPS.md'), 'utf8');
  const used = {};
  for (const line of doc.split('\n')) { for (const m of line.matchAll(/scripts\/([a-z0-9-]+)((?: +(?:--?[a-z-]+|<[^>]+>|\[[^\]]*\]|[a-z.0-9:/|,=_-]+))*)/g)) { (used[m[1]] ||= new Set()); for (const f of m[2].matchAll(/--[a-z][a-z-]+/g)) used[m[1]].add(f[0]); } }
  for (const [script, flags] of Object.entries(used)) {
    const file = path.join(L.candidate, 'scripts', script);
    assert.ok(fs.existsSync(file) && (fs.statSync(file).mode & 0o111), `scripts/${script} exists and is executable`);
    const srcText = fs.readFileSync(file, 'utf8');
    for (const f of flags) assert.ok(srcText.includes(`'${f.slice(2)}'`) || srcText.includes(`--${f.slice(2)}`), `scripts/${script} takes ${f}`);
  }
  for (const s of ['textapps-setup', 'textapps-preflight', 'rm2-install', 'rm2-build', 'rm2-preflight']) assert.ok(used[s], `the guide documents scripts/${s}`);
  const gw = fs.readFileSync(path.join(L.candidate, 'rm2/cmd/matrix-rm2/gateway.go'), 'utf8');
  const allowed = [...gw.matchAll(/"((?:GET|POST) \/api\/eink\/v1\/[a-z/-]+)":/g)].map((m) => m[1]).sort();
  const documented = [...doc.matchAll(/(GET|POST) +(\/api\/eink\/v1\/[a-z/-]+)/g)].map((m) => `${m[1]} ${m[2]}`).filter((x) => !x.endsWith('/apps/health')).sort();
  assert.equal(allowed.length, 15); assert.deepEqual([...new Set(documented)], allowed, 'the documented allow-list is exactly the gateway\'s');
  for (const must of ['Full Disk Access', 'Automation', 'launchd', '--token-sha256', 'remove-app', 'uninstall', 'Hardware checklist', 'Roll back', 'never printed']) assert.ok(doc.includes(must), `the guide covers "${must}"`);
  L.save('setup-report.json', { builds: shas, preflight_codes: seen, helper_runs: runs.length, documented_scripts: Object.fromEntries(Object.entries(used).map(([k, v]) => [k, [...v]])), gateway_allow_list: allowed });
  t.note(`host, ARM and linux/amd64 gateway builds reproducible (${JSON.stringify(shas)}); ARM client is ELF32 LE ARM; parse5 declared and locked, Go module has no dependencies; textapps-setup status/enable/disable/usage exit codes; preflight distinguishes ${Object.entries(seen).map(([k, v]) => `${k}=${v}`).join(', ')}; ${runs.length} helper runs, all the probe script, none a send; Linux → unsupported_platform, no fallback; ${Object.keys(used).length} documented scripts exist with their documented options; documented gateway allow-list equals the code's 15 GET/POST routes`);
}
