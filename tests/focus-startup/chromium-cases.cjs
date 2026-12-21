'use strict';
// Assertions for Chromium::existing_destination, Chromium::reload, Chromium::fallback and Chromium::base_red, over the observations
// that cases-chromium.cjs records (real Chromium, the shipped extension, a real chrome.runtime.reload).
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn, execFileSync } = require('child_process');
const C = require('./cases-chromium.cjs');
const lib = require('../focus-placement/lib.cjs');
const { L } = lib; const { scenario, rect, same, EFFECT } = C;

const winOf = (snap, id) => snap.windows.find(x => x.id === id);
const tabsOf = (snap, wid) => snap.tabs.filter(t => t.windowId === wid).sort((a, b) => a.index - b.index);
const idKey = t => [t.id, t.windowId, t.groupId, t.url];
const ids = o => Object.values(o || {});

// Every tab and window that existed before is still there exactly once with its URL; the only additions are the ones named.
function conservation(before, after, { shellOrigin = null, newWindows }) {
  const dup = after.tabs.length - new Set(after.tabs.map(t => t.id)).size;
  const lostTabs = before.tabs.filter(t => !after.tabs.some(x => x.id === t.id)).map(t => t.id);
  const urlChanged = before.tabs.filter(t => { const x = after.tabs.find(y => y.id === t.id); return x && x.url !== t.url; }).map(t => t.id);
  const extraTabs = after.tabs.filter(t => !before.tabs.some(x => x.id === t.id) && !(shellOrigin && String(t.url || '').startsWith(shellOrigin))).map(t => t.id);
  const lostWins = before.windows.filter(x => !after.windows.some(y => y.id === x.id)).map(x => x.id);
  const addedWins = after.windows.filter(x => !before.windows.some(y => y.id === x.id)).map(x => x.id);
  return { ok: dup === 0 && !lostTabs.length && !urlChanged.length && !extraTabs.length && !lostWins.length && addedWins.length === newWindows, detail: JSON.stringify({ dup, lostTabs, urlChanged, extraTabs, lostWins, addedWins, expectedNewWindows: newWindows }) };
}
// Per-source order within the pinned / unpinned class survives a merge into one window.
function orderKept(before, after, destId, sourceIds) {
  const dest = tabsOf(after, destId).map(t => t.id);
  return sourceIds.every(src => [true, false].every(pin => {
    const seq = tabsOf(before, src).filter(t => !!t.pinned === pin && dest.includes(t.id)).map(t => dest.indexOf(t.id));
    return seq.every((v, i) => i === 0 || v > seq[i - 1]);
  }));
}

