import Foundation
import SwiftUI

// MARK: - Helpers

/// Server timestamps are unix epoch milliseconds.
typealias EpochMillis = Int64

extension EpochMillis {
    var date: Date { Date(timeIntervalSince1970: TimeInterval(self) / 1000) }
    var seconds: TimeInterval { TimeInterval(self) / 1000 }
    static var now: EpochMillis { EpochMillis(Date().timeIntervalSince1970 * 1000) }
}

/// Arbitrary JSON (alert details, monitor config).
enum JSONValue: Codable, Hashable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n): try c.encode(n)
        case .bool(let b): try c.encode(b)
        case .object(let o): try c.encode(o)
        case .array(let a): try c.encode(a)
        case .null: try c.encodeNil()
        }
    }

    var stringValue: String? {
        switch self {
        case .string(let s): return s
        case .number(let n): return Int64(exactly: n).map { String($0) } ?? String(n)
        case .bool(let b): return b ? "true" : "false"
        default: return nil
        }
    }

    var doubleValue: Double? {
        switch self {
        case .number(let n): return n
        case .string(let s): return Double(s)
        default: return nil
        }
    }

    var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    /// Pretty-printed JSON for display.
    var prettyPrinted: String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? enc.encode(self), let s = String(data: data, encoding: .utf8) else { return "" }
        return s
    }
}

// MARK: - Enums

enum Severity: String, Codable, CaseIterable, Identifiable, Comparable {
    case critical, high, warning, info

    var id: String { rawValue }
    var label: String { rawValue.capitalized }

    var color: Color {
        switch self {
        case .critical: return .red
        case .high: return .orange
        case .warning: return .yellow
        case .info: return .blue
        }
    }

    var icon: String {
        switch self {
        case .critical: return "exclamationmark.octagon.fill"
        case .high: return "exclamationmark.triangle.fill"
        case .warning: return "exclamationmark.circle.fill"
        case .info: return "info.circle.fill"
        }
    }

    private var rank: Int { Severity.allCases.count - (Severity.allCases.firstIndex(of: self) ?? 0) }
    static func < (lhs: Severity, rhs: Severity) -> Bool { lhs.rank < rhs.rank }
}

enum AlertStatus: String, Codable, CaseIterable {
    case triggered, acknowledged, resolved

    var label: String { rawValue.capitalized }
    var color: Color {
        switch self {
        case .triggered: return .red
        case .acknowledged: return .orange
        case .resolved: return .green
        }
    }
}

// MARK: - Alerts

struct AlertLink: Codable, Hashable {
    let label: String
    let url: String
}

struct PagerAlert: Codable, Identifiable, Hashable {
    let id: String
    let dedupKey: String
    var status: AlertStatus
    let severity: Severity
    let title: String
    let body: String
    let source: String
    let service: String?
    let links: [AlertLink]
    let details: [String: JSONValue]
    let monitorId: String?
    let occurrences: Int
    var notifyCount: Int
    let silenced: Bool
    let createdAt: EpochMillis
    var updatedAt: EpochMillis
    let lastOccurredAt: EpochMillis
    let lastNotifiedAt: EpochMillis?
    var acknowledgedAt: EpochMillis?
    var resolvedAt: EpochMillis?
    var snoozedUntil: EpochMillis?

    enum CodingKeys: String, CodingKey {
        case id, status, severity, title, body, source, service, links, details, occurrences, silenced
        case dedupKey = "dedup_key"
        case monitorId = "monitor_id"
        case notifyCount = "notify_count"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case lastOccurredAt = "last_occurred_at"
        case lastNotifiedAt = "last_notified_at"
        case acknowledgedAt = "acknowledged_at"
        case resolvedAt = "resolved_at"
        case snoozedUntil = "snoozed_until"
    }

    var isSnoozed: Bool {
        guard let s = snoozedUntil else { return false }
        return s.date > Date()
    }

    var isOpen: Bool { status != .resolved }

    /// How long the incident has been (or was) open.
    var openDuration: TimeInterval {
        ((resolvedAt ?? EpochMillis(Date().timeIntervalSince1970 * 1000)) - createdAt).seconds
    }
}

struct AlertEvent: Codable, Identifiable, Hashable {
    let id: Int
    let alertId: String
    let createdAt: EpochMillis
    let type: String
    let message: String
    let actor: String

    enum CodingKeys: String, CodingKey {
        case id, type, message, actor
        case alertId = "alert_id"
        case createdAt = "created_at"
    }

    var icon: String {
        switch type {
        case "triggered": return "bell.fill"
        case "notified", "repeated": return "iphone.radiowaves.left.and.right"
        case "acknowledged": return "hand.raised.fill"
        case "unacknowledged": return "arrow.uturn.backward"
        case "resolved", "resolve_notified": return "checkmark.circle.fill"
        case "snoozed": return "moon.zzz.fill"
        case "unsnoozed": return "alarm.fill"
        case "deduplicated": return "square.stack.3d.up.fill"
        case "silenced": return "speaker.slash.fill"
        case "throttled": return "tortoise.fill"
        case "note": return "text.bubble.fill"
        default: return "circle.fill"
        }
    }
}

