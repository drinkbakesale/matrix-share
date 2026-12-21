// Messages provider for macOS.
//
// Reading: the Messages database (~/Library/Messages/chat.db) is opened read-only
// for each request, through SQLite itself, so the live write-ahead log is seen
// and nothing is ever written, copied or marked as read.
//
// Sending: one fixed AppleScript (macos/textapps/send-message.applescript) is run
// by /usr/bin/osascript with two ARGUMENTS: the chat's own identifier, exactly as
// the database gave it, and the text. No script is ever built from message text,
// nothing is typed or clicked, Messages is not brought to the front, and a chat
// that Messages does not know by that identifier is refused, never re-addressed.
//
// A conversation id IS the Messages chat identifier (chat.guid). Labels and
// participant lists are for display only.
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { decodeAttributedBody } = require('./typedstream');

const PAGE_CHATS = 20;
const PAGE_MESSAGES = 30;
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const SEND_SCRIPT = path.resolve(__dirname, '../../../macos/textapps/send-message.applescript');
const PROBE_SCRIPT = path.resolve(__dirname, '../../../macos/textapps/probe-messages.applescript');
const SEND_TIMEOUT_MS = 20000;

const NEEDED = {
  chat: ['ROWID', 'guid', 'chat_identifier', 'display_name', 'style', 'service_name'],
  handle: ['ROWID', 'id'],
  chat_handle_join: ['chat_id', 'handle_id'],
  message: ['ROWID', 'guid', 'text', 'attributedBody', 'handle_id', 'is_from_me', 'date', 'cache_has_attachments', 'item_type', 'associated_message_type'],
  chat_message_join: ['chat_id', 'message_id'],
  attachment: ['ROWID', 'mime_type', 'transfer_name'],
  message_attachment_join: ['message_id', 'attachment_id'],
};

class MessagesError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'MessagesError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

