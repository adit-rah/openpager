import Foundation
import Observation

/// Single source of truth for alerts and monitors, shared by every screen.
///
/// Performance notes:
/// - Cached to disk, so the app shows the last known state instantly on launch.
/// - Concurrent refreshes are coalesced into one request.
/// - Actions (ack/resolve/snooze) update the UI immediately and roll back on failure.
/// - `@Observable` means views only re-render for the properties they actually read.
@MainActor
@Observable
final class PagerStore {
    enum Phase: Equatable {
        /// Nothing fetched yet (and nothing cached).
        case idle
        case loading
        /// The data on screen came from a successful fetch (or the cache of one).
        case loaded
        /// The last fetch failed. Data on screen, if any, may be stale.
        case failed
    }

    // MARK: State

    private(set) var openAlerts: [PagerAlert] = []
    private(set) var history: [PagerAlert] = []
    private(set) var historyNextBefore: EpochMillis?
    private(set) var monitors: [Monitor] = []

    private(set) var alertsPhase: Phase = .idle
    private(set) var historyPhase: Phase = .idle
    private(set) var monitorsPhase: Phase = .idle
    private(set) var lastRefreshed: Date?
    /// Last refresh error. Cached data stays visible underneath it.
    var refreshError: String?

    @ObservationIgnored var api: APIClient? {
        didSet {
            if oldValue?.credentials != api?.credentials { reset(loadCacheFor: api?.credentials) }
        }
    }

    @ObservationIgnored private var alertsTask: Task<Void, Never>?
    @ObservationIgnored private var monitorsTask: Task<Void, Never>?

    // MARK: Derived

    var triggered: [PagerAlert] { openAlerts.filter { $0.status == .triggered } }
    var acknowledged: [PagerAlert] { openAlerts.filter { $0.status == .acknowledged } }
    var triggeredCount: Int { openAlerts.reduce(0) { $0 + ($1.status == .triggered ? 1 : 0) } }
    var failingMonitorCount: Int { monitors.reduce(0) { $0 + ($1.enabled && $1.state == "failing" ? 1 : 0) } }

    func alert(id: String) -> PagerAlert? {
        openAlerts.first { $0.id == id } ?? history.first { $0.id == id }
    }

    // MARK: Loading

    /// Refreshes open alerts and monitors. Safe to call often: in-flight requests are shared.
    func refresh() async {
        async let a: Void = refreshAlerts()
        async let m: Void = refreshMonitors()
        _ = await (a, m)
    }

    func refreshAlerts() async {
        if let alertsTask { return await alertsTask.value }
        guard let api else { return }
        let task = Task { @MainActor in
            if openAlerts.isEmpty { alertsPhase = .loading }
            do {
                let r = try await api.alerts(status: "open", limit: 200)
                openAlerts = Self.sorted(r.alerts)
                alertsPhase = .loaded
                refreshError = nil
                lastRefreshed = Date()
                PushManager.shared.setBadge(triggeredCount)
                saveCache()
            } catch is CancellationError {
            } catch {
                refreshError = error.localizedDescription
                alertsPhase = .failed
            }
        }
        alertsTask = task
        await task.value
        alertsTask = nil
    }

    func refreshMonitors() async {
        if let monitorsTask { return await monitorsTask.value }
        guard let api else { return }
        let task = Task { @MainActor in
            if monitors.isEmpty { monitorsPhase = .loading }
            do {
                monitors = try await api.monitors()
                monitorsPhase = .loaded
                saveCache()
            } catch {
                monitorsPhase = .failed
            }
        }
        monitorsTask = task
        await task.value
        monitorsTask = nil
    }

    /// Resolved alerts, newest first, searchable server-side.
    func loadHistory(search: String = "", more: Bool = false) async {
        guard let api else { return }
        if !more { historyPhase = history.isEmpty ? .loading : historyPhase }
        do {
            let r = try await api.alerts(status: "resolved", search: search, before: more ? historyNextBefore : nil, limit: 50)
            history = more ? history + r.alerts : r.alerts
            historyNextBefore = r.nextBefore
            historyPhase = .loaded
        } catch {
            refreshError = error.localizedDescription
            historyPhase = .loaded
        }
    }

    // MARK: Actions (optimistic)

    func acknowledge(_ id: String) async throws {
        try await mutate(id, optimistic: { a in
            a.status = .acknowledged
            a.acknowledgedAt = a.acknowledgedAt ?? .now
            a.snoozedUntil = nil
        }) { try await $0.acknowledge(id) }
    }