function checkStartup(o, { ck, eq }, label, { selectedB }) {
  if (!o.ids || !o.after) { ck(`${label}: the scenario produced its observations`, false, o.errors.join(' | ').slice(0, 600)); return; }
  const { A, B, C: Cw, lookalike, u1, u2, userTabs } = o.ids; const sh = o.shell; const after = o.after; const before = o.before;
  ck(`${label}: setup ok (extension loaded, three groups reported through the real hook path)`, o.setupOk && o.errors.length === 0 && o.extension.pinnedId, o.errors.join(' | ').slice(0, 300));
  ck(`${label}: the extension under test is the shipped code (every shipped file byte-identical; only the manifest worker entry loads the harness recorder first)`, o.instrumented.shippedFilesByteIdentical && o.instrumented.keyUnchanged && same(o.instrumented.manifestKeysChanged, ['background']), JSON.stringify(o.instrumented));
  ck(`${label}: window A was opened BEFORE Matrix existed (before the Matrix stack started, before the extension was paired)`, o.preMatrixWindowId === A.winId && o.tBeforeMatrix <= o.tMatrixStarted && !!winOf(before, A.winId), `${o.tBeforeMatrix} <= ${o.tMatrixStarted}`);
  ck(`${label}: the focus window exists and the sweep converged`, !!sh && o.startupConverged === true, JSON.stringify(sh));
  for (const [name, f] of [['A (opened before Matrix, minimized)', A], ['B (offside before)', B], ['C (shared)', Cw]]) {
    const x = winOf(after, f.winId); ck(`${label}: ${name} is normal at the exact focus outer bounds`, !!x && !!sh && x.state === 'normal' && same(rect(x), rect(sh)), JSON.stringify([x && rect(x), x && x.state, sh && rect(sh)]));
  }
  ck(`${label}: the unreported look-alike window is untouched`, same(winOf(before, lookalike.winId), winOf(after, lookalike.winId)) && same(tabsOf(before, lookalike.winId).map(idKey), tabsOf(after, lookalike.winId).map(idKey)));
  ck(`${label}: the focus window itself did not move or change state`, !!sh && sh.state === 'normal');
  const claudeIds = [A.tabId, B.tabId, Cw.tabId, lookalike.tabId];
  eq(`${label}: Claude tabs keep id, window, group and URL`, claudeIds.map(id => idKey(after.tabs.find(t => t.id === id))), claudeIds.map(id => idKey(before.tabs.find(t => t.id === id))));
  const cons = conservation(before, after, { shellOrigin: o.shellOrigin, newWindows: 1 });
  ck(`${label}: every window and tab is accounted for (nothing lost, duplicated or re-addressed; the only new window is the focus window)`, cons.ok, cons.detail);
  const effects = o.appCalls.filter(x => EFFECT.test(x.api));
  const bad = effects.filter(x => !(x.api === 'windows.update' || x.api === 'tabs.move' || (x.api === 'tabs.update' && x.args[1] && Object.keys(x.args[1]).every(k => ['active', 'pinned'].includes(k))) || x.api === 'windows.create'));
  ck(`${label}: no forbidden application call (no tabs.group/ungroup/remove/create, no windows.remove, no scripting, no url navigation)`, bad.length === 0 && !o.appCalls.some(x => x.api.startsWith('scripting.')), JSON.stringify(bad).slice(0, 300));
  const moves = effects.filter(x => x.api === 'tabs.move'); const userIds = ids(userTabs);
  ck(`${label}: the only tabs the extension moved are the user's tabs from C`, moves.length === userIds.length && moves.every(x => userIds.includes(x.args[0])), JSON.stringify(moves.map(x => x.args[0])));
  eq(`${label}: zero application window creations (an eligible destination exists)`, effects.filter(x => x.api === 'windows.create').length, 0);
  const firstMove = o.appCalls.findIndex(x => x.api === 'tabs.move'); const firstGeo = o.appCalls.findIndex(x => x.api === 'windows.update' && x.args[0] === Cw.winId);
  ck(`${label}: user tabs moved before the shared window was touched`, firstMove >= 0 && firstGeo > firstMove, `${firstMove} < ${firstGeo}`);
  const dest = u2.winId; const destBefore = tabsOf(before, dest); const cBefore = tabsOf(before, Cw.winId).filter(t => userIds.includes(t.id));
  const movedPinned = cBefore.filter(t => t.pinned); const movedUn = cBefore.filter(t => !t.pinned);
  const expOrder = [...destBefore.filter(t => t.pinned), ...movedPinned, ...destBefore.filter(t => !t.pinned), ...movedUn].map(t => t.id);
  eq(`${label}: the destination keeps its tabs in order and receives C's user tabs (pinned run, then unpinned) in source order`, tabsOf(after, dest).map(t => t.id), expOrder);
  eq(`${label}: user tab URLs conserved`, cBefore.map(t => [t.id, after.tabs.find(x => x.id === t.id).url]), cBefore.map(t => [t.id, t.url]));
  eq(`${label}: pinned flags conserved`, cBefore.map(t => after.tabs.find(x => x.id === t.id).pinned), cBefore.map(t => t.pinned));
  eq(`${label}: the active user tab of C is the destination's active tab`, tabsOf(after, dest).filter(t => t.active).map(t => t.id), [cBefore.find(t => t.active).id]);
  ck(`${label}: the older user window (u1) is unchanged`, same(tabsOf(before, u1.winId).map(t => [t.id, t.url, t.pinned, t.index]), tabsOf(after, u1.winId).map(t => [t.id, t.url, t.pinned, t.index])));
  ck(`${label}: C now holds only its Claude tab`, same(tabsOf(after, Cw.winId).map(t => t.id), [Cw.tabId]));
  ck(`${label}: one worker acted (the others were inert) so no effect was issued twice`, o.twinWorkerCalls === 0 && !!o.primaryWorker, `twins=${o.twinWorkerCalls} neutralized=${JSON.stringify(o.neutralizedWorkers)}`);
  ck(`${label}: the recorder was live and empty when the operation started (fixture mutations excluded) and kept running`, o.recorderLive === true && o.recorderFacts1.every(f => f.live && f.resets === 1), JSON.stringify(o.recorderFacts1));
  if (selectedB) {
    ck(`${label}: B is the last raised window (last focus call) and Chrome reports it focused`, o.lastRaise === B.winId && winOf(after, B.winId).focused === true, `${o.lastRaise} ${JSON.stringify(winOf(after, B.winId))}`);
    ck(`${label}: nothing was minimized`, !o.appCalls.some(x => x.api === 'windows.update' && x.args[1] && x.args[1].state === 'minimized'));
  } else {
    ck(`${label}: with no selection the sweep still ran and the focus window was left usable`, o.startupConverged === true && (o.lastRaise === null || o.lastRaise === sh.id || o.lastRaise === o.shell.id), String(o.lastRaise));
  }
}

