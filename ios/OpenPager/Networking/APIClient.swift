import Foundation

struct APIError: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { status > 0 ? "\(message) (HTTP \(status))" : message }
}

/// Typed client for the OpenPager Worker API.
struct APIClient {
    let credentials: Credentials
    var session: URLSession = .shared

    // MARK: Core

    private static let decoder = JSONDecoder()
    private struct ErrorBody: Decodable { let error: String }
    private struct Empty: Encodable {}

    func request<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], body: (any Encodable)? = nil) async throws -> T {
        var components = URLComponents(url: credentials.serverURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { components.queryItems = query }
        var req = URLRequest(url: components.url!)
        req.httpMethod = method
        req.timeoutInterval = 20
        req.setValue("Bearer \(credentials.apiToken)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        } else if method != "GET" && method != "DELETE" {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = Data("{}".utf8)
        }

        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw APIError(status: 0, message: "Can't reach server: \(error.localizedDescription)")
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error ?? HTTPURLResponse.localizedString(forStatusCode: status)
            throw APIError(status: status, message: msg)
        }
        do {
            return try Self.decoder.decode(T.self, from: data)
        } catch {
            throw APIError(status: status, message: "Unexpected response from server: \(error)")
        }
    }

    // MARK: Server

    func config() async throws -> ServerConfig { try await request("GET", "v1/config") }
    func summary() async throws -> Summary { try await request("GET", "v1/summary") }

    // MARK: Devices

    struct RegisterDevice: Encodable {
        let token: String
        let name: String
        let environment: String
        /// Base64 AES-256 key; the server end-to-end encrypts notification text with it.
        let push_key: String
    }

    @discardableResult
    func registerDevice(token: String, name: String, environment: String, pushKey: String) async throws -> OkResponse {
        try await request("POST", "v1/devices", body: RegisterDevice(token: token, name: name, environment: environment, push_key: pushKey))
    }

    func devices() async throws -> [Device] {
        let r: DevicesResponse = try await request("GET", "v1/devices")
        return r.devices
    }

    func deleteDevice(_ id: String) async throws {
        let _: OkResponse = try await request("DELETE", "v1/devices/\(id)")
    }

    // MARK: Alerts

    func alerts(status: String, search: String? = nil, before: EpochMillis? = nil, limit: Int = 50) async throws -> AlertListResponse {
        var q = [URLQueryItem(name: "status", value: status), URLQueryItem(name: "limit", value: String(limit))]
        if let search, !search.isEmpty { q.append(URLQueryItem(name: "q", value: search)) }
        if let before { q.append(URLQueryItem(name: "before", value: String(before))) }
        return try await request("GET", "v1/alerts", query: q)
    }

    func alert(_ id: String) async throws -> AlertDetailResponse { try await request("GET", "v1/alerts/\(id)") }

    @discardableResult
    func acknowledge(_ id: String) async throws -> PagerAlert {
        let r: AlertResponse = try await request("POST", "v1/alerts/\(id)/acknowledge")
        return r.alert
    }

    @discardableResult
    func unacknowledge(_ id: String) async throws -> PagerAlert {
        let r: AlertResponse = try await request("POST", "v1/alerts/\(id)/unacknowledge")
        return r.alert
    }

    @discardableResult
    func resolve(_ id: String, note: String? = nil) async throws -> PagerAlert {
        struct Body: Encodable { let note: String? }
        let r: AlertResponse = try await request("POST", "v1/alerts/\(id)/resolve", body: Body(note: note))
        return r.alert
    }

    @discardableResult
    func snooze(_ id: String, minutes: Int) async throws -> PagerAlert {
        struct Body: Encodable { let minutes: Int }
        let r: AlertResponse = try await request("POST", "v1/alerts/\(id)/snooze", body: Body(minutes: minutes))
        return r.alert
    }

    func addNote(_ id: String, message: String) async throws {
        struct Body: Encodable { let message: String }
        let _: OkResponse = try await request("POST", "v1/alerts/\(id)/notes", body: Body(message: message))
    }

    func acknowledgeAll() async throws {
        struct R: Decodable { let acknowledged: Int }
        let _: R = try await request("POST", "v1/alerts/acknowledge-all")
    }

    func sendTestPage(severity: Severity) async throws {
        struct Body: Encodable { let severity: Severity }
        let _: AlertResponse = try await request("POST", "v1/test", body: Body(severity: severity))
    }

    // MARK: Monitors

    func monitors() async throws -> [Monitor] {
        let r: MonitorsResponse = try await request("GET", "v1/monitors")
        return r.monitors
    }

    func createMonitor(_ input: MonitorInput) async throws -> Monitor {
        let r: MonitorResponse = try await request("POST", "v1/monitors", body: input)
        return r.monitor
    }

    func updateMonitor(_ id: String, _ input: MonitorInput) async throws -> Monitor {
        let r: MonitorResponse = try await request("PATCH", "v1/monitors/\(id)", body: input)
        return r.monitor
    }

    func setMonitorEnabled(_ id: String, _ enabled: Bool) async throws -> Monitor {
        struct Body: Encodable { let enabled: Bool }
        let r: MonitorResponse = try await request("PATCH", "v1/monitors/\(id)", body: Body(enabled: enabled))
        return r.monitor
    }

    func deleteMonitor(_ id: String) async throws {
        let _: OkResponse = try await request("DELETE", "v1/monitors/\(id)")
    }

    func runMonitor(_ id: String) async throws -> RunMonitorResponse {
        try await request("POST", "v1/monitors/\(id)/run")
    }

    // MARK: Silences

    func silences() async throws -> [Silence] {
        let r: SilencesResponse = try await request("GET", "v1/silences")
        return r.silences
    }

    func createSilence(_ input: SilenceInput) async throws {
        struct R: Decodable { let silence: Silence }
        let _: R = try await request("POST", "v1/silences", body: input)
    }

    func deleteSilence(_ id: String) async throws {
        let _: OkResponse = try await request("DELETE", "v1/silences/\(id)")
    }

    // MARK: Integration keys

    func integrationKeys() async throws -> [IntegrationKey] {
        let r: IntegrationKeysResponse = try await request("GET", "v1/integration-keys")
        return r.keys
    }

    func createIntegrationKey(name: String, defaultSeverity: Severity, defaultService: String?) async throws -> CreatedIntegrationKey {
        struct Body: Encodable {
            let name: String
            let default_severity: Severity
            let default_service: String?
        }
        return try await request("POST", "v1/integration-keys", body: Body(name: name, default_severity: defaultSeverity, default_service: defaultService))
    }

    func deleteIntegrationKey(_ id: String) async throws {
        let _: OkResponse = try await request("DELETE", "v1/integration-keys/\(id)")
    }

    // MARK: Settings

    func settings() async throws -> PagerSettings {
        let r: SettingsResponse = try await request("GET", "v1/settings")
        return r.settings
    }

    func saveSettings(_ s: PagerSettings) async throws -> PagerSettings {
        let r: SettingsResponse = try await request("PUT", "v1/settings", body: s)
        return r.settings
    }
}
