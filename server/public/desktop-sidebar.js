// Desktop sidebar: project rows, recent-project rows, dismissal and the switch toast.
// Extracted from desktop.js; behaviour unchanged.

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Row label: canonical project name, plus an instance suffix when sessions share a project.
function sessionLabel(s) {
  if (!s) return '';
  if (s.projectName) return s.instanceSuffix ? `${s.projectName} · ${s.instanceSuffix}` : s.projectName;
  return s.displayName || s.name;
}

// First-click rescue (measured 2026-12-03 with real mouse clicks): macOS Chrome spends the first click on a window that is
// not key on activating it and never delivers it to the page, so clicking a row from a session window or another app did
// nothing. Hover still reaches a background window. When this window gains focus while the pointer is on a live row it
// moved over moments ago, that activation WAS the click on the row.
const SIDEBAR_ROW = '.project-item:not(.recent):not(.lane-offline) .project-content';
let sidebarHover = null;                         // { session, at } while the pointer is over a live row
document.addEventListener('mousemove', e => {
  const row = e.target && e.target.closest ? e.target.closest(SIDEBAR_ROW) : null;
  sidebarHover = row ? { session: row.closest('.project-item').dataset.session, at: Date.now() } : null;
}, { passive: true });
document.addEventListener('mouseleave', () => { sidebarHover = null; });
window.addEventListener('focus', () => {
  const h = sidebarHover; sidebarHover = null;
  if (!h || !h.session || Date.now() - h.at > 4000) return;        // a keyboard switch with the pointer parked long ago
  selectProject(h.session);
  focusChatInput();
});

function getDismissed() { return dismissed; }

function dismissSession(name) {
  dismissed[name] = Date.now();
  // Clear attention server-side so polling doesn't re-highlight
  fetch('/api/dismiss', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: name }),
  }).catch(() => {});
  renderSidebar();
}

function undismissSession(name) {
  delete dismissed[name];
}

// Close: the first click arms the row's button ("sure?"), a second click within 6 s closes the
// session (its tmux session and the Claude in it). Any failure is shown on the button.
let closeArmed = null;      // session name whose close button is armed
let closeArmTimer = null;
const closeFailed = {};     // session name -> error text from the last failed close

function armClose(name) {
  closeArmed = name;
  delete closeFailed[name];
  if (closeArmTimer) clearTimeout(closeArmTimer);
  closeArmTimer = setTimeout(() => { closeArmed = null; closeArmTimer = null; renderSidebar(); }, 6000);
  renderSidebar();
}

