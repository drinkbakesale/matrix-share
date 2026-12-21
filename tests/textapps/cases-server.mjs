// System cases for the Mac side: Messages reader, sender boundary, send ledger.
import path from 'node:path';
import fs from 'node:fs';
import { makeChatDb, macMessages, body, BODIES, T0, SCHEMA } from './fixtures.mjs';
import { lockRaces } from './lock-race.mjs';

const HOSTILE = 'He said "hi" & \'bye\'\n$(touch /tmp/textapps-should-never-exist) `id` \\n \\ ; | > 你好 🎉';

function sample(L, opts = {}) {
  const db = makeChatDb(L, opts);
  db.handle(1, '+15550001'); db.handle(2, 'b@example.test'); db.handle(3, 'c@example.test');
  db.chat(1, 'iMessage;-;+15550001', { ident: '+15550001', handles: [1] });
  db.chat(2, 'iMessage;+;chat777', { ident: 'chat777', name: 'Alex', group: true, handles: [2, 3] });
  return db;
}

export async function mac_reader(L, t) {
  const { assert } = L;
  const { decodeAttributedBody, MAX_BLOB } = L.require(path.join(L.candidate, 'server/lib/textapps/typedstream'));
  const { PAGE_MESSAGES } = L.require(path.join(L.candidate, 'server/lib/textapps/messages-mac'));
  const db = sample(L);
  // One-to-one chat: ordinary text, attributed-body-only (both archiver classes), equal timestamps, attachments,
  // a malformed body and an unsupported archive next to valid text.
  const notTyped = Buffer.from('bplist00 NSString +\u000bPRINTABLE_SECRET_WORDS that a strings heuristic would pick up', 'latin1');
  const otherClass = Buffer.from(body(0)); otherClass.write('NSXttributedString', otherClass.indexOf('NSAttributedString'), 'latin1');
  const ids = [];
  ids.push(db.msg(1, { text: 'plain hello', handle: 1, date: T0 }));
  ids.push(db.msg(1, { blob: body(0), me: true, date: T0 })); // same timestamp as the one before
  ids.push(db.msg(1, { blob: body(1), handle: 1, date: T0 })); // and a third
  ids.push(db.msg(1, { blob: notTyped, handle: 1, date: T0 + 1n }));
  ids.push(db.msg(1, { text: 'valid text after the damaged one', me: true, date: T0 + 2n }));
  ids.push(db.msg(1, { blob: otherClass, handle: 1, date: T0 + 3n }));
  ids.push(db.msg(1, { text: '￼ look', handle: 1, date: T0 + 4n, attachments: [{ mime: 'image/heic', name: 'IMG_1.heic' }] }));
  ids.push(db.msg(1, { blob: body(3), me: true, date: T0 + 5n, attachments: [{ mime: 'application/pdf', name: 'plan.pdf' }] }));
  ids.push(db.msg(1, { date: T0 + 6n, handle: 1, attachments: [{ mime: 'video/quicktime', name: 'clip.mov' }] }));
  ids.push(db.msg(1, { date: T0 + 7n, handle: 1, item: 2 })); // a group/system event with no text
  const groupIds = [];
  for (let i = 0; i < 70; i++) groupIds.push(db.msg(2, { text: `group msg ${i}`, handle: i % 2 ? 2 : 3, date: T0 + 100n + BigInt(Math.floor(i / 2)) })); // pairs share a timestamp
  // Everything above is committed but lives only in the write-ahead log: the writer is still open.
  const walBytes = fs.statSync(`${db.file}-wal`).size;
  assert.ok(walBytes > 100000 && fs.statSync(db.file).size <= 8192, `rows are WAL-only (db ${fs.statSync(db.file).size} bytes, wal ${walBytes})`);
  const digest = () => [db.file, `${db.file}-wal`].map((f) => L.sha256(fs.readFileSync(f)));
  const before = digest();
  const m = macMessages(L, db);
  const convs = await m.provider.conversations({});
  assert.deepEqual(convs.items.map((c) => [c.id, c.label, c.group, c.participants]), [['iMessage;+;chat777', 'Alex', true, ['b@example.test', 'c@example.test']], ['iMessage;-;+15550001', '+15550001', false, ['+15550001']]]);
  assert.equal(convs.next_cursor, null);
  const th = await m.provider.thread({ conversation_id: 'iMessage;-;+15550001' });
  const want = [
    [ids[9], 'incoming', '+15550001', 'unsupported', '[group change: not shown]'],
    [ids[8], 'incoming', '+15550001', 'attachment', '[video]'],
    [ids[7], 'outgoing', 'me', 'text', '[attachment: plan.pdf] look at this'],
    [ids[6], 'incoming', '+15550001', 'text', '[photo] look'],
    [ids[5], 'incoming', '+15550001', 'unsupported', '[unsupported message: open Messages on the Mac to read it]'],
    [ids[4], 'outgoing', 'me', 'text', 'valid text after the damaged one'],
    [ids[3], 'incoming', '+15550001', 'unsupported', '[unsupported message: open Messages on the Mac to read it]'],
    [ids[2], 'incoming', '+15550001', 'text', BODIES.bodies[1].text],
    [ids[1], 'outgoing', 'me', 'text', BODIES.bodies[0].text],
    [ids[0], 'incoming', '+15550001', 'text', 'plain hello'],
  ];
  assert.deepEqual(th.items.map((x) => [x.id, x.direction, x.sender, x.kind, x.text]), want, 'exact text, identity and order (equal timestamps ordered by row)');
  assert.ok(th.items.every((x) => /^2026-05-09T06:13:2\d\.\d{3}Z$/.test(x.timestamp)), 'timestamps are converted from the Messages epoch');
  assert.ok(!JSON.stringify(th).includes('PRINTABLE_SECRET_WORDS'), 'readable bytes inside a body that is not a supported archive are never shown as text');
  // Paging: every message once, same order on every read.
  const page = async () => { const all = []; let cur = null; let pages = 0; do { const p = await m.provider.thread({ conversation_id: 'iMessage;+;chat777', cursor: cur }); assert.ok(p.items.length <= PAGE_MESSAGES); all.push(...p.items); cur = p.next_cursor; pages++; } while (cur); return { all, pages }; };
  const a = await page(); const b = await page();
  assert.deepEqual([a.pages, a.all.length, new Set(a.all.map((x) => x.id)).size], [3, 70, 70]);
  assert.deepEqual(a.all.map((x) => x.id), [...groupIds].reverse(), 'newest first; ties on time keep row order');
  assert.deepEqual(a.all.map((x) => x.id), b.all.map((x) => x.id), 'paging is deterministic');
  assert.deepEqual([...new Set(a.all.map((x) => x.sender))].sort(), ['b@example.test', 'c@example.test'], 'each group message names its own sender');
  assert.deepEqual(digest(), before, 'the database file and its write-ahead log are byte-identical after reading');
  assert.equal(m.runs.length, 0, 'reading runs no script');
  // The same database layout without chat_message_join.message_date.
  const db2 = sample(L, { dateOnJoin: false });
  db2.msg(1, { text: 'older', handle: 1, date: T0 }); db2.msg(2, { text: 'newer', handle: 2, date: T0 + 9n });
  assert.deepEqual((await macMessages(L, db2).provider.conversations({})).items.map((c) => c.id), ['iMessage;+;chat777', 'iMessage;-;+15550001']);
  // Decoder bounds.
  assert.equal(decodeAttributedBody(Buffer.alloc(MAX_BLOB + 1, 4)), null, 'oversize bodies are refused');
  for (let cut = 1; cut < body(0).length; cut += 7) assert.ok([null, BODIES.bodies[0].text].includes(decodeAttributedBody(body(0).subarray(0, cut))), 'a truncated body never yields other text');

  // Failures are distinct, actionable and never an empty list.
  const { createMacMessages } = L.require(path.join(L.candidate, 'server/lib/textapps/messages-mac'));
  const { DatabaseSync } = L.require('node:sqlite');
  const dir = L.tmp('faults');
  const fail = async (dbPath, extra = {}) => { try { const r = await createMacMessages({ dbPath, ...extra }).conversations({}); return { ok: r }; } catch (e) { return { code: e.code, message: e.message, status: e.status }; } };
  fs.writeFileSync(path.join(dir, 'bad.db'), 'this is not a database, '.repeat(400));
  const old = new DatabaseSync(path.join(dir, 'old.db')); old.exec('CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT); CREATE TABLE message(ROWID INTEGER PRIMARY KEY, text TEXT)'); old.close();
  fs.copyFileSync(db2.file, path.join(dir, 'deny.db')); fs.chmodSync(path.join(dir, 'deny.db'), 0);
  const lockedDb = makeChatDb(L, { wal: false, name: 'locked.db' }); lockedDb.chat(1, 'x'); lockedDb.w.exec('BEGIN EXCLUSIVE');
  const got = {
    missing: await fail(path.join(dir, 'nope.db')),
    denied: await fail(path.join(dir, 'deny.db')),
    locked: await fail(lockedDb.file),
    schema: await fail(path.join(dir, 'old.db')),
    corrupt: await fail(path.join(dir, 'bad.db')),
    platform: await fail(db.file, { platform: 'linux' }),
  };
  lockedDb.w.exec('ROLLBACK');
  assert.deepEqual(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.code])), { missing: 'messages_db_missing', denied: 'messages_permission', locked: 'messages_db_locked', schema: 'messages_schema_unsupported', corrupt: 'messages_db_corrupt', platform: 'unsupported_platform' });
  for (const [k, v] of Object.entries(got)) { assert.ok(!v.ok, `${k}: never an empty-looking success`); assert.ok(v.message.length > 30 && v.status >= 500, `${k}: says what is wrong`); }
  assert.match(got.denied.message, /Full Disk Access/); assert.match(got.missing.message, /sign in/); assert.match(got.schema.message, /missing .*chat\.chat_identifier/);
  assert.equal(new Set(Object.values(got).map((v) => v.message)).size, 6, 'six different messages');
  L.save('reader-provenance.json', { schema: SCHEMA, attributed_fixtures: { generator: BODIES.generator, macos: BODIES.macos, bodies: BODIES.bodies.map((x) => ({ bytes: x.bytes, mutable: x.mutable, text: x.text })) }, supported: 'typedstream: NSAttributedString | NSMutableAttributedString holding NSString | NSMutableString as a UTF-8 byte array', max_body_bytes: MAX_BLOB, page_messages: PAGE_MESSAGES, thread: th.items });
  t.note(`WAL-only rows read with the writer open (db ${fs.statSync(db.file).size} B, wal ${walBytes} B); 10 messages exact incl. 2 attributed-body-only (archiver fixtures from macOS ${BODIES.macos}), 3 at one timestamp, 3 attachment markers, 2 unsupported bodies beside valid text; 70 group messages over 3 pages once each; db+wal unchanged; 6 distinct failures (${Object.values(got).map((v) => v.code).join(', ')})`);
}

