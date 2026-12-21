'use strict';
// R3/R4: deduplication and genuine revisions, Forget tombstones, selection through HTTP, View acks.
const fs = require('fs');
const path = require('path');
const { makeEnv, mkdirs, HTML, tmpBase, sleep, startListener } = require('./harness.cjs');

async function setup(tag, files = ['a', 'b', 'c']) {
  const base = tmpBase(tag);
  const [root, other] = mkdirs(base, 'proj', 'elsewhere');
  for (const n of files) fs.writeFileSync(path.join(root, `${n}.html`), HTML(n));
  const env = await makeEnv({ roots: [root], tag });
  env.newSession('keep', root);
  env.newSession('s', root);
  const tok = await env.pair();
  const inc = (await env.catalog(tok, 's')).json.binding.incarnation;
  const api = {
    base, root, other, env, tok, inc,
    reg: (id, locator, extra = {}, i = inc) => env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: i }, event: { id, source: 'export' }, locator, ...extra } }),
    cat: (i = inc) => env.catalog(tok, i).then(r => r.json),
    put: (scope, outputId, expectedRevision, i = inc) => env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: i }, scope, outputId, expectedRevision } }),
    clear: (scope, outputId, expectedRevision) => env.req('DELETE', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope, outputId, expectedRevision } }),
    view: (outputId, acknowledgement, expectedRevision, i = inc) => env.req('POST', '/view', { token: tok, body: { binding: { incarnation: i }, outputId, expectedRevision, acknowledgement } }),
    done: async () => { await env.close(); fs.rmSync(base, { recursive: true, force: true }); },
  };
  return api;
}

const byTitle = (cat, title) => cat.outputs.find(o => o.title === title);

