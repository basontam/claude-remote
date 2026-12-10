import JavaScriptCore
import QuickLook
import Photos
import UniformTypeIdentifiers
import CryptoKit
import SwiftUI

extension Remote {
    func localCopy(root: String, path: String, maxBytes: Int? = nil) async throws -> URL {
        let name = (path as NSString).lastPathComponent
        guard !name.isEmpty, ![".","..","/"].contains(name) else { throw RemoteError("文件名无效") }
        let base = try readDirectory(root)
        var parameters: [String:Any] = ["root":base,"path":path,"op":"open-preview","inlineLimit":524288]
        let key = SHA256.hash(data:try JSONEncoder().encode([hostID.uuidString,base,path])).map { String(format:"%02x",$0) }.joined()
        let folder = URL.cachesDirectory.appending(path:"ClaudeRemote/files/"+key)
        let tag = folder.appending(path:"version")
        let known = try? String(contentsOf:tag,encoding:.utf8)
        func location(_ version: String) -> URL {
            let digest = SHA256.hash(data:Data(version.utf8)).map { String(format:"%02x",$0) }.joined()
            return folder.appending(path:digest).appending(path:name)
        }
        if let known, FileManager.default.fileExists(atPath:location(known).path) { parameters["cachedVersion"] = known }
        let (stat, script) = try fileRequest(parameters)
        let meta = try await Remote.dict(exec(stat,script))
        guard meta["kind"] as? String == "file", let version = meta["version"] as? String, let size = meta["size"] as? Int, size >= 0 else { throw RemoteError("文件状态无效") }
        if let maxBytes, size > maxBytes { throw RemoteError("文件超过缩略图预览范围") }
        let file = location(version)
        if version == known, (try? file.resourceValues(forKeys:[.fileSizeKey]).fileSize) == size { return file }
        try FileManager.default.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
        let part = folder.appending(path:UUID().uuidString+".part")
        defer { try? FileManager.default.removeItem(at:part) }
        if let encoded = meta["data"] as? String, meta["encoding"] as? String == "zlib+b64", size <= 524288 {
            guard let compressed = Data(base64Encoded:encoded) else { throw RemoteError("预览编码无效") }
            var count = UInt(max(1,size)), bytes = [UInt8](repeating:0,count:max(1,size))
            let result = compressed.withUnsafeBytes { raw in
                uncompress(&bytes,&count,raw.bindMemory(to:UInt8.self).baseAddress,UInt(raw.count))
            }
            guard result == Z_OK && count == size else { throw RemoteError("预览数据不完整") }
            try Data(bytes.prefix(size)).write(to:part,options:.completeFileProtectionUntilFirstUserAuthentication)
        } else {
            let (command, _) = try fileRequest(["root":base,"path":path,"op":"read","version":version])
            _ = try await SSH.shared.run("download", [owner,command,script,part.path])
        }
        guard try part.resourceValues(forKeys:[.fileSizeKey]).fileSize == size else { throw RemoteError("下载长度与远端不符") }
        guard rename(part.path,file.path) == 0 else { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
        try version.write(to:tag,atomically:true,encoding:.utf8)
        return file
    }
}

@MainActor func resolveMessageFile(_ reference: FileReference, remote: Remote, root: String) async throws -> [String: Any] {
    let ref = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reference))
    guard let js = Conversation.context else { throw RemoteError("无法载入文件解析器") }
    // Bridge the two asynchronous SSH reads into the original findDelivery promise.
    typealias Callback = @convention(block) (String, String, JSValue, JSValue) -> Void
    func callback(_ op: String) -> Callback {
        { path, chosen, success, failure in
            Task { @MainActor in
                do {
                    let base = chosen.isEmpty ? root : chosen
                    var target = path
                    if op == "find" {
                        target = try Conversation.call("projectQueryPath", [base, reference.path, path]).toString()
                    }
                    let (command, script) = try remote.fileRequest(["root":try remote.readDirectory(base), "op":op,"path":target])
                    let raw = try await Remote.dict(remote.exec(command, script))
                    _ = success.call(withArguments: [raw])
                } catch { _ = failure.call(withArguments: [error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)]) }
            }
        }
    }
    guard let run = js.evaluateScript("""
        (function(ref,inspect,find,done,fail) {
            const bridge = f => (path,root) => new Promise((ok,no) => f(path,root || '',ok,no));
            Harmony.findDelivery(ref,bridge(inspect),bridge(find)).then(done,e=>fail(String(e)));
        })
        """) else { throw RemoteError("文件定位器不可用") }
    return try await withCheckedThrowingContinuation { cont in
        let done: @convention(block) (JSValue) -> Void = { value in
            if let data = value.toDictionary() as? [String: Any] { cont.resume(returning: data) }
            else { cont.resume(throwing: RemoteError("文件查询结果无效")) }
        }
        let fail: @convention(block) (String) -> Void = { cont.resume(throwing: RemoteError($0)) }
        _ = run.call(withArguments: [ref, callback("inspect"), callback("find"), done, fail])
    }
}

