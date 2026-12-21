import CryptoKit
import Foundation
import Network
import RM2ControlCore
import Security

// --------------------------------------------------------------------------
// The laptop's connection to the Mac Studio's Matrix.  The helper never talks
// to the tablet: it holds an `input`-scoped capability against the Studio's
// relay, which fans the events out to whichever tablet app is live, over the
// home LAN or through the travel gateway.
//
// TLS is verified against the pinned certificate, for the configured peer
// name, with the leaf's SHA-256 checked against the pin.  There is no
// plaintext fallback: a URL that is not https is refused outright.
// --------------------------------------------------------------------------

public struct RelayEndpoint {
    public var url: String
    public var certPem: String?
    public var serverName: String?
    public var pinSha256: String?

    public init(url: String, certPem: String? = nil, serverName: String? = nil,
                pinSha256: String? = nil) {
        self.url = url; self.certPem = certPem
        self.serverName = serverName; self.pinSha256 = pinSha256
    }
}

public enum RelayError: Error, CustomStringConvertible {
    case insecureURL(String)
    case badURL(String)
    case tls(String)
    case io(String)

    public var description: String {
        switch self {
        case .insecureURL(let s):
            return "the relay URL \(s) is not https: refusing to connect, there is no insecure fallback"
        case .badURL(let s):
            return "the relay URL \(s) could not be parsed"
        case .tls(let s):
            return "the relay's TLS certificate was not accepted: \(s)"
        case .io(let s):
            return "the relay connection failed: \(s)"
        }
    }
}

public struct RelayResponse {
    public var status: Int
    public var body: Data
    public var json: [String: Any]? {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    }
}

public final class RelayHTTPS {
    public let endpoint: RelayEndpoint
    private let host: String
    private let port: UInt16
    private let timeout: TimeInterval
    private let queue = DispatchQueue(label: "com.matrix.rm2control.tls")

    public init(endpoint: RelayEndpoint, timeoutMs: Int = 10000) throws {
        self.endpoint = endpoint
        self.timeout = Double(timeoutMs) / 1000.0
        let raw = endpoint.url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.lowercased().hasPrefix("https://") else { throw RelayError.insecureURL(raw) }
        guard let comps = URLComponents(string: raw), let h = comps.host else {
            throw RelayError.badURL(raw)
        }
        self.host = h
        self.port = UInt16(comps.port ?? 443)
    }

    /// The peer name TLS is verified against: the configured name when the
    /// endpoint was pinned with one (the Studio's certificate name, which is
    /// not the dialled address when reached over the tailnet or a gateway),
    /// otherwise the host.
    public var peerName: String { endpoint.serverName ?? host }

    public func request(method: String, path: String, token: String?,
                        body: [String: Any]? = nil) throws -> RelayResponse {
        var payload = Data()
        if let body {
            payload = try JSONSerialization.data(withJSONObject: body)
        }
        var head = "\(method) \(path) HTTP/1.1\r\n"
        head += "Host: \(peerName)\r\n"
        head += "Connection: close\r\n"
        head += "Accept: application/json\r\n"
        // The capability only ever travels in a header: never in the URL,
        // where it would land in logs and proxies.
        if let token { head += "Authorization: Bearer \(token)\r\n" }
        if body != nil {
            head += "Content-Type: application/json\r\n"
            head += "Content-Length: \(payload.count)\r\n"
        }
        head += "\r\n"
        var request = Data(head.utf8)
        request.append(payload)
        let raw = try exchange(request)
        return try parse(raw)
    }

    // ---- TLS ----

