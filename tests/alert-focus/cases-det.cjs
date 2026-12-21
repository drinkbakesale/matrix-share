'use strict';
// Alert::{producer_roundtrip, lifecycle, target_safety}: the shipped producer (bin/matrix-notify as a child process)
// -> real notify intake -> attention/alert authority -> the production session list (normal and cached) and the
// catalog lookup the companion helper performs on a selection. The fixture creates tmux sessions, registered files and
// browser references through production hooks/routes; it never writes attention state and never resolves a target.
const { makeStack, sleep, attention } = require('./stack.cjs');
const { L } = require('./chrome.cjs');

const html = (t, m) => `<!doctype html><html><head><title>${t}</title></head><body><h1>${m}</h1></body></html>`;
const ALERT = /^al_[0-9a-f]{16}$/;
const NOPE = { 'o_000000000000000000000000': 1 };

async function boot(tag) {
  const s = await makeStack({ tag });
  const A = await s.addSession('sA'); const B = await s.addSession('sB');
  await s.report('sA', [{ tabId: 21, url: 'http://127.0.0.1:9/same', title: 'same' }, { tabId: 22, url: 'http://127.0.0.1:9/a2', title: 'a2' }], 7, 21);
  await s.report('sB', [{ tabId: 51, url: 'http://127.0.0.1:9/same', title: 'same' }], 8, 51);   // identical title and URL as A's first tab
  const f = {};
  f.a1 = await s.register('sA', s.write('a1.html', html('a1', 'A1')));
  f.a2 = await s.register('sA', s.write('a2.html', html('a2', 'A2')));
  f.bPriv = await s.register('sB', s.write('bpriv.html', html('bp', 'BP')), { visibility: 'session' });
  f.bShared = await s.register('sB', s.write('bshared.html', html('bs', 'BS')));
  s.f = f; s.rA = id => s.refOf('sA', id); s.rB = id => s.refOf('sB', id);
  return s;
}
const lookup = async (s, name) => { const r = await s.env.req('GET', `/catalog?session=${name}`, { token: await s.token() }); return r.json; };
const rawNotify = (s, body) => s.post('/api/notify', body);
const sse = async s => {
  const ctl = new AbortController(); const res = await fetch(s.url('/api/notifications/stream'), { signal: ctl.signal });
  const seen = []; (async () => { const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = ''; try { for (;;) { const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 2); if (line.startsWith('data: ')) { try { seen.push(JSON.parse(line.slice(6))); } catch { /* partial */ } } } } } catch { /* aborted */ } })();
  return { seen, stop: () => ctl.abort() };
};

