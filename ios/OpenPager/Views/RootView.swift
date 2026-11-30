import SwiftUI

struct RootView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var push: PushManager
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if model.credentials == nil {
                OnboardingView()
            } else {
                TabView {
                    AlertsView()
                        .tabItem { Label("Alerts", systemImage: "bell.badge.fill") }
                    MonitorsView()
                        .tabItem { Label("Monitors", systemImage: "waveform.path.ecg") }
                    SettingsView()
                        .tabItem { Label("Settings", systemImage: "gearshape.fill") }
                }
                .task { await model.loadConfig() }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                push.bumpRefresh()
                Task { await push.refreshAuthorization() }
            }
        }
    }
}

// MARK: - Shared UI bits

struct SeverityBadge: View {
    let severity: Severity
    var body: some View {
        Label(severity.label, systemImage: severity.icon)
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(severity.color.opacity(0.18), in: Capsule())
            .foregroundStyle(severity == .warning ? Color.orange : severity.color)
    }
}

struct StatusBadge: View {
    let status: AlertStatus
    var snoozed = false
    var body: some View {
        Text(snoozed ? "Snoozed" : status.label)
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background((snoozed ? Color.purple : status.color).opacity(0.18), in: Capsule())
            .foregroundStyle(snoozed ? Color.purple : status.color)
    }
}

struct ErrorBanner: View {
    let message: String
    var body: some View {
        Label(message, systemImage: "exclamationmark.triangle.fill")
            .font(.footnote)
            .foregroundStyle(.white)
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.red.opacity(0.85), in: RoundedRectangle(cornerRadius: 10))
    }
}

extension Date {
    var relative: String {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        return f.localizedString(for: self, relativeTo: Date())
    }
}

/// Copies text and gives haptic feedback.
func copyToPasteboard(_ text: String) {
    UIPasteboard.general.string = text
    UINotificationFeedbackGenerator().notificationOccurred(.success)
}
