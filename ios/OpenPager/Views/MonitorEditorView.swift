import SwiftUI

/// Create or edit a monitor.
struct MonitorEditorView: View {
    let existing: Monitor?
    var onSave: (Monitor) -> Void

    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    // Common
    @State private var name = ""
    @State private var type: MonitorType = .http
    @State private var severity: Severity = .high
    @State private var service = ""
    @State private var intervalMinutes = 1
    @State private var failureThreshold = 2
    @State private var recoveryThreshold = 1
    @State private var autoResolve = true

    // HTTP
    @State private var url = ""
    @State private var method = "GET"
    @State private var expectedStatus = "2xx"
    @State private var keyword = ""
    @State private var keywordAbsent = false
    @State private var timeoutSeconds = 10
    @State private var maxLatencyMs = ""

    // Heartbeat
    @State private var graceMinutes = 5

    // Cloudflare
    @State private var accountId = ""
    @State private var scriptName = ""
    @State private var workerMetric = "error_rate"
    @State private var zoneTag = ""
    @State private var zoneMetric = "5xx_rate"
    @State private var sql = "SELECT count() AS value\nFROM my_dataset\nWHERE timestamp > NOW() - INTERVAL '5' MINUTE"
    @State private var gqlQuery = ""
    @State private var gqlVariables = "{\n  \"accountTag\": \"{{accountTag}}\",\n  \"start\": \"{{start}}\",\n  \"end\": \"{{end}}\"\n}"
    @State private var valuePath = ""

    // Threshold
    @State private var comparator = ">"
    @State private var threshold = "5"
    @State private var windowMinutes = 5

    @State private var saving = false
    @State private var error: String?

    private var isThreshold: Bool { [.cfWorker, .cfZoneHttp, .cfAnalyticsEngine, .cfGraphql].contains(type) }

