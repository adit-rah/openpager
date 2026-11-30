import Foundation
import Security

/// Small Keychain wrapper. Items use `AfterFirstUnlock` so notification actions
/// (Acknowledge from the lock screen) can read the API token while the phone is locked.
enum Keychain {
    private static let service = "dev.openpager.credentials"

    static func set(_ value: String?, for key: String) {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(base as CFDictionary)
        guard let value, let data = value.data(using: .utf8) else { return }
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        if status != errSecSuccess {
            print("OpenPager: Keychain write for \(key) failed (OSStatus \(status))")
        }
    }

    static func get(_ key: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
}

/// Persisted connection settings for the OpenPager server.
struct Credentials: Equatable {
    var serverURL: URL
    var apiToken: String

    private static let urlKey = "serverURL"
    private static let tokenKey = "apiToken"

    static func load() -> Credentials? {
        guard let s = Keychain.get(urlKey), let url = URL(string: s), let token = Keychain.get(tokenKey) else { return nil }
        return Credentials(serverURL: url, apiToken: token)
    }

    func save() {
        Keychain.set(serverURL.absoluteString, for: Self.urlKey)
        Keychain.set(apiToken, for: Self.tokenKey)
    }

    static func clear() {
        Keychain.set(nil, for: urlKey)
        Keychain.set(nil, for: tokenKey)
    }
}
