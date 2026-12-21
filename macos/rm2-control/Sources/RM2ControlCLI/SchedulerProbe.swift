import CoreGraphics
import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// `rm2-control scheduler-probe` — what `probe` cannot see.
//
// `probe` drives the capture core step by step from its own executor, so it can
// say what the core decides but nothing at all about *where* the shipped helper
// runs those decisions.  Two things depend on exactly that:
//
//   * capture start builds and activates the capture window, and NSWindow is
//     main-thread only, so the timer that polls the acquisition has to be on
//     the main queue;
//   * the watchdog's liveness counter is only meaningful if the work that beats
//     it is the capture loop.  A tick on a background queue keeps beating for a
//     capture loop that has stopped and the watchdog never fires.
//
// So this command runs the *production* arrangement - CaptureTimers.install,
// the shipped CaptureCore, the shipped ForegroundCursor - with only the OS
// boundary injected, really stalls the capture loop by blocking the main
// thread, and reports the contexts and the timings it observed.  No global tap,
// no TCC grant, no real cursor and no window: the surface is a seam here and
// the real one is exercised by the hardware checklist.
// --------------------------------------------------------------------------

/// The capture surface as a recorder: it answers like the real one and notes
/// the context it was *entered* on, before any thread hop, which is the thing
/// under test.
final class HeadlessSurface: CaptureSurfacing {
    private let lock = NSLock()
    private(set) var entries: [[String: Any]] = []

    func activate() { note("activate") }
    func deactivate() { note("deactivate") }

    private func note(_ what: String) {
        lock.lock()
        entries.append(["call": what, "main": Thread.isMainThread,
                        "at_ms": Int(Date().timeIntervalSince1970 * 1000)])
        lock.unlock()
    }

    func snapshot() -> [[String: Any]] { lock.lock(); defer { lock.unlock() }; return entries }
}

/// A relay that stops answering `readiness()` for a while.
///
/// `tick()` calls it with the core lock held, so arming this blocks the capture
/// loop *inside* the core and leaves the core lock held by the stalled thread -
/// the one case where a watchdog that waited for that lock would be exactly as
/// stuck as the loop it is rescuing.  Bounded, so the process can still report.
final class BlockingReadinessTransport: RelayTransport {
    private let inner: ScenarioTransport
    private let lock = NSLock()
    private var armed = false
    private var blockedFor = 0.0

    init(inner: ScenarioTransport) { self.inner = inner }

    func arm(seconds: Double) { lock.lock(); armed = true; blockedFor = seconds; lock.unlock() }
    var didBlock: Bool { lock.lock(); defer { lock.unlock() }; return !armed && blockedFor > 0 }

    func readiness() -> (ready: Bool, reason: String) {
        lock.lock()
        let wait = armed ? blockedFor : 0
        armed = false
        lock.unlock()
        if wait > 0 { Thread.sleep(forTimeInterval: wait) }
        return inner.readiness()
    }

    func requestLease(deviceTokenId: String, helper: String) {
        inner.requestLease(deviceTokenId: deviceTokenId, helper: helper)
    }
    func acquireResult() -> AcquireOutcome? { inner.acquireResult() }
    func acknowledged(lease: String) -> Bool { inner.acknowledged(lease: lease) }
    func send(batch: [String: Any]) { inner.send(batch: batch) }
    func sendRelease(lease: String, reason: String) {
        inner.sendRelease(lease: lease, reason: reason)
    }
    var blockingCalls: Int { inner.blockingCalls }
}

enum SchedulerProbe {

