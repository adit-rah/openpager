import SwiftUI

struct OnboardingView: View {
    @EnvironmentObject private var model: AppModel
    @State private var serverURL = ""
    @State private var token = ""
    @State private var connecting = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Image(systemName: "bell.and.waves.left.and.right.fill")
                            .font(.system(size: 44))
                            .foregroundStyle(.tint)
                        Text("OpenPager")
                            .font(.largeTitle.bold())
                        Text("Connect to your OpenPager Worker to start receiving pages.")
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 8)
                    .listRowBackground(Color.clear)
                }

                Section {
                    TextField("https://openpager.you.workers.dev", text: $serverURL)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("API token", text: $token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Server")
                } footer: {
                    Text("The API token is the `API_TOKEN` secret you set with `wrangler secret put API_TOKEN`. It's stored in the iOS Keychain on this device only.")
                }

                if let error {
                    Section { ErrorBanner(message: error).listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
                }

                Section {
                    Button {
                        Task { await connect() }
                    } label: {
                        HStack {
                            Spacer()
                            if connecting { ProgressView() } else { Text("Connect").bold() }
                            Spacer()
                        }
                    }
                    .disabled(serverURL.isEmpty || token.isEmpty || connecting)
                }
            }
        }
    }

    private func connect() async {
        connecting = true
        error = nil
        defer { connecting = false }
        do {
            try await model.connect(serverURL: serverURL, token: token)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
