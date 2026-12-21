// Runs inside the sandboxed output frame, on the output's own origin, for the PDF/image wrapper
// pages the helper serves. It reports what really happened (decoded / rendered / failed) to the
// helper at /__vc/outcome; the shell reads that outcome and only then claims "Rendered".
(function () {
  'use strict';
  var ds = document.documentElement.dataset;
  var src = ds.src;
  var kind = ds.kind;
  var sent = false;
  function report(state) {
    if (sent) return;
    sent = true;
    try { fetch('/__vc/outcome', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: state }) }); } catch (e) { /* the shell times out to unknown */ }
  }
  function show(msg) { var n = document.getElementById('note'); if (n) { n.textContent = msg; n.hidden = false; } }
  if (kind === 'image') {
    var img = document.getElementById('img');
    var done = function () { if (img.naturalWidth > 0) report('ok'); else { show('This image could not be decoded.'); report('error'); } };
    if (img.complete) done();
    else { img.addEventListener('load', done); img.addEventListener('error', function () { show('This image could not be decoded.'); report('error'); }); }
    return;
  }
  var failed = function () { show('This PDF could not be loaded.'); report('error'); };
  fetch(src, { credentials: 'same-origin' }).then(function (r) {
    if (!r.ok) throw new Error('status');
    return r.arrayBuffer();
  }).then(function (buf) {
    if (String.fromCharCode.apply(null, new Uint8Array(buf.slice(0, 5))) !== '%PDF-') throw new Error('magic');
    var obj = document.getElementById('native');
    if (navigator.pdfViewerEnabled) { obj.hidden = false; report('ok'); return undefined; }
    // This browser has no built-in PDF viewer (e.g. headless): draw the pages ourselves.
    return import('/__vc/pdfjs/pdf.min.mjs').then(function (pdfjs) {
      pdfjs.GlobalWorkerOptions.workerSrc = '/__vc/pdfjs/pdf.worker.min.mjs';
      return pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise.then(function (doc) {
        var pages = document.getElementById('pages');
        pages.hidden = false;
        var chain = Promise.resolve();
        var count = Math.min(doc.numPages, 40);
        var drawn = 0;
        var draw = function (n) {
          return doc.getPage(n).then(function (page) {
            var base = page.getViewport({ scale: 1 });
            var scale = Math.min(3, Math.max(0.2, (document.documentElement.clientWidth - 16) / base.width));
            var vp = page.getViewport({ scale: scale });
            var canvas = document.createElement('canvas');
            canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
            pages.appendChild(canvas);
            return page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise.then(function () {
              drawn += 1;
              if (drawn === 1) report('ok');
            });
          });
        };
        for (var i = 1; i <= count; i += 1) chain = chain.then(draw.bind(null, i));
        return chain;
      });
    });
  }).catch(failed);
}());
