import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// The injected OS boundary used by `rm2-control probe`.  These are the only
// doubles in the helper's acceptance path: the TCC answers, event-tap creation
// and enablement, the cursor calls, the monotonic clock and the relay
// transport.  The capture state machine and the CGEvent tap callback above
// them are the shipped ones.
// --------------------------------------------------------------------------

final class ScenarioClock: MonotonicClock {
    private let lock = NSLock()
    private var value: Int
    init(start: Int = 1_000) { value = start }
    var nowMs: Int { lock.lock(); defer { lock.unlock() }; return value }
    func advance(_ ms: Int) { lock.lock(); value += ms; lock.unlock() }
}

final class ScenarioPermissions: PermissionBoundary {
    private let lock = NSLock()
    private var accessibility: Bool
    private var inputMonitoring: Bool
    private var secureInput: Bool
    private let recorder: BoundaryRecorder

    init(accessibility: Bool, inputMonitoring: Bool, secureInput: Bool = false,
         recorder: BoundaryRecorder) {
        self.accessibility = accessibility
        self.inputMonitoring = inputMonitoring
        self.secureInput = secureInput
        self.recorder = recorder
    }

    /// A grant being taken away while the helper is running.  This is an OS
    /// state change and nothing more: no signal is delivered to the core, which
    /// is exactly how the real thing behaves - nothing notifies a process that
    /// its Accessibility grant has been switched off.
    func revokeAll() {
        lock.lock(); accessibility = false; inputMonitoring = false; lock.unlock()
        recorder.record(call: "os.permissions_revoked", value: nil, by: "system")
    }

    /// Another process taking the keyboard.  Also only a state change.
    func enableSecureInput() {
        lock.lock(); secureInput = true; lock.unlock()
        recorder.record(call: "os.secure_input_enabled", value: nil, by: "system")
    }

    func secureInputActive() -> Bool {
        lock.lock(); let v = secureInput; lock.unlock()
        recorder.record(call: "permissions.secureInput", value: v, by: "owner")
        return v
    }

    func accessibilityTrusted() -> Bool {
        lock.lock(); let v = accessibility; lock.unlock()
        recorder.record(call: "permissions.accessibility", value: v, by: "owner")
        return v
    }

    func inputMonitoringAvailable() -> Bool {
        lock.lock(); let v = inputMonitoring; lock.unlock()
        recorder.record(call: "permissions.inputMonitoring", value: v, by: "owner")
        return v
    }
}

/// The probe's capture loop is its serial `executor` queue, which is where it
/// calls the tap callback and the tick from.  The queue is tagged, so the core
/// gets the same answer it gets in production from the main thread: true only
/// when the work really is running on the capture loop.  This is what makes the
/// probe's stall case representative - a tick the probe ran anywhere else would
/// refuse to beat, exactly as in production.
final class ScenarioCaptureContext: CaptureContextBoundary {
    static let key = DispatchSpecificKey<String>()
    static let tag = "capture-executor"

    /// Tag a queue as the capture loop.
    static func mark(_ queue: DispatchQueue) {
        queue.setSpecific(key: key, value: tag)
    }

    var isCaptureLoop: Bool {
        DispatchQueue.getSpecific(key: ScenarioCaptureContext.key) == ScenarioCaptureContext.tag
    }

    var contextName: String { isCaptureLoop ? ScenarioCaptureContext.tag : "off-capture" }
}

/// Answers what CGEvent.tapCreate and CGEvent.tapEnable would answer.  No
/// global tap is ever installed: `tapInstalled` is the value the cases assert
/// against, and it stays false for the whole acceptance run.
final class ScenarioTap: TapBoundary {
    private let create: String
    private let enabled: Bool
    private let recorder: BoundaryRecorder
    private(set) var created = false

    init(create: String, enabled: Bool, recorder: BoundaryRecorder) {
        self.create = create; self.enabled = enabled; self.recorder = recorder
    }

    var tapInstalled: Bool { false }

    func createTap() -> TapCreation {
        recorder.record(call: "tap.create", value: create, by: "owner")
        guard create == "ok" else { return .failed }
        created = true
        return .created
    }

    func enableTap() -> Bool {
        recorder.record(call: "tap.enable", value: enabled, by: "owner")
        return created && enabled
    }

    func disableTap() { recorder.record(call: "tap.disable", value: nil, by: "owner") }
    func releaseTap() { recorder.record(call: "tap.release", value: nil, by: "owner") }
}

/// The cursor calls, recorded rather than made.  A real laptop cursor is never
/// touched by an acceptance run, which is what lets the suite run on a build
/// machine with no granted permission.
final class ScenarioCursor: CursorBoundary {
    private let lock = NSLock()
    private var hidden = false
    private var connected = true
    private var point: Point
    private let failing: Bool
    private let recorder: BoundaryRecorder

    init(start: Point, failing: Bool, recorder: BoundaryRecorder) {
        self.point = start; self.failing = failing; self.recorder = recorder
    }

    var visible: Bool { lock.lock(); defer { lock.unlock() }; return !hidden }
    var associated: Bool { lock.lock(); defer { lock.unlock() }; return connected }
    var location: Point { lock.lock(); defer { lock.unlock() }; return point }

    func setLocation(_ p: Point) { lock.lock(); point = p; lock.unlock() }

    func captureCursor() throws {
        recorder.record(call: "cursor.capture", value: failing ? "fail" : "ok", by: "owner")
        if failing {
            // Exactly what the real boundary does on a refusal: nothing is
            // changed, so the laptop cursor stays visible and usable.
            throw CursorError.associateFailed(1000)
        }
        lock.lock(); connected = false; lock.unlock()
        recorder.record(call: "cursor.associate", value: false, by: "owner")
        lock.lock(); hidden = true; lock.unlock()
        recorder.record(call: "cursor.hide", value: nil, by: "owner")
    }

