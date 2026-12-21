import Foundation

// --------------------------------------------------------------------------
// The capture state machine.  This is the whole decision: whether an event is
// swallowed or passed through, what goes on the wire, when control is taken
// and — more importantly — every way it is given back.  It never touches
// Quartz, the network or the filesystem directly: all of that is behind the
// Boundary protocols, which is why the same object runs under `probe` with the
// OS answers injected and in production with them real.
// --------------------------------------------------------------------------

public struct Outcome {
    public var disposition: Disposition = .none
    public var sent: [WireEvent] = []
    public var localSink: [[String: Any]] = []
    public var error: String?
    public var release: (reason: String, atMs: Int)?
    /// Transport operations during this step that blocked on a response.  The
    /// capture path must never block, so this stays 0 — including on the
    /// escape path, which must work with the relay dead.
    public var blockingCalls: Int = 0
    public var note: String?

    public init() {}
}

public struct CoreSnapshot {
    public var state: CaptureState
    public var pointer: Point?
    public var lease: String?
    public var generation: Int
    /// Keys and buttons the helper is holding on the tablet's behalf.  A key
    /// the laptop owns is not in here: that one belongs to the frontmost
    /// application and the OS, not to the capture.
    public var heldKeys: [Int]
    public var heldButtons: [String]
    public var heldLocalKeys: [Int]
    public var heldLocalButtons: [String]
    public var localShortcutsExecuted: [String]
    public var duplicateClicks: Int
    public var ownershipLeaks: Int
    public var replayedEvents: Int
    public var rejectedReplays: Int
    public var watchdogFired: Bool
    public var lastReason: String
    public var fatalError: String
    public var localInputAvailable: Bool
    public var queueLimit: Int
    public var ready: Bool
    /// Ticks that reached the core from somewhere other than the capture loop
    /// and so did not count as liveness.
    public var beatsRefused: Int
    /// Times the watchdog had to restore the cursor without the core lock.
    public var rescuedWithoutLock: Int
    /// The context name the core last saw a capture-loop beat from.
    public var captureContext: String
}

public final class CaptureCore {
    // Boundaries
    private let config: CaptureConfig
    private let clock: MonotonicClock
    private let permissions: PermissionBoundary
    private let tap: TapBoundary
    private let cursor: CursorBoundary
    private let transport: RelayTransport
    private let guardStore: CaptureGuardStore?
    private let context: CaptureContextBoundary

    /// The little bit of state the emergency path needs, behind its own lock.
    ///
    /// The watchdog cannot take the core lock to decide whether to act: a
    /// capture loop that stalled *inside* the core is holding that lock, and a
    /// rescue that waited for it would be exactly as stuck as the loop it is
    /// supposed to rescue.  So liveness, whether a capture is up and where the
    /// laptop cursor belongs are mirrored here and read without it.
    final class EmergencyState {
        private let lock = NSLock()
        private var capturing = false
        private var beatMs = 0
        private var point: Point?
        private var firedReason: String?

        func set(capturing: Bool, returnPoint: Point?) {
            lock.lock(); self.capturing = capturing
            if let returnPoint { self.point = returnPoint }
            lock.unlock()
        }
        func beat(_ ms: Int) { lock.lock(); beatMs = ms; lock.unlock() }
        func returnPoint(_ p: Point?) { lock.lock(); point = p; lock.unlock() }
        var snapshot: (capturing: Bool, beatMs: Int, point: Point?) {
            lock.lock(); defer { lock.unlock() }
            return (capturing, beatMs, point)
        }
        private var fires = 0
        private var withoutLock = 0
        private var unfinished: String?

        /// Recorded here rather than in the core's own fields so the path that
        /// could not take the core lock still has somewhere safe to write.
        func fired(_ reason: String, tookLock: Bool) {
            lock.lock()
            firedReason = reason
            fires += 1
            if !tookLock {
                withoutLock += 1
                // The cursor and the tap are already back, but the state
                // machine still thinks it is capturing.  Whoever holds the
                // lock next finishes the job.
                unfinished = reason
            }
            lock.unlock()
        }

        func takeUnfinished() -> String? {
            lock.lock(); defer { lock.unlock() }
            let r = unfinished
            unfinished = nil
            return r
        }
        var counts: (fires: Int, withoutLock: Int) {
            lock.lock(); defer { lock.unlock() }
            return (fires, withoutLock)
        }
    }

