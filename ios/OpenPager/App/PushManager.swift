import CryptoKit
import Foundation
import UIKit
import UserNotifications

/// Owns notification permission, categories/actions, device registration, and handling taps/actions.
@MainActor
final class PushManager: NSObject, ObservableObject {
    static let shared = PushManager()

    static let alertCategory = "OPENPAGER_ALERT"
    static let resolvedCategory = "OPENPAGER_RESOLVED"

    enum Action: String {
        case acknowledge = "OPENPAGER_ACK"
        case resolve = "OPENPAGER_RESOLVE"
        case snooze30 = "OPENPAGER_SNOOZE_30"
        case snooze120 = "OPENPAGER_SNOOZE_120"
    }

    @Published private(set) var authorization: UNAuthorizationStatus = .notDetermined
    @Published private(set) var criticalAlertSetting: UNNotificationSetting = .notSupported
    @Published private(set) var timeSensitiveSetting: UNNotificationSetting = .notSupported
    @Published private(set) var deviceToken: String?
    @Published private(set) var registrationError: String?
    @Published private(set) var lastRegisteredAt: Date?

    /// Set when the user taps a notification; the UI navigates to this alert.
    @Published var pendingAlertID: String?
    /// Bumped whenever a push arrives or an action is handled so lists can refresh.
    @Published private(set) var refreshTick = 0

    private override init() {
        super.init()
    }