    static func run(json: Bool) -> Int32 {
        let boundary = BoundaryLog(path: nil)
        let clock = SystemClock()                      // real time: real timers
        let permissions = ScenarioPermissions(accessibility: true, inputMonitoring: true,
                                              recorder: boundary)
        let tap = ScenarioTap(create: "ok", enabled: true, recorder: boundary)
        let surface = HeadlessSurface()
        // The shipped ForegroundCursor, wrapping a recorded inner cursor: the
        // capture-start and teardown wiring under test is the production one.
        let inner = ScenarioCursor(start: Point(1640, 525), failing: false, recorder: boundary)
        let cursor = ForegroundCursor(inner: inner, surface: surface)
        let tablet = TabletGeometry(w: 1404, h: 1872, orientation: "portrait")
        let transport = ScenarioTransport(clock: clock, acquire: "ok", ackDelayMs: 0,
                                          tablet: "present", transport: "ok",
                                          leased: tablet, recorder: boundary)
        let display = DisplayInfo(id: 1, main: true, frame: Frame(x: 0, y: 0, w: 1680, h: 1050))
        let config = CaptureConfig(displays: [display], displayId: 1, edge: .right,
                                   tablet: tablet, escape: Hotkey.defaultEscape,
                                   leaseDeadlineMs: 1500, moveRateHz: 30, rearmInsetPx: 8,
                                   queueLimit: 128, disableWatchdog: false,
                                   deviceTokenId: "scheduler-probe",
                                   helperId: "rm2-control-scheduler-probe")
        let core = CaptureCore(config: config, clock: clock, permissions: permissions, tap: tap,
                               cursor: cursor, transport: transport, guardStore: nil,
                               context: MainThreadCaptureContext())
        let native = RM2ControlNative(core: core, tap: tap)

        var releases: [[String: Any]] = []
        let releaseLock = NSLock()
        func onRelease(_ reason: String) {
            releaseLock.lock()
            releases.append(["reason": reason, "at_ms": clock.nowMs,
                             "main": Thread.isMainThread])
            releaseLock.unlock()
        }

        _ = core.setUp()

        // The production timers.  Nothing below schedules anything itself.
        let timers = CaptureTimers()
        timers.install(core: core, onRelease: onRelease)

        // Cross the portal edge the way the tap callback does: on the main run
        // loop, which is where the tap's run-loop source lives in production.
        feed(native: native, to: Point(1640, 525))
        feed(native: native, to: Point(1710, 525))

        // Let the main-queue capture tick pick the acknowledged lease up and
        // start capture.  This is the step that would have run NSWindow off the
        // main thread before the repair.
        pump(seconds: 1.0)
        let captureState = core.snapshot().state.rawValue
        let captureEntries = surface.snapshot()

        // Now stall the capture loop for real: block the main thread. The
        // relay keeps answering (its poller is its own queue) and the
        // transport stays ready, so nothing but an independent watchdog can
        // end this capture.
        let stallStartWall = Int(Date().timeIntervalSince1970 * 1000)
        let stallStart = clock.nowMs
        Thread.sleep(forTimeInterval: 2.6)
        let afterStall = core.snapshot()
        let stalledFor = clock.nowMs - stallStart

        releaseLock.lock(); let observed = releases; releaseLock.unlock()
        let watchdogRelease = observed.first { ($0["reason"] as? String)?.contains("watchdog") == true }
        // The cursor calls the rescue made, and whether they landed while the
        // main thread was still blocked.
        let rescueCalls = boundary.calls.filter {
            ["cursor.show", "cursor.associate"].contains($0["call"] as? String)
                && ($0["at_ms"] as? Int ?? 0) >= stallStartWall
        }
        let rescuedDuringStall = rescueCalls.contains {
            ($0["at_ms"] as? Int ?? 0) < stallStartWall + 2600
        }
        timers.stop()
        let contexts = timers.contexts()

        let report: [String: Any] = [
            "arrangement": [
                "capture_tick_queue": "main",
                "capture_tick_interval_ms": CaptureTimers.captureIntervalMs,
                "watchdog_queue": "com.matrix.rm2control.watchdog",
                "watchdog_interval_ms": CaptureTimers.watchdogIntervalMs,
                "shared_with_production": true,
            ],
            "capture": [
                "state_after_entry": captureState,
                // Every surface call the capture start made, with the context
                // it arrived on before any marshal.
                "surface_calls": captureEntries,
                "all_on_main": !captureEntries.isEmpty
                    && captureEntries.allSatisfy { $0["main"] as? Bool == true },
            ],
            "teardown": [
                "surface_calls": surface.snapshot().filter { $0["call"] as? String == "deactivate" },
                // The rescue runs on the watchdog queue, so deactivate must
                // *not* be on main: it is handed to the main queue and not
                // waited for, which is what keeps it independent of the stall.
                "ran_off_main": surface.snapshot().contains {
                    $0["call"] as? String == "deactivate" && $0["main"] as? Bool == false
                },
            ],
            "stall": [
                "blocked_ms": stalledFor,
                "capture_tick_contexts": contexts.capture,
                "watchdog_contexts": contexts.watchdog,
                "beats_refused": afterStall.beatsRefused,
                "watchdog_fired": afterStall.watchdogFired,
                "state_after": afterStall.state.rawValue,
                "released": watchdogRelease ?? NSNull(),
                "released_ms_after_stall": (watchdogRelease?["at_ms"] as? Int).map {
                    $0 - stallStart } ?? NSNull(),
                "release_on_main": watchdogRelease?["main"] as? Bool ?? NSNull(),
                "cursor_rescued_while_main_blocked": rescuedDuringStall,
                "rescue_calls": rescueCalls,
                "rescued_without_core_lock": afterStall.rescuedWithoutLock,
                "transport_still_ready": transport.readiness().ready,
                "local_input_available": afterStall.localInputAvailable,
            ],
            "releases": observed,
            "core_lock_stall": coreLockStall(),
        ]
        if json { CLI.printJSON(report) } else { CLI.printHuman(report) }
        return 0
    }

