import AppKit
import CoreGraphics
import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// `rm2-control run` — the production helper.  It installs the real suppressing
// event tap, keeps an independent watchdog, and returns control on every
// failure path the core knows about.
//
// Nothing in the acceptance suite installs a global tap or grants a
// permission, so this command is exercised by the hardware smoke checklist in
// docs/RM2_INPUT.md and not by an automated case.  The capture decisions it
// makes are the ones the cases drive through handleTapEvent.
// --------------------------------------------------------------------------

/// The activated surface capture needs, as a seam.
///
/// Both calls record the context they were *entered* on before any thread hop,
/// because that is the thing under test: `scheduler-probe` asserts that the
/// production arrangement delivers capture start on the main thread rather than
/// that a marshal inside the surface papered over a background caller.
protocol CaptureSurfacing: AnyObject {
    func activate()
    func deactivate()
}

/// CGAssociateMouseAndMouseCursorPosition is documented for a foreground
/// application, so the helper brings up a real activated surface before taking
/// the pointer away and gives the focus back when it returns it.  It is one
/// off-screen-sized transparent window, never anything the user sees.
///
/// NSWindow is main-thread only (https://developer.apple.com/documentation/AppKit/NSWindow),
/// so every AppKit call here runs on the main thread.  Capture start waits for
/// it; teardown does not, because the main thread may be exactly what stalled
/// and an emergency restoration that waited for it would never happen.
final class CaptureSurface: CaptureSurfacing {
    private var window: NSWindow?
    private var previousApp: NSRunningApplication?
    private let recorder: BoundaryRecorder?

    init(recorder: BoundaryRecorder? = nil) { self.recorder = recorder }

    func activate() {
        recorder?.record(call: "surface.activate",
                         value: ["main": Thread.isMainThread], by: "owner")
        MainThread.sync { self.activateOnMain() }
    }

    func deactivate() {
        recorder?.record(call: "surface.deactivate",
                         value: ["main": Thread.isMainThread], by: "owner")
        MainThread.async { self.deactivateOnMain() }
    }

