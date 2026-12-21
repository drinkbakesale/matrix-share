// Mobile panels: the project picker, the read-only build inbox, and the TALK button.
// Extracted from app.js; behaviour unchanged.

// ── Project Picker ──

const newUuid = () => (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
  ? globalThis.crypto.randomUUID()
  : ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, c => (c ^ globalThis.crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

async function showPicker() {
  const modal = document.getElementById('picker-modal');
  const list = document.getElementById('picker-list');
  list.innerHTML = '<div style="padding:20px;color:var(--dim);text-align:center">Scanning...</div>';
  modal.style.display = 'block';

  const [inactiveRes, discoverRes, providers] = await Promise.all([
    fetch('/api/projects/inactive').then(r => r.json()),
    fetch('/api/projects/discover').then(r => r.json()),
    fetch('/api/providers').then(r => r.json()).catch(() => ({ claude: { available: true }, codex: { available: false, models: [] } })),
  ]);
  // One choice per way to start: Claude, and each Codex model this account offers.
  const choices = [];
  if (providers.claude && providers.claude.available) choices.push({ value: 'claude', label: 'Claude Code' });
  for (const m of (providers.codex && providers.codex.models) || []) choices.push({ value: `codex:${m.id}`, label: `Codex · ${m.label}` });

  const items = [];
  for (const p of inactiveRes.projects) {
    items.push({ name: p.name, path: p.path, source: 'configured' });
  }
  for (const p of discoverRes.projects) {
    if (!items.find(i => i.path === p.path)) {
      items.push({ name: p.name, path: p.path, source: 'discovered' });
    }
  }

  if (items.length === 0) {
    list.innerHTML = '<div style="padding:20px;color:var(--dim);text-align:center">All projects are already running</div>';
    return;
  }

  const chooser = choices.length > 1
    ? `<select id="picker-provider" aria-label="Start with">${choices.map(c => `<option value="${escapeHtml(c.value)}">${escapeHtml(c.label)}</option>`).join('')}</select>`
    : '';
  list.innerHTML = chooser + items.map(p => `
    <div class="picker-item" data-name="${escapeHtml(p.name)}" data-path="${escapeHtml(p.path)}">
      <div class="picker-name">${escapeHtml(p.name)}</div>
      <div class="picker-path">${escapeHtml(p.path.replace(/^\/Users\/[^/]+\//, '~/'))}</div>
      ${p.source === 'discovered' ? '<span class="picker-new">new</span>' : ''}
    </div>`).join('');

  list.querySelectorAll('.picker-item').forEach(item => {
    item.addEventListener('click', async () => {
      const name = item.dataset.name;
      const projectPath = item.dataset.path;
      item.style.opacity = '0.5';
      item.style.pointerEvents = 'none';
      const chosen = (document.getElementById('picker-provider') || {}).value || (choices[0] && choices[0].value) || 'claude';
      const codex = chosen.startsWith('codex:');
      const res = await fetch(codex ? '/api/codex-sessions/new' : '/api/projects/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(codex
          ? { cwd: projectPath, project: name, model: chosen.slice('codex:'.length), requestId: newUuid() }
          : { name, projectPath }),
      });
      if (!res.ok) {
        const problem = await res.json().catch(() => ({}));
        item.style.opacity = '1';
        item.style.pointerEvents = '';
        alert(problem.error || `Could not start the project (${res.status})`);
        return;
      }
      closePicker();
      setTimeout(loadSessions, 2000);
    });
  });
}

function closePicker() {
  document.getElementById('picker-modal').style.display = 'none';
}

// ── Build Inbox (read-only controller summary) ──

let buildInboxLoading = false;

const BUILD_INBOX_GROUPS = [
  { key: 'needsYou', title: 'Needs you', className: 'needs-you', detail: item => item.reason },
  { key: 'running', title: 'Running', className: 'running', detail: item => item.stage },
  { key: 'finished', title: 'Recently finished', className: 'finished', detail: item => item.resultSummary || item.result },
];

function isBuildInboxOpen() {
  return document.getElementById('build-inbox-view').style.display !== 'none';
}

