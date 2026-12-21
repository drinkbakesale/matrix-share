import CoreGraphics
import Foundation
import RM2ControlCore

// --------------------------------------------------------------------------
// RM2ControlNative — the Quartz side of the helper.  It owns the CGEvent tap,
// decodes each CGEvent into the core's TapEvent and returns the tap's verdict.
//
// handleTapEvent is the single entry point.  The real tap callback installed by
// installTap() does nothing except call it, and `rm2-control probe` calls the
// same function with real CGEvents it constructs itself, so what the cases
// exercise is the production decision and not a copy of it.
// --------------------------------------------------------------------------

public struct TapDecision {
    public var outcome: Outcome
    /// True when the tap returned the event and the frontmost laptop
    /// application therefore saw it.
    public var passedThrough: Bool
    /// Only set for input events: what that application saw.
    public var sinkRecord: [String: Any]?
    public var isInput: Bool
}

public final class RM2ControlNative {
    public static let adapterName = "RM2ControlNative"
    public static let entryPointName = "RM2ControlNative.handleTapEvent(proxy:type:event:)"

    public let core: CaptureCore
    private let tap: TapBoundary
    private let lock = NSLock()
    private var decision: TapDecision?
    private var machPort: CFMachPort?
    private var runLoopSource: CFRunLoopSource?

    public init(core: CaptureCore, tap: TapBoundary) {
        self.core = core
        self.tap = tap
    }

    public var lastDecision: TapDecision? {
        lock.lock(); defer { lock.unlock() }
        return decision
    }

    public var tapInstalled: Bool { tap.tapInstalled }

    // ----------------------------------------------------------------------
    // The production event tap.  A suppressing session tap, not a listen-only
    // monitor: while control is on the tablet the callback returns nil and the
    // event never reaches the frontmost laptop application.
    // ----------------------------------------------------------------------

    public static let eventMask: CGEventMask = {
        let types: [CGEventType] = [
            .keyDown, .keyUp, .flagsChanged,
            .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
            .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
            .otherMouseDown, .otherMouseUp, .scrollWheel,
        ]
        return types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    }()