struct AlertListResponse: Codable {
    let alerts: [PagerAlert]
    let nextBefore: EpochMillis?
    enum CodingKeys: String, CodingKey {
        case alerts
        case nextBefore = "next_before"
    }
}

struct AlertDetailResponse: Codable {
    let alert: PagerAlert
    let events: [AlertEvent]
}

struct AlertResponse: Codable {
    let alert: PagerAlert
}

struct Summary: Codable {
    let triggered: Int
    let acknowledged: Int
    let monitorsFailing: Int
    let monitorsTotal: Int
    enum CodingKeys: String, CodingKey {
        case triggered, acknowledged
        case monitorsFailing = "monitors_failing"
        case monitorsTotal = "monitors_total"
    }
}

// MARK: - Server config & devices

struct ServerConfig: Codable {
    let version: String
    let baseUrl: String
    /// "direct", "relay" or "none".
    let pushMode: String
    let pushConfigured: Bool
    /// Set in direct mode only; must equal this app's bundle id.
    let apnsBundleId: String?
    let relayUrl: String?
    let cloudflareApiConfigured: Bool
    let cloudflareAccountId: String?
    enum CodingKeys: String, CodingKey {
        case version
        case baseUrl = "base_url"
        case pushMode = "push_mode"
        case pushConfigured = "push_configured"
        case apnsBundleId = "apns_bundle_id"
        case relayUrl = "relay_url"
        case cloudflareApiConfigured = "cloudflare_api_configured"
        case cloudflareAccountId = "cloudflare_account_id"
    }
}

struct Device: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let environment: String
    let enabled: Bool
    let createdAt: EpochMillis
    let lastSeenAt: EpochMillis
    let lastError: String?
    let tokenSuffix: String?
    let encrypted: Bool?
    enum CodingKeys: String, CodingKey {
        case id, name, environment, enabled, encrypted
        case createdAt = "created_at"
        case lastSeenAt = "last_seen_at"
        case lastError = "last_error"
        case tokenSuffix = "token_suffix"
    }
}

struct DevicesResponse: Codable { let devices: [Device] }

// MARK: - Monitors

enum MonitorType: String, Codable, CaseIterable, Identifiable {
    case http
    case heartbeat
    case cfWorker = "cf_worker"
    case cfZoneHttp = "cf_zone_http"
    case cfAnalyticsEngine = "cf_analytics_engine"
    case cfGraphql = "cf_graphql"

    var id: String { rawValue }
    var label: String {
        switch self {
        case .http: return "HTTP check"
        case .heartbeat: return "Heartbeat (cron / job)"
        case .cfWorker: return "Cloudflare Worker metrics"
        case .cfZoneHttp: return "Cloudflare zone HTTP errors"
        case .cfAnalyticsEngine: return "Analytics Engine SQL"
        case .cfGraphql: return "Cloudflare GraphQL (custom)"
        }
    }
    var icon: String {
        switch self {
        case .http: return "globe"
        case .heartbeat: return "waveform.path.ecg"
        case .cfWorker: return "cloud.fill"
        case .cfZoneHttp: return "network"
        case .cfAnalyticsEngine: return "chart.bar.xaxis"
        case .cfGraphql: return "curlybraces"
        }
    }
}

struct Monitor: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let type: MonitorType
    let config: [String: JSONValue]
    let enabled: Bool
    let intervalSeconds: Int
    let failureThreshold: Int
    let recoveryThreshold: Int
    let severity: Severity
    let service: String?
    let autoResolve: Bool
    let state: String
    let consecutiveFailures: Int
    let lastCheckedAt: EpochMillis?
    let lastValue: Double?
    let lastMessage: String?
    let heartbeatUrl: String?
    let lastHeartbeatAt: EpochMillis?

    enum CodingKeys: String, CodingKey {
        case id, name, type, config, enabled, severity, service, state
        case intervalSeconds = "interval_seconds"
        case failureThreshold = "failure_threshold"
        case recoveryThreshold = "recovery_threshold"
        case autoResolve = "auto_resolve"
        case consecutiveFailures = "consecutive_failures"
        case lastCheckedAt = "last_checked_at"
        case lastValue = "last_value"
        case lastMessage = "last_message"
        case heartbeatUrl = "heartbeat_url"
        case lastHeartbeatAt = "last_heartbeat_at"
    }

    var stateColor: Color {
        if !enabled { return .gray }
        switch state {
        case "ok": return .green
        case "failing": return .red
        default: return .gray
        }
    }
}

struct MonitorsResponse: Codable { let monitors: [Monitor] }
struct MonitorResponse: Codable { let monitor: Monitor }

