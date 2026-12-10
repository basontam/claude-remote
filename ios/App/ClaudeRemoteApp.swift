import SwiftUI
import UniformTypeIdentifiers

@main
struct ClaudeRemoteApp: App {
    @UIApplicationDelegateAdaptor(CompletionNotice.self) private var notificationDelegate
    @StateObject private var store = HostStore()
    @StateObject private var connection = SSHConnection()
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showCover = true
    @AppStorage("interface.appearance") private var appearance = "跟随系统"
    var body: some Scene {
        WindowGroup {
            ZStack {
                HostsView().environmentObject(store).environmentObject(connection).accessibilityHidden(showCover)
                if showCover { LaunchCover().ignoresSafeArea().transition(.opacity) }
            }
            .preferredColorScheme(appearance == "深色" ? .dark : appearance == "浅色" ? .light : nil)
            .onChange(of:phase,initial:true) { _,phase in connection.phaseChanged(phase) }
            .task {
                guard showCover else { return }
                do { try await Task.sleep(for:.milliseconds(580)) } catch { return }
                withAnimation(reduceMotion ? nil : .easeOut(duration:0.24)) { showCover = false }
            }
        }
    }
}

@MainActor
final class HostStore: ObservableObject {
    @Published var hosts: [Host] {
        didSet { if let data = try? JSONEncoder().encode(hosts) { UserDefaults.standard.set(data, forKey: "hosts") } }
    }
    init() {
        hosts = UserDefaults.standard.data(forKey: "hosts").flatMap { try? JSONDecoder().decode([Host].self, from: $0) } ?? []
    }
    func save(_ host: Host) {
        if let index = hosts.firstIndex(where: { $0.id == host.id }) { hosts[index] = host }
        else { hosts.append(host) }
    }
}

struct HostsView: View {
    @EnvironmentObject private var connection: SSHConnection
    @EnvironmentObject private var store: HostStore
    @State private var didRestoreHost = false
    @State private var selected = UserDefaults.standard.string(forKey:"ssh.lastHost").flatMap(UUID.init(uuidString:))
    @SceneStorage("selectedHost") private var rememberedHost = ""
    @State private var managingHosts = false
    private var host: Host? { store.hosts.first { $0.id == selected } }

    var body: some View {
        WorkspaceView(host:host, manageHosts:{ managingHosts = true })
            .id(host.map { $0.endpoint.joined(separator:"\n") + $0.id.uuidString } ?? "welcome")
            .onAppear {
                guard !didRestoreHost else { return }
                didRestoreHost = true
                let pending = UserDefaults.standard.string(forKey:"notification.host").flatMap(UUID.init(uuidString:))
                selected = [pending,selected,UUID(uuidString:rememberedHost),store.hosts.first?.id]
                    .compactMap { $0 }.first { id in store.hosts.contains { $0.id == id } }
                UserDefaults.standard.removeObject(forKey:"notification.host")
            }
            .onOpenURL { url in
                guard let target = WorkAttributes.destination(url),
                      store.hosts.contains(where:{ $0.id == target.host }) else { return }
                let key = target.host.uuidString, defaults = UserDefaults.standard
                let active = defaults.data(forKey:"active."+key).flatMap { try? JSONDecoder().decode(SessionRow.self,from:$0) }
                let saved = defaults.data(forKey:"opened."+key).flatMap { try? JSONDecoder().decode([SessionRow].self,from:$0) } ?? []
                guard let row = ([active].compactMap { $0 } + saved).first(where:{ UUID(uuidString:$0.id) == target.session }),
                      let data = try? JSONEncoder().encode(row) else { return }
                managingHosts = false
                defaults.set(data,forKey:"active."+key)
                defaults.set(key,forKey:"notification.host")
                NotificationCenter.default.post(name:CompletionNotice.route,object:nil,userInfo:["host":key,"row":data])
            }
            .onReceive(NotificationCenter.default.publisher(for:CompletionNotice.route)) { note in
                if let host = note.userInfo?["host"] as? String { selected = UUID(uuidString:host); UserDefaults.standard.removeObject(forKey:"notification.host") }
            }
            .onChange(of:selected) { _,value in rememberedHost = value?.uuidString ?? "" }
            .sheet(isPresented:$managingHosts) {
                HostList(selected:$selected) { managingHosts = false }
            }
    }
}

private struct HostList: View {
    @EnvironmentObject private var store: HostStore
    @EnvironmentObject private var connection: SSHConnection
    @Binding var selected: UUID?
    let close: () -> Void
    @State private var editor: Host?
    @State private var deleting: Host?
    @State private var keys = false
    @State private var quota = false
    @State private var usage = Snapshot()
    @State private var usageIssue = ""