    let emergency = EmergencyState()

    // Guarded state.  Every ordinary entry point takes this lock.  The
    // watchdog deliberately does not: it decides from the mirror above and
    // restores the cursor and the tap before it so much as attempts the lock,
    // because a capture loop that stalled *inside* the core is holding it.
    private let lock = NSRecursiveLock()

    private var state: CaptureState = .local
    private var ready = false
    private var fatal = ""
    private var lastReason = ""

    private var armed = true
    private var returnPoint: Point?
    private var pendingEntry: Point?
    /// The crossing that started the current acquisition: kept so the entry
    /// point can be recomputed once the lease says how big the app is.
    private var crossing: (point: Point, frame: Frame)?
    /// The geometry capture is actually using. While local it is the
    /// configured placeholder; from the moment a lease is granted it is the
    /// leased application's own canvas, and nothing else may reach the entry
    /// point, the clamp or the paired-edge test.
    private var activeTablet: TabletGeometry
    private var pendingLease: LeaseGrant?
    private var acquireStartedMs: Int?

    private var lease: String?
    private var generation = 0
    private var pointer: Point?
    private var seq = 0

    private var outbox: [WireEvent] = []
    private var failure: (reason: String, atMs: Int)?
    private var lastReadinessMs = 0
    private var lastBeatMs = 0

    private var localMods: Set<Modifier> = []
    private var heldKeys: [Int: Bool] = [:]
    private var keyOwner: [Int: Disposition] = [:]
    private var heldButtons: [String: Bool] = [:]
    private var buttonOwner: [String: Disposition] = [:]
    /// Keys the helper itself swallowed (the escape hotkey, and anything held
    /// when control returned): their key-up must not leak to either side.
    private var helperOwnedKeys: Set<Int> = []
    private var remoteOwnedButtons: Set<String> = []

    private var localShortcuts: [String] = []
    private var duplicateClicks = 0
    private var ownershipLeaks = 0
    private var replayedEvents = 0
    private var rejectedReplays = 0
    /// Beats that arrived from somewhere other than the capture loop and were
    /// therefore not counted as liveness.  A production arrangement that put
    /// the capture tick on the wrong queue would make this grow.
    private var beatsRefused = 0
    private var lastBeatContext = ""

    public init(config: CaptureConfig, clock: MonotonicClock, permissions: PermissionBoundary,
                tap: TapBoundary, cursor: CursorBoundary, transport: RelayTransport,
                guardStore: CaptureGuardStore? = nil,
                context: CaptureContextBoundary) {
        self.config = config
        self.activeTablet = config.tablet   // a placeholder until a lease says otherwise
        self.clock = clock
        self.permissions = permissions
        self.tap = tap
        self.cursor = cursor
        self.transport = transport
        self.guardStore = guardStore
        self.context = context
        self.lastReadinessMs = clock.nowMs
        self.lastBeatMs = clock.nowMs
        self.emergency.beat(clock.nowMs)
    }

    private var now: Int { clock.nowMs }

    /// The capture loop is alive.  The watchdog watches this and nothing else,
    /// so it can rescue a capture loop that has stopped running - which is only
    /// true if the beat comes from the capture loop.  Work that reaches the
    /// core from a maintenance queue is deliberately not a beat: otherwise a
    /// 200ms timer on a healthy background queue keeps a dead capture loop
    /// looking alive for as long as the process runs, and the watchdog never
    /// fires at all.
    private func beat() {
        guard context.isCaptureLoop else {
            beatsRefused += 1
            return
        }
        lastBeatContext = context.contextName
        lastBeatMs = now
        emergency.beat(lastBeatMs)
    }

    /// Finish a rescue the watchdog had to perform without the core lock.
    ///
    /// It already put the cursor and the tap back - that is what the laptop
    /// depends on - but it could not touch the state machine, which would
    /// otherwise go on believing it was capturing.  The first locked call after
    /// the stalled holder lets go converges it, so the two accounts cannot
    /// disagree for longer than one tick.
    private func finishRescue(_ o: inout Outcome) {
        guard let reason = emergency.takeUnfinished() else { return }
        release(reason, &o)
    }

