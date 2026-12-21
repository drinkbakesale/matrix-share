// System cases driven through the production tablet client (capture panel)
// against the production Mac code. Part 1: entries and keyboard, navigation,
// drafts and Send.
import path from 'node:path';
import fs from 'node:fs';
import { makeChatDb, macMessages, makeInternet, html, T0 } from './fixtures.mjs';
import { sandbox } from './cases-install.mjs';

export const A = 'iMessage;-;+15550001';
export const G = 'iMessage;+;chat777';

// Two conversations with the same label (one a group), and a real Mac around them.
export async function world(L, { messages = 3, extraChats = 0, answer, web = null, gateThread = null } = {}) {
  const db = makeChatDb(L);
  db.handle(1, '+15550001'); db.handle(2, 'b@example.test'); db.handle(3, 'c@example.test');
  db.chat(1, A, { ident: '+15550001', name: 'Alex', handles: [1] });
  db.chat(2, G, { ident: 'chat777', name: 'Alex', group: true, handles: [2, 3] });
  for (let i = 0; i < messages; i++) db.msg(1, { text: `one-to-one ${i}`, handle: 1, me: i % 2 === 1, date: T0 + BigInt(i) });
  db.msg(2, { text: 'group hello', handle: 2, date: T0 + 1000n });
  for (let i = 0; i < extraChats; i++) { db.handle(10 + i, `p${i}@example.test`); db.chat(10 + i, `iMessage;-;p${i}@example.test`, { handles: [10 + i] }); db.msg(10 + i, { text: `from ${i}`, handle: 10 + i, date: T0 - 1000n - BigInt(i) }); }
  const m = macMessages(L, db, { answer });
  let provider = m.provider;
  if (gateThread) provider = { ...m.provider, thread: async (a) => { await gateThread(a); return m.provider.thread(a); } };
  const mac = await L.startMac({ providers: { messages: provider, web } });
  return { db, m, mac, device: mac.token('device'), ep: mac.endpoint() };
}

const open = async (c, id) => { await c.tap(`conv:${id}`); return c.waitDump((d) => d.screen === 'thread' && d.loaded && d.conversation_id === id, 8000, `thread ${id}`); };
const listed = (c) => c.waitDump((d) => d.screen === 'list' && d.conversations > 0 && d.conn.status === 'live', 10000, 'the conversation list');

