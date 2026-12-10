import SwiftUI
import QuickLook

struct FileEntry: Decodable, Identifiable {
    var id: String { name }
    let name, kind: String
    let size: Int64
}
private struct DirectoryPage: Decodable { let entries: [FileEntry]; let more: Bool }

extension Remote {
    static func browseDirectory(_ value: String) throws -> String {
        var path = value.trimmingCharacters(in:.whitespacesAndNewlines)
        if path == "/workspace" || path.hasPrefix("/workspace/") { path = workspace + path.dropFirst(10) }
        while path.hasSuffix("/") { path.removeLast() }
        let parts = path.split(separator:"/")
        guard path.hasPrefix("/"), !parts.isEmpty, !parts.contains(".."), !parts.contains("."),
              !path.contains("\\"), !path.unicodeScalars.contains(where:CharacterSet.controlCharacters.contains)
        else { throw RemoteError("请输入有效的远端目录绝对路径") }
        return path
    }
    var browsePreference: String { "workspace.browse." + hostID.uuidString }
    func readDirectory(_ value: String) throws -> String {
        let path = try Self.browseDirectory(value)
        if let chosen = UserDefaults.standard.string(forKey:browsePreference),
           path == chosen || path.hasPrefix(chosen + "/") { return path }
        return try Self.directory(path)
    }
    fileprivate func listDirectory(root: String, path: String = "", offset: Int = 0) async throws -> DirectoryPage {
        let (command,input) = try fileRequest(["op":"list","root":root,"path":path,"offset":offset])
        let raw = try await exec(command,input)
        return try JSONDecoder().decode(DirectoryPage.self,from:Data(raw.utf8))
    }
    static func draftDeleteRequest(_ path: String, root: String) throws -> [String:Any] {
        let project = try directory(root)
        let virtual = "/workspace" + project.dropFirst(workspace.count)
        let prefix = virtual + "/.tmp/"
        guard path.hasPrefix(prefix) else { throw RemoteError("附件不属于当前项目临时目录") }
        let name = String(path.dropFirst(prefix.count))
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
              !name.unicodeScalars.contains(where:CharacterSet.controlCharacters.contains) else { throw RemoteError("附件名称无效") }
        return ["op":"delete","root":project,"name":name]
    }
    func deleteDraftUpload(_ path: String, root: String) async throws {
        let spec = try Self.draftDeleteRequest(path,root:root)
        let command = "python3 -I -B - " + Self.quote(try Self.json(spec).base64EncodedString())
        let receipt = try await Self.dict(exec(command,Self.resource("workspace-upload","py")))
        guard receipt["name"] as? String == spec["name"] as? String, receipt["deleted"] is Bool else { throw RemoteError("附件清理回执不匹配") }
    }
    func fileRequest(_ fields: [String: Any]) throws -> (String, String) {
        ("python3 -I -B - " + Self.quote(try Self.json(fields).base64EncodedString()), try Self.resource("workspace-read", "py"))
    }
    func upload(_ url: URL, root: String, id: String = UUID().uuidString) async throws -> String {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let size = try file.seekToEnd()
        try file.seek(toOffset: 0)
        let path = try Self.directory(root)
        let payload = try Self.json(["name": url.lastPathComponent, "root": path, "size": size])
        let cmd = "python3 -I -B -c " + Self.quote(try Self.resource("workspace-upload", "py")) + " " + Self.quote(payload.base64EncodedString())
        let raw = try await SSH.shared.run("upload", [owner, cmd, String(file.fileDescriptor), String(size), id])
        let parts = raw.split(separator: "\n", maxSplits: 1)
        guard parts.count == 2 else { throw RemoteError("上传回执不完整") }
        let info = try Self.dict(String(parts[1]))
        guard info["sha256"] as? String == String(parts[0]), (info["bytes"] as? NSNumber)?.uint64Value == size,
              let name = info["name"] as? String, !name.isEmpty, !name.contains("/"), !name.contains("\\"), name != ".", name != "..",
              !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { throw RemoteError("附件校验失败") }
        let uploaded = "/workspace" + path.dropFirst(Self.workspace.count) + "/.tmp/" + name
        DraftThumbnail.cache(url,host:hostID,path:uploaded)
        return uploaded
    }
}