    private func activateOnMain() {
        previousApp = NSWorkspace.shared.frontmostApplication
        if window == nil {
            let w = NSWindow(contentRect: NSRect(x: -10, y: -10, width: 1, height: 1),
                             styleMask: [.borderless], backing: .buffered, defer: false)
            w.level = .screenSaver
            w.isOpaque = false
            w.backgroundColor = .clear
            w.ignoresMouseEvents = false
            w.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
            window = w
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    private func deactivateOnMain() {
        window?.orderOut(nil)
        // Put the focus back where the user left it.
        previousApp?.activate(options: [])
        previousApp = nil
    }
}

final class ForegroundCursor: CursorBoundary {
    private let inner: CursorBoundary
    private let surface: CaptureSurfacing

    init(inner: CursorBoundary, surface: CaptureSurfacing) {
        self.inner = inner; self.surface = surface
    }

    var visible: Bool { inner.visible }
    var associated: Bool { inner.associated }
    var location: Point { inner.location }

    func captureCursor() throws {
        surface.activate()
        do {
            try inner.captureCursor()
        } catch {
            surface.deactivate()
            throw error
        }
    }

    func restoreCursor(to point: Point?) {
        // The cursor first and without waiting for anything: this is the call
        // the user's laptop depends on, and it is pure CoreGraphics, safe from
        // any thread.  The window teardown follows on the main thread.
        inner.restoreCursor(to: point)
        surface.deactivate()
    }
}

enum RunCommand {

    static func run(configPath: String?, edgeOverride: String?, verbose: Bool) -> Int32 {
        guard let configPath else {
            err("rm2-control run: --config <path> is required")
            return 2
        }
        var config: HelperConfig
        do { config = try HelperConfig.load(path: configPath) } catch {
            err("rm2-control run: \(error)")
            return 2
        }
        if let e = edgeOverride, let edge = Edge(rawValue: e) { config.edge = edge }

        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)

        let displays = SystemDisplays.current()
        guard !displays.isEmpty else {
            err("rm2-control run: no displays were found")
            return 3
        }
        let clock = SystemClock()
        let permissions = SystemPermissions(prompt: false)
        let boundary = BoundaryLog(path: ProcessInfo.processInfo.environment["RM2_CONTROL_BOUNDARY_LOG"])
        let surface = CaptureSurface(recorder: boundary)
        let cursor = ForegroundCursor(inner: SystemCursor(), surface: surface)
        let guardStore = FileCaptureGuard(
            stateDir: config.stateDir,
            boundaryLogPath: ProcessInfo.processInfo.environment["RM2_CONTROL_BOUNDARY_LOG"],
            spawnGuardian: ProcessInfo.processInfo.environment["RM2_CONTROL_DISABLE_GUARDIAN"] != "1",
            detail: ["edge": config.edge.rawValue], recorder: boundary)

        let client: RelayHTTPS
        do {
            client = try RelayHTTPS(endpoint: config.relay)
        } catch {
            err("rm2-control run: \(error)")
            return 3
        }
        let transport = LiveRelayTransport(client: client, token: config.token,
                                           deadlineMs: config.leaseDeadlineMs,
                                           queueLimit: config.queueLimit)

        let capture = CaptureAssembly.config(from: config, displays: displays)

        var adapter: RM2ControlNative?
        let tap = SystemTap(adapter: { adapter })
        let core = CaptureCore(config: capture, clock: clock, permissions: permissions, tap: tap,
                               cursor: cursor, transport: transport, guardStore: guardStore,
                               context: MainThreadCaptureContext())
        let native = RM2ControlNative(core: core, tap: tap)
        adapter = native

        // The preflight.  A missing grant fails here, loudly, and leaves
        // laptop input exactly as it was.
        let setup = core.setUp()
        if let error = setup.error {
            err("rm2-control run: \(error)")
            if let detail = tap.failure, detail != error { err("rm2-control run: \(detail)") }
            return 4
        }
        guard native.tapInstalled else {
            err("rm2-control run: \(tap.failure ?? Messages.tapCreateFailed)")
            return 4
        }

        transport.startStatusPolling()

        CaptureTimers.shared.install(core: core) { reason in
            err("rm2-control: released control — \(reason)")
        }

        installSystemObservers(core: core)
        installSignalHandlers(core: core, transport: transport)

        if verbose {
            err("rm2-control: ready — \(config.edge.rawValue) edge of "
                + "\(config.display.map(String.init) ?? "the main display") is the portal, "
                + "\(config.escape.spelling) returns control, relay \(config.relay.url)")
        }
        app.run()
        return 0
    }

    /// Sleep, session lock, display changes and the app being asked to quit all
    /// end a capture; none of them can wait for another mouse event.
    private static func installSystemObservers(core: CaptureCore) {
        let wsCenter = NSWorkspace.shared.notificationCenter
        let map: [(NSNotification.Name, String)] = [
            (NSWorkspace.willSleepNotification, "sleep"),
            (NSWorkspace.sessionDidResignActiveNotification, "lock"),
            (NSWorkspace.screensDidSleepNotification, "sleep"),
            (NSWorkspace.willPowerOffNotification, "quit"),
        ]
        for (name, signalName) in map {
            wsCenter.addObserver(forName: name, object: nil, queue: nil) { _ in
                let out = core.systemSignal(signalName)
                if let r = out.release { err("rm2-control: released control — \(r.reason)") }
            }
        }
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil, queue: nil) { _ in
                let out = core.systemSignal("monitor_removed")
                if let r = out.release { err("rm2-control: released control — \(r.reason)") }
            }
    }

    private static var signalSources: [DispatchSourceSignal] = []

    private static func installSignalHandlers(core: CaptureCore, transport: LiveRelayTransport) {
        let queue = DispatchQueue(label: "com.matrix.rm2control.signals")
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            src.setEventHandler {
                core.shutdown(reason: "the helper is quitting: terminated normally")
                transport.stop()
                exit(0)
            }
            src.resume()
            signalSources.append(src)
        }
    }

    static func err(_ s: String) {
        FileHandle.standardError.write(Data((s + "\n").utf8))
    }
}

private func err(_ s: String) { RunCommand.err(s) }