    var body: some View {
        NavigationStack {
            Form {
                if let error {
                    Section { ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
                }
                Section {
                    TextField("Name", text: $name)
                    if existing == nil {
                        Picker("Type", selection: $type) {
                            ForEach(MonitorType.allCases) { Label($0.label, systemImage: $0.icon).tag($0) }
                        }
                    } else {
                        LabeledContent("Type", value: type.label)
                    }
                }

                typeSection

                if isThreshold {
                    Section {
                        Picker("Alert when value is", selection: $comparator) {
                            ForEach([">", ">=", "<", "<=", "==", "!="], id: \.self) { Text($0).tag($0) }
                        }
                        TextField("Threshold", text: $threshold).keyboardType(.decimalPad)
                        if type != .cfAnalyticsEngine {
                            Stepper("Window: \(windowMinutes) min", value: $windowMinutes, in: 1...1440)
                        }
                    } header: {
                        Text("Threshold")
                    } footer: {
                        Text(type == .cfAnalyticsEngine ? "Put the time window in your SQL. The query must return a single row with a numeric `value` column." : "Rates are percentages (5 = 5%).")
                    }
                }

                Section("Alerting") {
                    Picker("Severity", selection: $severity) {
                        ForEach(Severity.allCases) { Text($0.label).tag($0) }
                    }
                    TextField("Service (optional)", text: $service)
                        .textInputAutocapitalization(.never)
                    if type == .heartbeat {
                        Stepper("Expected every \(intervalLabel)", value: $intervalMinutes, in: 1...10080, step: intervalStep)
                        Stepper("Grace period: \(graceMinutes) min", value: $graceMinutes, in: 0...1440)
                    } else {
                        Stepper("Check every \(intervalLabel)", value: $intervalMinutes, in: 1...1440, step: intervalStep)
                        Stepper("Alert after \(failureThreshold) failure\(failureThreshold == 1 ? "" : "s")", value: $failureThreshold, in: 1...20)
                        Stepper("Recover after \(recoveryThreshold) success\(recoveryThreshold == 1 ? "" : "es")", value: $recoveryThreshold, in: 1...20)
                    }
                    Toggle("Auto-resolve on recovery", isOn: $autoResolve)
                }
            }
            .navigationTitle(existing == nil ? "New monitor" : "Edit monitor")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else {
                        Button("Save") { Task { await save() } }.disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
            .onAppear(perform: populate)
            .onChange(of: type) { _, t in
                if existing == nil && t == .heartbeat { intervalMinutes = 60; failureThreshold = 1 }
            }
        }
    }

    private var intervalStep: Int { intervalMinutes >= 120 ? 60 : intervalMinutes >= 30 ? 15 : intervalMinutes >= 10 ? 5 : 1 }
    private var intervalLabel: String {
        intervalMinutes % 60 == 0 && intervalMinutes >= 60 ? "\(intervalMinutes / 60) h" : "\(intervalMinutes) min"
    }

    @ViewBuilder
    private var typeSection: some View {
        switch type {
        case .http:
            Section {
                TextField("https://example.com/health", text: $url)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Picker("Method", selection: $method) {
                    ForEach(["GET", "HEAD", "POST", "PUT", "OPTIONS"], id: \.self) { Text($0) }
                }
                TextField("Expected status (e.g. 2xx, 200,301)", text: $expectedStatus)
                    .textInputAutocapitalization(.never)
                TextField("Keyword (optional)", text: $keyword)
                    .textInputAutocapitalization(.never)
                if !keyword.isEmpty {
                    Toggle("Alert if keyword IS present", isOn: $keywordAbsent)
                }
                Stepper("Timeout: \(timeoutSeconds) s", value: $timeoutSeconds, in: 1...30)
                TextField("Max latency ms (optional)", text: $maxLatencyMs).keyboardType(.numberPad)
            } header: {
                Text("HTTP check")
            }
        case .heartbeat:
            Section {
                Text("You'll get a unique URL after saving. Ping it from your cron job, backup script, or worker. If pings stop, you get paged.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } header: {
                Text("Heartbeat")
            }
        case .cfWorker:
            Section {
                TextField("Worker script name", text: $scriptName)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Picker("Metric", selection: $workerMetric) {
                    Text("Error rate (%)").tag("error_rate")
                    Text("Error count").tag("errors")
                    Text("Request count").tag("requests")
                    Text("CPU time p99 (ms)").tag("cpu_p99_ms")
                }
                accountField
            } header: {
                Text("Cloudflare Worker")
            } footer: {
                Text("Uses the Workers GraphQL analytics. Requires the CF_API_TOKEN secret on the server.")
            }
        case .cfZoneHttp:
            Section {
                TextField("Zone ID", text: $zoneTag)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Picker("Metric", selection: $zoneMetric) {
                    Text("5xx rate (%)").tag("5xx_rate")
                    Text("5xx count").tag("5xx_count")
                    Text("4xx rate (%)").tag("4xx_rate")
                    Text("4xx count").tag("4xx_count")
                    Text("Request count").tag("requests")
                }
            } header: {
                Text("Cloudflare zone")
            }
        case .cfAnalyticsEngine:
            Section {
                TextEditor(text: $sql)
                    .font(.caption.monospaced())
                    .frame(minHeight: 120)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                accountField
            } header: {
                Text("Workers Analytics Engine SQL")
            }
        case .cfGraphql:
            Section {
                TextEditor(text: $gqlQuery)
                    .font(.caption.monospaced())
                    .frame(minHeight: 140)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text("GraphQL query")
            }
            Section {
                TextEditor(text: $gqlVariables)
                    .font(.caption.monospaced())
                    .frame(minHeight: 90)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("Value path, e.g. viewer.accounts.0.x.0.sum.errors", text: $valuePath)
                    .font(.caption.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                accountField
            } header: {
                Text("Variables & value")
            } footer: {
                Text("{{start}}, {{end}} and {{accountTag}} are substituted in variables.")
            }
        }
    }

    private var accountField: some View {
        TextField("Account ID (optional, defaults to server's)", text: $accountId)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
    }

    private func populate() {
        guard let m = existing else { return }
        let c = m.config
        func s(_ k: String) -> String { c[k]?.stringValue ?? "" }
        name = m.name
        type = m.type
        severity = m.severity
        service = m.service ?? ""
        intervalMinutes = max(1, m.intervalSeconds / 60)
        failureThreshold = m.failureThreshold
        recoveryThreshold = m.recoveryThreshold
        autoResolve = m.autoResolve
        url = s("url")
        method = c["method"]?.stringValue ?? "GET"
        expectedStatus = c["expected_status"]?.stringValue ?? "2xx"
        keyword = s("keyword")
        keywordAbsent = c["keyword_absent"]?.boolValue ?? false
        timeoutSeconds = Int((c["timeout_ms"]?.doubleValue ?? 10000) / 1000)
        maxLatencyMs = s("max_latency_ms")
        graceMinutes = Int((c["grace_seconds"]?.doubleValue ?? 300) / 60)
        accountId = s("account_id")
        scriptName = s("script_name")
        workerMetric = c["metric"]?.stringValue ?? workerMetric
        zoneTag = s("zone_tag")
        zoneMetric = c["metric"]?.stringValue ?? zoneMetric
        sql = c["sql"]?.stringValue ?? sql
        gqlQuery = s("query")
        if let v = c["variables"] { gqlVariables = v.prettyPrinted }
        valuePath = s("value_path")
        comparator = c["comparator"]?.stringValue ?? ">"
        threshold = c["threshold"]?.stringValue ?? "5"
        windowMinutes = Int(c["window_minutes"]?.doubleValue ?? 5)
    }

    private func buildConfig() throws -> [String: JSONValue] {
        func opt(_ s: String) -> JSONValue { s.trimmingCharacters(in: .whitespaces).isEmpty ? .null : .string(s.trimmingCharacters(in: .whitespaces)) }
        var c: [String: JSONValue] = [:]
        switch type {
        case .http:
            c["url"] = .string(url.trimmingCharacters(in: .whitespaces))
            c["method"] = .string(method)
            c["expected_status"] = .string(expectedStatus.isEmpty ? "2xx" : expectedStatus)
            c["keyword"] = opt(keyword)
            c["keyword_absent"] = .bool(keywordAbsent)
            c["timeout_ms"] = .number(Double(timeoutSeconds * 1000))
            if let ms = Double(maxLatencyMs) { c["max_latency_ms"] = .number(ms) } else { c["max_latency_ms"] = .null }
        case .heartbeat:
            c["grace_seconds"] = .number(Double(graceMinutes * 60))
        case .cfWorker:
            c["script_name"] = .string(scriptName)
            c["metric"] = .string(workerMetric)
            c["account_id"] = opt(accountId)
        case .cfZoneHttp:
            c["zone_tag"] = .string(zoneTag)
            c["metric"] = .string(zoneMetric)
        case .cfAnalyticsEngine:
            c["sql"] = .string(sql)
            c["account_id"] = opt(accountId)
        case .cfGraphql:
            c["query"] = .string(gqlQuery)
            guard let data = gqlVariables.data(using: .utf8),
                  let vars = try? JSONDecoder().decode([String: JSONValue].self, from: data) else {
                throw APIError(status: 0, message: "Variables must be a JSON object")
            }
            c["variables"] = .object(vars)
            c["value_path"] = .string(valuePath)
            c["account_id"] = opt(accountId)
        }
        if isThreshold {
            guard let t = Double(threshold.replacingOccurrences(of: ",", with: ".")) else {
                throw APIError(status: 0, message: "Threshold must be a number")
            }
            c["comparator"] = .string(comparator)
            c["threshold"] = .number(t)
            c["window_minutes"] = .number(Double(windowMinutes))
        }
        return c
    }

    private func save() async {
        guard let api = model.api else { return }
        saving = true
        defer { saving = false }
        do {
            let input = MonitorInput(
                name: name.trimmingCharacters(in: .whitespaces),
                type: type,
                config: try buildConfig(),
                enabled: existing?.enabled ?? true,
                intervalSeconds: intervalMinutes * 60,
                failureThreshold: type == .heartbeat ? 1 : failureThreshold,
                recoveryThreshold: recoveryThreshold,
                severity: severity,
                service: service.trimmingCharacters(in: .whitespaces),
                autoResolve: autoResolve
            )
            let saved: Monitor
            if let existing {
                saved = try await api.updateMonitor(existing.id, input)
            } else {
                saved = try await api.createMonitor(input)
            }
            onSave(saved)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
