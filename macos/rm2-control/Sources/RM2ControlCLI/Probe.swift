import CoreGraphics
import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// `rm2-control probe` — runs the shipped capture core and the shipped CGEvent
// tap callback against one scenario read from stdin, and prints what happened
// as JSON.
//
// The events are real CGEvents, built here and handed to
// RM2ControlNative.handleTapEvent: the same function the installed tap's
// callback calls and nothing else.  Whether an event was swallowed is read
// back from what that function returned, so the suppression the cases assert
// is the production decision.  No global event tap is installed and no TCC
// grant is needed.
// --------------------------------------------------------------------------

final class Box<T> {
    var value: T?
}

struct ProbeOptions {
    var hold = false
    var boundaryLog: String?
    var stateDir: String?
}

enum Probe {

    static func run(options: ProbeOptions) -> Int32 {
        let input = FileHandle.standardInput.readDataToEndOfFile()
        guard let scenario = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] else {
            FileHandle.standardError.write(Data("rm2-control probe: stdin is not a JSON scenario\n".utf8))
            return 2
        }
        let runner = ProbeRunner(scenario: scenario, options: options)
        runner.runSteps()
        if options.hold {
            // Never returns: it stays in Remote until it is stopped or killed.
            runner.holdUntilSignalled()
        }
        runner.finishAndPrint()
        return 0
    }
}

final class ProbeRunner {
    private let scenario: [String: Any]
    private let options: ProbeOptions

    private let clock = ScenarioClock()
    private let boundary: BoundaryLog
    private let permissions: ScenarioPermissions
    private let tap: ScenarioTap
    private let cursor: ScenarioCursor
    /// The scripted relay, present in every scenario except the live-relay
    /// mode below, where the production transport talks to a real relay.
    private let transport: ScenarioTransport?
    /// What CaptureCore is actually given: the scripted relay, or the shipped
    /// LiveRelayTransport over the shipped RelayHTTPS.
    private let relayTransport: RelayTransport
    private let liveRelay: Bool
    private let guardStore: CaptureGuardStore
    private let core: CaptureCore
    private let native: RM2ControlNative
    private let config: CaptureConfig

    /// The capture executor: the serial context the tap callback runs on in
    /// production.  The watchdog deliberately never runs here.
    private let executor = DispatchQueue(label: "com.matrix.rm2control.capture")
    private let watchdogQueue = DispatchQueue(label: "com.matrix.rm2control.watchdog")
    private let stallRelease = DispatchSemaphore(value: 0)
    private var executorBlocked = false
    private var executorFreed = false
    private var sawStall = false

    private let source = CGEventSource(stateID: .hidSystemState)
    private var currentMods: Set<Modifier> = []
    private var steps: [[String: Any]] = []
    private var sinkDisagreements = 0
    private var dispositionDisagreements = 0
    /// A deliberate fault, asked for by `inject.tap_return == "leak"`: after
    /// handleTapEvent has run and recorded its decision, the return this probe
    /// observed is replaced with the event itself.  Nothing in the helper
    /// changes - only what is reported - so a case that still sees every remote
    /// event suppressed with this on is reading the decision metadata and not
    /// the CGEvent the tap handed back to macOS.
    private let leakTapReturn: Bool

