import Foundation
import RM2ControlCore
import RM2ControlNative

// --------------------------------------------------------------------------
// The production transport.  Everything the capture loop calls here returns
// at once: the lease request, each event batch and the release are handed to a
// sender queue, and the answers are collected from state the sender has
// already written.  That is what makes the escape hotkey independent of the
// network and keeps the event-tap callback off HTTP, disk and locks it could
// wait on.
// --------------------------------------------------------------------------

final class LiveRelayTransport: RelayTransport {
    private let client: RelayHTTPS
    private let token: String
    private let deadlineMs: Int
    private let queueLimit: Int
    private let sender = DispatchQueue(label: "com.matrix.rm2control.sender")
    private let poller = DispatchQueue(label: "com.matrix.rm2control.status")
    private let lock = NSLock()

    private var pendingAcquire: AcquireOutcome?
    private var acquiring = false
    private var leaseAcknowledged: Set<String> = []
    /// The lease the relay last said this helper holds, from GET /input/status.
    private var heldLease: String?
    private var ready = false
    private var downReason = "the relay has not been polled yet"
    private var lastStatusMs = 0
    private var queued = 0
    private(set) var blockingCalls = 0
    private var stopped = false
    private var statusTimer: DispatchSourceTimer?

    init(client: RelayHTTPS, token: String, deadlineMs: Int, queueLimit: Int) {
        self.client = client
        self.token = token
        self.deadlineMs = deadlineMs
        self.queueLimit = queueLimit
    }

    /// Bounded polling of the relay's view of the tablet (<=250ms), which is
    /// also the lease heartbeat.
    func startStatusPolling(intervalMs: Int = 200) {
        let timer = DispatchSource.makeTimerSource(queue: poller)
        timer.schedule(deadline: .now(), repeating: .milliseconds(intervalMs))
        timer.setEventHandler { [weak self] in self?.pollStatusOnce() }
        timer.resume()
        statusTimer = timer
    }

    func stop() {
        lock.lock(); stopped = true; lock.unlock()
        statusTimer?.cancel()
        statusTimer = nil
    }

    private func pollStatusOnce() {
        let res = try? client.request(method: "GET", path: Routes.status, token: token)
        lock.lock(); defer { lock.unlock() }
        guard let res else {
            ready = false
            downReason = "the relay could not be reached"
            return
        }
        guard res.status == 200, let body = res.json else {
            ready = false
            downReason = res.status == 401 || res.status == 403
                ? "the input capability was revoked or refused by the relay (HTTP \(res.status))"
                : "the relay answered HTTP \(res.status)"
            return
        }
        ready = body["ready"] as? Bool ?? false
        downReason = ready ? "" : "the relay reports no live tablet offering input"
        lastStatusMs = Int(Date().timeIntervalSince1970 * 1000)
        // GET /input/status reports the lease in force as a string, together
        // with whether it is this helper's and whether the tablet is applying
        // it. A lease is only acknowledged when the relay says a live tablet
        // has it and that it belongs to us: holding a grant is not the same as
        // a tablet having picked it up.
        let mine = body["lease"] as? String
        heldLease = (mine?.isEmpty == false && (body["lease_is_mine"] as? Bool) != false) ? mine : nil
        if ready, let lease = body["lease"] as? String, !lease.isEmpty,
           (body["lease_is_mine"] as? Bool) != false {
            leaseAcknowledged.insert(lease)
        }
    }

    // ---- RelayTransport ----