    public func snapshot() -> CoreSnapshot {
        lock.lock(); defer { lock.unlock() }
        return CoreSnapshot(
            state: state, pointer: pointer, lease: lease, generation: generation,
            heldKeys: heldKeys.keys.filter { heldKeys[$0] == true
                && keyOwner[$0] == .consumed }.sorted(),
            heldButtons: heldButtons.keys.filter { heldButtons[$0] == true
                && buttonOwner[$0] == .consumed }.sorted(),
            heldLocalKeys: heldKeys.keys.filter { heldKeys[$0] == true
                && keyOwner[$0] != .consumed }.sorted(),
            heldLocalButtons: heldButtons.keys.filter { heldButtons[$0] == true
                && buttonOwner[$0] != .consumed }.sorted(),
            localShortcutsExecuted: localShortcuts, duplicateClicks: duplicateClicks,
            ownershipLeaks: ownershipLeaks, replayedEvents: replayedEvents,
            rejectedReplays: rejectedReplays, watchdogFired: emergency.counts.fires > 0,
            lastReason: lastReason, fatalError: fatal,
            localInputAvailable: state != .remote && cursor.visible && cursor.associated,
            queueLimit: config.queueLimit, ready: ready,
            beatsRefused: beatsRefused, rescuedWithoutLock: emergency.counts.withoutLock,
            captureContext: lastBeatContext)
    }

    // ----------------------------------------------------------------------
    // Setup: the permission preflight and the event tap.  Nothing is captured
    // and no state is entered here; a failure leaves laptop input exactly as
    // it was and says what to grant.
    // ----------------------------------------------------------------------

    public func setUp() -> Outcome {
        lock.lock(); defer { lock.unlock() }
        beat()
        var o = Outcome()
        ready = false
        guard permissions.accessibilityTrusted() else {
            fail(Messages.accessibilityDenied, &o); return o
        }
        guard permissions.inputMonitoringAvailable() else {
            fail(Messages.inputMonitoringDenied, &o); return o
        }
        guard case .created = tap.createTap() else {
            fail(Messages.tapCreateFailed, &o); return o
        }
        guard tap.enableTap() else {
            tap.releaseTap()
            fail(Messages.tapNotEnabled, &o); return o
        }
        ready = true
        return o
    }

    private func fail(_ message: String, _ o: inout Outcome) {
        fatal = message
        lastReason = message
        o.error = message
    }

    // ----------------------------------------------------------------------
    // The one entry the native tap callback uses for every input event.
    // ----------------------------------------------------------------------

    public func handle(_ ev: TapEvent) -> Outcome {
        lock.lock(); defer { lock.unlock() }
        beat()
        var o = Outcome()
        let before = transport.blockingCalls
        defer { o.blockingCalls = transport.blockingCalls - before }
        finishRescue(&o)

        // Deadlines are checked on every event as well as on the clock, but a
        // release must never depend on an event arriving: see tick().
        checkDeadlines(&o)

        switch ev.kind {
        case .tapDisabled(let why):
            releaseIfRemote("the event tap was disabled by the system (\(why))", &o)
        case .move(let absolute, let dx, let dy):
            handleMove(ev, absolute: absolute, dx: dx, dy: dy, &o)
        case .button(let name, let down):
            handleButton(ev, name: name, down: down, &o)
        case .wheel(let dy):
            handleWheel(ev, dy: dy, &o)
        case .flags(let mods):
            localMods = mods
            if state == .remote { o.disposition = .consumed } else { passToLaptop(ev, &o) }
        case .key(let code, let chars, let isRepeat, let down):
            handleKey(ev, code: code, chars: chars, isRepeat: isRepeat, down: down, &o)
        }
        flush(&o)
        return o
    }

    private func passToLaptop(_ ev: TapEvent, _ o: inout Outcome) {
        o.disposition = .passed
        o.localSink.append(ev.sinkRecord)
    }

    // ---- pointer ----

    private func handleMove(_ ev: TapEvent, absolute: Point?, dx: Int, dy: Int,
                            _ o: inout Outcome) {
        if state == .remote {
            o.disposition = .consumed
            guard let p = pointer else { return }
            let target = Point(p.x + dx, p.y + dy)
            if Geometry.leftThroughPairedEdge(config.edge, point: target, tablet: activeTablet) {
                release("the pointer left the tablet back across the \(config.edge.rawValue) "
                        + "edge it entered on", &o)
                return
            }
            pointer = Geometry.clampToTablet(target, activeTablet)
            enqueue(.move(seq: nextSeq(), lease: lease ?? "", generation: generation,
                          to: pointer!))
            return
        }
        passToLaptop(ev, &o)
        guard state == .local, let display = config.portalDisplay else { return }
        let here = absolute ?? cursor.location
        if Geometry.inInterior(config.edge, frame: display.frame, point: here,
                               inset: config.rearmInsetPx) {
            armed = true
        }
        guard armed, Geometry.crossed(config.edge, frame: display.frame, point: here,
                                             dx: dx, dy: dy) else { return }
        attemptAcquire(at: here, display: display, &o)
    }