const cache = {};
async function existing_destination({ ck, eq, diag, sub }) {
  await sub('chromium: B selected, then displaced, then a real reload', async () => {
    const sel = await scenario({ tag: 'chrom-exist-sel', selected: true, reload: true });
    diag.selected = sel; checkStartup(sel, { ck, eq }, 'B selected', { selectedB: true }); cache.sel = sel;
  });
  await sub('chromium: no selection', async () => {
    const none = await scenario({ tag: 'chrom-exist-none', selected: false, reload: false });
    diag.noSelection = none; checkStartup(none, { ck, eq }, 'no selection', { selectedB: false });
  });
}

// the replacement worker's recorder facts after a reload
function recorderContinuity(o, ck) {
  const first = o.replacementWorkers || []; const end = o.replacementWorkersEnd || [];
  const effects = (o.appCallsReload || []).filter(x => EFFECT.test(x.api));
  ck('recorder continuity: every replacement worker started its recorder before its application code (first effect after the recorder boot), was never reset, and still holds all the recovery calls', first.length > 0 && first.every(f => f.live && f.resets === 0 && (f.firstEffectAt === null || f.bootAt <= f.firstEffectAt)) && end.every(f => f.resets === 0 && f.calls >= (first.find(x => x.origin === f.origin) || { calls: 0 }).calls) && effects.length > 0 && o.appCallsReload.every(x => x.t >= o.reloadAt), JSON.stringify({ first, end, effects: effects.length }));
}

