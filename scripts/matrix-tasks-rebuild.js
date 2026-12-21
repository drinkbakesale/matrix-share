#!/usr/bin/env node
'use strict';
// Rebuild the task lists of recently active conversations under the current analyzer rules.
//
//   node scripts/matrix-tasks-rebuild.js [--days 8] [--dry-run]
//
// Run with Matrix stopped (it owns these files while running). For every conversation whose newest
// captured message is within --days and whose transcript link still exists, its tasks and captured
// events are removed and the observer forgets its place, so on the next start Matrix reads the whole
// conversation again and builds its tasks with the current rules. Older conversations are left as they
// are (the panel lists them under "Older"). Both files are backed up first; nothing else is touched.

const fs = require('fs');
const path = require('path');
const os = require('os');

const args = process.argv.slice(2);
const days = Number(args.includes('--days') ? args[args.indexOf('--days') + 1] : 8);
const dryRun = args.includes('--dry-run');
if (!Number.isFinite(days) || days <= 0) { console.error('--days must be a positive number'); process.exit(2); }

const home = process.env.MATRIX_HOME || path.join(os.homedir(), '.claude-remote');
const dir = path.join(home, 'tasks');
const tasksFile = path.join(dir, 'tasks.json');
const observerFile = path.join(dir, 'observer.json');
const linksDir = path.join(home, 'session-links');

const doc = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
const obs = JSON.parse(fs.readFileSync(observerFile, 'utf8'));

const linked = new Set();
for (const name of fs.existsSync(linksDir) ? fs.readdirSync(linksDir) : []) {
  if (!name.endsWith('.json')) continue;
  try {
    const link = JSON.parse(fs.readFileSync(path.join(linksDir, name), 'utf8'));
    if (link && link.sessionId && link.transcriptPath && fs.existsSync(link.transcriptPath)) linked.add(link.sessionId);
  } catch { /* an unreadable link is not used */ }
}

const lastAt = {};
for (const ev of Object.values(doc.events)) {
  if (Number.isFinite(ev.at) && !(lastAt[ev.conversationId] >= ev.at)) lastAt[ev.conversationId] = ev.at;
}
const cutoff = Date.now() - days * 86400000;
const recent = Object.keys(lastAt).filter(c => lastAt[c] >= cutoff);
const rebuild = new Set(recent.filter(c => linked.has(c)));
const kept = recent.filter(c => !linked.has(c));

const tasks = Object.values(doc.tasks);
const removedTasks = tasks.filter(t => rebuild.has(t.conversationId));
const confirmed = removedTasks.filter(t => t.confirmedAt || (t.rejections && t.rejections.length));
console.log(`conversations active in the last ${days} days: ${recent.length}; rebuilt: ${rebuild.size}; ` +
  `kept as they are (no transcript link): ${kept.length}`);
console.log(`tasks removed for rebuild: ${removedTasks.length} of ${tasks.length} (with a Yes/Not yet answer: ${confirmed.length})`);
if (confirmed.length) {
  console.error('some of these tasks carry your answers; refusing to remove them. Nothing was changed.');
  process.exit(1);
}
if (dryRun) { console.log('dry run: nothing changed'); process.exit(0); }

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
for (const file of [tasksFile, observerFile]) fs.copyFileSync(file, `${file}.pre-rebuild-${stamp}`);

for (const t of removedTasks) delete doc.tasks[t.id];
for (const [key, ev] of Object.entries(doc.events)) if (rebuild.has(ev.conversationId)) delete doc.events[key];
for (const id of rebuild) delete obs.conversations[id];
doc.revision += 1;

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
writeAtomic(tasksFile, doc);
writeAtomic(observerFile, obs);
console.log(`done; backups: ${tasksFile}.pre-rebuild-${stamp} and observer.json.pre-rebuild-${stamp}`);
