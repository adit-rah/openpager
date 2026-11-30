import SwiftUI
import UserNotifications

@main
struct OpenPagerApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var model = AppModel()
    @ObservedObject private var push = PushManager.shared

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .environmentObject(push)
                .environment(model.store)
        }
    }
}

/// App-wide state: connection to the server and onboarding flow.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var credentials: Credentials?
    @Published var serverConfig: ServerConfig?
    /// Show the "why we need notifications" screen before the system prompt.
    @Published var showNotificationPrimer = false
    /// A connection offered by an `openpager://connect` link, waiting for confirmation.
    @Published var pendingLink: Credentials?

    let store = PagerStore()

    var api: APIClient? { credentials.map { APIClient(credentials: $0) } }

    init() {
        credentials = Credentials.load()
        #if DEBUG
        if let debug = DebugLaunch.credentials { credentials = debug }
        #endif
        store.api = api
    }

    /// Validate the server + token and store them.
    func connect(serverURL: String, token: String) async throws {
        let creds = Credentials(serverURL: try Self.normalize(serverURL), apiToken: token.trimmingCharacters(in: .whitespacesAndNewlines))
        let config = try await APIClient(credentials: creds).config()
        creds.save()
        PushKey.reset() // fresh encryption key per server
        serverConfig = config
        credentials = creds
        store.api = api
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        if status == .notDetermined {
            showNotificationPrimer = true
        } else {
            await PushManager.shared.requestPermissionAndRegister()
        }
        Task { await store.refresh() }
    }

    static func normalize(_ raw: String) throws -> URL {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.lowercased().hasPrefix("http") { s = "https://" + s }
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s), url.host != nil else {
            throw APIError(status: 0, message: "That doesn't look like a valid URL")
        }
        return url
    }

    func loadConfig() async {
        guard let api else { return }
        if let c = try? await api.config() { serverConfig = c }
    }

    /// Handles `openpager://connect?url=https://…&token=…`.
    func handle(url: URL) {
        guard url.scheme == "openpager", url.host == "connect",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let server = items.first(where: { $0.name == "url" })?.value,
              let token = items.first(where: { $0.name == "token" })?.value,
              let serverURL = try? Self.normalize(server) else { return }
        pendingLink = Credentials(serverURL: serverURL, apiToken: token)
    }

    func signOut() async {
        // Stop this phone receiving pages before forgetting the server.
        if let api, let token = PushManager.shared.deviceToken,
           let devices = try? await api.devices(),
           let me = devices.first(where: { $0.tokenSuffix == String(token.suffix(8)) }) {
            try? await api.deleteDevice(me.id)
        }
        Credentials.clear()
        PushKey.reset()
        PushManager.shared.forgetRegistration()
        credentials = nil
        serverConfig = nil
        store.api = nil
        UIApplication.shared.unregisterForRemoteNotifications()
    }
}

#if DEBUG
/// Launch arguments for simulator automation and screenshots, e.g.
///   -OPServerURL http://localhost:8787 -OPToken local-dev-token-change-me -OPTab alerts|monitors|settings
///   -OPOpenAlert first|<alert id>   -OPHistory YES (show resolved alerts)   -OPNoPrompt YES (skip permission prompt)
enum DebugLaunch {
    static var tab: String? { UserDefaults.standard.string(forKey: "OPTab") }
    static var openAlert: String? { UserDefaults.standard.string(forKey: "OPOpenAlert") }
    static var history: Bool { UserDefaults.standard.bool(forKey: "OPHistory") }

    /// In-memory only, so it also works in unsigned simulator builds that can't use the Keychain.
    static var credentials: Credentials? {
        let d = UserDefaults.standard
        guard let server = d.string(forKey: "OPServerURL"), let token = d.string(forKey: "OPToken"),
              let url = URL(string: server) else { return nil }
        return Credentials(serverURL: url, apiToken: token)
    }
}
#endif
