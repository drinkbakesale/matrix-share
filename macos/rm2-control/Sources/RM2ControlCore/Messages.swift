import Foundation

/// The operator-facing failure messages.  Every permission or capture-setup
/// failure names the thing that failed, where to grant it and that the helper
/// has to be relaunched afterwards, because a helper that silently does
/// nothing is indistinguishable from a broken tablet.
public enum Messages {
    public static let appName = "RM2 Control.app"
    public static let bundleId = "com.matrix.rm2control"

    static func settings(_ pane: String) -> String {
        "System Settings > Privacy & Security > \(pane)"
    }

    static let relaunch = "then quit and relaunch \(appName) (a new grant only applies to a fresh launch)"

    public static let accessibilityDenied = """
        Accessibility access is not granted to \(appName) (\(bundleId)). \
        AXIsProcessTrustedWithOptions reported that this process is not trusted, so no event tap can \
        read the keyboard or mouse. Add and enable \(appName) in \(settings("Accessibility")), \
        \(relaunch). Laptop input is untouched in the meantime.
        """

    public static let inputMonitoringDenied = """
        Input Monitoring access is not granted to \(appName) (\(bundleId)). \
        IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) denied listen access, so key presses cannot be \
        observed. Add and enable \(appName) in \(settings("Input Monitoring")), \(relaunch). \
        Laptop input is untouched in the meantime.
        """

    public static let tapCreateFailed = """
        CGEvent.tapCreate returned nil: the keyboard and mouse event tap could not be created, so \
        control cannot move to the tablet. This is almost always a missing grant for \(appName) \
        (\(bundleId)) in \(settings("Accessibility")) or \(settings("Input Monitoring")) — check both, \
        \(relaunch). Laptop input is untouched.
        """

    public static let tapNotEnabled = """
        The event tap was created but could not be enabled: CGEvent.tapIsEnabled is still false after \
        CGEvent.tapEnable. Confirm \(appName) (\(bundleId)) is enabled in \
        \(settings("Input Monitoring")) and in \(settings("Accessibility")), \(relaunch). \
        Laptop input is untouched.
        """

    public static func cursorSetupFailed(_ detail: String) -> String {
        """
        Cursor capture setup failed, so control was not moved to the tablet: \(detail). The pointer \
        could not be taken away from the laptop with CGAssociateMouseAndMouseCursorPosition, which \
        needs \(appName) (\(bundleId)) enabled in \(settings("Accessibility")); check it in \
        \(settings("Input Monitoring")) too, \(relaunch). The laptop cursor has been left visible and \
        usable.
        """
    }

    public static func leaseDeadline(_ ms: Int) -> String {
        "the tablet did not acknowledge the lease within \(ms)ms: control stayed on the laptop"
    }

    public static func heartbeatLost(_ ms: Int) -> String {
        "no tablet acknowledgement for \(ms)ms: the heartbeat lease expired and control returned to the laptop"
    }

    public static let keysMustBeUp =
        "every key and mouse button must be released before control can move to the tablet"

    public static let edgeNotExposed =
        "the configured edge is shared with another Mac display, so it is a display boundary and not a portal"

    /// Secure input is a session-wide flag another process sets (a password
    /// field, the login window).  While it is on, a tap sees no keys at all, so
    /// control must not move to the tablet - but it is transient, so this is a
    /// refusal and a release, never a setup failure.
    public static let secureInputActive = """
        secure input is active: another process owns the keyboard \
        (IsSecureEventInputEnabled), so keys cannot be read. This clears by itself when whatever \
        asked for it - usually a focused password field or the login window - gives it up.
        """

    public static let secureInputTookOver =
        "secure input became active while control was on the tablet: another process took the "
        + "keyboard (IsSecureEventInputEnabled), so control returned to the laptop"

    public static func permissionLost(_ which: String) -> String {
        "\(which) was turned off while control was on the tablet: \(settings(which)) no longer "
        + "lists \(appName) as enabled, so control returned to the laptop. Re-enable it, \(relaunch)."
    }
}
