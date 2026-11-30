import SwiftUI

struct AlertsView: View {
    enum Mode: String, CaseIterable, Identifiable {
        case open = "Open", history = "History"
        var id: String { rawValue }
    }

    @Environment(PagerStore.self) private var store
    @EnvironmentObject private var push: PushManager
    @State private var mode: Mode = .open
    @State private var search = ""
    @State private var path: [String] = []
    @State private var actionError: String?
    @State private var confirmAckAll = false

    var body: some View {
        NavigationStack(path: $path) {
            ScrollViewReader { proxy in
            List {
                Section {
                    Picker("Show", selection: $mode) {
                        ForEach(Mode.allCases) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 4, trailing: 0))
                }
                if let message = actionError ?? (store.openAlerts.isEmpty && mode == .open ? nil : store.refreshError) {
                    ErrorBanner(message: message, retry: { actionError = nil; Task { await store.refresh() } })
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                }
                switch mode {
                case .open: openContent
                case .history: historyContent
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .contentMargins(.bottom, 24, for: .scrollContent)
            #if DEBUG
            .task(id: store.openAlerts.last?.id) {
                guard UserDefaults.standard.bool(forKey: "OPScrollToBottom"), let last = store.openAlerts.last?.id else { return }
                try? await Task.sleep(for: .milliseconds(500))
                withAnimation { proxy.scrollTo(last, anchor: .bottom) }
            }
            #endif
            }
            .navigationTitle("Alerts")
            .navigationDestination(for: String.self) { AlertDetailView(alertID: $0) }
            .searchable(text: $search, prompt: mode == .open ? "Filter open alerts" : "Search history")
            .refreshable {
                if mode == .open { await store.refresh() } else { await store.loadHistory(search: search) }
            }
            .toolbar {
                if mode == .open && store.triggeredCount > 1 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Ack all") { confirmAckAll = true }
                    }
                }
            }
            .confirmationDialog("Acknowledge \(store.triggeredCount) alerts?", isPresented: $confirmAckAll, titleVisibility: .visible) {
                Button("Acknowledge all") { run { try await store.acknowledgeAll() } }
            }
            .task(id: mode == .history ? search : nil) {
                guard mode == .history else { return }
                try? await Task.sleep(for: .milliseconds(350)) // debounce typing
                guard !Task.isCancelled else { return }
                await store.loadHistory(search: search)
            }
            .onChange(of: push.pendingAlertID) { _, id in open(id) }
            .onAppear {
                open(push.pendingAlertID)
                #if DEBUG
                if DebugLaunch.history { mode = .history }
                #endif
            }
            #if DEBUG
            .onChange(of: store.openAlerts.first?.id, initial: true) { _, first in
                guard first != nil, path.isEmpty, let target = DebugLaunch.openAlert else { return }
                open(target == "first" ? store.openAlerts.first?.id : target)
            }
            #endif
        }
    }

    // MARK: Open

    @ViewBuilder
    private var openContent: some View {
        let filtered = filter(store.openAlerts)
        let triggered = filtered.filter { $0.status == .triggered }
        let acknowledged = filtered.filter { $0.status == .acknowledged }

        if search.isEmpty {
            Section { StatusHeader() }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
        }

        if store.openAlerts.isEmpty && (store.alertsPhase == .idle || store.alertsPhase == .loading) {
            Section {
                ForEach(0..<3, id: \.self) { _ in AlertRow(alert: .placeholder).redacted(reason: .placeholder) }
            }
        } else if store.openAlerts.isEmpty && store.alertsPhase == .failed {
            Section {
                VStack(spacing: 12) {
                    emptyState("Can't reach your server", icon: "wifi.exclamationmark", color: .orange,
                               text: "OpenPager couldn't check for alerts. If the problem is on this phone's side, your server can still page you.")
                    Button("Try again") { Task { await store.refresh() } }
                        .buttonStyle(.borderedProminent)
                        .padding(.bottom, 16)
                }
                .frame(maxWidth: .infinity)
            }
        } else if filtered.isEmpty {
            Section {
                if search.isEmpty {
                    emptyState("All quiet", icon: "checkmark.seal.fill", color: .green, text: "Nothing needs your attention.")
                } else {
                    emptyState("No matches", icon: "magnifyingglass", color: .secondary, text: "No open alert matches “\(search)”.")
                }
            }
        } else {
            if !triggered.isEmpty {
                Section {
                    ForEach(triggered) { row($0) }
                } header: {
                    sectionHeader("Needs attention", count: triggered.count, color: .red)
                }
            }
            if !acknowledged.isEmpty {
                Section {
                    ForEach(acknowledged) { row($0) }
                } header: {
                    sectionHeader("Acknowledged", count: acknowledged.count, color: .orange)
                }
            }
        }
    }

    // MARK: History

    @ViewBuilder
    private var historyContent: some View {
        if store.historyPhase != .loaded && store.history.isEmpty {
            Section { ProgressView().frame(maxWidth: .infinity) }
        } else if store.history.isEmpty {
            Section { emptyState("No history", icon: "clock", color: .secondary, text: search.isEmpty ? "Resolved alerts show up here." : "Nothing matches “\(search)”.") }
        } else {
            ForEach(groupedByDay(store.history), id: \.title) { group in
                Section(group.title) {
                    ForEach(group.alerts) { row($0) }
                }
            }
            if store.historyNextBefore != nil {
                Section {
                    Button("Load more") { Task { await store.loadHistory(search: search, more: true) } }
                        .frame(maxWidth: .infinity)
                }
            }
        }
    }

    // MARK: Rows

    private func row(_ alert: PagerAlert) -> some View {
        NavigationLink(value: alert.id) { AlertRow(alert: alert) }
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                if alert.status == .triggered {
                    Button { run { try await store.acknowledge(alert.id) } } label: { Label("Ack", systemImage: "hand.raised.fill") }
                        .tint(.orange)
                }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if alert.isOpen {
                    Button { run { try await store.resolve(alert.id) } } label: { Label("Resolve", systemImage: "checkmark") }
                        .tint(.green)
                    Button { run { try await store.snooze(alert.id, minutes: 30) } } label: { Label("Snooze", systemImage: "moon.zzz.fill") }
                        .tint(.purple)
                }
            }
            .contextMenu { AlertActionsMenu(alert: alert, run: run) }
            .accessibilityAction(named: "Acknowledge") { run { try await store.acknowledge(alert.id) } }
            .accessibilityAction(named: "Resolve") { run { try await store.resolve(alert.id) } }
    }

    /// Inline text (not an HStack) so it wraps naturally at large Dynamic Type sizes.
    private func sectionHeader(_ title: String, count: Int, color: Color) -> some View {
        Text("\(Text(Image(systemName: "circle.fill")).foregroundStyle(color).font(.caption2)) \(title) \(Text("\(count)").foregroundStyle(.secondary))")
    }

    private func emptyState(_ title: String, icon: String, color: Color, text: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 40)).foregroundStyle(color)
            Text(title).font(.title3.bold())
            Text(text).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
    }

    // MARK: Helpers

    private func filter(_ alerts: [PagerAlert]) -> [PagerAlert] {
        let q = search.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return alerts }
        return alerts.filter {
            $0.title.localizedCaseInsensitiveContains(q) || $0.body.localizedCaseInsensitiveContains(q)
                || ($0.service?.localizedCaseInsensitiveContains(q) ?? false) || $0.source.localizedCaseInsensitiveContains(q)
        }
    }

    private struct DayGroup { let title: String; let alerts: [PagerAlert] }

    private func groupedByDay(_ alerts: [PagerAlert]) -> [DayGroup] {
        let cal = Calendar.current
        var groups: [DayGroup] = []
        for a in alerts {
            let d = (a.resolvedAt ?? a.createdAt).date
            let title = cal.isDateInToday(d) ? "Today" : cal.isDateInYesterday(d) ? "Yesterday" : d.formatted(.dateTime.weekday(.wide).month().day())
            if let last = groups.last, last.title == title {
                groups[groups.count - 1] = DayGroup(title: title, alerts: last.alerts + [a])
            } else {
                groups.append(DayGroup(title: title, alerts: [a]))
            }
        }
        return groups
    }

    private func open(_ id: String?) {
        guard let id else { return }
        mode = .open
        path = [id]
        push.pendingAlertID = nil
    }

    private func run(_ op: @escaping () async throws -> Void) {
        Haptics.tap()
        Task {
            do {
                try await op()
                actionError = nil
                Haptics.success()
            } catch {
                actionError = error.localizedDescription
                Haptics.warning()
            }
        }
    }
}

