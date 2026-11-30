import SwiftUI
import UserNotifications

struct SettingsView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @State private var settings: PagerSettings?
    @State private var saved: PagerSettings?
    @State private var error: String?
    @State private var testSeverity: Severity = .critical
    @State private var testStatus: String?
    @State private var confirmSignOut = false

    var body: some View {
        NavigationStack {
            Form {
                if let error {
                    Section { ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
                }

                notificationSection
                testSection

                if settings != nil {
                    escalationSection
                    quietHoursSection
                    routingSection
                }

                Section("Manage") {
                    NavigationLink { SilencesView() } label: { Label("Maintenance windows", systemImage: "speaker.slash") }
                    NavigationLink { IntegrationKeysView() } label: { Label("Integrations & keys", systemImage: "key.horizontal") }
                    NavigationLink { DevicesView() } label: { Label("Devices", systemImage: "iphone") }
                }

                serverSection
            }
            .navigationTitle("Settings")
            .toolbar {
                if settings != nil && settings != saved {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { Task { await save() } }.bold()
                    }
                }
            }
            .task { await load() }
            .refreshable { await load() }
            .confirmationDialog("Sign out?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("Sign out & stop pages to this phone", role: .destructive) { Task { await model.signOut() } }
            }
        }
    }

    // MARK: Sections

    private var notificationSection: some View {
        Section {
            LabeledContent("Notifications") {
                Text(push.authorization == .authorized ? "Allowed" : push.authorization == .denied ? "Denied" : "Not set")
                    .foregroundStyle(push.authorization == .authorized ? Color.green : Color.red)
            }
            LabeledContent("Time-sensitive") { settingLabel(push.timeSensitiveSetting) }
            LabeledContent("Critical alerts") { settingLabel(push.criticalAlertSetting) }
            LabeledContent("Push environment", value: PushManager.apnsEnvironment)
            if let err = push.registrationError {
                Text(err).font(.footnote).foregroundStyle(.red)
            } else if let at = push.lastRegisteredAt {
                Text("Registered with server \(at.relative)").font(.footnote).foregroundStyle(.secondary)
            }
            if push.authorization == .denied {
                Button("Open iOS Settings") {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
                }
            } else {
                Button("Re-register this device") { Task { await push.requestPermissionAndRegister() } }
            }
        } header: {
            Text("This iPhone")
        } footer: {
            Text("Enable Time-Sensitive notifications for OpenPager in each Focus mode so pages break through. Critical alerts require Apple's entitlement — see the README.")
        }
    }

    private var testSection: some View {
        Section {
            Picker("Severity", selection: $testSeverity) {
                ForEach(Severity.allCases) { Text($0.label).tag($0) }
            }
            Button {
                Task { await sendTest() }
            } label: {
                Label("Send test page", systemImage: "paperplane.fill")
            }
            if let testStatus { Text(testStatus).font(.footnote).foregroundStyle(.secondary) }
        } header: {
            Text("Test")
        }
    }

    private var escalationSection: some View {
        Section {
            Toggle("Re-page until acknowledged", isOn: bind(\.escalation.enabled))
            if settings?.escalation.enabled == true {
                Stepper("Every \(settings!.escalation.repeatIntervalMinutes) min", value: bind(\.escalation.repeatIntervalMinutes), in: 1...120)
                Stepper(
                    settings!.escalation.maxRepeats == 0 ? "Repeat forever" : "Up to \(settings!.escalation.maxRepeats) repeats",
                    value: bind(\.escalation.maxRepeats), in: 0...200
                )
                ForEach(Severity.allCases) { sev in
                    Toggle(sev.label, isOn: Binding(
                        get: { settings?.escalation.severities.contains(sev) ?? false },
                        set: { on in
                            guard var s = settings else { return }
                            s.escalation.severities.removeAll { $0 == sev }
                            if on { s.escalation.severities.append(sev) }
                            settings = s
                        }
                    ))
                }
            }
        } header: {
            Text("Escalation")
        } footer: {
            Text("Un-acknowledged alerts of the selected severities page you again on this schedule.")
        }
    }

    private var quietHoursSection: some View {
        Section {
            Toggle("Quiet hours", isOn: bind(\.quietHours.enabled))
            if settings?.quietHours.enabled == true {
                DatePicker("From", selection: timeBinding(\.quietHours.start), displayedComponents: .hourAndMinute)
                DatePicker("To", selection: timeBinding(\.quietHours.end), displayedComponents: .hourAndMinute)
                Picker("Still page for", selection: bind(\.quietHours.minSeverity)) {
                    ForEach(Severity.allCases) { Text("\($0.label) and above").tag($0) }
                }
                LabeledContent("Time zone", value: settings?.quietHours.timezone ?? "")
                if settings?.quietHours.timezone != TimeZone.current.identifier {
                    Button("Use \(TimeZone.current.identifier)") { settings?.quietHours.timezone = TimeZone.current.identifier }
                }
            }
        } header: {
            Text("Quiet hours")
        } footer: {
            Text("During quiet hours, lower-severity alerts arrive silently and are not re-paged.")
        }
    }

    private var routingSection: some View {
        Section {
            Toggle("Critical alerts entitlement granted", isOn: bind(\.criticalAlertsEnabled))
            if settings?.criticalAlertsEnabled == true {
                VStack(alignment: .leading) {
                    Text("Critical volume: \(Int((settings?.criticalVolume ?? 1) * 100))%")
                    Slider(value: bind(\.criticalVolume), in: 0...1, step: 0.1)
                }
            }
            ForEach(Severity.allCases) { sev in
                Picker(sev.label, selection: Binding(
                    get: { settings?.routing[sev.rawValue] ?? .active },
                    set: { settings?.routing[sev.rawValue] = $0 }
                )) {
                    ForEach(InterruptionLevel.allCases) { Text($0.label).tag($0) }
                }
            }
            Toggle("Notify when resolved", isOn: bind(\.notifyOnResolve))
            Stepper("Max \(settings?.maxPushesPerMinute ?? 30) pushes/min", value: bind(\.maxPushesPerMinute), in: 1...300, step: 5)
        } header: {
            Text("Delivery")
        } footer: {
            Text("Without the critical alerts entitlement, critical pages are sent as time-sensitive.")
        }
    }

    private var serverSection: some View {
        Section {
            if let creds = model.credentials {
                LabeledContent("Server", value: creds.serverURL.host ?? creds.serverURL.absoluteString)
            }
            if let c = model.serverConfig {
                LabeledContent("Version", value: c.version)
                LabeledContent("Push delivery") {
                    Text(c.pushMode == "relay" ? "Relay" : c.pushMode == "direct" ? "Direct (APNs)" : "Not configured")
                        .foregroundStyle(c.pushConfigured ? Color.green : Color.red)
                }
                if let relay = c.relayUrl {
                    LabeledContent("Relay", value: URL(string: relay)?.host ?? relay)
                }
                if let bundle = c.apnsBundleId, bundle != Bundle.main.bundleIdentifier {
                    Text("Server APNS_BUNDLE_ID (\(bundle)) doesn't match this app (\(Bundle.main.bundleIdentifier ?? "?")). Pushes will fail.")
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
                LabeledContent("Cloudflare API") {
                    Text(c.cloudflareApiConfigured ? "Configured" : "Not configured").foregroundStyle(c.cloudflareApiConfigured ? Color.green : Color.secondary)
                }
            }
            Button("Sign out", role: .destructive) { confirmSignOut = true }
        } header: {
            Text("Server")
        }
    }

    // MARK: Helpers

    private func settingLabel(_ s: UNNotificationSetting) -> Text {
        switch s {
        case .enabled: return Text("On").foregroundColor(.green)
        case .disabled: return Text("Off").foregroundColor(.orange)
        default: return Text("Unavailable").foregroundColor(.secondary)
        }
    }

    private func bind<T>(_ kp: WritableKeyPath<PagerSettings, T>) -> Binding<T> {
        Binding(
            get: { settings![keyPath: kp] },
            set: { settings![keyPath: kp] = $0 }
        )
    }

    /// Bridges an "HH:MM" string to a Date for DatePicker.
    private func timeBinding(_ kp: WritableKeyPath<PagerSettings, String>) -> Binding<Date> {
        Binding(
            get: {
                let parts = (settings?[keyPath: kp] ?? "00:00").split(separator: ":").compactMap { Int($0) }
                return Calendar.current.date(bySettingHour: parts.first ?? 0, minute: parts.count > 1 ? parts[1] : 0, second: 0, of: Date()) ?? Date()
            },
            set: { date in
                let c = Calendar.current.dateComponents([.hour, .minute], from: date)
                settings?[keyPath: kp] = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
            }
        )
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            let s = try await api.settings()
            settings = s
            saved = s
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
        await push.refreshAuthorization()
    }

    private func save() async {
        guard let api = model.api, let settings else { return }
        do {
            let s = try await api.saveSettings(settings)
            self.settings = s
            saved = s
            error = nil
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func sendTest() async {
        guard let api = model.api else { return }
        testStatus = "Sending…"
        do {
            try await api.sendTestPage(severity: testSeverity)
            testStatus = "Sent. It should arrive within a few seconds — acknowledge it to stop re-paging."
        } catch {
            testStatus = nil
            self.error = error.localizedDescription
        }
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