function openBuildInbox() {
  document.getElementById('list-view').style.display = 'none';
  document.getElementById('term-view').style.display = 'none';
  document.getElementById('build-inbox-view').style.display = 'flex';
  loadBuildInbox();
}

function closeBuildInbox() {
  document.getElementById('build-inbox-view').style.display = 'none';
  document.getElementById('list-view').style.display = 'flex';
  loadSessions();
}

// Controller-derived strings are only ever assigned through textContent.
function textEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = String(text ?? '');
  return el;
}

async function loadBuildInbox() {
  if (buildInboxLoading) return;
  buildInboxLoading = true;
  const status = document.getElementById('build-inbox-status');
  status.className = 'build-inbox-status';
  status.textContent = 'Loading…';
  try {
    const res = await fetch('/api/build-inbox', { cache: 'no-store' });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data || data.ok !== true) {
      const reason = data && typeof data.message === 'string' ? data.message : `HTTP ${res.status}`;
      renderBuildInboxError(`Build inbox unavailable: ${reason}`);
      return;
    }
    renderBuildInbox(data);
  } catch {
    renderBuildInboxError('Build inbox unavailable: could not reach Matrix');
  } finally {
    buildInboxLoading = false;
  }
}

function renderBuildInboxError(message) {
  const status = document.getElementById('build-inbox-status');
// The controller reports the newest sign of progress (task events or live agent output) as
// "just now" / "12m ago" / "1.5h ago". A running build silent for a while may be stalled.
const BUILD_WARN_MINUTES = 10;
const BUILD_STALLED_MINUTES = 30;

function buildAgeMinutes(text) {
  const t = String(text || '').trim();
  if (t === 'just now') return 0;
  let m = /^(\d+(?:\.\d+)?)m ago$/.exec(t);
  if (m) return Number(m[1]);
  m = /^(\d+(?:\.\d+)?)h ago$/.exec(t);
  if (m) return Number(m[1]) * 60;
  return null;
}

function buildAgeClass(groupKey, text) {
  if (groupKey === 'needsYou') return 'age-warn';
  if (groupKey !== 'running') return '';
  const minutes = buildAgeMinutes(text);
  if (minutes === null) return '';
  if (minutes >= BUILD_STALLED_MINUTES) return 'age-stalled';
  return minutes >= BUILD_WARN_MINUTES ? 'age-warn' : '';
}

  status.className = 'build-inbox-status error';
  status.textContent = message;
  document.getElementById('build-inbox-content').replaceChildren();
}

// A build only opens a Matrix session when its controller-recorded Codex thread has
// exactly one live Matrix match. Never infer it from project, task text, or a cwd.
function buildSessionFor(item) {
  if (!item || typeof item.codexThreadId !== 'string' || !Array.isArray(lastSessionList)) return null;
  const matches = lastSessionList.filter(session => session.provider === 'codex' && session.codexThreadId === item.codexThreadId);
  return matches.length === 1 ? matches[0] : null;
}

