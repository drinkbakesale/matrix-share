// Matrix focus bridge - open core. The ONE place the bridge creates anything.
//
// It runs only for a signed `open` command (open/1) that Matrix minted after an explicit click in the companion, bound to
// one session, one operation id and one browser connection (bridge-core.js verifies all of that before calling here).
// It creates exactly ONE tab for the requested http(s) page and:
//   * never puts it in a tab group, and never into a window that holds a grouped tab (so a Claude window is untouched);
//     when no such window exists it opens the page in a new window of its own (the page is the window's only content);
//   * never navigates, moves, groups, ungroups, reloads or closes any existing tab;
//   * is idempotent per operation id: a duplicate delivery or a restarted worker returns the recorded tab and creates nothing.
(function (root) {
  'use strict';
  const inflight = new Map();
  const tabRow = t => String((t && (t.url || t.pendingUrl)) || '').slice(0, 2048);

  async function openOne({ chrome, storage, opId, url, note }) {
    const done = ((await storage.getSession('openDone')) || {}).openDone || {};
    if (done[opId]) return { ok: true, reason: 'duplicate', tabId: done[opId].tabId, url: done[opId].url };
    if (inflight.has(opId)) return inflight.get(opId);
    const job = (async () => {
      let tab;
      const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
      const plain = wins.find(w => (w.tabs || []).every(t => t.groupId === undefined || t.groupId === -1));
      if (plain) tab = await chrome.tabs.create({ windowId: plain.id, url, active: false });
      else { const w = await chrome.windows.create({ url, focused: false }); tab = w.tabs && w.tabs[0]; }
      if (!tab || !Number.isInteger(tab.id)) return { ok: false, reason: 'no_tab', message: 'Chrome did not return a tab' };
      const rec = { tabId: tab.id, url: tabRow(tab) || url };
      const cur = ((await storage.getSession('openDone')) || {}).openDone || {};
      cur[opId] = rec; const keys = Object.keys(cur); if (keys.length > 100) delete cur[keys[0]];
      await storage.setSession({ openDone: cur });
      if (note) note('opened', { tabId: tab.id });
      return { ok: true, reason: 'opened', tabId: rec.tabId, url: rec.url };
    })().finally(() => inflight.delete(opId));
    inflight.set(opId, job);
    return job;
  }

  const api = { openOne };
  root.MatrixFocusOpen = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