    init(scenario: [String: Any], options: ProbeOptions) {
        self.scenario = scenario
        self.options = options
        let cfg = scenario["config"] as? [String: Any] ?? [:]
        let perms = scenario["permissions"] as? [String: Any] ?? [:]
        let relay = scenario["relay"] as? [String: Any] ?? [:]
        let start = scenario["start"] as? [String: Any] ?? [:]
        let inject = scenario["inject"] as? [String: Any] ?? [:]
        leakTapReturn = (inject["tap_return"] as? String) == "leak"

        boundary = BoundaryLog(path: options.boundaryLog)
        permissions = ScenarioPermissions(accessibility: perms["accessibility"] as? Bool ?? true,
                                          inputMonitoring: perms["input_monitoring"] as? Bool ?? true,
                                          secureInput: perms["secure_input"] as? Bool ?? false,
                                          recorder: boundary)
        tap = ScenarioTap(create: perms["tap_create"] as? String ?? "ok",
                          enabled: perms["tap_enabled"] as? Bool ?? true,
                          recorder: boundary)
        let startPoint = ProbeRunner.point(start["pointer"]) ?? Point(0, 0)
        cursor = ScenarioCursor(start: startPoint,
                                failing: (perms["cursor"] as? String ?? "ok") != "ok",
                                recorder: boundary)
        // `relay.live` turns this into a production-path run: the lease and
        // the event batches go through the shipped LiveRelayTransport and
        // RelayHTTPS to a real relay over its real TLS, and only the OS
        // boundary above (TCC answers, tap, cursor, clock) stays injected. No
        // global tap is installed either way.
        let live = relay["live"] as? [String: Any]
        liveRelay = live != nil
        if let live {
            let endpoint = RelayEndpoint(
                url: live["url"] as? String ?? "",
                certPem: live["cert_pem"] as? String,
                serverName: live["server_name"] as? String,
                pinSha256: live["pin_sha256"] as? String)
            let token = live["token"] as? String ?? ""
            let deadline = cfg["lease_deadline_ms"] as? Int ?? 1500
            guard let client = try? RelayHTTPS(endpoint: endpoint, timeoutMs: 8000) else {
                FileHandle.standardError.write(Data(
                    "rm2-control probe: the live relay endpoint could not be prepared\n".utf8))
                exit(3)
            }
            transport = nil
            let liveTransport = LiveRelayTransport(client: client, token: token,
                                                   deadlineMs: deadline,
                                                   queueLimit: cfg["queue_limit"] as? Int ?? 128)
            // The same bounded status polling the production `run` starts: the
            // relay's view of the tablet is what tells the core a live tablet
            // has picked the lease up.
            liveTransport.startStatusPolling()
            relayTransport = liveTransport
        } else {
        transport = ScenarioTransport(clock: clock,
                                      acquire: relay["acquire"] as? String ?? "ok",
                                      ackDelayMs: relay["ack_delay_ms"] as? Int ?? 0,
                                      tablet: relay["tablet"] as? String ?? "present",
                                      transport: relay["transport"] as? String ?? "ok",
                                      // What the relay will report for the leased
                                      // application. A scenario that does not say
                                      // leases the geometry it was configured with.
                                      leased: ProbeRunner.geometry(
                                          relay["geometry"] as? [String: Any]
                                          ?? cfg["tablet"] as? [String: Any],
                                          orientation: relay["orientation"] as? String),
                                      recorder: boundary)
        relayTransport = transport!
        }
        config = ProbeRunner.parseConfig(cfg)
        if let dir = options.stateDir {
            // `probe --hold` is a real capture that a real observer can kill,
            // so it uses the production guard store and starts the production
            // guardian process.
            let noGuardian = ProcessInfo.processInfo.environment["RM2_CONTROL_DISABLE_GUARDIAN"] == "1"
            guardStore = FileCaptureGuard(stateDir: dir, boundaryLogPath: options.boundaryLog,
                                          spawnGuardian: !noGuardian,
                                          detail: ["edge": config.edge.rawValue],
                                          recorder: boundary)
        } else {
            guardStore = RecordingGuard(recorder: boundary)
        }
        // The probe's capture loop is its serial executor, tagged so the core
        // can tell a beat that really came from the capture loop from one that
        // did not.  The watchdog queue is deliberately not tagged: the whole
        // point of the stall case is that the watchdog's own work cannot keep
        // the liveness counter alive on the stalled loop's behalf.
        ScenarioCaptureContext.mark(executor)
        core = CaptureCore(config: config, clock: clock, permissions: permissions, tap: tap,
                           cursor: cursor, transport: relayTransport, guardStore: guardStore,
                           context: ScenarioCaptureContext())
        native = RM2ControlNative(core: core, tap: tap)
    }