async function closeSession(name) {
  closeArmed = null;
  if (closeArmTimer) { clearTimeout(closeArmTimer); closeArmTimer = null; }
  let error = null;
  try {
    const res = await fetch('/api/sessions/' + encodeURIComponent(name), { method: 'DELETE' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) error = body.error || `HTTP ${res.status}`;
  } catch (e) { error = e.message; }
  if (error) {
    closeFailed[name] = error;
    console.error('closeSession', name, error);
    renderSidebar();
    return;
  }
  delete dismissed[name];
  delete sessionAttention[name];
  if (switchToastSession === name) removeSwitchToast();
  if (currentSession === name) {
    if (ws) { ws.close(); ws = null; }
    currentSession = null;
    sessionTasks.select(null);
    collisionUi.setSession();
    document.getElementById('chat-view').style.display = 'none';
    document.getElementById('empty-state').style.display = '';
  }
  await loadSessions();
}

// session → id of its pending alert (from the session list, or the notification stream ahead of the next poll).
// Selecting a waiting session hands this id to the companion as the alert the click captured.
const alertHints = {};
function noteAlertHint(s) { if (s.needsAttention && s.alert && s.alert.id) alertHints[s.name] = s.alert.id; else if (!s.needsAttention) delete alertHints[s.name]; }
function alertHintFor(name) { return sessionAttention[name] && !dismissed[name] ? (alertHints[name] || null) : null; }

async function loadSessions() {
  try {
    const [sessRes, recentRes] = await Promise.all([
      fetch('/api/sessions'),
      fetch('/api/projects/inactive'),
    ]);
    const sessData = await sessRes.json();
    const recentData = await recentRes.json();
    sessions = sessData.sessions || [];
    // Sync attention from server — but respect client-side dismissals
    sessions.forEach(s => {
      if (typeof noteAlertHint === 'function') noteAlertHint(s);
      if (s.needsAttention && !dismissed[s.name]) sessionAttention[s.name] = true;
      else if (!s.needsAttention) {
        // The dismissed alert is gone, so the dismissal is too: the next alert highlights again.
        delete sessionAttention[s.name];
        delete dismissed[s.name];
      }
    });
    // The pop-up stays until the user acts; once the session no longer needs them, it goes.
    if (switchToastSession && !sessionAttention[switchToastSession]) removeSwitchToast();

    // Filter recent projects: not already visible, active within 14 days
    const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const activeNames = new Set(sessions.map(s => s.name.toLowerCase()));
    const activeDisplayNames = new Set(sessions.flatMap(s =>
      [s.projectName, s.displayName, s.name].filter(Boolean).map(n => n.toLowerCase())
    ));
    recentProjects = (recentData.projects || []).filter(p =>
      p.lastActivity > fourteenDaysAgo &&
      !activeNames.has(p.name.toLowerCase()) &&
      !activeDisplayNames.has(p.name.toLowerCase())
    );
    recentProjects.sort((a, b) => b.lastActivity - a.lastActivity);

    renderSidebar();
  } catch (err) {
    console.error('loadSessions:', err);
  }
}

// ---- Lanes nested under their build coordinator -------------------------------------------------
const LANE_GROUPS_KEY = 'matrix.laneGroups.expanded';
let expandedGroups = (() => {
  try { return new Set(JSON.parse(localStorage.getItem(LANE_GROUPS_KEY)) || []); } catch { return new Set(); }
})();
let revealedLane = null; // the lane last opened for the user, so collapsing it afterwards sticks

function saveExpandedGroups() {
  try { localStorage.setItem(LANE_GROUPS_KEY, JSON.stringify([...expandedGroups])); } catch { /* per-browser nicety */ }
}

function toggleLaneGroup(name) {
  if (expandedGroups.has(name)) expandedGroups.delete(name); else expandedGroups.add(name);
  saveExpandedGroups();
  renderSidebar();
}

const rowWaiting = s => !!sessionAttention[s.name] && !dismissed[s.name];

function laneChildren(parent) {
  return sessions.filter(s => s.laneParent === parent.name);
}

function laneToggleHtml(s, children, expanded) {
  const waiting = children.filter(rowWaiting).length;
  const count = `${s.laneGroup.total} lane${s.laneGroup.total === 1 ? '' : 's'}`;
  const label = waiting ? `${count} · ${waiting} waiting` : count;
  const action = `${expanded ? 'Hide' : 'Show'} the ${count} this coordinator controls`;
  return `<button type="button" class="lane-toggle${waiting ? ' waiting' : ''}" data-lane-toggle="${escapeHtml(s.name)}"
    aria-expanded="${expanded}" aria-label="${escapeHtml(action)}" title="${escapeHtml(action)}">
    <svg class="lane-chevron" viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <span>${escapeHtml(label)}</span></button>`;
}

function sessionRowHtml(s, { child = false, groupWaiting = false, toggleHtml = '' } = {}) {
  const isDismissed = !!dismissed[s.name];
  const needsAtt = !!sessionAttention[s.name] && !isDismissed;
  const highlighted = needsAtt || groupWaiting;
  const codex = MatrixProvider.isCodex(s);
  const dotClass = highlighted ? 'attention' : (codex ? 'codex' : (s.claudeRunning ? 'claude' : (s.attached ? 'running' : 'idle')));
  const laneStatus = child && s.lane ? s.lane.status : null;
  const direct = s.provider === 'direct';
  const badge = needsAtt ? 'Waiting' : (groupWaiting ? 'Lane waiting' : (isDismissed && sessionAttention[s.name] ? 'Snoozed' : (laneStatus || (direct ? 'Direct' : (codex ? 'Codex' : (s.claudeRunning ? 'Claude' : (s.attached ? 'attached' : `${s.windows} win`)))))));
  const selected = s.name === currentSession ? ' selected' : '';
  const attention = highlighted ? ' attention' : '';
  const dimmed = isDismissed ? ' dismissed' : '';
  const nested = child ? ' lane-child' : '';
  const label = child && s.lane ? (s.lane.wps.join(', ') || s.lane.id) : sessionLabel(s);
  // Line 2: what this session is for (its recap goal), else the project description.
  const second = s.goal || s.description || MatrixProvider.status(s);
  const descHtml = second ? `<div class="project-desc">${escapeHtml(second)}</div>` : '';
  const dismissHtml = needsAtt ? `<button class="dismiss-btn" data-dismiss="${escapeHtml(s.name)}">dismiss</button>` : '';
  const armed = closeArmed === s.name;
  const failed = closeFailed[s.name];
  const closeLabel = armed ? 'sure?' : (failed ? 'failed' : 'close');
  const closeTitle = failed ? `Could not close: ${failed}` : (armed ? 'Click again to close this session' : 'Close this session (stops its Claude)');
  // A highlighted (waiting) row shows only dismiss; close comes back once it is dismissed or answered.
  const closeHtml = needsAtt ? '' : `<button class="close-btn${armed ? ' armed' : ''}${failed ? ' failed' : ''}" data-close="${escapeHtml(s.name)}" title="${escapeHtml(closeTitle)}">${closeLabel}</button>`;

  return `
      <div class="project-item${selected}${attention}${dimmed}${nested}" data-session="${escapeHtml(s.name)}">
        <div class="project-content">
          <div class="project-top">
            <span class="project-dot ${dotClass}"></span>
            <span class="project-name">${escapeHtml(label)}</span>
            <span class="project-badge">${escapeHtml(badge)}</span>
          </div>
          ${descHtml}
          ${toggleHtml}
        </div>
        ${dismissHtml}
        ${closeHtml}
      </div>`;
}

function offlineLaneHtml(lane) {
  return `
      <div class="project-item lane-child lane-offline" aria-disabled="true">
        <div class="project-content">
          <div class="project-top">
            <span class="project-dot idle"></span>
            <span class="project-name">${escapeHtml(lane.wps.join(', ') || lane.id)}</span>
            <span class="project-badge">${escapeHtml(lane.status)}</span>
          </div>
        </div>
      </div>`;
}

function renderSidebar() {
  const list = document.getElementById('project-list');
  const live = new Set(sessions.map(s => s.name));
  const isNested = s => !!s.laneParent && live.has(s.laneParent);

  // A lane opened from an alert or a link is shown once, even if its group was collapsed.
  const open = sessions.find(s => s.name === currentSession);
  if (open && isNested(open) && revealedLane !== open.name) {
    revealedLane = open.name;
    if (!expandedGroups.has(open.laneParent)) { expandedGroups.add(open.laneParent); saveExpandedGroups(); }
  } else if (!open || !isNested(open)) {
    revealedLane = null;
  }

  const waitingIn = s => (s.laneGroup ? laneChildren(s).some(rowWaiting) : false);
  // Sort: attention (not dismissed) first, then normal, then dismissed
  const sorted = sessions.filter(s => !isNested(s)).sort((a, b) => {
    const aAtt = rowWaiting(a) || waitingIn(a);
    const bAtt = rowWaiting(b) || waitingIn(b);
    const aDis = !!dismissed[a.name];
    const bDis = !!dismissed[b.name];
    if (aAtt && !bAtt) return -1;
    if (!aAtt && bAtt) return 1;
    if (aDis && !bDis) return 1;
    if (!aDis && bDis) return -1;
    return 0;
  });

  const registryError = (sessions.find(s => s.laneRegistryError) || {}).laneRegistryError;
  let html = registryError ? `<div class="lane-registry-error" role="alert">${escapeHtml(registryError)}</div>` : '';
  html += sorted.map(s => {
    if (!s.laneGroup) return sessionRowHtml(s);
    const children = laneChildren(s);
    const expanded = expandedGroups.has(s.name);
    const row = sessionRowHtml(s, {
      groupWaiting: !expanded && children.some(rowWaiting),
      toggleHtml: laneToggleHtml(s, children, expanded),
    });
    if (!expanded) return row;
    const nested = children.map(c => sessionRowHtml(c, { child: true })).join('')
      + s.laneGroup.offline.map(offlineLaneHtml).join('');
    return `${row}<div class="lane-group" role="group" aria-label="Lanes of ${escapeHtml(sessionLabel(s))}">${nested}</div>`;
  }).join('');

  // Append recent (inactive) projects as semi-transparent rows
  if (recentProjects.length > 0) {
    html += '<div class="recent-divider">Recent</div>';
    html += recentProjects.map(p => {
      const ago = recentTimeAgo(p.lastActivity);
      const descHtml = p.description ? `<div class="project-desc">${p.description}</div>` : '';
      return `
        <div class="project-item recent" data-recent-name="${p.name}" data-recent-path="${p.path}">
          <div class="project-content">
            <div class="project-top">
              <span class="project-dot idle"></span>
              <span class="project-name">${p.name}</span>
              <span class="project-badge">${ago}</span>
            </div>
            ${descHtml}
          </div>
        </div>`;
    }).join('');
  }

  list.innerHTML = html;

  list.querySelectorAll('.lane-toggle').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleLaneGroup(btn.dataset.laneToggle);
    });
  });

  list.querySelectorAll('.project-item:not(.recent):not(.lane-offline) .project-content').forEach(content => {
    content.addEventListener('click', () => {
      sidebarHover = null;                       // delivered normally: nothing for the first-click rescue to do
      selectProject(content.closest('.project-item').dataset.session);
      focusChatInput();
    });
  });

  // Click on recent project starts it
  list.querySelectorAll('.project-item.recent .project-content').forEach(content => {
    content.addEventListener('click', async () => {
      const item = content.closest('.project-item');
      const name = item.dataset.recentName;
      const projectPath = item.dataset.recentPath;
      item.querySelector('.project-badge').textContent = 'Starting...';
      try {
        await fetch('/api/projects/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, projectPath }),
        });
        setTimeout(async () => {
          await loadSessions();
          selectProject(name);
          focusChatInput();
        }, 2000);
      } catch {}
    });
  });

  list.querySelectorAll('.dismiss-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      dismissSession(btn.dataset.dismiss);
    });
  });

  list.querySelectorAll('.close-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const name = btn.dataset.close;
      if (closeArmed === name) closeSession(name); else armClose(name);
    });
  });
  // Collision badges ride on the freshly drawn rows.
  collisionUi.decorate();
}