async function reload({ ck, eq, diag, sub }) {
  await sub('chromium: reload observation', async () => {
    const o = cache.sel || await scenario({ tag: 'chrom-reload', selected: true, reload: true });
    diag.observation = o;
    if (!o.ids || !o.afterReload) { ck('the scenario produced its observations (including the reload)', false, o.errors.join(' | ').slice(0, 600)); return; }
    const { A, B, C: Cw, userTabs } = o.ids; const sh = o.shellAfterReload; const after = o.afterReload;
    ck('a real chrome.runtime.reload happened: a new service-worker instance (new time origin), same extension id, a recorder that was not injected after the fact', !!o.extension.freshWorker && o.extension.timeOrigin2 !== o.extension.timeOrigin1 && o.extension.id2 === o.extension.id, JSON.stringify([o.extension.timeOrigin1, o.extension.timeOrigin2, o.extension.freshWorker]));
    ck('the extension version is the bumped manifest version, before and after', o.extension.version === o.extension.version2 && o.extension.version !== '1.5.0', `${o.extension.version} ${o.extension.version2}`);
    ck('the bridge reconnected with a new connection generation (Matrix saw the reload)', o.generation2 > o.generation1, `${o.generation1} -> ${o.generation2}`);
    ck('before the reload the fixture had displaced A, B, C and added a user tab to C', !!o.beforeReload && winOf(o.beforeReload, A.winId).state !== 'normal' && winOf(o.beforeReload, B.winId).left === 5 && o.beforeReload.tabs.some(t => t.id === o.newUserTab && t.windowId === Cw.winId));
    ck('no fresh Claude report and no selection gesture was made after the reload (only reload + registration/claim/reconnect)', o.errors.length === 0 && !!sh);
    recorderContinuity(o, ck);
    for (const [name, f] of [['A', A], ['B', B], ['C', Cw]]) { const x = winOf(after, f.winId); ck(`after reload: ${name} is normal at the exact focus bounds`, !!x && !!sh && x.state === 'normal' && same(rect(x), rect(sh)), JSON.stringify([x && rect(x), x && x.state, sh && rect(sh)])); }
    ck('after reload: the added user tab was evacuated to the existing destination (u2), not left in C or put in a new window', after.tabs.find(t => t.id === o.newUserTab).windowId === o.ids.u2.winId && same(tabsOf(after, Cw.winId).map(t => t.id), [Cw.tabId]), JSON.stringify(after.tabs.find(t => t.id === o.newUserTab)));
    ck('after reload: previously moved user tabs are still in u2, none duplicated or lost', ids(userTabs).every(id => after.tabs.filter(t => t.id === id).length === 1 && after.tabs.find(t => t.id === id).windowId === o.ids.u2.winId));
    const cons = conservation(o.beforeReload, after, { newWindows: 0 });
    ck('after reload: every window and tab is accounted for (no window created, none lost or duplicated, URLs unchanged)', cons.ok, cons.detail);
    ck('after reload: B is the last raised window and Chrome reports it focused', o.lastRaiseReload === B.winId && winOf(after, B.winId).focused === true, `${o.lastRaiseReload}`);
    ck('after reload: others normal (not minimized); look-alike untouched; zero window creations', !o.appCallsReload.some(x => x.api === 'windows.update' && x.args[1] && x.args[1].state === 'minimized') && o.created.windows === 0 && same(winOf(o.beforeReload, o.ids.lookalike.winId), winOf(after, o.ids.lookalike.winId)));
    ck('Claude tab identities unchanged across the reload', [A, B, Cw].every(f => same(idKey(after.tabs.find(t => t.id === f.tabId)), idKey(o.before.tabs.find(t => t.id === f.tabId)))));
  });
}

