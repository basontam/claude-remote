import SwiftUI

struct OpenSession: Hashable {
    let row: SessionRow
    let remote: Remote
    var create = false
}

struct WorkspaceView: View {
    let host: Host?
    let manageHosts: () -> Void
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var connection: SSHConnection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("interface.appearance") private var appearance = "跟随系统"
    @State private var rows: [SessionRow] = []
    @State private var saved: [SessionRow] = []
    @ObservedObject private var inbox = CompletionInbox.shared
    @State private var current: OpenSession?
    @State private var query = ""
    @State private var drawer = false
    @State private var settings = false
    @State private var controls = false
    @State private var attachmentAction: String?
    @State private var nextSheet = ""
    @State private var logs = false
    @State private var creating = false
    @State private var files = false
    @AppStorage("chat.fold") private var fold = true
    @State private var issue = ""
    @State private var proposedPin = ""
    @State private var showTrust = false
    @State private var showKey = false
    @State private var authorizing = false
    @State private var password = ""
    @State private var busy = false
    @State private var draft = ""
    @State private var started = false
    @State private var connectionJob: Task<Void,Never>?
    private var remote: Remote? { connection.remote.flatMap { $0.hostID == host?.id ? $0 : nil } }
    private var visibleSession: String? {
        guard scenePhase == .active, !drawer, !settings, !controls, !files, let current, let host else { return nil }
        return CompletionInbox.key(host.id,current.row.id)
    }
    private var message: String { !issue.isEmpty ? issue : (connection.host?.id == host?.id ? connection.errorText : "") }
    private var status: String { guard let host else { return "添加主机" }; return connection.host?.id == host.id ? connection.status.label : "未连接" }
    private var matches: [SessionRow] {
        var ids = Set<String>()
        return (rows + saved).filter { ids.insert($0.id).inserted && (query.isEmpty || [$0.title,$0.cwd,$0.id,$0.conversationExcerpt ?? ""].contains { $0.localizedCaseInsensitiveContains(query) }) }
    }
    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment:.leading) {
                NavigationStack {
                    VStack(spacing:0) {
                        HStack(spacing:2) {
                            Button { setDrawer(true) } label: { Image(systemName:"sidebar.left").frame(width:44,height:44) }.accessibilityLabel("打开侧边栏")
                            Button { if current != nil { controls = true } else { settings = true } } label: {
                                HStack(spacing:5) { Text("Claude").font(.title3.weight(.semibold)); Image(systemName:"chevron.down").font(.caption2) }.frame(minHeight:44)
                            }.accessibilityLabel(current == nil ? "Claude，设置" : "Claude，会话设置")
                            Spacer()
                            Button { newChat() } label: { Image(systemName:"square.and.pencil").frame(width:44,height:44) }.accessibilityLabel("新建会话")
                        }.padding(.horizontal,10).buttonStyle(.plain)
                        if let current {
                            let client = remote ?? current.remote
                            ChatView(remote:client,destination:OpenSession(row:current.row,remote:client,create:current.create && client === current.remote),settings:$controls,attachmentAction:$attachmentAction)
                                .id(current.row.id + client.owner)
                        } else { welcome }
                    }.toolbar(.hidden,for:.navigationBar)
                }
                .accessibilityHidden(drawer)
                if !drawer {
                    Color.clear.frame(width:20).contentShape(Rectangle()).accessibilityHidden(true)
                        .gesture(DragGesture(minimumDistance:20).onEnded { if $0.translation.width > 45 && abs($0.translation.height) < $0.translation.width { setDrawer(true) } })
                }
                if drawer {
                    Color.black.opacity(0.23).ignoresSafeArea().onTapGesture { setDrawer(false) }.accessibilityHidden(true)
                    sidebar.frame(width:min(360,geometry.size.width * 0.86))
                        .background(Color(uiColor:.secondarySystemBackground).ignoresSafeArea()).transition(.move(edge:.leading))
                        .simultaneousGesture(DragGesture(minimumDistance:30).onEnded { if $0.translation.width < -65 && abs($0.translation.height) < -$0.translation.width { setDrawer(false) } })
                }
            }
        }
        .task(id:host?.pin) {
            guard let host else {
                draft = UserDefaults.standard.string(forKey:"compose.unpaired") ?? ""
                return
            }
            connection.select(host)
            guard !started else { return }
            started = true
            saved = UserDefaults.standard.data(forKey:"opened."+host.id.uuidString).flatMap { try? JSONDecoder().decode([SessionRow].self,from:$0) } ?? []
            let defaults = UserDefaults.standard
            if let initial = defaults.string(forKey:"compose.unpaired"), !initial.isEmpty,
               (defaults.string(forKey:"compose."+host.id.uuidString) ?? "").isEmpty {
                defaults.set(initial,forKey:"compose."+host.id.uuidString)
                defaults.removeObject(forKey:"compose.unpaired")
            }
            draft = defaults.string(forKey:"compose."+host.id.uuidString) ?? ""
            if !connection.wasDisconnected(host.id), let data = UserDefaults.standard.data(forKey:"active."+host.id.uuidString),
               let row = try? JSONDecoder().decode(SessionRow.self,from:data) { open(row) }
        }
        .onChange(of:draft) { _,value in UserDefaults.standard.set(value,forKey:"compose."+(host?.id.uuidString ?? "unpaired")) }
        .task(id:remote?.owner) {
            guard let remote else { return }
            await reload()
            while !Task.isCancelled {
                do { try await Task.sleep(for:.milliseconds(2400)) } catch { return }
                if !connection.paused, connection.status == .connected { await remote.drainParked(excluding:current?.row.id) }
            }
        }
        .task(id:drawer && scenePhase == .active && remote != nil) {
            guard drawer, scenePhase == .active, remote != nil else { return }
            while !Task.isCancelled {
                await reload()
                do { try await Task.sleep(for:.seconds(5)) } catch { return }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for:CompletionNotice.route)) { note in
            if let host, note.userInfo?["host"] as? String == host.id.uuidString, let data = note.userInfo?["row"] as? Data,
               let row = try? JSONDecoder().decode(SessionRow.self,from:data) {
                nextSheet = ""; settings = false; logs = false; files = false; creating = false
                showKey = false; authorizing = false
                open(row)
            }
        }
        .onChange(of:visibleSession,initial:true) { _,key in inbox.viewing(key) }
        .onDisappear { connectionJob?.cancel(); if inbox.visible == visibleSession { inbox.viewing(nil) } }
        .sheet(isPresented:$settings,onDismiss:finishSettings) { settingsPage.presentationDragIndicator(.visible) }
        .sheet(isPresented:$logs) { DiagnosticsView() }
        .sheet(isPresented:$creating) { if let remote { CreateForm(remote:remote) { open($0,create:true) } } }
        .sheet(isPresented:$showKey) { NavigationStack { IdentityView() } }
        .sheet(isPresented:$files) { if let remote { NavigationStack { WorkspaceBrowser(remote:remote,root:"/workspace/claude",fallbackToWorkspace:true).toolbar { Button("完成") { files = false } } } } }
        .sheet(isPresented:$authorizing,onDismiss:{ password = "" }) {
            NavigationStack {
                Form { if let host { LabeledContent("账户",value:host.user+"@"+host.address) }; SecureField("SSH 登录密码",text:$password) }
                    .navigationTitle("授权设备公钥").navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement:.cancellationAction) { Button("取消") { authorizing = false } }
                        ToolbarItem(placement:.confirmationAction) { Button("授权") { let value = password; authorizing = false; start(authorization:value) }.disabled(password.isEmpty) }
                    }
            }.presentationDetents([.medium,.large])
        }
        .alert("信任这台主机？",isPresented:$showTrust) {
            Button("取消",role:.cancel) {}
            Button("信任并连接") { if var trusted = host { trusted.pin = proposedPin; store.save(trusted); connection.select(trusted,explicitly:true) } }
        } message: { Text("请与主机管理员核对 SSH 指纹。\n\n"+proposedPin) }
    }
    @EnvironmentObject private var store: HostStore
    private func setDrawer(_ open: Bool) {
        if open { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder),to:nil,from:nil,for:nil) }
        withAnimation(reduceMotion ? nil : .easeOut(duration:0.2)) { drawer = open }
    }
    private var welcome: some View {
        VStack(spacing:0) {
            Spacer()
            Image("ClaudeMark").resizable().scaledToFit().frame(width:40,height:40).accessibilityHidden(true)
            Text("有什么可以帮你？").font(.title2.weight(.semibold)).padding(.top,14)
            if remote == nil {
                VStack(spacing:8) {
                    if let host { Text(host.user+"@"+host.address+":"+host.port).font(.caption).foregroundStyle(.secondary) }
                    if !message.isEmpty { Text(message).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center) }
                    if busy { ProgressView() }
                    else if let host, !host.pin.isEmpty && !message.isEmpty {
                        Button("用登录密码授权本机公钥") { authorizing = true }
                        Button("查看设备公钥") { showKey = true }
                    } else if host == nil { Button("添加主机",action:manageHosts) }
                    else if connection.status == .disconnected || host?.pin.isEmpty == true { Button("连接主机") { start() } }
                    else { Text(status).font(.footnote).foregroundStyle(.secondary) }
                }.font(.callout).padding(.top).padding(.horizontal)
            }
            Spacer()
            HStack(spacing:8) {
                Menu {
                    Button("新建会话",systemImage:"square.and.pencil") { if remote != nil { creating = true } else { start() } }
                    Button("从照片添加",systemImage:"photo") { beginAttachment("photo") }
                    Button("上传附件",systemImage:"paperclip") { beginAttachment("file") }
                    Button("工作区文件",systemImage:"folder") { files = true }.disabled(remote == nil)
                } label: { ComposerPlus() }.accessibilityLabel("会话操作")
                HStack {
                    TextField("给 Claude 发消息",text:$draft,axis:.vertical).lineLimit(1...5)
                    Button(action:firstMessage) { Image(systemName:"arrow.up.circle.fill").font(.title).frame(width:44,height:44) }
                        .accessibilityLabel("发送").disabled(draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                }.padding(.leading,14).background(Color(uiColor:.secondarySystemBackground),in:Capsule())
            }.buttonStyle(.plain).padding(.horizontal,12).padding(.vertical,6)
        }.frame(maxWidth:.infinity)
    }
    private var sidebar: some View {
        VStack(alignment:.leading,spacing:6) {
            HStack { Text("Claude Remote").font(.title2.bold()); Spacer()
                Button { setDrawer(false) } label: { Image(systemName:"sidebar.left").frame(width:44,height:44) }.accessibilityLabel("关闭侧边栏")
            }
            HStack { Image(systemName:"magnifyingglass").foregroundStyle(.secondary); TextField("搜索会话",text:$query).textInputAutocapitalization(.never).autocorrectionDisabled() }
                .padding(.horizontal,12).frame(minHeight:40).background(Color(uiColor:.systemBackground),in:RoundedRectangle(cornerRadius:12))
            Button { newChat() } label: { Label("新建会话",systemImage:"square.and.pencil").frame(maxWidth:.infinity,minHeight:44,alignment:.leading) }
            ScrollView {
                LazyVStack(alignment:.leading,spacing:1) {
                    let list = matches
                    ForEach([true,false],id:\.self) { today in
                        let group = list.filter { Calendar.current.isDateInToday(Date(timeIntervalSince1970:$0.mtime ?? 0)) == today }
                        if !group.isEmpty {
                            Text(today ? "今天" : "此前").font(.caption.weight(.semibold)).foregroundStyle(.secondary).padding(.top,12).padding(.horizontal,8)
                            ForEach(group) { row in
                                Button { open(row) } label: {
                                    HStack {
                                        Text(row.title).lineLimit(2)
                                        Spacer(minLength:4)
                                        if let host, let count = inbox.counts[CompletionInbox.key(host.id,row.id)] {
                                            Text(String(count)).font(.caption.monospacedDigit()).padding(.horizontal,6)
                                                .background(.quaternary,in:Capsule()).accessibilityLabel("\(count) 条未读")
                                        }
                                        if let remote { SessionBindingIndicator(remote:remote,sid:row.id) }
                                    }.padding(.horizontal,10).frame(minHeight:44).contentShape(Rectangle())
                                }.accessibilityLabel(row.title).accessibilityValue(host.flatMap { inbox.counts[CompletionInbox.key($0.id,row.id)] }.map { "\($0) 条未读" } ?? "")
                                    .background(current?.row.id == row.id ? Color.primary.opacity(0.07) : Color.clear,in:RoundedRectangle(cornerRadius:12))
                                    .contextMenu { if saved.contains(where:{ $0.id == row.id }) { Button("关闭已打开的会话") { closeSaved(row) } } }
                            }
                        }
                    }
                    if !message.isEmpty {
                        Text(message).font(.footnote).foregroundStyle(.secondary)
                        if remote != nil { Button("重新读取") { Task { await reload() } } }
                        else if let host, !host.pin.isEmpty {
                            Button("用登录密码授权本机公钥") { authorizing = true }
                            Button("查看设备公钥") { showKey = true }
                        }
                    }
                    if list.isEmpty && message.isEmpty { Text(query.isEmpty ? "暂无会话" : "没有匹配的会话").font(.footnote).foregroundStyle(.secondary).padding(8) }
                }
            }.refreshable { await reload() }
            Divider()
            HStack {
                Button { manageHosts() } label: {
                    HStack { Image(systemName:"server.rack").padding(8).background(.quaternary,in:RoundedRectangle(cornerRadius:10))
                        VStack(alignment:.leading) { Text(host?.title ?? "主机管理"); Text(status).font(.caption).foregroundStyle(.secondary) }
                        Spacer()
                    }
                }.accessibilityLabel("主机管理")
                Button { settings = true } label: { Image(systemName:"gearshape").frame(width:44,height:44) }.accessibilityLabel("设置")
            }.padding(.vertical,4)
        }.buttonStyle(.plain).padding(.horizontal,14).padding(.top,4)
    }
    private var settingsPage: some View {
        NavigationStack {
            Form {
                Section("连接") {
                    Button { nextSheet = "hosts"; settings = false } label: { LabeledContent { Text(host?.title ?? "添加主机") } label: { Label("主机管理",systemImage:"server.rack") } }
                    Button { nextSheet = "logs"; settings = false } label: { Label("运行日志",systemImage:"list.bullet") }
                }
                Section("工作区") {
                    Button { nextSheet = "files"; settings = false } label: {
                        Label("工作区文件与目录选择",systemImage:"folder")
                    }.disabled(remote == nil)
                    Toggle("完成后折叠工作过程",isOn:$fold)
                }
                Section("显示") {
                    Picker(selection:$appearance) { ForEach(["跟随系统","浅色","深色"],id:\.self) { Text($0) } } label: { Label("外观",systemImage:"circle.lefthalf.filled") }.pickerStyle(.navigationLink)
                }
                Section("当前会话") {
                    if current != nil {
                        Button { nextSheet = "controls"; settings = false } label: { Label("会话设置",systemImage:"slider.horizontal.3") }
                    } else {
                        Text("打开一个会话后，可调整模型、推理强度和权限模式。").foregroundStyle(.secondary)
                        Button("选择会话") { nextSheet = "sessions"; settings = false }
                    }
                }
            }.navigationTitle("设置").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button { settings = false } label: { Image(systemName:"xmark") }.accessibilityLabel("完成") }
        }.tint(.primary)
    }
    private func finishSettings() {
        switch nextSheet {
        case "files": files = true
        case "sessions": setDrawer(true)
        case "hosts": manageHosts()
        case "logs": logs = true
        case "controls": setDrawer(false); controls = true
        default: break
        }
        nextSheet = ""
    }
    private func newChat() {
        if let host { WorkActivity.shared.clear(host:host.id) }
        controls = false; attachmentAction = nil; current = nil; setDrawer(false)
        if let host { UserDefaults.standard.removeObject(forKey:"active."+host.id.uuidString) }
    }
    private func open(_ row: SessionRow, create: Bool = false) {
        guard let host else { return }
        if let previous = current, previous.row.id != row.id, let sid = UUID(uuidString:previous.row.id) {
            WorkActivity.shared.clear(host:host.id,session:sid)
        }
        current = OpenSession(row:row,remote:remote ?? Remote(owner:UUID().uuidString,hostID:host.id),create:create)
        saved.removeAll { $0.id == row.id }; saved.insert(row,at:0); persistSaved()
        if let data = try? JSONEncoder().encode(row) { UserDefaults.standard.set(data,forKey:"active."+host.id.uuidString) }
        controls = false; setDrawer(false)
    }
    private func beginAttachment(_ action: String) {
        guard remote != nil else { start(); return }
        let row = SessionRow(id:UUID().uuidString.lowercased(),summary:"",cwd:"/workspace/claude")
        if let host, !draft.isEmpty {
            UserDefaults.standard.set(draft,forKey:"chat."+host.id.uuidString+"."+row.id+".draft")
            draft = ""
        }
        attachmentAction = action
        open(row,create:true)
    }
    private func firstMessage() {
        guard let host, remote != nil else { start(); return }
        let title = draft.components(separatedBy:.controlCharacters).joined(separator:" ").trimmingCharacters(in:.whitespacesAndNewlines)
        let row = SessionRow(id:UUID().uuidString.lowercased(),summary:String(title.prefix(48)),cwd:"/workspace/claude")
        do {
            let data = try JSONEncoder().encode(Outbox(waiting:[draft]))
            UserDefaults.standard.set(data,forKey:"chat."+host.id.uuidString+"."+row.id+".outbox")
            draft = ""; open(row,create:true)
        } catch { issue = error.localizedDescription }
    }
    private func persistSaved() {
        guard let host else { return }
        if let data = try? JSONEncoder().encode(saved) { UserDefaults.standard.set(data,forKey:"opened."+host.id.uuidString) }
    }
    private func closeSaved(_ row: SessionRow) {
        remote?.closeSession(row.id)
        saved.removeAll { $0.id == row.id }; persistSaved()
        if current?.row.id == row.id { newChat() }
    }
    private func start(authorization: String? = nil) {
        guard let host else { manageHosts(); return }
        guard !busy else { return }
        busy = true; issue = ""
        connectionJob = Task {
            defer { busy = false }
            do {
                if host.pin.isEmpty { let pin = try await SSH.shared.run("probe",host.endpoint); try Task.checkCancellation(); proposedPin = pin; showTrust = true; return }
                if let authorization {
                    let key = try await SSH.shared.key()
                    try Task.checkCancellation()
                    _ = try await SSH.shared.run("authorize",host.endpoint + [host.pin,authorization,key.publicKey])
                }
                try Task.checkCancellation()
                connection.select(host,explicitly:true)
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
    }
    private func reload() async {
        guard let remote else { return }
        do {
            let catalog = try await remote.catalog()
            guard !Task.isCancelled, self.remote === remote else { return }
            rows = catalog; issue = ""
        } catch { if !Task.isCancelled, self.remote === remote { issue = error.localizedDescription } }
    }
}

private struct SessionBindingIndicator: View {
    @ObservedObject var remote: Remote
    let sid: String
    var body: some View {
        if remote.bindings[sid.lowercased()] != nil {
            Image(systemName:"link").font(.caption).foregroundStyle(.secondary).accessibilityLabel("终端已接回")
        } else if remote.takenOver.contains(sid.lowercased()) {
            Image(systemName:"arrow.triangle.swap").font(.caption).foregroundStyle(.secondary).accessibilityLabel("其他设备已接管")
        }
    }
}

struct ComposerPlus: View {
    var body: some View { Image(systemName:"plus").font(.title3).frame(width:44,height:44).overlay { Circle().strokeBorder(.quaternary) } }
}

struct CreateForm: View {
    let remote: Remote
    @State private var picking = false
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var cwd = "/workspace/claude"
    let open: (SessionRow) -> Void
    var body: some View {
        NavigationStack {
            Form {
                Section("会话名称") { TextField("可选", text: $name) }
                Section("工作目录") {
                    TextField("/workspace/claude", text: $cwd).autocorrectionDisabled().textInputAutocapitalization(.never)
                    Button("浏览远端目录",systemImage:"folder") { picking = true }
                }
            }
            .sheet(isPresented:$picking) {
                RemoteDirectoryPicker(remote:remote,initial:cwd,managedOnly:true) { cwd = $0 }
            }
            .navigationTitle("新建会话").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建") {
                        guard let path = try? Remote.directory(cwd) else { return }
                        let row = SessionRow(id: UUID().uuidString.lowercased(), summary: name, cwd: path)
                        dismiss(); open(row)
                    }.disabled(name.count > 120 || (try? Remote.directory(cwd)) == nil)
                }
            }
        }
    }
}
