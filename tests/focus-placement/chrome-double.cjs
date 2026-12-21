'use strict';
// A Chrome windows/tabs double for the placement acceptance. It is NOT a model of what the bridge
// should do: it models what Chrome REFUSES. Impossible calls throw, exactly as the documented windows API
// does (bounds together with a non-normal state, focusing a minimised window, unknown properties), and
// every call - allowed or not - is traced with its order so a case can assert exact rectangles,
// ordering and the absence of forbidden operations.
//
// Barriers (hold) pause a named call until the case releases it, so races are forced, never timed.

// tabs.move and windows.create are permitted ONLY for the user's own (non-Claude) tabs: evacuation before a shared
// Claude window is pulled in. The double records every use in `evacuations` so a case can assert exactly which tabs
// moved; a Claude-group tab moving, or a window created without a user tab, is recorded in `forbidden`.
const FORBIDDEN = {
  tabs: ['create', 'remove', 'group', 'ungroup', 'reload', 'duplicate', 'discard', 'goBack', 'goForward', 'captureVisibleTab', 'sendMessage'],
  windows: ['remove'],
  tabGroups: ['*'],
  scripting: ['*'],
};

class ChromeDouble {
  constructor() {
    this.windows = new Map(); this.tabs = new Map();
    this.trace = []; this.forbidden = []; this.holds = []; this.faults = []; this.evacuations = []; this.claudeGroups = new Set();
    this.clamp = null; this.seq = 0; this.focusedWindowId = null; this.ignoreIds = new Set();
  }
  addWindow(w) { this.windows.set(w.id, { left: 0, top: 0, width: 800, height: 600, state: 'normal', type: 'normal', ...w }); return this; }
  // urlFn / existsFn let the companion tab follow the REAL shell page's current URL.
  addTab(t) { this.tabs.set(t.id, { groupId: -1, title: '', active: false, url: '', ...t }); return this; }
  removeWindow(id) { this.windows.delete(id); for (const [k, t] of this.tabs) if (t.windowId === id) this.tabs.delete(k); }
  setUrl(id, url) { this.tabs.get(id).url = url; }
  tabView(t) { return { id: t.id, windowId: t.windowId, groupId: t.groupId, index: t.index, pinned: !!t.pinned, title: t.title, active: !!t.active, url: t.urlFn ? t.urlFn() : t.url }; }
  tabsIn(windowId) { return [...this.tabs.values()].filter(t => t.windowId === windowId && this.alive(t)).sort((a, b) => (a.index ?? 0) - (b.index ?? 0) || a.id - b.id); }
  reindex(windowId) { const list = this.tabsIn(windowId); list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)); list.forEach((t, i) => { t.index = i; }); }
  tabMove(id, p) {
    const t = this.tabs.get(id); if (!t || !this.alive(t)) throw new Error(`No tab with id: ${id}.`);
    if (!this.windows.has(p.windowId)) throw new Error(`No window with id: ${p.windowId}.`);
    this.evacuations.push({ op: 'tabs.move', tabId: id, from: t.windowId, to: p.windowId, groupId: t.groupId, pinned: !!t.pinned });
    if (this.claudeGroups.has(t.groupId)) this.forbidden.push(`tabs.move(claude tab ${id})`);
    const from = t.windowId; t.windowId = p.windowId; t.pinned = false; if (t.groupId !== -1 && !this.keepGroupOnMove) t.groupId = -1;
    const list = this.tabsIn(p.windowId).filter(x => x.id !== id);
    const at = p.index === -1 || p.index === undefined ? list.length : Math.max(0, Math.min(p.index, list.length));
    list.splice(at, 0, t); list.forEach((x, i) => { x.index = i; }); this.reindex(p.windowId); this.reindex(from);
    return this.tabView(t);
  }
  alive(t) { return this.windows.has(t.windowId) && (!t.existsFn || t.existsFn()); }
  // Everything an application may never change: identity of every tab.
  snapshot() { return [...this.tabs.values()].filter(t => this.alive(t) && !this.ignoreIds.has(t.id)).map(t => { const v = this.tabView(t); return [v.id, v.windowId, v.groupId, v.url]; }).sort((a, b) => a[0] - b[0]); }
  win(id) { const w = this.windows.get(id); return w ? { ...w } : null; }
  bounds(id) { const w = this.windows.get(id); return w ? { left: w.left, top: w.top, width: w.width, height: w.height } : null; }
  effects() { return this.trace.filter(c => c.op === 'windows.update' || c.op === 'tabs.update'); }
  hold(op, match = () => true) {
    let reached; let release;
    const h = { op, match, used: false, reachedP: new Promise(r => { reached = r; }), gate: new Promise(r => { release = r; }), reached, release };
    this.holds.push(h); return h;
  }
  fail(op, match, message) { this.faults.push({ op, match, message, used: false }); }

  async call(op, args, fn) {
    const entry = { n: ++this.seq, op, args: JSON.parse(JSON.stringify(args === undefined ? null : args)) };
    this.trace.push(entry);
    for (const h of this.holds) if (!h.used && h.op === op && h.match(args)) { h.used = true; h.reached(); await h.gate; }
    for (const f of this.faults) if (!f.used && f.op === op && f.match(args)) { f.used = true; entry.fault = f.message; throw new Error(f.message); }
    try { return fn(); } catch (e) { entry.error = e.message; throw e; }
  }

  windowUpdate(id, p) {
    const w = this.windows.get(id);
    if (!w) throw new Error(`No window with id: ${id}`);
    const known = ['left', 'top', 'width', 'height', 'focused', 'state', 'drawAttention'];
    for (const k of Object.keys(p)) if (!known.includes(k)) throw new Error(`Unexpected property: ${k}`);
    const hasBounds = ['left', 'top', 'width', 'height'].some(k => p[k] !== undefined);
    for (const k of ['left', 'top', 'width', 'height']) if (p[k] !== undefined && !Number.isFinite(p[k])) throw new Error(`Invalid value for ${k}`);
    if (p.width !== undefined && p.width <= 0) throw new Error('Invalid width'); if (p.height !== undefined && p.height <= 0) throw new Error('Invalid height');
    if (p.state !== undefined && !['normal', 'minimized', 'maximized', 'fullscreen'].includes(p.state)) throw new Error('Invalid state');
    const target = p.state !== undefined ? p.state : w.state;
    if (hasBounds && target !== 'normal') throw new Error('The window state and its bounds cannot be updated together unless the state is normal');
    if (p.focused === true && target === 'minimized') throw new Error('A minimized window cannot be focused');
    if (p.state !== undefined) w.state = p.state;
    if (hasBounds) {
      const next = { left: p.left !== undefined ? p.left : w.left, top: p.top !== undefined ? p.top : w.top, width: p.width !== undefined ? p.width : w.width, height: p.height !== undefined ? p.height : w.height };
      Object.assign(w, this.clamp ? this.clamp(next, id) : next);
    }
    if (p.focused === true) { for (const o of this.windows.values()) o.focused = false; w.focused = true; this.focusedWindowId = id; }
  }

  get chrome() {
    const self = this;
    const guard = (ns, allowed) => new Proxy(allowed, {
      get: (t, k) => {
        if (k in t) return t[k];
        const bad = FORBIDDEN[ns] || [];
        return (...a) => { self.forbidden.push(`${ns}.${String(k)}${bad.includes(k) || bad.includes('*') ? '' : ' (unlisted)'}`); self.trace.push({ n: ++self.seq, op: `${ns}.${String(k)}`, forbidden: true, args: null }); return Promise.reject(new Error(`${ns}.${String(k)} is not available to this extension`)); };
      },
    });
    return {
      tabs: guard('tabs', {
        move: (id, p) => self.call('tabs.move', { id, p }, () => self.tabMove(id, p)),
        query: info => self.call('tabs.query', info || {}, () => [...self.tabs.values()].filter(t => self.alive(t) && (!info || info.windowId === undefined || t.windowId === info.windowId)).map(t => self.tabView(t))),
        get: id => self.call('tabs.get', { id }, () => { const t = self.tabs.get(id); if (!t || !self.alive(t)) throw new Error(`No tab with id: ${id}.`); return self.tabView(t); }),
        update: (id, props) => self.call('tabs.update', { id, props }, () => {
          const t = self.tabs.get(id); if (!t || !self.alive(t)) throw new Error(`No tab with id: ${id}.`);
          for (const k of Object.keys(props)) if (k !== 'active' && !(k === 'pinned' && props.pinned === true && !self.claudeGroups.has(t.groupId))) { self.forbidden.push(`tabs.update(${k})`); throw new Error(`tabs.update(${k}) is not allowed here`); }
          if (props.pinned) { t.pinned = true; self.reindex(t.windowId); self.evacuations.push({ op: 'tabs.update(pinned)', tabId: id }); }
          if (props.active) { for (const o of self.tabs.values()) if (o.windowId === t.windowId) o.active = false; t.active = true; }
          return self.tabView(t);
        }),
      }),
      windows: guard('windows', {
        getAll: () => self.call('windows.getAll', {}, () => [...self.windows.entries()].map(([id, w]) => ({ id, ...w }))),
        getLastFocused: () => self.call('windows.getLastFocused', {}, () => { const id = self.focusedWindowId !== null && self.windows.has(self.focusedWindowId) ? self.focusedWindowId : [...self.windows.keys()][0]; return { id, ...self.windows.get(id) }; }),
        create: p => self.call('windows.create', p || {}, () => {
          const t = p && p.tabId !== undefined ? self.tabs.get(p.tabId) : null;
          if (!t) { self.forbidden.push('windows.create(without a user tab)'); throw new Error('windows.create needs a user tab here'); }
          const id = Math.max(0, ...self.windows.keys()) + 1; self.addWindow({ id, left: 20, top: 20, width: 900, height: 700 });
          self.evacuations.push({ op: 'windows.create', windowId: id, tabId: t.id, from: t.windowId, groupId: t.groupId });
          if (self.claudeGroups.has(t.groupId)) self.forbidden.push(`windows.create(claude tab ${t.id})`);
          const from = t.windowId; t.windowId = id; t.pinned = false; if (t.groupId !== -1) t.groupId = -1; self.reindex(from); self.reindex(id); self.createdWindows = (self.createdWindows || []).concat(id);
          return { id, ...self.windows.get(id) };
        }),
        get: id => self.call('windows.get', { id }, () => { const w = self.windows.get(id); if (!w) throw new Error(`No window with id: ${id}.`); return { id, ...w }; }),
        update: (id, props) => self.call('windows.update', { id, props }, () => { self.windowUpdate(id, props); return { id, ...self.windows.get(id) }; }),
      }),
      tabGroups: guard('tabGroups', {}),
      scripting: guard('scripting', {}),
    };
  }
}

module.exports = { ChromeDouble };
