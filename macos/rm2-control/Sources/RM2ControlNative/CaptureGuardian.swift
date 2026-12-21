import Foundation
import RM2ControlCore

// --------------------------------------------------------------------------
// Crash safety.  While the cursor is hidden and dissociated the helper leaves
// a note on disk naming the process that holds it, and a separate guardian
// process watches that process.  If the holder dies without running anything —
// SIGKILL, a panic, a debugger — the guardian puts the cursor back on its own.
// `rm2-control reap` is the manual fallback for the case where even the
// guardian is gone.
// --------------------------------------------------------------------------

/// A line-per-call record of what was done at the OS boundary.  Production
/// writes it only when asked (`--boundary-log`); it is how a reviewer sees that
/// the cursor really was restored, and by whom.
public final class BoundaryLog: BoundaryRecorder {
    private let path: String?
    private let lock = NSLock()
    public private(set) var calls: [[String: Any]] = []

    public init(path: String?) {
        self.path = path
        if let path, !FileManager.default.fileExists(atPath: path) {
            FileManager.default.createFile(atPath: path, contents: nil)
        }
    }

    public func record(call: String, value: Any?, by: String) {
        lock.lock(); defer { lock.unlock() }
        var row: [String: Any] = ["call": call, "by": by,
                                  "at_ms": Int(Date().timeIntervalSince1970 * 1000)]
        if let value { row["value"] = value }
        calls.append(row)
        guard let path else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: row),
              var line = String(data: data, encoding: .utf8) else { return }
        line += "\n"
        // Appended and flushed one line at a time: an observer polls this file
        // while the helper is still running.
        if let fh = FileHandle(forWritingAtPath: path) {
            fh.seekToEndOfFile()
            fh.write(Data(line.utf8))
            try? fh.close()
        }
    }
}

public struct CaptureGuardDoc {
    public var pid: Int32
    public var guardianPid: Int32?
    public var expiresAtMs: Int
    public var startedAtMs: Int
    public var detail: [String: Any]

    public var json: [String: Any] {
        var out: [String: Any] = ["pid": Int(pid), "expires_at_ms": expiresAtMs,
                                  "started_at_ms": startedAtMs]
        if let g = guardianPid { out["guardian_pid"] = Int(g) }
        for (k, v) in detail { out[k] = v }
        return out
    }

    public static func parse(_ obj: [String: Any]) -> CaptureGuardDoc? {
        guard let pid = obj["pid"] as? Int else { return nil }
        return CaptureGuardDoc(pid: Int32(pid),
                               guardianPid: (obj["guardian_pid"] as? Int).map(Int32.init),
                               expiresAtMs: obj["expires_at_ms"] as? Int ?? 0,
                               startedAtMs: obj["started_at_ms"] as? Int ?? 0,
                               detail: [:])
    }
}

public enum Pid {
    public static func alive(_ pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        if kill(pid, 0) == 0 { return true }
        return errno == EPERM
    }
    public static func wallMs() -> Int { Int(Date().timeIntervalSince1970 * 1000) }
}

/// Writes the guard note and starts the guardian that watches it.
public final class FileCaptureGuard: CaptureGuardStore {
    private let stateDir: String
    private let boundaryLogPath: String?
    private let spawnGuardian: Bool
    private let detail: [String: Any]
    private let recorder: BoundaryRecorder?
    private var guardPath: String?
    private var guardian: Process?

    public init(stateDir: String, boundaryLogPath: String?, spawnGuardian: Bool,
                detail: [String: Any] = [:], recorder: BoundaryRecorder? = nil) {
        self.stateDir = stateDir
        self.boundaryLogPath = boundaryLogPath
        self.spawnGuardian = spawnGuardian
        self.detail = detail
        self.recorder = recorder
        try? FileManager.default.createDirectory(atPath: stateDir, withIntermediateDirectories: true)
    }

    public static func guardName(for pid: Int32) -> String { "capture-guard-\(pid).json" }

    public func arm(ownerPid: Int32, expiresAtMs: Int) -> Bool {
        let path = (stateDir as NSString).appendingPathComponent(
            FileCaptureGuard.guardName(for: ownerPid))
        // The guardian is started before the note is published, so the note is
        // complete — guardian pid included — the first time anyone can read it.
        var guardianPid: Int32?
        if spawnGuardian {
            guardianPid = startGuardian(guardPath: path, ownerPid: ownerPid)
        }
        var doc = CaptureGuardDoc(pid: ownerPid, guardianPid: guardianPid,
                                  expiresAtMs: expiresAtMs, startedAtMs: Pid.wallMs(),
                                  detail: detail)
        doc.detail["boundary_log"] = boundaryLogPath ?? ""
        guard let data = try? JSONSerialization.data(withJSONObject: doc.json,
                                                     options: [.sortedKeys]) else { return false }
        let tmp = (stateDir as NSString).appendingPathComponent(".guard-tmp-\(ownerPid)")
        guard (try? data.write(to: URL(fileURLWithPath: tmp))) != nil else { return false }
        try? FileManager.default.removeItem(atPath: path)
        guard (try? FileManager.default.moveItem(atPath: tmp, toPath: path)) != nil else { return false }
        guardPath = path
        recorder?.record(call: "guard.arm", value: path, by: "owner")
        return true
    }

