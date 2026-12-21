import Foundation

// --------------------------------------------------------------------------
// The remote-input wire format.  One definition, shared with the relay module
// and the tablet's decoder: event objects {seq, kind, ...} with kinds move,
// button, wheel, text, key and release, posted as batches
// {lease, generation, events[]}.
// --------------------------------------------------------------------------

public struct WireEvent {
    public var seq: Int
    public var kind: String
    public var lease: String
    public var generation: Int
    public var fields: [String: Any]

    public init(seq: Int, kind: String, lease: String, generation: Int,
                fields: [String: Any] = [:]) {
        self.seq = seq; self.kind = kind; self.lease = lease
        self.generation = generation; self.fields = fields
    }

    /// What goes on the wire, and what the acceptance driver reads back out of
    /// `sent`.  Every event names the lease and the tablet generation it is
    /// for, so a stale lease can be rejected before it touches the UI.
    public var json: [String: Any] {
        var out: [String: Any] = ["seq": seq, "kind": kind,
                                  "lease": lease, "generation": generation]
        for (k, v) in fields { out[k] = v }
        return out
    }

    public static func move(seq: Int, lease: String, generation: Int, to p: Point) -> WireEvent {
        WireEvent(seq: seq, kind: "move", lease: lease, generation: generation,
                  fields: ["x": p.x, "y": p.y])
    }

    public static func button(seq: Int, lease: String, generation: Int,
                              name: String, down: Bool) -> WireEvent {
        WireEvent(seq: seq, kind: "button", lease: lease, generation: generation,
                  fields: ["button": name, "down": down])
    }

    public static func wheel(seq: Int, lease: String, generation: Int, dy: Int) -> WireEvent {
        WireEvent(seq: seq, kind: "wheel", lease: lease, generation: generation,
                  fields: ["dy": dy])
    }

    public static func text(seq: Int, lease: String, generation: Int, text: String) -> WireEvent {
        WireEvent(seq: seq, kind: "text", lease: lease, generation: generation,
                  fields: ["text": text])
    }

    public static func key(seq: Int, lease: String, generation: Int,
                           key: String, mods: [String]) -> WireEvent {
        WireEvent(seq: seq, kind: "key", lease: lease, generation: generation,
                  fields: ["key": key, "mods": mods])
    }

    public static func release(seq: Int, lease: String, generation: Int,
                               reason: String) -> WireEvent {
        WireEvent(seq: seq, kind: "release", lease: lease, generation: generation,
                  fields: ["reason": reason])
    }
}

public struct WireBatch {
    public var lease: String
    public var generation: Int
    public var events: [WireEvent]

    public var json: [String: Any] {
        ["lease": lease, "generation": generation, "events": events.map(\.json)]
    }
}