    // ----------------------------------------------------------------------
    // scenario parsing
    // ----------------------------------------------------------------------

    static func point(_ any: Any?) -> Point? {
        guard let a = any as? [Any], a.count >= 2,
              let x = a[0] as? Int, let y = a[1] as? Int else { return nil }
        return Point(x, y)
    }

    /// One tablet geometry out of a scenario dictionary, so the configured
    /// placeholder and the leased geometry are read the same way.
    static func geometry(_ d: [String: Any]?, orientation: String? = nil) -> TabletGeometry {
        let t = d ?? [:]
        return TabletGeometry(w: t["w"] as? Int ?? 1404, h: t["h"] as? Int ?? 1872,
                              orientation: orientation
                                  ?? (t["orientation"] as? String ?? "portrait"))
    }

    static func parseConfig(_ cfg: [String: Any]) -> CaptureConfig {
        var displays: [DisplayInfo] = []
        for raw in cfg["displays"] as? [[String: Any]] ?? [] {
            guard let f = raw["frame"] as? [Int], f.count == 4 else { continue }
            displays.append(DisplayInfo(id: raw["id"] as? Int ?? displays.count + 1,
                                        main: raw["main"] as? Bool ?? false,
                                        frame: Frame(x: f[0], y: f[1], w: f[2], h: f[3])))
        }
        if displays.isEmpty {
            displays = [DisplayInfo(id: 1, main: true, frame: Frame(x: 0, y: 0, w: 1680, h: 1050))]
        }
        var displayId: Int?
        if let n = cfg["display"] as? Int { displayId = n }
        if let s = cfg["display"] as? String, s != "main", let n = Int(s) { displayId = n }
        let tablet = ProbeRunner.geometry(cfg["tablet"] as? [String: Any])
        let escape = Hotkey.parse(cfg["escape"] as? String ?? "ctrl-alt-escape")
            ?? Hotkey.defaultEscape
        return CaptureConfig(displays: displays, displayId: displayId,
                             edge: Edge(rawValue: cfg["edge"] as? String ?? "right") ?? .right,
                             tablet: tablet, escape: escape,
                             leaseDeadlineMs: cfg["lease_deadline_ms"] as? Int ?? 1500,
                             moveRateHz: cfg["move_rate_hz"] as? Int ?? 30,
                             rearmInsetPx: cfg["rearm_inset_px"] as? Int ?? 8,
                             queueLimit: cfg["queue_limit"] as? Int ?? 128,
                             disableWatchdog: cfg["disable_watchdog"] as? Bool ?? false,
                             deviceTokenId: cfg["device_token_id"] as? String ?? "probe-device",
                             helperId: cfg["helper"] as? String ?? "rm2-control-probe")
    }

    // ----------------------------------------------------------------------
    // the executor / watchdog split
    // ----------------------------------------------------------------------

    /// Run one piece of work on the capture executor.  nil means the executor
    /// did not answer: only the watchdog can help then.
    private func onExecutor(_ work: @escaping () -> Outcome) -> Outcome? {
        if executorBlocked && !executorFreed { return nil }
        let box = Box<Outcome>()
        let done = DispatchSemaphore(value: 0)
        executor.async { box.value = work(); done.signal() }
        if done.wait(timeout: .now() + .milliseconds(2000)) == .timedOut { return nil }
        return box.value
    }

    private func runWatchdog() -> Outcome {
        var out = Outcome()
        watchdogQueue.sync { out = core.watchdogCheck() }
        if out.release != nil, executorBlocked, !executorFreed {
            // The capture the stalled loop was holding is over; let the loop go
            // so the laptop's own input works again.
            executorFreed = true
            stallRelease.signal()
        }
        return out
    }

