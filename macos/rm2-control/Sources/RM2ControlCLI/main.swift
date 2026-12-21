import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// rm2-control — the macOS laptop helper for the reMarkable 2's Matrix apps.
//
//   run       the production helper: capture control at the configured screen
//             edge and hand pointer and keyboard to the tablet
//   probe     run the shipped capture core and event-tap callback against one
//             JSON scenario on stdin, with the OS boundary injected
//   doctor    check the relay, its TLS and whether a tablet is actually live
//   reap      put the cursor back after a capture whose owner died
//   guardian  internal: watch one capture and recover it if its owner dies
//
//   scheduler-probe
//             run the production timer arrangement with the OS boundary
//             injected and report which context capture start, teardown and
//             the watchdog actually ran on, and whether a stalled capture loop
//             is still rescued inside the lease deadline
// --------------------------------------------------------------------------

let helperVersion = "1.0.0"

struct ParsedArgs {
    var positional: [String] = []
    var values: [String: String] = [:]
    var flags: Set<String> = []

    static let booleanFlags: Set<String> = ["json", "hold", "verbose", "help", "version"]

    init(_ argv: [String]) {
        var i = 0
        while i < argv.count {
            let a = argv[i]
            if a.hasPrefix("--") {
                let name = String(a.dropFirst(2))
                if let eq = name.firstIndex(of: "=") {
                    values[String(name[name.startIndex..<eq])] =
                        String(name[name.index(after: eq)...])
                } else if ParsedArgs.booleanFlags.contains(name) {
                    flags.insert(name)
                } else if i + 1 < argv.count, !argv[i + 1].hasPrefix("--") {
                    values[name] = argv[i + 1]
                    i += 1
                } else {
                    flags.insert(name)
                }
            } else {
                positional.append(a)
            }
            i += 1
        }
    }

    func value(_ name: String) -> String? { values[name] }
    func has(_ name: String) -> Bool { flags.contains(name) }
}

enum CLI {
    static func printJSON(_ obj: Any) {
        let data = (try? JSONSerialization.data(withJSONObject: obj,
                                                options: [.sortedKeys, .withoutEscapingSlashes]))
            ?? Data("{}".utf8)
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }

    static func printHuman(_ obj: [String: Any], indent: String = "") {
        for key in obj.keys.sorted() {
            let v = obj[key]
            if let nested = v as? [String: Any] {
                print("\(indent)\(key):")
                printHuman(nested, indent: indent + "  ")
            } else if v is NSNull {
                print("\(indent)\(key): -")
            } else {
                print("\(indent)\(key): \(v ?? "-")")
            }
        }
    }

    static let usage = """
    rm2-control \(helperVersion) — laptop control of the reMarkable 2's Matrix apps

    Usage:
      rm2-control run      --config <path> [--edge right|left|top|bottom] [--verbose]
      rm2-control probe    [--hold] [--boundary-log <path>] [--state-dir <dir>]  < scenario.json
      rm2-control doctor   --config <path> [--json]
      rm2-control scheduler-probe [--json]
      rm2-control reap     --state-dir <dir> [--boundary-log <path>] [--json]
      rm2-control version

    The helper talks to the Mac Studio's Matrix over the tailnet, never to the
    tablet.  It needs Accessibility and Input Monitoring granted to
    "\(Messages.appName)" (\(Messages.bundleId)); see docs/RM2_INPUT.md.
    """
}

// --------------------------------------------------------------------------

let argv = Array(CommandLine.arguments.dropFirst())
// The subcommand is the first bare word; everything else is parsed as options,
// so a value that happens to spell a subcommand is still a value.
let commandIndex = argv.firstIndex(where: { !$0.hasPrefix("--") })
let command = commandIndex.map { argv[$0] } ?? ""
var rest = argv
if let i = commandIndex { rest.remove(at: i) }
let args = ParsedArgs(rest)

// Opened as the app (Finder, Dock, `open`), macOS passes no arguments: that
// means "run" with the installed configuration, and output goes to a log file
// because no terminal is attached. From a shell, a bare invocation still
// prints the usage.
if command.isEmpty, argv.isEmpty, let launch = AppLaunch.detect() {
    freopen(launch.logPath, "a", stdout)
    freopen(launch.logPath, "a", stderr)
    setvbuf(stdout, nil, _IOLBF, 0)
    setvbuf(stderr, nil, _IONBF, 0)
    print("\(Date()) RM2 Control \(helperVersion) opened as an app; config \(launch.configPath)")
    if ProcessInfo.processInfo.environment["RM2_CONTROL_NO_PROMPT"] != "1" { SystemPermissions.requestMissing() }
    exit(RunCommand.run(configPath: launch.configPath, edgeOverride: nil, verbose: true))
}

switch command {
case "run":
    exit(RunCommand.run(configPath: args.value("config"),
                        edgeOverride: args.value("edge"),
                        verbose: args.has("verbose")))

case "probe":
    var options = ProbeOptions()
    options.hold = args.has("hold")
    options.boundaryLog = args.value("boundary-log")
    options.stateDir = args.value("state-dir")
    exit(Probe.run(options: options))

case "doctor":
    exit(Doctor.run(configPath: args.value("config"), json: args.has("json")))

case "scheduler-probe":
    exit(SchedulerProbe.run(json: args.has("json")))

case "reap":
    guard let dir = args.value("state-dir") else {
        FileHandle.standardError.write(Data("rm2-control reap: --state-dir <dir> is required\n".utf8))
        exit(2)
    }
    let report = CaptureRecovery.reap(stateDir: dir, boundaryLog: args.value("boundary-log"))
    if args.has("json") { CLI.printJSON(report) } else { CLI.printHuman(report) }
    exit(0)

case "guardian":
    guard let guardPath = args.value("guard"),
          let ownerText = args.value("owner-pid"), let owner = Int32(ownerText) else {
        FileHandle.standardError.write(
            Data("rm2-control guardian: --guard <path> --owner-pid <pid> are required\n".utf8))
        exit(2)
    }
    exit(CaptureRecovery.guardianLoop(guardPath: guardPath, ownerPid: owner,
                                      boundaryLog: args.value("boundary-log")))

case "version":
    print(helperVersion)
    exit(0)

default:
    let wantsHelp = command.isEmpty || command == "help" || args.has("help")
    if args.has("version") { print(helperVersion); exit(0) }
    FileHandle.standardError.write(Data((CLI.usage + "\n").utf8))
    exit(wantsHelp ? 0 : 2)
}
