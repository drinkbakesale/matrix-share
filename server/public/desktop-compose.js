// Desktop composer: slash-command autocomplete, the new-project form, and push-to-talk.
// Extracted from desktop.js; behaviour unchanged.

function autoResizeInput(el) {
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

// ── Slash Command Autocomplete ──

const slash = { skills: [], fetched: false, activeIdx: -1 };

async function fetchSkills() {
  if (slash.fetched) return slash.skills;
  try {
    const res = await fetch('/api/skills');
    slash.skills = await res.json();
  } catch { slash.skills = []; }
  slash.fetched = true;
  return slash.skills;
}

function updateSlashAutocomplete(input) {
  const menu = document.getElementById('slash-autocomplete');
  const val = input.value;

  if (typeof MatrixProvider !== 'undefined' && MatrixProvider.isCodex(typeof sessionRecord === 'function' ? sessionRecord(currentSession) : null)) {
    menu.style.display = 'none';
    slash.activeIdx = -1;
    return;
  }

  // Only trigger when the entire input starts with /
  if (!val.startsWith('/') || val.includes('\n')) {
    menu.style.display = 'none';
    slash.activeIdx = -1;
    return;
  }

  const query = val.slice(1).toLowerCase();
  fetchSkills().then(skills => {
    const matches = skills.filter(s => s.includes(query)).slice(0, 15);
    if (matches.length === 0) {
      menu.style.display = 'none';
      slash.activeIdx = -1;
      return;
    }
    slash.activeIdx = -1;
    menu.innerHTML = matches.map((s, i) =>
      `<div class="slash-item" data-idx="${i}" data-skill="${s}"><span class="slash-prefix">/</span>${s}</div>`
    ).join('');
    menu.style.display = 'block';
    menu.querySelectorAll('.slash-item').forEach(el => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        input.value = '/' + el.dataset.skill + ' ';
        menu.style.display = 'none';
        autoResizeInput(input);
        input.focus();
      });
    });
  });
}

document.getElementById('chat-input').addEventListener('input', function () {
  autoResizeInput(this);
  updateSlashAutocomplete(this);
});

document.getElementById('chat-input').addEventListener('keydown', (e) => {
  const menu = document.getElementById('slash-autocomplete');
  const menuOpen = menu.style.display !== 'none';
  const items = menuOpen ? menu.querySelectorAll('.slash-item') : [];

  if (menuOpen && items.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      slash.activeIdx = Math.min(slash.activeIdx + 1, items.length - 1);
      items.forEach((el, i) => el.classList.toggle('active', i === slash.activeIdx));
      items[slash.activeIdx].scrollIntoView({ block: 'nearest' });
      return;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      slash.activeIdx = Math.max(slash.activeIdx - 1, 0);
      items.forEach((el, i) => el.classList.toggle('active', i === slash.activeIdx));
      items[slash.activeIdx].scrollIntoView({ block: 'nearest' });
      return;
    } else if (e.key === 'Tab' || (e.key === 'Enter' && slash.activeIdx >= 0)) {
      e.preventDefault();
      const selected = items[slash.activeIdx >= 0 ? slash.activeIdx : 0];
      e.target.value = '/' + selected.dataset.skill + ' ';
      menu.style.display = 'none';
      slash.activeIdx = -1;
      autoResizeInput(e.target);
      return;
    } else if (e.key === 'Escape') {
      e.preventDefault();
      menu.style.display = 'none';
      slash.activeIdx = -1;
      return;
    }
  }

  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); }
  if (e.key === 'Escape') { document.getElementById('chat-input').blur(); }
});

// ── New Session ──
// The panel borrows the regular message bar (same box, Send button, slash menu and voice)
// while it is open, and hands it back to the chat view when it closes.

let sessionBeforeNew = null;
let newSessionStarting = false;
// Keep an idempotency key across a retry after a lost launch response. Generating a fresh UUID on
// each click could create a second durable Codex thread even though the first one launched.
let pendingCodexLaunch = null;
const chatBarHome = (() => {
  const bar = document.getElementById('chat-input-bar');
  return { parent: bar.parentNode, next: bar.nextSibling };
})();

function borrowChatBar() {
  document.getElementById('np-input-slot').appendChild(document.getElementById('chat-input-bar'));
  const input = document.getElementById('chat-input');
  input.placeholder = 'What do you want to work on?';
  input.value = '';
  autoResizeInput(input);
}

function returnChatBar() {
  chatBarHome.parent.insertBefore(document.getElementById('chat-input-bar'), chatBarHome.next);
  const input = document.getElementById('chat-input');
  input.placeholder = 'Type a message...';
  input.value = '';
  autoResizeInput(input);
  setNewSessionBusy(false);
}

function setNewSessionBusy(busy) {
  newSessionStarting = busy;
  const send = document.getElementById('chat-send');
  send.disabled = busy;
  send.textContent = busy ? 'Starting...' : 'Send';
}

