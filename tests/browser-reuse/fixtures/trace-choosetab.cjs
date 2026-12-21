'use strict';
// Preloaded into hook child processes (NODE_OPTIONS=--require): records every chooseTab call made by
// the production gate, proving the gate decides with the oracle-tested selector and nothing else.
const fs = require('fs');
const path = require('path');
const reuse = require(path.join(process.env.BR_ROOT, 'server/lib/visual/browser-reuse.js'));
const real = reuse.chooseTab;
reuse.chooseTab = function traced(input) {
  const result = real(input);
  try { fs.appendFileSync(process.env.BR_TRACE, `${JSON.stringify({ url: input && input.url, action: result.action, tabId: result.tabId, reason: result.reason })}\n`); } catch { /* tracing is best effort */ }
  return result;
};
