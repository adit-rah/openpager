import UserNotifications

/// Decrypts end-to-end encrypted OpenPager notifications before iOS shows them.
/// If anything fails, the generic text sent by the server ("New critical alert") is shown instead,
/// and the lock-screen actions still work because the alert id travels in the clear.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttempt: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        self.contentHandler = contentHandler
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        bestAttempt = content

        if let sealed = content.userInfo["e"] as? String,
           let key = PushKey.load(),
           let data = try? PushKey.open(sealed, with: key),
           let message = try? JSONDecoder().decode(SealedNotification.self, from: data) {
            content.title = message.title
            content.subtitle = message.subtitle ?? ""
            content.body = message.body
            if let thread = message.threadId, !thread.isEmpty {
                content.threadIdentifier = thread
            }
        }
        contentHandler(content)
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttempt {
            contentHandler(bestAttempt)
        }
    }
}
