import SwiftUI

struct MonitorsView: View {
    @Environment(PagerStore.self) private var store
    @State private var showNew = false

    var body: some View {
        let failing = store.monitors.filter { $0.enabled && $0.state == "failing" }
        let healthy = store.monitors.filter { $0.enabled && $0.state == "ok" }
        let other = store.monitors.filter { !$0.enabled || ($0.state != "ok" && $0.state != "failing") }

        NavigationStack {
            List {
                if store.monitorsPhase == .loading && store.monitors.isEmpty {
                    Section { ProgressView().frame(maxWidth: .infinity) }
                }
                if !failing.isEmpty {
                    Section {
                        ForEach(failing) { link($0) }
                    } header: {
                        header("Failing", icon: "xmark.octagon.fill", color: .red)
                    }
                }
                if !healthy.isEmpty {
                    Section {
                        ForEach(healthy) { link($0) }
                    } header: {
                        header("Healthy", icon: "checkmark.circle.fill", color: .green)
                    }
                }
                if !other.isEmpty {
                    Section {
                        ForEach(other) { link($0) }
                    } header: {
                        header("Paused & pending", icon: "pause.circle.fill", color: .secondary)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .contentMargins(.bottom, 24, for: .scrollContent)
            .overlay {
                if store.monitorsPhase == .loaded && store.monitors.isEmpty {
                    ContentUnavailableView {
                        Label("No monitors", systemImage: "waveform.path.ecg")
                    } description: {
                        Text("Add HTTP checks, cron heartbeats, or Cloudflare metric thresholds. Webhook alerts from Cloudflare work without monitors.")
                    } actions: {
                        Button("Add monitor") { showNew = true }.buttonStyle(.borderedProminent)
                    }
                }
            }
            .navigationTitle("Monitors")
            .navigationDestination(for: Monitor.self) { MonitorDetailView(monitor: $0) }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showNew = true } label: { Image(systemName: "plus") }
                        .accessibilityLabel("Add monitor")
                }
            }
            .sheet(isPresented: $showNew) {
                MonitorEditorView(existing: nil) { store.replace($0) }
            }
            .refreshable { await store.refreshMonitors() }
        }
    }

    private func header(_ title: String, icon: String, color: Color) -> some View {
        Text("\(Text(Image(systemName: icon)).foregroundStyle(color)) \(title)")
    }

    private func link(_ m: Monitor) -> some View {
        NavigationLink(value: m) { MonitorRow(monitor: m) }
    }
}

struct MonitorRow: View {
    let monitor: Monitor
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: monitor.type.icon)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(monitor.stateColor)
                .frame(width: 34, height: 34)
                .background(monitor.stateColor.opacity(0.15), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(monitor.name).font(.body.weight(.semibold)).lineLimit(1)
                Text(monitor.lastMessage ?? (monitor.enabled ? "Not checked yet" : "Paused"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 4)
            if let checked = monitor.lastCheckedAt ?? monitor.lastHeartbeatAt {
                Text(checked.date.relative).font(.caption2).foregroundStyle(.tertiary).monospacedDigit()
            }
        }
        .padding(.vertical, 2)
        .opacity(monitor.enabled ? 1 : 0.55)
        .accessibilityElement(children: .combine)
    }
}

struct MonitorDetailView: View {
    @State var monitor: Monitor