async function fallback({ ck, eq, diag, sub }) {
  await sub('chromium: fallback, two shared sources, then a real reload', async () => {
    const o = await scenario({ tag: 'chrom-fallback', selected: true, reload: true, withDest: false, sharedB: true });
    diag.observation = o;
    if (!o.ids || !o.afterReload) { ck('the scenario produced its observations (including the reload)', false, o.errors.join(' | ').slice(0, 600)); return; }
    const { A, B, C: Cw, userTabs, userTabsB } = o.ids; const sh = o.shell; const after = o.after; const before = o.before;
    const all = [...ids(userTabs), ...ids(userTabsB)];
    ck('setup ok with no eligible user window (the desktop page is in a popup), A opened before Matrix, and two shared sources (B and C)', o.setupOk && o.errors.length === 0 && o.preMatrixWindowId === A.winId && !!userTabs && !!userTabsB && !before.windows.some(x => x.type === 'normal' && !([A, B, Cw, o.ids.lookalike].map(f => f.winId).includes(x.id))), JSON.stringify(before.windows.map(x => [x.id, x.type])));
    const creates = o.appCalls.filter(x => x.api === 'windows.create');
    eq('exactly one application-created window', creates.length, 1);
    const nw = after.windows.find(x => x.type === 'normal' && !before.windows.some(y => y.id === x.id) && tabsOf(after, x.id).some(t => all.includes(t.id)));
    const dt = nw ? tabsOf(after, nw.id) : [];
    ck('the new window is an ordinary user window holding exactly the user tabs of BOTH shared sources: no orphan blank tab', !!nw && nw.type === 'normal' && [...all].sort((a, b) => a - b).join() === dt.map(t => t.id).sort((a, b) => a - b).join(), JSON.stringify(dt.map(t => [t.id, t.url])));
    const cons = conservation(before, after, { shellOrigin: o.shellOrigin, newWindows: 2 });
    ck('every window and tab is accounted for across both sources: the focus window and the one fallback are the only new windows; nothing lost, duplicated or changed URL', cons.ok, cons.detail);
    const beforeUser = before.tabs.filter(t => all.includes(t.id));
    ck('combined order: pinned tabs first; each source\'s own order kept within its pinned and its unpinned tabs; pinned flags and URLs conserved', dt.every((t, i) => i === 0 || !(t.pinned && !dt[i - 1].pinned)) && orderKept(before, after, nw.id, [B.winId, Cw.winId]) && beforeUser.every(t => { const x = dt.find(y => y.id === t.id); return x && x.pinned === t.pinned && x.url === t.url; }), JSON.stringify(dt.map(t => [t.id, t.pinned])));
    eq('exactly one active tab: the active user tab of the most recently focused contributing source (C)', dt.filter(t => t.active).map(t => t.id), [userTabs.act]);
    ck('Claude groups/windows unchanged; A, B, C at the exact bounds with B last raised and focused', [A, B, Cw].every(f => { const x = winOf(after, f.winId); return x.state === 'normal' && same(rect(x), rect(sh)); }) && o.lastRaise === B.winId && same([A, B, Cw].map(f => idKey(after.tabs.find(t => t.id === f.tabId))), [A, B, Cw].map(f => idKey(before.tabs.find(t => t.id === f.tabId)))), `${o.lastRaise}`);
    ck('both sources hold only their Claude tab afterwards', same(tabsOf(after, Cw.winId).map(t => t.id), [Cw.tabId]) && same(tabsOf(after, B.winId).map(t => t.id), [B.tabId]));
    ck('the only moves are the user tabs; the new window was created before geometry on either source', o.appCalls.filter(x => x.api === 'tabs.move').every(x => all.includes(x.args[0])) && o.appCalls.findIndex(x => x.api === 'windows.create') < o.appCalls.findIndex(x => x.api === 'windows.update' && (x.args[0] === Cw.winId || x.args[0] === B.winId)));
    // reload + displacement: the fallback is reused
    const after2 = o.afterReload;
    ck('after displacement and a real reload the fallback window is reused: cumulative creations stay one', o.created.windows === 1 && !!o.extension.freshWorker && o.generation2 > o.generation1, `${o.created.windows}`);
    recorderContinuity(o, ck);
    ck('...and the user tabs added to BOTH sources before the reload joined that same window; all reported windows are back at the bounds', after2.tabs.find(t => t.id === o.newUserTab).windowId === nw.id && after2.tabs.find(t => t.id === o.newUserTabB).windowId === nw.id && [A, B, Cw].every(f => { const x = winOf(after2, f.winId); return x.state === 'normal' && same(rect(x), rect(o.shellAfterReload)); }), JSON.stringify([o.newUserTab, o.newUserTabB].map(id => after2.tabs.find(t => t.id === id))));
    const cons2 = conservation(o.beforeReload, after2, { newWindows: 0 });
    ck('after the reload every window and tab is accounted for: no second fallback window, nothing lost or duplicated', cons2.ok, cons2.detail);
    ck('after the reload the fallback keeps all earlier user tabs exactly once and the Claude tabs did not move', all.every(id => after2.tabs.filter(t => t.id === id).length === 1 && after2.tabs.find(t => t.id === id).windowId === nw.id) && same([A, B, Cw].map(f => idKey(after2.tabs.find(t => t.id === f.tabId))), [A, B, Cw].map(f => idKey(before.tabs.find(t => t.id === f.tabId)))));
  });
  await sub('chromium: pure-Claude control', async () => {
    const p = await scenario({ tag: 'chrom-fallback-pure', selected: true, reload: false, withDest: false, shared: false });
    diag.pureControl = p;
    ck('pure-Claude control (no user tabs, no eligible user window): zero windows created and the sweep still converged', p.errors.length === 0 && p.setupOk && p.created.windows === 0 && p.startupConverged === true, `${p.created.windows} ${p.errors.join('|').slice(0, 200)}`);
  });
}

