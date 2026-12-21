'use strict';
// Spike demo page. The pairing code lives in a closure variable only: never in storage or a URL.
(function () {
  let pairing = null;
  const $ = (id) => document.getElementById(id);

  function api(path, options) {
    const headers = Object.assign({ 'X-VC-Pairing': pairing || '' }, (options && options.headers) || {});
    return fetch(path, Object.assign({}, options, { headers, credentials: 'omit', cache: 'no-store' }))
      .then((r) => r.json().then((body) => ({ status: r.status, body })));
  }

  function grant(output) {
    return api('/api/visual-spike/grants', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ output }),
    }).then((r) => {
      if (r.status !== 200) throw new Error(r.body.error || ('grant failed: ' + r.status));
      return r.body.launchUrl;
    });
  }

  // Explicit user gesture -> ordinary browser tab, no opener, no referrer. The return value of
  // window.open is deliberately discarded: no WindowProxy is kept, and with noopener it is null.
  function openExternally(url, stateEl) {
    window.open(url, '_blank', 'noopener,noreferrer');
    stateEl.textContent = 'Opened externally: outcome unknown. Close that browser tab yourself; it does not follow Matrix.';
    stateEl.dataset.state = 'opened-externally';
  }

  function button(label, action, onClick) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.dataset.action = action; b.addEventListener('click', onClick);
    return b;
  }

  function showInViewer(url, description) {
    $('viewer').src = url;
    $('viewer-state').textContent = description;
  }

  function render(data) {
    const outs = $('outputs'); outs.textContent = '';
    for (const o of data.outputs) {
      const box = document.createElement('div'); box.className = 'item'; box.dataset.output = o.id;
      const title = document.createElement('div'); title.textContent = o.id + ' (' + o.origin + ')';
      const state = document.createElement('div'); state.className = 'state'; state.textContent = 'Not opened';
      const row = document.createElement('div'); row.className = 'row';
      row.append(
        button('Show here', 'show', () => grant(o.id).then((url) => {
          showInViewer(url, 'Showing output ' + o.id + ' in the isolated preview origin.');
          state.textContent = 'Shown in viewer'; state.dataset.state = 'shown';
        }).catch((e) => { state.textContent = e.message; state.dataset.state = 'error'; })),
        button('Open in browser', 'open', () => {
          // A fresh single-use ticket per open; the gateway URL, never the upstream address.
          grant(o.id).then((url) => openExternally(url, state))
            .catch((e) => { state.textContent = e.message; state.dataset.state = 'error'; });
        }),
      );
      box.append(title, row, state); outs.append(box);
    }
    const sites = $('sites'); sites.textContent = '';
    for (const s of data.externalSites) {
      const box = document.createElement('div'); box.className = 'item'; box.dataset.site = s.id;
      const title = document.createElement('div'); title.textContent = s.label + ' (' + s.url + ')';
      const state = document.createElement('div'); state.className = 'state'; state.textContent = 'Not opened';
      const row = document.createElement('div'); row.className = 'row';
      row.append(
        button('Try embedding', 'embed', () => {
          showInViewer(s.url, 'Tried to embed ' + s.label + '. If the frame stays blank or shows an error, the site refuses embedding: use Open in browser.');
          state.textContent = 'Embed attempted'; state.dataset.state = 'embed-attempted';
        }),
        button('Open in browser', 'open', () => openExternally(s.url, state)),
      );
      box.append(title, row, state); sites.append(box);
    }
  }

  $('pair').addEventListener('submit', (e) => {
    e.preventDefault();
    pairing = $('code').value.trim();
    $('code').value = '';
    api('/api/visual-spike/outputs').then((r) => {
      if (r.status !== 200) { pairing = null; $('pair-state').textContent = 'Pairing refused'; $('pair-state').dataset.state = 'refused'; return; }
      $('pair-state').textContent = 'Paired'; $('pair-state').dataset.state = 'paired';
      render(r.body);
    });
  });
})();
