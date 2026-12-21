// Hold-to-talk recorder shared by Matrix pages. Press and hold the button,
// speak, release: `onAudio(blob, filename)` gets the recording. iOS Safari
// cannot record webm, so the format is whatever this browser supports
// (audio/mp4 on iPhone/iPad, webm elsewhere); Matrix's /transcribe paths
// convert any of them with ffmpeg.
(function (root) {
  'use strict';
  const TYPES = [['audio/webm;codecs=opus', 'webm'], ['audio/webm', 'webm'], ['audio/mp4', 'm4a'], ['audio/aac', 'aac']];

  function pickType() {
    if (typeof MediaRecorder === 'undefined') return null;
    if (typeof MediaRecorder.isTypeSupported !== 'function') return ['', 'm4a'];
    return TYPES.find(([t]) => MediaRecorder.isTypeSupported(t)) || ['', 'm4a'];
  }

  // button: element to hold. onState(state, detail): 'idle' | 'starting' | 'recording' | 'unsupported' | 'denied'.
  // onAudio(blob, filename) is called after release, unless the hold was shorter than minMs.
  function attach(button, { onAudio, onState = () => {}, onPress = () => {}, minMs = 300 } = {}) {
    const type = pickType();
    if (!type || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { onState('unsupported'); return { supported: false }; }
    let rec = null; let stream = null; let chunks = []; let started = 0; let holding = false;

    async function start(e) {
      e.preventDefault();
      if (holding) return;
      holding = true;
      onPress();
      onState('starting');
      try {
        // Asked for inside the press itself: iOS only grants the mic from a user gesture.
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        holding = false;
        onState('denied', err && err.message);
        return;
      }
      if (!holding) { stop(); return; } // released while the permission prompt was up
      chunks = [];
      rec = new MediaRecorder(stream, type[0] ? { mimeType: type[0] } : undefined);
      rec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
      rec.onstop = () => {
        const held = Date.now() - started;
        const mime = rec.mimeType || type[0] || 'audio/mp4';
        const ext = /webm/.test(mime) ? 'webm' : /aac/.test(mime) ? 'aac' : 'm4a';
        release();
        onState('idle');
        if (held >= minMs && chunks.length) onAudio(new Blob(chunks, { type: mime }), `dictation.${ext}`);
      };
      started = Date.now();
      rec.start();
      onState('recording');
    }

    function release() {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }

    function stop() {
      if (!holding && !rec) return;
      holding = false;
      if (rec && rec.state === 'recording') { rec.stop(); rec = null; return; }
      rec = null;
      release();
      onState('idle');
    }

    button.addEventListener('pointerdown', start);
    button.addEventListener('pointerup', stop);
    button.addEventListener('pointercancel', stop);
    button.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') stop(); });
    button.addEventListener('contextmenu', (e) => e.preventDefault()); // long-press menu on iOS
    return { supported: true, stop };
  }

  root.HoldToTalk = { attach, pickType };
})(typeof window !== 'undefined' ? window : globalThis);