// Providers and projects come from this Mac: Claude only if installed, Codex with the models its account lists.
async function loadNewSessionChoices(preferredPath) {
  const providerSel = document.getElementById('np-provider');
  const projectSel = document.getElementById('np-project');
  const status = document.getElementById('np-status');
  const option = (value, text, extra = {}) => Object.assign(document.createElement('option'), { value, textContent: text }, extra);
  try {
    const [providers, inactive, discovered] = await Promise.all([
      fetch('/api/providers').then(r => r.json()),
      fetch('/api/projects/inactive').then(r => r.json()).catch(() => ({ projects: [] })),
      fetch('/api/projects/discover').then(r => r.json()).catch(() => ({ projects: [] })),
    ]);
    if (providers.error) throw new Error(providers.error);
    providerSel.replaceChildren();
    if (providers.claude.available) providerSel.append(option('claude', 'Claude Code'));
    for (const m of providers.codex.models) providerSel.append(option(`codex:${m.id}`, `Codex · ${m.label}`));
    if (!providerSel.options.length) throw new Error(providers.codex.available
      ? 'Codex lists no models for this account. Run codex login.'
      : 'Install Claude Code or Codex first.');
    const seen = new Map();
    for (const p of [...(inactive.projects || []), ...(discovered.projects || [])]) if (p.path && !seen.has(p.path)) seen.set(p.path, p.name);
    if (preferredPath && !seen.has(preferredPath)) seen.set(preferredPath, preferredPath.split('/').pop());
    projectSel.replaceChildren(...[...seen].map(([p, n]) => option(p, `${n}  (${p})`, { selected: p === preferredPath })));
    syncNewSessionProject();
  } catch (err) {
    status.textContent = err.message;
    status.classList.add('error');
  }
}

function syncNewSessionProject() {
  const codex = document.getElementById('np-provider').value.startsWith('codex:');
  document.getElementById('np-project-row').hidden = !codex;
}

function showNewProject() {
  if (newSessionOpen()) { document.getElementById('chat-input').focus(); return; }
  sessionBeforeNew = currentSession;
  document.getElementById('empty-state').style.display = 'none';
  document.getElementById('chat-view').style.display = 'none';
  document.getElementById('new-project-view').style.display = 'flex';
  if (ws) { ws.close(); ws = null; }
  currentSession = null;
  renderSidebar();

  const status = document.getElementById('np-status');
  status.textContent = '';
  status.classList.remove('error');
  borrowChatBar();
  document.getElementById('chat-input').focus();
  const parent = sessionBeforeNew && typeof sessionRecord === 'function' ? sessionRecord(sessionBeforeNew) : null;
  loadNewSessionChoices(parent && parent.path || null);
}

function newSessionOpen() {
  return document.getElementById('new-project-view').style.display !== 'none';
}

// Back to whatever was on screen before the panel opened.
function closeNewProject() {
  if (newSessionStarting) return;
  document.getElementById('new-project-view').style.display = 'none';
  returnChatBar();
  const back = sessionBeforeNew && sessions.find(s => s.name === sessionBeforeNew) ? sessionBeforeNew : null;
  sessionBeforeNew = null;
  if (back) { selectProject(back); focusChatInput(); }
  else document.getElementById('empty-state').style.display = '';
}

// Called by sendText() while the panel is open.
async function startNewSession() {
  if (newSessionStarting) return;
  const input = document.getElementById('chat-input');
  const request = input.value.trim();
  if (!request) { input.focus(); return; }

  const status = document.getElementById('np-status');
  setNewSessionBusy(true);
  document.getElementById('slash-autocomplete').style.display = 'none';
  status.classList.remove('error');
  const provider = document.getElementById('np-provider').value;
  status.textContent = provider === 'claude' ? 'Picking the project and starting Claude…' : 'Starting Codex in this project…';

  try {
    let url = '/api/sessions/new';
    let body = { request, parts: MatrixFiles.parts(input, request) || undefined };
    if (provider !== 'claude') {
      const cwd = document.getElementById('np-project').value;
      if (!cwd) throw new Error('Choose a project for the Codex session.');
      const projectOption = document.getElementById('np-project').selectedOptions[0];
      const projectName = projectOption.textContent.split('  (')[0].replace(/[^A-Za-z0-9_. -]/g, '').trim() || 'project';
      const sel = sessionBeforeNew && typeof sessionRecord === 'function' ? sessionRecord(sessionBeforeNew) : null;
      // Continue an existing Codex coordinator's run only when starting in that same folder.
      const parent = sel && sel.provider === 'codex' && sel.matrixBindingId && sel.path === cwd ? sel : null;
      if (MatrixFiles.parts(input, request)) throw new Error('Attachments are not available for Codex sessions in Matrix.');
      url = '/api/codex-sessions/new';
      const launchKey = JSON.stringify({ provider, parent: parent ? parent.matrixBindingId : '', cwd, request });
      if (!pendingCodexLaunch || pendingCodexLaunch.key !== launchKey) {
        const rid = (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
          ? globalThis.crypto.randomUUID()
          : ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, c => (c ^ (globalThis.crypto || crypto).getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));
        pendingCodexLaunch = { key: launchKey, requestId: rid };
      }
      body = {
        cwd, request, requestId: pendingCodexLaunch.requestId,
        model: provider.slice('codex:'.length),
        project: (parent && (parent.matrixProject || parent.projectName)) || projectName,
        lane: 'coordinator',
        ...(parent ? { parentBindingId: parent.matrixBindingId } : {}),
      };
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({ error: `server answered ${res.status}` }));
    if (!res.ok || !data.ok) throw new Error(data.error || `server answered ${res.status}`);
    if (provider !== 'claude') pendingCodexLaunch = null;
    await loadSessions();
    document.getElementById('new-project-view').style.display = 'none';
    MatrixFiles.reset(input);
    returnChatBar();
    sessionBeforeNew = null;
    selectProject(data.session);
    focusChatInput();
  } catch (err) {
    status.classList.add('error');
    status.textContent = err.message;
    setNewSessionBusy(false);
    input.focus();
  }
}