    func requestLease(deviceTokenId: String, helper: String) {
        lock.lock()
        // The core only asks while control is on the laptop, so any lease this
        // helper still holds is one nobody is using: a grant that came back
        // after the core gave up waiting, or one left by an earlier run with
        // this capability. Left alone it blocks this tablet for good, so it is
        // released before the new request.
        var stale: [String] = []
        if case .granted(let g)? = pendingAcquire { stale.append(g.lease) }
        if let held = heldLease, !stale.contains(held) { stale.append(held) }
        pendingAcquire = nil
        acquiring = true
        lock.unlock()
        sender.async { [weak self] in
            guard let self else { return }
            for lease in stale {
                _ = try? self.client.request(method: "POST", path: Routes.release, token: self.token,
                                             body: ["lease": lease,
                                                    "reason": "an unused lease from this helper was cleared before a new one"])
            }
            let res = try? self.client.request(method: "POST", path: Routes.lease, token: self.token,
                                               body: ["device_token_id": deviceTokenId,
                                                      "helper": helper])
            self.lock.lock(); defer { self.lock.unlock() }
            self.acquiring = false
            guard let res else {
                self.pendingAcquire = .unreachable("the relay could not be reached to take a lease")
                return
            }
            guard res.status == 200, let body = res.json, let lease = body["lease"] as? String else {
                let detail = (res.json?["error"] as? String) ?? "HTTP \(res.status)"
                self.pendingAcquire = .refused("the relay refused the lease: \(detail)")
                return
            }
            // The leased application's own canvas, which the relay reports
            // from that tablet's status. There is no sensible default: a
            // helper that guessed portrait would map the whole lower part of
            // the portal edge off the end of a landscape app and have every
            // one of those moves refused. So a lease that does not say is
            // refused here, with the missing field named, and control stays
            // on the laptop.
            guard let geo = body["geometry"] as? [String: Any],
                  let gw = geo["w"] as? Int, let gh = geo["h"] as? Int,
                  gw > 0, gh > 0 else {
                self.pendingAcquire = .refused(
                    "the relay granted a lease without the tablet's geometry, so the pointer "
                    + "could not be placed: it reported \(body["geometry"] ?? "nothing")")
                return
            }
            let orientation = (body["orientation"] as? String) ?? ""
            self.pendingAcquire = .granted(LeaseGrant(
                lease: lease,
                generation: body["generation"] as? Int ?? 0,
                helper: body["helper"] as? String ?? helper,
                expiresInMs: body["expires_in_ms"] as? Int ?? self.deadlineMs,
                geometry: TabletGeometry(w: gw, h: gh, orientation: orientation)))
        }
    }

    func acquireResult() -> AcquireOutcome? {
        lock.lock(); defer { lock.unlock() }
        return pendingAcquire
    }

    func acknowledged(lease: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return ready && leaseAcknowledged.contains(lease)
    }

    func send(batch: [String: Any]) {
        lock.lock()
        if queued >= queueLimit {
            // Bounded: the core is told the transport is not keeping up rather
            // than silently dropping a key.
            downReason = "the outbound input queue is full (\(queued) batches, limit \(queueLimit))"
            ready = false
            lock.unlock()
            return
        }
        queued += 1
        lock.unlock()
        sender.async { [weak self] in
            guard let self else { return }
            let res = try? self.client.request(method: "POST", path: Routes.events,
                                               token: self.token, body: batch)
            self.lock.lock()
            self.queued -= 1
            if res == nil || !(200...299).contains(res!.status) {
                self.ready = false
                self.downReason = res == nil
                    ? "the transport send to the relay failed"
                    : "the relay rejected an input batch (HTTP \(res!.status))"
            }
            self.lock.unlock()
        }
    }

    func sendRelease(lease: String, reason: String) {
        lock.lock(); leaseAcknowledged.remove(lease); pendingAcquire = nil; lock.unlock()
        sender.async { [weak self] in
            guard let self else { return }
            _ = try? self.client.request(method: "POST", path: Routes.release, token: self.token,
                                         body: ["lease": lease, "reason": reason])
        }
    }

    func readiness() -> (ready: Bool, reason: String) {
        lock.lock(); defer { lock.unlock() }
        let now = Int(Date().timeIntervalSince1970 * 1000)
        if lastStatusMs > 0, now - lastStatusMs > deadlineMs {
            return (false, "the relay stopped answering: no status for \(now - lastStatusMs)ms")
        }
        return (ready, downReason)
    }
}

enum Routes {
    static let base = "/api/eink/v1"
    static let lease = base + "/input/lease"
    static let events = base + "/input/events"
    static let release = base + "/input/release"
    static let status = base + "/input/status"
}
