import SwiftUI
import UserNotifications

struct SettingsView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @State private var settings: PagerSettings?
    @State private var saved: PagerSettings?
    @State private var saveState: SaveState = .idle
    @State private var error: String?
    @State private var testSeverity: Severity = .critical
    @State private var testStatus: String?
    @State private var confirmSignOut = false

    enum SaveState: Equatable { case idle, saving, saved, failed }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
            Form {
                if let error {
                    Section { ErrorBanner(message: error, retry: { Task { await load() } }) }
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                }
                SetupChecklist()
                testSection
                if settings != nil {
                    Section {
                        NavigationLink {
                            PagingSettingsView(settings: bound)
                        } label: {
                            settingsLink("Escalation", icon: "bell.and.waves.left.and.right", color: .red, detail: escalationSummary)
                        }
                        NavigationLink {
                            DeliverySettingsView(settings: bound)
                        } label: {
                            settingsLink("Delivery & sound", icon: "speaker.wave.3.fill", color: .blue, detail: settings?.criticalAlertsEnabled == true ? "Critical" : nil)
                        }
                    } header: {
                        Text("Paging")
                    } footer: {
                        Text("Escalation includes re-paging and quiet hours.")
                    }
                }
                Section("Manage") {
                    NavigationLink { SilencesView() } label: { settingsLink("Maintenance windows", icon: "speaker.slash.fill", color: .purple) }
                    NavigationLink { IntegrationKeysView() } label: { settingsLink("Integrations & keys", icon: "key.horizontal.fill", color: .orange) }
                    NavigationLink { DevicesView() } label: { settingsLink("Devices", icon: "iphone", color: .gray) }
                }
                serverSection
                Section {
                    Link(destination: URL(string: "https://github.com/adit-rah/openpager")!) {
                        settingsLink("Source code & docs", icon: "chevron.left.forwardslash.chevron.right", color: .indigo)
                    }
                } footer: {
                    Text("OpenPager \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""))")
                        .frame(maxWidth: .infinity)
                        .id("settings-bottom")
                }
            }
            .contentMargins(.bottom, 48, for: .scrollContent)
            #if DEBUG
            .task(id: settings == nil) {
                guard UserDefaults.standard.bool(forKey: "OPScrollToBottom"), settings != nil else { return }
                try? await Task.sleep(for: .milliseconds(500))
                withAnimation { proxy.scrollTo("settings-bottom", anchor: .bottom) }
            }
            #endif
            }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { saveIndicator }
            }
            .task { await load() }
            .refreshable { await load() }
            // Auto-save, debounced so steppers and sliders don't spam the server.
            .task(id: settings) {
                guard let settings, let saved, settings != saved else { return }
                try? await Task.sleep(for: .milliseconds(800))
                guard !Task.isCancelled else { return }
                await save(settings)
            }
            .confirmationDialog("Sign out?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("Sign out & stop pages to this phone", role: .destructive) { Task { await model.signOut() } }
            }
        }
    }

    private var bound: Binding<PagerSettings> {
        Binding(get: { settings ?? saved! }, set: { settings = $0 })
    }

    private var escalationSummary: String? {
        guard let e = settings?.escalation else { return nil }
        return e.enabled ? "Every \(e.repeatIntervalMinutes) min" : "Off"
    }

    @ViewBuilder
    private var saveIndicator: some View {
        switch saveState {
        case .idle: EmptyView()
        case .saving: ProgressView()
        case .saved: Label("Saved", systemImage: "checkmark").labelStyle(.titleAndIcon).font(.footnote).foregroundStyle(.green)
        case .failed: Label("Not saved", systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
        }
    }

    private var testSection: some View {
        Section {
            HStack {
                Button {
                    Task { await sendTest() }
                } label: {
                    Label("Send test page", systemImage: "paperplane.fill")
                }
                Spacer()
                Picker("Severity", selection: $testSeverity) {
                    ForEach(Severity.allCases) { Text($0.label).tag($0) }
                }
                .labelsHidden()
                .pickerStyle(.menu)
            }
            if let testStatus { Text(testStatus).font(.footnote).foregroundStyle(.secondary) }
        } footer: {
            Text("Checks the whole path: server → push → this iPhone. Acknowledge it to stop re-paging.")
        }
    }

    private var serverSection: some View {
        Section("Server") {
            if let creds = model.credentials {
                LabeledContent("Address", value: creds.serverURL.host ?? creds.serverURL.absoluteString)
            }
            if let c = model.serverConfig {
                LabeledContent("Push delivery") {
                    Text(c.pushMode == "relay" ? "Relay (encrypted)" : c.pushMode == "direct" ? "Direct" : "Not configured")
                        .foregroundStyle(c.pushConfigured ? Color.secondary : Color.red)
                }
                if let bundle = c.apnsBundleId, bundle != Bundle.main.bundleIdentifier {
                    Label("Server is set up for \(bundle), not this app — pushes will fail.", systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
                LabeledContent("Cloudflare metrics", value: c.cloudflareApiConfigured ? "Connected" : "Not set up")
                LabeledContent("Server version", value: c.version)
            }
            Button("Sign out", role: .destructive) { confirmSignOut = true }
        }
    }

    private func settingsLink(_ title: String, icon: String, color: Color, detail: String? = nil) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 29, height: 29)
                .background(color.gradient, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            Text(title).foregroundStyle(.primary)
            Spacer()
            if let detail { Text(detail).foregroundStyle(.secondary) }
        }
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            let s = try await api.settings()
            saved = s
            settings = s
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func save(_ s: PagerSettings) async {
        guard let api = model.api else { return }
        saveState = .saving
        do {
            let result = try await api.saveSettings(s)
            saved = result
            if settings == s { settings = result }
            saveState = .saved
            try? await Task.sleep(for: .seconds(2))
            if saveState == .saved { saveState = .idle }
        } catch {
            saveState = .failed
            self.error = error.localizedDescription
        }
    }

    private func sendTest() async {
        guard let api = model.api else { return }
        testStatus = "Sending…"
        do {
            try await api.sendTestPage(severity: testSeverity)
            testStatus = "Sent — it should arrive within a few seconds."
            Haptics.success()
        } catch {
            testStatus = nil
            self.error = error.localizedDescription
        }
    }
}

/// At-a-glance "will paging actually work?" checks for this iPhone.
private struct SetupChecklist: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager

    var body: some View {
        Section {
            check(.notifications, ok: push.authorization == .authorized,
                  title: push.authorization == .authorized ? "Notifications on" : "Notifications off",
                  fix: push.authorization == .denied ? "Turn on in iOS Settings" : "Tap to turn on")
            check(.focus, ok: push.timeSensitiveSetting == .enabled,
                  title: push.timeSensitiveSetting == .enabled ? "Breaks through Focus" : "Focus can silence pages",
                  fix: "Allow Time Sensitive notifications in iOS Settings")
            check(.registration, ok: push.lastRegisteredAt != nil && push.registrationError == nil,
                  title: push.lastRegisteredAt != nil && push.registrationError == nil ? "Registered with server" : "Not registered with server",
                  fix: push.registrationError ?? "Tap to retry")
            check(.server, ok: model.serverConfig?.pushConfigured ?? false,
                  title: model.serverConfig == nil ? "Checking server…" : (model.serverConfig?.pushConfigured == true ? "Server can send pushes" : "Server can't send pushes"),
                  fix: model.serverConfig == nil ? "" : "Configure APNs or a relay on the server")
            if push.criticalAlertSetting == .enabled {
                check(.critical, ok: true, title: "Critical alerts on", fix: "")
            }
        } header: {
            Text("This iPhone")
        }
    }

    private enum Item { case notifications, focus, registration, server, critical }

    private func check(_ item: Item, ok: Bool, title: String, fix: String) -> some View {
        Button {
            guard !ok else { return }
            switch item {
            case .notifications where push.authorization == .notDetermined:
                Task { await push.requestPermissionAndRegister() }
            case .registration:
                Task { await push.uploadToken(force: true) }
            case .server:
                break
            default:
                if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
            }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .font(.title3)
                    .foregroundStyle(ok ? Color.green : Color.orange)
                    .frame(width: 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(Color.primary)
                    if !ok && !fix.isEmpty { Text(fix).font(.caption).foregroundStyle(Color.secondary) }
                }
                Spacer(minLength: 0)
                if !ok && item != .server { Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title)\(ok ? "" : ". \(fix)")")
    }
}

struct PagingSettingsView: View {
    @Binding var settings: PagerSettings

    var body: some View {
        Form {
            Section {
                Toggle("Re-page until acknowledged", isOn: $settings.escalation.enabled)
                if settings.escalation.enabled {
                    Stepper("Every \(settings.escalation.repeatIntervalMinutes) min", value: $settings.escalation.repeatIntervalMinutes, in: 1...120)
                    Stepper(settings.escalation.maxRepeats == 0 ? "Repeat until acknowledged" : "Up to \(settings.escalation.maxRepeats) repeats",
                            value: $settings.escalation.maxRepeats, in: 0...200)
                }
            } header: {
                Text("Escalation")
            } footer: {
                Text("Un-acknowledged alerts page you again on this schedule.")
            }
            if settings.escalation.enabled {
                Section("Re-page for") {
                    ForEach(Severity.allCases) { sev in
                        Toggle(isOn: Binding(
                            get: { settings.escalation.severities.contains(sev) },
                            set: { on in
                                settings.escalation.severities.removeAll { $0 == sev }
                                if on { settings.escalation.severities.append(sev) }
                            }
                        )) {
                            Label(sev.label, systemImage: sev.icon).foregroundStyle(sev.color)
                        }
                    }
                }
            }
            Section {
                Toggle("Quiet hours", isOn: $settings.quietHours.enabled)
                if settings.quietHours.enabled {
                    DatePicker("From", selection: time(\.quietHours.start), displayedComponents: .hourAndMinute)
                    DatePicker("To", selection: time(\.quietHours.end), displayedComponents: .hourAndMinute)
                    Picker("Still page for", selection: $settings.quietHours.minSeverity) {
                        ForEach(Severity.allCases) { Text("\($0.label) and above").tag($0) }
                    }
                    LabeledContent("Time zone", value: settings.quietHours.timezone)
                    if settings.quietHours.timezone != TimeZone.current.identifier {
                        Button("Use \(TimeZone.current.identifier)") { settings.quietHours.timezone = TimeZone.current.identifier }
                    }
                }
            } header: {
                Text("Quiet hours")
            } footer: {
                Text("During quiet hours, lower-severity alerts arrive silently and aren't re-paged.")
            }
        }
        .navigationTitle("Escalation & quiet hours")
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Bridges an "HH:MM" string to a Date for DatePicker.
    private func time(_ kp: WritableKeyPath<PagerSettings, String>) -> Binding<Date> {
        Binding(
            get: {
                let parts = settings[keyPath: kp].split(separator: ":").compactMap { Int($0) }
                return Calendar.current.date(bySettingHour: parts.first ?? 0, minute: parts.count > 1 ? parts[1] : 0, second: 0, of: Date()) ?? Date()
            },
            set: { date in
                let c = Calendar.current.dateComponents([.hour, .minute], from: date)
                settings[keyPath: kp] = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
            }
        )
    }
}

struct DeliverySettingsView: View {
    @Binding var settings: PagerSettings

    var body: some View {
        Form {
            Section {
                ForEach(Severity.allCases) { sev in
                    Picker(selection: Binding(
                        get: { settings.routing[sev.rawValue] ?? .active },
                        set: { settings.routing[sev.rawValue] = $0 }
                    )) {
                        ForEach(InterruptionLevel.allCases) { Text($0.label).tag($0) }
                    } label: {
                        Label(sev.label, systemImage: sev.icon).foregroundStyle(sev.color)
                    }
                }
            } header: {
                Text("How each severity arrives")
            } footer: {
                Text("Without the critical alerts entitlement, critical pages are sent as time-sensitive.")
            }
            Section {
                Toggle("Critical alerts entitlement granted", isOn: $settings.criticalAlertsEnabled)
                if settings.criticalAlertsEnabled {
                    VStack(alignment: .leading) {
                        Text("Critical volume: \(Int(settings.criticalVolume * 100))%")
                        Slider(value: $settings.criticalVolume, in: 0...1, step: 0.1)
                    }
                }
            } footer: {
                Text("Critical alerts play sound even when muted or in Do Not Disturb. Only turn this on if the app build you use has Apple's entitlement.")
            }
            Section {
                Toggle("Notify when resolved", isOn: $settings.notifyOnResolve)
                Stepper("At most \(settings.maxPushesPerMinute) pushes/min", value: $settings.maxPushesPerMinute, in: 1...300, step: 5)
            } footer: {
                Text("The push limit protects you from alert storms; held-back pages are retried.")
            }
        }
        .navigationTitle("Delivery")
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Silences

struct SilencesView: View {
    @EnvironmentObject private var model: AppModel
    @State private var silences: [Silence] = []
    @State private var error: String?
    @State private var showNew = false

    var body: some View {
        List {
            if let error { ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
            ForEach(silences) { s in
                VStack(alignment: .leading, spacing: 3) {
                    Text(s.comment.isEmpty ? "Maintenance" : s.comment).font(.headline)
                    Text(s.matcher.summary).font(.subheadline).foregroundStyle(.secondary)
                    Text("\(s.startsAt.date.formatted(date: .abbreviated, time: .shortened)) → \(s.endsAt.date.formatted(date: .omitted, time: .shortened))")
                        .font(.caption)
                        .foregroundStyle(s.startsAt.date <= Date() ? Color.green : Color.secondary)
                }
                .swipeActions {
                    Button("End", role: .destructive) { Task { await delete(s) } }
                }
            }
        }
        .overlay {
            if silences.isEmpty && error == nil {
                ContentUnavailableView("No maintenance windows", systemImage: "speaker.slash", description: Text("Silence alerts during deploys or planned work."))
            }
        }
        .navigationTitle("Maintenance")
        .toolbar { Button { showNew = true } label: { Image(systemName: "plus") } }
        .sheet(isPresented: $showNew) { NewSilenceView { Task { await load() } } }
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let api = model.api else { return }
        do { silences = try await api.silences(); error = nil } catch { self.error = error.localizedDescription }
    }

    private func delete(_ s: Silence) async {
        guard let api = model.api else { return }
        do { try await api.deleteSilence(s.id); await load() } catch { self.error = error.localizedDescription }
    }
}

struct NewSilenceView: View {
    var onSave: () -> Void
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var comment = ""
    @State private var duration = 60
    @State private var service = ""
    @State private var source = ""
    @State private var titleContains = ""
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                if let error { Section { ErrorBanner(message: error) } }
                Section("Why") { TextField("e.g. Deploying v2", text: $comment) }
                Section("How long") {
                    Picker("Duration", selection: $duration) {
                        ForEach([15, 30, 60, 120, 240, 480, 1440], id: \.self) { m in
                            Text(m < 60 ? "\(m) min" : "\(m / 60) h").tag(m)
                        }
                    }
                }
                Section {
                    TextField("Service", text: $service).textInputAutocapitalization(.never)
                    TextField("Source (e.g. cloudflare)", text: $source).textInputAutocapitalization(.never)
                    TextField("Title contains", text: $titleContains)
                } header: {
                    Text("Match (leave empty to silence everything)")
                }
            }
            .navigationTitle("New window")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Start") { Task { await save() } } }
            }
        }
    }

    private func save() async {
        guard let api = model.api else { return }
        func n(_ s: String) -> String? { s.trimmingCharacters(in: .whitespaces).isEmpty ? nil : s.trimmingCharacters(in: .whitespaces) }
        do {
            try await api.createSilence(SilenceInput(
                comment: comment,
                durationMinutes: duration,
                matcher: SilenceMatcher(service: n(service), source: n(source), severity: nil, monitorId: nil, titleContains: n(titleContains))
            ))
            onSave()
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

// MARK: - Integration keys

struct IntegrationKeysView: View {
    @EnvironmentObject private var model: AppModel
    @State private var keys: [IntegrationKey] = []
    @State private var error: String?
    @State private var showNew = false

    var body: some View {
        List {
            if let error { ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
            if let base = model.credentials?.serverURL.absoluteString {
                Section {
                    endpoint("Cloudflare Notifications", "\(base)/v1/integrations/cloudflare")
                    endpoint("Generic events (JSON)", "\(base)/v1/events")
                    endpoint("Grafana / Alertmanager", "\(base)/v1/integrations/grafana")
                    endpoint("PagerDuty Events v2", "\(base)/v2/enqueue")
                } header: {
                    Text("Webhook URLs")
                } footer: {
                    Text("For Cloudflare, add a Webhook destination with this URL and use an integration key as the Secret.")
                }
            }
            Section("Keys") {
                ForEach(keys) { k in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(k.name).font(.headline)
                        Text("\(k.keyPrefix)… · default \(k.defaultSeverity.label)\(k.defaultService.map { " · \($0)" } ?? "")")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(k.lastUsedAt.map { "Last used \($0.date.relative)" } ?? "Never used")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .swipeActions {
                        Button("Revoke", role: .destructive) { Task { await revoke(k) } }
                    }
                }
            }
        }
        .navigationTitle("Integrations")
        .toolbar { Button { showNew = true } label: { Image(systemName: "plus") } }
        .sheet(isPresented: $showNew) {
            NewKeyView { _ in Task { await load() } }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private func endpoint(_ title: String, _ url: String) -> some View {
        Button { copyToPasteboard(url) } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(.primary)
                Text(url).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
        }
    }

    private func load() async {
        guard let api = model.api else { return }
        do { keys = try await api.integrationKeys(); error = nil } catch { self.error = error.localizedDescription }
    }

    private func revoke(_ k: IntegrationKey) async {
        guard let api = model.api else { return }
        do { try await api.deleteIntegrationKey(k.id); await load() } catch { self.error = error.localizedDescription }
    }
}

struct NewKeyView: View {
    var onCreate: (CreatedIntegrationKey) -> Void
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var severity: Severity = .high
    @State private var service = ""
    @State private var error: String?
    @State private var created: CreatedIntegrationKey?

    var body: some View {
        if let created {
            // Shown in the same sheet: the plaintext key is only returned once.
            CreatedKeyView(created: created)
        } else {
            form
        }
    }

    private var form: some View {
        NavigationStack {
            Form {
                if let error { Section { ErrorBanner(message: error) } }
                Section {
                    TextField("Name (e.g. Cloudflare)", text: $name)
                    Picker("Default severity", selection: $severity) {
                        ForEach(Severity.allCases) { Text($0.label).tag($0) }
                    }
                    TextField("Default service (optional)", text: $service).textInputAutocapitalization(.never)
                } footer: {
                    Text("Defaults apply when the incoming alert doesn't specify them (Cloudflare alerts never do).")
                }
            }
            .navigationTitle("New key")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") { Task { await create() } }.disabled(name.isEmpty)
                }
            }
        }
    }

    private func create() async {
        guard let api = model.api else { return }
        do {
            let c = try await api.createIntegrationKey(name: name, defaultSeverity: severity, defaultService: service.isEmpty ? nil : service)
            created = c
            onCreate(c)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct CreatedKeyView: View {
    let created: CreatedIntegrationKey
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(created.secret).font(.body.monospaced()).textSelection(.enabled)
                    Button { copyToPasteboard(created.secret) } label: { Label("Copy key", systemImage: "doc.on.doc") }
                } header: {
                    Text(created.key.name)
                } footer: {
                    Text("This is the only time the key is shown. Store it somewhere safe.")
                }
                Section("Example") {
                    let curl = "curl -X POST \(created.endpoints["events"] ?? "") \\\n  -H 'Authorization: Bearer \(created.secret)' \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"title\":\"Hello from curl\",\"severity\":\"high\"}'"
                    Text(curl).font(.caption.monospaced()).textSelection(.enabled)
                    Button { copyToPasteboard(curl) } label: { Label("Copy curl", systemImage: "terminal") }
                }
            }
            .navigationTitle("Key created")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
    }
}

// MARK: - Devices

struct DevicesView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @State private var devices: [Device] = []
    @State private var error: String?

    var body: some View {
        List {
            if let error { ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
            ForEach(devices) { d in
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(d.name).font(.headline)
                        if let token = push.deviceToken, d.tokenSuffix == String(token.suffix(8)) {
                            Text("This iPhone").font(.caption).padding(.horizontal, 6).background(Color.accentColor.opacity(0.2), in: Capsule())
                        }
                    }
                    Text("\(d.environment) · …\(d.tokenSuffix ?? "") · seen \(d.lastSeenAt.date.relative)\(d.encrypted == true ? " · 🔒 encrypted" : "")")
                        .font(.caption).foregroundStyle(.secondary)
                    if !d.enabled {
                        Text("Disabled\(d.lastError.map { ": \($0)" } ?? "")").font(.caption).foregroundStyle(.red)
                    } else if let e = d.lastError {
                        Text("Last error: \(e)").font(.caption).foregroundStyle(.orange)
                    }
                }
                .swipeActions {
                    Button("Remove", role: .destructive) { Task { await remove(d) } }
                }
            }
        }
        .navigationTitle("Devices")
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let api = model.api else { return }
        do { devices = try await api.devices(); error = nil } catch { self.error = error.localizedDescription }
    }

    private func remove(_ d: Device) async {
        guard let api = model.api else { return }
        do { try await api.deleteDevice(d.id); await load() } catch { self.error = error.localizedDescription }
    }
}