    // ----------------------------------------------------------------------
    // steps
    // ----------------------------------------------------------------------

    func runSteps() {
        for raw in scenario["steps"] as? [[String: Any]] ?? [] {
            steps.append(execute(raw))
        }
    }

    private func execute(_ step: [String: Any]) -> [String: Any] {
        let op = step["op"] as? String ?? "?"
        var record: [String: Any] = ["op": op]
        if let r = step["repeat"] as? Bool { record["repeat"] = r }

        var outcome: Outcome?
        var decision: TapDecision?
        var stalled = false
        /// Set only for the ops that go through the tap callback.
        var inputStep = false
        /// What handleTapEvent returned to macOS: non-nil means the event
        /// carried on to the frontmost laptop application, nil means the helper
        /// swallowed it.  This, and nothing else, is what the suppression the
        /// cases assert is read from.
        var returned: CGEvent?
        var returnedSameEvent = false
        var returnedType = CGEventType.null

        switch op {
        case "setup":
            outcome = onExecutor { [core] in core.setUp() }
        case "clock":
            let advance = step["advance_ms"] as? Int ?? 0
            // Against a real relay the answers arrive in wall time, so the
            // scripted clock and the real one move together. The scripted
            // scenarios are not live and are unaffected.
            if liveRelay, advance > 0 {
                Thread.sleep(forTimeInterval: Double(advance) / 1000.0)
            }
            clock.advance(advance)
            let tick = onExecutor { [core] in core.tick() }
            stalled = tick == nil
            var merged = tick ?? Outcome()
            let watch = runWatchdog()
            merge(&merged, watch)
            outcome = merged
        case "relay":
            let event = step["event"] as? String ?? ""
            applyRelaySideEffect(event)
            outcome = onExecutor { [core] in core.relaySignal(event) }
            stalled = outcome == nil
        case "system":
            let event = step["event"] as? String ?? ""
            outcome = applySystemStep(event, &stalled)
        case "move", "button", "wheel", "flags", "key":
            let (event, type) = buildEvent(op: op, step: step)
            if let event {
                let box = Box<Unmanaged<CGEvent>?>()
                let ran = onExecutor { [native] in
                    box.value = native.handleTapEvent(proxy: nil, type: type, event: event)
                    return native.lastDecision?.outcome ?? Outcome()
                }
                stalled = ran == nil
                outcome = ran
                if ran != nil {
                    decision = native.lastDecision
                    if leakTapReturn { box.value = Unmanaged.passUnretained(event) }
                    inputStep = true
                    returnedType = type
                    let handedBack: Unmanaged<CGEvent>? = box.value ?? nil
                    returned = handedBack?.takeUnretainedValue()
                    returnedSameEvent = handedBack?.toOpaque()
                        == Unmanaged.passUnretained(event).toOpaque()
                }
            }
        default:
            record["note"] = "unknown op"
        }

        // The tap's own return value decides whether the laptop saw the event,
        // so both observations come from it: the disposition from whether there
        // was a returned event at all, and the local sink from decoding that
        // returned event with the production decoder - the laptop can only have
        // seen what was actually handed back.  The recorded TapDecision is not
        // consulted for either; it is kept below only as a diagnostic that is
        // itself checked against the return.
        var disposition = Disposition.none
        var sink: [[String: Any]] = []
        if inputStep {
            disposition = returned != nil ? .passed : .consumed
            if let returned,
               let decoded = RM2ControlNative.decode(type: returnedType, event: returned),
               decoded.isInput {
                sink = [decoded.sinkRecord]
            }
            record["returned_same_event"] = returnedSameEvent
            if let decision {
                // The decision's own account of suppression must agree with
                // what was returned.
                if decision.passedThrough != (returned != nil) { dispositionDisagreements += 1 }
                // And so must the core's account of the local sink.
                if (decision.outcome.localSink.isEmpty) != sink.isEmpty { sinkDisagreements += 1 }
            }
        }
        let snap = core.snapshot()
        record["state"] = snap.state.rawValue
        record["disposition"] = disposition.rawValue
        record["local_sink"] = sink
        record["sent"] = (outcome?.sent ?? []).map(\.json)
        record["now_ms"] = clock.nowMs
        record["network_waits"] = outcome?.blockingCalls ?? 0
        record["cursor"] = ["visible": cursor.visible, "associated": cursor.associated,
                            "point": cursor.location.list]
        if let e = outcome?.error, !e.isEmpty { record["error"] = e }
        if let r = outcome?.release { record["release"] = ["reason": r.reason, "at_ms": r.atMs] }
        if let n = outcome?.note { record["note"] = n }
        if stalled { record["executor"] = "stalled" }
        return record
    }

