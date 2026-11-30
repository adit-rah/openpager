import SwiftUI

// MARK: - Formatting (shared, allocated once)

enum Fmt {
    static let relative: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .abbreviated
        return f
    }()

    static let durationFormatter: DateComponentsFormatter = {
        let f = DateComponentsFormatter()
        f.allowedUnits = [.day, .hour, .minute]
        f.unitsStyle = .short
        f.maximumUnitCount = 2
        return f
    }()

    static func ago(_ date: Date, now: Date = Date()) -> String {
        if now.timeIntervalSince(date) < 60 { return "just now" }
        return relative.localizedString(for: date, relativeTo: now)
    }

    static func duration(_ seconds: TimeInterval) -> String {
        seconds < 60 ? "<1 min" : (durationFormatter.string(from: seconds) ?? "")
    }
}

extension Date {
    var relative: String { Fmt.ago(self) }
}

// MARK: - Severity

struct SeverityIcon: View {
    let severity: Severity
    var muted = false
    var size: CGFloat = 34

    var body: some View {
        Image(systemName: severity.icon)
            .font(.system(size: size * 0.48, weight: .semibold))
            .foregroundStyle(muted ? Color.secondary : severity.color)
            .frame(width: size, height: size)
            .background((muted ? Color.secondary : severity.color).opacity(0.15), in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// Icon + text with tight, consistent spacing (Label's spacing varies by context).
struct IconText: View {
    let text: String
    let systemImage: String
    var spacing: CGFloat = 4

    init(_ text: String, systemImage: String, spacing: CGFloat = 4) {
        self.text = text
        self.systemImage = systemImage
        self.spacing = spacing
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: spacing) {
            Image(systemName: systemImage).imageScale(.small)
            Text(text)
        }
    }
}

struct SeverityBadge: View {
    let severity: Severity
    var body: some View {
        IconText(severity.label, systemImage: severity.icon)
            .font(.caption.weight(.semibold))
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(severity.color.opacity(0.15), in: Capsule())
            .foregroundStyle(severity.color)
    }
}

struct StatusBadge: View {
    let status: AlertStatus
    var snoozed = false

    var body: some View {
        let color = snoozed ? Color.purple : status.color
        IconText(snoozed ? "Snoozed" : status.label, systemImage: snoozed ? "moon.zzz.fill" : status.icon)
            .font(.caption.weight(.semibold))
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(color.opacity(0.15), in: Capsule())
            .foregroundStyle(color)
    }
}

extension AlertStatus {
    var icon: String {
        switch self {
        case .triggered: return "bell.fill"
        case .acknowledged: return "hand.raised.fill"
        case .resolved: return "checkmark.circle.fill"
        }
    }
}

// MARK: - Banners & cards

struct ErrorBanner: View {
    let message: String
    var retry: (() -> Void)?

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "wifi.exclamationmark")
            Text(message).font(.footnote).lineLimit(2)
            Spacer(minLength: 0)
            if let retry {
                Button("Retry", action: retry).font(.footnote.weight(.semibold)).buttonStyle(.borderless)
            }
        }
        .foregroundStyle(.white)
        .padding(12)
        .background(Color.red.gradient, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

/// Plain rounded card used for headers.
struct Card<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

/// Small tappable count chip (e.g. "2 triggered").
struct CountChip: View {
    let count: Int
    let label: String
    let color: Color
    var body: some View {
        HStack(spacing: 5) {
            Text("\(count)").font(.subheadline.weight(.bold).monospacedDigit())
            Text(label).font(.subheadline)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .foregroundStyle(count > 0 ? color : Color.secondary)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background((count > 0 ? color : Color.secondary).opacity(0.12), in: Capsule())
    }
}

// MARK: - Helpers

/// Copies text and gives haptic feedback.
func copyToPasteboard(_ text: String) {
    UIPasteboard.general.string = text
    Haptics.success()
}

enum Haptics {
    static func success() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
    static func warning() { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
    static func tap() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
}
