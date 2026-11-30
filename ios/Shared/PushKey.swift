import CryptoKit
import Foundation
import Security

/// The per-device key used for end-to-end encrypted push content.
///
/// The app generates it and registers it with its OpenPager server; the server seals each
/// notification's text with AES-256-GCM, so neither a relay nor Apple can read it. The
/// Notification Service Extension opens it on the device. The key lives in a Keychain access
/// group shared by the app and the extension.
enum PushKey {
    private static let service = "dev.openpager.pushkey"
    private static let account = "default"

    /// "$(AppIdentifierPrefix)$(OPENPAGER_BUNDLE_ID).shared", injected via Info.plist.
    static var accessGroup: String? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "OpenPagerKeychainGroup") as? String,
              !g.isEmpty, !g.contains("$(") else { return nil }
        return g
    }

    private static func baseQuery() -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup { q[kSecAttrAccessGroup as String] = accessGroup }
        return q
    }

    static func load() -> SymmetricKey? {
        var q = baseQuery()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data, data.count == 32 else {
            return nil
        }
        return SymmetricKey(data: data)
    }

    static func loadOrCreate() -> SymmetricKey {
        if let key = load() { return key }
        let key = SymmetricKey(size: .bits256)
        var q = baseQuery()
        q[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        // The extension runs while the phone is locked.
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemDelete(baseQuery() as CFDictionary)
        SecItemAdd(q as CFDictionary, nil)
        return key
    }

    /// Forget the key (e.g. on sign-out). A new one is created on next registration.
    static func reset() {
        SecItemDelete(baseQuery() as CFDictionary)
    }

    static func base64(_ key: SymmetricKey) -> String {
        key.withUnsafeBytes { Data($0) }.base64EncodedString()
    }

    /// Opens `nonce || ciphertext || tag` (base64) as produced by the server.
    static func open(_ sealedBase64: String, with key: SymmetricKey) throws -> Data {
        guard let combined = Data(base64Encoded: sealedBase64) else { throw CocoaError(.coderReadCorrupt) }
        return try AES.GCM.open(AES.GCM.SealedBox(combined: combined), using: key)
    }
}

/// The encrypted part of a notification.
struct SealedNotification: Decodable {
    let title: String
    let subtitle: String?
    let body: String
    let threadId: String?

    enum CodingKeys: String, CodingKey {
        case title, subtitle, body
        case threadId = "thread_id"
    }
}