struct MessageFileView: View {
    let ref: FileReference
    let remote: Remote
    let root: String
    @State private var directory: FileReference?
    @State private var choices: [FileReference.Choice] = []
    @State private var issue = ""
    @State private var file: URL?
    @State private var export = false
    @State private var actionStatus = ""
    @State private var preview: URL?
    struct Document: Decodable { let blocks: [MarkdownBlock]; let references: [FileReference] }
    @State private var blocks: [MarkdownBlock] = []
    @State private var documentRefs: [FileReference] = []
    @State private var reading = false
    @State private var nested: FileReference?
    @State private var lineNotice = ""
    @State private var resolvedRoot = ""
    @State private var lines: [String]?
    @State private var busy = true
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            Group {
                if busy { ProgressView("正在打开文件…") }
                else if !issue.isEmpty { ContentUnavailableView("无法打开文件", systemImage: "doc", description: Text(issue)) }
                else if let directory { WorkspaceFiles(remote: remote, root: directory.root ?? root, path: directory.path) }
                else if reading {
                    ScrollView {
                        LazyVStack(alignment:.leading,spacing:12) {
                            ForEach(Array(blocks.enumerated()),id:\.offset) { _,block in
                                MarkdownSection(remote:remote,block:block,compact:false,existingFiles:Set(documentRefs.map { $0.existenceKey(resolvedRoot) }),root:resolvedRoot) { nested = $0 }
                            }
                            ForEach(documentRefs) { item in
                                Button(item.label) { nested = item }
                            }
                        }.padding()
                    }
                } else if let lines {
                    ScrollViewReader { scroll in
                        List(lines.indices, id: \.self) { index in
                            HStack(alignment: .top) {
                                Text("\(index + 1)").foregroundStyle(.secondary)
                                Text(verbatim: lines[index]).textSelection(.enabled)
                            }.font(.footnote.monospaced()).listRowBackground(index + 1 == ref.line ? Color.accentColor.opacity(0.15) : Color.clear)
                        }.listStyle(.plain).onAppear { if let line = ref.line { scroll.scrollTo(line - 1, anchor: .center) } }
                    }
                } else if let file { Button("预览 " + file.lastPathComponent) { preview = file } }
                else {
                    List(choices, id: \.self) { choice in
                        Button([choice.root, choice.path].compactMap { $0 }.joined(separator: "/")) {
                            Task { await load(FileReference(path: choice.path, root: choice.root, line: ref.line)) }
                        }
                    }
                }
            }.safeAreaInset(edge:.top) {
                if !blocks.isEmpty { Picker("阅读方式",selection:$reading) { Text("阅读").tag(true); Text("源码").tag(false) }.pickerStyle(.segmented).padding(.horizontal) }
                if !lineNotice.isEmpty { Text(lineNotice).font(.caption).foregroundStyle(.secondary) }
            }.sheet(item:$nested) { item in MessageFileView(ref:item,remote:remote,root:resolvedRoot) }
            .sheet(isPresented:$export) { if let file { FileExportPicker(url:file) } }
            .alert("相册",isPresented:Binding(get:{ !actionStatus.isEmpty },set:{ if !$0 { actionStatus = "" } })) { Button("好") {} } message: { Text(actionStatus) }
            .navigationTitle(ref.label).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement:.primaryAction) {
                    if let file {
                        Menu("文件操作",systemImage:"ellipsis.circle") {
                            Button("系统预览",systemImage:"eye") { preview = file }
                            ShareLink(item:file)
                            Button("存储到文件",systemImage:"folder") { export = true }
                            if UTType(filenameExtension:file.pathExtension)?.conforms(to:.image) == true {
                                Button("保存到相册",systemImage:"photo") { Task { await savePhoto(file) } }
                            }
                        }
                    }
                }; ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }.task { await load(ref) }.quickLookPreview($preview)

    }
    private func savePhoto(_ file: URL) async {
        let permission = await PHPhotoLibrary.requestAuthorization(for:.addOnly)
        guard permission == .authorized || permission == .limited else { actionStatus = "请在系统设置中允许添加照片。"; return }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.forAsset().addResource(with:.photo,fileURL:file,options:nil)
            }
            actionStatus = "已保存到相册。"
        } catch { actionStatus = error.localizedDescription }
    }
    private func load(_ target: FileReference) async {
        busy = true
        defer { busy = false }
        do {
            let result = try await resolveMessageFile(target, remote: remote, root: root)
            try Task.checkCancellation()
            if let path = result["path"] as? String, let info = result["info"] as? [String: Any] {
                let base = result["root"] as? String ?? root
                if info["kind"] as? String == "dir" { directory = FileReference(path: path, root: base); return }
                let local = try await remote.localCopy(root: base, path: path)
                file = local
                let type = local.pathExtension.lowercased()
                let textPreview = ["md","markdown","txt","log","json","jsonl","yaml","yml","toml","swift","ets","ts","js","py","sh","xml","html","css","c","cpp","rs"].contains(type)
                if (textPreview || ref.line != nil), (info["size"] as? Int ?? .max) <= 524288, let source = try? String(contentsOf:local,encoding:.utf8), !source.contains("\0") {
                    lines = source.replacingOccurrences(of:"\r\n",with:"\n").components(separatedBy:"\n")
                    if let line = ref.line, !(1...(max(1,lines?.count ?? 1))).contains(line) { lineNotice = "引用行号超出文件范围" }
                    if ["md","markdown"].contains(type) {
                        let parent = (path as NSString).deletingLastPathComponent
                        let projected = try Conversation.call("projectMarkdown",[source,base+(parent.isEmpty ? "" : "/"+parent),base])
                        guard let values = projected.toDictionary() else { throw RemoteError("无法读取 Markdown") }
                        let doc = try JSONDecoder().decode(Document.self,from:JSONSerialization.data(withJSONObject:values))
                        blocks = doc.blocks; documentRefs = doc.references
                        resolvedRoot = base; reading = ref.line == nil
                    }
                } else { preview = local }
            } else if let items = result["choiceItems"] as? [[String:String]] {
                choices = items.compactMap { item in item["path"].map { FileReference.Choice(path: $0, root: item["root"]) } }
            } else { choices = (result["choices"] as? [String] ?? []).map { .init(path: $0, root: nil) } }
            if file == nil && directory == nil && choices.isEmpty { issue = "未找到匹配的文件" }
        } catch { issue = error.localizedDescription }
    }
}

private struct FileExportPicker: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        UIDocumentPickerViewController(forExporting:[url],asCopy:true)
    }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}
}