export async function native_entries_keyboard(L, t) {
  const { assert } = L;
  // Production binaries.
  const arm = L.build('arm'); const head = fs.readFileSync(arm).subarray(0, 20);
  assert.deepEqual([head[0], head.subarray(1, 4).toString(), head[4], head[5], head.readUInt16LE(18)], [0x7f, 'ELF', 1, 1, 0x28], 'the tablet client is ELF, 32-bit, little-endian, ARM');
  const net = makeInternet(L);
  await net.site('example.test', (req, res) => html(res, '<html><title>T</title><body><main><p>Words.</p></main></body></html>')).ready;
  const w = await world(L, { web: net.web() });
  // The real installer creates the three AppLoad entries on a stand-in tablet.
  const sb = sandbox(L);
  const r = sb.install('install');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const app = (id) => path.join(sb.root, 'home/root/xovi/exthome/appload', id);
  const names = ['matrix-rm2', 'matrix-messages', 'matrix-web'].map((id) => JSON.parse(fs.readFileSync(path.join(app(id), 'external.manifest.json'), 'utf8')));
  assert.deepEqual(names.map((n) => [n.name, n.application, n.qtfb]), [['Matrix', 'launch.sh', true], ['Messages', 'launch.sh', true], ['Web', 'launch.sh', true]]);
  assert.equal(new Set(['matrix-rm2', 'matrix-messages', 'matrix-web'].map((id) => L.sha256(fs.readFileSync(path.join(app(id), 'icon.png'))))).size, 3, 'three different icons');
  // Each added entry's launcher starts the installed client in its own mode with its own state and heartbeat.
  fs.mkdirSync(path.join(sb.root, 'home/root/xovi/exthome/qt-resource-rebuilder'), { recursive: true }); fs.writeFileSync(path.join(sb.root, 'home/root/xovi/exthome/qt-resource-rebuilder/hashtab'), 'x');
  const shared = path.join(sb.root, 'home/root/.local/share/matrix-rm2'); fs.writeFileSync(path.join(shared, `firstrun-ok-3.28.0.162-${fs.readFileSync(path.join(L.candidate, 'rm2/VERSION'), 'utf8').trim()}`), 'ok');
  const launched = {};
  for (const [id, name] of [['matrix-messages', 'messages'], ['matrix-web', 'web']]) {
    const state = path.join(sb.root, `home/root/.local/share/${id}`); const cfg = path.join(L.tmp('cfg'), 'config.json');
    const installed = JSON.parse(fs.readFileSync(path.join(sb.root, `home/root/.config/${id}/config.json`), 'utf8'));
    fs.writeFileSync(cfg, JSON.stringify({ ...installed, endpoints: [w.ep], token: w.device }));
    const p = L.spawn('/bin/sh', [path.join(app(id), 'launch.sh')], { stdio: 'ignore', env: { ...process.env, MATRIX_APP_STATE: state, MATRIX_APP_CONFIG: cfg, MATRIX_RM2_STATE: shared, MATRIX_RM2_EXTRA_ARGS: `--backend capture --root ${sb.root}` } });
    L.registerProc(p);
    const log = path.join(state, 'client.log');
    await L.until(() => fs.existsSync(log) && new RegExp(`app ${name} started`).test(fs.readFileSync(log, 'utf8')), 15000, `${id} to start from its launcher`);
    const beat0 = fs.statSync(path.join(state, 'heartbeat')).mtimeMs;
    await L.until(() => fs.statSync(path.join(state, 'heartbeat')).mtimeMs > beat0, 8000, `${id} heartbeat`);
    p.kill('SIGTERM'); await new Promise((res) => p.once('exit', res));
    await L.until(() => /client exited|"released":true/.test(fs.readFileSync(log, 'utf8')), 5000, `${id} to stop with its launcher`);
    launched[id] = { state, mode: fs.statSync(state).mode & 0o777 };
    assert.match(fs.readFileSync(path.join(app(id), 'launch.sh'), 'utf8'), /\$here\/\.\.\/matrix-rm2\/matrix-rm2/, 'the launcher runs the installed client');
  }
  assert.notEqual(launched['matrix-messages'].state, launched['matrix-web'].state);
  assert.deepEqual([launched['matrix-messages'].mode, launched['matrix-web'].mode], [0o700, 0o700]);
  // Messages: type a mixed-case reply with the on-screen keyboard; nothing is sent by typing, Return or hiding the keys.
  const c = await L.startClient({ app: 'messages', endpoints: [w.ep], token: w.device });
  await listed(c); await c.frame('messages-list');
  await open(c, A); await c.frame('messages-thread');
  await c.tap('write');
  const text = 'Hello World, it\'s 5pm!\nOK?';
  const p0 = (await c.dump()).partials;
  await c.type(text);
  let d = await c.dump();
  assert.equal(d.draft, text, 'exactly the typed characters, one per tap');
  assert.match(d.visible.draft, /Not sent/); assert.ok(d.visible.body.length > 20 && /Newest messages/.test(d.visible.pager), 'the thread stays readable above the keyboard');
  assert.equal(d.full_paints, 1, 'typing never repaints the whole screen'); assert.ok(d.partials > p0);
  await c.frame('messages-keyboard');
  await c.tap('key:back'); await c.tap('key:back');
  assert.equal((await c.dump()).draft, text.slice(0, -2), 'delete removes one character per tap');
  await c.tap('key:shift'); assert.equal((await c.dump()).keyboard, 'ABC'); await c.tap('key:shift'); assert.equal((await c.dump()).keyboard, 'abc');
  await c.tap('hide'); d = await c.dump();
  assert.deepEqual([d.editing, d.draft, !!d.targets['key:a']], [false, text.slice(0, -2), false], 'hiding the keys keeps the draft');
  assert.equal(w.m.runs.length, 0, 'typing, Return, delete and hiding the keys sent nothing');
  await c.tap('exit'); await L.until(() => c.exited(), 5000, 'the client to exit'); assert.equal(c.released, true, 'Exit releases the display to AppLoad');
  // Web: type an address with digits and URL punctuation; Cancel restores the field.
  const cw = await L.startClient({ app: 'web', endpoints: [w.ep], token: w.device });
  const url = 'https://example.test/a-b?x=1&y=2 z';
  await cw.type(url);
  d = await cw.dump(); assert.equal(d.field, url, 'digits, colon, slash, ?, &, =, ., dash and space typed exactly');
  await cw.frame('web-address');
  await cw.tap('clear'); await cw.type('example.test/doc'); await cw.tap('key:return');
  d = await cw.waitDump((x) => x.screen === 'page', 10000, 'the page after Go');
  assert.equal(d.title, 'T'); await cw.frame('web-page');
  await cw.tap('address'); await cw.type('xyz'); await cw.tap('cancel');
  d = await cw.dump(); assert.deepEqual([d.screen, d.field], ['page', 'example.test/doc'], 'Cancel leaves the page and the field as they were');
  await cw.tap('exit'); await L.until(() => cw.exited(), 5000, 'the web client to exit'); assert.equal(cw.released, true);
  L.save('touch-trace.json', { messages: c.touches, web: cw.touches });
  t.note(`ARM client is ELF32 LE ARM; installer created Matrix/Messages/Web entries with different icons; each added launcher started the installed client in its mode with its own 0700 state and heartbeat; typed ${JSON.stringify(text)} and ${JSON.stringify(url)} exactly through ${c.touches.length + cw.touches.length} touch events; Shift, Return, delete, hide and Cancel work; 0 sends; 1 full paint; Exit released the display`);
}

