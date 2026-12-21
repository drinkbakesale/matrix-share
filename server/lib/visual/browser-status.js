'use strict';
// Health of browser reuse for one Matrix instance, with the four things kept apart:
//   configured  - setup enabled it and named a paired browser (a file says so)
//   observed    - Matrix has actually recorded a tab inventory from a hook (it has been seen working)
//   connected   - the focus bridge polled recently (a browser is there to be told to show a tab)
//   unsupported - a tool answered in a format Matrix does not recognise (reuse is OFF for that binding)
// "configured" is never reported as "working".

const path = require('path');
const { createBrowserStore } = require('./browser-store');
const S = require('./browser-state');
const L = require('./browser-local');

function browserStatus(home, now = Date.now()) {
  const cfg = L.readBrowserConfig(home);
  let doc = null; let readError = null;
  try { doc = createBrowserStore({ dir: path.join(home, 'visual') }).read(); } catch (e) { readError = e.message; }
  const notes = [];
  if (!cfg) notes.push('Browser reuse is not enabled: run matrix-visual-setup install-browser.');
  if (readError) notes.push(readError);
  const sum = doc ? S.statusSummary(doc, now) : { browsers: [], observedBindings: 0, unsupported: [], refs: 0 };
  const paired = cfg && sum.browsers.find(b => b.id === cfg.browserId && !b.revoked);
  if (cfg && !paired) notes.push('The configured browser is not paired (or was unpaired): matrix-browser pair-browser.');
  if (cfg && sum.observedBindings === 0) notes.push('No tab inventory has been observed yet. Configured is not working: ask a session to use a browser page and check again.');
  if (cfg && paired && !paired.connected) notes.push('The focus bridge is not connected: open the paired browser and check the extension. Reuse works without it; "Show controlled tab" does not.');
  if (sum.unsupported.length) notes.push('A browser tool answered in an unsupported format; reuse is off for those sessions and creation is denied until a supported answer is seen.');
  return {
    configured: { enabled: !!cfg, browserId: cfg ? cfg.browserId : null, paired: !!paired, toolPrefix: cfg ? cfg.toolPrefix : null },
    observed: { bindings: sum.observedBindings, references: sum.refs },
    connected: sum.browsers.filter(b => b.connected),
    browsers: sum.browsers,
    unsupported: sum.unsupported,
    notes,
  };
}

module.exports = { browserStatus };