    /// Creates and enables the real tap and attaches it to the current run
    /// loop.  Returns nil with a message when the OS refuses.
    public func installTap() -> String? {
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: RM2ControlNative.eventMask,
            callback: { proxy, type, event, refcon in
                guard let refcon = refcon else { return Unmanaged.passUnretained(event) }
                let me = Unmanaged<RM2ControlNative>.fromOpaque(refcon).takeUnretainedValue()
                return me.handleTapEvent(proxy: proxy, type: type, event: event)
            },
            userInfo: selfPtr)
        guard let tap = tap else { return Messages.tapCreateFailed }
        CGEvent.tapEnable(tap: tap, enable: true)
        guard CGEvent.tapIsEnabled(tap: tap) else {
            self.machPort = nil
            return Messages.tapNotEnabled
        }
        self.machPort = tap
        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        self.runLoopSource = source
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
        return nil
    }

    public func removeTap() {
        if let tap = machPort {
            CGEvent.tapEnable(tap: tap, enable: false)
            CFMachPortInvalidate(tap)
        }
        if let source = runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, .commonModes)
        }
        machPort = nil
        runLoopSource = nil
    }

    /// Re-enable a tap the OS switched off.  Only ever called after the
    /// capture it was holding has been released.
    public func reenableTap() -> Bool {
        guard let tap = machPort else { return false }
        CGEvent.tapEnable(tap: tap, enable: true)
        return CGEvent.tapIsEnabled(tap: tap)
    }

    // ----------------------------------------------------------------------
    // The entry point.  Everything above and everything in `probe` lands here.
    // ----------------------------------------------------------------------

    @discardableResult
    public func handleTapEvent(proxy: CGEventTapProxy?, type: CGEventType,
                               event: CGEvent) -> Unmanaged<CGEvent>? {
        // The OS disabled our tap: by timeout because the callback took too
        // long, or because of user input.  Give control back before anything
        // else, then put the tap back.
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            let why = type == .tapDisabledByTimeout ? "tapDisabledByTimeout"
                                                    : "tapDisabledByUserInput"
            let outcome = core.handle(TapEvent(kind: .tapDisabled(why), mods: []))
            record(TapDecision(outcome: outcome, passedThrough: false,
                               sinkRecord: nil, isInput: false))
            _ = reenableTap()
            return nil
        }
        guard let decoded = RM2ControlNative.decode(type: type, event: event) else {
            // A type we never asked for: hand it straight back untouched.
            return Unmanaged.passUnretained(event)
        }
        let outcome = core.handle(decoded)
        let consumed = outcome.disposition == .consumed
        record(TapDecision(outcome: outcome, passedThrough: !consumed,
                           sinkRecord: decoded.sinkRecord, isInput: decoded.isInput))
        return consumed ? nil : Unmanaged.passUnretained(event)
    }

    private func record(_ d: TapDecision) {
        lock.lock(); decision = d; lock.unlock()
    }

    // ----------------------------------------------------------------------
    // CGEvent -> TapEvent.  The character a key produces is taken from the
    // event the OS delivered, so a shift- or option-produced character arrives
    // as itself and is never rebuilt from a US keycode.
    // ----------------------------------------------------------------------

    public static func decode(type: CGEventType, event: CGEvent) -> TapEvent? {
        let mods = modifiers(event.flags)
        switch type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            let loc = event.location
            return TapEvent(kind: .move(absolute: Point(Int(loc.x.rounded()),
                                                        Int(loc.y.rounded())),
                                        dx: Int(event.getIntegerValueField(.mouseEventDeltaX)),
                                        dy: Int(event.getIntegerValueField(.mouseEventDeltaY))),
                            mods: mods)
        case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
             .otherMouseDown, .otherMouseUp:
            let down = type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown
            return TapEvent(kind: .button(name: buttonName(type, event), down: down), mods: mods)
        case .scrollWheel:
            var dy = Int(event.getIntegerValueField(.scrollWheelEventDeltaAxis1))
            if dy == 0 {
                dy = Int(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1))
            }
            return TapEvent(kind: .wheel(dy: dy), mods: mods)
        case .flagsChanged:
            return TapEvent(kind: .flags(mods), mods: mods)
        case .keyDown, .keyUp:
            let code = Int(event.getIntegerValueField(.keyboardEventKeycode))
            let isRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
            return TapEvent(kind: .key(code: code, chars: characters(of: event),
                                       isRepeat: isRepeat, down: type == .keyDown),
                            mods: mods)
        default:
            return nil
        }
    }

    static func buttonName(_ type: CGEventType, _ event: CGEvent) -> String {
        switch type {
        case .leftMouseDown, .leftMouseUp: return "left"
        case .rightMouseDown, .rightMouseUp: return "right"
        default: return "other\(event.getIntegerValueField(.mouseEventButtonNumber))"
        }
    }

    static func characters(of event: CGEvent) -> String {
        var length = 0
        var buffer = [UniChar](repeating: 0, count: 32)
        event.keyboardGetUnicodeString(maxStringLength: buffer.count,
                                       actualStringLength: &length,
                                       unicodeString: &buffer)
        guard length > 0 else { return "" }
        return String(utf16CodeUnits: buffer, count: min(length, buffer.count))
    }

    public static func modifiers(_ flags: CGEventFlags) -> Set<Modifier> {
        var mods: Set<Modifier> = []
        if flags.contains(.maskShift) { mods.insert(.shift) }
        if flags.contains(.maskControl) { mods.insert(.ctrl) }
        if flags.contains(.maskAlternate) { mods.insert(.alt) }
        if flags.contains(.maskCommand) { mods.insert(.cmd) }
        if flags.contains(.maskSecondaryFn) { mods.insert(.fn) }
        if flags.contains(.maskAlphaShift) { mods.insert(.caps) }
        return mods
    }

    public static func flags(for mods: Set<Modifier>) -> CGEventFlags {
        var flags = CGEventFlags()
        if mods.contains(.shift) { flags.insert(.maskShift) }
        if mods.contains(.ctrl) { flags.insert(.maskControl) }
        if mods.contains(.alt) { flags.insert(.maskAlternate) }
        if mods.contains(.cmd) { flags.insert(.maskCommand) }
        if mods.contains(.fn) { flags.insert(.maskSecondaryFn) }
        if mods.contains(.caps) { flags.insert(.maskAlphaShift) }
        return flags
    }
}