export async function message_navigation(L, t) {
  const { assert } = L;
  let hold = null;
  const w = await world(L, { messages: 0, extraChats: 45, gateThread: async (a) => { if (hold && a.conversation_id === A) await hold; } });
  // A long group thread: equal timestamps, both directions, Unicode, a photo.
  const gids = [];
  for (let i = 0; i < 75; i++) gids.push(w.db.msg(2, { text: i === 40 ? '￼ Zürich 你好 — look' : `group line ${String(i).padStart(2, '0')}`, handle: i % 3 === 0 ? 2 : 3, me: i % 5 === 4, date: T0 + 2000n + BigInt(Math.floor(i / 3)), attachments: i === 40 ? [{ mime: 'image/jpeg', name: 'p.jpg' }] : [] }));
  w.db.msg(1, { text: 'only in the one-to-one chat', handle: 1, date: T0 + 1500n });
  const digest = () => [w.db.file, `${w.db.file}-wal`].map((f) => L.sha256(fs.readFileSync(f)));
  const before = digest();
  const c = await L.startClient({ app: 'messages', endpoints: [w.ep], token: w.device });
  let d = await listed(c);
  // Same label, different conversations: told apart on screen and addressed by id.
  assert.ok(d.targets[`conv:${A}`] && d.targets[`conv:${G}`]);
  const rows = d.visible.body.split('\n').filter((l) => l.startsWith('Alex |'));
  assert.equal(rows.length, 2); assert.match(rows.join('\n'), /Group of 2: b@example\.test, c@example\.test/); assert.match(rows.join('\n'), /\+15550001/);
  // More than two screens of conversations; a finger drags the list and more load at its end. Every conversation once.
  assert.ok(!Object.keys(d.targets).some((k) => /prev|next|older|newer/.test(k)), 'there are no page buttons');
  const seenConvs = new Set(); let drags = 0;
  for (let i = 0; i < 30; i++) {
    d = await c.waitDump((x) => !/loading more/.test(x.visible.pager), 8000, 'the list to settle');
    for (const k of Object.keys(d.targets)) if (k.startsWith('conv:')) seenConvs.add(k.slice(5));
    const at = [d.list_top, d.conversations];
    await c.drag('body', -1100); drags++;
    d = await c.waitDump((x) => !/loading more/.test(x.visible.pager), 8000, 'more conversations');
    if (d.list_top === at[0] && d.conversations === at[1]) break;
  }
  assert.ok(d.list_top >= 22, `the list scrolled to conversation ${d.list_top + 1}`);
  assert.match(d.visible.pager, /^Conversations 40–47 of 47/);
  const seenPages = drags;
  assert.equal(seenConvs.size, 47, 'every conversation is reachable by dragging');
  for (let i = 0; i < 12 && (await c.dump()).list_top > 0; i++) await c.drag('body', 1100);
  assert.equal((await c.dump()).list_top, 0);
  // The group thread: page to the oldest message; every message once, in the Mac's order.
  d = await open(c, G);
  await c.frame('group-thread-newest');
  const pagesSeen = [d.visible.body];
  assert.match(d.visible.pager, /^Newest messages/);
  for (let i = 0; i < 60; i++) {
    const prev = await c.dump();
    if (prev.top === 0 && !prev.older_available) break;
    await c.drag('body', 800);
    d = await c.waitDump((x) => !/loading older/.test(x.visible.pager) && (x.top !== prev.top || x.messages.length !== prev.messages.length || !x.older_available), 8000, 'earlier messages');
    pagesSeen.push(d.visible.body);
  }
  d = await c.dump();
  const groupHello = d.messages[0];
  assert.deepEqual(d.messages.slice(1), gids, 'all 75 later messages once, oldest to newest, ties in row order');
  assert.equal(new Set(d.messages).size, 76); assert.ok(groupHello);
  assert.ok(d.lines > 2 * d.lines_shown, `the thread is ${d.lines} lines, ${d.lines_shown} on screen`);
  assert.match(d.visible.pager, /start of the conversation/);
  const all = pagesSeen.join('\n');
  for (const s of ['[photo] Zürich 你好 — look', 'b@example.test · ', 'c@example.test · ', 'You · ', 'group line 00', 'group line 74']) assert.ok(all.includes(s), `on screen: ${s}`);
  assert.ok(pagesSeen.every((b) => (b.match(/group line 37/g) || []).length <= 1) && pagesSeen.some((b) => b.includes('group line 37')), 'a message is shown once');
  await c.frame('group-thread-oldest');
  // New messages do not move the page being read or the draft.
  await c.tap('write'); await c.type('half a thought'); await c.tap('hide');
  d = await c.dump(); const reading = { page: d.top, body: d.visible.body };
  assert.deepEqual(digest(), before, 'all that reading left the database and its write-ahead log byte-identical');
  w.db.msg(2, { text: 'arrived while reading', handle: 2, date: T0 + 9000n });
  await c.tap('refresh');
  d = await c.waitDump((x) => x.new_below === 1, 8000, 'the new message to be noticed');
  assert.deepEqual([d.top, d.visible.body, d.draft], [reading.page, reading.body, 'half a thought'], 'the place being read and the draft did not move');
  assert.match(d.visible.pager, /1 new below/);
  // A late answer for the conversation left behind is not shown as the one opened after it.
  await c.tap('back'); await listed(c);
  let release; hold = new Promise((r) => { release = r; });
  await c.tap(`conv:${A}`); await c.tap('back'); await listed(c);
  d = await open(c, G);
  release(); hold = null; await L.wait(600);
  d = await c.dump();
  assert.deepEqual([d.conversation_id, d.visible.body.includes('only in the one-to-one chat'), d.visible.title.startsWith('Alex')], [G, false, true], 'the late thread did not replace the selected one');
  assert.equal(d.draft, 'half a thought');
  assert.equal(w.m.runs.length, 0, 'reading ran no script');
  // The photo exists for the tablet only as the text marker: the thread it received holds no file, path or URL.
  const raw = await L.call(w.ep, '/messages/thread', { conversation_id: G }, { token: w.device });
  assert.ok(!/p\.jpg|image\/jpeg|file:|https?:/.test(raw.text), 'no attachment name, type or address reaches the tablet');
  await c.stop();
  t.note(`2 conversations labelled Alex told apart (group of 2 vs +15550001); 47 conversations once each over ${seenPages} drags of the list; 76 group messages once each in order, reached by dragging the thread, incl. equal timestamps, You/incoming, Unicode and [photo]; a new message showed "1 new below" without moving the place being read or the draft; a late answer for the other chat was dropped; 0 scripts run`);
}

