'use strict';
// A Chrome double for the focus startup/recovery acceptance. Like tests/focus-placement/chrome-double.cjs it models
// what Chrome REFUSES (bounds with a non-normal state, focusing a minimized window, unpinned cross-window moves) and
// traces every APPLICATION call in order. Fixture mutations (the `fx` object) never appear in the application trace,
// so a case can tell what the fixture set up from what the extension did. Barriers (hold) pause one named call until
// the case releases it; faults fail it once or persistently.
const clone = v => JSON.parse(JSON.stringify(v));

class Chrome {
  constructor() {
    this.windows = new Map(); this.tabs = new Map(); this.listeners = {}; this.holds = []; this.faults = [];
    this.trace = []; this.seq = 0; this.nextWin = 100; this.nextTab = 1000; this.idx = 0; this.focusedId = null; this.created = []; this.violations = [];
    this.claudeGroups = new Set();          // groups the case declares Claude's: moving/ungrouping/recreating one is a violation
    this.groupWin = new Map();              // groupId -> windowId, derived
    this.now = () => 0;
    this.fx = this.fixture();
  }

  // ---- fixture (untraced) ---------------------------------------------------------------------------------------
  fixture() {
    const c = this;
    return {
      win(id, p = {}) { c.windows.set(id, { id, type: 'normal', state: 'normal', left: 100, top: 100, width: 800, height: 600, incognito: false, focused: false, ...p }); c.nextWin = Math.max(c.nextWin, id + 1); return id; },
      tab(id, windowId, p = {}) { c.tabs.set(id, { id, windowId, groupId: -1, url: `https://x.test/${id}`, title: `t${id}`, pinned: false, active: false, index: c.idx++, ...p }); c.reindex(windowId); c.nextTab = Math.max(c.nextTab, id + 1); return id; },
      claudeGroup(g) { c.claudeGroups.add(g); },
      closeWindow(id) { c.windows.delete(id); for (const [k, t] of [...c.tabs]) if (t.windowId === id) c.tabs.delete(k); c.emit('windows.onRemoved', id); },
      closeTab(id) { const t = c.tabs.get(id); c.tabs.delete(id); if (t) c.reindex(t.windowId); },
      setTab(id, p) { Object.assign(c.tabs.get(id), p); },
      setWin(id, p) { Object.assign(c.windows.get(id), p); },
      focus(id) { for (const w of c.windows.values()) w.focused = false; c.windows.get(id).focused = true; c.focusedId = id; c.emit('windows.onFocusChanged', id); },
      newWindow(id, tabs, p = {}) { this.win(id, p); tabs.forEach((t, i) => this.tab(t.id, id, { index: i, active: i === 0, ...t })); c.emit('windows.onCreated', { id, type: 'normal' }); },
      emit: (n, ...a) => c.emit(n, ...a),
    };
  }
  emit(n, ...a) { for (const f of [...(this.listeners[n] || [])]) { try { f(...a); } catch { /* a listener must not break Chrome */ } } }
  reindex(wid) { const l = [...this.tabs.values()].filter(t => t.windowId === wid).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || a.index - b.index || a.id - b.id); l.forEach((t, i) => { t.index = i; }); }
  tabsIn(wid) { return [...this.tabs.values()].filter(t => t.windowId === wid).sort((a, b) => a.index - b.index); }
  view(t) { return clone(t); }
  snapshot() {
    return { windows: [...this.windows.values()].map(w => ({ id: w.id, state: w.state, left: w.left, top: w.top, width: w.width, height: w.height })).sort((a, b) => a.id - b.id),
      tabs: [...this.tabs.values()].map(t => ({ id: t.id, windowId: t.windowId, groupId: t.groupId, url: t.url, pinned: t.pinned, active: t.active, index: t.index })).sort((a, b) => a.id - b.id) };
  }
  bounds(id) { const w = this.windows.get(id); return w ? { left: w.left, top: w.top, width: w.width, height: w.height } : null; }

  // ---- control: barriers, faults, trace -----------------------------------------------------------------------------
  hold(op, match = () => true) {
    let reached; let release;
    const h = { op, match, used: false, reachedP: new Promise(r => { reached = r; }), gate: new Promise(r => { release = r; }), reached, release };
    this.holds.push(h); return h;
  }
  fail(op, match, message, { times = 1 } = {}) { this.faults.push({ op, match, message, left: times }); }
  clearFaults() { this.faults = []; }
  app() { return this.trace.filter(e => !e.read); }
  effects() { return this.trace.filter(e => ['windows.update', 'windows.create', 'tabs.move', 'tabs.update'].includes(e.op) && !e.error); }
  mark() { return this.trace.length; }
  since(m) { return this.trace.slice(m); }

  async call(op, args, fn, { read = false } = {}) {
    const entry = { n: ++this.seq, op, args: clone(args === undefined ? null : args), read };
    this.trace.push(entry);
    for (const h of this.holds) if (!h.used && h.op === op && h.match(args)) { h.used = true; h.reached(); await h.gate; }
    for (const f of this.faults) if (f.left > 0 && f.op === op && f.match(args)) { f.left -= 1; entry.error = f.message; throw new Error(f.message); }
    try { return fn(); } catch (e) { entry.error = e.message; throw e; }
  }

  windowUpdate(id, p) {
    const w = this.windows.get(id);
    if (!w) throw new Error(`No window with id: ${id}.`);
    const known = ['left', 'top', 'width', 'height', 'focused', 'state', 'drawAttention'];
    for (const k of Object.keys(p)) if (!known.includes(k)) throw new Error(`Unexpected property: ${k}`);
    const hasBounds = ['left', 'top', 'width', 'height'].some(k => p[k] !== undefined);
    for (const k of ['left', 'top', 'width', 'height']) if (p[k] !== undefined && !Number.isFinite(p[k])) throw new Error(`Invalid value for ${k}`);
    const target = p.state !== undefined ? p.state : w.state;
    if (hasBounds && target !== 'normal') throw new Error('The window state and its bounds cannot be updated together unless the state is normal');
    if (p.focused === true && target === 'minimized') throw new Error('A minimized window cannot be focused');
    if (p.state === 'minimized' && this.claudeWindowCount(id)) this.violations.push(`minimized a Claude window ${id}`);
    if (p.state !== undefined) w.state = p.state;
    for (const k of ['left', 'top', 'width', 'height']) if (p[k] !== undefined) w[k] = p[k];
    if (p.focused === true) { for (const o of this.windows.values()) o.focused = false; w.focused = true; this.focusedId = id; }
  }
  claudeWindowCount(id) { return [...this.tabs.values()].filter(t => t.windowId === id && this.claudeGroups.has(t.groupId)).length; }

  tabMove(id, p) {
    const t = this.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}.`);
    if (!this.windows.has(p.windowId)) throw new Error(`No window with id: ${p.windowId}.`);
    if (this.claudeGroups.has(t.groupId)) this.violations.push(`tabs.move of Claude tab ${id}`);
    const from = t.windowId;
    const wasActive = t.active;
    t.windowId = p.windowId; t.pinned = false; t.groupId = -1; t.active = false;        // Chrome unpins, ungroups and deactivates a tab that changes window
    if (wasActive) { const rest = this.tabsIn(from); if (rest.length) rest[0].active = true; }
    const list = this.tabsIn(p.windowId).filter(x => x.id !== id);
    const at = p.index === -1 || p.index === undefined ? list.length : Math.max(0, Math.min(p.index, list.length));
    list.splice(at, 0, t); list.forEach((x, i) => { x.index = i; });
    this.reindex(p.windowId); this.reindex(from);
    return this.view(t);
  }

  get chrome() {
    if (this._chrome) return this._chrome;
    const c = this; const ev = n => ({ addListener: f => { (c.listeners[n] = c.listeners[n] || []).push(f); }, removeListener: () => {} });
    const bad = (ns, k) => () => { c.violations.push(`${ns}.${k}`); throw new Error(`${ns}.${k} is not permitted`); };
    this._chrome = {
      windows: {
        onCreated: ev('windows.onCreated'), onRemoved: ev('windows.onRemoved'), onFocusChanged: ev('windows.onFocusChanged'),
        get: id => c.call('windows.get', { id }, () => { const w = c.windows.get(id); if (!w) throw new Error(`No window with id: ${id}.`); return clone(w); }, { read: true }),
        getAll: () => c.call('windows.getAll', {}, () => clone([...c.windows.values()]), { read: true }),
        getLastFocused: () => c.call('windows.getLastFocused', {}, () => { const id = c.focusedId !== null && c.windows.has(c.focusedId) ? c.focusedId : [...c.windows.keys()][0]; return clone(c.windows.get(id)); }, { read: true }),
        update: (id, p) => c.call('windows.update', { id, ...p }, () => { c.windowUpdate(id, p); return clone(c.windows.get(id)); }),
        create: p => c.call('windows.create', p || {}, () => {
          const t = p && p.tabId !== undefined ? c.tabs.get(p.tabId) : null;
          if (!t) { c.violations.push('windows.create without a user tab'); throw new Error('windows.create needs a user tab'); }
          if (c.claudeGroups.has(t.groupId)) c.violations.push(`windows.create with Claude tab ${t.id}`);
          const id = c.nextWin++; const from = t.windowId;
          c.windows.set(id, { id, type: 'normal', state: 'normal', left: 20, top: 20, width: 900, height: 700, incognito: false, focused: false });
          const wasActive = t.active; t.windowId = id; t.pinned = false; t.groupId = -1; t.index = 0; t.active = true; if (wasActive) { const rest = c.tabsIn(from); if (rest.length) rest[0].active = true; } c.reindex(from); c.reindex(id); c.created.push(id);
          c.emit('windows.onCreated', { id, type: 'normal' });
          return { id, ...clone(c.windows.get(id)), tabs: [c.view(t)] };
        }),
        remove: bad('windows', 'remove'),
      },
      tabs: {
        onUpdated: ev('tabs.onUpdated'), onAttached: ev('tabs.onAttached'),
        query: q => c.call('tabs.query', q || {}, () => clone([...c.tabs.values()].filter(t => !q || q.windowId === undefined || t.windowId === q.windowId).sort((a, b) => a.windowId - b.windowId || a.index - b.index)), { read: true }),
        get: id => c.call('tabs.get', { id }, () => { const t = c.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}.`); return c.view(t); }, { read: true }),
        update: (id, p) => c.call('tabs.update', { id, ...p }, () => {
          const t = c.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}.`);
          for (const k of Object.keys(p)) if (!['active', 'pinned'].includes(k) || (k === 'pinned' && c.claudeGroups.has(t.groupId))) { c.violations.push(`tabs.update(${k})`); throw new Error(`tabs.update(${k}) is not permitted`); }
          if (p.active) { for (const o of c.tabs.values()) if (o.windowId === t.windowId) o.active = false; t.active = true; }
          if (p.pinned === true) { t.pinned = true; c.reindex(t.windowId); }
          return c.view(t);
        }),
        move: (id, p) => c.call('tabs.move', { id, ...p }, () => c.tabMove(id, p)),
        group: bad('tabs', 'group'), ungroup: bad('tabs', 'ungroup'), remove: bad('tabs', 'remove'), create: bad('tabs', 'create'),
      },
      tabGroups: {
        onCreated: ev('tabGroups.onCreated'),
        get: id => c.call('tabGroups.get', { id }, () => { const t = [...c.tabs.values()].find(x => x.groupId === id); if (!t) throw new Error(`No group with id: ${id}.`); return { id, windowId: t.windowId }; }, { read: true }),
        query: () => c.call('tabGroups.query', {}, () => [...new Set([...c.tabs.values()].filter(t => t.groupId >= 0).map(t => t.groupId))].map(id => ({ id, windowId: [...c.tabs.values()].find(x => x.groupId === id).windowId })), { read: true }),
      },
    };
    return this._chrome;
  }
}

module.exports = { Chrome, clone };
