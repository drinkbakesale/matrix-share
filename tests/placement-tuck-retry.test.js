'use strict';
// Live 2026-11-19: a new Claude window was briefly in a shared window while the focus bridge moved
// it into its own. The tuck (minimize) arrived in that moment, was skipped as "window_shared", and
// the skip was recorded as done, so the window was never tucked. A shared-window skip is retried.
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../server/lib/visual/browser-placement');

function draftWith() {
  const s = { id: 's1', revision: 5, applied: { selectionKey: 'sel', tucked: [] } };
  const draft = { surfaces: { s1: s }, commands: {} };
  const c = { id: 'c1', kind: 'placement', surfaceId: 's1', revision: 5, full: false, wire: { mode: 'documents', focus: false }, sig: 'x' };
  draft.commands.c1 = c;
  return { draft, s, c };
}

test('a tuck skipped because the window was shared is retried later', () => {
  const { draft, s, c } = draftWith();
  P.completePlacement(draft, c, { ok: true, reason: 'documents', tucked: ['a'], skipped: [{ key: 'b', reason: 'window_shared' }, { key: 'm', reason: 'candidate_missing' }] }, 1000);
  assert.deepEqual(s.applied.tucked.sort(), ['a', 'm']);
});