    func restoreCursor(to p: Point?) {
        if let p {
            lock.lock(); point = p; lock.unlock()
            recorder.record(call: "cursor.warp", value: [p.x, p.y], by: "owner")
        }
        lock.lock(); connected = true; let wasHidden = hidden; hidden = false; lock.unlock()
        recorder.record(call: "cursor.associate", value: true, by: "owner")
        recorder.record(call: "cursor.show", value: wasHidden ? "was-hidden" : "already-visible",
                        by: "owner")
    }
}

/// The relay, as the helper sees it through its transport.  Nothing here
/// blocks: a lease is requested and the answer collected later, exactly as the
/// production client behaves, because the event-tap callback must never wait
/// on HTTP.
final class ScenarioTransport: RelayTransport {
    enum Acquire: String { case ok, refused, unavailable }

    private let lock = NSLock()
    private let clock: MonotonicClock
    private let acquire: Acquire
    private let ackDelayMs: Int
    private var tabletPresent: Bool
    private var transportOk: Bool
    private var heartbeat = true
    private var downReason = ""
    private var requestedAtMs: Int?
    private var leaseCounter = 0
    private var generation = 1
    private var granted: LeaseGrant?
    private(set) var blockingCalls = 0
    private(set) var batches: [[String: Any]] = []
    private(set) var releases: [[String: String]] = []
    private let recorder: BoundaryRecorder

    /// The geometry this scenario's relay reports for the leased application,
    /// which the grant carries exactly as the production relay does. It
    /// defaults to the scenario's own configured tablet, so a scenario that
    /// says nothing about it behaves as it always did.
    private let leased: TabletGeometry

    init(clock: MonotonicClock, acquire: String, ackDelayMs: Int, tablet: String,
         transport: String, leased: TabletGeometry, recorder: BoundaryRecorder) {
        self.clock = clock
        self.acquire = Acquire(rawValue: acquire) ?? .ok
        self.ackDelayMs = ackDelayMs
        self.leased = leased
        self.tabletPresent = tablet == "present"
        self.transportOk = transport == "ok"
        self.recorder = recorder
        if !self.tabletPresent { downReason = "no tablet is connected to the relay" }
        if !self.transportOk { downReason = "the relay transport is unavailable" }
    }

    // ---- signals the probe injects ----

    func breakTransport(_ reason: String) {
        lock.lock(); transportOk = false; downReason = reason; lock.unlock()
    }

    func stopHeartbeat(_ reason: String) {
        lock.lock(); heartbeat = false; downReason = reason; lock.unlock()
    }

    func reconnect() {
        lock.lock()
        transportOk = true; heartbeat = true; downReason = ""
        granted = nil; requestedAtMs = nil
        generation += 1                      // a reconnect is a fresh generation
        lock.unlock()
    }

    func takeTabletAway(_ reason: String) {
        lock.lock(); tabletPresent = false; downReason = reason; lock.unlock()
    }

    // ---- RelayTransport ----

    func requestLease(deviceTokenId: String, helper: String) {
        lock.lock(); defer { lock.unlock() }
        requestedAtMs = clock.nowMs
        granted = nil
        recorder.record(call: "relay.requestLease", value: helper, by: "owner")
    }

    func acquireResult() -> AcquireOutcome? {
        lock.lock(); defer { lock.unlock() }
        guard requestedAtMs != nil else { return nil }
        if !transportOk {
            return .unreachable("the relay could not be reached: \(downReason)")
        }
        if !tabletPresent {
            return .refused("the relay has no live tablet offering input: "
                            + "the tablet is not ready, so there is nothing to capture")
        }
        switch acquire {
        case .refused:
            return .refused("the relay refused the lease: it is already in use by another helper")
        case .unavailable:
            return .refused("the relay refused the lease: no tablet is ready")
        case .ok:
            if granted == nil {
                leaseCounter += 1
                granted = LeaseGrant(lease: "L\(leaseCounter)", generation: generation,
                                     helper: "helper-1", expiresInMs: 1500,
                                     geometry: leased)
            }
            return .granted(granted!)
        }
    }

    func acknowledged(lease: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard let at = requestedAtMs, granted?.lease == lease else { return false }
        guard tabletPresent, transportOk else { return false }
        return clock.nowMs - at >= ackDelayMs
    }

    func send(batch: [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        batches.append(batch)
        recorder.record(call: "relay.send", value: (batch["events"] as? [Any])?.count ?? 0,
                        by: "owner")
    }

    func sendRelease(lease: String, reason: String) {
        lock.lock(); defer { lock.unlock() }
        releases.append(["lease": lease, "reason": reason])
        recorder.record(call: "relay.release", value: lease, by: "owner")
    }

    func readiness() -> (ready: Bool, reason: String) {
        lock.lock(); defer { lock.unlock() }
        if !transportOk { return (false, downReason) }
        if !tabletPresent { return (false, downReason) }
        if !heartbeat { return (false, downReason) }
        return (true, "")
    }
}

/// Mirrors the production guard store without writing anything, for the
/// ordinary probe runs.  `probe --hold` uses the real FileCaptureGuard.
final class RecordingGuard: CaptureGuardStore {
    private let recorder: BoundaryRecorder
    init(recorder: BoundaryRecorder) { self.recorder = recorder }
    func arm(ownerPid: Int32, expiresAtMs: Int) -> Bool {
        recorder.record(call: "guard.arm", value: Int(ownerPid), by: "owner")
        return true
    }
    func disarm() { recorder.record(call: "guard.disarm", value: nil, by: "owner") }
}