    private func merge(_ into: inout Outcome, _ other: Outcome) {
        into.sent.append(contentsOf: other.sent)
        into.localSink.append(contentsOf: other.localSink)
        if into.error == nil { into.error = other.error }
        if into.release == nil { into.release = other.release }
        if into.note == nil { into.note = other.note }
        into.blockingCalls += other.blockingCalls
    }

    /// What the relay itself does when one of these happens, so the transport
    /// the core polls afterwards tells the truth too.
    private func applyRelaySideEffect(_ event: String) {
        switch event {
        case "stream_closed": transport?.breakTransport("the relay input stream closed")
        case "post_fail": transport?.breakTransport("the transport send to the relay failed")
        case "transport_dead": transport?.breakTransport("the relay transport is dead")
        case "heartbeat_stopped":
            transport?.stopHeartbeat("the tablet heartbeat stopped: no application acknowledgement")
        case "revoked": transport?.breakTransport("the input capability was revoked: unauthorized")
        case "relay_restart": transport?.reconnect()
        case "app_change": transport?.takeTabletAway("the tablet application changed")
        case "app_exit": transport?.takeTabletAway("the tablet application exited")
        case "touch_takeover": transport?.takeTabletAway("local touch on the tablet took over")
        case "reconnect": transport?.reconnect()
        default: break
        }
    }

    /// The two OS states nothing notifies a process about.  A scenario step
    /// that names one of these changes only the OS state the production code
    /// polls - it does not call systemSignal - so a case that observes a
    /// release is observing live detection and not a handler being driven by
    /// hand.  Everything else here does have a real emitter in production (the
    /// NSWorkspace observers, the tap-disabled branch, the signal handlers) and
    /// so is still injected as a signal.
    private static let osStateOnly: Set<String> = ["permission_lost", "secure_input"]

    private func applySystemStep(_ event: String, _ stalled: inout Bool) -> Outcome? {
        if ProbeRunner.osStateOnly.contains(event) {
            switch event {
            case "permission_lost": permissions.revokeAll()
            case "secure_input": permissions.enableSecureInput()
            default: break
            }
            // No signal: the next clock tick has to find this by looking.
            return nil
        }
        if event == "stall" {
            sawStall = true
            let noted = onExecutor { [core] in core.systemSignal(event) }
            // Block the capture executor for real: from here on only an
            // independent watchdog can end this capture.
            let entered = DispatchSemaphore(value: 0)
            let release = stallRelease
            executor.async {
                entered.signal()
                release.wait()
            }
            if entered.wait(timeout: .now() + .milliseconds(2000)) == .timedOut {
                stalled = true
            } else {
                executorBlocked = true
            }
            return noted
        }
        let out = onExecutor { [core] in core.systemSignal(event) }
        stalled = out == nil
        return out
    }

    // ----------------------------------------------------------------------
    // real CGEvents, as the OS would deliver them
    // ----------------------------------------------------------------------

