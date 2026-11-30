import SwiftUI

enum AppTab: String, Hashable {
    case alerts, monitors, settings
}

struct RootView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @Environment(PagerStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var tab: AppTab = .alerts

    var body: some View {
        Group {
            if model.credentials == nil {
                OnboardingView()
            } else if model.showNotificationPrimer {
                NotificationPrimerView()
            } else {
                tabs
            }
        }
        .animation(.default, value: model.credentials == nil)
        .animation(.default, value: model.showNotificationPrimer)
        .onOpenURL { model.handle(url: $0) }
        .alert(
            "Connect to \(model.pendingLink?.serverURL.host ?? "server")?",
            isPresented: Binding(get: { model.pendingLink != nil }, set: { if !$0 { model.pendingLink = nil } }),
            presenting: model.pendingLink
        ) { link in
            Button("Connect") {
                Task {
                    if model.credentials != nil { await model.signOut() }
                    try? await model.connect(serverURL: link.serverURL.absoluteString, token: link.apiToken)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text(model.credentials == nil ? "This link sets up OpenPager with your server." : "You'll be disconnected from your current server.")
        }
        #if DEBUG
        .onAppear { if let t = DebugLaunch.tab.flatMap(AppTab.init(rawValue:)) { tab = t } }
        #endif
    }

    private var tabs: some View {
        TabView(selection: $tab) {
            AlertsView()
                .tabItem { Label("Alerts", systemImage: "bell.badge.fill") }
                .badge(store.triggeredCount)
                .tag(AppTab.alerts)
            MonitorsView()
                .tabItem { Label("Monitors", systemImage: "waveform.path.ecg") }
                .badge(store.failingMonitorCount > 0 ? Text("!") : nil)
                .tag(AppTab.monitors)
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape.fill") }
                .tag(AppTab.settings)
        }
        .onChange(of: push.pendingAlertID) { _, id in if id != nil { tab = .alerts } }
        // Refresh on open, on push, and every 30s – but only while the app is in the foreground.
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await model.loadConfig()
            await push.refreshAuthorization()
            while !Task.isCancelled {
                await store.refresh()
                try? await Task.sleep(for: .seconds(30))
            }
        }
        .onChange(of: push.refreshTick) { _, _ in Task { await store.refresh() } }
    }
}

/// Explains why OpenPager needs notifications before iOS asks (better opt-in rates than a cold prompt).
struct NotificationPrimerView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @State private var working = false

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Image(systemName: "bell.and.waves.left.and.right.fill")
                .font(.system(size: 64))
                .foregroundStyle(.tint)
                .symbolEffect(.pulse)
            VStack(spacing: 10) {
                Text("Allow pages").font(.largeTitle.bold())
                Text("OpenPager only notifies you about incidents from your own server. Pages are end-to-end encrypted to this iPhone.")
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 14) {
                primerRow("exclamationmark.octagon.fill", .red, "Loud, time-sensitive alerts", "Break through Focus so you never miss an outage.")
                primerRow("hand.raised.fill", .orange, "Act from the lock screen", "Acknowledge, snooze or resolve without unlocking.")
                primerRow("lock.fill", .green, "Private", "Alert text is decrypted on device only.")
            }
            .padding(.top, 8)
            Spacer()
            Button {
                working = true
                Task {
                    await push.requestPermissionAndRegister()
                    model.showNotificationPrimer = false
                }
            } label: {
                Text("Enable notifications").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(working)
            Button("Not now") { model.showNotificationPrimer = false }
                .foregroundStyle(.secondary)
        }
        .padding(24)
    }

    private func primerRow(_ icon: String, _ color: Color, _ title: String, _ subtitle: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon).font(.title3).foregroundStyle(color).frame(width: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(subtitle).font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }
}
