// matrix-chat.js — the conversational view of a session (shared by the phone and desktop
// clients). The server pushes { type: 'chat', reset, available, items, status } over the same
// WebSocket as the terminal stream; this module renders the bubbles (yours on the right,
// Claude's on the left), the status line, and the Chat / Raw toggle.
//
// Nothing here is parsed from terminal text: the items come from the session's transcript.
(function (global) {
  'use strict';

  var MODE_KEY = 'matrix.viewMode';
  var MAX_ITEMS = 400;

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // A deliberately small formatter: escaped first, then headings, bold and inline code.
  function formatText(text) {
    var out = escapeHtml(text);
    out = out.replace(/^#{1,6} +(.+)$/gm, '<strong class="chat-h">$1</strong>');
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    return out;
  }

  function elapsed(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  }

  function readMode() {
    try { return global.localStorage.getItem(MODE_KEY) === 'raw' ? 'raw' : 'chat'; } catch (e) { return 'chat'; }
  }

  // options: log (scrolling container), statusLine, toggle (button), rawEls (elements shown
  // only in Raw view), doc, now
  function create(options) {
    var doc = options.doc || global.document;
    var log = options.log;
    var statusLine = options.statusLine;
    var toggle = options.toggle;
    var rawEls = options.rawEls || [];
    var now = options.now || function () { return Date.now(); };
    var mode = readMode();
    var available = false;
    var status = { state: 'idle', activity: '', since: 0 };
    var seen = Object.create(null);
    var ticker = null;
    var onModeChange = options.onModeChange || function () {};

    function nearBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < 80; }

    function showing() { return mode === 'chat' && available ? 'chat' : 'raw'; }

    function applyMode() {
      var view = showing();
      log.hidden = view !== 'chat';
      if (statusLine) statusLine.hidden = view !== 'chat' || status.state === 'idle';
      rawEls.forEach(function (el) { if (el) el.hidden = view === 'chat'; });
      if (toggle) {
        toggle.textContent = mode === 'chat' ? 'Chat' : 'Raw';
        toggle.setAttribute('aria-pressed', mode === 'chat' ? 'true' : 'false');
        toggle.title = mode === 'chat'
          ? (available ? 'Showing the conversation. Tap for the raw terminal.' : 'No conversation file for this session yet; showing the raw terminal.')
          : 'Showing the raw terminal. Tap for the conversation.';
      }
      if (view === 'chat') log.scrollTop = log.scrollHeight;
      onModeChange(view);
    }

    function addItem(item) {
      if (!item || seen[item.id]) return;
      seen[item.id] = true;
      var role = item.role === 'user' ? 'user' : item.role === 'question' ? 'question' : 'assistant';
      // One Claude bubble per turn: everything Claude says between two of your messages is
      // added to the same bubble rather than starting a new one.
      var last = log.lastElementChild;
      var lastBubble = last && /\bchat-row-claude\b/.test(last.className) ? last.firstElementChild : null;
      if (role === 'assistant' && lastBubble && /\bchat-assistant\b/.test(lastBubble.className)) {
        var part = doc.createElement('div');
        part.className = 'chat-part';
        part.innerHTML = formatText(item.text);
        lastBubble.appendChild(part);
        return;
      }
      var row = doc.createElement('div');
      row.className = 'chat-row chat-row-' + (role === 'user' ? 'user' : 'claude');
      var bubble = doc.createElement('div');
      bubble.className = 'chat-bubble chat-' + role;
      bubble.innerHTML = formatText(item.text);
      row.appendChild(bubble);
      log.appendChild(row);
      var rows = log.querySelectorAll('.chat-row');
      for (var i = 0; i < rows.length - MAX_ITEMS; i++) rows[i].remove();
    }

    function renderStatus() {
      if (!statusLine) return;
      statusLine.setAttribute('data-state', status.state);
      if (status.state === 'working') {
        statusLine.innerHTML = '<span class="chat-dot" aria-hidden="true"></span>'
          + '<span class="chat-activity">' + escapeHtml(status.activity || 'Working') + '</span>'
          + '<span class="chat-elapsed">' + (status.since ? elapsed(now() - status.since) : '') + '</span>';
      } else if (status.state === 'waiting') {
        statusLine.innerHTML = '<span class="chat-dot" aria-hidden="true"></span>'
          + '<span class="chat-activity">Waiting for your reply</span>';
      } else {
        statusLine.innerHTML = '';
      }
      statusLine.hidden = showing() !== 'chat' || status.state === 'idle';
    }

    function setStatus(next) {
      if (!next) return;
      status = { state: next.state || 'idle', activity: next.activity || '', since: next.since || 0 };
      renderStatus();
      if (status.state === 'working' && !ticker) {
        ticker = global.setInterval(function () { if (status.state === 'working') renderStatus(); }, 1000);
      } else if (status.state !== 'working' && ticker) {
        global.clearInterval(ticker); ticker = null;
      }
    }

    function apply(msg) {
      var follow = nearBottom();
      if (msg.reset) {
        log.innerHTML = '';
        seen = Object.create(null);
        available = !!msg.available;
      } else if (msg.available) {
        available = true;
      }
      (msg.items || []).forEach(addItem);
      setStatus(msg.status);
      if (msg.reset) applyMode();
      else if (follow) log.scrollTop = log.scrollHeight;
    }

    function clear() {
      log.innerHTML = '';
      seen = Object.create(null);
      available = false;
      setStatus({ state: 'idle' });
      applyMode();
    }

    if (toggle) {
      toggle.addEventListener('click', function () {
        mode = mode === 'chat' ? 'raw' : 'chat';
        try { global.localStorage.setItem(MODE_KEY, mode); } catch (e) {}
        applyMode();
      });
    }
    applyMode();

    return {
      apply: apply,
      clear: clear,
      showing: showing,
      mode: function () { return mode; },
    };
  }

  global.MatrixChat = { create: create, formatText: formatText, elapsed: elapsed };
})(typeof window !== 'undefined' ? window : globalThis);