export async function sender_boundary(L, t) {
  const { assert } = L;
  const mm = L.require(path.join(L.candidate, 'server/lib/textapps/messages-mac'));
  const { createService } = L.require(path.join(L.candidate, 'server/lib/textapps/service'));
  const index = L.require(path.join(L.candidate, 'server/lib/textapps'));
  const db = sample(L);
  db.msg(1, { text: 'hi', handle: 1, date: T0 }); db.msg(2, { text: 'hi all', handle: 2, date: T0 });
  let reply = () => ({ stdout: 'SUBMITTED\n' });
  const m = macMessages(L, db, { answer: (...a) => reply(...a) });
  const svc = createService({ dir: L.tmp('state'), messages: m.provider, web: null });
  const key = (n) => `boundary-key-${String(n).padStart(8, '0')}`;
  const scriptBefore = fs.readFileSync(mm.SEND_SCRIPT, 'utf8');
  // One-to-one and group: the recorder sees exactly the chat's own identifier and the exact text, as arguments.
  assert.equal((await svc.send({ conversation_id: 'iMessage;-;+15550001', text: HOSTILE, idempotency_key: key(1) })).status, 'submitted');
  assert.equal((await svc.send({ conversation_id: 'iMessage;+;chat777', text: 'to the group\nline two', idempotency_key: key(2) })).status, 'submitted');
  assert.deepEqual(m.sends().map((r) => [r.file, r.args]), [['/usr/bin/osascript', [mm.SEND_SCRIPT, 'iMessage;-;+15550001', HOSTILE]], ['/usr/bin/osascript', [mm.SEND_SCRIPT, 'iMessage;+;chat777', 'to the group\nline two']]]);
  assert.ok(m.sends().every((r) => r.opts.timeout > 0 && r.opts.killSignal === 'SIGKILL'), 'every run is bounded');
  // The group is addressed as the group: never as one of its members.
  assert.ok(!m.sends()[1].args.includes('b@example.test') && !m.sends()[1].args.includes('c@example.test'));
  // The script is fixed: same bytes before and after, and nothing of the message in it.
  const script = fs.readFileSync(mm.SEND_SCRIPT, 'utf8');
  assert.equal(script, scriptBefore);
  for (const part of ['textapps-should-never-exist', '你好', 'He said', 'to the group']) assert.ok(!script.includes(part), 'message text never enters script source');
  const code = script.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  for (const banned of ['activate', 'System Events', 'keystroke', 'key code', 'click', 'Safari', 'do shell script', 'run script', 'launch']) assert.ok(!code.includes(banned), `the send script does not use "${banned}"`);
  assert.equal((code.match(/tell application "Messages"/g) || []).length, 2, 'it talks to Messages only: one existence check, one send');
  assert.ok(!fs.existsSync('/tmp/textapps-should-never-exist'), 'shell text in a message was never executed');
  // Changing the display label does not change the target.
  db.w.prepare('UPDATE chat SET display_name = ? WHERE ROWID = 2').run('Totally different name');
  await svc.send({ conversation_id: 'iMessage;+;chat777', text: 'again', idempotency_key: key(3) });
  assert.equal(m.sends()[2].args[1], 'iMessage;+;chat777');
  // Missing, deleted and ambiguous chats fail before any script runs.
  const n0 = m.runs.length;
  await assert.rejects(() => svc.send({ conversation_id: 'Alex', text: 'by label', idempotency_key: key(4) }), (e) => e.status === 404);
  db.w.exec('DELETE FROM chat WHERE ROWID = 1');
  await assert.rejects(() => svc.send({ conversation_id: 'iMessage;-;+15550001', text: 'deleted', idempotency_key: key(5) }), (e) => e.status === 404);
  const dup = makeChatDb(L, { name: 'dup.db' }); dup.w.exec('DROP TABLE chat; CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, style INTEGER, service_name TEXT)');
  dup.chat(1, 'same-guid'); dup.chat(2, 'same-guid'); dup.msg(1, { text: 'x', date: T0 });
  const md = macMessages(L, dup);
  await assert.rejects(() => md.provider.send({ conversation_id: 'same-guid', text: 'x' }), (e) => e.code === 'ambiguous_conversation' && e.definite === true);
  assert.equal(m.runs.length + md.runs.length, n0, 'none of the refused sends ran a script');
  // What the script reports decides the outcome: only proof of "before the send" is a definite failure.
  const outcome = async (n, answer) => { reply = () => answer; const r = await svc.send({ conversation_id: 'iMessage;+;chat777', text: `case ${n}`, idempotency_key: key(n) }); reply = () => ({ stdout: 'SUBMITTED\n' }); return r; };
  const denied = await outcome(10, { error: { code: 1 }, stderr: 'execution error: MATRIX-NOT-ALLOWED (9003)' });
  const noChat = await outcome(11, { error: { code: 1 }, stderr: 'execution error: MATRIX-NO-CHAT (9002)' });
  const pre = await outcome(12, { error: { code: 1 }, stderr: 'execution error: MATRIX-PRECHECK -600 Application isn’t running. (9001)' });
  const timeout = await outcome(13, { error: { killed: true, signal: 'SIGKILL' }, stderr: '' });
  const unknown = await outcome(14, { error: { code: 1 }, stderr: 'execution error: Messages got an error: AppleEvent handler failed. (-10000)' });
  const silent = await outcome(15, { stdout: '' });
  assert.deepEqual([denied.status, noChat.status, pre.status, timeout.status, unknown.status, silent.status], ['failed', 'failed', 'failed', 'uncertain', 'uncertain', 'uncertain']);
  assert.match(denied.detail, /Automation.*Nothing was sent/s); assert.match(noChat.detail, /not sent to anyone else/); assert.match(timeout.detail, /check Messages before sending again/);
  // An uncertain or failed key is never run again.
  const n1 = m.sends().length;
  for (const n of [10, 13, 14]) await svc.send({ conversation_id: 'iMessage;+;chat777', text: `case ${n}`, idempotency_key: key(n) });
  assert.equal(m.sends().length, n1);
  await svc.close();
  // The real helper: the fixed scripts compile with the system's compiler, and the real runner executes the real
  // send script up to its argument check (no argument: it stops before it mentions Messages).
  assert.equal(process.platform, 'darwin', 'the Messages helper is a macOS helper; this check needs macOS');
  const out = L.tmp('scpt');
  for (const s of [mm.SEND_SCRIPT, mm.PROBE_SCRIPT]) { const r = L.spawnSync('/usr/bin/osacompile', ['-o', path.join(out, `${path.basename(s)}.scpt`), s], { encoding: 'utf8' }); assert.equal(r.status, 0, `osacompile ${path.basename(s)}: ${r.stderr}`); }
  const usage = L.spawnSync('/usr/bin/osascript', [mm.SEND_SCRIPT], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(usage.status, 0); assert.match(usage.stderr, /MATRIX-USAGE/);
  // What the shipped configuration wires: the system runner and this script, not a stand-in.
  const wired = index.providersFrom({ messages: { enabled: true, db_path: db.file }, web: { enabled: false } });
  assert.deepEqual([wired.messages.describe().runner, wired.messages.describe().send_script, wired.web], ['/usr/bin/osascript', path.join(L.candidate, 'macos/textapps/send-message.applescript'), null]);
  assert.equal(index.providersFrom({ messages: { enabled: false }, web: { enabled: true } }).messages, null);
  L.save('sender-trace.json', { fixed_script: mm.SEND_SCRIPT, script_sha256: L.sha256(script), script, runs: m.runs.map((r) => ({ runner: r.file, script: r.args[0], chat_id: r.args[1], text: r.args[2], timeout_ms: r.opts.timeout })) });
  t.note(`one-to-one and group sent to their own chat ids with exact text as arguments (${m.sends().length} recorded runs); script fixed (sha ${L.sha256(script).slice(0, 12)}), no activate/System Events/keystroke/Safari; label change kept the target; missing/deleted/ambiguous refused with 0 runs; denied/no-chat/precheck → failed, timeout/unknown/silent → uncertain, none re-run; real osacompile compiled both scripts and real osascript ran the send script to its argument check only`);
}

export async function durable_intent_faults(L, t) {
  const { assert } = L;
  const svcPath = path.join(L.candidate, 'server/lib/textapps/service');
  const { createService } = L.require(svcPath);
  const index = L.require(path.join(L.candidate, 'server/lib/textapps'));
  const provider = () => { const calls = []; return { calls, messages: { async conversations() { return { items: [], next_cursor: null }; }, async thread({ conversation_id }) { if (conversation_id !== 'chat-A' && conversation_id !== 'chat-B') throw Object.assign(new Error('Unknown conversation'), { status: 404, code: 'not_found' }); return { conversation_id, participants: [], items: [], next_cursor: null }; }, async send(a) { calls.push(a); return { status: 'submitted' }; } } }; };
  const P = (n, more = {}) => ({ conversation_id: 'chat-A', text: `message ${n}`, idempotency_key: `fault-key-${String(n).padStart(10, '0')}`, ...more });
  // 1. The pending record cannot be written (write, flush, rename-free append): nothing is dispatched.
  for (const op of ['openSync', 'writeSync', 'fsyncSync']) {
    const p = provider(); const dir = L.tmp('ledger');
    let armed = false;
    const faulty = new Proxy(fs, { get: (target, prop) => (prop === op ? (...a) => { if (armed && (op !== 'openSync' || String(a[0]).endsWith('send-ledger.jsonl'))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return target[prop](...a); } : target[prop]) });
    const s = createService({ dir, messages: p.messages, web: null, fs: faulty });
    armed = true;
    await assert.rejects(() => s.send(P(1)), (e) => e.code === 'not_saved' && /not saved/.test(e.message), `${op} failure is reported as not saved`);
    armed = false;
    assert.equal(p.calls.length, 0, `${op} failed before the pending record: zero sends`);
    await assert.rejects(() => s.sendStatus({ idempotency_key: P(1).idempotency_key }), (e) => e.status === 404, 'the key was never recorded');
    await s.close();
  }
  // 2. Crashes: a separate process records the intent and dies (a) before calling the sender, (b) after the sender
  //    acted but before the result was recorded. The next start reports uncertain and never sends.
  const crash = (dir, mode, log) => L.spawnSync(process.execPath, ['-e', `
    const { createService } = require(${JSON.stringify(svcPath)});
    const fs = require('fs');
    const messages = { async thread({ conversation_id }) { return { conversation_id, participants: [], items: [], next_cursor: null }; },
      async send(a) { if (${JSON.stringify(mode)} === 'after') fs.appendFileSync(${JSON.stringify(log)}, a.idempotency_key + '\\n'); process.kill(process.pid, 'SIGKILL'); } };
    const s = createService({ dir: ${JSON.stringify(dir)}, messages, web: null });
    s.send(${JSON.stringify(P(2))});`], { encoding: 'utf8', timeout: 20000 });
  for (const mode of ['before', 'after']) {
    const dir = L.tmp('crash'); const log = path.join(dir, 'external.log');
    const r = crash(dir, mode, log);
    assert.equal(r.signal, 'SIGKILL', `the ${mode} crash really killed the process (${r.stderr})`);
    assert.match(fs.readFileSync(path.join(dir, 'send-ledger.jsonl'), 'utf8'), /"state":"pending"/, 'the intent was durable before the sender was called');
    const p = provider();
    const s = createService({ dir, messages: p.messages, web: null }); // the dead owner's lock is taken over
    const again = await s.send(P(2));
    assert.equal(again.status, 'uncertain'); assert.match(again.detail, /check Messages before sending again/);
    assert.equal((await s.sendStatus({ idempotency_key: P(2).idempotency_key })).status, 'uncertain');
    assert.equal(p.calls.length, 0, `after a crash ${mode} the sender call, nothing is sent again`);
    assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0, mode === 'after' ? 1 : 0);
    await s.close();
  }
  // 3. Through the real router: concurrent identical requests, a lost response, a reused key.
  const p = provider();
  let release; const gate = new Promise((r) => { release = r; });
  const slow = { ...p.messages, async send(a) { p.calls.push(a); await gate; return { status: 'submitted' }; } };
  const mac = await L.startMac({ providers: { messages: slow, web: null } });
  const dev = mac.token('device'); const ep = mac.endpoint();
  const jobs = Array.from({ length: 8 }, () => L.call(ep, '/messages/send', P(3), { token: dev }));
  // A ninth request whose client gives up: the response is lost, the request was received.
  const lost = new Promise((resolve) => { const u = new URL(ep.url); const req = L.https.request({ host: u.hostname, port: u.port, path: '/api/eink/v1/apps/messages/send', method: 'POST', ca: ep.cert_pem, servername: ep.server_name, agent: false, headers: { Authorization: `Bearer ${dev}`, 'Content-Type': 'application/json' } }); req.on('error', () => resolve()); req.end(JSON.stringify(P(3))); setTimeout(() => { req.destroy(); resolve(); }, 150); });
  await lost; await L.wait(100); release();
  const replies = await Promise.all(jobs);
  assert.ok(replies.every((r) => r.status === 200 && ['pending', 'submitted'].includes(r.data.status)), JSON.stringify(replies.map((r) => [r.status, r.data && r.data.status])));
  assert.equal(p.calls.length, 1, 'eight concurrent requests and one abandoned one: one send');
  const retry = await L.call(ep, '/messages/send', P(3), { token: dev });
  assert.deepEqual([retry.status, retry.data.status, p.calls.length], [200, 'submitted', 1], 'the retry after the lost response gets the recorded outcome');
  assert.match(retry.data.detail, /not a delivery or read receipt/);
  for (const changed of [P(3, { text: 'different text' }), P(3, { conversation_id: 'chat-B' })]) { const r = await L.call(ep, '/messages/send', changed, { token: dev }); assert.deepEqual([r.status, r.data.code], [409, 'conflict']); }
  assert.equal(p.calls.length, 1);
  // 4. Nothing is evicted: after many other sends the first key is still closed.
  for (let i = 100; i < 400; i++) await mac.apps.service.send(P(i));
  assert.equal((await mac.apps.service.send(P(3))).status, 'submitted');
  assert.equal(p.calls.length, 301);
  const ledger = path.join(mac.home, 'textapps', 'state', 'send-ledger.jsonl');
  const text = fs.readFileSync(ledger, 'utf8');
  assert.ok(text.includes(P(3).idempotency_key) && !text.includes('message 3'), 'the ledger keeps keys, not message text');
  assert.equal(fs.statSync(ledger).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(ledger)).mode & 0o777, 0o700);
  // 5. A second process on the same ledger fails closed; so do starts that race for it (lock-race.mjs).
  const second = L.spawnSync(process.execPath, ['-e', `try { require(${JSON.stringify(svcPath)}).createService({ dir: ${JSON.stringify(path.dirname(ledger))}, messages: null, web: null }); console.log('OPENED'); } catch (e) { console.log('REFUSED ' + e.code + ' ' + e.message); }`], { encoding: 'utf8' });
  assert.match(second.stdout, /^REFUSED state_in_use .*in use by another running Matrix process/);
  const races = await lockRaces(L, svcPath);
  L.save('ledger-ownership.json', races);
  await mac.stop();
  // 6. A corrupt ledger: the service refuses to open it; the mounted apps keep Web and close Messages.
  fs.writeFileSync(ledger, text.split('\n').slice(0, 5).join('\n') + '\n{"key": broken\n' + text.split('\n').slice(5, 8).join('\n') + '\n');
  assert.throws(() => createService({ dir: path.dirname(ledger), messages: p.messages, web: null }), (e) => e.code === 'ledger_corrupt' && /refusing to send/.test(e.message));
  const web = { async search({ query }) { return { query, items: [] }; }, async open({ url }) { return { url, title: 't', blocks: [], links: [] }; } };
  const degraded = index.build({ home: mac.home, auth: mac.auth, providers: { messages: p.messages, web } });
  await assert.rejects(() => degraded.service.send(P(900)), (e) => e.status === 503 && /corrupt/.test(e.message));
  await assert.rejects(() => degraded.service.conversations({}), (e) => e.status === 503);
  assert.equal((await degraded.service.search({ query: 'still works' })).query, 'still works');
  assert.equal(p.calls.length, 301, 'nothing was sent with a corrupt ledger');
  // A torn final line (power cut during an append) is the one tolerated damage: the cut-off record is dropped.
  const torn = L.tmp('torn'); fs.writeFileSync(path.join(torn, 'send-ledger.jsonl'), text.split('\n').slice(0, 3).join('\n') + '\n{"key":"fault-key-00000');
  const st = createService({ dir: torn, messages: p.messages, web: null });
  assert.equal((await st.sendStatus({ idempotency_key: JSON.parse(text.split('\n')[0]).key })).status, 'submitted');
  await st.close();
  // 7. The tablet: key and text are saved before the request leaves; an unknown result is asked about, never re-sent.
  const state = L.tmp('tablet');
  const conv = { id: 'chat-A', label: 'Alex', participants: ['a@example.test'], group: false, service: 'iMessage', last_at: '2026-01-02T11:00:00Z', preview: 'hi' };
  const thread = { conversation_id: 'chat-A', label: 'Alex', participants: ['a@example.test'], group: false, service: 'iMessage', items: [{ id: 'm1', sender: 'a@example.test', direction: 'incoming', timestamp: '2026-01-02T11:00:00Z', text: 'hi', kind: 'text' }], next_cursor: null };
  const cfg = { typing_coalesce_ms: 100, clean_after_partials: 100, quiet_ms: 3000 };
  const typing = ['key:o', 'key:k'].map((k, i) => ({ op: 'tap', target: k, at_ms: 2200 + i * 200 }));
  const run1 = L.appscript({ app: 'messages', state_dir: state, config: cfg, steps: [
    { op: 'reply', req: 0, route: 'home-lan', body: { items: [conv], next_cursor: null } },
    { op: 'tap', target: 'conv:chat-A', at_ms: 1000 }, { op: 'reply', req: 1, route: 'home-lan', body: thread, at_ms: 1100 },
    { op: 'tap', target: 'write', at_ms: 2000 }, ...typing,
    { op: 'tap', target: 'send', at_ms: 3000 }, // 6: request 2 = /messages/send
    { op: 'reply', req: 2, route: 'home-lan', error: { transport: true, code: 'timeout', message: 'no answer' }, at_ms: 3500 }, // 7: the response is lost
    { op: 'reply', req: 3, route: 'travel-gateway', error: { transport: false, status: 404, code: 'unknown_key', message: 'no send was recorded for this key' }, at_ms: 3600 }, // 8
    { op: 'tap', target: 'send', at_ms: 5000 }, // 9: the reader sends again: the same key is used
  ] });
  const sendReq = run1.requests[2]; const sendBody = sendReq.body;
  assert.deepEqual([sendReq.path, sendReq.failover, sendBody.text, sendBody.conversation_id], ['/messages/send', false, 'ok', 'chat-A'], 'a send is never retried on another route');
  const savedAtSend = run1.steps[6].dump.intents['chat-A'];
  assert.deepEqual([savedAtSend.key, savedAtSend.text, savedAtSend.conversation_id], [sendBody.idempotency_key, 'ok', 'chat-A'], 'the intent holds exactly what was transmitted');
  assert.deepEqual([run1.requests[3].path, run1.requests[3].failover, run1.requests[3].body.idempotency_key], ['/messages/send-status', true, sendBody.idempotency_key], 'the lost response is followed by a question, on any route');
  assert.equal(run1.steps[7].dump.intents['chat-A'].state, 'checking'); assert.match(run1.steps[7].dump.notice, /Delivery uncertain/);
  assert.equal(run1.steps[7].dump.send_enabled, false, 'no second send while the first is unresolved');
  assert.equal(run1.steps[8].dump.intents['chat-A'].state, 'notsent'); assert.match(run1.steps[8].dump.notice, /no record of this message/);
  assert.deepEqual([run1.requests[4].path, run1.requests[4].body.idempotency_key, run1.requests.filter((r) => r.path === '/messages/send').length], ['/messages/send', sendBody.idempotency_key, 2], 'the deliberate second send reuses the key, so a late copy of the first cannot become a second message');
  // The app stops with that send unresolved; on restart it asks, and does not send.
  const onDisk = JSON.parse(fs.readFileSync(path.join(state, 'intents.json'), 'utf8'));
  assert.equal(onDisk['chat-A'].key, sendBody.idempotency_key); assert.equal(fs.statSync(path.join(state, 'intents.json')).mode & 0o777, 0o600);
  const run2 = L.appscript({ app: 'messages', state_dir: state, config: cfg, steps: [
    { op: 'reply', req: 0, route: 'home-lan', body: { items: [conv], next_cursor: null } },
    { op: 'reply', req: 1, route: 'home-lan', body: { status: 'uncertain', detail: 'Delivery uncertain — check Messages before sending again' }, at_ms: 500 },
    { op: 'tap', target: 'conv:chat-A', at_ms: 1000 }, { op: 'reply', req: 2, route: 'home-lan', body: thread, at_ms: 1100 },
  ] });
  assert.deepEqual(run2.requests.map((r) => r.path), ['/messages/conversations', '/messages/send-status', '/messages/thread'], 'after a restart the tablet asks for the outcome; it never sends by itself');
  assert.equal(run2.steps[3].dump.intents['chat-A'].state, 'uncertain'); assert.equal(run2.steps[3].dump.send_enabled, false);
  assert.equal(run2.steps[3].dump.draft, 'ok', 'the text is still there as the draft');
  // The tablet cannot save the intent: nothing is transmitted.
  const ro = L.tmp('readonly');
  const pre = L.appscript({ app: 'messages', state_dir: ro, config: cfg, steps: [{ op: 'reply', req: 0, route: 'home-lan', body: { items: [conv], next_cursor: null } }, { op: 'tap', target: 'conv:chat-A', at_ms: 1000 }, { op: 'reply', req: 1, route: 'home-lan', body: thread, at_ms: 1100 }, { op: 'tap', target: 'write', at_ms: 2000 }, ...typing] });
  assert.equal(pre.steps.at(-1).dump.draft, 'ok');
  fs.chmodSync(ro, 0o500); // the tablet's storage refuses writes
  let blocked;
  try {
    blocked = L.appscript({ app: 'messages', state_dir: ro, config: cfg, steps: [{ op: 'reply', req: 0, route: 'home-lan', body: { items: [conv], next_cursor: null } }, { op: 'tap', target: 'conv:chat-A', at_ms: 1000 }, { op: 'reply', req: 1, route: 'home-lan', body: thread, at_ms: 1100 }, { op: 'tap', target: 'send', at_ms: 2000 }] });
  } finally { fs.chmodSync(ro, 0o700); }
  assert.deepEqual(blocked.requests.map((r) => r.path), ['/messages/conversations', '/messages/thread'], 'the intent could not be saved on the tablet: no send request was made');
  assert.match(blocked.steps.at(-1).dump.notice, /Not sent: the tablet could not save the message first/);
  assert.equal(blocked.steps.at(-1).dump.draft, 'ok');
  L.save('tablet-intent-trace.json', { run1: run1.requests, run2: run2.requests });
  t.note(`ledger write/flush failures (openSync, writeSync, fsyncSync) → not saved, 0 sends; crash before and after the sender call → uncertain on restart, 0 re-sends; 8 concurrent + 1 abandoned request → 1 send, retry gets the recorded result; changed text/target with the same key → 409; 300 later sends evict nothing; second process refused; ownership races (held after lock creation, held after ownership, dead owner, two herds of 8) → one owner and one dispatch each, empty/garbage/foreign lock files refused untouched; corrupt ledger → Messages closed, Web open, 0 sends; tablet: intent saved before transmit, send not failed over, lost response → status question → not sent → same key reused; restart asks and does not send`);
}