export async function drafts_send_gesture(L, t) {
  const { assert } = L;
  let answer = () => ({ stdout: 'SUBMITTED\n' });
  const w = await world(L, { answer: (...a) => answer(...a) });
  const state = path.join(L.tmp('tablet'), 'state');
  let c = await L.startClient({ app: 'messages', endpoints: [w.ep], token: w.device, stateDir: state });
  await listed(c);
  await open(c, A); await c.tap('write'); await c.type('Draft for A'); await c.tap('hide'); await c.tap('back'); await listed(c);
  await open(c, G); await c.tap('write'); await c.type('for the Group'); await c.tap('hide'); await c.tap('back');
  let d = await listed(c);
  assert.deepEqual(d.drafts, { [A]: 'Draft for A', [G]: 'for the Group' });
  assert.match(d.visible.body, /Draft \(not sent\): Draft for A/);
  // Restart, disconnect, suspend: the drafts stay with their conversations.
  await c.kill();
  c = await L.startClient({ app: 'messages', endpoints: [w.ep], token: w.device, stateDir: state });
  d = await listed(c); assert.deepEqual(d.drafts, { [A]: 'Draft for A', [G]: 'for the Group' }, 'drafts survive a restart');
  assert.equal(fs.statSync(path.join(state, 'drafts.json')).mode & 0o777, 0o600);
  d = await open(c, A); assert.deepEqual([d.draft, /Not sent/.test(d.visible.draft), d.send_enabled], ['Draft for A', true, true]);
  await w.mac.sleep(); await c.tap('refresh');
  d = await c.waitDump((x) => x.conn.status === 'offline', 20000, 'the tablet to notice the Mac is gone');
  assert.deepEqual([d.draft, d.send_enabled, !!d.targets.send], ['Draft for A', false, false], 'offline: the draft stays, Send is off');
  await w.mac.wake(); await c.tap('refresh'); d = await c.waitDump((x) => x.conn.status === 'live' && x.loaded, 15000, 'the link to return');
  c.send({ suspend: true }); d = await c.waitDump((x) => x.conn.status === 'suspended', 3000, 'suspend'); assert.equal(d.draft, 'Draft for A');
  c.send({ resume: true }); d = await c.waitDump((x) => x.conn.status === 'live' && x.loaded, 15000, 'resume'); assert.deepEqual([d.draft, d.send_enabled], ['Draft for A', true]);
  // Touches that are not a tap on Send send nothing.
  const [sx, sy] = await c.center('send');
  c.touch('press', sx, sy); await L.wait(1500); c.touch('release', sx, sy); await c.dump(); // a long hold
  c.touch('press', sx, sy); c.touch('update', sx - 300, sy - 300); c.touch('release', sx - 300, sy - 300); await c.dump(); // dragged off
  c.touch('press', sx, sy, 0); c.touch('press', 300, 600, 1); c.touch('release', sx, sy, 0); c.touch('release', 300, 600, 1); await c.dump(); // two fingers
  c.touch('release', sx, sy); await c.dump(); // a release with no press
  c.touch('press', sx, sy); c.send({ suspend: true }); c.send({ resume: true }); c.touch('release', sx, sy); // a release after sleep
  d = await c.waitDump((x) => x.conn.status === 'live' && x.loaded, 15000, 'live again after the suspended touch');
  await L.wait(300);
  assert.equal(w.m.sends().length, 0, 'hold, drag-off, two fingers, stray release and release-after-suspend sent nothing');
  assert.equal(d.draft, 'Draft for A');
  // One tap on Send: the shown draft, to the shown conversation, once. Text typed while it is in flight is a new draft.
  let release; const gate = new Promise((r) => { release = r; });
  answer = async () => { await gate; return { stdout: 'SUBMITTED\n' }; };
  await c.tap('send');
  d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'sending', 5000, 'the send to start');
  assert.equal(d.send_enabled, false, 'no second send while one is in flight');
  await c.tap('write'); await c.type(' more'); release();
  d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'submitted', 10000, 'the send to finish');
  assert.deepEqual(w.m.sends().map((r) => r.args.slice(1)), [[A, 'Draft for A']], 'exactly the draft that was shown, to the conversation that was shown, once');
  assert.deepEqual([d.draft, /Not sent/.test(d.visible.draft)], ['Draft for A more', true], 'what was typed after Send is kept as the new, unsent draft');
  assert.match(d.notice, /Handed to Messages on the Mac.*not a delivery or read receipt/);
  assert.equal(d.drafts[G], 'for the Group', 'the other conversation\'s draft is untouched');
  await c.frame('after-send');
  // A permission error leaves the text and says what to do.
  answer = () => ({ error: { code: 1 }, stderr: 'execution error: MATRIX-NOT-ALLOWED (9003)' });
  await c.tap('hide'); await c.tap('send');
  d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'failed', 10000, 'the refused send');
  assert.deepEqual([d.draft, d.send_enabled], ['Draft for A more', true]); assert.match(d.notice, /Not sent: .*Automation.*Nothing was sent/s);
  // An unknown result: uncertain, Send off until the reader has checked.
  answer = () => ({ error: { killed: true, signal: 'SIGKILL' } });
  await c.tap('send');
  d = await c.waitDump((x) => x.intents[A] && x.intents[A].state === 'uncertain', 10000, 'the uncertain send');
  assert.deepEqual([d.send_enabled, !!d.targets.send, !!d.targets.ack], [false, false, true]); assert.match(d.notice, /Delivery uncertain — check Messages before sending again/);
  await c.frame('uncertain');
  const n = w.m.sends().length; await c.tap('refresh'); await L.wait(800); assert.equal(w.m.sends().length, n, 'an uncertain send is never repeated by the tablet');
  await c.tap('ack'); d = await c.dump(); assert.deepEqual([d.send_enabled, d.draft], [true, 'Draft for A more']);
  // Empty draft: Send is off. Return is a new line.
  await c.tap('write'); for (let i = 0; i < 'Draft for A more'.length; i++) await c.tap('key:back');
  d = await c.dump(); assert.deepEqual([d.draft, d.send_enabled, !!d.targets.send], ['', false, false], 'an empty draft cannot be sent');
  await c.tap('key:return'); await c.tap('key:return'); d = await c.dump(); assert.deepEqual([d.draft, d.send_enabled], ['\n\n', false], 'Return adds lines; blank text cannot be sent');
  assert.equal(w.m.sends().length, n);
  await c.stop();
  L.save('sender-calls.json', w.m.sends().map((r) => ({ chat: r.args[1], text: r.args[2] })));
  t.note(`drafts for two conversations kept through leaving, restart, Mac offline and suspend; hold, drag-off, two-finger, stray release and release-after-suspend → 0 sends; one tap → 1 send of exactly "Draft for A" to ${A}; text typed in flight kept as a new unsent draft; permission refusal kept the text with instructions; unknown result → uncertain, Send off until "OK, checked", never repeated; empty and blank drafts cannot be sent; Return only adds a line`);
}