    func configure() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let ack = UNNotificationAction(identifier: Action.acknowledge.rawValue, title: "Acknowledge", options: [], icon: UNNotificationActionIcon(systemImageName: "hand.raised.fill"))
        let snooze30 = UNNotificationAction(identifier: Action.snooze30.rawValue, title: "Snooze 30 min", options: [], icon: UNNotificationActionIcon(systemImageName: "moon.zzz.fill"))
        let snooze120 = UNNotificationAction(identifier: Action.snooze120.rawValue, title: "Snooze 2 hours", options: [], icon: UNNotificationActionIcon(systemImageName: "moon.zzz"))
        let resolve = UNNotificationAction(identifier: Action.resolve.rawValue, title: "Resolve", options: [.authenticationRequired], icon: UNNotificationActionIcon(systemImageName: "checkmark.circle.fill"))
        let alertCategory = UNNotificationCategory(identifier: Self.alertCategory, actions: [ack, snooze30, snooze120, resolve], intentIdentifiers: [], options: [.customDismissAction])
        let resolvedCategory = UNNotificationCategory(identifier: Self.resolvedCategory, actions: [], intentIdentifiers: [], options: [])
        center.setNotificationCategories([alertCategory, resolvedCategory])
        Task { await refreshAuthorization() }
    }

    func refreshAuthorization() async {
        let s = await UNUserNotificationCenter.current().notificationSettings()
        authorization = s.authorizationStatus
        criticalAlertSetting = s.criticalAlertSetting
        timeSensitiveSetting = s.timeSensitiveSetting
    }

    /// Ask for permission (including Critical Alerts, which iOS only grants if the app has the entitlement) and register with APNs.
    func requestPermissionAndRegister() async {
        #if DEBUG
        // Simulator automation: skip the system prompt, which can't be pre-granted and stacks across reinstalls.
        if UserDefaults.standard.bool(forKey: "OPNoPrompt") { return }
        #endif
        do {
            _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge, .criticalAlert])
        } catch {
            registrationError = error.localizedDescription
        }
        await refreshAuthorization()
        UIApplication.shared.registerForRemoteNotifications()
    }

    // MARK: Device token

    func didRegister(deviceToken data: Data) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        deviceToken = token
        Task { await uploadToken() }
    }

    func didFailToRegister(_ error: Error) {
        registrationError = "APNs registration failed: \(error.localizedDescription)"
    }

    /// Registers this device with the server. Skipped when nothing changed in the last 12 hours,
    /// so launches don't cost a network round trip.
    func uploadToken(force: Bool = false) async {
        guard let token = deviceToken, let creds = Credentials.load() else { return }
        let pushKey = PushKey.base64(PushKey.loadOrCreate())
        // Stable across launches (unlike hashValue); never stores the key itself.
        let fingerprint = SHA256.hash(data: Data("\(creds.serverURL.absoluteString)|\(token)|\(pushKey)|\(Self.apnsEnvironment)".utf8))
            .map { String(format: "%02x", $0) }.joined()
        let defaults = UserDefaults.standard
        if !force, defaults.string(forKey: "op.registration") == fingerprint,
           let last = defaults.object(forKey: "op.registeredAt") as? Date, Date().timeIntervalSince(last) < 12 * 3600 {
            lastRegisteredAt = last
            return
        }
        do {
            try await APIClient(credentials: creds).registerDevice(
                token: token,
                name: UIDevice.current.name,
                environment: Self.apnsEnvironment,
                pushKey: pushKey
            )
            registrationError = nil
            lastRegisteredAt = Date()
            defaults.set(fingerprint, forKey: "op.registration")
            defaults.set(Date(), forKey: "op.registeredAt")
        } catch {
            registrationError = "Couldn't register with server: \(error.localizedDescription)"
        }
    }

    func forgetRegistration() {
        UserDefaults.standard.removeObject(forKey: "op.registration")
        UserDefaults.standard.removeObject(forKey: "op.registeredAt")
    }

    /// "sandbox" for Xcode/development builds, "production" for TestFlight/App Store/Ad Hoc.
    /// Read from the embedded provisioning profile so it's right regardless of build configuration.
    static let apnsEnvironment: String = {
        if let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
           let data = try? Data(contentsOf: url),
           let raw = String(data: data, encoding: .isoLatin1),
           let start = raw.range(of: "<?xml"),
           let end = raw.range(of: "</plist>"),
           let plistData = String(raw[start.lowerBound..<end.upperBound]).data(using: .isoLatin1),
           let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
           let ent = plist["Entitlements"] as? [String: Any],
           let env = ent["aps-environment"] as? String {
            return env == "development" ? "sandbox" : "production"
        }
        #if DEBUG
        return "sandbox"
        #else
        return "production" // App Store builds have no embedded profile
        #endif
    }()

    // MARK: Badge / delivered notifications

    func setBadge(_ count: Int) {
        UNUserNotificationCenter.current().setBadgeCount(count)
    }

    /// Remove the lock-screen notification(s) for an alert once it's been handled in the app.
    func clearDelivered(alertID: String) {
        Task {
            let center = UNUserNotificationCenter.current()
            let ids = await center.deliveredNotifications()
                .filter { ($0.request.content.userInfo["alert_id"] as? String) == alertID }
                .map(\.request.identifier)
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    func bumpRefresh() { refreshTick += 1 }
}

extension PushManager: UNUserNotificationCenterDelegate {
    /// Show pages even while the app is open.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        await MainActor.run { self.bumpRefresh() }
        return [.banner, .list, .sound, .badge]
    }

    /// Handle taps and lock-screen actions. Actions run in the background without opening the app.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let userInfo = response.notification.request.content.userInfo
        guard let alertID = userInfo["alert_id"] as? String else { return }
        let actionID = response.actionIdentifier

        if actionID == UNNotificationDefaultActionIdentifier {
            await MainActor.run { self.pendingAlertID = alertID }
            return
        }
        guard let action = Action(rawValue: actionID), let creds = Credentials.load() else { return }
        let api = APIClient(credentials: creds)
        do {
            switch action {
            case .acknowledge: try await api.acknowledge(alertID)
            case .resolve: try await api.resolve(alertID)
            case .snooze30: try await api.snooze(alertID, minutes: 30)
            case .snooze120: try await api.snooze(alertID, minutes: 120)
            }
            if let s = try? await api.summary() {
                await MainActor.run { self.setBadge(s.triggered) }
            }
        } catch {
            // Surface the failure so the user knows the page is still live.
            let content = UNMutableNotificationContent()
            content.title = "Couldn't update alert"
            content.body = "\(error.localizedDescription). Open OpenPager to retry."
            content.interruptionLevel = .timeSensitive
            content.sound = .default
            try? await center.add(UNNotificationRequest(identifier: "action-failed-\(alertID)", content: content, trigger: nil))
        }
        await MainActor.run { self.bumpRefresh() }
    }
}

/// UIKit app delegate, needed for the APNs device-token callbacks.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // The delegate must be set before launch finishes so lock-screen actions that
        // launch the app in the background are delivered.
        MainActor.assumeIsolated { PushManager.shared.configure() }
        Task { @MainActor in
            if Credentials.load() != nil {
                // Re-register every launch so the server always has a fresh token.
                await PushManager.shared.requestPermissionAndRegister()
            }
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in PushManager.shared.didRegister(deviceToken: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in PushManager.shared.didFailToRegister(error) }
    }
}