    @EnvironmentObject private var model: AppModel
    @Environment(PagerStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var lastResult: CheckResult?
    @State private var running = false
    @State private var error: String?
    @State private var showEdit = false
    @State private var confirmDelete = false

    var body: some View {
        List {
            if let error {
                ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            }
            Section {
                HStack {
                    Circle().fill(monitor.stateColor).frame(width: 12, height: 12)
                    Text(monitor.enabled ? monitor.state.capitalized : "Paused").font(.headline)
                    Spacer()
                    SeverityBadge(severity: monitor.severity)
                }
                if let msg = monitor.lastMessage { Text(msg).font(.subheadline) }
                if let checked = monitor.lastCheckedAt {
                    LabeledContent("Last checked", value: checked.date.relative)
                }
                if let result = lastResult {
                    Label(result.message, systemImage: result.ok ? "checkmark.circle.fill" : "xmark.octagon.fill")
                        .foregroundStyle(result.ok ? Color.green : Color.red)
                }
                Button {
                    Task { await runNow() }
                } label: {
                    HStack {
                        Label(monitor.type == .heartbeat ? "Check status" : "Run check now", systemImage: "play.fill")
                        if running { Spacer(); ProgressView() }
                    }
                }
                .disabled(running)
            }

            if monitor.type == .heartbeat, let url = monitor.heartbeatUrl {
                Section {
                    Text(url).font(.caption.monospaced()).textSelection(.enabled)
                    Button { copyToPasteboard(url) } label: { Label("Copy ping URL", systemImage: "doc.on.doc") }
                    Button { copyToPasteboard("curl -fsS -m 10 --retry 3 \(url)") } label: { Label("Copy curl command", systemImage: "terminal") }
                    Button { copyToPasteboard("curl -fsS -m 10 --retry 3 \(url)/fail") } label: { Label("Copy failure URL command", systemImage: "xmark.octagon") }
                    if let last = monitor.lastHeartbeatAt {
                        LabeledContent("Last ping", value: last.date.relative)
                    }
                } header: {
                    Text("Heartbeat URL")
                } footer: {
                    Text("Hit this URL at the end of your job (GET or POST). If it isn't hit within \(monitor.intervalSeconds / 60) min plus the grace period, you get paged. Hit /fail to page immediately.")
                }
            }

            Section("Configuration") {
                LabeledContent("Type", value: monitor.type.label)
                LabeledContent(monitor.type == .heartbeat ? "Expected every" : "Check every", value: formatInterval(monitor.intervalSeconds))
                if monitor.type != .heartbeat {
                    LabeledContent("Alert after", value: "\(monitor.failureThreshold) failed check\(monitor.failureThreshold == 1 ? "" : "s")")
                }
                LabeledContent("Auto-resolve", value: monitor.autoResolve ? "Yes" : "No")
                if let service = monitor.service { LabeledContent("Service", value: service) }
                ForEach(monitor.config.keys.sorted(), id: \.self) { key in
                    if let v = monitor.config[key], v != .null {
                        LabeledContent(key.replacingOccurrences(of: "_", with: " ")) {
                            Text(v.stringValue ?? v.prettyPrinted).font(.caption.monospaced()).lineLimit(4)
                        }
                    }
                }
            }

            Section {
                Toggle("Enabled", isOn: Binding(get: { monitor.enabled }, set: { v in Task { await setEnabled(v) } }))
                Button("Edit") { showEdit = true }
                Button("Delete monitor", role: .destructive) { confirmDelete = true }
            }
        }
        .navigationTitle(monitor.name)
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showEdit) {
            MonitorEditorView(existing: monitor) { updated in
                monitor = updated
                store.replace(updated)
            }
        }
        .confirmationDialog("Delete \(monitor.name)?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { Task { await delete() } }
        }
    }

    private func formatInterval(_ s: Int) -> String {
        if s % 3600 == 0 { return "\(s / 3600) h" }
        if s % 60 == 0 { return "\(s / 60) min" }
        return "\(s) s"
    }

    private func runNow() async {
        guard let api = model.api else { return }
        running = true
        defer { running = false }
        do {
            let r = try await api.runMonitor(monitor.id)
            lastResult = r.result
            monitor = r.monitor
            store.replace(r.monitor)
            error = nil
            Haptics.success()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func setEnabled(_ enabled: Bool) async {
        guard let api = model.api else { return }
        do {
            monitor = try await api.setMonitorEnabled(monitor.id, enabled)
            store.replace(monitor)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func delete() async {
        guard let api = model.api else { return }
        do {
            try await api.deleteMonitor(monitor.id)
            store.removeMonitor(id: monitor.id)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
