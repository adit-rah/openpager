import SwiftUI

struct AlertsView: View {
    enum Filter: String, CaseIterable, Identifiable {
        case open, resolved, all
        var id: String { rawValue }
        var label: String { rawValue.capitalized }
    }

    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @State private var filter: Filter = .open
    @State private var search = ""
    @State private var alerts: [PagerAlert] = []
    @State private var nextBefore: EpochMillis?
    @State private var loading = false
    @State private var error: String?
    @State private var path: [String] = []

    private var triggeredCount: Int { alerts.filter { $0.status == .triggered }.count }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let error {
                    ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
                if !alerts.isEmpty || loading {
                    ForEach(alerts) { alert in
                        NavigationLink(value: alert.id) { AlertRow(alert: alert) }
                            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                if alert.status == .triggered {
                                    Button { act { try await $0.acknowledge(alert.id) } } label: { Label("Ack", systemImage: "hand.raised.fill") }
                                        .tint(.orange)
                                }
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                if alert.status != .resolved {
                                    Button { act { try await $0.resolve(alert.id) } } label: { Label("Resolve", systemImage: "checkmark") }
                                        .tint(.green)
                                    Button { act { try await $0.snooze(alert.id, minutes: 30) } } label: { Label("Snooze", systemImage: "moon.zzz.fill") }
                                        .tint(.purple)
                                }
                            }
                    }
                    if nextBefore != nil {
                        Button("Load more") { Task { await load(more: true) } }
                            .frame(maxWidth: .infinity)
                    }
                }
            }
            .overlay {
                if alerts.isEmpty && !loading && error == nil {
                    ContentUnavailableView {
                        Label(filter == .open ? "All quiet" : "No alerts", systemImage: filter == .open ? "checkmark.seal.fill" : "tray")
                    } description: {
                        Text(filter == .open ? "Nothing needs your attention." : "Nothing matches.")
                    }
                }
            }
            .navigationTitle("Alerts")
            .navigationDestination(for: String.self) { id in AlertDetailView(alertID: id) }
            .searchable(text: $search, prompt: "Search title, body, service")
            .onSubmit(of: .search) { Task { await load() } }
            .onChange(of: search) { _, new in if new.isEmpty { Task { await load() } } }
            .refreshable { await load() }
            .safeAreaInset(edge: .top) {
                Picker("Filter", selection: $filter) {
                    ForEach(Filter.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .padding(.bottom, 6)
                .background(.bar)
            }
            .toolbar {
                if triggeredCount > 1 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Ack all") { act { try await $0.acknowledgeAll() } }
                    }
                }
            }
            .onChange(of: filter) { _, _ in Task { await load() } }
            .onChange(of: push.refreshTick) { _, _ in Task { await load() } }
            .onChange(of: push.pendingAlertID) { _, id in openPending(id) }
            .onAppear { openPending(push.pendingAlertID) }
            .task(id: filter) {
                // Poll while visible, as a backstop for missed pushes.
                while !Task.isCancelled {
                    await load()
                    try? await Task.sleep(for: .seconds(30))
                }
            }
        }
    }

    private func openPending(_ id: String?) {
        guard let id else { return }
        path = [id]
        push.pendingAlertID = nil
    }

    private func load(more: Bool = false) async {
        guard let api = model.api else { return }
        loading = true
        defer { loading = false }
        do {
            let r = try await api.alerts(status: filter.rawValue, search: search, before: more ? nextBefore : nil)
            alerts = more ? alerts + r.alerts : r.alerts
            nextBefore = r.nextBefore
            error = nil
            if let s = try? await api.summary() { push.setBadge(s.triggered) }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func act(_ op: @escaping (APIClient) async throws -> Void) {
        guard let api = model.api else { return }
        Task {
            do {
                try await op(api)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } catch {
                self.error = error.localizedDescription
            }
            await load()
        }
    }
}

struct AlertRow: View {
    let alert: PagerAlert

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            RoundedRectangle(cornerRadius: 2)
                .fill(alert.status == .resolved ? Color.secondary.opacity(0.4) : alert.severity.color)
                .frame(width: 4)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(alert.title)
                        .font(.headline)
                        .lineLimit(2)
                        .strikethrough(alert.status == .resolved, color: .secondary)
                    Spacer()
                    if alert.occurrences > 1 {
                        Text("×\(alert.occurrences)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                if !alert.body.isEmpty {
                    Text(alert.body).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
                HStack(spacing: 6) {
                    StatusBadge(status: alert.status, snoozed: alert.isSnoozed)
                    if let service = alert.service {
                        Text(service).font(.caption).foregroundStyle(.secondary)
                    }
                    if alert.silenced {
                        Image(systemName: "speaker.slash.fill").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Text(alert.createdAt.date.relative).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.vertical, 4)
    }
}
