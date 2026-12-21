// Setup page: live checklist from /api/setup/status, one-click Copy for every command, and the phone side
// (Home Screen, notifications) checked on THIS device. Text is set with textContent only.
(function () {
  'use strict';
  var GROUPS = [
    ['computer', 'This Mac'],
    ['provider', 'Claude and Codex'],
    ['phone', 'Your phone'],
    ['browser', 'Chrome (optional)'],
    ['build', 'Build controller (optional)']
  ];
  var $ = function (id) { return document.getElementById(id); };
  var el = function (tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  var status = null;
  var busy = false;

  function setErr(t) { $('err').textContent = t || ''; }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta); return ok;
  }

  function actionNode(check) {
    var a = check.action; if (!a || check.state === 'ok') return null;
    var box = el('div');
    if (a.kind === 'command') {
      var line = el('div', 'cmd');
      line.appendChild(el('code', null, a.command));
      var btn = el('button', 'primary', 'Copy');
      var note = el('p', 'copied'); note.setAttribute('role', 'status');
      btn.addEventListener('click', function () {
        copyText(a.command).then(function (ok) {
          note.textContent = ok ? 'Copied. Paste it into Terminal and press Return, then tap Re-run checks.' : 'Could not copy automatically. Select the command above and copy it.';
        });
      });
      line.appendChild(btn); box.appendChild(line); box.appendChild(note);
    } else if (a.kind === 'instructions') {
      box.appendChild(el('p', 'steps', a.text));
    } else if (a.kind === 'link') {
      var l = el('a', 'link', a.label); l.href = a.url; l.target = '_blank'; l.rel = 'noopener noreferrer'; box.appendChild(l);
    } else if (a.kind === 'button' && a.button === 'test-alert') {
      var row = el('div', 'cmd');
      var send = el('button', 'primary', a.label);
      send.addEventListener('click', sendTest);
      row.appendChild(send);
      if (status && status.testAlert && status.testAlert.state === 'sent') {
        var got = el('button', null, 'I received it');
        got.addEventListener('click', confirmTest);
        row.appendChild(got);
      }
      box.appendChild(row);
    }
    return box;
  }

  function rowNode(check) {
    var li = el('li', 'row ' + check.state);
    li.id = 'chk-' + check.id.replace(/[^a-z0-9]/gi, '-');
    var head = el('div', 'head');
    head.appendChild(el('span', 'badge', check.state === 'ok' ? 'Done' : check.state === 'optional' ? 'Optional' : 'To do'));
    head.appendChild(el('span', 'label', check.label));
    li.appendChild(head);
    li.appendChild(el('p', 'msg', check.message));
    var act = actionNode(check); if (act) li.appendChild(act);
    return li;
  }

  function render() {
    var s = status; if (!s) return;
    var done = s.summary.ok, total = s.summary.required;
    $('progress').textContent = s.complete ? 'Everything is set up.' : done + ' of ' + total + ' required steps done.';
    $('bar-fill').style.width = (total ? Math.round(100 * done / total) : 0) + '%';
    var next = s.checks.filter(function (c) { return c.required && c.state !== 'ok'; })[0];
    var nextEl = $('next');
    if (next) { nextEl.hidden = false; nextEl.textContent = 'Next: ' + next.label + '. ' + next.message; } else { nextEl.hidden = true; }
    var host = $('groups'); host.textContent = '';
    GROUPS.forEach(function (g) {
      var items = s.checks.filter(function (c) { return c.group === g[0]; });
      if (!items.length) return;
      var sec = el('section'); sec.appendChild(el('h2', null, g[1]));
      var ul = el('ul', 'rows');
      items.forEach(function (c) { var n = rowNode(c); if (next && c.id === next.id) n.classList.add('focus'); ul.appendChild(n); });
      sec.appendChild(ul); host.appendChild(sec);
    });
    renderDevice();
  }

  function signature(j) { return JSON.stringify([j.checks.map(function (c) { return c.id + c.state; }), j.testAlert && j.testAlert.state]); }
  function load(silent) {
    if (busy) return Promise.resolve();
    busy = true;
    if (silent !== true) { $('recheck').disabled = true; $('progress').textContent = 'Checking…'; setErr(''); }
    return fetch('/api/setup/status', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { if (!r.ok) throw new Error('The Mac answered with an error (' + r.status + ').'); return r.json(); })
      .then(function (j) { var same = status && silent === true && signature(status) === signature(j); status = j; if (!same) render(); })
      .catch(function (e) { setErr('Could not run the checks: ' + e.message + ' Is Matrix running on the Mac?'); $('progress').textContent = 'Could not check.'; })
      .then(function () { busy = false; $('recheck').disabled = false; });
  }

  function sendTest() {
    setErr('');
    fetch('/api/setup/test-alert', { method: 'POST', credentials: 'same-origin' })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        var failure = x.ok ? '' : (x.j.message || 'The test alert failed.');
        if (x.ok) $('dev-msg').textContent = x.j.message;
        return load().then(function () { if (failure) setErr(failure); });
      })
      .catch(function (e) { setErr('Could not send the test: ' + e.message); });
  }
  function confirmTest() {
    fetch('/api/setup/test-alert/confirm', { method: 'POST', credentials: 'same-origin' }).then(load);
  }

  // ── This device (meaningful on a phone) ──
  var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  var isPhone = /iPhone|iPad|Android/i.test(navigator.userAgent);
  var devState = { permission: 'Notification' in window ? Notification.permission : 'unsupported', swReady: null, subscribed: null };

  function b64(base64String) {
    var padding = '='.repeat((4 - base64String.length % 4) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(base64); var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function withTimeout(p, ms, what) { return Promise.race([p, new Promise(function (_, rej) { setTimeout(function () { rej(new Error(what + ' timed out')); }, ms); })]); }

  function refreshDevice() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) { devState.swReady = false; devState.subscribed = false; return Promise.resolve(); }
    return navigator.serviceWorker.getRegistration().then(function (reg) {
      devState.swReady = !!reg;
      return reg ? reg.pushManager.getSubscription() : null;
    }).then(function (sub) { devState.subscribed = !!sub; }).catch(function () { devState.subscribed = false; });
  }

  function renderDevice() {
    var show = isPhone || (status && status.local === false);
    $('this-device').hidden = !show;
    if (!show) return;
    var list = $('dev-list'); list.textContent = '';
    function add(ok, label, msg) {
      var li = el('li', 'row ' + (ok ? 'ok' : 'todo'));
      var head = el('div', 'head'); head.appendChild(el('span', 'badge', ok ? 'Done' : 'To do')); head.appendChild(el('span', 'label', label));
      li.appendChild(head); li.appendChild(el('p', 'msg', msg)); list.appendChild(li);
    }
    add(standalone, 'Added to the Home Screen', standalone ? 'You opened Matrix from the Home Screen.' : 'In Safari tap Share, then Add to Home Screen, and open Matrix from the new icon. iPhone alerts only work from there.');
    add(devState.permission === 'granted', 'Notifications allowed', devState.permission === 'granted' ? 'Allowed.' : devState.permission === 'denied' ? 'Blocked. Open Settings, then Matrix, then Notifications, and allow them.' : devState.permission === 'unsupported' ? 'This browser cannot show alerts. Use the Home Screen app.' : 'Tap Enable notifications below.');
    add(devState.subscribed === true, 'This phone is subscribed', devState.subscribed ? 'The Mac has this phone on its alert list.' : 'Not subscribed yet. Tap Enable notifications below.');
    $('enable').disabled = devState.permission === 'denied' || devState.permission === 'unsupported';
  }

  function enable() {
    var msg = $('dev-msg'); msg.textContent = 'Working…'; setErr('');
    var reg;
    return withTimeout(navigator.serviceWorker.register('/sw.js'), 8000, 'Starting the alert helper')
      .then(function () { return withTimeout(navigator.serviceWorker.ready, 8000, 'Waiting for the alert helper'); })
      .then(function (r) { reg = r; return Notification.requestPermission(); })
      .then(function (perm) { devState.permission = perm; if (perm !== 'granted') throw new Error('Notifications were not allowed.'); return reg.pushManager.getSubscription(); })
      .then(function (old) { return old ? old.unsubscribe() : null; })
      .then(function () { return fetch('/api/push/vapid-key', { credentials: 'same-origin' }); })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok || !j.publicKey) throw new Error('The Mac has no alert keys. Run the installer again.'); return j.publicKey; }); })
      .then(function (key) { return withTimeout(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) }), 12000, 'Subscribing'); })
      .then(function (sub) {
        return fetch('/api/push/subscribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) })
          .then(function (r) { if (!r.ok) throw new Error('The Mac did not save this phone (' + r.status + ').'); });
      })
      .then(function () { msg.textContent = 'Notifications are on. Now send a test alert.'; return refreshDevice(); })
      .then(function () { render(); return load(); })
      .catch(function (e) { msg.textContent = ''; setErr(e.message + (standalone ? '' : ' (Open Matrix from the Home Screen icon, not Safari.)')); return refreshDevice().then(renderDevice); });
  }

  $('recheck').addEventListener('click', function () { refreshDevice().then(function () { return load(); }); });
  $('enable').addEventListener('click', enable);
  refreshDevice().then(load);
  setInterval(function () { if (!document.hidden && status && !status.complete) { refreshDevice().then(function () { return load(true); }); } }, 15000);
})();