function recentTimeAgo(ms) {
  const days = Math.floor((Date.now() - ms) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return '1d ago';
  return `${days}d ago`;
}

// ── Switch Toast (top-right popup) ──

function showSwitchToast(session, projectLabel) {
  removeSwitchToast();
  switchToastSession = session;
  const label = sessionLabel(sessions.find(s => s.name === session)) || projectLabel || session;

  const toast = document.createElement('div');
  toast.id = 'switch-toast';
  toast.innerHTML = `
    <span class="switch-toast-dot"></span>
    <span class="switch-toast-text"><strong>${escapeHtml(label)}</strong> needs your input</span>
    <span class="switch-toast-hint">Enter to switch</span>
    <button type="button" class="switch-toast-close" aria-label="Dismiss">×</button>
  `;
  toast.querySelector('.switch-toast-close').addEventListener('click', e => {
    e.stopPropagation();
    removeSwitchToast();
  });
  toast.addEventListener('click', () => {
    selectProject(switchToastSession);
    removeSwitchToast();
  });
  // No timer: it stays until the user opens the session, dismisses it, or answers it.
  document.body.appendChild(toast);
}

function removeSwitchToast() {
  const toast = document.getElementById('switch-toast');
  if (toast) toast.remove();
  if (switchToastTimer) { clearTimeout(switchToastTimer); switchToastTimer = null; }
  switchToastSession = null;
}

// Enter key on toast switches project
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && switchToastSession && document.activeElement !== document.getElementById('chat-input')) {
    e.preventDefault();
    selectProject(switchToastSession);
    removeSwitchToast();
  }
});

// Clicking a project row puts the cursor in the message box, ready to type.
function focusChatInput() {
  const input = document.getElementById('chat-input');
  if (input && input.offsetParent !== null) input.focus();
}