async function producer_roundtrip() {
  const r = L.recorder('Alert::producer_roundtrip');
  const s = await boot('alert-roundtrip');
  try {
    const { f } = s; const stream = await sse(s); await sleep(200);
    const list = JSON.parse((await s.notify('sA', ['--list-targets'])).stdout);
    r.ok('--list-targets (the documented ID discovery) names A\'s browser references and registered documents, and only A\'s', list.session === 'sA' && list.browser.length === 2 && list.browser.every(x => /^r_[0-9a-f]{24}$/.test(x.referenceId)) && list.documents.some(d => d.outputId === f.a1) && !list.documents.some(d => d.outputId === f.bPriv), JSON.stringify(list).slice(0, 300));
    const refA2 = s.rA(22);
    let x = await s.notify('sA', ['Look at the second tab', '--browser-ref', refA2, '--conversation', s.panes.sA.conv]);
    const a1 = s.alert('sA');
    r.ok('browser alert: shipped notifier exit 0; alert has identity, exact incarnation and the explicit browser target', x.code === 0 && a1 && ALERT.test(a1.alertId) && a1.incarnation === s.panes.sA.inc && a1.target && a1.target.kind === 'browser' && a1.target.referenceId === refA2, JSON.stringify([x, a1]));
    const row1 = await s.sessionRow('sA'); const rowCached = await s.cachedRow('sA');
    r.ok('the normal and the cached session list carry the same alert identity and kind', row1.alert && rowCached.alert && row1.alert.id === a1.alertId && rowCached.alert.id === a1.alertId && row1.alert.kind === 'browser' && rowCached.alert.kind === 'browser' && row1.needsAttention === true, JSON.stringify([row1.alert, rowCached.alert]));
    const cat1 = await lookup(s, 'sA');
    r.ok('the helper\'s session lookup (catalog) returns the authoritative, re-validated browser target', cat1.alert && cat1.alert.alertId === a1.alertId && cat1.alert.kind === 'browser' && cat1.alert.referenceId === refA2 && !cat1.alert.state, JSON.stringify(cat1.alert));
    x = await s.notify('sA', ['Read the other file', '--document', f.a2]);
    const a2 = s.alert('sA'); const cat2 = await lookup(s, 'sA');
    r.ok('document alert: its own identity, document target, delivered through the same lookup', x.code === 0 && a2.alertId !== a1.alertId && a2.target && a2.target.kind === 'document' && cat2.alert.kind === 'document' && cat2.alert.outputId === f.a2 && (await s.sessionRow('sA')).alert.kind === 'document', JSON.stringify([a2, cat2.alert]));
    await sleep(300);
    const ev = stream.seen.filter(e => e.type === 'notification' && e.targetSession === 'sA');
    r.ok('the notification stream delivered each alert\'s identity and kind', ev.length >= 2 && ev[0].alertId === a1.alertId && ev[0].targetKind === 'browser' && ev[1].alertId === a2.alertId && ev[1].targetKind === 'document', JSON.stringify(ev.map(e => [e.alertId, e.targetKind])));
    x = await s.notify('sA', ['plain old message']);
    const a3 = s.alert('sA');
    r.ok('legacy positional call: accepted and targetless (no inference from the message, the newest file or the active tab)', x.code === 0 && a3.alertId !== a2.alertId && a3.target === null && (await lookup(s, 'sA')).alert.kind === null && (await s.sessionRow('sA')).alert.kind === null, JSON.stringify(a3));
    // hook stdin: structured association honoured; generic hook text never is
    await s.notify('sA', ['hooked'], { stdin: JSON.stringify({ hook_event_name: 'Notification', message: 'x', matrixTarget: { kind: 'document', outputId: f.a1 } }) });
    const a4 = s.alert('sA');
    r.ok('Notification-hook stdin may carry a structured matrixTarget', a4.target && a4.target.kind === 'document' && a4.target.outputId === f.a1, JSON.stringify(a4));
    await s.notify('sA', ['generic'], { stdin: JSON.stringify({ hook_event_name: 'Notification', message: `see ${f.a2} and ${refA2}`, notification_type: 'permission_prompt' }) });
    r.ok('generic hook text (even one that mentions ids) never becomes an association', s.alert('sA').target === null, JSON.stringify(s.alert('sA')));
    // unresolved / invalid session names
    const before = JSON.stringify(Object.keys(attention.pendingAlerts).sort());
    const bad = await rawNotify(s, { message: 'who?', session: 'no-such-session', project: 'no-such-session', tmuxSession: 'no-such-session', target: { kind: 'browser', referenceId: refA2 } });
    const bad2 = await rawNotify(s, { message: 'who?', target: { kind: 'document', outputId: f.a1 } });
    r.ok('an unresolved session name is delivered without a routed session and carries no focus target', bad.status === 200 && bad.json.targetSession === null && !bad.json.target && bad2.json.targetSession === null && JSON.stringify(Object.keys(attention.pendingAlerts).sort()) === before, JSON.stringify([bad.json, bad2.json]));
    const usage = await s.notify('sA', ['x', '--browser-ref', refA2, '--document', f.a1]);
    r.ok('the notifier refuses to name a tab and a document at once, and posts nothing', usage.code === 2, JSON.stringify(usage));
    stream.stop();
  } catch (e) { r.ok('case ran to completion', false, e.stack); }
  finally { await s.close(); }
  return { ...r.result(), subs: r.subs };
}

