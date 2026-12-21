// swift-tools-version:5.9
// RM2 Control — the macOS laptop helper that moves pointer and keyboard control
// across a configured screen edge onto the reMarkable 2's Matrix apps.
//
// System frameworks only: the package has no dependencies, so it compiles with
// no network access against the installed macOS SDK.
import PackageDescription

let package = Package(
    name: "rm2-control",
    platforms: [.macOS(.v12)],
    products: [
        // The installed executable is named rm2-control; the app bundle that
        // carries it is "RM2 Control.app" (bundle id com.matrix.rm2control).
        .executable(name: "rm2-control", targets: ["RM2ControlCLI"]),
    ],
    targets: [
        // The capture state machine and the wire format. No Quartz/AppKit I/O:
        // everything the OS does is reached through the Boundary protocols, so
        // the same state machine runs in production and under test.
        .target(name: "RM2ControlCore"),
        // The Quartz/TCC side: the CGEvent tap, the Accessibility and Input
        // Monitoring preflights, cursor association, and the relay transport.
        .target(name: "RM2ControlNative", dependencies: ["RM2ControlCore"]),
        .executableTarget(name: "RM2ControlCLI",
                          dependencies: ["RM2ControlCore", "RM2ControlNative"]),
    ]
)
