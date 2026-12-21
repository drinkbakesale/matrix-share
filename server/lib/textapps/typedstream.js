// Reads the text of a Messages `attributedBody` value.
//
// Modern macOS stores many messages only as an archived NSAttributedString in
// Apple's "typedstream" format (the NSArchiver wire format). This is a bounded
// structural reader for exactly one shape of that format:
//
//   header "streamtyped", then one object of class NSAttributedString or
//   NSMutableAttributedString whose first member is an object of class NSString
//   or NSMutableString holding its characters as a UTF-8 byte array.
//
// It walks the stream's own structure (tags, lengths, class chains). It does
// not create objects, follow anything it does not recognise, or guess at
// readable bytes. Anything else returns null and the caller shows the message
// as unsupported.
const MAX_BLOB = 1024 * 1024;
const NEW = 0x84;
const NIL = 0x85;
const REF_BASE = 0x92;

function decodeAttributedBody(blob) {
  if (!blob || !(blob instanceof Uint8Array) || blob.length < 16 || blob.length > MAX_BLOB) return null;
  const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.length);
  let p = 0;
  const fail = () => { throw new RangeError('unsupported typedstream'); };
  const byte = () => (p < buf.length ? buf[p++] : fail());
  const int = () => {
    const b = byte();
    if (b === 0x81) { if (p + 2 > buf.length) fail(); const v = buf.readInt16LE(p); p += 2; return v; }
    if (b === 0x82) { if (p + 4 > buf.length) fail(); const v = buf.readInt32LE(p); p += 4; return v; }
    if (b >= 0x83 && b <= 0x91) fail(); // a tag where a number was expected
    return b > 0x7f ? b - 0x100 : b;
  };
  const bytes = (n) => { if (n < 0 || p + n > buf.length) fail(); const out = buf.subarray(p, p + n); p += n; return out; };
  // A shared string is written once (NEW, length, bytes) and referred to afterwards by a one-byte label.
  const sharedString = () => {
    const tag = byte();
    if (tag === NEW) return bytes(int()).toString('latin1');
    if (tag >= REF_BASE) return null; // a reference to an earlier string: not needed to read the first object
    return fail();
  };
  // Returns the name of the first class in the chain, or null for a reference to an earlier class.
  const classChain = (depth = 0) => {
    if (depth > 8) fail();
    const tag = byte();
    if (tag === NIL) return '';
    if (tag >= REF_BASE) return null;
    if (tag !== NEW) fail();
    const name = sharedString();
    int(); // class version
    classChain(depth + 1);
    return name;
  };
  const objectOf = (allowed) => {
    if (byte() !== NEW) fail();
    const name = classChain();
    if (!allowed.includes(name)) fail();
  };
  const typeIs = (want) => {
    const tag = byte();
    if (tag === NEW) { if (bytes(int()).toString('latin1') !== want) fail(); return; }
    if (tag >= REF_BASE && want === '@') return; // "@" was already written for the root object
    fail();
  };
  try {
    if (byte() !== 4) fail(); // streamer version
    if (bytes(int()).toString('latin1') !== 'streamtyped') fail(); // little-endian flavour
    int(); // system version
    typeIs('@');
    objectOf(['NSAttributedString', 'NSMutableAttributedString']);
    typeIs('@');
    objectOf(['NSString', 'NSMutableString']);
    typeIs('+');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes(int()));
    return text;
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) return null;
    throw err;
  }
}

module.exports = { decodeAttributedBody, MAX_BLOB };