async function lifecycle() {
  const r = L.recorder('Alert::lifecycle');
  const s = await boot('alert-lifecycle');
  try {
    const { f } = s; const tok = await s.token(); const refA2 = s.rA(22);
    await s.notify('sA', ['first', '--browser-ref', refA2]); const first = s.alert('sA');
    await s.notify('sA', ['second', '--document', f.a1]); const second = s.alert('sA');
    r.ok('the latest accepted alert wins (document replaced browser)', second.alertId !== first.alertId && second.target.kind === 'document', JSON.stringify(second));
    await s.notify('sA', ['third, generic']); const third = s.alert('sA');
    r.ok('a later targetless alert removes the earlier target', third.target === null && third.alertId !== second.alertId && (await lookup(s, 'sA')).alert.kind === null);
    await s.notify('sA', ['fourth', '--browser-ref', refA2]); const fourth = s.alert('sA');
    await s.notify('sA', ['Task finished']); await rawNotify(s, { message: 'How is Claude doing?', session: 'sA', tmuxSession: 'sA' });
    r.ok('an ignored completion and the ignored "how is claude" check do not replace the pending alert', JSON.stringify(s.alert('sA')) === JSON.stringify(fourth) && s.attention('sA'), JSON.stringify(s.alert('sA')));
    // selection alone keeps the alert waiting
    const cat = await lookup(s, 'sA'); const row = await s.sessionRow('sA');
    r.ok('selection (the catalog lookup) preserves needsAttention and the alert', cat.alert.alertId === fourth.alertId && row.needsAttention === true && JSON.stringify(s.alert('sA')) === JSON.stringify(fourth));
    // dismiss removes the association; the same text is suppressed, a new text alerts
    await s.post('/api/dismiss', { session: 'sA' });
    r.ok('dismiss removes the association together with the attention', !s.attention('sA') && s.alert('sA') === null && (await s.sessionRow('sA')).alert === null);
    await s.notify('sA', ['fourth', '--browser-ref', refA2]);
    r.ok('a suppressed repeat of the dismissed text creates no alert and no target', !s.attention('sA') && s.alert('sA') === null, JSON.stringify(s.alert('sA')));
    await s.post('/api/attention/activity', { tmuxSession: 'sA' });
    await s.notify('sA', ['fourth', '--browser-ref', refA2]); const fifth = s.alert('sA');
    r.ok('Stop (activity) ends the snooze: the same text alerts again in the next wait, with a new identity', s.attention('sA') && fifth && fifth.alertId !== fourth.alertId && fifth.target.referenceId === refA2, JSON.stringify(fifth));
    await s.post('/api/attention/activity', { tmuxSession: 'sA' });
    r.ok('Stop does not clear a still-pending alert', s.attention('sA') && s.alert('sA').alertId === fifth.alertId);
    await s.post('/api/attention/clear', { tmuxSession: 'sA' });
    r.ok('clear removes the association', !s.attention('sA') && s.alert('sA') === null);
    await s.post('/api/dismiss', { session: 'sA' });
    r.ok('an empty row cannot be snoozed (L-007): a later alert still fires', (await (async () => { await s.notify('sA', ['after empty dismiss', '--document', f.a1]); return s.attention('sA'); })()));
    // aliases: another live canonical session is not cleared
    await s.notify('sB', ['for b', '--browser-ref', s.rB(51)]); await s.sessionRow('sB');
    await s.post('/api/dismiss', { session: 'sA' });
    r.ok('dismissing one session leaves another live canonical session\'s alert and target intact', s.attention('sB') && s.alert('sB').target && s.alert('sB').target.kind === 'browser' && !s.attention('sA'), JSON.stringify(s.alert('sB')));
    const row0 = await s.sessionRow('sB');
    const viaProject = await rawNotify(s, { message: 'by project label', project: row0.projectName, tmuxSession: 'sB', target: { kind: 'document', outputId: f.bShared } });
    r.ok('an older hook posting the display/project label still resolves to the exact session', viaProject.json.targetSession === 'sB' && s.alert('sB') && s.alert('sB').target && s.alert('sB').target.outputId === f.bShared, JSON.stringify(viaProject.json));
    // recreated same-name session: the old incarnation's target is rejected
    await s.notify('sA', ['before recreate', '--browser-ref', refA2]); const old = s.alert('sA');
    s.env.killSession('sA'); s.env.newSession('sA', s.w.proj); await sleep(300); s.sessionsLib.resetSessionCache();
    const inc2 = await s.w.incarnation('sA');
    const after = await lookup(s, 'sA');
    r.ok('a recreated same-name session never inherits the old incarnation\'s alert or target', inc2 !== old.incarnation && (after.alert === null || after.alert === undefined), JSON.stringify(after.alert));
    const naming = await rawNotify(s, { message: 'naming the old tab', session: 'sA', project: 'sA', tmuxSession: 'sA', target: { kind: 'browser', referenceId: refA2 } });
    r.ok('...and a reference of the old incarnation cannot be named for the new one (the alert still lands, targetless)', naming.json.ok && !naming.json.target && s.alert('sA').alertId === naming.json.alertId && s.alert('sA').target === null, JSON.stringify([naming.json, s.alert('sA')]));
  } catch (e) { r.ok('case ran to completion', false, e.stack); }
  finally { await s.close(); }
  return { ...r.result(), subs: r.subs };
}

