import SwiftUI

struct AlertDetailView: View {
    let alertID: String

    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @State private var alert: PagerAlert?
    @State private var events: [AlertEvent] = []
    @State private var error: String?
    @State private var working = false
    @State private var showNote = false
    @State private var note = ""

    var body: some View {
        List {
            if let error {
                ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            }
            if let alert {
                header(alert)
                actions(alert)
                if !alert.links.isEmpty {
                    Section("Links") {
                        ForEach(alert.links, id: \.self) { link in
                            if let url = URL(string: link.url) {
                                Link(destination: url) { Label(link.label, systemImage: "arrow.up.right.square") }
                            }
                        }
                    }
                }
                Section("Info") {
                    LabeledContent("Source", value: alert.source)
                    if let service = alert.service { LabeledContent("Service", value: service) }
                    LabeledContent("Started", value: alert.createdAt.date.formatted(date: .abbreviated, time: .standard))
                    if alert.occurrences > 1 {
                        LabeledContent("Occurrences", value: "\(alert.occurrences) (last \(alert.lastOccurredAt.date.relative))")
                    }
                    LabeledContent("Pages sent", value: "\(alert.notifyCount)")
                    if let ack = alert.acknowledgedAt { LabeledContent("Acknowledged", value: ack.date.relative) }
                    if let snooze = alert.snoozedUntil, alert.isSnoozed {
                        LabeledContent("Snoozed until", value: snooze.date.formatted(date: .omitted, time: .shortened))
                    }
                    if let res = alert.resolvedAt { LabeledContent("Resolved", value: res.date.relative) }
                    LabeledContent("Dedup key") {
                        Text(alert.dedupKey).font(.caption.monospaced()).lineLimit(1).truncationMode(.middle)
                    }
                    .contextMenu { Button("Copy") { copyToPasteboard(alert.dedupKey) } }
                }
                if !alert.details.isEmpty {
                    Section("Details") {
                        Text(JSONValue.object(alert.details).prettyPrinted)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                    }
                }
                Section("Timeline") {
                    ForEach(events.reversed()) { e in
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: e.icon).foregroundStyle(.secondary).frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(e.message.isEmpty ? e.type.capitalized : e.message).font(.subheadline)
                                Text("\(e.createdAt.date.formatted(date: .omitted, time: .standard)) · \(e.actor)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("Alert")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
        .onChange(of: push.refreshTick) { _, _ in Task { await load() } }
        .alert("Add note", isPresented: $showNote) {
            TextField("What's happening?", text: $note)
            Button("Cancel", role: .cancel) { note = "" }
            Button("Add") {
                let message = note
                note = ""
                perform { try await $0.addNote(alertID, message: message) }
            }
        }
    }

    @ViewBuilder
    private func header(_ alert: PagerAlert) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    SeverityBadge(severity: alert.severity)
                    StatusBadge(status: alert.status, snoozed: alert.isSnoozed)
                    if alert.silenced {
                        Label("Silenced", systemImage: "speaker.slash.fill").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Text(alert.title).font(.title2.bold())
                if !alert.body.isEmpty {
                    Text(alert.body).font(.body).textSelection(.enabled)
                }
            }
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private func actions(_ alert: PagerAlert) -> some View {
        Section {
            if alert.status == .triggered {
                Button {
                    perform { try await $0.acknowledge(alertID) }
                } label: {
                    Label("Acknowledge", systemImage: "hand.raised.fill").font(.headline)
                }
                .tint(.orange)
            }
            if alert.status == .acknowledged {
                Button { perform { try await $0.unacknowledge(alertID) } } label: {
                    Label("Un-acknowledge (resume paging)", systemImage: "arrow.uturn.backward")
                }
            }
            if alert.status != .resolved {
                Menu {
                    ForEach([15, 30, 60, 120, 240, 480], id: \.self) { m in
                        Button(m < 60 ? "\(m) minutes" : "\(m / 60) hour\(m == 60 ? "" : "s")") {
                            perform { try await $0.snooze(alertID, minutes: m) }
                        }
                    }
                } label: {
                    Label("Snooze…", systemImage: "moon.zzz.fill")
                }
                Button {
                    perform { try await $0.resolve(alertID) }
                } label: {
                    Label("Resolve", systemImage: "checkmark.circle.fill")
                }
                .tint(.green)
            }
            Button { showNote = true } label: { Label("Add note", systemImage: "text.bubble") }
        }
        .disabled(working)
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            let r = try await api.alert(alertID)
            alert = r.alert
            events = r.events
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func perform(_ op: @escaping (APIClient) async throws -> Void) {
        guard let api = model.api else { return }
        working = true
        Task {
            defer { working = false }
            do {
                try await op(api)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                push.clearDelivered(alertID: alertID)
                await load()
                if let s = try? await api.summary() { push.setBadge(s.triggered) }
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
