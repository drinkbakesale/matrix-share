'use strict';
// Independent background discovery. Every tick (5 s by default, never overlapping) covers ALL
// live sessions, not whichever one a desktop happens to show:
//   1. record a project context for each live session;
//   2. ingest the visual hook spool (never the e-ink spool);
//   3. find listeners owned by verified pane descendants, and re-check every known runtime
//      binding (a gone or reused port/PID makes the old record offline; it is never retargeted);
//   4. reconcile registered project roots with the bounded scanner and re-check known files
//      (removed -> missing, changed bytes -> new revision of the same output).
// A failure in any step keeps every known output and preference and reports degraded/partial
// health with reasons; it never produces a healthy empty catalog.

const fs = require('fs');
const path = require('path');
const { descendantsOf, verifiedAncestry, servesAddress, loopbackOf } = require('./probes');
const { inspectFile } = require('./locators');
const records = require('./records');

const SPOOL_BATCH = 50;
const RECHECK_BATCH = 200;

function createCollector({ registry, scanner, spoolDir, intervalMs = 5000, now = Date.now, log = () => {} }) {
  let timer = null;
  let running = null;
  let recheckCursor = 0;
  const spoolCap = { id: 'spool', perms: ['visual:produce'], projects: '*', sessions: null, producerId: 'hook-spool' };
  const stats = { ticks: 0, overlapsSkipped: 0, lastTickMs: 0 };

  async function ingestSpool(counters, reasons) {
    let names = [];
    try { names = fs.readdirSync(spoolDir).filter(n => n.endsWith('.json')).sort().slice(0, SPOOL_BATCH); } catch { return; }
    for (const name of names) {
      const p = path.join(spoolDir, name);
      let body;
      try { body = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { try { fs.unlinkSync(p); } catch { /* gone */ } counters.spoolRejected += 1; continue; }
      try {
        await registry.register(spoolCap, body);
        counters.spoolAccepted += 1;
      } catch (e) {
        if (e.status === 503) { reasons.add('spool_retry_later'); break; } // keep it for the next tick
        if (e.code === 'stale_binding') counters.staleEvidence += 1; else counters.spoolRejected += 1;
      }
      try { fs.unlinkSync(p); } catch { /* gone */ }
    }
  }

  // Claude Code itself listens on a random loopback port (its own IDE/extension channel). That port
  // is part of every session's process tree but is not an app the session made: it answers 404 and
  // showed up as a blank "localhost:<port>" tab in every session. The native CLI reports its version
  // ("2.1.327") as its command name; older installs report "claude".
  const isClaudeCli = command => typeof command === 'string' && /^(claude|\d+\.\d+\.\d+)$/.test(command);

  function runtimeObservations(snap, listeners, excluded) {
    const out = [];
    for (const s of snap.sessions) {
      const roots = s.panes.filter(p => p.birth).map(p => ({ pid: p.pid, birth: p.birth }));
      const family = descendantsOf(snap.table, roots.map(r => r.pid));
      for (const l of listeners) {
        if (!family.has(l.pid) || excluded.includes(l.port) || isClaudeCli(l.command)) continue;
        const address = loopbackOf(l);
        if (!address) continue; // family unknown: never guess which loopback it serves
        const proc = snap.table.get(l.pid);
        if (!proc || !verifiedAncestry(snap.table, l.pid, proc.birth, roots)) continue;
        out.push({ live: s, obs: {
          kind: 'web', variant: 'local', visibility: 'session', ownerIncarnation: s.incarnation,
          locator: { type: 'runtime', address, port: l.port, resource: '/', pid: l.pid, birth: proc.birth },
          revision: proc.birth, provenance: { source: 'listener', strength: 'strong', ancestry: true },
          availability: { state: 'available', reason: null },
        } });
      }
    }
    return out;
  }

  async function tickOnce() {
    const t0 = now();
    const reasons = new Set();
    const counters = { sessions: 0, listeners: 0, filesSeen: 0, filesInspected: 0, spoolAccepted: 0, spoolRejected: 0, staleEvidence: 0, runtimeChecked: 0 };
    let snap;
    try {
      snap = await registry.snapshot();
    } catch (e) {
      registry.setHealth({ state: 'degraded', lastSuccessAt: registry.health.lastSuccessAt, counters, reasons: [`probe_unavailable:${e.code || 'error'}`] });
      return;
    }
    counters.sessions = snap.sessions.length;
    // Sessions are on record but tmux shows none: the source of truth may be unreachable (its server
    // died), which is not the same as "nothing to show". Say so instead of reporting a healthy empty.
    if (snap.sessions.length === 0 && Object.keys(registry.store.current().sessions).length > 0) reasons.add('tmux_no_sessions');

    // 1. contexts for every live session, selected or not.
    await registry.write(async draft => {
      let changed = false;
      for (const s of snap.sessions) if (registry.ensureContext(draft, s).created) changed = true;
      return { commit: changed };
    });

    // 2. hook spool.
    if (spoolDir) await ingestSpool(counters, reasons);

    // 3. runtimes: candidate PIDs (pane families plus every PID a known runtime is bound to).
    // Listener ownership itself is established inside the commit below, from fresh probes.
    const excluded = registry.excludedPorts;
    const state = registry.store.current();
    const pids = new Set(Object.values(state.outputs).filter(o => o.locator.type === 'runtime' && o.locator.birth !== 'unbound').map(o => o.locator.pid));
    for (const s of snap.sessions) for (const pid of descendantsOf(snap.table, s.panes.filter(p => p.birth).map(p => p.pid))) pids.add(pid);

    // 4. files: bounded reconciliation of registered roots that have a live session.
    const liveProjects = new Set();
    for (const s of snap.sessions) { const rec = state.sessions[s.incarnation]; if (rec) liveProjects.add(rec.projectId); }
    const rootToProject = new Map();
    for (const p of Object.values(state.projects)) if (p.kind === 'root' && liveProjects.has(p.id)) rootToProject.set(p.root, p.id);
    const scan = scanner.tick([...rootToProject.keys()]);
    for (const part of scan.partial) reasons.add(`partial:${part.reason}`);
    // Unreadable roots/directories/entries: degraded (never a successful complete reconciliation).
    for (const f of scan.failures) reasons.add(`scan_failed:${f.reason}`);
    counters.filesSeen = scan.files.length;
    const knownByPath = new Map();
    for (const o of Object.values(state.outputs)) if (o.locator.type === 'file' && o.visibility === 'project') knownByPath.set(`${o.projectId}|${o.locator.path}`, o);
    const fileObs = [];
    const deadline = t0 + scanner.limits.timeBudgetMs * 2;
    for (const f of scan.files) {
      if (now() > deadline) { reasons.add('partial:inspect_budget'); break; }
      const projectId = rootToProject.get(f.root);
      let real;
      try { real = fs.realpathSync(f.path); } catch { continue; }
      const known = knownByPath.get(`${projectId}|${real}`);
      // A record from before creation dates were stored (birthtimeMs undefined) is inspected once even
      // when size and mtime are unchanged, so its dates are backfilled.
      if (known && known.stat && known.stat.size === f.size && known.stat.mtimeMs === f.mtimeMs && known.stat.birthtimeMs !== undefined && known.availability.state === 'available') {
        registry.observed.set(known.id, now());
        continue;
      }
      try {
        const info = await inspectFile(f.path, { scopes: [f.root] });
        counters.filesInspected += 1;
        fileObs.push({ projectId, info });
      } catch { /* unsupported or vanished: not an output */ }
    }
    // Re-check known files round-robin (removed -> missing; changed bytes -> new revision).
    const fileOutputs = Object.values(state.outputs).filter(o => o.locator.type === 'file');
    const batch = fileOutputs.slice(recheckCursor, recheckCursor + RECHECK_BATCH);
    recheckCursor = fileOutputs.length ? (recheckCursor + RECHECK_BATCH) % fileOutputs.length : 0;
    const fileChecks = [];
    for (const o of batch) {
      if (now() > deadline) { reasons.add('partial:recheck_budget'); break; }
      let st = null;
      // Only a confirmed absence (ENOENT/ENOTDIR) marks a file missing. Any other failure to observe
      // it (permissions, I/O, hashing) leaves the record exactly as it was and degrades discovery.
      let statError = null;
      try { st = fs.statSync(o.locator.path); } catch (e) { st = null; statError = e.code; }
      if (!st) {
        if (statError === 'ENOENT' || statError === 'ENOTDIR') fileChecks.push({ id: o.id, missing: true });
        else reasons.add('scan_failed:recheck_unreadable');
        continue;
      }
      if (o.stat && o.stat.size === st.size && o.stat.mtimeMs === st.mtimeMs && o.stat.birthtimeMs !== undefined) { fileChecks.push({ id: o.id, same: true }); continue; }
      const scope = path.dirname(o.locator.path);
      try { fileChecks.push({ id: o.id, info: await inspectFile(o.locator.path, { scopes: [scope] }) }); } catch {
        let gone = false;
        try { fs.lstatSync(o.locator.path); } catch (e) { gone = e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
        if (gone) fileChecks.push({ id: o.id, missing: true }); else reasons.add('scan_failed:recheck_unreadable');
      }
    }

    // Apply everything in one serialized commit. Runtime ownership is re-established here: listeners
    // are probed first and a fresh (non-coalesced) snapshot taken afterwards, so a session runtime is
    // upserted or kept available only while its exact PID/birth owns the port AND descends from a
    // current pane of its session in that snapshot.
    const t = now();
    await registry.write(async draft => {
      let listeners = null;
      try { listeners = await registry.system.listeners([...pids]); } catch (e) { reasons.add(`listener_probe:${e.code || 'error'}`); }
      let fresh = null;
      try { fresh = await registry.snapshot({ fresh: true }); } catch { reasons.add('probe_unavailable'); }
      counters.listeners = listeners ? listeners.length : 0;
      const bySession = new Map(fresh ? fresh.sessions.map(s => [s.incarnation, s]) : []);
      let changed = false;
      if (listeners && fresh) {
        for (const { live, obs } of runtimeObservations(fresh, listeners, excluded)) {
          if (!draft.sessions[live.incarnation]) continue;
          // One listener is one app. When the session already registered it under an explicit
          // resource (for example /app?x=1), the bare-root discovery of the same process is not a
          // second output.
          const l = obs.locator;
          const registered = Object.values(draft.outputs).some(o => o.locator.type === 'runtime' && o.ownerIncarnation === live.incarnation
            && o.locator.port === l.port && o.locator.birth === l.birth && o.locator.address === l.address && o.locator.resource !== l.resource);
          if (registered) continue;
          const r = records.upsert(draft, { ...obs, projectId: draft.sessions[live.incarnation].projectId, now: t });
          if (r.changed) changed = true;
          if (r.output) registry.observed.set(r.output.id, t);
        }
        for (const o of Object.values(draft.outputs)) {
          if (o.locator.type !== 'runtime' || o.locator.birth === 'unbound') continue;
          // Registered before Claude's own port was excluded: not an app, so it is removed.
          if (!o.provenance.explicit && listeners.some(l => l.pid === o.locator.pid && l.port === o.locator.port && isClaudeCli(l.command))) {
            records.forget(draft, o, t); changed = true; continue;
          }
          counters.runtimeChecked += 1;
          const proc = fresh.table.get(o.locator.pid);
          const owns = listeners.some(l => l.pid === o.locator.pid && l.port === o.locator.port && servesAddress(l, o.locator.address));
          const owner = bySession.get(o.ownerIncarnation);
          const panes = owner ? owner.panes.filter(p => p.birth).map(p => ({ pid: p.pid, birth: p.birth })) : [];
          let state = 'available'; let reason = null;
          if (!proc || proc.birth !== o.locator.birth) { state = 'offline'; reason = 'process_gone_or_reused'; }
          else if (!owns) { state = 'offline'; reason = 'listener_gone'; }
          else if (!o.provenance.explicit && !owner) { state = 'offline'; reason = 'session_ended'; }
          else if (!o.provenance.explicit && !verifiedAncestry(fresh.table, o.locator.pid, o.locator.birth, panes)) { state = 'offline'; reason = 'owner_pane_gone'; }
          if (records.setAvailability(draft, o, state, reason, t)) changed = true;
        }
      }
      for (const { projectId, info } of fileObs) {
        if (!draft.projects[projectId]) continue;
        const prior = Object.values(draft.outputs).find(o => o.projectId === projectId && o.visibility === 'project' && o.locator.type === 'file' && o.locator.path === info.path);
        // Same bytes keep their validated creator; new bytes have none until evidence arrives.
        const creator = prior && prior.creator && prior.creator.revision === info.fingerprint ? prior.creator : null;
        const r = records.upsert(draft, { projectId, visibility: 'project', ownerIncarnation: null, kind: info.kind, variant: 'local',
          locator: { type: 'file', path: info.path }, mime: info.mime, active: info.active, revision: info.fingerprint, creator,
          provenance: creator ? prior.provenance : { source: 'reconcile', strength: 'weak' }, availability: { state: 'available', reason: null }, now: t });
        if (r.output) { if (records.setStat(draft, r.output, info, { silent: r.created || r.changed })) changed = true; registry.observed.set(r.output.id, t); }
        if (r.changed) changed = true;
      }
      for (const c of fileChecks) {
        const o = draft.outputs[c.id];
        if (!o) continue;
        if (c.missing) { if (records.setAvailability(draft, o, 'missing', 'file_removed', t)) changed = true; continue; }
        if (c.same) { registry.observed.set(o.id, t); if (o.availability.state === 'missing' && records.setAvailability(draft, o, 'available', null, t)) changed = true; continue; }
        const creator = o.creator && o.creator.revision === c.info.fingerprint ? o.creator : null;
        const tomb = draft.tombstones[o.dedupKey];
        if (tomb && tomb.revision === c.info.fingerprint) continue;
        const r = records.upsert(draft, { projectId: o.projectId, visibility: o.visibility, ownerIncarnation: o.ownerIncarnation, kind: c.info.kind, variant: 'local',
          locator: o.locator, mime: c.info.mime, active: c.info.active, revision: c.info.fingerprint, creator,
          provenance: creator ? o.provenance : { ...o.provenance, strength: o.provenance.strength === 'hint' ? 'hint' : 'weak' },
          availability: { state: o.availability.state === 'unconfirmed' ? 'unconfirmed' : 'available', reason: o.availability.state === 'unconfirmed' ? o.availability.reason : null }, now: t });
        if (r.output && records.setStat(draft, r.output, c.info, { silent: r.created || r.changed })) changed = true;
        if (r.changed) changed = true;
      }
      return { commit: changed };
    });

    const degraded = [...reasons].some(r => !r.startsWith('partial:'));
    const partial = [...reasons].some(r => r.startsWith('partial:'));
    registry.setHealth({
      state: degraded ? 'degraded' : (partial ? 'partial' : 'healthy'),
      lastSuccessAt: degraded ? registry.health.lastSuccessAt : now(),
      counters: { ...counters, ...scan.counters, tickMs: now() - t0 },
      reasons: [...reasons],
    });
  }

  function tick() {
    if (running) { stats.overlapsSkipped += 1; return running; }
    stats.ticks += 1;
    const started = now();
    running = tickOnce().catch(e => {
      log(`[visual] collector tick failed: ${e.code || e.name}`);
      registry.setHealth({ state: 'degraded', lastSuccessAt: registry.health.lastSuccessAt, counters: {}, reasons: [`collector_error:${e.code || 'error'}`] });
    }).finally(() => { stats.lastTickMs = now() - started; running = null; });
    return running;
  }

  function start() {
    if (timer) return;
    timer = setInterval(tick, intervalMs);
    timer.unref();
    setImmediate(tick);
  }

  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (running) await running.catch(() => {});
  }

  return { start, stop, tick, stats };
}

module.exports = { createCollector };
