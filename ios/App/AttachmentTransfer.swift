import PhotosUI
import CryptoKit
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

struct PickedPhoto: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType:.image) { received in
            let folder = URL.temporaryDirectory.appending(path:UUID().uuidString)
            try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true)
            let file = folder.appending(path:received.file.lastPathComponent)
            try FileManager.default.copyItem(at:received.file,to:file)
            return PickedPhoto(url:file)
        }
    }
}

@MainActor final class AttachmentTransfer: ObservableObject {
    @Published var filename = ""
    @Published var bytes: Int64 = 0
    private var id = ""
    private var cancelled = false
    func cancel() {
        cancelled = true
        if !id.isEmpty { _ = try? CRTransport.run("upload-cancel",arguments:[id]) }
    }
    func upload(_ files: [URL], chat: ChatState) async throws {
        cancelled = false
        defer { filename = ""; id = ""; bytes = 0 }
        for file in files {
            guard !cancelled else { break }
            let transfer = UUID().uuidString
            filename = file.lastPathComponent; bytes = 0; id = transfer
            let monitor = Task {
                while !Task.isCancelled {
                    bytes = Int64((try? CRTransport.run("upload-progress",arguments:[transfer])) ?? "") ?? 0
                    do { try await Task.sleep(for:.milliseconds(300)) } catch { return }
                }
            }
            defer { monitor.cancel() }
            let path = try await chat.remote.upload(file,root:chat.row.cwd,id:transfer)
            if !chat.attachments.contains(path) { chat.attachments.append(path) }
        }
    }
}

enum DraftThumbnail {
    static func location(host: UUID, path: String) -> URL {
        let key = SHA256.hash(data:Data((host.uuidString + "/" + path).utf8)).map { String(format:"%02x",$0) }.joined()
        return URL.cachesDirectory.appending(path:"ClaudeRemote/thumbnails").appending(path:key+".jpg")
    }
    static func cache(_ url: URL, host: UUID, path: String) {
        guard UTType(filenameExtension:url.pathExtension)?.conforms(to:.image) == true,
              let source = CGImageSourceCreateWithURL(url as CFURL,nil) else { return }
        let options: [CFString:Any] = [kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceCreateThumbnailWithTransform:true,kCGImageSourceThumbnailMaxPixelSize:144]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source,0,options as CFDictionary),
              let bytes = UIImage(cgImage:image).jpegData(compressionQuality:0.8) else { return }
        let file = location(host:host,path:path)
        try? FileManager.default.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
        try? bytes.write(to:file,options:.atomic)
    }
}

struct AttachmentLabel: View {
    let path: String
    let chat: ChatState
    let title: String?
    @State private var thumbnail: UIImage?
    var body: some View {
        HStack {
            if let thumbnail {
                Image(uiImage:thumbnail).resizable().scaledToFill().frame(width:32,height:32).clipped().cornerRadius(5)
            } else { Image(systemName:fileSymbol((path as NSString).lastPathComponent)) }
            Text(title ?? (path as NSString).lastPathComponent).lineLimit(1)
        }.task(id:path) {
            guard UTType(filenameExtension:(path as NSString).pathExtension)?.conforms(to:.image) == true else { return }
            let host = chat.remote.hostID
            let file = DraftThumbnail.location(host:host,path:path)
            if let image = UIImage(contentsOfFile:file.path) { thumbnail = image; return }
            guard let ref = try? Conversation.call("deliveryReference",[path,chat.row.cwd,chat.projectRoot]).toDictionary(),
                  let relative = ref["path"] as? String,
                  let local = try? await chat.remote.localCopy(root:ref["root"] as? String ?? chat.projectRoot,path:relative,maxBytes:524288) else { return }
            guard !Task.isCancelled else { return }
            DraftThumbnail.cache(local,host:host,path:path)
            thumbnail = UIImage(contentsOfFile:file.path)
        }
    }
}

struct QueuedAttachmentBody: View {
    let text: String
    let chat: ChatState
    let open: (FileReference) -> Void
    private struct Parsed: Decodable { let body: String; let files: [FileReference] }
    var body: some View {
        let value = try? Conversation.call("attachmentPresentation",[text,chat.row.cwd]).toDictionary()
        let parsed = value.flatMap { try? JSONSerialization.data(withJSONObject:$0) }.flatMap { try? JSONDecoder().decode(Parsed.self,from:$0) }
        if !(parsed?.body ?? text).isEmpty { Text(parsed?.body ?? text).font(.callout).lineLimit(3) }
        ForEach(parsed?.files ?? []) { item in
            Button { open(item) } label: { AttachmentLabel(path:item.path,chat:chat,title:item.displayName) }
        }
    }
}

@MainActor func fileSymbol(_ name: String,kind: String = "file") -> String {
    let category = try? Conversation.call("fileKind",[name,kind]).toString()
    switch category {
    case "folder": return "folder"
    case "image","design": return "photo"
    case "code","js","ts","python": return "chevron.left.forwardslash.chevron.right"
    case "shell": return "terminal"
    case "archive": return "archivebox"
    case "sheet","database","data": return "tablecells"
    case "media": return "play.rectangle"
    case "slides": return "rectangle.on.rectangle"
    case "book": return "book"
    case "font": return "textformat"
    case "mac","windows","linux": return "desktopcomputer"
    case "ios","android": return "smartphone"
    case "library","build","msi","binary": return "shippingbox"
    case "disk","dmg": return "opticaldisc"
    case "unsupported": return "nosign"
    case "markdown","word","text","pdf","claude": return "doc.text"
    case "git": return "arrow.triangle.branch"
    default: return "doc"
    }
}
