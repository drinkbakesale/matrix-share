import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import IOKit
import IOKit.hid
import RM2ControlCore

// --------------------------------------------------------------------------
// The real OS boundary.  `probe` substitutes these and nothing else.
// --------------------------------------------------------------------------

public final class SystemClock: MonotonicClock {
    public init() {}
    public var nowMs: Int {
        Int(DispatchTime.now().uptimeNanoseconds / 1_000_000)
    }
}

/// The two TCC preflights.  Both are read without prompting unless `prompt` is
/// set, so a diagnostic run never throws a dialog at the user.
public final class SystemPermissions: PermissionBoundary {
    private let prompt: Bool
    public init(prompt: Bool = false) { self.prompt = prompt }

    /// Asks macOS once for any grant that is missing, which also lists the app
    /// in both Settings panes so it need not be added by hand. Used only when
    /// the app is opened by the user, never by doctor or a polling check.
    public static func requestMissing() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue()
        _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
        if IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) != kIOHIDAccessTypeGranted {
            _ = IOHIDRequestAccess(kIOHIDRequestTypeListenEvent)
        }
    }

    public func accessibilityTrusted() -> Bool {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue()
        let options = [key: prompt] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    public func inputMonitoringAvailable() -> Bool {
        // IOHIDCheckAccess is the authoritative answer for Input Monitoring;
        // CGPreflightListenEventAccess agrees for the event-tap case and is the
        // documented check for it.
        let hid = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent)
        if hid == kIOHIDAccessTypeGranted { return true }
        if hid == kIOHIDAccessTypeDenied { return false }
        return CGPreflightListenEventAccess()
    }

    /// The session-wide secure-input flag.  Nothing notifies us when it
    /// changes, so the capture loop reads it on every tick while a capture is
    /// up; see CaptureCore.pollSystemState.
    public func secureInputActive() -> Bool {
        IsSecureEventInputEnabled()
    }
}

/// The production capture loop is the main run loop: `run` installs the event
/// tap's run-loop source on it before NSApplication.run, so the tap callback -
/// and therefore every capture decision - arrives on the main thread, which is
/// also the only thread allowed to touch the capture window.
public final class MainThreadCaptureContext: CaptureContextBoundary {
    public init() {}
    public var isCaptureLoop: Bool { Thread.isMainThread }
    public var contextName: String {
        Thread.isMainThread ? "main" : (Thread.current.name?.isEmpty == false
            ? Thread.current.name! : "background")
    }
}

/// Run a block on the main thread.  `sync` is for capture start, which has to
/// finish before the pointer is taken away; `async` is for teardown, which must
/// never wait on a main thread that may itself be the thing that stalled.
public enum MainThread {
    /// Bounded on purpose.  If capture start is ever scheduled off the main
    /// thread again, this returns instead of deadlocking on a main thread that
    /// may itself be what stalled - and the caller then fails loudly at the
    /// cursor step rather than hanging the helper.
    public static func sync(_ work: @escaping () -> Void, waitMs: Int = 1000) {
        if Thread.isMainThread { work(); return }
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.main.async { work(); done.signal() }
        _ = done.wait(timeout: .now() + .milliseconds(waitMs))
    }

    public static func async(_ work: @escaping () -> Void) {
        if Thread.isMainThread { work() } else { DispatchQueue.main.async(execute: work) }
    }
}

/// The suppressing session event tap.  Creation and enablement live here so a
/// refusal by the OS is a value the capture core can react to.
public final class SystemTap: TapBoundary {
    private let adapter: () -> RM2ControlNative?
    private var installed = false
    private var lastError: String?

    public init(adapter: @escaping () -> RM2ControlNative?) { self.adapter = adapter }

    public var tapInstalled: Bool { installed }
    public var failure: String? { lastError }

    public func createTap() -> TapCreation {
        guard let adapter = adapter() else { return .failed }
        if let err = adapter.installTap() {
            lastError = err
            return err == Messages.tapCreateFailed ? .failed : .created
        }
        installed = true
        return .created
    }

    public func enableTap() -> Bool {
        guard installed else { return false }
        return adapter()?.reenableTap() ?? false
    }

    public func disableTap() {
        guard installed, let adapter = adapter() else { return }
        adapter.removeTap()
        installed = false
    }

    public func releaseTap() {
        disableTap()
    }
}

/// The cursor.  Dissociating the mouse from the cursor is what makes laptop
/// motion drive the tablet pointer; it is documented for a foreground
/// application, so the run path activates a capture surface first (see
/// CaptureSurface) and the return value is always checked.
public final class SystemCursor: CursorBoundary {
    private var hidden = false
    private var connected = true
    private let display: CGDirectDisplayID

    public init(display: CGDirectDisplayID = CGMainDisplayID()) { self.display = display }

    public var visible: Bool { !hidden }
    public var associated: Bool { connected }
    public var location: Point {
        let e = CGEvent(source: nil)
        let p = e?.location ?? .zero
        return Point(Int(p.x.rounded()), Int(p.y.rounded()))
    }

    public func captureCursor() throws {
        let err = CGAssociateMouseAndMouseCursorPosition(0)
        guard err == .success else { throw CursorError.associateFailed(Int32(err.rawValue)) }
        connected = false
        let hide = CGDisplayHideCursor(display)
        guard hide == .success else {
            _ = CGAssociateMouseAndMouseCursorPosition(1)
            connected = true
            throw CursorError.hideFailed(Int32(hide.rawValue))
        }
        hidden = true
    }

    public func restoreCursor(to point: Point?) {
        // Order matters: put the cursor somewhere usable, reconnect the mouse
        // to it, then show it.  Each step is safe to repeat.
        if let p = point {
            CGWarpMouseCursorPosition(CGPoint(x: Double(p.x), y: Double(p.y)))
        }
        _ = CGAssociateMouseAndMouseCursorPosition(1)
        connected = true
        if hidden {
            CGDisplayShowCursor(display)
            hidden = false
        } else {
            // Unbalanced hides accumulate in the window server, so clearing
            // one extra time is harmless and a stuck invisible cursor is not.
            CGDisplayShowCursor(display)
        }
    }
}

/// The displays, as the helper sees them.
public enum SystemDisplays {
    public static func current() -> [DisplayInfo] {
        var count: UInt32 = 0
        CGGetActiveDisplayList(0, nil, &count)
        guard count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        CGGetActiveDisplayList(count, &ids, &count)
        let main = CGMainDisplayID()
        return ids.prefix(Int(count)).map { id in
            let b = CGDisplayBounds(id)
            return DisplayInfo(id: Int(id), main: id == main,
                               frame: Frame(x: Int(b.origin.x), y: Int(b.origin.y),
                                            w: Int(b.width), h: Int(b.height)))
        }
    }
}
