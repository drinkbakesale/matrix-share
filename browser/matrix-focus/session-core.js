// Matrix focus bridge - session windows (session/1). See docs/spec-session-windows.md.
//
// Every Matrix session (tmux incarnation) owns ONE Chrome window: the window that holds its Claude tab groups.
// Matrix names the session's groups (from hook evidence, newest first) in a signed command; this file resolves the
// window from those groups and:
//   focus  - restores, sizes and focuses that window. Size: the bounds of the session window that was in front before
//            (so switching sessions looks like one window changing content), else the bounds Matrix remembered.
//   adopt  - after a Claude restart created a new group: moves the new group into the session's existing window and,
//            for groups Matrix marks superseded (their conversation no longer runs), moves their tabs into the new
//            group so the new conversation sees them. A source window left empty closes by itself (Chrome).
//   open   - opens one page as an ordinary (ungrouped) tab in the session window and activates it.
// Each command is verified (browser, generation, expiry, MAC) by bridge-core.js before it reaches here, and
// focus commands carry a revision: an older one than the newest seen is dropped (fast clicks settle on the last).
(function (root) {
  'use strict';
  const CAPABILITY = 'session/1';
  const isId = v => Number.isSafeInteger(v) && v >= 0;
  const BLANK = new Set(['', 'about:blank', 'chrome://newtab/', 'chrome://new-tab-page/']);
  const isBlank = t => !!t && BLANK.has(t.url || '') && BLANK.has(t.pendingUrl || '');

  function create({ chrome, storage, note = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
    // The Matrix Desktop window is the user's: it is never a session window, whatever group its tab ended up in, so it
    // is never moved, resized or given pages.
    async function showsMatrix(windowId) {
      try { return (await chrome.tabs.query({ windowId })).some(t => { try { return new URL(t.url || t.pendingUrl).pathname === '/desktop.html'; } catch { return false; } }); } catch { return false; }
    }
    async function windowOfGroups(groups) {
      for (const g of groups) {
        try { const grp = await chrome.tabGroups.get(g); if (grp && isId(grp.windowId) && !(await showsMatrix(grp.windowId))) return { windowId: grp.windowId, groupId: g }; } catch { /* gone */ }
      }
      return null;
    }
    // A window whose tab group is gone, recognised by the session's own pages. Only a window with no tab group at all
    // (a grouped one belongs to someone) and only when one window matches best; a tie links nothing.
    const bare = u => String(u || '').split('#')[0];
    async function windowOfPages(hints) {
      if (!Array.isArray(hints) || !hints.length) return null;
      const want = new Set(hints.slice(0, 10).map(bare));
      let wins = []; try { wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }); } catch { return null; }
      const scored = [];
      for (const w of wins) {
        const tabs = w.tabs || [];
        if (tabs.some(t => t.groupId !== -1) || await showsMatrix(w.id)) continue;
        const n = tabs.filter(t => want.has(bare(t.url))).length;
        if (n) scored.push({ n, w });
      }
      scored.sort((a, b) => b.n - a.n);
      if (!scored.length || (scored[1] && scored[1].n === scored[0].n)) return null;
      return scored[0].w;
    }
    const titleFor = label => `◆ ${label || 'Matrix'}`;
    async function nameGroup(groupId, label) {
      if (label) { try { await chrome.tabGroups.update(groupId, { title: titleFor(label) }); } catch { /* cosmetic */ } }
    }
    // The session's window: by group, else by pages (which are then grouped so it is found by group from now on).
    // `groupId` is returned only for a group made here, for Matrix to remember.
    async function sessionWindow(cmd) {
      const hit = await windowOfGroups(cmd.groups);
      if (hit) {
        let before = ''; try { before = (await chrome.tabGroups.get(hit.groupId)).title || ''; } catch { /* gone */ }
        await nameGroup(hit.groupId, cmd.label);
        return { windowId: hit.windowId, found: hit.groupId, claude: /Claude/.test(before) };
      }
      const w = await windowOfPages(cmd.hints);
      if (!w) return null;
      const tabIds = w.tabs.filter(t => !t.pinned).map(t => t.id);
      if (!tabIds.length) return { windowId: w.id };
      try {
        const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId: w.id } });
        await nameGroup(groupId, cmd.label || 'Matrix');
        return { windowId: w.id, found: groupId, groupId };
      } catch { return { windowId: w.id }; }
    }
    const goodBounds = b => b && [b.left, b.top, b.width, b.height].every(Number.isFinite) && b.width > 100 && b.height > 100;
    async function lastFront() { return ((await storage.getSession('sessionFront')) || {}).sessionFront || null; }

    // The Matrix Desktop window the click came from: the last focused window, showing desktop.html. Measured 2026-12-03
    // with real mouse clicks: once the session window took keyboard focus, the next click on a Desktop row was spent by
    // macOS on re-activating the Desktop window and never reached the page, so every other click did nothing.
    // Found by what it shows (a normal window whose active tab is desktop.html), not by macOS focus bookkeeping: after
    // the first-click rescue, getLastFocused still named the previous session window (measured live). Several Desktop
    // windows: the last focused one, else none.
    async function desktopWindow() {
      try {
        const showsDesk = w => w && w.state === 'normal' && goodBounds(w) && Array.isArray(w.tabs) &&
          w.tabs.some(t => { if (!t.active || !t.url) return false; try { return new URL(t.url).pathname === '/desktop.html'; } catch { return false; } });
        const desks = (await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })).filter(showsDesk);
        if (desks.length === 1) return desks[0];
        if (!desks.length) return null;
        const last = await chrome.windows.getLastFocused();
        return desks.find(d => last && d.id === last.id) || null;
      } catch { return null; }
    }
    // Session window bounds that do not cover the Desktop window: if they overlap it on the same rows, start at its right
    // edge (keeping the right edge), when that still leaves a usable window. null when they cannot sit side by side.
    function besideDesktop(b, d) {
      const dRight = d.left + d.width; const bRight = b.left + b.width;
      const rows = b.top < d.top + d.height && d.top < b.top + b.height;
      if (!rows || b.left >= dRight || bRight <= d.left) return b;
      return bRight - dRight >= 480 ? { left: dRight, top: b.top, width: bRight - dRight, height: b.height } : null;
    }

    async function focus(cmd) {
      const seen = ((await storage.getSession('sessionRev')) || {}).sessionRev || 0;
      if (!(cmd.revision > seen)) return { ok: false, reason: 'superseded' };
      await storage.setSession({ sessionRev: cmd.revision });
      const desk = await desktopWindow();
      const hit = await sessionWindow(cmd);
      if (!hit) return { ok: false, reason: 'no_window', message: 'this session has no browser window open' };
      const win = hit.windowId;
      let bounds = null;
      const prev = await lastFront();
      if (prev && prev !== win) {
        try { const w = await chrome.windows.get(prev); if (w && w.state === 'normal' && goodBounds(w)) bounds = { left: w.left, top: w.top, width: w.width, height: w.height }; } catch { /* closed */ }
      }
      if (!bounds && goodBounds(cmd.bounds)) bounds = cmd.bounds;
      // Beside the Desktop window, the Desktop window keeps the keyboard (its rows and chat box answer the first click);
      // a session window that would have to cover it takes focus as before.
      let keepDesk = !!desk && desk.id !== win;
      // Beside the Desktop ON ITS DISPLAY when the clicking page told us its screen's work area: a remembered rectangle
      // may be on another display, or under the Desktop after the user moved it (measured: the Desktop moved displays).
      const a = cmd.area;
      if (keepDesk && a && [a.left, a.top, a.width, a.height].every(Number.isFinite)) {
        const left = desk.left + desk.width; const width = a.left + a.width - left;
        if (width >= 480) bounds = { left, top: desk.top, width, height: desk.height };
      }
      if (keepDesk) {
        const base = bounds || (await chrome.windows.get(win));
        const side = goodBounds(base) ? besideDesktop(base, desk) : null;
        if (side) bounds = { left: side.left, top: side.top, width: side.width, height: side.height }; else keepDesk = false;
      }
      const cur = await chrome.windows.get(win);
      if (cur.state && cur.state !== 'normal') await chrome.windows.update(win, { state: 'normal' });
      // A newer click while we were waiting on Chrome wins: re-check before every effect.
      const still = async () => ((((await storage.getSession('sessionRev')) || {}).sessionRev) || 0) === cmd.revision;
      if (bounds && (await still())) await chrome.windows.update(win, bounds);
      if (!(await still())) return { ok: false, reason: 'superseded' };
      await chrome.windows.update(win, { focused: true });
      await storage.setSession({ sessionFront: win });
      if (keepDesk && (await still())) { try { await chrome.windows.update(desk.id, { focused: true }); } catch { keepDesk = false; } }
      const after = await chrome.windows.get(win);
      note('session_focused', { windowId: win, desktopKept: keepDesk });
      return { ok: true, reason: 'focused', windowId: win, desktopKept: keepDesk, ...(hit.groupId === undefined ? {} : { groupId: hit.groupId }), bounds: { left: after.left, top: after.top, width: after.width, height: after.height } };
    }

    // Does window `win` hold a tab of a group in `foreign` (another session's Claude group)?
    async function holdsForeign(win, foreign) {
      if (!foreign.length) return false;
      let tabs = []; try { tabs = await chrome.tabs.query({ windowId: win }); } catch { return false; }
      const set = new Set(foreign);
      return tabs.some(t => set.has(t.groupId));
    }
    // Does window `win` hold any tab outside the session's own groups (the user's tabs, Matrix Desktop, an ungrouped
    // tab)? A window Claude-in-Chrome chose for a session's group is only the session window if it holds nothing else
    // (measured 2026-12-03: a first group landed in the Matrix Desktop window).
    async function holdsOthers(win, mine) {
      let tabs = []; try { tabs = await chrome.tabs.query({ windowId: win }); } catch { return false; }
      const set = new Set(mine);
      return tabs.some(t => !set.has(t.groupId));
    }
    // A fresh window for the primary group. The WHOLE group moves (tabGroups.move), so it is never emptied: moving a
    // group's only tab out on its own would make Chrome delete the group, and Claude would lose it. The window starts
    // with one blank placeholder tab, closed once the group is in.
    async function freshWindowFor(groupId) {
      const w = await chrome.windows.create({ url: 'about:blank', focused: false, type: 'normal' });
      const placeholder = (w.tabs && w.tabs[0] && w.tabs[0].id) || null;
      await chrome.tabGroups.move(groupId, { windowId: w.id, index: -1 });
      if (isId(placeholder)) { try { await chrome.tabs.remove(placeholder); } catch { /* already gone */ } }
      return w.id;
    }

    async function adopt(cmd) {
      if (!isId(cmd.primary)) return { ok: false, reason: 'malformed_command' };
      const foreign = Array.isArray(cmd.foreign) ? cmd.foreign.filter(isId) : [];
      // A clean-up names the newest group first, but it may be closed by now: the newest group that still exists leads.
      if (cmd.gather) { const live = await windowOfGroups(cmd.groups); if (!live) return { ok: false, reason: 'group_gone' }; cmd = { ...cmd, primary: live.groupId }; }
      let newGroup; try { newGroup = await chrome.tabGroups.get(cmd.primary); } catch { return { ok: false, reason: 'group_gone' }; }
      const others = cmd.groups.filter(g => g !== cmd.primary);
      let moved = false; let split = false;
      // The session window: after a restart, the window already holding the session's other groups; for a clean-up
      // (gather) or a first group, the primary group's own window. Never a window that holds another session's group.
      let target = null;
      if (!cmd.gather) { const home = await windowOfGroups(others); if (home && !(await holdsForeign(home.windowId, foreign))) target = home.windowId; }
      if (target === null) {
        if (await holdsOthers(newGroup.windowId, cmd.groups)) { target = await freshWindowFor(cmd.primary); split = true; if (target === null) return { ok: false, reason: 'group_gone' }; }
        else target = newGroup.windowId;
      }
      const cur = await chrome.tabGroups.get(cmd.primary);
      if (cur.windowId !== target) { await chrome.tabGroups.move(cmd.primary, { windowId: target, index: -1 }); moved = true; }
      for (const g of others) {
        if (cmd.superseded.includes(g)) continue;          // merged into the primary group below
        if (!cmd.gather) continue;                         // after a restart only the new group moves
        try { const grp = await chrome.tabGroups.get(g); if (grp.windowId !== target) { await chrome.tabGroups.move(g, { windowId: target, index: -1 }); moved = true; } } catch { /* gone */ }
      }
      const own = new Set((await groupTabs(cmd.primary)).map(t => t.id));   // the new conversation's tabs: never closed here
      let merged = 0; const mergedIds = [];
      for (const g of cmd.superseded) {
        if (g === cmd.primary) continue;
        let tabs = []; try { tabs = await chrome.tabs.query({ groupId: g }); } catch { tabs = []; }
        const ids = tabs.map(t => t.id).filter(isId);
        if (!ids.length) continue;
        const outside = tabs.filter(t => t.windowId !== target).map(t => t.id);
        if (outside.length) await chrome.tabs.move(outside, { windowId: target, index: -1 });
        await chrome.tabs.group({ groupId: cmd.primary, tabIds: ids });
        merged += ids.length; mergedIds.push(...ids);
      }
      const regrouped = mergedIds.length ? await regroupBounced(cmd.primary, mergedIds, target) : 0;
      // Pages a `/clear` closed (Claude-in-Chrome closes a conversation's tabs on /clear): re-opened in the new group so the
      // new conversation can see and reuse them.
      // A page already in the group (inherited live, or listed twice) is not opened again.
      const have = new Set((await groupTabs(cmd.primary)).map(t => t.url).filter(Boolean));
      const urls = (Array.isArray(cmd.reopen) ? cmd.reopen : []).filter(u => { try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:'; } catch { return false; } })
        .filter(u => { if (have.has(u)) return false; have.add(u); return true; }).slice(0, 20);
      const ids = [];
      for (const url of urls) { try { const t = await chrome.tabs.create({ windowId: target, url, active: false }); if (t && isId(t.id)) ids.push(t.id); } catch { /* skip one */ } }
      if (ids.length) await chrome.tabs.group({ groupId: cmd.primary, tabIds: ids });
      const closedBlank = await dropBlanks(cmd.primary, own);
      note('session_adopted', { primary: cmd.primary, moved, merged, split, reopened: ids.length, closedBlank, regrouped });
      return { ok: true, reason: 'adopted', moved, merged, split, reopened: ids.length, closedBlank, regrouped, windowId: target };
    }

    // Claude-in-Chrome bounces a tab out of a group (tabs.ungroup) when it was the main tab of ANOTHER conversation's
    // group: the previous conversation's first tab. Measured live 2026-12-04 (bridge tab-event log): merged at +0 ms,
    // ungrouped at +16 ms, still open in the session window; the new conversation never saw it and opened the page again.
    // The same handler first forgets the old group, so a second grouping is accepted. A merged tab found ungrouped in
    // the session window is grouped again; one that is gone or elsewhere (the user moved it) is left alone.
    async function regroupBounced(primary, mergedIds, target) {
      let n = 0;
      for (let round = 0; round < 3; round++) {
        await sleep(round === 0 ? 400 : 800);
        const bounced = [];
        for (const id of mergedIds) {
          try { const t = await chrome.tabs.get(id); if (t.groupId === -1 && t.windowId === target) bounced.push(id); } catch { /* closed */ }
        }
        if (!bounced.length) return n;
        try { await chrome.tabs.group({ groupId: primary, tabIds: bounced }); n += bounced.length; } catch { return n; }
      }
      return n;
    }

    async function groupTabs(g) { try { return await chrome.tabs.query({ groupId: g }); } catch { return []; } }
    // Every restart or /clear makes Claude bootstrap a blank New Tab (createIfEmpty:true), and adopt merged the previous
    // conversations' blanks in with their pages, so a session window grew 3 -> 6 -> 8 tabs (measured live 2026-12-03).
    // Blank tabs that came from EARLIER conversations close; the new conversation's own tabs never do: closing its
    // bootstrap tab made Claude-in-Chrome drop the whole group and bootstrap again (measured live, bridge 2.0.8). Its own
    // blank tab is what the gate hands it for its next page (empty_tab), so at most one blank survives per session.
    // A tab with a pendingUrl is loading, not blank; each tab is re-read just before it closes.
    async function dropBlanks(g, own) {
      let n = 0;
      for (const t of (await groupTabs(g)).filter(t => isBlank(t) && !own.has(t.id))) {
        try { const now = await chrome.tabs.get(t.id); if (!isBlank(now) || now.groupId !== g) continue; await chrome.tabs.remove(t.id); n++; } catch { /* gone */ }
      }
      return n;
    }

    async function open(cmd) {
      const done = ((await storage.getSession('sessionOpens')) || {}).sessionOpens || {};
      if (done[cmd.id]) return { ok: true, reason: 'duplicate', tabId: done[cmd.id] };
      const hit = await sessionWindow(cmd);
      let tab; let windowId; let groupId = hit ? hit.groupId : undefined;
      if (hit) {
        windowId = hit.windowId;
        tab = await chrome.tabs.create({ windowId, url: cmd.url, active: true });
        // Matrix's own group takes the new tab; Claude's groups are left to Claude.
        try { if (!hit.claude && /^(◆ |Matrix$)/.test((await chrome.tabGroups.get(hit.found)).title)) await chrome.tabs.group({ groupId: hit.found, tabIds: [tab.id] }); } catch { /* stays loose */ }
      } else {
        // No window yet: make one beside what the user is doing and group its tab so Matrix can find it again.
        const win = await chrome.windows.create({ url: cmd.url, focused: false });
        windowId = win.id; tab = win.tabs[0];
        groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
        try { await chrome.tabGroups.update(groupId, { title: titleFor(cmd.label) }); } catch { /* cosmetic */ }
      }
      done[cmd.id] = tab.id; const keys = Object.keys(done); if (keys.length > 100) delete done[keys[0]];
      await storage.setSession({ sessionOpens: done });
      return { ok: true, reason: 'opened', tabId: tab.id, windowId, ...(groupId === undefined ? {} : { groupId }) };
    }

    async function handle(cmd) {
      if (!Array.isArray(cmd.groups) || cmd.groups.length > 50 || !cmd.groups.every(isId)) return { ok: false, reason: 'malformed_command' };
      if (cmd.op === 'focus') { if (!Number.isSafeInteger(cmd.revision)) return { ok: false, reason: 'malformed_command' }; return focus(cmd); }
      if (cmd.op === 'adopt') {
        if (!Array.isArray(cmd.superseded) || !cmd.superseded.every(isId)) return { ok: false, reason: 'malformed_command' };
        if (cmd.reopen !== undefined && (!Array.isArray(cmd.reopen) || cmd.reopen.length > 20 || !cmd.reopen.every(u => typeof u === 'string' && u.length <= 2048))) return { ok: false, reason: 'malformed_command' };
        return adopt(cmd);
      }
      if (cmd.op === 'open') {
        let u; try { u = new URL(cmd.url); } catch { return { ok: false, reason: 'invalid_url' }; }
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return { ok: false, reason: 'invalid_url' };
        return open({ ...cmd, url: u.href });
      }
      return { ok: false, reason: 'unknown_command' };
    }
    return { handle };
  }

  // The canonical form the server signs (server/lib/visual/session-window.js keeps the same order).
  const canonical = c => `session|${c.id}|${c.browserId}|${c.generation}|${c.op}|${c.incarnation}|${JSON.stringify(c.groups)}|${c.primary === undefined ? '' : c.primary}|${JSON.stringify(c.superseded || [])}|${c.revision === undefined ? '' : c.revision}|${JSON.stringify(c.bounds || null)}|${c.url || ''}|${c.gather ? 1 : 0}|${JSON.stringify(c.foreign || [])}|${JSON.stringify(c.reopen || [])}|${JSON.stringify(c.area || null)}|${c.hints || c.label ? `${JSON.stringify([c.hints || [], c.label || ''])}|` : ''}${c.expiresAt}`;

  const api = { create, canonical, CAPABILITY };
  root.MatrixFocusSession = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