    private func attemptAcquire(at point: Point, display: DisplayInfo, _ o: inout Outcome) {
        // One crossing is one attempt: the portal has to be rearmed from the
        // interior before it can try again.
        armed = false
        guard Geometry.edgeIsExposed(config.edge, of: display, among: config.displays) else {
            lastReason = Messages.edgeNotExposed
            return
        }
        guard ready else {
            if !fatal.isEmpty { o.error = fatal }
            return
        }
        guard heldKeys.values.allSatisfy({ !$0 }), heldButtons.values.allSatisfy({ !$0 }),
              localMods.isEmpty else {
            lastReason = Messages.keysMustBeUp
            return
        }
        // Read live, at the moment of the crossing: a grant can be taken away
        // and secure input can be switched on long after setUp ran.
        if let why = systemStateFailure() {
            lastReason = why
            o.error = why
            return
        }
        returnPoint = Geometry.returnPoint(config.edge, frame: display.frame, point: point)
        emergency.returnPoint(returnPoint)
        // Where the pointer crossed, kept so the entry point can be worked out
        // again once the lease says how big the leased application is. The
        // value computed here is provisional and is never the one used.
        crossing = (point: point, frame: display.frame)
        pendingEntry = Geometry.entryPoint(config.edge, frame: display.frame, point: point,
                                           tablet: activeTablet)
        state = .acquiring
        acquireStartedMs = now
        pendingLease = nil
        transport.requestLease(deviceTokenId: config.deviceTokenId, helper: config.helperId)
    }

    /// Collect the answer to a lease request and, once a live tablet has
    /// applied it, begin capture.  Capture never starts on the request alone.
    private func pollAcquire(_ o: inout Outcome) {
        guard state == .acquiring else { return }
        if pendingLease == nil, let result = transport.acquireResult() {
            switch result {
            case .granted(let g):
                pendingLease = g
            case .refused(let why), .unreachable(let why):
                abortAcquire(why, &o)
                return
            }
        }
        guard let g = pendingLease, transport.acknowledged(lease: g.lease) else { return }
        enterRemote(grant: g, &o)
    }

    private func abortAcquire(_ why: String, _ o: inout Outcome) {
        if let g = pendingLease { transport.sendRelease(lease: g.lease, reason: why) }
        pendingLease = nil
        pendingEntry = nil
        crossing = nil
        activeTablet = config.tablet
        acquireStartedMs = nil
        state = .local
        lastReason = why
        o.error = why
    }

    private func enterRemote(grant: LeaseGrant, _ o: inout Outcome) {
        // The lease names the application that will receive this input, so its
        // canvas replaces the configured placeholder before anything is
        // measured against it. The entry point is worked out again from the
        // crossing that was saved when the pointer left the display, so the
        // first move is inside the leased geometry rather than inside whatever
        // the helper assumed - this happens before the cursor is taken and
        // before any event is enqueued.
        if let leased = grant.geometry {
            activeTablet = leased
            if let c = crossing {
                pendingEntry = Geometry.entryPoint(config.edge, frame: c.frame, point: c.point,
                                                   tablet: leased)
            }
        }
        guard let entry = pendingEntry else { return }
        // The guard is armed before the cursor is taken away, so even an
        // instant death between the two leaves a note behind for the guardian.
        _ = guardStore?.arm(ownerPid: ProcessInfo.processInfo.processIdentifier,
                            expiresAtMs: wallMs() + config.leaseDeadlineMs * 4)
        do {
            try cursor.captureCursor()
        } catch {
            guardStore?.disarm()
            cursor.restoreCursor(to: returnPoint)
            state = .local
            pendingLease = nil
            pendingEntry = nil
            crossing = nil
            activeTablet = config.tablet
            ready = false
            transport.sendRelease(lease: grant.lease, reason: "cursor capture failed")
            fail(Messages.cursorSetupFailed("\(error)"), &o)
            return
        }
        state = .remote
        // The emergency path can now act on its own: it knows a capture is up
        // and where the laptop cursor has to go back to, without the core lock.
        emergency.set(capturing: true, returnPoint: returnPoint)
        lease = grant.lease
        generation = grant.generation
        // The relay numbers every lease from 1: a new lease restarts the count.
        seq = 0
        pointer = entry
        pendingLease = nil
        pendingEntry = nil
        acquireStartedMs = nil
        failure = nil
        lastReadinessMs = now
        lastReason = "capture began on lease \(grant.lease) generation \(grant.generation)"
        enqueue(.move(seq: nextSeq(), lease: grant.lease, generation: grant.generation, to: entry))
    }

