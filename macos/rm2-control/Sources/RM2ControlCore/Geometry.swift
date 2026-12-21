import Foundation

// --------------------------------------------------------------------------
// Which edge is a portal, where crossing it lands on the tablet, and how a
// tablet coordinate is clamped.  All of it is arithmetic on the display frames
// the helper was given, with no Quartz call, so it is the same code in
// production and under test.
// --------------------------------------------------------------------------

public enum Geometry {

    /// An edge is a portal only when nothing else is on the other side of it.
    /// A boundary shared with another Mac display stays a boundary between two
    /// Mac displays: pushing through it moves the pointer to that display.
    public static func edgeIsExposed(_ edge: Edge, of display: DisplayInfo,
                                     among displays: [DisplayInfo]) -> Bool {
        let f = display.frame
        for other in displays where other.id != display.id {
            let o = other.frame
            switch edge {
            case .right, .left:
                let line = edge == .right ? f.maxX : f.x
                let overlaps = o.y < f.maxY && o.maxY > f.y
                if overlaps && o.x <= line && line <= o.maxX { return false }
            case .top, .bottom:
                let line = edge == .top ? f.y : f.maxY
                let overlaps = o.x < f.maxX && o.maxX > f.x
                if overlaps && o.y <= line && line <= o.maxY { return false }
            }
        }
        return true
    }

    /// Has a pointer at `p`, moving by (`dx`, `dy`), gone past `edge` of `frame`?
    /// macOS clamps the cursor to the screen, so a real event never reports a
    /// point past an exposed edge: being on the edge's last pixel and still
    /// moving outward counts as crossing it.
    public static func crossed(_ edge: Edge, frame f: Frame, point p: Point,
                               dx: Int = 0, dy: Int = 0) -> Bool {
        switch edge {
        case .right: return p.x >= f.maxX || (p.x >= f.maxX - 1 && dx > 0)
        case .left: return p.x < f.x || (p.x <= f.x && dx < 0)
        case .top: return p.y < f.y || (p.y <= f.y && dy < 0)
        case .bottom: return p.y >= f.maxY || (p.y >= f.maxY - 1 && dy > 0)
        }
    }

    /// The last usable on-screen point before the pointer left: the cursor is
    /// put back here when control returns, so it is never off-screen.
    public static func returnPoint(_ edge: Edge, frame f: Frame, point p: Point) -> Point {
        let x = min(max(p.x, f.x), f.maxX - 1)
        let y = min(max(p.y, f.y), f.maxY - 1)
        switch edge {
        case .right: return Point(f.maxX - 1, y)
        case .left: return Point(f.x, y)
        case .top: return Point(x, f.y)
        case .bottom: return Point(x, f.maxY - 1)
        }
    }

    /// Is the pointer far enough inside the display to arm the portal again?
    /// Without this a release at the edge would re-acquire on the same motion.
    public static func inInterior(_ edge: Edge, frame f: Frame, point p: Point, inset: Int) -> Bool {
        guard f.contains(p) else { return false }
        switch edge {
        case .right: return p.x <= f.maxX - 1 - inset
        case .left: return p.x >= f.x + inset
        case .top: return p.y >= f.y + inset
        case .bottom: return p.y <= f.maxY - 1 - inset
        }
    }

    /// Where the pointer appears on the tablet.  Its position along the laptop
    /// edge is mapped proportionally into the tablet's logical geometry, and it
    /// comes in on the tablet edge opposite the direction of travel.
    public static func entryPoint(_ edge: Edge, frame f: Frame, point p: Point,
                                 tablet t: TabletGeometry) -> Point {
        let along: Int
        switch edge {
        case .right, .left:
            along = clamp(Int((Double(p.y - f.y) / Double(f.h)) * Double(t.h)), 0, t.h - 1)
        case .top, .bottom:
            along = clamp(Int((Double(p.x - f.x) / Double(f.w)) * Double(t.w)), 0, t.w - 1)
        }
        switch edge {
        case .right: return Point(0, along)
        case .left: return Point(t.w - 1, along)
        case .top: return Point(along, t.h - 1)
        case .bottom: return Point(along, 0)
        }
    }

    /// Has the pointer left the tablet through the edge it came in on?  Only
    /// that edge returns control; the other three clamp.
    public static func leftThroughPairedEdge(_ edge: Edge, point p: Point,
                                            tablet t: TabletGeometry) -> Bool {
        switch edge {
        case .right: return p.x < 0                 // came in on the tablet's left
        case .left: return p.x > t.w - 1
        case .top: return p.y > t.h - 1
        case .bottom: return p.y < 0
        }
    }

    public static func clampToTablet(_ p: Point, _ t: TabletGeometry) -> Point {
        Point(clamp(p.x, 0, t.w - 1), clamp(p.y, 0, t.h - 1))
    }

    public static func clamp(_ v: Int, _ lo: Int, _ hi: Int) -> Int {
        v < lo ? lo : (v > hi ? hi : v)
    }
}