    public func disarm() {
        guard let path = guardPath else { return }
        try? FileManager.default.removeItem(atPath: path)
        guardPath = nil
        recorder?.record(call: "guard.disarm", value: path, by: "owner")
        // The guardian exits by itself when the note is gone; waiting for it
        // here would make releasing control depend on another process.
    }

    private func startGuardian(guardPath: String, ownerPid: Int32) -> Int32? {
        guard let exe = Self.helperExecutablePath() else { return nil }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        var argv = ["guardian", "--guard", guardPath, "--owner-pid", String(ownerPid)]
        if let log = boundaryLogPath { argv += ["--boundary-log", log] }
        p.arguments = argv
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        guardian = p
        return p.processIdentifier
    }

    /// Where this helper's own executable is, so the guardian is the same
    /// shipped binary and not something found on the PATH.
    public static func helperExecutablePath() -> String? {
        if let override = ProcessInfo.processInfo.environment["RM2_CONTROL_HELPER_PATH"] {
            return override
        }
        var size: UInt32 = 4096
        var buf = [CChar](repeating: 0, count: Int(size))
        if _NSGetExecutablePath(&buf, &size) == 0 {
            let path = String(cString: buf)
            return (path as NSString).standardizingPath
        }
        let arg0 = ProcessInfo.processInfo.arguments.first ?? ""
        return arg0.contains("/") ? (arg0 as NSString).standardizingPath : nil
    }
}

// --------------------------------------------------------------------------
// The guardian process and the manual reap share one recovery routine.
// --------------------------------------------------------------------------

public enum CaptureRecovery {

    /// Put the cursor back.  With a boundary log configured the call is
    /// recorded there; in production it goes to Quartz.  Association is
    /// restored before the cursor is shown, so an observer that sees the
    /// cursor visible knows the mouse is already connected to it.
    public static func restoreCursor(boundaryLog: String?, by who: String) {
        let log = BoundaryLog(path: boundaryLog)
        if boundaryLog == nil {
            let cursor = SystemCursor()
            cursor.restoreCursor(to: nil)
            log.record(call: "cursor.associate", value: true, by: who)
            log.record(call: "cursor.show", value: nil, by: who)
            return
        }
        log.record(call: "cursor.associate", value: true, by: who)
        log.record(call: "cursor.show", value: nil, by: who)
    }

    /// Runs as `rm2-control guardian`.  It watches one guard note and one pid
    /// and does exactly one thing: if that process dies while the note is
    /// still there, it restores the cursor and clears the note.
    public static func guardianLoop(guardPath: String, ownerPid: Int32, boundaryLog: String?,
                                    pollMs: Int = 40, startupWaitMs: Int = 4000) -> Int32 {
        let fm = FileManager.default
        // The note is published a moment after we are started.
        var waited = 0
        while !fm.fileExists(atPath: guardPath) && waited < startupWaitMs {
            usleep(UInt32(pollMs * 1000))
            waited += pollMs
            if !Pid.alive(ownerPid) { break }
        }
        while true {
            if !fm.fileExists(atPath: guardPath) {
                return 0                                   // released normally
            }
            let expired = expiry(of: guardPath).map { Pid.wallMs() > $0 } ?? false
            if !Pid.alive(ownerPid) || expired {
                restoreCursor(boundaryLog: boundaryLog, by: "guardian")
                try? fm.removeItem(atPath: guardPath)
                return 0
            }
            usleep(UInt32(pollMs * 1000))
        }
    }

    static func expiry(of path: String) -> Int? {
        guard let data = FileManager.default.contents(atPath: path),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let doc = CaptureGuardDoc.parse(obj), doc.expiresAtMs > 0 else { return nil }
        return doc.expiresAtMs
    }

    /// Runs as `rm2-control reap`: the fallback for a guard note whose owner is
    /// gone and whose guardian did not run.
    public static func reap(stateDir: String, boundaryLog: String?) -> [String: Any] {
        let fm = FileManager.default
        let names = ((try? fm.contentsOfDirectory(atPath: stateDir)) ?? [])
            .filter { $0.hasPrefix("capture-guard") }.sorted()
        var rows: [[String: Any]] = []
        var recovered = false
        var ownerAlive = false
        for name in names {
            let path = (stateDir as NSString).appendingPathComponent(name)
            guard let data = fm.contents(atPath: path),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let doc = CaptureGuardDoc.parse(obj) else {
                try? fm.removeItem(atPath: path)
                rows.append(["guard": name, "action": "removed an unreadable guard"])
                recovered = true
                continue
            }
            let alive = Pid.alive(doc.pid)
            let expired = doc.expiresAtMs > 0 && Pid.wallMs() > doc.expiresAtMs
            if alive && !expired {
                ownerAlive = true
                rows.append(["guard": name, "pid": Int(doc.pid), "action": "left alone: the owner is still running"])
                continue
            }
            let log = boundaryLog ?? (obj["boundary_log"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            restoreCursor(boundaryLog: log, by: "reap")
            try? fm.removeItem(atPath: path)
            recovered = true
            rows.append(["guard": name, "pid": Int(doc.pid),
                         "action": "restored the cursor and cleared the guard",
                         "owner_alive": alive, "expired": expired])
        }
        return ["recovered": recovered, "owner_alive": ownerAlive,
                "guards": rows, "state_dir": stateDir]
    }
}