function createMacMessages({
  dbPath = path.join(os.homedir(), 'Library', 'Messages', 'chat.db'),
  sqlite = () => require('node:sqlite'),
  fs = require('fs'),
  platform = process.platform,
  osascript = '/usr/bin/osascript',
  sendScript = SEND_SCRIPT,
  probeScript = PROBE_SCRIPT,
  run = (file, args, opts) => new Promise((resolve) => {
    execFile(file, args, { ...opts, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => resolve({ error, stdout: stdout || '', stderr: stderr || '' }));
  }),
  sendTimeoutMs = SEND_TIMEOUT_MS,
  contacts = null, // createMacContacts(): shows a contact's name in place of a number or address
} = {}) {
  const service = 'the Matrix service (the node program that launchd runs)';

  // Names are display only. When Contacts cannot be read the reason travels with the answer
  // (contacts_error) and numbers are shown exactly as Messages gave them.
  const book = () => (contacts ? contacts.load() : null);
  const shown = (b, handle) => (b && b.ok && b.name(handle)) || handle;
  const namesNote = (b) => (b && !b.ok ? { contacts_error: b.error } : {});

  // ---- reading ------------------------------------------------------------------------------

  function openDb() {
    if (platform !== 'darwin') throw new MessagesError(501, 'unsupported_platform', 'Messages can only be read on a Mac.');
    try { fs.accessSync(dbPath, fs.constants.F_OK); } catch (err) {
      if (err.code === 'ENOENT') throw new MessagesError(503, 'messages_db_missing', `The Messages database was not found at ${dbPath}. Open Messages on the Mac and sign in, then try again.`);
      if (err.code === 'EACCES' || err.code === 'EPERM') throw permission();
      throw new MessagesError(503, 'messages_db_unreadable', `The Messages database cannot be reached: ${err.message}`);
    }
    let db;
    try {
      const { DatabaseSync } = sqlite();
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
      db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    } catch (err) {
      if (db) { try { db.close(); } catch { /* already unusable */ } }
      throw classify(err);
    }
    return db;
  }

  const permission = () => new MessagesError(503, 'messages_permission', `The Mac has not allowed ${service} to read Messages. On the Mac: System Settings → Privacy & Security → Full Disk Access → turn it on for node, then restart Matrix. (scripts/textapps-preflight shows the exact program.)`);

  function classify(err) {
    if (err instanceof MessagesError) return err;
    const text = `${err.errstr || ''} ${err.message || ''}`.toLowerCase();
    const code = err.errcode;
    if (code === 5 || code === 6 || /database is locked|database table is locked|busy/.test(text)) return new MessagesError(503, 'messages_db_locked', 'The Messages database is locked by another program right now. Try Refresh in a moment.');
    if (code === 11 || code === 26 || /malformed|not a database|corrupt/.test(text)) return new MessagesError(503, 'messages_db_corrupt', 'The Messages database could not be read: it is damaged or is not a Messages database. Nothing is shown.');
    if (code === 23 || code === 14 || /authorization denied|unable to open|operation not permitted|permission denied/.test(text)) return permission();
    return new MessagesError(503, 'messages_db_unreadable', `The Messages database could not be read: ${err.errstr || err.message}`);
  }

  function checkSchema(db) {
    const missing = [];
    const cols = {};
    for (const [table, need] of Object.entries(NEEDED)) {
      const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
      cols[table] = have;
      if (have.size === 0) { missing.push(`table ${table}`); continue; }
      for (const c of need) if (!have.has(c)) missing.push(`${table}.${c}`);
    }
    if (missing.length) throw new MessagesError(503, 'messages_schema_unsupported', `This version of the Messages database is not supported (missing ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ', …' : ''}). Nothing is shown rather than a partial list.`);
    return { messageDateOnJoin: cols.chat_message_join.has('message_date') };
  }

  // One consistent read: a single read transaction over the database and its write-ahead log.
  function read(fn) {
    const db = openDb();
    try {
      db.exec('BEGIN');
      try {
        const schema = checkSchema(db);
        return fn(db, schema);
      } finally {
        try { db.exec('ROLLBACK'); } catch { /* the read transaction never changes anything */ }
      }
    } catch (err) {
      throw classify(err);
    } finally {
      try { db.close(); } catch { /* closing a read-only handle */ }
    }
  }

  const q = (db, sql) => { const s = db.prepare(sql); s.setReadBigInts(true); return s; };
  // Messages timestamps count from 2001-01-01, in nanoseconds on current systems and seconds on old ones.
  const iso = (v) => {
    if (v === null || v === undefined) return null;
    const n = BigInt(v);
    const ms = n > 100000000000n ? Number(n / 1000000n) : Number(n) * 1000;
    const d = new Date(APPLE_EPOCH_MS + ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const dec = (c) => {
    if (c === null || c === undefined) return null;
    try {
      const o = JSON.parse(Buffer.from(String(c), 'base64url').toString('utf8'));
      if (!/^-?\d+$/.test(o.d) || !/^\d+$/.test(o.r)) throw new Error('shape');
      return { d: BigInt(o.d), r: BigInt(o.r) };
    } catch { throw new MessagesError(400, 'bad_cursor', 'That page marker is not valid; go back to the first page.'); }
  };

  function participants(db, chatRowid) {
    return q(db, 'SELECT h.id AS id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ? ORDER BY h.ROWID').all(chatRowid).map((r) => String(r.id));
  }

  function attachmentMarker(a) {
    const mime = String(a.mime_type || '').toLowerCase();
    const name = a.transfer_name ? String(a.transfer_name) : '';
    if (mime.startsWith('image/')) return '[photo]';
    if (mime.startsWith('video/')) return '[video]';
    if (mime.startsWith('audio/')) return '[audio]';
    return name ? `[attachment: ${name}]` : '[attachment]';
  }

  function render(db, m) {
    let text = typeof m.text === 'string' && m.text.length ? m.text : null;
    let kind = 'text';
    if (text === null && m.attributedBody) {
      text = decodeAttributedBody(m.attributedBody);
      if (text === null) kind = 'unsupported';
    }
    const atts = Number(m.cache_has_attachments) ? q(db, 'SELECT a.mime_type AS mime_type, a.transfer_name AS transfer_name FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id WHERE j.message_id = ? ORDER BY a.ROWID').all(m.ROWID) : [];
    const markers = atts.map(attachmentMarker);
    if (text !== null) {
      // U+FFFC marks where each attachment sits inside the text.
      let i = 0;
      text = text.replace(/￼/g, () => (i < markers.length ? markers[i++] : '[attachment]'));
      if (i < markers.length) text = [text.trim(), ...markers.slice(i)].filter(Boolean).join(' ');
      text = text.trim();
    }
    if (!text && markers.length) { text = markers.join(' '); kind = 'attachment'; } else if (markers.length) kind = 'text';
    if (!text) {
      if (Number(m.item_type) !== 0) { text = '[group change: not shown]'; kind = 'unsupported'; } else { text = '[unsupported message: open Messages on the Mac to read it]'; kind = 'unsupported'; }
    }
    if (kind === 'text' && Number(m.associated_message_type) >= 2000 && Number(m.associated_message_type) < 4000) kind = 'reaction';
    return { text, kind };
  }

  async function conversations({ cursor = null } = {}) {
    const at = dec(cursor);
    const names = book();
    return read((db, schema) => {
      const last = schema.messageDateOnJoin
        ? '(SELECT MAX(j.message_date) FROM chat_message_join j WHERE j.chat_id = c.ROWID)'
        : '(SELECT MAX(m.date) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID)';
      const rows = q(db, `SELECT * FROM (SELECT c.ROWID AS rid, c.guid AS guid, c.chat_identifier AS ident, c.display_name AS name, c.style AS style, c.service_name AS service, ${last} AS last FROM chat c) WHERE last IS NOT NULL ${at ? 'AND (last < ? OR (last = ? AND rid < ?))' : ''} ORDER BY last DESC, rid DESC LIMIT ${PAGE_CHATS + 1}`)
        .all(...(at ? [at.d, at.d, at.r] : []));
      const page = rows.slice(0, PAGE_CHATS);
      const items = page.map((c) => {
        const people = participants(db, c.rid).map((h) => shown(names, h));
        const lastMsg = q(db, 'SELECT m.ROWID AS ROWID, m.text AS text, m.attributedBody AS attributedBody, m.is_from_me AS is_from_me, m.cache_has_attachments AS cache_has_attachments, m.item_type AS item_type, m.associated_message_type AS associated_message_type FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = ? ORDER BY m.date DESC, m.ROWID DESC LIMIT 1').get(c.rid);
        const preview = lastMsg ? render(db, lastMsg).text.replace(/\s+/g, ' ').slice(0, 140) : '';
        return {
          id: String(c.guid),
          label: (c.name && String(c.name).trim()) || people.join(', ') || shown(names, String(c.ident || c.guid)),
          participants: people,
          group: Number(c.style) === 43,
          service: c.service ? String(c.service) : '',
          last_at: iso(c.last),
          preview: lastMsg ? `${Number(lastMsg.is_from_me) ? 'You: ' : ''}${preview}` : '',
        };
      });
      const tail = page[page.length - 1];
      return { items, next_cursor: rows.length > PAGE_CHATS ? enc({ d: String(tail.last), r: String(tail.rid) }) : null, ...namesNote(names) };
    });
  }

  function findChat(db, id) {
    const rows = q(db, 'SELECT ROWID AS rid, guid, display_name AS name, style, service_name AS service, chat_identifier AS ident FROM chat WHERE guid = ?').all(id);
    if (rows.length === 0) throw new MessagesError(404, 'not_found', 'Unknown conversation: Messages on the Mac has no conversation with this identifier.');
    if (rows.length > 1) throw new MessagesError(409, 'ambiguous_conversation', 'Messages has more than one conversation with this identifier; it cannot be shown or replied to safely.');
    return rows[0];
  }

  // Newest first; `next_cursor` continues towards older messages. Ties on time are ordered by row id.
  async function thread({ conversation_id: id, cursor = null } = {}) {
    const at = dec(cursor);
    const names = book();
    return read((db) => {
      const chat = findChat(db, id);
      const people = participants(db, chat.rid).map((h) => shown(names, h));
      const rows = q(db, `SELECT m.ROWID AS ROWID, m.guid AS guid, m.text AS text, m.attributedBody AS attributedBody, m.is_from_me AS is_from_me, m.date AS date, m.cache_has_attachments AS cache_has_attachments, m.item_type AS item_type, m.associated_message_type AS associated_message_type, h.id AS handle FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE j.chat_id = ? ${at ? 'AND (m.date < ? OR (m.date = ? AND m.ROWID < ?))' : ''} ORDER BY m.date DESC, m.ROWID DESC LIMIT ${PAGE_MESSAGES + 1}`)
        .all(...(at ? [chat.rid, at.d, at.d, at.r] : [chat.rid]));
      const page = rows.slice(0, PAGE_MESSAGES);
      const items = page.map((m) => {
        const out = Number(m.is_from_me) === 1;
        return { id: String(m.guid), sender: out ? 'me' : (m.handle ? shown(names, String(m.handle)) : 'unknown sender'), direction: out ? 'outgoing' : 'incoming', timestamp: iso(m.date), ...render(db, m) };
      });
      const tail = page[page.length - 1];
      return {
        conversation_id: String(chat.guid),
        label: (chat.name && String(chat.name).trim()) || people.join(', ') || shown(names, String(chat.ident || chat.guid)),
        participants: people,
        group: Number(chat.style) === 43,
        service: chat.service ? String(chat.service) : '',
        order: 'newest_first',
        items,
        next_cursor: rows.length > PAGE_MESSAGES ? enc({ d: String(tail.date), r: String(tail.ROWID) }) : null,
        ...namesNote(names),
      };
    });
  }

  // ---- sending ------------------------------------------------------------------------------

  const definite = (code, message) => new MessagesError(503, code, message, { definite: true });

  async function send({ conversation_id: id, text } = {}) {
    if (platform !== 'darwin') throw definite('unsupported_platform', 'Messages can only be sent from a Mac.');
    if (typeof id !== 'string' || !id || typeof text !== 'string' || !text || id.includes('\u0000') || text.includes('\u0000')) throw definite('invalid', 'The message or its conversation is not valid.');
    // The conversation must still exist, exactly once, under this identifier.
    let chat;
    try { chat = read((db) => findChat(db, id)); } catch (err) { err.definite = true; throw err; }
    const r = await run(osascript, [sendScript, String(chat.guid), text], { timeout: sendTimeoutMs, killSignal: 'SIGKILL' });
    const stderr = r.stderr.trim();
    if (!r.error && /^SUBMITTED\s*$/.test(r.stdout)) return { status: 'submitted' };
    if (r.error && r.error.code === 'ENOENT') throw definite('helper_missing', `The Mac's script runner (${osascript}) is missing; nothing was sent.`);
    if (r.error && (r.error.killed || r.error.signal)) throw new MessagesError(504, 'send_timeout', 'Messages did not answer in time; the message may or may not have been sent.');
    // Errors raised by the script BEFORE its send statement carry these markers; they prove nothing left the Mac.
    if (/MATRIX-NOT-ALLOWED/.test(stderr)) throw definite('messages_automation_denied', `The Mac has not allowed ${service} to control Messages. On the Mac: System Settings → Privacy & Security → Automation → node → turn on Messages. Nothing was sent.`);
    if (/MATRIX-NO-CHAT/.test(stderr)) throw definite('chat_unavailable', 'Messages on the Mac cannot address this conversation (it may have been deleted, or its service is unavailable). Nothing was sent, and it was not sent to anyone else.');
    if (/MATRIX-PRECHECK/.test(stderr)) throw definite('messages_unavailable', `Messages on the Mac could not be asked about this conversation (${stderr.replace(/^.*MATRIX-PRECHECK\s*/s, '').slice(0, 200)}). Nothing was sent.`);
    if (/MATRIX-USAGE/.test(stderr)) throw definite('helper_misused', 'The send script was started incorrectly; nothing was sent.');
    throw new MessagesError(502, 'send_unconfirmed', `Messages reported a problem while sending (${stderr.slice(0, 200) || 'no details'}); the message may or may not have been sent.`);
  }

  // ---- health (never sends) -----------------------------------------------------------------

  async function health() {
    const out = { platform, database: { path: dbPath }, automation: {}, helper: { runner: osascript, send_script: sendScript }, contacts: contacts ? contacts.health() : { enabled: false } };
    let recent = [];
    try {
      const info = read((db, schema) => {
        const chats = Number(q(db, 'SELECT count(*) AS n FROM chat').get().n);
        const sample = q(db, 'SELECT guid FROM chat ORDER BY ROWID DESC LIMIT 5').all().map((r) => String(r.guid));
        return { chats, sample, message_date_on_join: schema.messageDateOnJoin };
      });
      recent = info.sample;
      out.database = { path: dbPath, ok: true, conversations: info.chats };
    } catch (err) {
      out.database = { path: dbPath, ok: false, code: err.code, error: err.message };
    }
    for (const f of [osascript, sendScript, probeScript]) {
      try { fs.accessSync(f, fs.constants.R_OK); } catch (err) {
        out.helper = { ...out.helper, ok: false, code: 'helper_missing', error: `${f} is missing or unreadable (${err.code})` };
      }
    }
    if (out.helper.ok === false) { out.automation = { ok: false, code: 'helper_missing', error: 'not checked: the helper is missing' }; return out; }
    out.helper.ok = true;
    // Asks Messages which of a few recent conversations it can address. It sends nothing.
    const r = await run(osascript, [probeScript, ...recent], { timeout: 15000, killSignal: 'SIGKILL' });
    const m = /^ADDRESSABLE (\d+) OF (\d+)\s*$/.exec(r.stdout);
    if (!r.error && m) out.automation = { ok: true, addressable: Number(m[1]), checked: Number(m[2]) };
    else if (/MATRIX-NOT-ALLOWED/.test(r.stderr)) out.automation = { ok: false, code: 'messages_automation_denied', error: `The Mac has not allowed ${service} to control Messages (System Settings → Privacy & Security → Automation → node → Messages).` };
    else if (r.error && (r.error.killed || r.error.signal)) out.automation = { ok: false, code: 'messages_no_answer', error: 'Messages did not answer within 15 seconds.' };
    else out.automation = { ok: false, code: 'messages_unavailable', error: `Messages could not be asked (${r.stderr.trim().slice(0, 200) || (r.error && r.error.message) || 'no details'}).` };
    return out;
  }

  // What this provider is wired to (nothing is run): the script runner and the two fixed scripts.
  const describe = () => ({ database: dbPath, runner: osascript, send_script: sendScript, probe_script: probeScript, send_timeout_ms: sendTimeoutMs });

  return { conversations, thread, send, health, describe };
}

module.exports = { createMacMessages, MessagesError, PAGE_CHATS, PAGE_MESSAGES, SEND_SCRIPT, PROBE_SCRIPT };
