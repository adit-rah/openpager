import SwiftUI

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
        }
    }
}

/// App-wide state: connection to the server.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var credentials: Credentials? = Credentials.load()
    @Published var serverConfig: ServerConfig?

    var api: APIClient? { credentials.map { APIClient(credentials: $0) } }

    /// Validate the server + token, store them, and register for pushes.
    func connect(serverURL: String, token: String) async throws {
        var s = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.lowercased().hasPrefix("http") { s = "https://" + s }
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s), url.host != nil else {
            throw APIError(status: 0, message: "That doesn't look like a valid URL")
        }
        let creds = Credentials(serverURL: url, apiToken: token.trimmingCharacters(in: .whitespacesAndNewlines))
        let config = try await APIClient(credentials: creds).config()
        creds.save()
        credentials = creds
        serverConfig = config
        await PushManager.shared.requestPermissionAndRegister()
    }

    func loadConfig() async {
        guard let api else { return }
        serverConfig = try? await api.config()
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
        credentials = nil
        serverConfig = nil
        UIApplication.shared.unregisterForRemoteNotifications()
    }
}
