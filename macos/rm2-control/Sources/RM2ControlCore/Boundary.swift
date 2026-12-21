import Foundation

// --------------------------------------------------------------------------
// The OS boundary.  Everything the capture core cannot do by itself is behind
// one of these protocols: the TCC answers, the event tap, the cursor, the
// clock, the relay transport and the on-disk capture guard.  Production wires
// them to Quartz, IOKit, Network.framework and the filesystem; `probe` wires
// them to the scenario it is given, which is the only reason a case can run
// with no granted permission and no tablet.
// --------------------------------------------------------------------------

public protocol MonotonicClock: AnyObject {
    /// Milliseconds from an arbitrary origin, never going backwards.
    var nowMs: Int { get }
}

public protocol PermissionBoundary: AnyObject {
    /// AXIsProcessTrustedWithOptions
    func accessibilityTrusted() -> Bool
    /// IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) / CGPreflightListenEventAccess
    func inputMonitoringAvailable() -> Bool
    /// IsSecureEventInputEnabled: some other process (a password field, the
    /// login window) owns the keyboard, so our tap will not see keys.  Unlike
    /// the two grants above this is transient, so it is never a setup failure:
    /// it refuses an acquisition and cancels a capture in progress.
    func secureInputActive() -> Bool
}

/// Which context the capture loop is.
///
/// The capture loop is where the event-tap callback runs - in production the
/// main run loop, which is also the only thread allowed to build and activate
/// the capture window.  The distinction is load-bearing twice over:
///
///  * only work that actually ran on the capture loop may refresh the liveness
///    counter the watchdog reads, or a maintenance timer on a healthy
///    background queue keeps beating for a capture loop that has stopped and
///    the watchdog never fires;
///  * capture start runs AppKit (NSWindow is main-thread only), so it has to
///    be scheduled here and nowhere else.
public protocol CaptureContextBoundary: AnyObject {
    /// True when the caller is running on the capture loop itself.
    var isCaptureLoop: Bool { get }
    /// A short name for the current context, recorded in diagnostics.
    var contextName: String { get }
}

public enum TapCreation {
    case created
    /// CGEvent.tapCreate returned nil.
    case failed
}

public protocol TapBoundary: AnyObject {
    func createTap() -> TapCreation
    /// CGEvent.tapEnable followed by CGEvent.tapIsEnabled; false means the tap
    /// exists but the OS will not run it.
    func enableTap() -> Bool
    func disableTap()
    func releaseTap()
    /// True only when a global event tap is actually installed in the session.
    var tapInstalled: Bool { get }
}

public enum CursorError: Error, CustomStringConvertible {
    case associateFailed(Int32)
    case hideFailed(Int32)
    public var description: String {
        switch self {
        case .associateFailed(let c):
            return "CGAssociateMouseAndMouseCursorPosition failed (CGError \(c))"
        case .hideFailed(let c):
            return "CGDisplayHideCursor failed (CGError \(c))"
        }
    }
}

public protocol CursorBoundary: AnyObject {
    /// Dissociate the mouse from the cursor and hide it, so laptop motion
    /// drives the tablet pointer and no laptop cursor is left on screen.
    func captureCursor() throws
    /// Reassociate and show the cursor.  Must be safe to call when the cursor
    /// was never captured and must not be able to fail.
    func restoreCursor(to point: Point?)
    var visible: Bool { get }
    var associated: Bool { get }
    var location: Point { get }
}

public struct LeaseGrant {
    public var lease: String
    public var generation: Int
    public var helper: String
    public var expiresInMs: Int
    /// The leased application's own logical canvas, as the relay reports it
    /// from that tablet's status. It is not a detail: the sessions app is held
    /// sideways, so a landscape Matrix is 1872x1404 where Messages and Web are
    /// 1404x1872. The entry point, the movement clamp and the paired-edge
    /// return test all have to use this and not whatever the helper was
    /// configured with before it knew which app it would get.
    public var geometry: TabletGeometry?
    public init(lease: String, generation: Int, helper: String, expiresInMs: Int,
                geometry: TabletGeometry? = nil) {
        self.lease = lease; self.generation = generation
        self.helper = helper; self.expiresInMs = expiresInMs
        self.geometry = geometry
    }
}

public enum AcquireOutcome {
    case granted(LeaseGrant)
    /// The relay answered, but the lease is not available (another helper, or
    /// no live tablet).  The string is shown to the user.
    case refused(String)
    /// The relay could not be reached at all.
    case unreachable(String)
}

public protocol RelayTransport: AnyObject {
    /// Ask the relay for a lease (POST /api/eink/v1/input/lease).  This is
    /// called from the event-tap callback, so it must not block on HTTP: the
    /// request is handed to the sender and the answer is collected later from
    /// `acquireResult()`.
    func requestLease(deviceTokenId: String, helper: String)
    /// The answer to the outstanding request, or nil while it is still in
    /// flight.
    func acquireResult() -> AcquireOutcome?
    /// Has a live tablet applied this lease yet?  Holding a lease the relay
    /// granted is not the same as a tablet having picked it up, and capture
    /// may only begin on the second.
    func acknowledged(lease: String) -> Bool
    /// Hand a batch to the sender (POST /api/eink/v1/input/events).  Does not
    /// block and does not wait for a response.
    func send(batch: [String: Any])
    /// Hand a release to the sender (POST /api/eink/v1/input/release).  Must
    /// work, without waiting, when the relay is dead.
    func sendRelease(lease: String, reason: String)
    /// Is the tablet still acknowledging?  Read from the lease heartbeat the
    /// transport maintains; no round trip happens here.
    func readiness() -> (ready: Bool, reason: String)
    /// How many transport operations have blocked on a response.  The capture
    /// path must never block, so this must not grow while control is moving.
    var blockingCalls: Int { get }
}

/// A record of every call made at the OS boundary, so a reviewer can see what
/// the helper actually did to the cursor and the tap.
public protocol BoundaryRecorder: AnyObject {
    func record(call: String, value: Any?, by: String)
}

/// The on-disk note that says "this process has the cursor hidden and
/// dissociated".  A separate guardian process and the shipped `reap` command
/// both read it, so process death cannot leave the cursor unusable.
public protocol CaptureGuardStore: AnyObject {
    func arm(ownerPid: Int32, expiresAtMs: Int) -> Bool
    func disarm()
}