struct WorkspaceBrowser: View {
    let remote: Remote
    let root: String
    let fallbackToWorkspace: Bool
    @State private var chosen: String?
    @State private var picking = false

    init(remote: Remote, root: String, fallbackToWorkspace: Bool) {
        self.remote = remote; self.root = root; self.fallbackToWorkspace = fallbackToWorkspace
        _chosen = State(initialValue:UserDefaults.standard.string(forKey:remote.browsePreference))
    }
    var body: some View {
        WorkspaceFiles(remote:remote,root:chosen ?? root,fallbackToWorkspace:chosen == nil && fallbackToWorkspace)
            .id(chosen ?? root)
            .toolbar {
                ToolbarItem(placement:.topBarLeading) {
                    Button("选择工作区",systemImage:"folder.badge.gearshape") { picking = true }
                }
            }
            .sheet(isPresented:$picking) {
                RemoteDirectoryPicker(remote:remote,initial:chosen ?? root,managedOnly:false,
                    restoreDefault:chosen == nil ? nil : {
                        UserDefaults.standard.removeObject(forKey:remote.browsePreference); chosen = nil
                    }) { path in
                        UserDefaults.standard.set(path,forKey:remote.browsePreference); chosen = path
                    }
            }
    }
}

struct RemoteDirectoryPicker: View {
    let remote: Remote
    let managedOnly: Bool
    let restoreDefault: (() -> Void)?
    let select: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var path: String
    @State private var directories: [FileEntry] = []
    @State private var verifiedPath: String?
    @State private var offset = 0
    @State private var more = false
    @State private var loading = false
    @State private var issue = ""
    @State private var input = ""
    @State private var typing = false

    init(remote: Remote, initial: String, managedOnly: Bool, restoreDefault: (() -> Void)? = nil, select: @escaping (String) -> Void) {
        self.remote = remote; self.managedOnly = managedOnly
        self.restoreDefault = restoreDefault; self.select = select
        let start = try? Remote.browseDirectory(initial)
        _path = State(initialValue: (managedOnly ? start.flatMap { try? Remote.directory($0) } : start) ?? Remote.workspace)
    }
    private var parent: String? {
        guard let split = path.lastIndex(of:"/"), split != path.startIndex,
              !managedOnly || path != Remote.workspace else { return nil }
        return String(path[..<split])
    }
    var body: some View {
        NavigationStack {
            List {
                Section("当前目录") {
                    Text(path).font(.callout).accessibilityIdentifier("picker-path")
                    if let parent { Button("上一级目录",systemImage:"arrow.up") { path = parent } }
                    Button("输入路径…",systemImage:"keyboard") { input = path; typing = true }
                }
                Section("子目录") {
                    if loading { ProgressView("正在读取目录…") }
                    if !issue.isEmpty {
                        Text(issue).foregroundStyle(.secondary)
                        Button("重新读取") { Task { await load(path,append:false) } }
                    }
                    ForEach(directories) { entry in
                        Button { path += "/" + entry.name } label: { Label(entry.name,systemImage:"folder") }
                    }
                    if more { Button("加载更多") { Task { await load(path,append:true) } }.disabled(loading) }
                    if verifiedPath == path && directories.isEmpty && !more { Text("没有子目录").foregroundStyle(.secondary) }
                }
                if let restoreDefault { Button("恢复默认目录") { restoreDefault(); dismiss() } }
            }
            .navigationTitle("选择目录").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement:.cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement:.confirmationAction) {
                    Button("选择此目录") { select(path); dismiss() }.disabled(verifiedPath != path)
                }
            }
            .task(id:path) { await load(path,append:false) }
            .alert("输入远端目录",isPresented:$typing) {
                TextField("绝对路径",text:$input).textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("取消",role:.cancel) {}
                Button("前往") {
                    do {
                        let proposed = try Remote.browseDirectory(input)
                        path = managedOnly ? try Remote.directory(proposed) : proposed
                    } catch { issue = error.localizedDescription }
                }
            }
        }
    }
    private func load(_ requested: String, append: Bool) async {
        if append && (loading || verifiedPath != requested) { return }
        if !append { verifiedPath = nil; directories = []; offset = 0; more = false }
        loading = true; issue = ""
        let start = offset
        do {
            let page = try await remote.listDirectory(root:requested,offset:start)
            guard !Task.isCancelled, path == requested else { return }
            let known = Set(directories.map(\.name))
            directories += page.entries.filter { $0.kind == "dir" && !known.contains($0.name) }
            offset = start + 200
            more = page.more; verifiedPath = requested
        } catch {
            guard !Task.isCancelled, path == requested else { return }
            issue = error.localizedDescription
        }
        loading = false
    }
}

