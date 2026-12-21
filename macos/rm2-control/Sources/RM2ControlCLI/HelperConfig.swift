import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// The installed configuration.  It points at the Mac Studio's Matrix — never
// at the tablet — holds the input capability the Studio issued, and names the
// tablet token that capability is bound to.  scripts/rm2-control-install
// writes it mode 0600 because the capability is in it.
// --------------------------------------------------------------------------

/// Where the installed app finds its configuration when it is opened with no
/// arguments. rm2-control-install puts the bundle at <root>/Applications and the
/// configuration at <root>/Library/Application Support/rm2control (root is the
/// home folder, or --prefix), so the bundle's own location names the root.
struct AppLaunch {
    let configPath: String
    let logPath: String

    static func detect(bundle: Bundle = .main) -> AppLaunch? {
        guard bundle.bundleIdentifier == Messages.bundleId else { return nil }
        let root = bundle.bundleURL.deletingLastPathComponent().deletingLastPathComponent()
        let support = root.appendingPathComponent("Library/Application Support/rm2control").path
        return AppLaunch(configPath: support + "/config.json", logPath: support + "/helper.log")
    }
}

struct HelperConfig {
    var relay: RelayEndpoint
    var token: String
    var deviceTokenId: String
    var edge: Edge
    var display: Int?
    var escape: Hotkey
    var stateDir: String
    var leaseDeadlineMs: Int
    var queueLimit: Int
    var raw: [String: Any]

    static func load(path: String) throws -> HelperConfig {
        guard let data = FileManager.default.contents(atPath: path) else {
            throw ConfigError.missing(path)
        }
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw ConfigError.unreadable(path)
        }
        let relayObj = obj["relay"] as? [String: Any] ?? [:]
        guard let url = relayObj["url"] as? String, !url.isEmpty else {
            throw ConfigError.field(path, "relay.url (the Mac Studio's Matrix URL)")
        }
        let endpoint = RelayEndpoint(url: url,
                                     certPem: relayObj["cert_pem"] as? String,
                                     serverName: relayObj["server_name"] as? String,
                                     pinSha256: relayObj["pin_sha256"] as? String)
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return HelperConfig(
            relay: endpoint,
            token: obj["token"] as? String ?? "",
            deviceTokenId: obj["device_token_id"] as? String ?? "",
            edge: Edge(rawValue: obj["edge"] as? String ?? "right") ?? .right,
            display: obj["display"] as? Int,
            escape: Hotkey.parse(obj["escape"] as? String ?? "ctrl-alt-escape")
                ?? Hotkey.defaultEscape,
            stateDir: obj["state_dir"] as? String
                ?? home + "/Library/Application Support/rm2control/state",
            leaseDeadlineMs: obj["lease_deadline_ms"] as? Int ?? 1500,
            queueLimit: obj["queue_limit"] as? Int ?? 128,
            raw: obj)
    }

    /// Never includes the capability: this is what goes into a diagnostic
    /// report the user may paste somewhere.
    var safeSummary: [String: Any] {
        ["relay_url": relay.url,
         "relay_server_name": relay.serverName ?? "",
         "relay_pinned": relay.pinSha256 != nil || relay.certPem != nil,
         "device_token_id": deviceTokenId,
         "edge": edge.rawValue,
         "display": display.map { $0 as Any } ?? "main",
         "escape": escape.spelling,
         "token_present": !token.isEmpty]
    }
}

enum ConfigError: Error, CustomStringConvertible {
    case missing(String)
    case unreadable(String)
    case field(String, String)

    var description: String {
        switch self {
        case .missing(let p):
            return "no helper configuration at \(p): run scripts/rm2-control-install install "
                + "--relay <the Mac Studio's Matrix URL> --device <device-token-id> "
                + "--pair-token-file <file>"
        case .unreadable(let p):
            return "the helper configuration at \(p) is not readable JSON"
        case .field(let p, let f):
            return "the helper configuration at \(p) is missing \(f)"
        }
    }
}
