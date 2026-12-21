import Foundation

// --------------------------------------------------------------------------
// Capture states.  Local -> Acquiring -> Remote -> Local.  Nothing is ever
// forwarded to the tablet outside Remote, and nothing is suppressed on the
// laptop outside Remote.
// --------------------------------------------------------------------------

public enum CaptureState: String {
    case local
    case acquiring
    case remote
}

public enum Disposition: String {
    /// The event was swallowed by the helper and never reached the frontmost
    /// laptop application.
    case consumed
    /// The event was returned from the tap and continued to the laptop.
    case passed
    /// Not an input event (a clock tick, a relay signal, setup).
    case none
}

public enum Edge: String, CaseIterable {
    case right, left, top, bottom

    /// The tablet edge the pointer arrives on when it crosses this laptop edge.
    /// Entering across the laptop's right edge puts the pointer on the tablet's
    /// left edge, and leaving back across that same tablet edge returns control.
    var tabletEntryAxis: (horizontal: Bool, atLow: Bool) {
        switch self {
        case .right: return (true, true)      // tablet x = 0
        case .left: return (true, false)      // tablet x = w - 1
        case .top: return (false, false)      // tablet y = h - 1
        case .bottom: return (false, true)    // tablet y = 0
        }
    }
}

public struct Point: Equatable {
    public var x: Int
    public var y: Int
    public init(_ x: Int, _ y: Int) { self.x = x; self.y = y }
    public var list: [Int] { [x, y] }
}

public struct Frame: Equatable {
    public var x: Int, y: Int, w: Int, h: Int
    public init(x: Int, y: Int, w: Int, h: Int) { self.x = x; self.y = y; self.w = w; self.h = h }
    public var maxX: Int { x + w }
    public var maxY: Int { y + h }
    public func contains(_ p: Point) -> Bool {
        p.x >= x && p.x < maxX && p.y >= y && p.y < maxY
    }
}

public struct DisplayInfo {
    public var id: Int
    public var main: Bool
    public var frame: Frame
    public init(id: Int, main: Bool, frame: Frame) {
        self.id = id; self.main = main; self.frame = frame
    }
}

public enum Modifier: String, CaseIterable {
    case shift, ctrl, alt, cmd, fn, caps

    /// cmd and ctrl turn a key press into a command; shift, option, fn and caps
    /// lock only change which character the native event carries.
    public var isCommandModifier: Bool { self == .cmd || self == .ctrl }
}

public struct TabletGeometry {
    public var w: Int
    public var h: Int
    public var orientation: String
    public init(w: Int, h: Int, orientation: String) {
        self.w = w; self.h = h; self.orientation = orientation
    }
}

// --------------------------------------------------------------------------
// The helper's configuration: which display edge is the portal, which tablet
// it is paired with, and the deadlines and limits it holds itself to.
// --------------------------------------------------------------------------

public struct CaptureConfig {
    public var displays: [DisplayInfo]
    /// Either a CGDirectDisplayID / scenario display id, or nil for "main".
    public var displayId: Int?
    public var edge: Edge
    public var tablet: TabletGeometry
    public var escape: Hotkey
    public var leaseDeadlineMs: Int
    public var moveRateHz: Int
    public var rearmInsetPx: Int
    public var queueLimit: Int
    public var disableWatchdog: Bool
    public var deviceTokenId: String
    public var helperId: String

    public init(displays: [DisplayInfo], displayId: Int?, edge: Edge, tablet: TabletGeometry,
                escape: Hotkey, leaseDeadlineMs: Int = 1500, moveRateHz: Int = 30,
                rearmInsetPx: Int = 8, queueLimit: Int = 128, disableWatchdog: Bool = false,
                deviceTokenId: String = "", helperId: String = "rm2-control") {
        self.displays = displays
        self.displayId = displayId
        self.edge = edge
        self.tablet = tablet
        self.escape = escape
        self.leaseDeadlineMs = leaseDeadlineMs
        self.moveRateHz = moveRateHz
        self.rearmInsetPx = rearmInsetPx
        self.queueLimit = queueLimit
        self.disableWatchdog = disableWatchdog
        self.deviceTokenId = deviceTokenId
        self.helperId = helperId
    }

    /// The display the portal edge belongs to.
    public var portalDisplay: DisplayInfo? {
        if let id = displayId, let d = displays.first(where: { $0.id == id }) { return d }
        return displays.first(where: { $0.main }) ?? displays.first
    }
}

/// The escape hotkey, e.g. "ctrl-alt-escape".  It is matched against the native
/// key event inside the tap callback, so returning control never needs the
/// network.
public struct Hotkey {
    public var mods: Set<Modifier>
    public var keyCode: Int
    public var spelling: String

    public init(mods: Set<Modifier>, keyCode: Int, spelling: String) {
        self.mods = mods; self.keyCode = keyCode; self.spelling = spelling
    }