async function target_safety() {
  const r = L.recorder('Alert::target_safety');
  const s = await boot('alert-safety');
  try {
    const { f } = s; const tok = await s.token(); const refA2 = s.rA(22); const refB = s.rB(51); const refA1 = s.rA(21);
    const stateBefore = () => Object.keys(s.w.state().commands).length;
    const cmds0 = stateBefore();
    const accepts = async (label, args, { expectTarget }) => {
      const x = await s.notify('sA', ['safety', ...args]); const a = s.alert('sA');
      r.ok(`${label}: the notification is still delivered (alert raised)`, x.code === 0 || x.code === 2 ? (x.code === 2 || (s.attention('sA') && !!a)) : false, JSON.stringify(x));
      if (x.code === 0) r.ok(`${label}: ${expectTarget ? 'target kept' : 'no target'}`, expectTarget ? !!(a && a.target) : (a && a.target === null), JSON.stringify(a));
    };
    const post = async (label, target, extra = {}) => {
      const x = await rawNotify(s, { message: `safety ${label}`, session: 'sA', project: 'sA', tmuxSession: 'sA', target, ...extra }); const a = s.alert('sA');
      r.ok(`${label}: valid notification still alerts, no usable target`, x.status === 200 && x.json.ok === true && s.attention('sA') && a && a.target === null, JSON.stringify([x.json, a]));
    };
    // absent
    await accepts('absent target (flags omitted)', [], { expectTarget: false });
    // malformed (both kinds)
    const malformed = {
      'browser: wrong id shape': { kind: 'browser', referenceId: 'r_zz' }, 'browser: not an object': 'r_x', 'browser: extra key': { kind: 'browser', referenceId: refA2, path: '/etc/passwd' },
      'browser: url instead of id': { kind: 'browser', referenceId: 'http://example.test/' }, 'document: wrong id shape': { kind: 'document', outputId: '../../etc/passwd' }, 'document: raw path': { kind: 'document', path: '/tmp/x.html' },
      'ambiguous: both identifiers': { kind: 'browser', referenceId: refA2, outputId: f.a1 }, 'unknown kind': { kind: 'window', windowId: 5 }, 'document with conversation': { kind: 'document', outputId: f.a1, conversationId: 'conv_sA' },
    };
    for (const [label, t] of Object.entries(malformed)) await post(label, t);
    // cross-session / foreign / duplicate title+URL
    await post('browser: another session\'s reference (identical title and URL to A\'s own tab)', { kind: 'browser', referenceId: refB });
    await post('browser: right session, wrong conversation', { kind: 'browser', referenceId: refA2, conversationId: 'conv_other' });
    await post('document: another session\'s private output', { kind: 'document', outputId: f.bPriv });
    await post('document: nonexistent output', { kind: 'document', outputId: Object.keys(NOPE)[0] });
    await post('browser: nonexistent reference', { kind: 'browser', referenceId: 'r_000000000000000000000000' });
    // the identity of the tab, not its URL/title, decides: A's own tab with the same URL as B's is accepted by id only
    await rawNotify(s, { message: 'own same-url tab', session: 'sA', project: 'sA', tmuxSession: 'sA', target: { kind: 'browser', referenceId: refA1 } });
    r.ok('identity decides: A\'s own tab (same URL/title as B\'s) validates by its own id', s.alert('sA').target && s.alert('sA').target.referenceId === refA1);
    // external / unsupported reference: a deployed-site reference ('x_') is not a controlled page
    await post('browser: external (non-controlled) reference id', { kind: 'browser', referenceId: 'x_000000000000000000000000' });
    // stale at use: closed tab (hidden / no longer observed), forgotten file
    await rawNotify(s, { message: 'valid then stale', session: 'sA', project: 'sA', tmuxSession: 'sA', target: { kind: 'browser', referenceId: refA2 } });
    const hid = await s.env.req('POST', '/browser/references/hide', { token: tok, body: { binding: { incarnation: s.panes.sA.inc }, referenceId: refA2 } });
    const staleB = (await lookup(s, 'sA')).alert;
    r.ok('browser: a tab hidden/closed after the alert was raised is reported stale at use, with no id to select', hid.status === 200 && staleB && staleB.state === 'stale' && !staleB.referenceId, JSON.stringify([hid.status, staleB]));
    await post('browser: a closed tab\'s reference at intake', { kind: 'browser', referenceId: refA2 });
    await rawNotify(s, { message: 'doc then forget', session: 'sA', project: 'sA', tmuxSession: 'sA', target: { kind: 'document', outputId: f.a2 } });
    const cat = await s.catalog('sA');
    const fg = await s.env.req('DELETE', `/outputs/${f.a2}`, { token: tok, body: { binding: { incarnation: s.panes.sA.inc }, expectedRevision: cat.revision } });
    const staleD = (await lookup(s, 'sA')).alert;
    r.ok('document: an output forgotten after the alert was raised is reported stale at use, with no id to render', fg.status === 200 && staleD && staleD.state === 'stale' && !staleD.outputId, JSON.stringify([fg.status, staleD]));
    await post('document: a forgotten output at intake', { kind: 'document', outputId: f.a2 });
    // numeric tab ids reused by ANOTHER conversation: B reports a tab whose Chrome numeric id equals A's (22); the reference
    // id is bound to the conversation, so naming B's tab from A's alert yields no target and A's own tab is unaffected
    await s.report('sB', [{ tabId: 51, url: 'http://127.0.0.1:9/same', title: 'same' }, { tabId: 22, url: 'http://127.0.0.1:9/a2', title: 'a2' }], 8, 51);
    const refB22 = s.rB(22);
    r.ok('setup: B holds its own reference for the numeric tab id A also uses, with the same URL and title', !!refB22 && refB22 !== refA2 && s.rA(22) === refA2, JSON.stringify([refB22, refA2]));
    await post('browser: another conversation\'s reference for the same numeric tab id, URL and title', { kind: 'browser', referenceId: refB22 });
    // closed group, then the same numeric id reused by a new group of the SAME conversation: the alert raised for the old tab
    // must neither select anything nor revive onto the unrelated tab that now carries the id
    await s.notify('sA', ['own tab again', '--browser-ref', refA1]);
    r.ok('setup: an alert for A\'s tab 21 (group 7) is pending with its browser target', s.alert('sA').target && s.alert('sA').target.referenceId === refA1, JSON.stringify(s.alert('sA')));
    await s.report('sA', [{ tabId: 21, url: 'http://127.0.0.1:9/reused', title: 'reused' }, { tabId: 31, url: 'http://127.0.0.1:9/new', title: 'new' }], 9, 31);   // group 7 closed; group 9 reuses numeric id 21
    const staleG = (await lookup(s, 'sA')).alert;
    r.ok('closed group with a reused numeric tab id: the pending alert is reported stale with no id to select (it does not revive onto the new tab)', staleG && staleG.state === 'stale' && !staleG.referenceId, JSON.stringify(staleG));
    await post('browser: a reference of the closed group at intake', { kind: 'browser', referenceId: refA2 });
    // a registered but ineligible document: a hint-only registration is an unconfirmed candidate, not an eligible output
    const hint = await s.env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: s.panes.sA.inc }, event: { id: 'af-hint-1', source: 'hint' }, strength: 'hint', locator: { type: 'url', url: 'https://example.test/hint' } } });
    const hintId = hint.json && (hint.json.outputId || (hint.json.output && hint.json.output.id));
    r.ok('setup: the hint registration produced an ineligible (unconfirmed) output', (hint.status === 200 || hint.status === 201) && !!hintId && hint.json.eligible === false, JSON.stringify(hint.json).slice(0, 200));
    await post('document: an ineligible (unconfirmed candidate) output', { kind: 'document', outputId: hintId });
    const cand = (await s.catalog('sA')); r.ok('the ineligible output stays a candidate and was not made eligible by the alert', !cand.outputs.some(o => o.id === hintId) && cand.candidates.some(o => o.id === hintId), JSON.stringify(cand.candidates.map(o => o.id)));
    // the harness predicates themselves, against counterexamples (failed focus, never-completed focus, wrong window, navigation)
    for (const [label, expected, actual] of require('./predicates.cjs').selfCheck()) r.ok(`harness predicate: ${label}`, actual === expected, String(actual));
    // foreign paired browser (placement refuses a reference held by a different browser than the companion's)
    const P = require(`${require('./stack.cjs').ROOT}/server/lib/visual/browser-placement.js`);
    const draft = { surfaces: {}, refs: { r_x: { id: 'r_x', kind: 'controlled', incarnation: 'si_a', browserId: 'bbbbbbbbbbbb', status: 'observed', tabId: 1, groupId: 2 } }, browsers: { aaaaaaaaaaaa: { id: 'aaaaaaaaaaaa', generation: 1, revoked: false, capabilities: ['placement/1'] } }, choices: {}, bindings: {}, commands: {}, surfaceRev: 0 };
    const shell = { shellOrigin: 'http://vc-shell-0123456789.localhost:7778', marker: 'a'.repeat(32), instance: 'b'.repeat(16) };
    const cap = { id: 'cap1', perms: ['visual:write'], projects: '*', sessions: null };
    P.registerSurface(draft, cap, shell, 1000); const sf = Object.values(draft.surfaces)[0]; sf.browserId = 'aaaaaaaaaaaa'; sf.boundGeneration = 1;
    const fr = P.setIntent(draft, cap, shell, { incarnation: 'si_a', revision: 5, mode: 'browser', referenceId: 'r_x' }, 2000);
    r.ok('browser: a reference held by a different paired browser is refused by placement (no choice recorded, nothing placed)', fr.ok === false && fr.code === 'reference_other_device' && !draft.choices.si_a, JSON.stringify(fr));
    r.ok('no alert path created, opened, navigated or placed anything on its own (no new browser commands)', stateBefore() === cmds0, `${cmds0} -> ${stateBefore()}`);
  } catch (e) { r.ok('case ran to completion', false, e.stack); }
  finally { await s.close(); }
  return { ...r.result(), subs: r.subs };
}

module.exports = { producer_roundtrip, lifecycle, target_safety };