// --------------------------------------------------------------------------
// One place where a CaptureConfig is built from the installed configuration,
// shared by `run` and by `probe`'s live-relay mode so the two cannot drift.
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// The production timer arrangement, in one place because *which queue* each of
// these runs on is load-bearing and `scheduler-probe` has to exercise the same
// arrangement rather than a copy of it.
//
//   capture tick  -> the main queue.  It is the capture loop: the event tap's
//                    run-loop source is installed on the main run loop, so the
//                    tap callback arrives here too.  It polls the acquisition
//                    and therefore starts capture, which builds and activates
//                    the capture window - main-thread-only AppKit - and it is
//                    the only work allowed to refresh the liveness counter.
//   watchdog      -> its own serial queue, which the capture loop cannot
//                    block, and which never beats.  This is the only thing
//                    that can end a capture whose loop has stopped running.
//
// Putting the tick on the watchdog queue (as an earlier revision did) breaks
// both halves at once: AppKit runs off-main, and the tick keeps beating from a
// queue that is still healthy, so a dead capture loop looks alive forever.
// --------------------------------------------------------------------------

final class CaptureTimers {
    static let shared = CaptureTimers()

    static let captureIntervalMs = 200
    static let watchdogIntervalMs = 250

    let watchdogQueue = DispatchQueue(label: "com.matrix.rm2control.watchdog")
    private var sources: [DispatchSourceTimer] = []

    /// How many times each timer has fired, and the context each fired on, so a
    /// diagnostic can show the arrangement rather than assert it on faith.
    private let lock = NSLock()
    private var captureContexts: [String] = []
    private var watchdogContexts: [String] = []

    func contexts() -> (capture: [String], watchdog: [String]) {
        lock.lock(); defer { lock.unlock() }
        return (captureContexts, watchdogContexts)
    }

    private func note(capture: Bool, _ name: String) {
        lock.lock()
        if capture { if captureContexts.count < 64 { captureContexts.append(name) } }
        else if watchdogContexts.count < 64 { watchdogContexts.append(name) }
        lock.unlock()
    }

    func install(core: CaptureCore, onRelease: @escaping (String) -> Void) {
        let capture = DispatchSource.makeTimerSource(queue: .main)
        capture.schedule(deadline: .now() + .milliseconds(CaptureTimers.captureIntervalMs),
                         repeating: .milliseconds(CaptureTimers.captureIntervalMs))
        capture.setEventHandler { [weak self] in
            self?.note(capture: true, Thread.isMainThread ? "main" : "background")
            let out = core.tick()
            if let r = out.release { onRelease(r.reason) }
        }
        capture.resume()

        let watchdog = DispatchSource.makeTimerSource(queue: watchdogQueue)
        watchdog.schedule(deadline: .now() + .milliseconds(CaptureTimers.watchdogIntervalMs),
                          repeating: .milliseconds(CaptureTimers.watchdogIntervalMs))
        watchdog.setEventHandler { [weak self] in
            self?.note(capture: false, Thread.isMainThread ? "main" : "watchdog")
            let out = core.watchdogCheck()
            if let r = out.release { onRelease(r.reason) }
        }
        watchdog.resume()

        sources = [capture, watchdog]
    }

    func stop() {
        for s in sources { s.cancel() }
        sources = []
    }
}

enum CaptureAssembly {

    /// The geometry a helper starts with, before it has a lease.
    ///
    /// It is a placeholder and nothing more. The helper cannot know how big the
    /// app it will be given is - the sessions app is usually held sideways, so
    /// it is 1872x1404 while Messages and Web are 1404x1872 - so this value is
    /// never used to place the pointer: POST /input/lease returns the leased
    /// application's own geometry and CaptureCore adopts it before the first
    /// move. A lease that arrives without it is refused rather than guessed.
    static let placeholderTablet = TabletGeometry(w: 1404, h: 1872, orientation: "unknown")

    static func config(from config: HelperConfig, displays: [DisplayInfo]) -> CaptureConfig {
        CaptureConfig(
            displays: displays, displayId: config.display, edge: config.edge,
            tablet: placeholderTablet,
            escape: config.escape, leaseDeadlineMs: config.leaseDeadlineMs,
            queueLimit: config.queueLimit, deviceTokenId: config.deviceTokenId,
            helperId: "rm2-control@" + (Host.current().localizedName ?? "laptop"))
    }
}
