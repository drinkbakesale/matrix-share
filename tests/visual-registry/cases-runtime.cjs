'use strict';
// R3/R6: runtime ownership - verified pane ancestry, port/PID reuse, explicit detached
// registration, shared-root files and weak hints. Real tmux panes, real listeners, real ps/lsof.
const fs = require('fs');
const path = require('path');
const { makeEnv, mkdirs, HTML, tmpBase, paneListener, startListener, birthOf, waitFor, windowListener, closeWindow } = require('./harness.cjs');
const { createRunner, TIMEOUT_MS } = require('../../server/lib/visual/probes.js');

// Injection at the OS boundary only: per-PID birth shifts and parent removal in the process table.
function tableFaults() {
  const flags = { shift: new Map(), dropParent: new Set(), afterPortProbe: null, afterListenersProbe: null };
  const wrapSystem = sys => ({
    ...sys,
    // Race injection: run an action right after the real listener probe returns, i.e. between the
    // observation of a listener and the commit that records it.
    async listenersOnPort(port) {
      const r = await sys.listenersOnPort(port);
      if (flags.afterPortProbe) { const act = flags.afterPortProbe; flags.afterPortProbe = null; await act(); }
      return r;
    },
    async listeners(pids) {
      const r = await sys.listeners(pids);
      if (flags.afterListenersProbe) { const act = flags.afterListenersProbe; flags.afterListenersProbe = null; await act(); }
      return r;
    },
    async processTable() {
      const table = await sys.processTable();
      if (!flags.shift.size && !flags.dropParent.size) return table;
      const copy = new Map(table);
      for (const [pid, by] of flags.shift) {
        const p = table.get(pid);
        if (p) copy.set(pid, { ...p, start: p.start + by, birth: `${pid}@${p.start + by}` });
      }
      for (const pid of flags.dropParent) { const p = table.get(pid); if (p) copy.delete(p.ppid); }
      return copy;
    },
  });
  return { flags, wrapSystem };
}

const runtimeOutputs = env => Object.values(env.state().outputs).filter(o => o.locator.type === 'runtime');