/// Summary at the top of the Alerts tab. Never claims "All clear" unless a fetch actually succeeded.
private struct StatusHeader: View {
    @Environment(PagerStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let triggered = store.triggeredCount
        let acked = store.openAlerts.count - triggered
        let failing = store.failingMonitorCount
        let unknown = store.openAlerts.isEmpty && store.alertsPhase != .loaded

        Card {
            HStack(alignment: .top, spacing: 14) {
                icon(triggered: triggered, unknown: unknown)
                VStack(alignment: .leading, spacing: 6) {
                    Text(title(triggered: triggered, unknown: unknown))
                        .font(.title3.bold())
                        .fixedSize(horizontal: false, vertical: true)
                    if acked > 0 || failing > 0 {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 6) { chips(acked: acked, failing: failing) }
                            VStack(alignment: .leading, spacing: 6) { chips(acked: acked, failing: failing) }
                        }
                    }
                    if let subtitle = subtitle {
                        Text(subtitle.text)
                            .font(.caption)
                            .foregroundStyle(subtitle.warning ? Color.orange : Color.secondary)
                    }
                }
                Spacer(minLength: 0)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func title(triggered: Int, unknown: Bool) -> String {
        if unknown { return store.alertsPhase == .failed ? "Status unknown" : "Checking…" }
        if triggered > 0 { return "\(triggered) need\(triggered == 1 ? "s" : "") attention" }
        return "All clear"
    }

    @ViewBuilder
    private func icon(triggered: Int, unknown: Bool) -> some View {
        Group {
            if unknown && store.alertsPhase != .failed {
                ProgressView()
            } else {
                Image(systemName: unknown ? "questionmark.circle.fill" : triggered > 0 ? "bell.badge.fill" : "checkmark.shield.fill")
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(unknown ? Color.orange : triggered > 0 ? Color.red : Color.green)
                    .symbolEffect(.pulse, isActive: triggered > 0)
            }
        }
        .frame(width: 40, height: 32)
    }

    @ViewBuilder
    private func chips(acked: Int, failing: Int) -> some View {
        let compact = dynamicTypeSize.isAccessibilitySize
        if acked > 0 { CountChip(count: acked, label: compact ? "acked" : "acknowledged", color: .orange) }
        if failing > 0 { CountChip(count: failing, label: compact ? "failing" : (failing == 1 ? "monitor failing" : "monitors failing"), color: .red) }
    }

    private var subtitle: (text: String, warning: Bool)? {
        guard let refreshed = store.lastRefreshed else {
            return store.alertsPhase == .failed ? ("Couldn't reach your server", true) : nil
        }
        if store.alertsPhase == .failed { return ("Couldn't refresh · last updated \(refreshed.relative)", true) }
        return ("Updated \(refreshed.relative)", false)
    }
}

struct AlertRow: View {
    let alert: PagerAlert

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            SeverityIcon(severity: alert.severity, muted: alert.status == .resolved)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(alert.title)
                        .font(.body.weight(.semibold))
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    if alert.occurrences > 1 {
                        Text("×\(alert.occurrences)")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.secondary.opacity(0.12), in: Capsule())
                    }
                }
                if !alert.body.isEmpty {
                    Text(alert.body).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
                HStack(spacing: 6) {
                    if alert.isSnoozed {
                        IconText("Snoozed", systemImage: "moon.zzz.fill").foregroundStyle(.purple)
                    } else if alert.status == .resolved {
                        IconText("Resolved in \(Fmt.duration(alert.openDuration))", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                    }
                    if let service = alert.service { Text(service).lineLimit(1).layoutPriority(-1) }
                    if alert.silenced { Image(systemName: "speaker.slash.fill") }
                    Spacer(minLength: 0)
                    Text(alert.createdAt.date.relative).monospacedDigit()
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityText)
    }

    private var accessibilityText: String {
        var parts = ["\(alert.severity.label) severity", alert.isSnoozed ? "snoozed" : alert.status.label, alert.title]
        if let s = alert.service { parts.append("service \(s)") }
        parts.append("started \(alert.createdAt.date.relative)")
        return parts.joined(separator: ", ")
    }
}