struct CheckResult: Codable {
    let ok: Bool
    let message: String
    let value: Double?
}

struct RunMonitorResponse: Codable {
    let result: CheckResult
    let monitor: Monitor
}

/// Body for creating/updating a monitor.
struct MonitorInput: Encodable {
    var name: String
    var type: MonitorType
    var config: [String: JSONValue]
    var enabled: Bool
    var intervalSeconds: Int
    var failureThreshold: Int
    var recoveryThreshold: Int
    var severity: Severity
    /// Empty string clears the service.
    var service: String
    var autoResolve: Bool

    enum CodingKeys: String, CodingKey {
        case name, type, config, enabled, severity, service
        case intervalSeconds = "interval_seconds"
        case failureThreshold = "failure_threshold"
        case recoveryThreshold = "recovery_threshold"
        case autoResolve = "auto_resolve"
    }
}

// MARK: - Silences

struct SilenceMatcher: Codable, Hashable {
    var service: String?
    var source: String?
    var severity: Severity?
    var monitorId: String?
    var titleContains: String?

    enum CodingKeys: String, CodingKey {
        case service, source, severity
        case monitorId = "monitor_id"
        case titleContains = "title_contains"
    }

    var summary: String {
        var parts: [String] = []
        if let service { parts.append("service = \(service)") }
        if let source { parts.append("source = \(source)") }
        if let severity { parts.append("severity = \(severity.rawValue)") }
        if let titleContains { parts.append("title contains \"\(titleContains)\"") }
        if monitorId != nil { parts.append("one monitor") }
        return parts.isEmpty ? "Everything" : parts.joined(separator: ", ")
    }
}

struct Silence: Codable, Identifiable, Hashable {
    let id: String
    let comment: String
    let matcher: SilenceMatcher
    let startsAt: EpochMillis
    let endsAt: EpochMillis
    enum CodingKeys: String, CodingKey {
        case id, comment, matcher
        case startsAt = "starts_at"
        case endsAt = "ends_at"
    }
}

struct SilencesResponse: Codable { let silences: [Silence] }

struct SilenceInput: Encodable {
    var comment: String
    var durationMinutes: Int
    var matcher: SilenceMatcher
    enum CodingKeys: String, CodingKey {
        case comment, matcher
        case durationMinutes = "duration_minutes"
    }
}

// MARK: - Integration keys

struct IntegrationKey: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let keyPrefix: String
    let defaultSeverity: Severity
    let defaultService: String?
    let createdAt: EpochMillis
    let lastUsedAt: EpochMillis?
    enum CodingKeys: String, CodingKey {
        case id, name
        case keyPrefix = "key_prefix"
        case defaultSeverity = "default_severity"
        case defaultService = "default_service"
        case createdAt = "created_at"
        case lastUsedAt = "last_used_at"
    }
}

struct IntegrationKeysResponse: Codable { let keys: [IntegrationKey] }

struct CreatedIntegrationKey: Codable {
    let key: IntegrationKey
    let secret: String
    let endpoints: [String: String]
}

// MARK: - Settings

enum InterruptionLevel: String, Codable, CaseIterable, Identifiable {
    case critical
    case timeSensitive = "time-sensitive"
    case active
    case passive

    var id: String { rawValue }
    var label: String {
        switch self {
        case .critical: return "Critical (bypasses silent & DND)"
        case .timeSensitive: return "Time-sensitive (breaks Focus)"
        case .active: return "Normal"
        case .passive: return "Silent"
        }
    }
}

struct PagerSettings: Codable, Equatable {
    struct Escalation: Codable, Equatable {
        var enabled: Bool
        var repeatIntervalMinutes: Int
        var maxRepeats: Int
        var severities: [Severity]
        enum CodingKeys: String, CodingKey {
            case enabled, severities
            case repeatIntervalMinutes = "repeat_interval_minutes"
            case maxRepeats = "max_repeats"
        }
    }

    struct QuietHours: Codable, Equatable {
        var enabled: Bool
        var start: String
        var end: String
        var timezone: String
        var minSeverity: Severity
        enum CodingKeys: String, CodingKey {
            case enabled, start, end, timezone
            case minSeverity = "min_severity"
        }
    }

    var escalation: Escalation
    var quietHours: QuietHours
    var routing: [String: InterruptionLevel]
    var criticalAlertsEnabled: Bool
    var criticalVolume: Double
    var sound: String
    var notifyOnResolve: Bool
    var maxPushesPerMinute: Int

    enum CodingKeys: String, CodingKey {
        case escalation, routing, sound
        case quietHours = "quiet_hours"
        case criticalAlertsEnabled = "critical_alerts_enabled"
        case criticalVolume = "critical_volume"
        case notifyOnResolve = "notify_on_resolve"
        case maxPushesPerMinute = "max_pushes_per_minute"
    }
}

struct SettingsResponse: Codable { let settings: PagerSettings }

struct OkResponse: Codable { let ok: Bool? }
