// Hey Type: the always-on phone listener. One microphone stream stays open;
// a level detector cuts it into spoken clips, and each clip goes to the Mac,
// which adds what was said to the box selected on the reMarkable (never sent).
// Clips with no words (noise, silence filler) are dropped by the Mac.
(() => {
  'use strict';
  const API = '../api/eink/v1';
  const TOKEN_KEY = 'matrix-listen-token';
  const C = {
    frameMs: 50, // level check interval
    onsetFrames: 2, // loud frames in a row that start a clip
    endSilenceMs: 800, // quiet that ends a clip
    maxClipMs: 20000,
    minSpeechMs: 400, // clips with less loud audio than this are not sent
    idleRotateMs: 3000, // a fresh recorder this often while quiet, so a clip opens with at most this much silence
    overlapMs: 400, // the previous recorder keeps running this long, as pre-roll for speech that starts right after a rotation
    minLevel: 0.012, floorRatio: 3,
    maxQueue: 4,
  };
  const $ = (id) => document.getElementById(id);
  const S = { token: null, wanted: false, running: false, stream: null, ctx: null, analyser: null, buf: null, timer: null, rec: null, prev: null, seg: null, loudRun: 0, floor: 0.004, queue: [], sending: false, wakeLock: null, retries: 0 };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: pairing lasts this visit */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* nothing stored */ } },
  };
  const type = window.HoldToTalk ? window.HoldToTalk.pickType() : null;

  function setState(cls, text) { const el = $('state'); el.className = `state ${cls}`; el.textContent = text; }
  function setResult(text, problem) { const el = $('result'); el.textContent = text; el.className = problem ? 'problem' : ''; }
  function idleState() {
    if (!S.running) return;
    if (S.seg) setState('hearing', 'Hearing you…');
    else setState('listening', 'Listening');
  }

  // ---- recorders ----------------------------------------------------------
  function newRec() {
    const mr = new MediaRecorder(S.stream, type && type[0] ? { mimeType: type[0] } : undefined);
    const r = { mr, chunks: [], started: performance.now() };
    mr.ondataavailable = (e) => { if (e.data && e.data.size > 0) r.chunks.push(e.data); };
    mr.start();
    return r;
  }
  function discard(r) {
    if (!r) return;
    r.mr.ondataavailable = null; r.mr.onstop = null;
    try { if (r.mr.state !== 'inactive') r.mr.stop(); } catch { /* already stopped */ }
  }
  function finish(r) {
    return new Promise((resolve) => {
      r.mr.onstop = () => {
        const mime = r.mr.mimeType || (type && type[0]) || 'audio/mp4';
        resolve(new Blob(r.chunks, { type: mime }));
      };
      try { r.mr.stop(); } catch { resolve(new Blob(r.chunks)); }
    });
  }
  function rotate() {
    const old = S.rec;
    S.rec = newRec();
    if (old) {
      discard(S.prev);
      S.prev = old;
      setTimeout(() => { if (S.prev === old) { discard(old); S.prev = null; } }, C.overlapMs);
    }
  }

  // ---- level detector -----------------------------------------------------
  function level() {
    S.analyser.getFloatTimeDomainData(S.buf);
    let sum = 0;
    for (let i = 0; i < S.buf.length; i++) sum += S.buf[i] * S.buf[i];
    return Math.sqrt(sum / S.buf.length);
  }
  function meter(rms, thr) {
    const pct = (v) => `${Math.min(100, Math.round(Math.sqrt(v / 0.3) * 100))}%`;
    $('meter-level').style.width = pct(rms);
    $('meter-threshold').style.left = pct(thr);
  }
  function tick() {
    if (!S.running) return;
    const now = performance.now();
    const rms = level();
    const thr = Math.max(C.minLevel, S.floor * C.floorRatio);
    const loud = rms > thr;
    meter(rms, thr);
    if (!S.seg) {
      if (!loud) {
        S.loudRun = 0;
        S.floor = S.floor * 0.95 + rms * 0.05;
        if (now - S.rec.started > C.idleRotateMs) rotate();
        return;
      }
      if (++S.loudRun < C.onsetFrames) return;
      // Speech right after a rotation: the previous recorder still has the opening.
      let rec = S.rec;
      if (S.prev && now - S.rec.started < C.overlapMs) { discard(S.rec); rec = S.prev; } else discard(S.prev);
      S.rec = null; S.prev = null;
      S.seg = { rec, start: now - (C.onsetFrames - 1) * C.frameMs, lastLoud: now, loudMs: C.onsetFrames * C.frameMs };
      idleState();
      return;
    }
    if (loud) { S.seg.lastLoud = now; S.seg.loudMs += C.frameMs; }
    const tooLong = now - S.seg.start >= C.maxClipMs;
    if (now - S.seg.lastLoud >= C.endSilenceMs || tooLong) {
      // A steady new noise (a fan) must not keep every clip open to the limit.
      if (tooLong) S.floor = Math.max(S.floor, rms);
      endClip();
    }
  }
  async function endClip() {
    const seg = S.seg;
    S.seg = null;
    S.rec = newRec();
    idleState();
    const blob = await finish(seg.rec);
    if (seg.loudMs < C.minSpeechMs || !blob.size) return;
    if (S.queue.length >= C.maxQueue) S.queue.shift();
    S.queue.push({ blob });
    pump();
  }

  // ---- upload -------------------------------------------------------------
  async function pump() {
    if (S.sending) return;
    S.sending = true;
    try { while (S.queue.length && S.token) await send(S.queue.shift()); } finally { S.sending = false; }
  }
  async function send(clip) {
    const f = new FormData();
    f.append('mode', 'listen');
    const ext = /webm/.test(clip.blob.type) ? 'webm' : /aac/.test(clip.blob.type) ? 'aac' : 'm4a';
    f.append('audio', clip.blob, `listen.${ext}`);
    let res; let data = {};
    try {
      res = await fetch(`${API}/dictate`, { method: 'POST', headers: { Authorization: `Bearer ${S.token}` }, body: f });
      try { data = await res.json(); } catch { /* empty body */ }
    } catch (err) {
      setResult(`Cannot reach the Mac (${err.message}). Still listening.`, true);
      return;
    }
    if (res.status === 401) { unpair('This phone is no longer paired.'); return; }
    if (res.status === 409) { setResult('No box selected. Tap a box on the reMarkable, then say it again.', true); idleState(); return; }
    if (res.status !== 200) { setResult(`Not added: ${data.error || `error ${res.status}`}`, true); idleState(); return; }
    if (data.ignored || !data.text) return; // no words in it; say nothing
    setResult(`Added to ${data.title}: “${data.text}” — not sent`);
    idleState();
  }

  // ---- microphone ---------------------------------------------------------
  async function start() {
    S.wanted = true;
    if (S.running) return;
    if (!type || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setState('problem', 'This browser cannot record audio'); return; }
    setState('busy', 'Starting the microphone…');
    // Created and resumed inside the tap: iOS only lets audio start from a gesture.
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const resumed = ctx.resume();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      await resumed;
    } catch (err) {
      ctx.close().catch(() => {});
      S.wanted = false;
      setState('problem', err && err.name === 'NotAllowedError' ? 'Microphone not allowed. Allow it in Settings, then tap Start.' : `Microphone failed: ${err.message}`);
      showButtons();
      return;
    }
    if (!S.wanted) { stream.getTracks().forEach((t) => t.stop()); ctx.close().catch(() => {}); return; }
    if (ctx.state !== 'running') {
      stream.getTracks().forEach((t) => t.stop()); ctx.close().catch(() => {});
      S.wanted = false;
      setState('problem', 'Tap Start to listen again');
      showButtons();
      return;
    }
    S.stream = stream; S.ctx = ctx;
    S.analyser = ctx.createAnalyser(); S.analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(S.analyser);
    S.buf = new Float32Array(S.analyser.fftSize);
    stream.getAudioTracks().forEach((t) => t.addEventListener('ended', () => interrupted('the microphone was taken away')));
    ctx.onstatechange = () => { if (S.running && ctx.state !== 'running') interrupted('audio was interrupted'); };
    S.running = true; S.retries = 0; S.loudRun = 0;
    S.rec = newRec();
    S.timer = setInterval(tick, C.frameMs);
    keepAwake();
    idleState();
    showButtons();
  }

  function halt() {
    S.running = false;
    clearInterval(S.timer); S.timer = null;
    if (S.seg) { discard(S.seg.rec); S.seg = null; }
    discard(S.rec); discard(S.prev); S.rec = null; S.prev = null;
    if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
    if (S.ctx) { S.ctx.onstatechange = null; S.ctx.close().catch(() => {}); }
    S.stream = null; S.ctx = null;
    if (S.wakeLock) { S.wakeLock.release().catch(() => {}); S.wakeLock = null; }
    $('meter-level').style.width = '0';
  }

  function stop() {
    S.wanted = false;
    halt();
    setState('off', 'Not listening');
    showButtons();
  }

  // A call, Siri or another app took the microphone: try to come back by itself.
  function interrupted(why) {
    if (!S.running) return;
    halt();
    setState('problem', `Stopped: ${why}. Restarting…`);
    showButtons();
    retry();
  }
  function retry() {
    if (!S.wanted || S.running || document.visibilityState !== 'visible') return;
    if (S.retries >= 3) { S.wanted = false; setState('problem', 'Tap Start to listen again'); showButtons(); return; }
    S.retries += 1;
    setTimeout(() => { if (S.wanted && !S.running) start(); }, 1500);
  }

  async function keepAwake() {
    if (!('wakeLock' in navigator)) { $('awake').textContent = 'This browser cannot keep the screen on by itself.'; return; }
    try {
      S.wakeLock = await navigator.wakeLock.request('screen');
      $('awake').textContent = 'The screen stays on while listening.';
      S.wakeLock.addEventListener('release', () => { S.wakeLock = null; });
    } catch (err) { $('awake').textContent = `Could not keep the screen on (${err.message}).`; }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (S.running && !S.wakeLock) keepAwake();
    if (S.running && S.ctx && S.ctx.state !== 'running') interrupted('audio was interrupted');
    else if (S.wanted && !S.running) { S.retries = 0; retry(); }
  });

  function showButtons() { $('start').hidden = S.running; $('stop').hidden = !S.running; }

  // ---- pairing ------------------------------------------------------------
  function unpair(msg) {
    stop();
    store.del(TOKEN_KEY); S.token = null;
    $('app').hidden = true; $('pairing').hidden = false;
    $('pair-error').textContent = msg || '';
  }
  function paired() {
    $('pairing').hidden = true; $('app').hidden = false;
    setState('off', 'Not listening'); showButtons();
  }
  $('pair-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await fetch(`${API}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: $('pair-code').value, label: 'Hey Type listener' }) });
      const data = await res.json().catch(() => ({}));
      if (res.status !== 200) { $('pair-error').textContent = `Pairing failed: ${data.error || res.status}`; return; }
      store.set(TOKEN_KEY, data.token); S.token = data.token; $('pair-code').value = '';
      paired();
    } catch (err) { $('pair-error').textContent = `Pairing failed: ${err.message}`; }
  });
  $('start').addEventListener('click', () => { S.retries = 0; start(); });
  $('stop').addEventListener('click', stop);
  $('unpair').addEventListener('click', () => unpair(''));

  S.token = store.get(TOKEN_KEY);
  if (S.token) paired(); else unpair('');
})();