/// Shared actions for an alert (context menu, detail screen "More" menu).
struct AlertActionsMenu: View {
    let alert: PagerAlert
    let run: (@escaping () async throws -> Void) -> Void
    @Environment(PagerStore.self) private var store

    var body: some View {
        if alert.status == .triggered {
            Button { run { try await store.acknowledge(alert.id) } } label: { Label("Acknowledge", systemImage: "hand.raised.fill") }
        }
        if alert.status == .acknowledged {
            Button { run { try await store.unacknowledge(alert.id) } } label: { Label("Resume paging", systemImage: "bell.fill") }
        }
        if alert.isOpen {
            Menu {
                ForEach([15, 30, 60, 120, 240, 480], id: \.self) { m in
                    Button(m < 60 ? "\(m) minutes" : "\(m / 60) hour\(m == 60 ? "" : "s")") { run { try await store.snooze(alert.id, minutes: m) } }
                }
            } label: { Label("Snooze", systemImage: "moon.zzz.fill") }
            Button { run { try await store.resolve(alert.id) } } label: { Label("Resolve", systemImage: "checkmark.circle.fill") }
        }
        Divider()
        Button { copyToPasteboard(alert.title) } label: { Label("Copy title", systemImage: "doc.on.doc") }
    }
}

extension PagerAlert {
    /// Used for loading skeletons.
    static let placeholder = PagerAlert(
        id: UUID().uuidString, dedupKey: "", status: .triggered, severity: .high,
        title: "Loading alert title here", body: "Loading the alert body text for this row", source: "openpager",
        service: "service", links: [], details: [:], monitorId: nil, occurrences: 1, notifyCount: 1, silenced: false,
        createdAt: .now, updatedAt: .now, lastOccurredAt: .now, lastNotifiedAt: nil, acknowledgedAt: nil,
        resolvedAt: nil, snoozedUntil: nil
    )
}