    private func tlsOptions() throws -> NWProtocolTLS.Options {
        let options = NWProtocolTLS.Options()
        let sec = options.securityProtocolOptions
        sec_protocol_options_set_tls_server_name(sec, peerName)
        sec_protocol_options_set_min_tls_protocol_version(sec, .TLSv12)
        let anchors = try Self.certificates(fromPEM: endpoint.certPem)
        let expectedPin = endpoint.pinSha256?.lowercased()
        let name = peerName
        let pinned = !anchors.isEmpty || expectedPin != nil
        let failure = TLSFailure()
        sec_protocol_options_set_verify_block(sec, { _, trustRef, complete in
            let trust: SecTrust = sec_trust_copy_ref(trustRef).takeRetainedValue()

            guard pinned else {
                // No pinning configured: this is an ordinary publicly trusted
                // relay, so the strictest standard check applies — system
                // anchors and Apple's SSL policy for the peer name.
                SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, name as CFString))
                var err: CFError?
                guard SecTrustEvaluateWithError(trust, &err) else {
                    failure.set("not trusted for the peer name \(name): "
                                + ((err as Error?).map { "\($0)" } ?? "unknown trust failure"))
                    complete(false)
                    return
                }
                complete(true)
                return
            }

            // Pinned.  Matrix's own certificate (scripts/matrix-eink setup-tls)
            // is a self-signed CA certificate used directly as the server
            // certificate, which Apple's SSL policy refuses on key-usage
            // grounds whatever the name is.  So the three things that actually
            // bind this connection are checked here, each on its own, each
            // fatal: the exact certificate, that it chains to the configured
            // anchor and is in date, and that it is for the configured peer
            // name.  There is no path through this block that accepts less.
            guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
                  let leaf = chain.first else {
                failure.set("the relay presented no certificate to check against the pin")
                complete(false)
                return
            }

            // 1. the exact certificate
            if let expectedPin {
                let der = SecCertificateCopyData(leaf) as Data
                let got = SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
                guard got == expectedPin else {
                    failure.set("certificate pin mismatch: the relay presented \(got) but the "
                                + "configured pin_sha256 is \(expectedPin)")
                    complete(false)
                    return
                }
            }

            // 2. it chains to the configured certificate, and is in date
            if !anchors.isEmpty {
                SecTrustSetAnchorCertificates(trust, anchors as CFArray)
                SecTrustSetAnchorCertificatesOnly(trust, true)
            }
            SecTrustSetPolicies(trust, SecPolicyCreateBasicX509())
            var err: CFError?
            guard SecTrustEvaluateWithError(trust, &err) else {
                failure.set("the relay's certificate is not trusted: it does not chain to the "
                            + "configured cert_pem, or it is out of date: "
                            + ((err as Error?).map { "\($0)" } ?? "unknown trust failure"))
                complete(false)
                return
            }

            // 3. it is for the peer name we dialled
            let presented = Self.dnsNames(of: leaf)
            guard Self.name(name, matchesAnyOf: presented) else {
                failure.set("the relay's certificate is not valid for the configured peer name "
                            + "\(name): it names \(presented.isEmpty ? "no DNS name" : presented.joined(separator: ", "))")
                complete(false)
                return
            }
            complete(true)
        }, queue)
        self.lastFailure = failure
        return options
    }

    private var lastFailure: TLSFailure?

    final class TLSFailure {
        private let lock = NSLock()
        private var message: String?
        func set(_ s: String) { lock.lock(); if message == nil { message = s }; lock.unlock() }
        var value: String? { lock.lock(); defer { lock.unlock() }; return message }
    }

    /// The DNS names a certificate is for: its subjectAltName DNS entries,
    /// falling back to the common name only when it carries no DNS SAN at all.
    static func dnsNames(of cert: SecCertificate) -> [String] {
        var names: [String] = []
        var err: Unmanaged<CFError>?
        if let values = SecCertificateCopyValues(cert, [kSecOIDSubjectAltName] as CFArray,
                                                 &err) as? [String: Any],
           let san = values[kSecOIDSubjectAltName as String] as? [String: Any],
           let entries = san["value"] as? [[String: Any]] {
            for entry in entries {
                guard let label = entry["label"] as? String, label == "DNS Name",
                      let value = entry["value"] as? String else { continue }
                names.append(value.lowercased())
            }
        }
        if names.isEmpty {
            var cn: CFString?
            SecCertificateCopyCommonName(cert, &cn)
            if let cn = cn as String? { names.append(cn.lowercased()) }
        }
        return names
    }

    /// RFC 6125 style matching: exact, or one leading wildcard label.
    static func name(_ wanted: String, matchesAnyOf patterns: [String]) -> Bool {
        let want = wanted.lowercased()
        for pattern in patterns {
            if pattern == want { return true }
            guard pattern.hasPrefix("*.") else { continue }
            let suffix = String(pattern.dropFirst(1))          // ".example.test"
            guard want.hasSuffix(suffix) else { continue }
            let head = String(want.dropLast(suffix.count))
            // A wildcard covers exactly one label, and never an empty one.
            if !head.isEmpty && !head.contains(".") { return true }
        }
        return false
    }

    public static func certificates(fromPEM pem: String?) throws -> [SecCertificate] {
        guard let pem, !pem.isEmpty else { return [] }
        var out: [SecCertificate] = []
        var current: [String] = []
        var inside = false
        for line in pem.split(separator: "\n", omittingEmptySubsequences: false) {
            let l = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if l.hasPrefix("-----BEGIN CERTIFICATE") { inside = true; current = []; continue }
            if l.hasPrefix("-----END CERTIFICATE") {
                inside = false
                let b64 = current.joined()
                guard let der = Data(base64Encoded: b64),
                      let cert = SecCertificateCreateWithData(nil, der as CFData) else {
                    throw RelayError.tls("a certificate in the configured cert_pem could not be read")
                }
                out.append(cert)
                continue
            }
            if inside { current.append(l) }
        }
        guard !out.isEmpty else {
            throw RelayError.tls("the configured cert_pem holds no certificate")
        }
        return out
    }

    // ---- one request/response over one connection ----

    private func exchange(_ request: Data) throws -> Data {
        let params = NWParameters(tls: try tlsOptions(), tcp: NWProtocolTCP.Options())
        let endpointHost = NWEndpoint.Host(host)
        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            throw RelayError.badURL("port \(port)")
        }
        let conn = NWConnection(host: endpointHost, port: nwPort, using: params)
        let ready = DispatchSemaphore(value: 0)
        let done = DispatchSemaphore(value: 0)
        var failed: Error?
        var received = Data()

        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                ready.signal()
            case .failed(let err):
                if failed == nil { failed = err }
                ready.signal(); done.signal()
            case .cancelled:
                ready.signal(); done.signal()
            case .waiting(let err):
                // A refused or unreachable port: do not sit here until the
                // deadline, there is nothing to wait for.
                if failed == nil { failed = err }
                ready.signal(); done.signal()
            default:
                break
            }
        }
        conn.start(queue: queue)
        defer { conn.cancel() }
        if ready.wait(timeout: .now() + timeout) == .timedOut {
            throw RelayError.io("timed out after \(Int(timeout * 1000))ms establishing TLS to "
                                + "\(peerName)")
        }
        if let failed { throw translate(failed) }

        conn.send(content: request, completion: .contentProcessed { err in
            if let err, failed == nil { failed = err; done.signal() }
        })

        func pump() {
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, complete, err in
                if let data { received.append(data) }
                if let err { if failed == nil { failed = err }; done.signal(); return }
                if complete { done.signal(); return }
                if Self.isComplete(received) { done.signal(); return }
                pump()
            }
        }
        pump()
        if done.wait(timeout: .now() + timeout) == .timedOut, received.isEmpty {
            throw RelayError.io("timed out after \(Int(timeout * 1000))ms waiting for the relay")
        }
        if received.isEmpty, let failed { throw translate(failed) }
        if received.isEmpty { throw RelayError.io("the relay closed the connection with no answer") }
        return received
    }

    private func translate(_ err: Error) -> RelayError {
        if let tlsDetail = lastFailure?.value {
            return .tls(tlsDetail)
        }
        let text = "\(err)"
        if text.contains("-9") || text.lowercased().contains("tls")
            || text.lowercased().contains("handshake") || text.lowercased().contains("certificate") {
            return .tls("the TLS handshake with \(peerName) failed: \(text)")
        }
        return .io(text)
    }

    static func isComplete(_ data: Data) -> Bool {
        guard let headerEnd = find(data, Data("\r\n\r\n".utf8)) else { return false }
        let header = String(decoding: data[..<headerEnd], as: UTF8.self)
        let bodyStart = headerEnd + 4
        for line in header.split(separator: "\r\n") {
            let parts = line.split(separator: ":", maxSplits: 1)
            guard parts.count == 2,
                  parts[0].trimmingCharacters(in: .whitespaces).lowercased() == "content-length",
                  let n = Int(parts[1].trimmingCharacters(in: .whitespaces)) else { continue }
            return data.count - bodyStart >= n
        }
        return false
    }

    static func find(_ haystack: Data, _ needle: Data) -> Int? {
        guard needle.count <= haystack.count else { return nil }
        let bytes = [UInt8](haystack), pat = [UInt8](needle)
        if pat.isEmpty { return nil }
        for i in 0...(bytes.count - pat.count) where Array(bytes[i..<(i + pat.count)]) == pat {
            return i
        }
        return nil
    }

    private func parse(_ raw: Data) throws -> RelayResponse {
        guard let headerEnd = Self.find(raw, Data("\r\n\r\n".utf8)) else {
            throw RelayError.io("the relay's answer had no complete header")
        }
        let header = String(decoding: raw[..<headerEnd], as: UTF8.self)
        guard let statusLine = header.split(separator: "\r\n").first,
              let code = statusLine.split(separator: " ").dropFirst().first,
              let status = Int(code) else {
            throw RelayError.io("the relay's status line could not be read")
        }
        var body = raw[(headerEnd + 4)...]
        if header.lowercased().contains("transfer-encoding: chunked") {
            body = Data(Self.dechunk(Data(body)))[...]
        }
        return RelayResponse(status: status, body: Data(body))
    }

    static func dechunk(_ data: Data) -> Data {
        var out = Data()
        var rest = data
        while let crlf = find(rest, Data("\r\n".utf8)) {
            let sizeText = String(decoding: rest[..<crlf], as: UTF8.self)
                .split(separator: ";").first.map(String.init) ?? ""
            guard let size = Int(sizeText.trimmingCharacters(in: .whitespaces), radix: 16),
                  size > 0 else { break }
            let start = crlf + 2
            guard rest.count >= start + size else { break }
            out.append(rest[start..<(start + size)])
            let next = start + size + 2
            guard rest.count > next else { break }
            rest = Data(rest[next...])
        }
        return out
    }
}
