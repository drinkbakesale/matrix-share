// Provenance of attributed-bodies.json: run on macOS with
//   swiftc -O -o /tmp/mkbodies tests/textapps/fixtures/make-attributed-bodies.swift && /tmp/mkbodies > tests/textapps/fixtures/attributed-bodies.json
// Each entry is the NSArchiver ("typedstream") form of an attributed string, the
// representation Messages uses in message.attributedBody. The bytes come from
// the operating system's own archiver; nothing here is hand-written.
import Foundation

let texts: [(String, Bool)] = [
    ("Attributed only: see you at 6 — 你好", false),
    ("Mutable body with \"quotes\", a\nnew line and a backslash \\", true),
    (String(repeating: "A long attributed body. ", count: 30), false),
    ("\u{FFFC} look at this", true),
]
var out: [[String: Any]] = []
for (text, mutable) in texts {
    let s: NSAttributedString = mutable ? NSMutableAttributedString(string: text) : NSAttributedString(string: text)
    let d = NSArchiver.archivedData(withRootObject: s)
    out.append(["text": text, "mutable": mutable, "base64": d.base64EncodedString(), "bytes": d.count])
}
let v = ProcessInfo.processInfo.operatingSystemVersion
let doc: [String: Any] = [
    "generator": "tests/textapps/fixtures/make-attributed-bodies.swift (Foundation NSArchiver.archivedData)",
    "macos": "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)",
    "bodies": out,
]
let json = try! JSONSerialization.data(withJSONObject: doc, options: [.prettyPrinted, .sortedKeys])
print(String(data: json, encoding: .utf8)!)
