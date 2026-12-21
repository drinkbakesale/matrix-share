'use strict';
// Tasks of a conversation with no new message for more than 8 days are listed as older: still kept,
// collapsed under "Older" in the panel, and left out of the waiting-for-you badge (2026-11-10).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTaskTracker } = require('../server/lib/task-tracker');

const DAY = 86400000;
const NOW = Date.UTC(2026, 10, 10);

test('a conversation quiet for over 8 days lists its tasks as older; a recent one does not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-archive-'));
  const analyze = async ({ text }) => ({ requests: [{ title: text, size: 'large' }], completions: [] });
  const tracker = await createTaskTracker({ file: path.join(dir, 'tasks.json'), analyze, now: () => NOW });
  await tracker.capture([
    { id: 'm1', role: 'user', conversationId: 'old-conv', text: 'Build the export feature', at: NOW - 20 * DAY },
    { id: 'm2', role: 'user', conversationId: 'old-conv', text: 'Add a CSV option to it', at: NOW - 9 * DAY },
    { id: 'm3', role: 'user', conversationId: 'new-conv', text: 'Add dark mode', at: NOW - 2 * DAY },
    { id: 'm4', role: 'user', conversationId: 'edge-conv', text: 'Verify the sync works', at: NOW - 7.9 * DAY },
  ]);
  for (const { key } of tracker.due()) await tracker.process(key);
  const snap = await tracker.snapshot();
  const by = Object.fromEntries(snap.tasks.map(t => [t.conversationId, t]));
  assert.equal(snap.archiveDays, 8);
  assert.equal(by['old-conv'].archived, true, 'newest message 9 days ago: older');
  assert.equal(by['old-conv'].lastActiveAt, NOW - 9 * DAY, 'activity is the conversation\'s newest message');
  assert.equal(by['new-conv'].archived, false);
  assert.equal(by['edge-conv'].archived, false, 'inside 8 days: current');
  fs.rmSync(dir, { recursive: true, force: true });
});

// The panel's Older section and badge are checked in a real browser (tests/acceptance).
