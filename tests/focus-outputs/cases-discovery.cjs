'use strict';
// FocusOutputs::discovery (see acceptance.cjs): the shipped companion shell against health injected through
// the production registry.setHealth seam (the same call the collector makes every tick).
const fs = require('fs');

async function settle(w, n = 4) { for (let i = 0; i < n; i += 1) { await w.env.tick(); await new Promise(r => setTimeout(r, 30)); } }

async function discovery(ctx, L) {
  const r = L.recorder('discovery');
  const w = await L.makeWorld({ tag: 'disc' });
  w.session('dA');
  w.write('known.html', L.htmlDoc('KNOWN TAB'));
  await settle(w);
  await w.startHelper();
  const ui = await L.openShell(w, 'dA'); const shell = ui.shell;
  const reg = w.env.registry;
  let t = Date.now();
  const mk = (state, reasons, extra = {}) => ({ state, lastSuccessAt: (t += 1000), counters: { completedPasses: 0, ...extra }, reasons });
  const level = () => shell.evaluate(() => document.getElementById('companion').dataset.discovery);
  const setH = async (h, expect) => {
    reg.setHealth(h);
    await shell.waitForFunction(e => document.getElementById('companion').dataset.discovery === e, expect, { timeout: 15000 });
    await L.sleep(120);
  };
  const view = () => shell.evaluate(() => ({
    bannerHidden: document.getElementById('banner').hidden, bannerText: document.getElementById('banner-text').textContent,
    note: document.getElementById('discovery-note').hidden ? '' : document.getElementById('discovery-note').textContent,
    tabs: document.querySelectorAll('#tab-strip .tab').length, state: document.getElementById('companion').dataset.state,
  }));
  // a known tab to prove tabs survive every state
  await setH(mk('healthy', []), 'ok');
  await shell.click('#project-outputs');
  await shell.waitForSelector('#project-list li');
  await shell.click('#project-list li button[aria-label$="in this session"]');
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 1, null, { timeout: 15000 });

  const rows = [];
  const check = async (name, health, expectLevel, { note, noNote, banner } = {}) => {
    await setH(health, expectLevel);
    const v = await view();
    rows.push({ name, level: expectLevel, bannerHidden: v.bannerHidden, note: v.note.slice(0, 80) });
    r.ok(`${name}: tabs are kept`, v.tabs === 1, JSON.stringify(v));
    if (expectLevel === 'warn') r.ok(`${name}: visible warning`, !v.bannerHidden && /Discovery is incomplete/.test(v.bannerText) && v.state === 'degraded', JSON.stringify(v));
    else r.ok(`${name}: no global warning`, v.bannerHidden && v.state !== 'degraded', JSON.stringify(v));
    if (expectLevel === 'quiet') r.ok(`${name}: quiet disclosure in Project outputs that never claims completeness`, !!v.note && (note ? note.test(v.note) : true) && !/\bcomplete\b|every file\b is|all files are/i.test(v.note), v.note);
    if (expectLevel === 'ok') r.ok(`${name}: no discovery note at all`, v.note === '', v.note);
    if (noNote) r.ok(`${name}: no note`, v.note === '');
    void banner;
  };
  await check('healthy', mk('healthy', []), 'ok');
  await check('ok', mk('ok', []), 'ok');
  for (const reason of ['entry_budget', 'time_budget', 'inspect_budget', 'recheck_budget', 'in_progress']) {
    await check('healthy reset', mk('healthy', []), 'ok');
    await check(`partial ${reason} only`, mk('partial', [`partial:${reason}`]), 'quiet', { note: /routine/ });
  }
  // progress counters are not read as "complete": zero and non-zero completed passes, advancing lastSuccessAt
  await check('healthy reset', mk('healthy', []), 'ok');
  await check('partial with completedPasses 0', mk('partial', ['partial:entry_budget'], { completedPasses: 0 }), 'quiet', { note: /routine/ });
  await check('healthy reset', mk('healthy', []), 'ok');
  await check('partial with completedPasses 12 and a newer lastSuccessAt', mk('partial', ['partial:entry_budget'], { completedPasses: 12 }), 'quiet', { note: /routine/ });
  await check('healthy reset', mk('healthy', []), 'ok');
  await check('partial depth_limited', mk('partial', ['partial:depth_limited']), 'quiet', { note: /not listed/ });
  await check('healthy reset', mk('healthy', []), 'ok');
  await check('partial oversized_file', mk('partial', ['partial:oversized_file']), 'quiet', { note: /not listed/ });
  await check('healthy reset', mk('healthy', []), 'ok');
  await check('partial routine + depth + oversized', mk('partial', ['partial:in_progress', 'partial:depth_limited', 'partial:oversized_file']), 'quiet', { note: /not listed/ });
  // real failures are never suppressed
  const warns = [
    ['degraded listener_probe:probe_missing', mk('degraded', ['listener_probe:probe_missing'])],
    ['degraded scan_failed:unreadable_directory', mk('degraded', ['scan_failed:unreadable_directory'])],
    ['degraded with a budget reason mixed in', mk('degraded', ['partial:entry_budget', 'scan_failed:unreadable_directory'])],
    ['partial state with a failure reason mixed in', mk('partial', ['partial:entry_budget', 'listener_probe:probe_missing'])],
    ['partial with an unknown reason', mk('partial', ['partial:mystery_limit'])],
    ['partial with a known and an unknown reason', mk('partial', ['partial:entry_budget', 'partial:mystery_limit'])],
    ['partial with no reasons at all', mk('partial', [])],
    ['unknown state', mk('wibble', [])],
    ['missing health (no state)', { lastSuccessAt: null, counters: {}, reasons: [] }],
  ];
  for (const [name, h] of warns) { await check('healthy reset', mk('healthy', []), 'ok'); await check(name, h, 'warn'); }
  // recovery clears the warning
  await check('recovery: healthy again', mk('healthy', []), 'ok');
  r.ok('the dedicated degraded banner has its Retry', await shell.evaluate(() => document.getElementById('banner').querySelector('[data-action="retry"]') !== null), '');

  // revoked pairing: the dedicated auth message (not the discovery or the offline one), tabs kept
  w.env.visual.auth.revoke(w.helper.capabilityId);
  await shell.waitForFunction(() => /pairing with Matrix is no longer valid/.test(document.getElementById('banner-text').textContent), null, { timeout: 30000 });
  const auth = await view();
  r.ok('revoked pairing: the dedicated auth message (not the offline or discovery one), tabs kept', !auth.bannerHidden && /no longer valid/.test(auth.bannerText) && !/not reachable/.test(auth.bannerText) && !/Discovery is incomplete/.test(auth.bannerText) && auth.tabs === 1, JSON.stringify(auth));

  // Matrix unreachable, exercised INDEPENDENTLY of the revoked pairing: a second world whose pairing stays valid
  // (a restart gets a new loopback port, so it cannot also be recovered - the offline message is what is asserted).
  const w2 = await L.makeWorld({ tag: 'disc-off' });
  w2.session('dB');
  w2.write('known2.html', L.htmlDoc('KNOWN TAB TWO'));
  await settle(w2);
  await w2.startHelper();
  const ui2 = await L.openShell(w2, 'dB'); const shell2 = ui2.shell;
  await shell2.waitForFunction(() => { const b = document.getElementById('banner'); return b.hidden && document.getElementById('companion').dataset.state !== 'loading'; }, null, { timeout: 30000 });
  const before = await shell2.evaluate(() => ({ bannerHidden: document.getElementById('banner').hidden, state: document.getElementById('companion').dataset.state }));
  r.ok('control: with a valid pairing and Matrix up there is no banner at all', before.bannerHidden === true, JSON.stringify(before));
  await w2.env.restart(undefined, async () => {
    await shell2.waitForFunction(() => /Matrix is not reachable from this laptop/.test(document.getElementById('banner-text').textContent), null, { timeout: 40000 });
  });
  const off = await shell2.evaluate(() => ({ bannerHidden: document.getElementById('banner').hidden, bannerText: document.getElementById('banner-text').textContent, state: document.getElementById('companion').dataset.state }));
  r.ok('Matrix down with a VALID pairing: the dedicated "not reachable" message (never the auth or discovery one)',
    !off.bannerHidden && /Matrix is not reachable from this laptop right now/.test(off.bannerText) && !/no longer valid/.test(off.bannerText) && !/Discovery is incomplete/.test(off.bannerText) && off.state === 'offline', JSON.stringify(off));
  ctx.evidence.discovery = { rows, auth: auth.bannerText, offline: off.bannerText };
  void level; void fs;
  return r.result();
}

module.exports = { discovery };