    // ---- buttons, wheel, keys ----

    private func handleButton(_ ev: TapEvent, name: String, down: Bool, _ o: inout Outcome) {
        if down {
            if state == .remote {
                heldButtons[name] = true
                buttonOwner[name] = .consumed
                o.disposition = .consumed
                enqueue(.button(seq: nextSeq(), lease: lease ?? "", generation: generation,
                                name: name, down: true))
            } else {
                if heldButtons[name] == true { duplicateClicks += 1 }
                heldButtons[name] = true
                buttonOwner[name] = .passed
                passToLaptop(ev, &o)
            }
            return
        }
        let owner = buttonOwner[name]
        buttonOwner[name] = nil
        heldButtons[name] = nil
        if remoteOwnedButtons.remove(name) != nil {
            // Pressed while remote, released after control came back: the
            // tablet already synthesised its release, and the laptop must not
            // see a button-up for a press it never saw.
            o.disposition = .consumed
            return
        }
        switch owner {
        case .consumed:
            o.disposition = .consumed
            if state == .remote {
                enqueue(.button(seq: nextSeq(), lease: lease ?? "", generation: generation,
                                name: name, down: false))
            }
        case .passed:
            passToLaptop(ev, &o)
        default:
            if state == .remote {
                o.disposition = .consumed
            } else {
                passToLaptop(ev, &o)
                ownershipLeaks += 1
            }
        }
    }

    private func handleWheel(_ ev: TapEvent, dy: Int, _ o: inout Outcome) {
        if state == .remote {
            o.disposition = .consumed
            enqueue(.wheel(seq: nextSeq(), lease: lease ?? "", generation: generation, dy: dy))
        } else {
            passToLaptop(ev, &o)
        }
    }

    private func handleKey(_ ev: TapEvent, code: Int, chars: String, isRepeat: Bool,
                           down: Bool, _ o: inout Outcome) {
        // The escape hotkey is matched and acted on here, inside the event, so
        // returning control never waits for the relay or the tablet.
        if down, config.escape.matches(keyCode: code, mods: ev.mods) {
            o.disposition = .consumed
            helperOwnedKeys.insert(code)
            if state == .remote {
                release("escape", &o)
            } else if state == .acquiring {
                abortAcquire("escape: the acquire was cancelled before capture began", &o)
            }
            return
        }

        if down {
            let owner = keyOwner[code] ?? (state == .remote ? Disposition.consumed : .passed)
            keyOwner[code] = owner
            heldKeys[code] = true
            if owner == .consumed {
                o.disposition = .consumed
                guard state == .remote else { return }
                forwardKey(code: code, chars: chars, mods: ev.mods)
                return
            }
            passToLaptop(ev, &o)
            if !isRepeat, let shortcut = shortcutName(code: code, chars: chars, mods: ev.mods) {
                localShortcuts.append(shortcut)
            }
            return
        }

        // Key up: it follows its own key-down, whichever side that went to.
        let owner = keyOwner[code]
        keyOwner[code] = nil
        heldKeys[code] = nil
        if helperOwnedKeys.remove(code) != nil {
            o.disposition = .consumed
            return
        }
        switch owner {
        case .consumed:
            // A key-up inserts nothing; it only has to not leak.
            o.disposition = .consumed
        case .passed:
            passToLaptop(ev, &o)
        default:
            if state == .remote {
                o.disposition = .consumed
            } else {
                passToLaptop(ev, &o)
                ownershipLeaks += 1
            }
        }
    }