    /// The second leg: the capture loop stalls *inside* the core, holding the
    /// core lock, instead of merely being busy elsewhere.
    private static func coreLockStall() -> [String: Any] {
        let boundary = BoundaryLog(path: nil)
        let clock = SystemClock()
        let permissions = ScenarioPermissions(accessibility: true, inputMonitoring: true,
                                              recorder: boundary)
        let tap = ScenarioTap(create: "ok", enabled: true, recorder: boundary)
        let surface = HeadlessSurface()
        let inner = ScenarioCursor(start: Point(1640, 525), failing: false, recorder: boundary)
        let cursor = ForegroundCursor(inner: inner, surface: surface)
        let tablet = TabletGeometry(w: 1404, h: 1872, orientation: "portrait")
        let scripted = ScenarioTransport(clock: clock, acquire: "ok", ackDelayMs: 0,
                                         tablet: "present", transport: "ok",
                                         leased: tablet, recorder: boundary)
        let transport = BlockingReadinessTransport(inner: scripted)
        let display = DisplayInfo(id: 1, main: true, frame: Frame(x: 0, y: 0, w: 1680, h: 1050))
        let config = CaptureConfig(displays: [display], displayId: 1, edge: .right,
                                   tablet: tablet, escape: Hotkey.defaultEscape,
                                   leaseDeadlineMs: 1500, moveRateHz: 30, rearmInsetPx: 8,
                                   queueLimit: 128, disableWatchdog: false,
                                   deviceTokenId: "scheduler-probe",
                                   helperId: "rm2-control-scheduler-probe")
        let core = CaptureCore(config: config, clock: clock, permissions: permissions, tap: tap,
                               cursor: cursor, transport: transport, guardStore: nil,
                               context: MainThreadCaptureContext())
        let native = RM2ControlNative(core: core, tap: tap)
        var releases: [[String: Any]] = []
        let releaseLock = NSLock()
        _ = core.setUp()
        let timers = CaptureTimers()
        timers.install(core: core) { reason in
            releaseLock.lock()
            releases.append(["reason": reason, "main": Thread.isMainThread])
            releaseLock.unlock()
        }
        feed(native: native, to: Point(1640, 525))
        feed(native: native, to: Point(1710, 525))
        pump(seconds: 1.0)
        let captured = core.snapshot().state.rawValue

        // Arm the block, then let the main-queue tick walk into it: from here
        // the capture loop is inside the core with the lock held.
        let startWall = Int(Date().timeIntervalSince1970 * 1000)
        transport.arm(seconds: 2.6)
        pump(seconds: 3.2)
        let after = core.snapshot()
        timers.stop()
        releaseLock.lock(); let observed = releases; releaseLock.unlock()
        let restored = boundary.calls.filter {
            $0["call"] as? String == "cursor.show" && ($0["at_ms"] as? Int ?? 0) >= startWall
        }
        return [
            "state_before": captured,
            "transport_blocked_readiness": transport.didBlock,
            "state_after": after.state.rawValue,
            "watchdog_fired": after.watchdogFired,
            "rescued_without_core_lock": after.rescuedWithoutLock,
            "cursor_restored_during_stall": restored.contains {
                ($0["at_ms"] as? Int ?? 0) < startWall + 2600
            },
            "cursor_calls": restored,
            "local_input_available": after.localInputAvailable,
            "releases": observed,
        ]
    }

    /// One real CGEvent through the shipped tap callback, on the main thread,
    /// which is where the installed tap delivers them.
    private static func feed(native: RM2ControlNative, to point: Point) {
        guard let source = CGEventSource(stateID: .hidSystemState),
              let event = CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                                  mouseCursorPosition: CGPoint(x: Double(point.x),
                                                               y: Double(point.y)),
                                  mouseButton: .left) else { return }
        _ = native.handleTapEvent(proxy: nil, type: .mouseMoved, event: event)
    }

    /// Run the main run loop so the main-queue capture timer can fire, exactly
    /// as NSApplication.run would.
    private static func pump(seconds: Double) {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.02))
        }
    }
}