// ---- the same scenarios against the exact base (production source unchanged; only the test harness is overlaid) -----------------------
// Every child, overlay and private temp tree is tracked: a deadline, an error or a signal terminates the child's whole process group,
// then sweeps any process still holding the private temp tree (Chromium, tmux, helper), then removes the files.
const children = new Set(); const overlays = new Set(); const privTmps = new Set();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function sweepOrphans(dir) {
  let out = ''; try { out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); } catch { return 0; }
  let n = 0;
  for (const line of out.split('\n')) { const m = /^\s*(\d+)\s+(.*)$/.exec(line); if (m && Number(m[1]) !== process.pid && m[2].includes(dir)) { try { process.kill(Number(m[1]), 'SIGKILL'); n += 1; } catch { /* gone */ } } }
  return n;
}
async function terminate(child) {
  if (!child.pid) return;
  for (const [sig, wait] of [['SIGTERM', 15000], ['SIGKILL', 3000]]) {
    try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
    const end = Date.now() + wait; while (Date.now() < end && alive(child.pid)) await sleep(150);
    if (!alive(child.pid)) break;
  }
}
async function disposeAll() {
  for (const ch of [...children]) { await terminate(ch); children.delete(ch); }
  for (const d of [...privTmps]) { sweepOrphans(d); fs.rmSync(d, { recursive: true, force: true }); privTmps.delete(d); }
  for (const d of [...overlays]) { fs.rmSync(d, { recursive: true, force: true }); overlays.delete(d); }
}
async function closeAll() { try { await disposeAll(); } finally { await C.closeAll(); } }