module.exports = {
  async 'Registry::dedup_revision'(t) {
    const s = await setup('dd', ['report']);
    const { env, root } = s;
    const alias = path.join(s.base, 'alias');
    fs.symlinkSync(root, alias);
    const listener = await startListener(s.base);
    try {
      await env.tick(); // reconcile first: no creator information
      let cat = await s.cat();
      const first = byTitle(cat, 'report.html');
      t.check(cat.outputs.length === 1 && first.owner === null && first.provenance.strength === 'weak', 'reconciled file is project-level with no creator');
      const r = await s.reg('e1', { type: 'file', path: path.join(alias, 'report.html') });
      t.check(r.status === 200 && r.json.created === false && r.json.outputId === first.id, 'creator evidence through an alias enriches the same record');
      cat = await s.cat();
      const enriched = byTitle(cat, 'report.html');
      t.check(enriched.owner === 'this_session' && enriched.provenance.strength === 'strong' && cat.outputs.length === 1, 'enriched, not duplicated');
      const rev1 = cat.revision;
      const dup = await s.reg('e1', { type: 'file', path: path.join(root, 'report.html') });
      t.check(dup.json.duplicate === true && dup.json.outputId === first.id, 'repeated source event is idempotent');
      await env.tick();
      cat = await s.cat();
      const polled = byTitle(cat, 'report.html');
      t.check(cat.revision === rev1 && polled.revisionObservedAt === enriched.revisionObservedAt && polled.contentRevision === enriched.contentRevision, 'unchanged rescan bumps nothing');
      await sleep(20);
      fs.writeFileSync(path.join(root, 'report.html'), HTML('report v2'));
      await env.tick();
      cat = await s.cat();
      const changed = byTitle(cat, 'report.html');
      t.check(changed.id === first.id && cat.outputs.length === 1, 'changed bytes keep the same ID');
      t.check(changed.revisionObservedAt > enriched.revisionObservedAt && changed.contentRevision !== enriched.contentRevision, 'changed bytes advance the revision');
      t.check(changed.owner === null && changed.provenance.strength === 'weak', 'new revision has no creator without new evidence');
      t.check(cat.revision === rev1 + 1, 'exactly one catalog revision for the change');
      const urls = {
        u1: 'https://example.com/a?x=1&y=2', u2: 'https://example.com/a?y=2&x=1', u3: 'https://example.com/b',
        u4: 'http://example.com/a?x=1&y=2', local: `http://127.0.0.1:${listener.port}/a?x=1&y=2`,
      };
      const ids = {};
      for (const [k, u] of Object.entries(urls)) ids[k] = (await s.reg(`url-${k}`, { type: 'url', url: u })).json.outputId;
      const again = await s.reg('url-u1-second-event', { type: 'url', url: urls.u1 });
      t.check(again.json.outputId === ids.u1 && again.json.created === false, 'same canonical URL with a new event maps to one ID');
      t.check(new Set(Object.values(ids)).size === 5, 'query order, path, scheme and local/deployed variants stay distinct');
      const stored = Object.values(env.state().outputs).find(o => o.id === ids.u2);
      t.check(stored.locator.url === urls.u2, 'query order and values preserved server-side');
      t.observe('ids', { file: first.id, urls: ids });
    } finally { await listener.kill(); await s.done(); }
  },

  async 'Registry::forget_remove'(t) {
    const s = await setup('fr', ['a']);
    const { env, root } = s;
    const file = path.join(root, 'a.html');
    try {
      // Unobservable is not removed: a pinned, viewed file whose folder becomes unreadable keeps its
      // availability, pin and default selection, with degraded discovery, until removal is confirmed.
      const sub = path.join(root, 'sub');
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, 'kept.html'), HTML('kept'));
      const k = (await s.reg('k1', { type: 'file', path: path.join(sub, 'kept.html') })).json;
      await s.put('session', k.outputId, k.catalogRevision);
      const k0 = await s.cat();
      fs.chmodSync(sub, 0o000);
      let during;
      try {
        await env.tick();
        await env.tick();
        during = await s.cat();
      } finally { fs.chmodSync(sub, 0o755); }
      const kept = during.outputs.find(o => o.id === k.outputId);
      t.check(kept && kept.availability.state === 'available' && during.selectedOutputId === k.outputId && during.resolutionReason === 'session_primary' && during.availability === 'available', 'EACCES on recheck keeps availability, pin and default selection');
      t.check(during.preferences.lastViewed === k0.preferences.lastViewed && during.discovery.state === 'degraded' && during.discovery.reasons.some(r => r.startsWith('scan_failed')), 'last-viewed unchanged and discovery reported degraded');
      fs.unlinkSync(path.join(sub, 'kept.html'));
      await env.tick();
      const gone = await s.cat();
      t.check(gone.outputs.find(o => o.id === k.outputId).availability.state === 'missing', 'a later successful check confirms removal -> missing');
      t.check((await env.req('DELETE', `/outputs/${k.outputId}`, { token: s.tok, body: { binding: { incarnation: s.inc }, expectedRevision: gone.revision } })).status === 200, 'cleanup: forget the removed file');
      const f = (await s.reg('f1', { type: 'file', path: file })).json;
      await s.put('project', f.outputId, f.catalogRevision);
      fs.unlinkSync(file);
      await env.tick();
      let cat = await s.cat();
      t.check(cat.selectedOutputId === f.outputId && cat.resolutionReason === 'project_primary' && cat.availability === 'missing', 'missing pin stays selected with its failure');
      const missingAt = byTitle(cat, 'a.html').revisionObservedAt;
      fs.writeFileSync(file, HTML('a'));
      await env.tick();
      cat = await s.cat();
      t.check(cat.availability === 'available' && byTitle(cat, 'a.html').revisionObservedAt === missingAt, 'restored identical bytes: available, same revision');
      const del = await env.req('DELETE', `/outputs/${f.outputId}`, { token: s.tok, body: { binding: { incarnation: s.inc }, expectedRevision: cat.revision } });
      t.check(del.status === 200, 'Forget accepted');
      cat = await s.cat();
      t.check(!cat.outputs.some(o => o.id === f.outputId) && cat.preferences.projectPrimary === null && cat.preferences.lastViewed === null, 'Forget clears the output and its references');
      await env.tick();
      const replay = await s.reg('f2', { type: 'file', path: file });
      t.check(replay.json.forgotten === true && replay.json.outputId === null, 'replayed evidence for the forgotten revision is suppressed');
      t.check((await s.cat()).outputs.length === 0, 'poll and replay do not resurrect');
      await env.restart();
      await env.tick();
      t.check((await s.cat()).outputs.length === 0, 'still forgotten after restart');
      fs.unlinkSync(file);
      fs.writeFileSync(file, HTML('a'));
      await env.tick();
      t.check((await s.cat()).outputs.length === 0, 'recreated identical bytes (timestamps only) stay forgotten');
      fs.writeFileSync(file, HTML('a, genuinely new'));
      await env.tick();
      cat = await s.cat();
      const reborn = byTitle(cat, 'a.html');
      t.check(reborn && reborn.id !== f.outputId && reborn.availability.state === 'available', 'a genuinely new revision is offered again');
    } finally { await s.done(); }
  },

  async 'Registry::selection_route'(t) {
    const s = await setup('sr', ['l', 'n']);
    const { env, root } = s;
    try {
      const callsBefore = t.context.spy.calls;
      const S = (await s.reg('S', { type: 'url', url: 'https://example.com/session-only' }, { visibility: 'session' })).json;
      const P = (await s.reg('P', { type: 'url', url: 'https://example.com/project' })).json;
      const L = (await s.reg('L', { type: 'file', path: path.join(root, 'l.html') })).json;
      await sleep(15);
      const N = (await s.reg('N', { type: 'file', path: path.join(root, 'n.html') })).json;
      let rev = (await s.cat()).revision;
      rev = (await s.put('project', P.outputId, rev)).json.revision;
      rev = (await s.put('session', S.outputId, rev)).json.revision;
      rev = (await s.view(L.outputId, 'rendered', rev)).json.revision;
      const steps = [];
      let cat = await s.cat();
      steps.push([cat.selectedOutputId === S.outputId, cat.resolutionReason]);
      t.check(cat.selectedOutputId === S.outputId && cat.resolutionReason === 'session_primary', 'session primary first');
      await s.clear('session', S.outputId, cat.revision);
      cat = await s.cat();
      t.check(cat.selectedOutputId === P.outputId && cat.resolutionReason === 'project_primary', 'then project primary');
      await s.clear('project', P.outputId, cat.revision);
      cat = await s.cat();
      t.check(cat.selectedOutputId === L.outputId && cat.resolutionReason === 'last_viewed', 'then last viewed');
      t.check(cat.preferences.lastViewed === L.outputId, 'clears did not write last-viewed');
      const sub = await s.env.subscribe(s.tok, s.inc);
      await env.tick();
      await env.tick();
      await sleep(300);
      sub.close();
      cat = await s.cat();
      t.check(cat.preferences.lastViewed === L.outputId, 'polling, scans and SSE did not write last-viewed');
      fs.unlinkSync(path.join(root, 'l.html'));
      await env.tick();
      cat = await s.cat();
      t.check(cat.selectedOutputId === N.outputId && cat.resolutionReason === 'session_newest' && cat.notices.includes('stale_last_viewed'), 'stale last-viewed falls through to newest attributed output with a notice');
      const pin = await s.put('session', L.outputId, cat.revision);
      t.check(pin.status === 200, 'an offline (missing) eligible output can be pinned');
      cat = await s.cat();
      t.check(cat.selectedOutputId === L.outputId && cat.resolutionReason === 'session_primary' && cat.availability === 'missing', 'offline pin remains selected with its failure');
      env.newSession('empty', s.other);
      const empty = (await env.catalog(s.tok, 'empty')).json;
      t.check(empty.selectedOutputId === null && empty.resolutionReason === 'empty' && empty.availability === 'empty' && empty.outputs.length === 0, 'empty context is an explicit empty descriptor');
      t.check(t.context.spy.calls > callsBefore, 'catalog responses come from the production resolver');
      t.observe('resolverCalls', t.context.spy.calls - callsBefore);
    } finally { await s.done(); }
  },

  async 'Registry::view_ack'(t) {
    const s = await setup('va', ['a', 'c']);
    const { env, root } = s;
    try {
      const A = (await s.reg('A', { type: 'file', path: path.join(root, 'a.html') })).json;
      const B = (await s.reg('B', { type: 'url', url: 'https://example.com/b' })).json;
      let r = await s.view(A.outputId, 'rendered', B.catalogRevision);
      t.check(r.status === 200 && r.json.lastViewedUpdated === true, 'rendered View updates last-viewed');
      let cat = await s.cat();
      t.check(cat.preferences.lastViewed === A.outputId && cat.selectedOutputId === A.outputId && cat.resolutionReason === 'last_viewed', 'reload resolves to the viewed output');
      for (const ack of ['failed', 'blocked', 'unknown']) {
        r = await s.view(B.outputId, ack, cat.revision);
        t.check(r.status === 200 && r.json.lastViewedUpdated === false, `${ack} View writes nothing`);
      }
      cat = await s.cat();
      t.check(cat.preferences.lastViewed === A.outputId, 'last-viewed unchanged by failed/blocked/unknown');
      for (const ack of ['bogus', undefined]) {
        r = await s.view(B.outputId, ack, cat.revision);
        t.check(r.status === 422 && r.json.error.code === 'invalid_acknowledgement', `acknowledgement ${ack} rejected`);
      }
      r = await s.view(B.outputId, 'external_launch', cat.revision);
      t.check(r.status === 200 && r.json.lastViewedUpdated && r.json.outcome === 'unknown', 'external launch records intent with unknown outcome');
      cat = await s.cat();
      t.check(cat.preferences.lastViewed === B.outputId, 'external launch updated last-viewed');
      const C = (await s.reg('C', { type: 'file', path: path.join(root, 'c.html') })).json;
      fs.unlinkSync(path.join(root, 'c.html'));
      await env.tick();
      cat = await s.cat();
      r = await s.put('session', C.outputId, cat.revision);
      cat = await s.cat();
      t.check(r.status === 200 && cat.preferences.lastViewed === C.outputId, 'pinning an offline output is an explicit view');
      const R = (await s.reg('R', { type: 'url', url: 'https://example.com/private' }, { visibility: 'session' })).json;
      await s.clear('session', C.outputId, (await s.cat()).revision);
      r = await s.view(R.outputId, 'rendered', (await s.cat()).revision);
      t.check(r.status === 200, 'private output viewed in its own session');
      env.newSession('s2', root);
      const other = (await env.catalog(s.tok, 's2')).json;
      t.check(!other.outputs.some(o => o.id === R.outputId) && other.selectedOutputId !== R.outputId, 'private last-viewed is not exposed elsewhere');
      t.check(other.notices.includes('stale_last_viewed'), 'other session sees only a stale notice');
      t.observe('otherSession', { selected: other.selectedOutputId, reason: other.resolutionReason, notices: other.notices });
    } finally { await s.done(); }
  },
};
