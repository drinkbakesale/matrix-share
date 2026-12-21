// Provider-specific browser behavior lives here so the terminal/transcript surface stays shared.
// Codex messages go through its durable thread queue; Claude messages continue through the tmux
// WebSocket. Matrix deliberately does not translate Claude slash commands or terminal key controls
// into Codex requests.
(function (global) {
  'use strict';

  function providerOf(session) {
    return session && String(session.provider || '').toLowerCase() === 'codex' ? 'codex' : 'claude';
  }

  function isCodex(session) { return providerOf(session) === 'codex'; }
  function isDirect(session) { return session && typeof session.name === 'string' && session.name.startsWith('direct:'); }

  function capabilities(session) {
    if (isCodex(session)) {
      return { terminalInput: false, attachments: false, quickActions: false, claudeControls: false, browserControls: false };
    }
    return { terminalInput: true, attachments: true, quickActions: true, claudeControls: true, browserControls: true };
  }

  function label(session) {
    if (!isCodex(session)) return 'Claude';
    return session.model ? `Codex · ${session.model}` : 'Codex';
  }

  function status(session) {
    if (!isCodex(session)) return '';
    const model = String(session.model || '').replace(/^gpt-[\d.]+-/, '');
    const lane = typeof session.lane === 'string' ? session.lane
      : (session.lane && typeof session.lane.id === 'string' ? session.lane.id : '');
    const parts = ['Codex'];
    if (model) parts.push(model.charAt(0).toUpperCase() + model.slice(1));
    if (lane) parts.push(lane);
    return parts.join(' · ');
  }

  function unsupported(text) {
    // A command is one slash token followed by whitespace/end. Paths such as /Users/me/file
    // contain a second slash and are ordinary prompt text, so do not reject them.
    if (/^\s*\/[A-Za-z][A-Za-z0-9_-]*(?:\s|$)/.test(String(text || ''))) return 'Claude slash commands are not available for Codex sessions in Matrix.';
    return '';
  }

  async function relay(session, message, fetchImpl) {
    if (!isCodex(session)) return { transport: 'terminal' };
    const problem = unsupported(message);
    if (problem) throw new Error(problem);
    if (!session.matrixBindingId) throw new Error('This Codex session has no verified Matrix binding yet. Refresh and try again.');
    const fetcher = fetchImpl || global.fetch.bind(global);
    const res = await fetcher(`/api/codex-sessions/${encodeURIComponent(session.matrixBindingId)}/relay`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `Codex relay failed (HTTP ${res.status})`);
    return data;
  }

  global.MatrixProvider = { providerOf, isCodex, isDirect, capabilities, label, status, unsupported, relay };
})(typeof window !== 'undefined' ? window : globalThis);