struct WorkspaceFiles: View {
    let remote: Remote
    let root: String
    var path = ""
    var fallbackToWorkspace = false
    @State private var fallbackRoot: String?
    private var currentRoot: String { fallbackRoot ?? root }
    @State private var query = ""
    @State private var hits: [String]?
    @State private var complete = true
    @State private var selected: FileReference?
    @State private var entries: [FileEntry] = []
    @State private var more = false
    @State private var busy = false
    @State private var issue = ""
    var body: some View {
        List {
            if busy { ProgressView("正在读取…") }
            if !issue.isEmpty { Text(issue).foregroundStyle(.red) }
            if let hits {
                ForEach(hits,id:\.self) { match in
                    Button(match) { selected = FileReference(path:match,root:currentRoot) }
                }
                if hits.isEmpty { Text("没有匹配的文件") }
                if !complete { Text("请细化文件名以缩小搜索范围").font(.caption) }
            }
            ForEach(hits == nil ? entries : []) { entry in
                let next = path.isEmpty ? entry.name : path + "/" + entry.name
                if entry.kind == "dir" {
                    NavigationLink { WorkspaceFiles(remote: remote, root: currentRoot, path: next) } label: { Label(entry.name, systemImage:fileSymbol(entry.name,kind:entry.kind)) }
                } else {
                    Button { selected = FileReference(path:next,root:currentRoot) } label: {
                        Label { VStack(alignment: .leading) {
                            Text(entry.name); Text(ByteCountFormatter.string(fromByteCount: entry.size, countStyle: .file)).font(.caption).foregroundStyle(.secondary)
                        } } icon: { Image(systemName:fileSymbol(entry.name,kind:entry.kind)) }
                    }.disabled(busy || entry.kind != "file")
                }
            }
            if more && hits == nil { Button("加载更多文件") { Task { await load(more: true) } }.disabled(busy) }
            if !busy && issue.isEmpty && entries.isEmpty && hits == nil { Text("空目录").foregroundStyle(.secondary) }
        }
        .searchable(text:$query,prompt:"搜索项目中的文件或目录")
        .onSubmit(of:.search) { Task { await search() } }
        .onChange(of:query) { _,new in if new.isEmpty { hits = nil } }
        .sheet(item:$selected) { ref in MessageFileView(ref:ref,remote:remote,root:currentRoot) }
        .navigationTitle(path.split(separator: "/").last.map(String.init) ?? "工作区文件")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load(more: false) }.refreshable { await load(more: false) }

    }
    private func search() async {
        let term = query.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !term.isEmpty else { hits = nil; return }
        do {
            let (cmd,input) = try remote.fileRequest(["op":"search","path":"","root":try remote.readDirectory(currentRoot),"query":term])
            let reply = try await Remote.dict(remote.exec(cmd,input))
            guard query.trimmingCharacters(in:.whitespacesAndNewlines) == term else { return }
            hits = reply["matches"] as? [String] ?? []; complete = reply["complete"] as? Bool == true; issue = ""
        } catch { issue = error.localizedDescription }
    }
    private func load(more append: Bool) async {
        guard !busy else { return }
        busy = true; defer { busy = false }
        do {
            func list(_ base: String) async throws -> DirectoryPage {
                try await remote.listDirectory(root:remote.readDirectory(base),path:path,offset:append ? entries.count : 0)
            }
            let page: DirectoryPage
            do { page = try await list(currentRoot) }
            catch {
                guard fallbackToWorkspace, path.isEmpty, !append, fallbackRoot == nil else { throw error }
                page = try await list(Remote.workspace)
                fallbackRoot = Remote.workspace
            }
            let existing = append ? Set(entries.map(\.id)) : []
            entries = (append ? entries : []) + page.entries.filter { !existing.contains($0.id) }
            more = page.more; issue = ""
        } catch { issue = error.localizedDescription }
    }
}