    /// What a key press means to the tablet: committed text for an ordinary
    /// character, a named key for Return/Backspace/arrows, and nothing at all
    /// for a laptop shortcut — which must never arrive as a literal character.
    private func forwardKey(code: Int, chars: String, mods: Set<Modifier>) {
        let commanded = mods.contains(where: { $0.isCommandModifier })
        let special = KeyCodes.specialNames[code]
        let modList = mods.map(\.rawValue).sorted()
        if commanded {
            guard let special, KeyCodes.allowedWithCommand.contains(code) else { return }
            enqueue(.key(seq: nextSeq(), lease: lease ?? "", generation: generation,
                         key: special, mods: modList))
            return
        }
        if let special {
            enqueue(.key(seq: nextSeq(), lease: lease ?? "", generation: generation,
                         key: special, mods: modList))
            return
        }
        guard !chars.isEmpty else { return }
        enqueue(.text(seq: nextSeq(), lease: lease ?? "", generation: generation, text: chars))
    }

    private func shortcutName(code: Int, chars: String, mods: Set<Modifier>) -> String? {
        guard mods.contains(where: { $0.isCommandModifier }) else { return nil }
        let order: [Modifier] = [.cmd, .ctrl, .alt, .shift]
        let names = order.filter { mods.contains($0) }.map(\.rawValue)
        let key = KeyCodes.specialNames[code] ?? (chars.isEmpty ? "key\(code)" : chars.lowercased())
        return (names + [key]).joined(separator: "-")
    }

    // ----------------------------------------------------------------------
    // Relay stream signals.  In production these arrive on the helper's relay
    // connection; `probe` injects the same names.
    // ----------------------------------------------------------------------

    public func relaySignal(_ name: String) -> Outcome {
        lock.lock(); defer { lock.unlock() }
        beat()
        var o = Outcome()
        let before = transport.blockingCalls
        defer { o.blockingCalls = transport.blockingCalls - before }
        finishRescue(&o)
        switch name {
        case "ack":
            pollAcquire(&o)
        case "reconnect":
            failure = nil
            lastReadinessMs = now
            releaseIfRemote("the relay stream reconnected: this lease generation is gone", &o)
        case "replay_old_lease":
            // A reconnect must replay nothing.  Offering the old lease's queued
            // input again is rejected without any UI effect.
            rejectedReplays += 1
            o.note = "a stale lease's queued input was offered again and was rejected, not replayed"
        case "stream_closed":
            degrade("the relay input stream closed", &o)
        case "post_fail":
            degrade("the transport send to the relay failed", &o)
        case "transport_dead":
            degrade("the relay transport is dead", &o)
        case "heartbeat_stopped":
            degrade("the tablet heartbeat stopped: no application acknowledgement", &o)
        case "relay_restart":
            releaseIfRemote("the relay restarted: this lease generation no longer exists", &o)
        case "app_change":
            releaseIfRemote("the tablet application changed: the lease generation is invalid", &o)
        case "app_exit":
            releaseIfRemote("the tablet application exited: it is gone", &o)
        case "revoked":
            releaseIfRemote("the input capability was revoked: unauthorized", &o)
        case "touch_takeover":
            releaseIfRemote("local touch on the tablet took over the input", &o)
        default:
            o.note = "unknown relay signal \(name)"
        }
        checkDeadlines(&o)
        flush(&o)
        return o
    }

    public func systemSignal(_ name: String) -> Outcome {
        lock.lock(); defer { lock.unlock() }
        beat()
        var o = Outcome()
        let before = transport.blockingCalls
        defer { o.blockingCalls = transport.blockingCalls - before }
        finishRescue(&o)
        switch name {
        case "sleep":
            releaseIfRemote("the Mac is going to sleep: control returned to the laptop", &o)
        case "lock":
            releaseIfRemote("the login session was locked", &o)
        case "tap_disabled":
            releaseIfRemote("the event tap was disabled (tapDisabledByTimeout)", &o)
        case "permission_lost":
            ready = false
            releaseIfRemote("an input permission was lost (Accessibility or Input Monitoring "
                            + "was turned off): \(Messages.settings("Accessibility"))", &o)
        case "monitor_removed":
            releaseIfRemote("the configured display was removed: the portal edge no longer exists", &o)
        case "secure_input":
            releaseIfRemote("secure input is active: another process owns the keyboard", &o)
        case "quit":
            releaseIfRemote("the helper is quitting: terminated normally", &o)
        case "crash":
            releaseIfRemote("the helper process is being torn down: cleaning up after a crash "
                            + "so the cursor cannot be left hidden", &o)
        case "stall":
            o.note = "the capture executor was blocked; only the watchdog can end this capture"
        default:
            o.note = "unknown system signal \(name)"
        }
        flush(&o)
        return o
    }