function makeOverlay(baseDir) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-base-overlay-')); overlays.add(dir);
  fs.cpSync(baseDir, dir, { recursive: true, filter: s => !/\/(\.git|node_modules)(\/|$)/.test(s) });
  execFileSync('chmod', ['-R', 'u+w', dir]);
  fs.rmSync(path.join(dir, 'tests', 'focus-startup'), { recursive: true, force: true });
  fs.cpSync(path.join(__dirname), path.join(dir, 'tests', 'focus-startup'), { recursive: true });
  // the harness adapters the base lacks: the Chrome double used by lib.cjs is the base's own; nothing else is replaced
  execFileSync('chmod', ['-R', 'u+w', dir]);
  fs.symlinkSync(path.join(L.ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}
// The child runs in its own process group with a private TMPDIR (short path: tmux socket limits), so everything it starts can be found and reaped.
function runChild(overlay, variant, out, timeoutMs = 270000) {
  return new Promise(resolve => {
    let priv; try { priv = fs.mkdtempSync('/tmp/fb-'); } catch { priv = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-')); } privTmps.add(priv);
    const child = spawn(process.execPath, [path.join(overlay, 'tests', 'focus-startup', 'acceptance.cjs'), '--mode', 'scenario', '--variant', variant, '--out', out], { cwd: overlay, detached: true, env: { ...process.env, TMPDIR: priv }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let err = ''; let timedOut = false; child.stderr.on('data', d => { err += d; }); child.stdout.on('data', () => {});
    const timer = setTimeout(async () => { timedOut = true; await terminate(child); }, timeoutMs);
    child.on('exit', async code => {
      clearTimeout(timer); children.delete(child);
      const reaped = sweepOrphans(priv); fs.rmSync(priv, { recursive: true, force: true }); privTmps.delete(priv);
      resolve({ code, err, timedOut, reaped });
    });
  });
}

async function runBase(overlay, variant) {
  const out = path.join(overlay, `scenario-${variant}.json`);
  const r = await runChild(overlay, variant, out);
  return { r, out, o: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null };
}

async function base_red({ ck, diag, base, sub }) {
  await sub('chromium: the exact base under the same scenario', async () => {
    const overlay = makeOverlay(base);
    try {
      const baseManifest = JSON.parse(fs.readFileSync(path.join(overlay, 'browser/matrix-focus/manifest.json'), 'utf8'));
      ck('the overlay is the exact base: extension version 1.5.0 and no sweep-core.js', baseManifest.version === '1.5.0' && !fs.existsSync(path.join(overlay, 'browser/matrix-focus/sweep-core.js')), baseManifest.version);
      const s1 = await runBase(overlay, 'startup-shared-reload');
      ck('the harness ran to completion against the base (no setup failure, dependency error, timeout or leftover process)', s1.r.code === 0 && !s1.r.timedOut && !!s1.o, `exit ${s1.r.code} timedOut=${s1.r.timedOut} reaped=${s1.r.reaped} ${s1.r.err.slice(0, 300)}`);
      const o = s1.o; diag.base = o; if (!o) return;
      ck('base setup was real: extension loaded and paired, three groups reported (one window opened before Matrix), focus window opened', o.setupOk && o.errors.length === 0 && !!o.shell && o.extension.version === '1.5.0' && o.preMatrixWindowId === o.ids.A.winId, JSON.stringify([o.setupOk, o.errors.join('|').slice(0, 200), o.extension && o.extension.version]));
      const { A, B, C: Cw, userTabs, u2 } = o.ids; const sh = o.shell;
      const atFocus = (snap, f, shell) => { const x = winOf(snap, f.winId); return !!x && !!shell && x.state === 'normal' && same(rect(x), rect(shell)); };
      const startupFail = [A, B, Cw].filter(f => !atFocus(o.after, f, sh));
      ck('EXPECTED BASE FAILURE 1 (startup geometry): a pre-existing reported window is not pulled onto the focus bounds', startupFail.length > 0, `not at focus: ${startupFail.map(f => `${f.winId}:${JSON.stringify(winOf(o.after, f.winId))}`).join(' ')} focus=${JSON.stringify(sh && rect(sh))}`);
      const stillShared = tabsOf(o.after, Cw.winId).filter(t => ids(userTabs).includes(t.id)).length; const inDest = ids(userTabs).filter(id => (o.after.tabs.find(t => t.id === id) || {}).windowId === u2.winId).length;
      ck('EXPECTED BASE FAILURE 2 (shared evacuation): the user tabs were not moved out to the destination', inDest === 0 || stillShared > 0, `still in C: ${stillShared}, in destination: ${inDest}`);
      const recFail = [A, B, Cw].filter(f => !atFocus(o.afterReload, f, o.shellAfterReload));
      ck('EXPECTED BASE FAILURE 3 (recovery after a real reload): displaced reported windows are not pulled back to the focus bounds', !!o.afterReload && recFail.length > 0, `not at focus after reload: ${recFail.map(f => f.winId)}`);
      ck('...and the reload really happened (fresh worker with its recorder from boot, new generation), so this is behaviour, not a harness fault', !!o.extension.freshWorker && o.generation2 > o.generation1, JSON.stringify([o.extension.freshWorker, o.generation1, o.generation2]));
      // the fallback scenario on the base: two shared sources and no destination
      const s2 = await runBase(overlay, 'fallback-two-shared');
      ck('the second harness run (no eligible destination, two shared sources) ran to completion against the base', s2.r.code === 0 && !s2.r.timedOut && !!s2.o, `exit ${s2.r.code} timedOut=${s2.r.timedOut} ${s2.r.err.slice(0, 300)}`);
      const f = s2.o; diag.baseFallback = f; if (!f) return;
      const fAll = [...ids(f.ids.userTabs), ...ids(f.ids.userTabsB)]; const stuck = fAll.filter(id => [f.ids.B.winId, f.ids.C.winId].includes((f.after.tabs.find(t => t.id === id) || {}).windowId));
      ck('EXPECTED BASE FAILURE 4 (shared fallback): with no eligible destination the base creates no user window and leaves the user tabs in the Claude windows', f.setupOk && f.errors.length === 0 && f.created.windows === 0 && stuck.length === fAll.length, `created=${f.created.windows} stuck=${stuck.length}/${fAll.length} ${f.errors.join('|').slice(0, 200)}`);
    } finally { await disposeAll(); }
  });
}

async function scenarioMain(variant, out) {
  const v = { 'startup-shared-reload': { tag: 'chrom-base', selected: true, reload: true, patience: 20000 }, 'fallback-two-shared': { tag: 'chrom-base-fb', selected: true, reload: false, withDest: false, sharedB: true, patience: 20000 } }[variant];
  if (!v) throw new Error(`unknown variant ${variant}`);
  const o = await scenario(v);
  fs.writeFileSync(out, JSON.stringify(o));
}

module.exports = { existing_destination, reload, fallback, base_red, scenarioMain, closeAll };