    var body: some View {
        NavigationStack {
            List {
                ForEach(store.hosts) { host in
                    Button {
                        selected = host.id; close()
                    } label: {
                        HStack {
                            Label {
                                VStack(alignment:.leading) {
                                    Text(host.title)
                                    Text("\(host.user)@\(host.address):\(host.port)").font(.caption).foregroundStyle(.secondary)
                                }
                            } icon: { Image(systemName:"server.rack") }
                            Spacer()
                            if selected == host.id { Image(systemName:"checkmark").accessibilityLabel("当前主机") }
                        }
                    }
                    .swipeActions {
                        Button("删除", role:.destructive) { deleting = host }
                        Button("编辑") { editor = host }
                    }
                    .contextMenu { Button("编辑主机") { editor = host }; Button("删除主机",role:.destructive) { deleting = host } }
                }
                Button("设备密钥",systemImage:"key") { keys = true }
                if let host = store.hosts.first(where:{ $0.id == selected }), connection.host?.id == host.id {
                    Section { LabeledContent("SSH",value:connection.status.label)
                        if let client = connection.remote, client.hostID == host.id {
                            Button("上下文与额度",systemImage:"gauge.medium") {
                                Task {
                                    do { usage = try await client.lifecycleUsage(); usageIssue = "" }
                                    catch { usageIssue = error.localizedDescription }
                                    quota = true
                                }
                            }
                        }
                        if connection.status != .disconnected { Button("断开连接") { connection.disconnect() } }
                        else if !host.pin.isEmpty { Button("重新连接") { connection.select(host,explicitly:true); close() } }
                    }
                }
            }
            .navigationTitle("主机管理").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement:.topBarLeading) { Button("添加主机",systemImage:"plus") { editor = Host() } }
                ToolbarItem(placement:.confirmationAction) { Button("完成",action:close) }
            }
            .sheet(item:$editor) { host in HostForm(host:host) { updated in store.save(updated); selected = updated.id; close() } }
            .sheet(isPresented:$quota) {
                NavigationStack { Form { if usageIssue.isEmpty { QuotaSection(state:usage) } else { Text(usageIssue) } }
                    .navigationTitle("上下文与额度").toolbar { Button("完成") { quota = false } } }
            }
            .sheet(isPresented:$keys) { NavigationStack { IdentityView() } }
            .alert("删除这台主机？",isPresented:Binding(get:{ deleting != nil },set:{ if !$0 { deleting = nil } })) {
                Button("删除",role:.destructive) {
                    guard let id = deleting?.id else { return }
                    if connection.host?.id == id { connection.disconnect() }
                    store.hosts.removeAll { $0.id == id }
                    if selected == id { selected = store.hosts.first?.id }
                }
                Button("取消",role:.cancel) {}
            }
        }
    }
}

struct HostForm: View {
    @Environment(\.dismiss) private var dismiss
    @State var host: Host
    let save: (Host) -> Void
    private let original: Host
    init(host: Host, save: @escaping (Host) -> Void) {
        _host = State(initialValue: host); original = host; self.save = save
    }
    var body: some View {
        NavigationStack {
            Form {
                Section("SSH 连接") {
                    TextField("主机地址", text: $host.address).keyboardType(.URL)
                    TextField("端口", text: $host.port).keyboardType(.numberPad)
                    TextField("登录账户", text: $host.user).textContentType(.username)
                }
                Section("显示名称") { TextField("可选", text: $host.name) }
                Section { NavigationLink("查看设备公钥") { IdentityView() }.accessibilityIdentifier("host-form-device-key") }
            }
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .navigationTitle(original.valid ? "编辑主机" : "添加主机").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        if host.endpoint != original.endpoint { host.pin = "" }
                        save(host); dismiss()
                    }.disabled(!host.valid)
                }
            }
        }
    }
}

struct IdentityView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var publicKey = ""
    @State private var issue = ""
    @State private var importing = false
    @State private var pem: String?
    @State private var password = ""
    @State private var confirm = false
    @State private var copied = false
    @State private var algorithm: String?
    var body: some View {
        Form {
            Section {
                if publicKey.isEmpty && issue.isEmpty { ProgressView("读取设备密钥") }
                else if !publicKey.isEmpty {
                    Text(publicKey).font(.footnote.monospaced()).textSelection(.enabled)
                    Button(copied ? "已复制公钥" : "复制公钥", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = publicKey; copied = true
                    }
                    ShareLink(item: publicKey) { Label("共享公钥", systemImage: "square.and.arrow.up") }
                }
            } header: { Text("设备公钥") } footer: { Text("将这行公钥添加到目标账户的 ~/.ssh/authorized_keys，再连接主机。") }
            Section {
                Menu("生成设备密钥",systemImage:"key.fill") {
                    ForEach(["Ed25519","RSA 4096"],id:\.self) { name in Button(name) { algorithm = name; confirm = true } }
                }
                Button("从文件导入私钥", systemImage: "square.and.arrow.down") { importing = true }
                if pem != nil {
                    SecureField("私钥口令（如有）", text: $password)
                    Button("替换设备密钥") { confirm = true }
                }
            }
            if !issue.isEmpty { Section { Text(issue).foregroundStyle(.red) } }
        }
        .navigationTitle("设备密钥").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        .task { do { publicKey = try await SSH.shared.key().publicKey } catch { issue = error.localizedDescription } }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.data]) { result in
            do {
                let url = try result.get()
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard (1...65536).contains(size) else { throw RemoteError("私钥文件大小无效") }
                pem = try String(contentsOf: url, encoding: .utf8); password = ""; issue = ""
            } catch { if (error as NSError).code != NSUserCancelledError { issue = error.localizedDescription } }
        }
        .alert("替换本机的 SSH 身份？", isPresented: $confirm) {
            Button("替换", role: .destructive) {
                guard pem != nil || algorithm != nil else { return }
                Task {
                    do { publicKey = try await SSH.shared.makeKey(pem: algorithm == nil ? pem : nil, password: password, algorithm:algorithm ?? "Ed25519").publicKey
                        self.pem = nil; algorithm = nil; password = ""; issue = ""; copied = false
                    } catch { issue = error.localizedDescription }
                }
            }
            Button("取消", role: .cancel) { algorithm = nil }
        } message: { Text("使用旧公钥的主机需要授权新公钥。") }
    }
}