    private func buildEvent(op: String, step: [String: Any]) -> (CGEvent?, CGEventType) {
        switch op {
        case "move":
            let here = cursor.location
            var absolute: Point
            var dx = 0, dy = 0
            if let to = ProbeRunner.point(step["to"]) {
                absolute = to; dx = to.x - here.x; dy = to.y - here.y
            } else if let by = step["by"] as? [Int], by.count == 2 {
                dx = by[0]; dy = by[1]; absolute = Point(here.x + dx, here.y + dy)
            } else {
                absolute = here
            }
            if cursor.associated {
                cursor.setLocation(absolute)
            } else {
                // Dissociated for capture: the cursor stays where it is and
                // only the deltas mean anything, which is what the OS reports.
                absolute = here
            }
            guard let e = CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                                  mouseCursorPosition: CGPoint(x: Double(absolute.x),
                                                               y: Double(absolute.y)),
                                  mouseButton: .left) else { return (nil, .mouseMoved) }
            e.setIntegerValueField(.mouseEventDeltaX, value: Int64(dx))
            e.setIntegerValueField(.mouseEventDeltaY, value: Int64(dy))
            e.flags = RM2ControlNative.flags(for: currentMods)
            return (e, .mouseMoved)

        case "button":
            let name = step["button"] as? String ?? "left"
            let down = step["down"] as? Bool ?? true
            let type: CGEventType
            let which: CGMouseButton
            switch name {
            case "right": type = down ? .rightMouseDown : .rightMouseUp; which = .right
            case "left": type = down ? .leftMouseDown : .leftMouseUp; which = .left
            default: type = down ? .otherMouseDown : .otherMouseUp; which = .center
            }
            let at = cursor.location
            guard let e = CGEvent(mouseEventSource: source, mouseType: type,
                                  mouseCursorPosition: CGPoint(x: Double(at.x), y: Double(at.y)),
                                  mouseButton: which) else { return (nil, type) }
            e.flags = RM2ControlNative.flags(for: currentMods)
            return (e, type)

        case "wheel":
            let dy = step["dy"] as? Int ?? 0
            guard let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 1,
                                  wheel1: Int32(dy), wheel2: 0, wheel3: 0) else {
                return (nil, .scrollWheel)
            }
            e.flags = RM2ControlNative.flags(for: currentMods)
            return (e, .scrollWheel)