module.exports = {
  async 'Registry::port_reuse'(t) {
    const { flags, wrapSystem } = tableFaults();
    const base = tmpBase('pr');
    const [root] = mkdirs(base, 'proj');
    const env = await makeEnv({ roots: [root], wrapSystem, tag: 'pr' });
    let unrelated = null;
    try {
      env.newSession('keep', root);
      const pane = await paneListener(env, 'web', root);
      const tok = await env.pair();
      const inc = (await env.catalog(tok, 'web')).json.binding.incarnation;
      await env.tick();
      let cat = (await env.catalog(tok, inc)).json;
      const auto = cat.outputs.find(o => o.kind === 'web' && o.title === `localhost:${pane.port}`);
      t.check(auto && auto.owner === 'this_session' && auto.provenance.strength === 'strong' && auto.availability.state === 'available', 'pane-descendant listener discovered as a session-owned runtime');
      const typed = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'dash', source: 'open' }, locator: { type: 'url', url: `http://127.0.0.1:${pane.port}/dash?tab=2` } } });
      t.check(typed.status === 201 && typed.json.eligible && typed.json.availability === 'available', 'typed URL on a verified descendant listener is available');
      const stored = env.state().outputs[typed.json.outputId];
      t.check(stored.locator.resource === '/dash?tab=2' && stored.locator.pid === pane.pid, 'meaningful path/query and exact process binding kept server-side');
      await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc }, scope: 'session', outputId: typed.json.outputId, expectedRevision: typed.json.catalogRevision } });
      // Replace the listener with an unrelated process on the same port.
      process.kill(pane.pid, 'SIGKILL');
      await waitFor(() => { try { process.kill(pane.pid, 0); return false; } catch { return true; } }, { what: 'pane listener exit' });
      unrelated = await startListener(base, { port: pane.port, cwd: root });
      await env.tick();
      cat = (await env.catalog(tok, inc)).json;
      const old = cat.outputs.find(o => o.id === typed.json.outputId);
      t.check(old.availability.state === 'offline' && old.availability.reason === 'process_gone_or_reused', 'old runtime offline after replacement');
      t.check(cat.selectedOutputId === typed.json.outputId && cat.availability === 'offline', 'pin keeps its failure, not retargeted');
      t.check(!runtimeOutputs(env).some(o => o.locator.pid === unrelated.pid && o.availability.state === 'available'), 'unrelated process never acquires the output');
      // A new explicit verified registration is a distinct record; the old binding stays dead.
      const explicit = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'reuse', source: 'detached' }, locator: { type: 'url', url: `http://127.0.0.1:${pane.port}/dash?tab=2` }, runtime: { pid: unrelated.pid, birth: birthOf(unrelated.pid) } } });
      t.check(explicit.status === 201 && explicit.json.outputId !== typed.json.outputId, 'explicit registration creates a distinct record');
      t.check(env.state().outputs[typed.json.outputId].availability.state === 'offline', 'old binding not revived');
      // Same PID, different start time.
      const pane2 = await paneListener(env, 'web2', root);
      const inc2 = (await env.catalog(tok, 'web2')).json.binding.incarnation;
      await env.tick();
      const r2 = runtimeOutputs(env).find(o => o.locator.pid === pane2.pid);
      t.check(r2 && r2.availability.state === 'available', 'second descendant runtime available');
      flags.shift.set(pane2.pid, 3);
      await env.tick();
      const after = env.state().outputs[r2.id];
      t.check(after.availability.state === 'offline' && after.availability.reason === 'process_gone_or_reused', 'same PID with a different birth invalidates the binding');
      t.observe('reuse', { port: pane.port, oldReason: old.availability.reason, birthReason: after.availability.reason, incarnations: [inc, inc2].length });
      // Races: the owning pane closes between observing the listener and committing it. The
      // session lives on in another window and the listener survives as an orphan, so only a
      // commit-time ancestry check against CURRENT panes can tell.
      env.newSession('race', root);
      const incR = (await env.catalog(tok, 'race')).json.binding.incarnation;
      const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
      const w1 = await windowListener(env, 'race', root);
      flags.afterPortProbe = () => closeWindow(env, w1);
      const raced = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: incR }, event: { id: 'race-reg', source: 'open' }, locator: { type: 'url', url: `http://127.0.0.1:${w1.port}/race` } } });
      t.check(alive(w1.pid), 'registration race: the listener survived its pane (orphan)');
      t.check(raced.status === 201 && !raced.json.eligible && raced.json.availability === 'unconfirmed', 'registration race: an orphaned listener is not recorded as session-owned');
      t.check(!runtimeOutputs(env).some(o => o.locator.pid === w1.pid), 'registration race: no runtime bound to the orphan');
      const w2 = await windowListener(env, 'race', root);
      flags.afterListenersProbe = () => closeWindow(env, w2);
      await env.tick();
      t.check(alive(w2.pid) && !runtimeOutputs(env).some(o => o.locator.pid === w2.pid && o.availability.state === 'available'), 'collector race: pane closed between probe and commit -> nothing available is recorded');
      const w3 = await windowListener(env, 'race', root);
      await env.tick();
      const kept = runtimeOutputs(env).find(o => o.locator.pid === w3.pid);
      t.check(kept && kept.availability.state === 'available' && kept.ownerIncarnation === incR, 'a verified window listener is available while its pane exists');
      await closeWindow(env, w3);
      await env.tick();
      const orphaned = env.state().outputs[kept.id];
      t.check(alive(w3.pid) && orphaned.availability.state === 'offline' && orphaned.availability.reason === 'owner_pane_gone', 'existing runtime turns offline when its pane closes, though the session and listener live on');
      const view = (await env.catalog(tok, incR)).json;
      t.check(!view.outputs.some(o => o.id === kept.id && o.availability.state === 'available'), 'catalog no longer offers the orphan as available');
      t.observe('races', { registration: raced.json.availability, retained: orphaned.availability });
    } finally {
      if (unrelated) await unrelated.kill();
      await env.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  },

  async 'Registry::listener_ancestry'(t) {
    const { flags, wrapSystem } = tableFaults();
    const calls = [];
    const realRun = createRunner();
    const run = (file, args, o) => {
      const rec = { file, args: [...args], ms: null };
      calls.push(rec);
      const started = Date.now();
      return realRun(file, args, o).finally(() => { rec.ms = Date.now() - started; });
    };
    const base = tmpBase('la');
    const [root] = mkdirs(base, 'proj');
    const env = await makeEnv({ roots: [root], wrapSystem, systemOptions: { run }, tag: 'la' });
    let stranger = null;
    try {
      env.newSession('keep', root);
      const pane = await paneListener(env, 'p', root);
      stranger = await startListener(base, { cwd: root });
      const tok = await env.pair();
      const inc = (await env.catalog(tok, 'p')).json.binding.incarnation;
      const reg = (id, port) => env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id, source: 'open' }, locator: { type: 'url', url: `http://127.0.0.1:${port}/` } } });
      const mine = await reg('mine', pane.port);
      const theirs = await reg('theirs', stranger.port);
      t.check(mine.json.eligible && mine.json.availability === 'available', 'verified pane descendant is confidently session-owned');
      t.check(!theirs.json.eligible && theirs.json.availability === 'unconfirmed', 'non-descendant with a similar cwd stays an ineligible hint');
      await env.tick();
      const avail = runtimeOutputs(env).filter(o => o.availability.state === 'available').map(o => o.locator.pid);
      t.check(avail.length > 0 && avail.every(pid => pid === pane.pid), 'collector attributes only the descendant');
      const cat = (await env.catalog(tok, inc)).json;
      t.check(cat.candidates.some(o => o.id === theirs.json.outputId && o.availability.reason === 'ownership_unverified'), 'hint listed as a candidate with its reason');
      // A6-1: ownership is bound to the exact address, port and PID/birth. A session descendant and
      // an unrelated process share one port on the two loopback families, in both directions.
      const count = () => Object.keys(env.state().outputs).length;
      const bracket = a => (a.includes(':') ? `[${a}]` : a);
      const families = [];
      for (const [i, dir] of [{ mine: '127.0.0.1', theirs: '::1' }, { mine: '::1', theirs: '127.0.0.1' }].entries()) {
        const own = await paneListener(env, `fam${i}`, root, { hosts: dir.mine });
        const incF = (await env.catalog(tok, `fam${i}`)).json.binding.incarnation;
        const other = await startListener(base, { port: own.port, hosts: dir.theirs, cwd: root });
        try {
          const url = a => `http://${bracket(a)}:${own.port}/dash`;
          const post = (id, a, runtime) => env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: incF }, event: { id: `${id}-${i}`, source: runtime ? 'detached' : 'open' }, locator: { type: 'url', url: url(a) }, ...(runtime ? { runtime } : {}) } });
          const inferredOther = await post('inf-other', dir.theirs);
          t.check(inferredOther.status === 201 && !inferredOther.json.eligible && inferredOther.json.availability === 'unconfirmed', `inferred ${dir.theirs} registration stays ineligible while only an unrelated process serves it`);
          t.check(!runtimeOutputs(env).some(o => o.locator.address === dir.theirs && o.locator.port === own.port && o.locator.pid === own.pid), `no ${dir.theirs} record carries the ${dir.mine} listener's PID`);
          const before = count();
          const lie = await post('det-lie', dir.theirs, { pid: own.pid, birth: birthOf(own.pid) });
          t.check(lie.status === 422 && lie.json.error.code === 'ownership_mismatch' && count() === before, `detached ${dir.theirs} claim with the ${dir.mine} PID is rejected without publication`);
          const right = await post('inf-mine', dir.mine);
          const rightRec = env.state().outputs[right.json.outputId];
          t.check(right.json.eligible && right.json.availability === 'available' && rightRec.locator.address === dir.mine && rightRec.locator.pid === own.pid, `inferred ${dir.mine} registration on the descendant succeeds`);
          const explicit = await post('det-right', dir.theirs, { pid: other.pid, birth: birthOf(other.pid) });
          const explicitRec = env.state().outputs[explicit.json.outputId];
          t.check(explicit.status === 201 && explicit.json.eligible && explicitRec.locator.address === dir.theirs && explicitRec.locator.pid === other.pid, `explicit ${dir.theirs} ownership by its real process succeeds`);
          await env.tick();
          t.check(env.state().outputs[right.json.outputId].availability.state === 'available' && env.state().outputs[explicit.json.outputId].availability.state === 'available', 'collector recheck keeps both exact-address owners available');
          t.check(!runtimeOutputs(env).some(o => o.locator.pid === own.pid && o.locator.address === dir.theirs), 'collector never records the descendant under the other address');
          families.push({ mine: dir.mine, other: inferredOther.json.availability, lie: lie.status });
        } finally { await other.kill(); }
      }
      t.observe('address_families', families);

      // Recheck: the same PID/birth listens on both families; its IPv4 socket closes. The IPv4
      // record turns offline in place (no retargeting to ::1) and its pin survives.
      const dual = await paneListener(env, 'dual', root, { hosts: '127.0.0.1,::1' });
      const incD = (await env.catalog(tok, 'dual')).json.binding.incarnation;
      const v4 = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: incD }, event: { id: 'dual-v4', source: 'open' }, locator: { type: 'url', url: `http://127.0.0.1:${dual.port}/v4` } } });
      const v6 = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: incD }, event: { id: 'dual-v6', source: 'open' }, locator: { type: 'url', url: `http://[::1]:${dual.port}/v6` } } });
      t.check(v4.json.eligible && v6.json.eligible, 'one process serving both families owns both exact endpoints');
      const catD = (await env.catalog(tok, incD)).json;
      const pinD = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: incD }, scope: 'session', outputId: v4.json.outputId, expectedRevision: catD.revision } });
      t.check(pinD.status === 200, 'IPv4 endpoint pinned as the session primary');
      process.kill(dual.pid, 'SIGUSR2');
      await waitFor(async () => !(await env.system.listenersOnPort(dual.port)).some(l => l.address === '127.0.0.1'), { what: 'IPv4 socket closed' });
      await env.tick();
      const goneV4 = env.state().outputs[v4.json.outputId];
      const keptV6 = env.state().outputs[v6.json.outputId];
      t.check(goneV4.availability.state === 'offline' && goneV4.availability.reason === 'listener_gone', 'old IPv4 endpoint offline although the same PID/birth still listens on ::1');
      t.check(goneV4.locator.address === '127.0.0.1' && goneV4.locator.pid === dual.pid && keptV6.availability.state === 'available', 'the record is not retargeted; the IPv6 endpoint stays available');
      const afterD = (await env.catalog(tok, incD)).json;
      t.check(afterD.selectedOutputId === v4.json.outputId && afterD.availability === 'offline', 'pin keeps the offline IPv4 output, not the other address');

      // Unsupported loopback aliases are refused, never rewritten to 127.0.0.1.
      const beforeAlias = count();
      const aliasRes = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc }, event: { id: 'alias-127-0-0-2', source: 'open' }, locator: { type: 'url', url: `http://127.0.0.2:${pane.port}/` } } });
      t.check(aliasRes.status === 422 && aliasRes.json.error.code === 'unsupported_loopback' && count() === beforeAlias, '127.0.0.2 is refused as an unsupported loopback alias without publication');


      flags.dropParent.add(pane.pid);
      const noChain = await reg('mine-broken-chain', pane.port);
      flags.dropParent.clear();
      t.check(!noChain.json.eligible, 'missing ancestry -> unknown ownership, not attributed');
      const sh = Object.values(env.state().sessions).length && (await env.system.processTable()).get(pane.pid).ppid;
      flags.shift.set(sh, 100000); // the parent now "started" after its child: a reused PID
      const reused = await reg('mine-reused-parent', pane.port);
      flags.shift.clear();
      t.check(!reused.json.eligible, 'parent birth mismatch -> not attributed');

      const lsof = calls.filter(c => c.file === 'lsof');
      t.check(calls.every(c => Array.isArray(c.args) && ['tmux', 'ps', 'lsof'].includes(c.file)), 'fixed executables with array argv');
      t.check(lsof.length > 0 && lsof.every(c => c.args.some(a => /^-iTCP(:\d{1,5})?$/.test(a)) && !c.args.some(a => /^-iTCP:\d+-\d+/.test(a))), 'no port-range probing');
      t.check(lsof.every(c => c.args.includes('-p') || c.args.some(a => /^-iTCP:\d{1,5}$/.test(a))), 'lsof scoped to known PIDs or one known port');
      t.check(TIMEOUT_MS === 2000 && calls.every(c => c.ms !== null && c.ms < 2000), 'every probe finished inside the 2 s bound');
      t.observe('probes', { count: calls.length, maxMs: Math.max(...calls.map(c => c.ms)), lsofSamples: lsof.slice(0, 3).map(c => c.args.join(' ')) });
    } finally {
      if (stranger) await stranger.kill();
      await env.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  },

  async 'Registry::detached_registration'(t) {
    const base = tmpBase('dr');
    const [root, other] = mkdirs(base, 'proj', 'other');
    const env = await makeEnv({ roots: [root, other], tag: 'dr' });
    let d = null; let d2 = null;
    try {
      env.newSession('s', root);
      env.newSession('o', other);
      const admin = await env.pair();
      const c = (await env.catalog(admin, 's')).json;
      const o = (await env.catalog(admin, 'o')).json;
      const producer = await env.pair(['visual:produce'], [c.projectId]);
      const wrongScope = await env.pair(['visual:produce'], [o.projectId]);
      d = await startListener(base);
      const body = (id, runtime) => ({ binding: { incarnation: c.binding.incarnation }, event: { id, source: 'detached' }, locator: { type: 'url', url: `http://127.0.0.1:${d.port}/app` }, runtime });
      const ok = await env.req('POST', '/outputs', { token: producer, body: body('d1', { pid: d.pid, birth: birthOf(d.pid) }) });
      t.check(ok.status === 201 && ok.json.eligible && ok.json.availability === 'available', 'verified explicit association accepted');
      let cat = (await env.catalog(admin, c.binding.incarnation)).json;
      const rec = cat.outputs.find(x => x.id === ok.json.outputId);
      t.check(rec.provenance.explicit === true && rec.provenance.source === 'detached', 'labelled explicit, not inferred ancestry');
      const wrongBirth = await env.req('POST', '/outputs', { token: producer, body: body('d2', { pid: d.pid, birth: `${d.pid}@1` }) });
      const notListening = await env.req('POST', '/outputs', { token: producer, body: body('d3', { pid: process.pid, birth: birthOf(process.pid) }) });
      t.check(wrongBirth.status === 422 && notListening.status === 422 && wrongBirth.json.error.code === 'ownership_mismatch', 'false ownership facts rejected');
      const scoped = await env.req('POST', '/outputs', { token: wrongScope, body: body('d4', { pid: d.pid, birth: birthOf(d.pid) }) });
      t.check(scoped.status === 403 && scoped.json.error.code === 'scope_denied', 'producer outside its project scope gets 403');
      const port = d.port;
      await d.kill(); d = null;
      d2 = await startListener(base, { port });
      await env.tick();
      cat = (await env.catalog(admin, c.binding.incarnation)).json;
      t.check(cat.outputs.find(x => x.id === ok.json.outputId).availability.state === 'offline', 'port reuse invalidates the explicit association');
      t.observe('detached', { ok: ok.status, wrongBirth: wrongBirth.status, notListening: notListening.status, wrongScope: scoped.status });
    } finally {
      if (d) await d.kill();
      if (d2) await d2.kill();
      await env.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  },

  async 'Registry::shared_and_quoted'(t) {
    const base = tmpBase('sq');
    const [root] = mkdirs(base, 'proj');
    const env = await makeEnv({ roots: [root], tag: 'sq' });
    let q = null;
    try {
      q = await startListener(base, { cwd: root });
      fs.writeFileSync(path.join(root, 'page.html'), HTML('page'));
      fs.writeFileSync(path.join(root, 'README.md'), `Open http://127.0.0.1:${q.port}/quoted to see it.\n`);
      env.newSession('s1', root);
      env.newSession('s2', root);
      const tok = await env.pair();
      const inc1 = (await env.catalog(tok, 's1')).json.binding.incarnation;
      const inc2 = (await env.catalog(tok, 's2')).json.binding.incarnation;
      await env.tick();
      const c1 = (await env.catalog(tok, inc1)).json;
      const c2 = (await env.catalog(tok, inc2)).json;
      const p1 = c1.outputs.find(o => o.title === 'page.html');
      const p2 = c2.outputs.find(o => o.title === 'page.html');
      t.check(p1 && p2 && p1.id === p2.id && p1.visibility === 'project' && p1.owner === null, 'shared-root file is project-level with no guessed creator');
      t.check(!c1.outputs.some(o => o.title === 'README.md'), 'README itself is not an output');
      const hint = (id, url) => env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc1 }, event: { id, source: 'hint' }, strength: 'hint', locator: { type: 'url', url } } });
      const quoted = await hint('quoted', `http://127.0.0.1:${q.port}/quoted`);
      const bare = await hint('bare', `http://127.0.0.1:${q.port}`);
      t.check(!quoted.json.eligible && !bare.json.eligible, 'quote and bare port remain ineligible hints');
      const cat = (await env.catalog(tok, inc1)).json;
      const pin = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc1 }, scope: 'session', outputId: quoted.json.outputId, expectedRevision: cat.revision } });
      t.check(pin.status === 422 && pin.json.error.code === 'not_selectable', 'a hint cannot become a primary');
      t.check(cat.selectedOutputId !== quoted.json.outputId && cat.selectedOutputId !== bare.json.outputId, 'hints never selected by default');
      // The other session of the same project sees the same hints as ineligible project candidates.
      const other = (await env.catalog(tok, inc2)).json;
      const seen = id => other.candidates.find(o => o.id === id);
      t.check(seen(quoted.json.outputId) && seen(bare.json.outputId) && seen(quoted.json.outputId).visibility === 'project' && seen(quoted.json.outputId).owner === null && !seen(quoted.json.outputId).eligible,
        'a hint registered from s1 is an ineligible, ownerless project candidate in s2');
      t.check(!other.outputs.some(o => o.id === quoted.json.outputId || o.id === bare.json.outputId) && other.selectedOutputId !== quoted.json.outputId, 'hints are not outputs or defaults in s2 either');
      const pin2 = await env.req('PUT', '/primary', { token: tok, body: { binding: { incarnation: inc2 }, scope: 'project', outputId: quoted.json.outputId, expectedRevision: other.revision } });
      t.check(pin2.status === 422 && pin2.json.error.code === 'not_selectable', 'and cannot be pinned from s2');
      t.check(!runtimeOutputs(env).some(o => o.locator.port === q.port && o.availability.state === 'available'), 'no available owned runtime from a quote or port');
      const pane = await paneListener(env, 's3', root);
      const inc3 = (await env.catalog(tok, 's3')).json.binding.incarnation;
      const strong = await env.req('POST', '/outputs', { token: tok, body: { binding: { incarnation: inc3 }, event: { id: 'strong', source: 'open' }, locator: { type: 'url', url: `http://127.0.0.1:${pane.port}/` } } });
      t.check(strong.json.eligible && strong.json.availability === 'available', 'available strong evidence still registers');
      t.observe('hints', { quoted: quoted.json.availability, bare: bare.json.availability, strong: strong.json.availability });
    } finally {
      if (q) await q.kill();
      await env.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
};
