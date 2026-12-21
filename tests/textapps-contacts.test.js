// Contact names in Messages: a made-up Contacts database and a made-up Messages
// database, read by the production code. No real contact or message is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createMacContacts } = require('../server/lib/textapps/contacts-mac');
const { createMacMessages } = require('../server/lib/textapps/messages-mac');

function contactsDir(people, { source = 'ACCT-1' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-contacts-'));
  const at = path.join(dir, 'Sources', source);
  fs.mkdirSync(at, { recursive: true });
  const db = new DatabaseSync(path.join(at, 'AddressBook-v22.abcddb'));
  db.exec('CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT)');
  db.exec('CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT)');
  db.exec('CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT)');
  people.forEach((p, i) => {
    db.prepare('INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION) VALUES (?, ?, ?, ?, ?)').run(i + 1, p.first || null, p.last || null, p.nick || null, p.org || null);
    for (const n of p.phones || []) db.prepare('INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (?, ?)').run(i + 1, n);
    for (const e of p.emails || []) db.prepare('INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) VALUES (?, ?)').run(i + 1, e);
  });
  db.close();
  return dir;
}

function messagesDb(chats) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-chat-')), 'chat.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, style INTEGER, service_name TEXT);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER, is_from_me INTEGER, date INTEGER, cache_has_attachments INTEGER, item_type INTEGER, associated_message_type INTEGER);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, mime_type TEXT, transfer_name TEXT);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);`);
  let h = 0; let m = 0;
  chats.forEach((c, i) => {
    const rid = i + 1;
    db.prepare('INSERT INTO chat VALUES (?, ?, ?, ?, ?, ?)').run(rid, c.guid, c.handles[0], c.name || null, c.handles.length > 1 ? 43 : 45, 'iMessage');
    const ids = c.handles.map((id) => { h += 1; db.prepare('INSERT INTO handle VALUES (?, ?)').run(h, id); db.prepare('INSERT INTO chat_handle_join VALUES (?, ?)').run(rid, h); return h; });
    ids.forEach((hid, k) => { m += 1; db.prepare('INSERT INTO message VALUES (?, ?, ?, NULL, ?, 0, ?, 0, 0, 0)').run(m, `m-${m}`, `hello ${k}`, hid, 700000000000000000 + m); db.prepare('INSERT INTO chat_message_join VALUES (?, ?)').run(rid, m); });
  });
  db.close();
  return file;
}

const PEOPLE = [
  { first: 'Ada', last: 'Lovelace', phones: ['(403) 555-0100'], emails: ['Ada@Example.test'] },
  { first: 'Grace', last: 'Hopper', phones: ['+1 587 555 0111'] },
  { org: 'Corner Bakery', phones: ['+44 20 7946 0958'] },
  { first: 'Twin', last: 'One', phones: ['780-555-0122'] },
  { first: 'Twin', last: 'Two', phones: ['780 555 0122'] },
  { phones: ['403-555-0199'] }, // a card with no name names nobody
];

test('a number or address is matched to its contact however it was typed', () => {
  const book = createMacContacts({ dir: contactsDir(PEOPLE) }).load();
  assert.equal(book.ok, true);
  assert.equal(book.name('+14035550100'), 'Ada Lovelace');
  assert.equal(book.name('4035550100'), 'Ada Lovelace');
  assert.equal(book.name('ada@example.test'), 'Ada Lovelace');
  assert.equal(book.name('+15875550111'), 'Grace Hopper');
  assert.equal(book.name('+442079460958'), 'Corner Bakery');
  assert.equal(book.name('+17805550122'), 'Twin One / Twin Two', 'a shared number shows everyone who has it');
  assert.equal(book.name('+14035550199'), null);
  assert.equal(book.name('+14035550000'), null);
  assert.equal(book.name('22395'), null);
  assert.equal(book.name('urn:biz:1403555-0100'), null, 'only a phone number or an address is looked up');
});

test('a number saved without its country code is named only when one contact has it', () => {
  const dir = contactsDir([{ first: 'Solo', phones: ['020 7946 0958 1'] }, { first: 'A', phones: ['55 11 5550 0133'] }, { first: 'B', phones: ['44 11 5550 0133'] }]);
  const book = createMacContacts({ dir }).load();
  assert.equal(book.name('+4402079460958 1'.replace(' ', '')), 'Solo');
  assert.equal(book.name('+99 11 5550 0133'), null, 'two contacts share those last ten digits');
});

test('Messages shows names in the list, the thread and its senders; unknown numbers stay as they are', async () => {
  const contacts = createMacContacts({ dir: contactsDir(PEOPLE) });
  const dbPath = messagesDb([
    { guid: 'iMessage;-;+14035550100', handles: ['+14035550100'] },
    { guid: 'iMessage;-;+14035550000', handles: ['+14035550000'] },
    { guid: 'iMessage;+;chat1', handles: ['+15875550111', 'ada@example.test', '+14035550000'] },
    { guid: 'iMessage;+;chat2', handles: ['+15875550111', '+14035550100'], name: 'Book club' },
  ]);
  const named = createMacMessages({ dbPath, contacts });
  const list = await named.conversations();
  const by = Object.fromEntries(list.items.map((c) => [c.id, c]));
  assert.equal(by['iMessage;-;+14035550100'].label, 'Ada Lovelace');
  assert.deepEqual(by['iMessage;-;+14035550100'].participants, ['Ada Lovelace']);
  assert.equal(by['iMessage;-;+14035550000'].label, '+14035550000');
  assert.equal(by['iMessage;+;chat1'].label, 'Grace Hopper, Ada Lovelace, +14035550000');
  assert.equal(by['iMessage;+;chat2'].label, 'Book club');
  assert.deepEqual(by['iMessage;+;chat2'].participants, ['Grace Hopper', 'Ada Lovelace']);
  assert.equal('contacts_error' in list, false);
  assert.deepEqual(list.items.map((c) => c.id).sort(), ['iMessage;+;chat1', 'iMessage;+;chat2', 'iMessage;-;+14035550000', 'iMessage;-;+14035550100'], 'a conversation is still identified by its Messages identifier');

  const thread = await named.thread({ conversation_id: 'iMessage;+;chat1' });
  assert.equal(thread.conversation_id, 'iMessage;+;chat1');
  assert.deepEqual(thread.items.map((m) => m.sender).sort(), ['+14035550000', 'Ada Lovelace', 'Grace Hopper']);

  // Without the contacts reader nothing changes.
  const plain = await createMacMessages({ dbPath }).conversations();
  assert.equal(plain.items.find((c) => c.id === 'iMessage;-;+14035550100').label, '+14035550100');
});

test('Contacts that cannot be read are reported with the answer, and numbers are still shown', async () => {
  const dbPath = messagesDb([{ guid: 'iMessage;-;+14035550100', handles: ['+14035550100'] }]);
  const denied = { ...fs, readdirSync: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); } };
  const contacts = createMacContacts({ dir: '/nowhere', fs: denied });
  assert.equal(contacts.health().code, 'contacts_permission');
  const list = await createMacMessages({ dbPath, contacts }).conversations();
  assert.equal(list.items[0].label, '+14035550100');
  assert.match(list.contacts_error, /Full Disk Access/);
  assert.match((await createMacMessages({ dbPath, contacts }).thread({ conversation_id: 'iMessage;-;+14035550100' })).contacts_error, /Full Disk Access/);

  assert.equal(createMacContacts({ dir: path.join(os.tmpdir(), 'ta-no-such-contacts') }).load().code, 'contacts_missing');
  const odd = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-contacts-odd-'));
  const db = new DatabaseSync(path.join(odd, 'AddressBook-v22.abcddb')); db.exec('CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY)'); db.close();
  assert.equal(createMacContacts({ dir: odd }).load().code, 'contacts_schema_unsupported');
});

test('a contact added on the Mac is picked up, and health gives counts only', () => {
  let clock = 0;
  const dir = contactsDir([{ first: 'Ada', phones: ['403-555-0100'] }]);
  const contacts = createMacContacts({ dir, now: () => clock });
  assert.equal(contacts.load().name('+15875550111'), null);
  const file = path.join(dir, 'Sources', 'ACCT-1', 'AddressBook-v22.abcddb');
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME) VALUES (9, ?)').run('Grace');
  db.prepare('INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (9, ?)').run('587-555-0111');
  db.close();
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  clock += 60000;
  assert.equal(contacts.load().name('+15875550111'), 'Grace');
  const h = contacts.health();
  assert.deepEqual(Object.keys(h).sort(), ['directory', 'emails', 'numbers', 'ok', 'people']);
  assert.equal(h.people, 2);
});
