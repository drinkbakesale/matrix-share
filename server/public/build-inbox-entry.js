(function () {
  var params = new URLSearchParams(location.search);
  if (params.get('view') !== 'build-inbox') return;

  var from = params.get('from');
  var header = document.getElementById('build-inbox-header');
  if (from === 'desktop' && header) {
    var link = document.createElement('a');
    link.href = '/desktop.html';
    link.textContent = 'Return to desktop';
    link.style.cssText = 'margin-left:auto;font-size:12px;color:var(--green,#00ff41);';
    header.appendChild(link);

    // The ← button would otherwise show the phone session list; go back to the desktop page.
    document.addEventListener('click', function (event) {
      if (event.target.closest && event.target.closest('#build-inbox-back')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        location.href = '/desktop.html';
      }
    }, true);
  }

  if (typeof openBuildInbox === 'function') {
    openBuildInbox();
  }
})();
