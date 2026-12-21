// Contact names for Messages, from the Mac's own Contacts.
//
// The Contacts databases (~/Library/Application Support/AddressBook, one per
// account under Sources/) are opened read-only. Nothing is written, copied or
// sent anywhere: the names stay in this process and are used only to show a
// name where Messages gives a phone number or an e-mail address.
//
// A name is display only. A conversation is still addressed by its Messages
// identifier and never by a name.
const os = require('os');
const path = require('path');

const DB = 'AddressBook-v22.abcddb';
const RECHECK_MS = 15000;
const NEEDED = {
  ZABCDRECORD: ['Z_PK', 'ZFIRSTNAME', 'ZLASTNAME', 'ZNICKNAME', 'ZORGANIZATION'],
  ZABCDPHONENUMBER: ['ZOWNER', 'ZFULLNUMBER'],
  ZABCDEMAILADDRESS: ['ZOWNER', 'ZADDRESS'],
};

const digits = (s) => String(s).replace(/\D/g, '');
// North American numbers are compared without their leading 1, so "+1 (403) 555-0100" and "403-555-0100" agree.
const phoneKey = (s) => { const d = digits(s); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; };
const isPhone = (s) => /^\+?[\d\s().-]+$/.test(s) && digits(s).length >= 3;

function createMacContacts({
  dir = path.join(os.homedir(), 'Library', 'Application Support', 'AddressBook'),
  sqlite = () => require('node:sqlite'),
  fs = require('fs'),
  now = Date.now,
} = {}) {
  const service = 'the Matrix service (the node program that launchd runs)';
  let cache = null; // { at, sig, book }

  const fail = (code, error) => ({ ok: false, code, error, name: () => null });

  function files() {
    const out = [];
    for (const name of fs.readdirSync(dir)) if (name === DB) out.push(path.join(dir, name));
    let sources = [];
    try { sources = fs.readdirSync(path.join(dir, 'Sources')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    for (const s of sources.sort()) {
      const f = path.join(dir, 'Sources', s, DB);
      try { fs.accessSync(f, fs.constants.F_OK); out.push(f); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    return out;
  }

  function signature(list) {
    const parts = [];
    for (const f of list) {
      for (const g of [f, `${f}-wal`]) {
        try { const st = fs.statSync(g); parts.push(`${g}:${st.mtimeMs}:${st.size}`); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
    }
    return parts.join('|');
  }

  function readOne(file, add) {
    const { DatabaseSync } = sqlite();
    const db = new DatabaseSync(file, { readOnly: true, timeout: 1500 });
    try {
      for (const [table, need] of Object.entries(NEEDED)) {
        const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
        const missing = need.filter((c) => !have.has(c));
        if (missing.length) throw Object.assign(new Error(`${table} lacks ${missing.join(', ')}`), { schema: true });
      }
      const names = new Map();
      for (const r of db.prepare('SELECT Z_PK AS id, ZFIRSTNAME AS first, ZLASTNAME AS last, ZNICKNAME AS nick, ZORGANIZATION AS org FROM ZABCDRECORD').all()) {
        const clean = (v) => (typeof v === 'string' ? v.trim() : '');
        const name = [clean(r.first), clean(r.last)].filter(Boolean).join(' ') || clean(r.nick) || clean(r.org);
        if (name) names.set(Number(r.id), name);
      }
      for (const r of db.prepare('SELECT ZOWNER AS owner, ZFULLNUMBER AS v FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL').all()) {
        const name = names.get(Number(r.owner));
        if (name && digits(r.v).length >= 3) add('phone', phoneKey(r.v), name);
      }
      for (const r of db.prepare('SELECT ZOWNER AS owner, ZADDRESS AS v FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL').all()) {
        const name = names.get(Number(r.owner));
        if (name && String(r.v).trim()) add('email', String(r.v).trim().toLowerCase(), name);
      }
      return names.size;
    } finally {
      try { db.close(); } catch { /* closing a read-only handle */ }
    }
  }

  function build(list) {
    const phones = new Map();
    const tails = new Map(); // last ten digits, for numbers saved with or without a country code
    const emails = new Map();
    const put = (map, key, name) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(name); };
    let people = 0;
    for (const f of list) {
      people += readOne(f, (kind, key, name) => {
        if (kind === 'email') return put(emails, key, name);
        put(phones, key, name);
        if (key.length >= 10) put(tails, key.slice(-10), name);
      });
    }
    const shown = (set) => (set && set.size ? [...set].sort().join(' / ') : null);
    const name = (handle) => {
      const h = String(handle === null || handle === undefined ? '' : handle).trim();
      if (!h) return null;
      if (h.includes('@')) return shown(emails.get(h.toLowerCase()));
      if (!isPhone(h)) return null;
      const key = phoneKey(h);
      const exact = shown(phones.get(key));
      if (exact) return exact;
      // A number that differs only by its country code names someone only when exactly one contact has it.
      const tail = key.length >= 10 ? tails.get(key.slice(-10)) : null;
      return tail && tail.size === 1 ? shown(tail) : null;
    };
    return { ok: true, people, numbers: phones.size, emails: emails.size, name };
  }

  // The current names, re-read when Contacts changes. A failure is returned, never hidden:
  // the caller shows the reason and shows numbers as Messages gave them.
  function load() {
    const t = now();
    if (cache && t - cache.at < RECHECK_MS) return cache.book;
    let book;
    let sig = null;
    try {
      const list = files();
      sig = signature(list);
      if (cache && cache.sig !== null && cache.sig === sig) { cache.at = t; return cache.book; }
      book = list.length ? build(list) : fail('contacts_missing', `No Contacts database was found in ${dir}. Open Contacts on the Mac once, then try again.`);
    } catch (err) {
      const text = `${err.code || ''} ${err.errstr || ''} ${err.message || ''}`.toLowerCase();
      if (err.code === 'ENOENT') book = fail('contacts_missing', `No Contacts were found on this Mac (${dir} does not exist).`);
      else if (err.schema) book = fail('contacts_schema_unsupported', `This version of the Contacts database is not supported (${err.message}).`);
      else if (err.code === 'EPERM' || err.code === 'EACCES' || err.errcode === 23 || err.errcode === 14 || /authorization denied|unable to open|operation not permitted|permission denied/.test(text)) book = fail('contacts_permission', `The Mac has not allowed ${service} to read Contacts. On the Mac: System Settings → Privacy & Security → Full Disk Access → turn it on for node, then restart Matrix.`);
      else book = fail('contacts_unreadable', `Contacts could not be read: ${err.errstr || err.message}`);
      sig = null;
    }
    cache = { at: t, sig, book };
    return book;
  }

  // Counts only: nothing about any person leaves this function.
  function health() {
    const b = load();
    return b.ok ? { ok: true, directory: dir, people: b.people, numbers: b.numbers, emails: b.emails } : { ok: false, directory: dir, code: b.code, error: b.error };
  }

  return { load, health };
}

module.exports = { createMacContacts, phoneKey };
