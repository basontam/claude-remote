import Foundation
import OSLog
import SwiftUI

final class AppLog {
    static let shared = AppLog()
    private let lock = NSLock()
    private let file: URL
    private var entries: [String]
    private let formatter = DateFormatter()
    init(folder: URL = URL.applicationSupportDirectory.appending(path:"ClaudeRemote/logs")) {
        file = folder.appending(path:"app.log")
        try? FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.completeUntilFirstUserAuthentication])
        let prior = (try? Data(contentsOf:file)) ?? Data()
        entries = String(decoding:prior.suffix(65536),as:UTF8.self).split(separator:"\n").suffix(400).map(String.init)
        formatter.locale = Locale(identifier:"en_US_POSIX"); formatter.dateFormat = "MM-dd HH:mm:ss.SSS"
    }
    func write(_ level: String, _ tag: String, _ message: String) {
        lock.lock(); defer { lock.unlock() }
        let clean = message.replacingOccurrences(of:"[\\r\\n]+",with:" ",options:.regularExpression)
            .replacingOccurrences(of:"(?i)(password|passphrase|secret|token)\\s*[:=]\\s*\\S+",with:"$1=***",options:.regularExpression).prefix(600)
        let line = "\(formatter.string(from:Date())) [\(level)] [\(tag)] \(clean)"
        entries.append(line)
        if entries.count > 400 { entries.removeFirst(entries.count-400) }
        let logger = Logger(subsystem:"com.seasonsztan.clauderemote.ios",category:tag)
        logger.log(level:level == "ERROR" ? .error : level == "WARN" ? .default : .info,"\(line, privacy:.private)")
        do {
            let fm = FileManager.default
            if (try? file.resourceValues(forKeys:[.fileSizeKey]).fileSize) ?? 0 >= 512*1024 {
                let backup = file.appendingPathExtension("1")
                if fm.fileExists(atPath:backup.path) { try fm.removeItem(at:backup) }
                try fm.moveItem(at:file,to:backup)
            }
            if !fm.fileExists(atPath:file.path) { try Data().write(to:file,options:.completeFileProtectionUntilFirstUserAuthentication) }
            let handle = try FileHandle(forWritingTo:file); defer { try? handle.close() }
            try handle.seekToEnd(); try handle.write(contentsOf:Data((line+"\n").utf8))
        } catch { logger.error("无法写入运行日志") }
    }
    func lines(_ level: String) -> [String] {
        lock.lock(); defer { lock.unlock() }
        return entries.reversed().filter { level == "ALL" || $0.contains("[\(level)]") }
    }
    func clear() throws {
        lock.lock(); defer { lock.unlock() }
        for url in [file,file.appendingPathExtension("1")] where FileManager.default.fileExists(atPath:url.path) {
            try FileManager.default.removeItem(at:url)
        }
        entries = []
    }
}

struct DiagnosticsView: View {
    @AppStorage("chat.fold") private var fold = true
    @State private var level = "ALL"
    @State private var lines: [String] = []
    @State private var stats = ""
    @State private var issue = ""
    @State private var confirm = false
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            List {
                Toggle("完成后折叠工作过程",isOn:$fold)
                LabeledContent("本地会话缓存",value:stats)
                Section("运行日志") {
                    Picker("级别",selection:$level) { ForEach(["ALL","INFO","WARN","ERROR"],id:\.self) { Text($0).tag($0) } }.pickerStyle(.segmented)
                    HStack {
                        Button("复制日志") { UIPasteboard.general.string = lines.reversed().joined(separator:"\n") }
                        Spacer(); Button("清空日志",role:.destructive) { confirm = true }
                    }.buttonStyle(.borderless)
                    if !issue.isEmpty { Text(issue) }
                    ForEach(Array(lines.enumerated()),id:\.offset) { _,line in Text(line).font(.caption.monospaced()).textSelection(.enabled) }
                }
            }.onAppear { reload() }.onChange(of:level) { _,_ in reload() }.refreshable { reload() }
                .navigationTitle("设置与诊断").toolbar { Button("完成") { dismiss() } }
                .confirmationDialog("清空运行日志？",isPresented:$confirm) {
                    Button("清空",role:.destructive) { do { try AppLog.shared.clear(); reload() } catch { issue = error.localizedDescription } }
                }
        }
    }
    private func reload() {
        lines = AppLog.shared.lines(level)
        do { let s = try LocalStore.shared.stats(); stats = "\(s.0) 个会话 · \(s.1) 条消息" }
        catch { issue = error.localizedDescription }
    }
}
