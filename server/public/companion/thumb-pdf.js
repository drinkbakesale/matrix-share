// Draws page 1 of ONE pdf for a Project outputs thumbnail. Runs inside a sandboxed frame WITHOUT
// allow-same-origin (an opaque origin): it cannot read the shell's DOM, cookies or local API, and
// it never navigates. The shell posts the bytes in; this page reports only ready / ok / failed.
(function () {
  'use strict';
  var started = false;
  // This frame has an opaque origin: relative import() has no usable base, so resolve against our own script URL.
  var SELF = document.currentScript && document.currentScript.src;
  function abs(p) { return new URL(p, SELF).href; }
  function report(ok, why) { try { parent.postMessage({ type: 'vc-thumb-pdf-result', ok: ok, why: ok ? undefined : String(why || '').slice(0, 120) }, '*'); } catch (e) { /* parent gone */ } }
  function render(buf, width) {
    if (String.fromCharCode.apply(null, new Uint8Array(buf.slice(0, 5))) !== '%PDF-') return Promise.reject(new Error('magic'));
    return import(abs('/vendor/pdfjs/pdf.min.mjs')).then(function (pdfjs) {
      pdfjs.GlobalWorkerOptions.workerSrc = abs('/vendor/pdfjs/pdf.worker.min.mjs');
      return pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
    }).then(function (doc) {
      return doc.getPage(1);
    }).then(function (page) {
      var base = page.getViewport({ scale: 1 });
      var vp = page.getViewport({ scale: Math.min(3, Math.max(0.2, width / base.width)) });
      var canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
      document.body.appendChild(canvas);
      return page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    });
  }
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (ev.source !== parent || started || !d || d.type !== 'vc-thumb-pdf' || !(d.bytes instanceof ArrayBuffer)) return;
    started = true;
    render(d.bytes, Number(d.width) > 0 ? Math.min(Number(d.width), 1200) : 480).then(function () { report(true); }, function (e) { report(false, e && e.message); });
  });
  try { parent.postMessage({ type: 'vc-thumb-pdf-ready' }, '*'); } catch (e) { /* parent gone */ }
}());