    // ----------------------------------------------------------------------
    // The clock.  Everything time-based happens here or in the watchdog, so a
    // release never waits for another mouse or key event to arrive.
    // ----------------------------------------------------------------------

    public func tick() -> Outcome {
        lock.lock(); defer { lock.unlock() }
        beat()
        var o = Outcome()
        let before = transport.blockingCalls
        defer { o.blockingCalls = transport.blockingCalls - before }
        finishRescue(&o)
        pollSystemState(&o)
        pollAcquire(&o)
        if state == .remote, failure == nil {
            let r = transport.readiness()
            if r.ready {
                lastReadinessMs = now
            } else {
                failure = (r.reason, now)
            }
        }
        checkDeadlines(&o)
        flush(&o)
        return o
    }

    /// The OS states nothing notifies us about.
    ///
    /// Sleep, lock, display changes and the app quitting all arrive as
    /// notifications, so they are signals.  A grant being switched off and
    /// secure input being turned on are not: there is no notification for
    /// either, so the only way to find out is to look, and the only place that
    /// can look often enough is the capture loop's own tick.  Without this the
    /// handlers for those two reasons are unreachable in production - the
    /// capture simply stays up while the tap sees nothing.
    private func systemStateFailure() -> String? {
        if !permissions.accessibilityTrusted() { return Messages.permissionLost("Accessibility") }
        if !permissions.inputMonitoringAvailable() {
            return Messages.permissionLost("Input Monitoring")
        }
        if permissions.secureInputActive() { return Messages.secureInputActive }
        return nil
    }

    private func pollSystemState(_ o: inout Outcome) {
        // Only while a capture is up or being taken: polling three TCC answers
        // five times a second when the helper is idle buys nothing.
        guard state == .remote || state == .acquiring else { return }
        if !permissions.accessibilityTrusted() || !permissions.inputMonitoringAvailable() {
            ready = false
            let which = permissions.accessibilityTrusted() ? "Input Monitoring" : "Accessibility"
            releaseIfRemote("an input permission was lost: " + Messages.permissionLost(which), &o)
            return
        }
        if permissions.secureInputActive() {
            releaseIfRemote(Messages.secureInputTookOver, &o)
        }
    }

    private func degrade(_ reason: String, _ o: inout Outcome) {
        guard state == .remote || state == .acquiring else { return }
        if failure == nil { failure = (reason, now) }
        lastReason = reason
    }

    private func checkDeadlines(_ o: inout Outcome) {
        if state == .acquiring, let started = acquireStartedMs,
           now - started >= config.leaseDeadlineMs {
            abortAcquire(Messages.leaseDeadline(config.leaseDeadlineMs), &o)
            return
        }
        guard state == .remote else { return }
        if let f = failure, now - f.atMs >= config.leaseDeadlineMs {
            release(f.reason + " (released after \(now - f.atMs)ms, deadline "
                    + "\(config.leaseDeadlineMs)ms)", &o)
            return
        }
        if now - lastReadinessMs >= config.leaseDeadlineMs {
            release(Messages.heartbeatLost(now - lastReadinessMs), &o)
        }
        if outbox.count > config.queueLimit {
            release("the input queue overflowed (\(outbox.count) events, limit "
                    + "\(config.queueLimit)): control returned instead of dropping input", &o)
        }
    }

    // ----------------------------------------------------------------------
    // The watchdog: an independent path that can end a capture the executor is
    // no longer running.  It takes the same lock but is never called on the
    // executor, so a blocked executor cannot stop it.
    // ----------------------------------------------------------------------

