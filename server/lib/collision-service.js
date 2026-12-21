'use strict';
// The server's view of same-file collisions: the journal of recent successful edits, reduced to
// stable session-pair collisions between sessions that are still open, plus the handoff
// operations and how healthy the evidence is. Pure reading: nothing here ever edits the journal.
//
// A collision is a pair of live sessions that edited at least one of the same files (same git
// repository, same relative path) inside the recent window. Each shared file carries its own
// relation, because one pair can overlap in the same worktree on one file and across worktrees on
// another: "colliding now" or "will conflict at merge". The revision changes whenever either
// session edits a shared file again, so a dismissal only hides the revision the user saw.

const crypto = require('crypto');
const core = require('./collision-core');
const { createStore, WINDOW_MS } = require('./collision-store');
const { createHandoffManager } = require('./collision-handoff');

const sha1 = s => crypto.createHash('sha1').update(String(s)).digest('hex');
const RECENT_OPS_MS = 24 * 3600 * 1000;

function createCollisionService({ home, linksDir, tmux, relay, now = Date.now, windowMs = WINDOW_MS, noteDeadlineMs = 5 * 60 * 1000, log = () => {}, store = createStore({ home }) }) {
  async function snapshotAll() {
    const t = now();
    const { events, stats } = store.readEvents({ now: t, windowMs });
    const files = core.groupByFile(events);
    const links = core.readLinks(linksDir);
    // Only sessions that share a file with another session need a liveness check.
    const wanted = new Map();
    for (const f of files.values()) if (f.sessions.size > 1) for (const s of f.sessions.values()) wanted.set(s.sessionId, s.last);
    const states = await core.resolveStates(wanted, links, tmux, null);
    const pairs = new Map();
    for (const f of files.values()) {
      const live = [...f.sessions.values()].filter(s => states.has(s.sessionId) && states.get(s.sessionId).state !== 'dead')
        .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1));
      for (let i = 0; i < live.length; i += 1) for (let j = i + 1; j < live.length; j += 1) {
        const key = `${f.repoKey}\u0000${live[i].sessionId}\u0000${live[j].sessionId}`;
        if (!pairs.has(key)) pairs.set(key, { repoKey: f.repoKey, a: live[i], b: live[j], files: [] });
        pairs.get(key).files.push({
          rel: f.rel, relation: core.relationOf(live[i].worktrees, live[j].worktrees),
          edits: { [live[i].sessionId]: live[i].last.ts, [live[j].sessionId]: live[j].last.ts },
        });
      }
    }
    const lastOf = new Map();
    for (const f of files.values()) for (const s of f.sessions.values()) if (!lastOf.has(s.sessionId) || lastOf.get(s.sessionId).ts < s.last.ts) lastOf.set(s.sessionId, s.last);
    const person = (id, p) => {
      const st = states.get(id); const link = st && st.link; const last = lastOf.get(id);
      const tmuxSession = (link && link.tmuxSession) || (last && last.tmuxSession) || '';
      return { conversationId: id, tmuxSession, label: (link && link.project) || tmuxSession || id.slice(0, 8), liveness: st ? st.state : 'unknown',
        worktree: p.last.worktree, cwd: (link && link.cwd) || p.last.worktree, paneId: (link && link.paneId) || p.last.paneId || '' };
    };
    const collisions = [...pairs.values()].map(p => {
      const rels = p.files.sort((x, y) => (x.rel < y.rel ? -1 : 1));
      const id = sha1(`${p.repoKey}\u0000${p.a.sessionId}\u0000${p.b.sessionId}`).slice(0, 16);
      const revision = sha1(rels.map(f => `${f.rel}:${f.relation}:${f.edits[p.a.sessionId]}:${f.edits[p.b.sessionId]}`).join('|')).slice(0, 16);
      const relations = [...new Set(rels.map(f => f.relation))];
      return { id, revision, repoKey: p.repoKey, repo: p.repoKey.split('/').filter(Boolean).slice(-2).join('/'),
        participants: [person(p.a.sessionId, p.a), person(p.b.sessionId, p.b)], files: rels, relations,
        relation: relations.length === 1 ? relations[0] : 'mixed' };
    }).sort((x, y) => (x.id < y.id ? -1 : 1));
    return { collisions, stats, linksUnreadable: links.unreadable, unknownLiveness: [...states.values()].filter(s => s.state === 'unknown').length, t };
  }

  const handoff = createHandoffManager({ store, relay, linksDir, now, noteDeadlineMs, collisions: async () => (await snapshotAll()).collisions, log });

  async function snapshot() {
    await handoff.tick();
    const all = await snapshotAll();
    const state = store.readState();
    const visible = all.collisions.filter(c => state.dismissed[c.id] !== c.revision);
    const { ops, invalid } = store.readOps();
    const recent = ops.filter(o => !handoff.isTerminal(o) || all.t - (o.updatedAt || o.createdAt) < RECENT_OPS_MS)
      .sort((x, y) => x.createdAt - y.createdAt).map(handoff.publicOp);
    const diagAll = store.readDiag({ now: all.t });
    const diag = diagAll.filter(d => d.kind !== 'coverage');
    const untracked = diagAll.length - diag.length;
    const invalidRecords = all.stats.corrupt + all.stats.partial + invalid;
    return {
      collisions: visible, dismissedCount: all.collisions.length - visible.length, operations: recent, windowMs, now: all.t,
      health: { ok: invalidRecords === 0 && !diag.length && !all.unknownLiveness && !state.error && !all.linksUnreadable,
        events: all.stats, invalidRecords, untrackedEdits: untracked, unknownLiveness: all.unknownLiveness, linksUnreadable: all.linksUnreadable,
        problems: diag.slice(-5).map(d => ({ at: d.ts, source: d.source, message: d.message })), stateError: state.error || null },
    };
  }

  async function dismiss({ id, revision }) {
    const all = await snapshotAll();
    const c = all.collisions.find(x => x.id === id);
    if (!c) return { status: 404, body: { ok: false, error: 'no such collision (it may have ended)' } };
    if (c.revision !== revision) return { status: 409, body: { ok: false, error: 'the collision changed since it was shown', revision: c.revision } };
    const state = store.readState();
    // Only collisions that still exist keep a dismissal: a finished one is forgotten, so a new one between the same sessions is shown.
    const live = new Set(all.collisions.map(x => x.id));
    const kept = Object.fromEntries(Object.entries(state.dismissed).filter(([k]) => live.has(k)));
    store.writeState({ dismissed: { ...kept, [id]: revision } });
    return { status: 200, body: { ok: true } };
  }

  return { snapshot, snapshotAll, dismiss, request: handoff.request, tick: handoff.tick, resume: handoff.resume, whenIdle: handoff.whenIdle, store };
}

module.exports = { createCollisionService };