    public static let defaultEscape = Hotkey(mods: [.ctrl, .alt], keyCode: KeyCodes.escape,
                                             spelling: "ctrl-alt-escape")

    /// "ctrl-alt-escape", "ctrl-alt-f1", "ctrl-cmd-escape", ...
    public static func parse(_ text: String) -> Hotkey? {
        let parts = text.lowercased().split(separator: "-").map(String.init)
        guard let last = parts.last else { return nil }
        var mods: Set<Modifier> = []
        for p in parts.dropLast() {
            switch p {
            case "ctrl", "control": mods.insert(.ctrl)
            case "alt", "opt", "option": mods.insert(.alt)
            case "cmd", "command": mods.insert(.cmd)
            case "shift": mods.insert(.shift)
            case "fn": mods.insert(.fn)
            default: return nil
            }
        }
        guard let code = KeyCodes.byName[last] else { return nil }
        guard !mods.isEmpty else { return nil }
        return Hotkey(mods: mods, keyCode: code, spelling: text.lowercased())
    }

    public func matches(keyCode: Int, mods: Set<Modifier>) -> Bool {
        keyCode == self.keyCode && self.mods.isSubset(of: mods)
    }
}

public enum KeyCodes {
    public static let escape = 53
    public static let returnKey = 36
    public static let keypadEnter = 76
    public static let delete = 51          // backspace
    public static let forwardDelete = 117
    public static let left = 123, right = 124, down = 125, up = 126
    public static let home = 115, end = 119, pageUp = 116, pageDown = 121

    public static let byName: [String: Int] = [
        "escape": escape, "esc": escape, "return": returnKey, "enter": keypadEnter,
        "delete": delete, "backspace": delete, "f1": 122, "f2": 120, "f3": 99,
        "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109,
        "f11": 103, "f12": 111, "space": 49, "tab": 48,
    ]

    /// Keys the tablet receives as a named key rather than as text.  Tab is
    /// deliberately absent: the native event carries "\t" and the tablet's text
    /// boxes take it as the character it is.
    public static let specialNames: [Int: String] = [
        returnKey: "return", keypadEnter: "enter", delete: "backspace",
        forwardDelete: "forward-delete", escape: "escape",
        left: "left", right: "right", down: "down", up: "up",
        home: "home", end: "end", pageUp: "page-up", pageDown: "page-down",
    ]

    /// With cmd/ctrl held, only these reach the tablet (Cmd+Enter submits,
    /// Cmd+Backspace and the arrows edit).  Everything else is a laptop
    /// shortcut and is swallowed rather than turned into a character.
    public static let allowedWithCommand: Set<Int> = [
        returnKey, keypadEnter, delete, forwardDelete, left, right, down, up,
        home, end, pageUp, pageDown,
    ]
}

// --------------------------------------------------------------------------
// The decoded native event.  RM2ControlNative turns a CGEvent into one of
// these inside handleTapEvent and hands it to the capture core, so the core
// never touches Quartz.
// --------------------------------------------------------------------------

public struct TapEvent {
    public enum Kind {
        /// A pointer motion.  While the pointer is associated the OS gives an
        /// absolute location; while it is dissociated for capture only the
        /// deltas are meaningful, so both are carried.
        case move(absolute: Point?, dx: Int, dy: Int)
        case button(name: String, down: Bool)
        case wheel(dy: Int)
        case flags(Set<Modifier>)
        case key(code: Int, chars: String, isRepeat: Bool, down: Bool)
        /// The OS disabled our tap (timeout or user input).
        case tapDisabled(String)
    }

    public var kind: Kind
    public var mods: Set<Modifier>

    public init(kind: Kind, mods: Set<Modifier>) {
        self.kind = kind; self.mods = mods
    }

    public var isInput: Bool {
        if case .tapDisabled = kind { return false }
        return true
    }

    /// What the frontmost laptop application would see if the tap returns the
    /// event instead of swallowing it.
    public var sinkRecord: [String: Any] {
        var out: [String: Any] = ["mods": mods.map(\.rawValue).sorted()]
        switch kind {
        case .move(let abs, let dx, let dy):
            out["kind"] = "move"
            out["delta"] = [dx, dy]
            if let abs { out["to"] = abs.list }
        case .button(let name, let down):
            out["kind"] = "button"; out["button"] = name; out["down"] = down
        case .wheel(let dy):
            out["kind"] = "wheel"; out["dy"] = dy
        case .flags(let mods):
            out["kind"] = "flags"; out["flags"] = mods.map(\.rawValue).sorted()
        case .key(let code, let chars, let isRepeat, let down):
            out["kind"] = "key"; out["keycode"] = code; out["chars"] = chars
            out["down"] = down; out["repeat"] = isRepeat
        case .tapDisabled(let why):
            out["kind"] = "tap-disabled"; out["why"] = why
        }
        return out
    }
}
