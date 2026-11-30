import SwiftUI

struct AlertDetailView: View {
    let alertID: String

    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @Environment(PagerStore.self) private var store
    @State private var fetched: PagerAlert?
    @State private var events: [AlertEvent] = []
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var working = false
    @State private var showNote = false
    @State private var note = ""
    @State private var showDetails = false

    /// Prefer the store's copy (updated optimistically), fall back to what we fetched.
    private var alert: PagerAlert? { store.alert(id: alertID) ?? fetched }

    var body: some View {
        Group {
            if let alert {
                content(alert)
            } else if let loadError {
                ContentUnavailableView("Couldn't load alert", systemImage: "exclamationmark.triangle", description: Text(loadError))
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Alert")
        .navigationBarTitleDisplayMode(.inline)
        // One floating bar is enough: hide the tab bar so the action bar sits in the thumb zone.
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            if let alert {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        AlertActionsMenu(alert: alert, run: perform)
                        Button { showNote = true } label: { Label("Add note", systemImage: "text.bubble") }
                        Button { copyToPasteboard(alert.dedupKey) } label: { Label("Copy dedup key", systemImage: "number") }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
        }
        .task { await load() }
        .refreshable { await load() }
        .onChange(of: push.refreshTick) { _, _ in Task { await load() } }
        .alert("Add note", isPresented: $showNote) {
            TextField("What's happening?", text: $note)
            Button("Cancel", role: .cancel) { note = "" }
            Button("Add") {
                let message = note
                note = ""
                perform {
                    guard let api = model.api else { return }
                    try await api.addNote(alertID, message: message)
                }
            }
        }
    }

    private func content(_ alert: PagerAlert) -> some View {
        List {
            if let message = actionError {
                ErrorBanner(message: message).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            }
            Section { header(alert) }

            if !alert.links.isEmpty {
                Section {
                    ForEach(alert.links, id: \.self) { link in
                        if let url = URL(string: link.url) {
                            Link(destination: url) {
                                Label(link.label, systemImage: "arrow.up.right.square")
                            }
                        }
                    }
                }
            }

            Section {
                info("Source", alert.source)
                if let service = alert.service { info("Service", service) }
                info("Started", alert.createdAt.date.formatted(date: .abbreviated, time: .shortened))
                if alert.occurrences > 1 {
                    info("Occurrences", "\(alert.occurrences) · last \(alert.lastOccurredAt.date.relative)")
                }
                info("Pages sent", "\(alert.notifyCount)")
                if let ack = alert.acknowledgedAt { info("Acknowledged", ack.date.relative) }
                if let resolved = alert.resolvedAt { info("Resolved", resolved.date.relative) }
                if !alert.details.isEmpty {
                    DisclosureGroup("Details", isExpanded: $showDetails) {
                        Text(JSONValue.object(alert.details).prettyPrinted)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }

            if !events.isEmpty {
                Section("Timeline") {
                    ForEach(Array(events.reversed().enumerated()), id: \.element.id) { index, e in
                        TimelineRow(event: e, isLast: index == events.count - 1)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .safeAreaInset(edge: .bottom) {
            if alert.isOpen { actionBar(alert) }
        }
    }

    // MARK: Header

    private func header(_ alert: PagerAlert) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                SeverityBadge(severity: alert.severity)
                StatusBadge(status: alert.status, snoozed: alert.isSnoozed)
                if alert.silenced {
                    IconText("Silenced", systemImage: "speaker.slash.fill").font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            Text(alert.title)
                .font(.title2.bold())
                .fixedSize(horizontal: false, vertical: true)
            if !alert.body.isEmpty {
                Text(alert.body).font(.body).foregroundStyle(.secondary).textSelection(.enabled)
            }
            HStack(spacing: 16) {
                IconText(alert.isOpen ? "Open for \(Fmt.duration(alert.openDuration))" : "Lasted \(Fmt.duration(alert.openDuration))", systemImage: "clock")
                if let snooze = alert.snoozedUntil, alert.isSnoozed {
                    IconText("Snoozed until \(snooze.date.formatted(date: .omitted, time: .shortened))", systemImage: "moon.zzz").foregroundStyle(.purple)
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        .padding(.vertical, 6)
    }

    private func info(_ label: String, _ value: String) -> some View {
        LabeledContent(label) { Text(value).multilineTextAlignment(.trailing) }
    }

    // MARK: Sticky actions

    private func actionBar(_ alert: PagerAlert) -> some View {
        HStack(spacing: 10) {
            if alert.status == .triggered {
                primaryButton("Acknowledge", icon: "hand.raised.fill", tint: .orange) { try await store.acknowledge(alert.id) }
            } else {
                primaryButton("Resolve", icon: "checkmark.circle.fill", tint: .green) { try await store.resolve(alert.id) }
            }
            Menu {
                ForEach([30, 60, 120, 240, 480], id: \.self) { m in
                    Button(m < 60 ? "\(m) minutes" : "\(m / 60) hour\(m == 60 ? "" : "s")") { perform { try await store.snooze(alert.id, minutes: m) } }
                }
            } label: {
                secondaryLabel(icon: "moon.zzz.fill")
            }
            .tint(.purple)
            .buttonStyle(.bordered)
            .accessibilityLabel("Snooze")
            if alert.status == .triggered {
                Button { perform { try await store.resolve(alert.id) } } label: {
                    secondaryLabel(icon: "checkmark")
                }
                .tint(.green)
                .buttonStyle(.bordered)
                .accessibilityLabel("Resolve")
            }
        }
        .fixedSize(horizontal: false, vertical: true) // equal heights
        .controlSize(.large)
        .disabled(working)
        .padding(.horizontal)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(.bar)
    }

    private func primaryButton(_ title: String, icon: String, tint: Color, action: @escaping () async throws -> Void) -> some View {
        Button { perform(action) } label: {
            IconText(title, systemImage: icon, spacing: 6)
                .font(.headline)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .tint(tint)
    }

    private func secondaryLabel(icon: String) -> some View {
        Image(systemName: icon)
            .font(.headline)
            .frame(width: 30)
            .frame(maxHeight: .infinity)
    }

    // MARK: Data

    private func load() async {
        guard let api = model.api else { return }
        do {
            let r = try await api.alert(alertID)
            fetched = r.alert
            events = r.events
            store.upsert(r.alert)
            loadError = nil
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func perform(_ op: @escaping () async throws -> Void) {
        working = true
        Haptics.tap()
        Task {
            defer { working = false }
            do {
                try await op()
                actionError = nil
                Haptics.success()
                await load()
            } catch {
                actionError = error.localizedDescription
                Haptics.warning()
            }
        }
    }
}

private struct TimelineRow: View {
    let event: AlertEvent
    let isLast: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 0) {
                Image(systemName: event.icon)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(color)
                    .frame(width: 26, height: 26)
                    .background(color.opacity(0.22), in: Circle())
                if !isLast {
                    Rectangle().fill(Color.secondary.opacity(0.25)).frame(width: 2).frame(maxHeight: .infinity)
                }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(event.message.isEmpty ? event.type.capitalized : event.message)
                    .font(.subheadline)
                    .fixedSize(horizontal: false, vertical: true)
                Text("\(event.createdAt.date.formatted(date: .omitted, time: .shortened)) · \(event.actor)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(.bottom, isLast ? 0 : 6)
        }
        .accessibilityElement(children: .combine)
    }

    private var color: Color {
        switch event.type {
        case "triggered", "unsnoozed": return .red
        case "acknowledged", "snoozed": return .orange
        case "resolved", "resolve_notified": return .green
        case "notified", "repeated": return .blue
        case "throttled", "silenced": return .gray
        default: return .secondary
        }
    }
}
