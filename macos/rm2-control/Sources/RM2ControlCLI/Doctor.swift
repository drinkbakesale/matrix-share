import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// `rm2-control doctor` — the diagnostic that tells a reachable relay apart
// from a live tablet, and refuses a relay whose TLS it cannot verify.  It
// needs no permission grant, so it is safe to run first when something is
// wrong.
// --------------------------------------------------------------------------

enum Doctor {

    static func run(configPath: String?, json: Bool) -> Int32 {
        guard let configPath else {
            emit(error: "rm2-control doctor: --config <path> is required "
                 + "(the installed configuration; see scripts/rm2-control-install status --json)")
            return 2
        }
        let config: HelperConfig
        do {
            config = try HelperConfig.load(path: configPath)
        } catch {
            emit(error: "rm2-control doctor: \(error)")
            return 2
        }

        let perms = SystemPermissions(prompt: false)
        var report: [String: Any] = [
            "config": config.safeSummary,
            // Reported for diagnosis, never used to decide this command's exit
            // status: the doctor has to work before any grant exists.
            "permissions": [
                "accessibility": perms.accessibilityTrusted(),
                "input_monitoring": perms.inputMonitoringAvailable(),
                "note": "both must be granted to \(Messages.appName) (\(Messages.bundleId)) "
                    + "before control can move to the tablet",
            ],
        ]

        var status: Int32 = 0
        do {
            let client = try RelayHTTPS(endpoint: config.relay, timeoutMs: 8000)
            let res = try client.request(method: "GET", path: Routes.status, token: config.token)
            let body = res.json ?? [:]
            let ok = (200...299).contains(res.status)
            report["relay"] = [
                "ok": ok,
                "url": config.relay.url,
                "server_name": client.peerName,
                "pinned": config.relay.certPem != nil || config.relay.pinSha256 != nil,
                "http_status": res.status,
                "tls": "verified against the pinned certificate for \(client.peerName)",
            ]
            var tablet: [String: Any] = ["ready": body["ready"] as? Bool ?? false]
            if let g = body["geometry"] as? [String: Any],
               let w = g["w"] as? Int, let h = g["h"] as? Int {
                tablet["geometry"] = [w, h]
            } else {
                tablet["geometry"] = NSNull()
            }
            for key in ["app", "orientation", "generation", "last_sequence", "focus_generation",
                        "app_generation"] where body[key] != nil {
                tablet[key] = body[key]
            }
            if !(body["ready"] as? Bool ?? false) {
                tablet["detail"] = "the relay answered, but no tablet application is offering "
                    + "input: a reachable relay is not a live tablet"
            }
            report["tablet"] = tablet
            if !ok {
                status = 1
                emit(error: "rm2-control doctor: the relay answered HTTP \(res.status) for "
                     + "\(Routes.status); the input capability may be revoked or bound to a "
                     + "different tablet")
            }
        } catch let err as RelayError {
            report["relay"] = ["ok": false, "url": config.relay.url,
                               "server_name": config.relay.serverName ?? "",
                               "pinned": config.relay.certPem != nil || config.relay.pinSha256 != nil,
                               "error": err.description]
            report["tablet"] = ["ready": false,
                                "detail": "not asked: the relay connection was not trusted"]
            emit(error: "rm2-control doctor: \(err.description)")
            status = 1
        } catch {
            report["relay"] = ["ok": false, "error": "\(error)"]
            report["tablet"] = ["ready": false]
            emit(error: "rm2-control doctor: \(error)")
            status = 1
        }

        if json {
            CLI.printJSON(report)
        } else {
            CLI.printHuman(report)
        }
        return status
    }

    private static func emit(error: String) {
        FileHandle.standardError.write(Data((error + "\n").utf8))
    }
}