    public func watchdogCheck() -> Outcome {
        var o = Outcome()
        guard !config.disableWatchdog else { return o }
        // Decided entirely from the mirror, so the decision cannot be blocked
        // by a stalled capture loop that is holding the core lock.
        let mirror = emergency.snapshot
        guard mirror.capturing else { return o }
        let stalledFor = now - mirror.beatMs
        guard stalledFor >= config.leaseDeadlineMs else { return o }
        let reason = "the capture loop stalled and stopped responding: the watchdog released "
            + "control after \(stalledFor)ms"

        // The cursor and the tap come back first, at the OS boundary, before
        // any lock is attempted.  These are the only two things the user's
        // laptop actually depends on, and both are safe to repeat.
        tap.disableTap()
        tap.releaseTap()
        cursor.restoreCursor(to: mirror.point)
        guardStore?.disarm()
        emergency.set(capturing: false, returnPoint: mirror.point)

        // Then the bookkeeping, if the lock can be had.  It is bounded: a
        // holder that never lets go must not turn the rescue into a second
        // stall, and the capture is over either way.
        let tookLock = lock.lock(before: Date().addingTimeInterval(0.25))
        emergency.fired(reason, tookLock: tookLock)
        guard tookLock else {
            o.release = (reason, now)
            o.note = "the core lock was held by the stalled capture loop, so the cursor and the "
                + "tap were restored without it"
            return o
        }
        defer { lock.unlock() }
        release(reason, &o)
        return o
    }

    // ----------------------------------------------------------------------
    // Release.  Every path out of Remote goes through here: the hotkey, the
    // edge, every failure, the watchdog and process teardown.
    // ----------------------------------------------------------------------

    private func releaseIfRemote(_ reason: String, _ o: inout Outcome) {
        if state == .remote {
            release(reason, &o)
        } else if state == .acquiring {
            abortAcquire(reason, &o)
        } else {
            lastReason = reason
        }
    }

    private func release(_ reason: String, _ o: inout Outcome) {
        guard state == .remote else { lastReason = reason; return }
        if let l = lease {
            // Fire and forget: this must work with the relay dead, so nothing
            // here waits for a response.
            let ev = WireEvent.release(seq: nextSeq(), lease: l, generation: generation,
                                       reason: reason)
            outbox.append(ev)
            flush(&o)
            transport.sendRelease(lease: l, reason: reason)
        }
        // Anything still held stops being either side's: the tablet synthesises
        // its own release, and the laptop must not see an up for a down it
        // never got.
        for (code, held) in heldKeys where held { helperOwnedKeys.insert(code) }
        for (name, held) in heldButtons where held { remoteOwnedButtons.insert(name) }
        heldKeys.removeAll()
        keyOwner.removeAll()
        heldButtons.removeAll()
        buttonOwner.removeAll()
        outbox.removeAll()
        pointer = nil
        lease = nil
        pendingLease = nil
        pendingEntry = nil
        crossing = nil
        activeTablet = config.tablet    // the placeholder again until the next lease
        acquireStartedMs = nil
        failure = nil
        armed = false
        state = .local
        emergency.set(capturing: false, returnPoint: returnPoint)
        guardStore?.disarm()
        cursor.restoreCursor(to: returnPoint)
        lastReason = reason
        o.release = (reason, now)
    }

    /// Used by the signal handlers and the crash-cleanup path: give control
    /// back without needing an Outcome.
    @discardableResult
    public func shutdown(reason: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        var o = Outcome()
        let wasRemote = state == .remote
        releaseIfRemote(reason, &o)
        tap.disableTap()
        tap.releaseTap()
        // Belt and braces: restoring an already-restored cursor is a no-op and
        // cannot fail, and leaving it hidden is unrecoverable for the user.
        cursor.restoreCursor(to: returnPoint)
        guardStore?.disarm()
        emergency.set(capturing: false, returnPoint: returnPoint)
        return wasRemote
    }

    // ---- outbox ----

    private func nextSeq() -> Int {
        seq += 1
        return seq
    }

    private func enqueue(_ ev: WireEvent) {
        // Latest-wins for motion, but only up to the next ordered barrier: a
        // click or a wheel notch must act on the position that preceded it, so
        // a move is only ever folded into another move.
        if ev.kind == "move", let last = outbox.last, last.kind == "move" {
            outbox[outbox.count - 1] = ev
            return
        }
        outbox.append(ev)
    }

    private func flush(_ o: inout Outcome) {
        guard !outbox.isEmpty, let l = lease ?? outbox.first?.lease else { return }
        let batch = WireBatch(lease: l, generation: generation, events: outbox)
        transport.send(batch: batch.json)
        o.sent.append(contentsOf: outbox)
        outbox.removeAll()
    }

    private func wallMs() -> Int { Int(Date().timeIntervalSince1970 * 1000) }
}
