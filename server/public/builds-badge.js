// Desktop "Builds" button badge: number of active builds (running + waiting on you).
(function () {
  var badge = document.getElementById('builds-badge');
  if (!badge) return;
  var POLL_MS = 30000;
  function count(data) {
    var c = data && data.counts || {};
    function n(key) {
      if (Number.isInteger(c[key])) return c[key];
      return Array.isArray(data[key]) ? data[key].length : 0;
    }
    return n('running') + n('needsYou');
  }
  async function refresh() {
    if (document.hidden) return;
    try {
      var res = await fetch('/api/build-inbox', { cache: 'no-store' });
      if (!res.ok) {
        // No build controller on this Mac: the feature does not apply, so hide the button instead of showing a permanent "!".
        var body = null;
        try { body = await res.json(); } catch (e) { /* not JSON */ }
        if (body && (body.error === 'unavailable' || body.error === 'not_configured')) {
          var btn = document.getElementById('builds-btn');
          if (btn) btn.hidden = true;
          clearInterval(timer);
          return;
        }
        throw new Error('HTTP ' + res.status);
      }
      var active = count(await res.json());
      badge.textContent = String(active);
      badge.hidden = active === 0;
      badge.title = '';
    } catch (err) {
      badge.textContent = '!';
      badge.hidden = false;
      badge.title = 'Build count unavailable: ' + err.message;
    }
  }
  var timer = setInterval(refresh, POLL_MS);
  refresh();
  document.addEventListener('visibilitychange', refresh);
})();