function renderBuildInbox(data) {
  const fragment = document.createDocumentFragment();
  let total = 0;
  for (const group of BUILD_INBOX_GROUPS) {
    const items = Array.isArray(data[group.key]) ? data[group.key] : [];
    const count = Number.isInteger(data.counts?.[group.key]) ? data.counts[group.key] : items.length;
    total += count;
    const section = textEl('section', `inbox-group ${group.className}`);
    section.appendChild(textEl('h2', 'inbox-group-title', `${group.title} (${count})`));
    if (items.length === 0) section.appendChild(textEl('div', 'inbox-empty', 'None'));
    for (const item of items) {
      const session = buildSessionFor(item);
      const row = textEl('button', session ? 'inbox-item inbox-item-link' : 'inbox-item');
      row.type = 'button';
      row.disabled = !session;
      row.title = session ? 'Open build session' : 'No matching Matrix session is available';
      const top = textEl('div', 'inbox-item-top');
      top.appendChild(textEl('span', 'inbox-project', item.project));
      top.appendChild(textEl('span', 'inbox-detail', group.detail(item) || ''));
      if (group.key === 'finished' && item.outcome) {
        const outcome = item.outcome;
        const integration = outcome.integration?.state
          ? ` · integration ${outcome.integration.state}${outcome.integration.detail ? `: ${outcome.integration.detail}` : ''}`
          : '';
        top.appendChild(textEl('span', 'inbox-outcome', `${outcome.quality} · ${outcome.delivery} · ${outcome.disposition}${integration}`));
      }
      const meta = textEl('div', 'inbox-item-meta');
      meta.appendChild(textEl('span', 'inbox-task', item.taskId));
      row.append(top, meta);
      if (session) row.addEventListener('click', () => openTerminal(session.name));
      section.appendChild(row);
    }
    fragment.appendChild(section);
  }
  document.getElementById('build-inbox-content').replaceChildren(fragment);
  const status = document.getElementById('build-inbox-status');
  status.className = 'build-inbox-status';
  status.textContent = total === 0
    ? 'Nothing needs you, running, or recently finished'
    : `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

// ── TALK Button (press-and-hold voice input) ──

const talkBtn = document.getElementById('talk-btn');
let mediaRecorder = null;
let audioChunks = [];
let talkActive = false;

if (talkBtn) {
  talkBtn.addEventListener('touchstart', (e) => {
    e.preventDefault();
    startTalking();
  }, { passive: false });

  talkBtn.addEventListener('touchend', (e) => {
    e.preventDefault();
    stopTalking();
      if (item.updated) {
        const age = buildAgeClass(group.key, item.updated);
        const updated = textEl('span', `inbox-updated ${age}`.trim(), item.updated);
        updated.title = group.key === 'running'
          ? `Last activity ${item.updated}${age === 'age-stalled' ? ' — may be stalled' : ''}`
          : `Last update ${item.updated}`;
        top.appendChild(updated);
      }
  }, { passive: false });

  talkBtn.addEventListener('touchcancel', () => stopTalking());

  // Mouse fallback for testing on desktop
  talkBtn.addEventListener('mousedown', (e) => { e.preventDefault(); startTalking(); });
  talkBtn.addEventListener('mouseup', () => stopTalking());
}

async function startTalking() {
  if (talkActive) return;
  talkActive = true;
  talkBtn.classList.add('recording');
  talkBtn.textContent = 'REC';
  audioChunks = [];

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };
    mediaRecorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      if (audioChunks.length === 0) return;
      transcribeAudio(new Blob(audioChunks, { type: 'audio/webm' }));
    };
    mediaRecorder.start();
  } catch (err) {
    talkActive = false;
    talkBtn.classList.remove('recording');
    talkBtn.textContent = 'TALK';
    // Fallback: focus text input so user can type or use iOS dictation
    document.getElementById('text-input').focus();
  }
}

function stopTalking() {
  if (!talkActive) return;
  talkActive = false;
  talkBtn.classList.remove('recording');
  talkBtn.textContent = 'TALK';
  if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
}

async function transcribeAudio(blob) {
  try {
    talkBtn.textContent = '...';
    const formData = new FormData();
    formData.append('audio', blob, 'recording.webm');
    const res = await fetch('/api/transcribe', { method: 'POST', body: formData });
    const { text } = await res.json();
    if (text && text.trim()) {
      const input = document.getElementById('text-input');
      input.value = (input.value ? input.value + ' ' : '') + text.trim();
      input.focus();
    }
  } catch {} finally {
    talkBtn.textContent = 'TALK';
  }
}

document.getElementById('add-btn').addEventListener('click', showPicker);
document.getElementById('picker-close').addEventListener('click', closePicker);
document.getElementById('picker-overlay').addEventListener('click', closePicker);
document.getElementById('build-inbox-pin').addEventListener('click', openBuildInbox);
document.getElementById('build-inbox-back').addEventListener('click', closeBuildInbox);
document.getElementById('build-inbox-refresh').addEventListener('click', loadBuildInbox);
// Keep the ages fresh while the inbox is on screen so a stalled build shows up without a manual refresh.
setInterval(() => { if (!document.hidden && isBuildInboxOpen()) loadBuildInbox(); }, 60000);