        case "flags":
            let mods = ProbeRunner.mods(step["mods"])
            currentMods = mods
            // A flagsChanged event, built from a modifier key event and
            // retyped, which is how the OS delivers a modifier transition.
            let code = ProbeRunner.modifierKeyCode(mods)
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code),
                                  keyDown: !mods.isEmpty) else { return (nil, .flagsChanged) }
            e.type = .flagsChanged
            e.flags = RM2ControlNative.flags(for: mods)
            return (e, .flagsChanged)

        case "key":
            let code = step["keycode"] as? Int ?? 0
            let chars = step["chars"] as? String ?? ""
            let mods = ProbeRunner.mods(step["mods"])
            let down = step["down"] as? Bool ?? true
            let isRepeat = step["repeat"] as? Bool ?? false
            currentMods = mods
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code),
                                  keyDown: down) else { return (nil, down ? .keyDown : .keyUp) }
            e.flags = RM2ControlNative.flags(for: mods)
            // The characters the native event carries, exactly as given: a
            // shift- or option-produced character is never rebuilt from the
            // keycode.
            if chars.isEmpty {
                e.keyboardSetUnicodeString(stringLength: 0, unicodeString: nil)
            } else {
                var utf16 = Array(chars.utf16)
                e.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
            }
            e.setIntegerValueField(.keyboardEventAutorepeat, value: isRepeat ? 1 : 0)
            return (e, down ? .keyDown : .keyUp)

        default:
            return (nil, .null)
        }
    }

    static func mods(_ any: Any?) -> Set<Modifier> {
        guard let list = any as? [String] else { return [] }
        return Set(list.compactMap { Modifier(rawValue: $0) })
    }

    static func modifierKeyCode(_ mods: Set<Modifier>) -> Int {
        if mods.contains(.cmd) { return 55 }
        if mods.contains(.shift) { return 56 }
        if mods.contains(.alt) { return 58 }
        if mods.contains(.ctrl) { return 59 }
        return 56
    }

    // ----------------------------------------------------------------------
    // output
    // ----------------------------------------------------------------------

    private func report() -> [String: Any] {
        let snap = core.snapshot()
        var final: [String: Any] = [
            "reason": snap.lastReason,
            "error": snap.fatalError,
            "local_shortcuts_executed": snap.localShortcutsExecuted,
            "held_keys": snap.heldKeys,
            "held_buttons": snap.heldButtons,
            "held_local_keys": snap.heldLocalKeys,
            "held_local_buttons": snap.heldLocalButtons,
            "duplicate_clicks": snap.duplicateClicks,
            "ownership_leaks": snap.ownershipLeaks,
            "replayed_events": snap.replayedEvents,
            "rejected_replays": snap.rejectedReplays,
            "pointer": snap.pointer.map { $0.list as Any } ?? NSNull(),
            "lease": snap.lease ?? NSNull(),
            "generation": snap.generation,
            "executor_blocked": executorBlocked,
            "watchdog_fired": snap.watchdogFired,
            "local_input_available": snap.localInputAvailable,
            "queue_limit": snap.queueLimit,
            "boundary_calls": boundary.calls,
            "core_sink_disagreements": sinkDisagreements,
            "decision_disposition_disagreements": dispositionDisagreements,
            // Liveness bookkeeping: a tick that did not run on the tagged
            // capture executor is refused as a beat, and the watchdog records
            // whether it had to rescue the capture without the core lock.
            "beats_refused": snap.beatsRefused,
            "rescued_without_lock": snap.rescuedWithoutLock,
            "capture_context": snap.captureContext,
            "batches_posted": transport?.batches.count ?? 0,
            "releases_posted": transport?.releases ?? [],
        ]
        if sawStall { final["stall_injected"] = true }
        return [
            "tap_installed": native.tapInstalled,
            "entry": RM2ControlNative.entryPointName,
            "adapter": "\(RM2ControlNative.adapterName) (CGEvent tap adapter; only the OS boundary "
                + "is injected)",
            "edge": config.edge.rawValue,
            "steps": steps,
            "final": final,
        ]
    }

    func finishAndPrint() {
        // Never leave the blocked executor holding the process open.
        if executorBlocked && !executorFreed { stallRelease.signal() }
        let out = report()
        let data = (try? JSONSerialization.data(withJSONObject: out,
                                                options: [.sortedKeys, .withoutEscapingSlashes]))
            ?? Data("{}".utf8)
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }

    // ----------------------------------------------------------------------
    // `probe --hold`: stay in Remote with the cursor really taken away (at the
    // injected boundary) until an outside observer stops or kills us.
    // ----------------------------------------------------------------------

    func holdUntilSignalled() -> Never {
        let disableCleanup = ProcessInfo.processInfo.environment["RM2_CONTROL_DISABLE_CLEANUP"] == "1"
        let queue = DispatchQueue(label: "com.matrix.rm2control.signals")
        var sources: [DispatchSourceSignal] = []
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            src.setEventHandler { [weak self] in
                guard let self else { exit(0) }
                if !disableCleanup {
                    self.core.shutdown(reason: "the helper is quitting: terminated by signal \(sig)")
                }
                self.finishAndPrint()
                exit(0)
            }
            src.resume()
            sources.append(src)
        }
        // Keep the sources alive for the lifetime of the process.
        ProbeRunner.liveSignalSources = sources
        dispatchMain()
    }

    private static var liveSignalSources: [DispatchSourceSignal] = []
}