MatrixFiles.install(document.getElementById('chat-input'));
document.getElementById('new-project-btn').addEventListener('click', showNewProject);
document.getElementById('np-close').addEventListener('click', closeNewProject);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && newSessionOpen()) { e.preventDefault(); closeNewProject(); }
});

// ── PTT (Push-to-Talk) — Live SpeechRecognition + server-side sounds ──

const ptt = { active: false, recognition: null, finalTranscript: '' };

// Sounds play server-side through the USB mic speaker via sounddevice
function pttPlaySquelch(type) {
  fetch('/api/ptt/sound', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type }),
  }).catch(() => {});
}

// F2 keydown/keyup from the QX18A PTT button (direct — no SSE relay needed)
document.addEventListener('keydown', (e) => {
  if (e.key === 'F2' || e.code === 'F2') {
    e.preventDefault();
    e.stopPropagation();
    if (!ptt.active) pttStart();
  }
}, true);

document.addEventListener('keyup', (e) => {
  if (e.key === 'F2' || e.code === 'F2') {
    e.preventDefault();
    e.stopPropagation();
    if (ptt.active) pttStop();
  }
}, true);

function setupPTT() {
  // Nothing to set up — F2 key listeners handle everything
}

async function pttStart() {
  if (ptt.active) return;
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    console.error('[PTT] SpeechRecognition not available');
    return;
  }

  ptt.active = true;
  ptt.finalTranscript = '';
  pttPlaySquelch('open');

  const input = document.getElementById('chat-input');
  input.value = '';
  input.dataset.origPlaceholder = input.placeholder;
  input.placeholder = '🎙 Listening...';
  input.style.borderColor = 'var(--green)';
  input.style.boxShadow = '0 0 8px var(--green-glow)';

  ptt.recognition = new SpeechRecognition();
  ptt.recognition.continuous = true;
  ptt.recognition.interimResults = true;
  ptt.recognition.lang = 'en-US';

  // Track where this session's results start so we don't repeat old ones
  let resultStartIdx = -1;

  ptt.recognition.onresult = (event) => {
    if (resultStartIdx < 0) resultStartIdx = event.resultIndex;
    let interim = '';
    let final = '';
    for (let i = resultStartIdx; i < event.results.length; i++) {
      if (event.results[i].isFinal) final += event.results[i][0].transcript;
      else interim += event.results[i][0].transcript;
    }
    ptt.finalTranscript = final;
    input.value = (final + interim).trim();
    autoResizeInput(input);
  };

  ptt.recognition.onerror = (event) => { console.log('[PTT] recognition error:', event.error); };

  ptt.recognition.onend = () => {
    // If the button is still held, restart (the browser auto-stops after silence)
    if (ptt.active) { try { ptt.recognition.start(); } catch {} }
  };

  try {
    ptt.recognition.start();
    console.log('[PTT] live recognition started');
  } catch (err) {
    console.error('[PTT] start error:', err);
    ptt.active = false;
  }
}

function pttStop() {
  if (!ptt.active) return;
  ptt.active = false;
  pttPlaySquelch('close');

  const input = document.getElementById('chat-input');
  input.style.borderColor = '';
  input.style.boxShadow = '';

  if (ptt.recognition) {
    ptt.recognition.onend = null;
    try { ptt.recognition.stop(); } catch {}
    ptt.recognition = null;
  }

  // Second pass: clean up the transcript
  const rawText = input.value.trim();
  if (rawText) {
    input.placeholder = 'Cleaning up...';
    pttCleanup(rawText).then(cleaned => {
      input.value = cleaned;
      input.placeholder = input.dataset.origPlaceholder || 'Type a message...';
      input.focus();
      console.log('[PTT] cleaned:', cleaned);
    });
  } else {
    input.placeholder = input.dataset.origPlaceholder || 'Type a message...';
  }
}

async function pttCleanup(rawText) {
  try {
    const res = await fetch('/api/ptt/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: rawText }),
    });
    const { text } = await res.json();
    return text || rawText;
  } catch {
    return rawText;
  }
}

document.getElementById('np-provider').addEventListener('change', syncNewSessionProject);