    func unacknowledge(_ id: String) async throws {
        try await mutate(id, optimistic: { a in
            a.status = .triggered
            a.acknowledgedAt = nil
            a.snoozedUntil = nil
        }) { try await $0.unacknowledge(id) }
    }

    func snooze(_ id: String, minutes: Int) async throws {
        try await mutate(id, optimistic: { a in
            a.status = .acknowledged
            a.acknowledgedAt = a.acknowledgedAt ?? .now
            a.snoozedUntil = .now + EpochMillis(minutes) * 60_000
        }) { try await $0.snooze(id, minutes: minutes) }
    }

    func resolve(_ id: String) async throws {
        try await mutate(id, optimistic: { a in
            a.status = .resolved
            a.resolvedAt = .now
            a.snoozedUntil = nil
        }) { try await $0.resolve(id) }
    }

    func acknowledgeAll() async throws {
        guard let api else { return }
        let before = openAlerts
        openAlerts = openAlerts.map { a in
            var a = a
            if a.status == .triggered { a.status = .acknowledged; a.acknowledgedAt = .now }
            return a
        }
        PushManager.shared.setBadge(0)
        do {
            try await api.acknowledgeAll()
        } catch {
            openAlerts = before
            PushManager.shared.setBadge(triggeredCount)
            throw error
        }
        await refreshAlerts()
    }

    /// Insert or replace an alert returned by the server (e.g. from the detail screen).
    func upsert(_ alert: PagerAlert) {
        if let i = openAlerts.firstIndex(where: { $0.id == alert.id }) {
            if alert.isOpen { openAlerts[i] = alert } else { openAlerts.remove(at: i); history.insert(alert, at: 0) }
        } else if let i = history.firstIndex(where: { $0.id == alert.id }) {
            history[i] = alert
        } else if alert.isOpen {
            openAlerts.append(alert)
        }
        openAlerts = Self.sorted(openAlerts)
        PushManager.shared.setBadge(triggeredCount)
    }

    private func mutate(
        _ id: String,
        optimistic change: (inout PagerAlert) -> Void,
        request: (APIClient) async throws -> PagerAlert
    ) async throws {
        guard let api else { return }
        let snapshotOpen = openAlerts
        let snapshotHistory = history
        if var a = alert(id: id) {
            change(&a)
            upsert(a)
        }
        PushManager.shared.clearDelivered(alertID: id)
        do {
            upsert(try await request(api))
            saveCache()
        } catch {
            openAlerts = snapshotOpen
            history = snapshotHistory
            PushManager.shared.setBadge(triggeredCount)
            throw error
        }
    }

    /// Most severe first, then newest. A pager should always show the worst problem at the top.
    static func sorted(_ alerts: [PagerAlert]) -> [PagerAlert] {
        alerts.sorted { a, b in
            a.severity != b.severity ? a.severity > b.severity : a.createdAt > b.createdAt
        }
    }

    // MARK: Monitors

    func replace(_ monitor: Monitor) {
        if let i = monitors.firstIndex(where: { $0.id == monitor.id }) { monitors[i] = monitor } else { monitors.append(monitor) }
    }

    func removeMonitor(id: String) {
        monitors.removeAll { $0.id == id }
    }

    // MARK: Disk cache

    private struct Cache: Codable {
        let server: String
        let openAlerts: [PagerAlert]
        let monitors: [Monitor]
        let savedAt: Date
    }

    @ObservationIgnored private var saveTask: Task<Void, Never>?

    private nonisolated static var cacheURL: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("openpager-cache.json")
    }

    private func saveCache() {
        guard let server = api?.credentials.serverURL.absoluteString else { return }
        let cache = Cache(server: server, openAlerts: openAlerts, monitors: monitors, savedAt: Date())
        saveTask?.cancel()
        saveTask = Task.detached(priority: .utility) {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, let data = try? JSONEncoder().encode(cache) else { return }
            try? data.write(to: Self.cacheURL, options: .atomic)
        }
    }

    private func reset(loadCacheFor credentials: Credentials?) {
        openAlerts = []
        history = []
        historyNextBefore = nil
        monitors = []
        alertsPhase = .idle
        historyPhase = .idle
        monitorsPhase = .idle
        refreshError = nil
        guard let credentials else {
            try? FileManager.default.removeItem(at: Self.cacheURL)
            return
        }
        if let data = try? Data(contentsOf: Self.cacheURL),
           let cache = try? JSONDecoder().decode(Cache.self, from: data),
           cache.server == credentials.serverURL.absoluteString {
            openAlerts = Self.sorted(cache.openAlerts)
            monitors = cache.monitors
            lastRefreshed = cache.savedAt
            alertsPhase = .loaded
            monitorsPhase = .loaded
        }
    }
}
