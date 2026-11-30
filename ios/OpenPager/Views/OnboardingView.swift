import SwiftUI

struct OnboardingView: View {
    @EnvironmentObject private var model: AppModel
    @State private var serverURL = ""
    @State private var token = ""
    @State private var connecting = false
    @State private var error: String?
    @FocusState private var focus: Field?

    enum Field { case server, token }

    private var canConnect: Bool {
        !serverURL.trimmingCharacters(in: .whitespaces).isEmpty && !token.trimmingCharacters(in: .whitespaces).isEmpty && !connecting
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 28) {
                hero
                VStack(spacing: 12) {
                    field(icon: "server.rack") {
                        TextField("Server URL (pager.example.com)", text: $serverURL)
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.next)
                            .focused($focus, equals: .server)
                            .onSubmit { focus = .token }
                    }
                    field(icon: "key.fill") {
                        SecureField("API token", text: $token)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.go)
                            .focused($focus, equals: .token)
                            .onSubmit { if canConnect { Task { await connect() } } }
                        PasteButton(payloadType: String.self) { strings in
                            if let s = strings.first { token = s.trimmingCharacters(in: .whitespacesAndNewlines) }
                        }
                        .labelStyle(.iconOnly)
                        .buttonBorderShape(.capsule)
                        .tint(.accentColor)
                        .accessibilityLabel("Paste token")
                    }
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .transition(.opacity)
                    }
                }
                help
            }
            .padding(.horizontal, 24)
            .padding(.top, 48)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Color(.systemGroupedBackground))
        .safeAreaInset(edge: .bottom) {
            Button {
                Task { await connect() }
            } label: {
                HStack {
                    if connecting { ProgressView().tint(.white) }
                    Text(connecting ? "Connecting…" : "Connect").font(.headline)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            // Keep the button visibly a button while it's waiting for input.
            .allowsHitTesting(canConnect)
            .opacity(canConnect ? 1 : 0.45)
            .padding(.horizontal, 24)
            .padding(.vertical, 12)
            .background(Color(.systemGroupedBackground))
        }
        .animation(.default, value: error)
    }

    private var hero: some View {
        VStack(spacing: 12) {
            Image(systemName: "bell.and.waves.left.and.right.fill")
                .font(.system(size: 56))
                .foregroundStyle(.tint)
                .padding(18)
                .background(Color.accentColor.opacity(0.12), in: Circle())
            Text("OpenPager").font(.largeTitle.bold())
            Text("Pages from your own infrastructure, on your iPhone.")
                .font(.title3)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
    }

    private var help: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Where do I get these?", systemImage: "questionmark.circle").font(.subheadline.weight(.semibold))
            Text("Deploy the OpenPager server to your Cloudflare account. Setup prints your server address and API token, and a link that fills this in for you.")
                .font(.footnote)
                .foregroundStyle(.secondary)
            Link("Setup guide", destination: URL(string: "https://github.com/adit-rah/openpager#setup")!)
                .font(.footnote.weight(.semibold))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func field<Content: View>(icon: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon).foregroundStyle(.secondary).frame(width: 22)
            content()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func connect() async {
        focus = nil
        connecting = true
        error = nil
        defer { connecting = false }
        do {
            try await model.connect(serverURL: serverURL, token: token)
            Haptics.success()
        } catch let e as APIError where e.status == 401 {
            error = "That token was rejected. Check the API_TOKEN from setup."
            Haptics.warning()
        } catch {
            self.error = error.localizedDescription
            Haptics.warning()
        }
    }
}
