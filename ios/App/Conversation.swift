import Foundation
import JavaScriptCore

struct FileReference: Codable, Identifiable, Hashable {
    struct Choice: Codable, Hashable { let path: String; var root: String? }
    let path: String
    var root: String?
    var displayName: String?
    var line: Int?
    var alternatives: [String]?
    var siblingCandidates: [Choice]?
    var id: String { "\(root ?? "")/\(path):\(line ?? 0)" }
    func existenceKey(_ fallback: String) -> String { (root ?? fallback) + "|" + path }
    var isPDF: Bool { (path as NSString).pathExtension.lowercased() == "pdf" }
    var label: String { (path as NSString).lastPathComponent + (line.map { ":\($0)" } ?? "") }
}

struct MarkdownRun: Decodable {
    let text: String
    let bold, italic, strike, code, math: Bool?
    let token, href: String?
    let reference: FileReference?
}
struct MarkdownBlock: Decodable {
    let kind, language, prefix: String
    let depth, indent: Int
    let quote: Bool
    let runs: [MarkdownRun]
    let align: [String]
    let cells: [[[MarkdownRun]]]
    let children: [MarkdownBlock]?
    let rawText, summary, alertTitle, tableMeta, jsonSummary: String?
    let taskChecked, defaultOpen: Bool?
    let jsonNodes: [JSONItem]?
    struct JSONItem: Decodable, Identifiable {
        let id, parentId, key, valueText: String
        let childCount: Int
    }
}
struct ConversationRow: Decodable, Identifiable {
    struct Step: Decodable, Identifiable {
        let id, text: String
        let name, command: String?
        let running, failed: Bool?
        let durationMs, startedAt: Double?
    }
    struct Agent: Decodable { let key, name: String; let activity: String? }
    struct Shell: Decodable { let key, label, command: String }
    let liveAgents: [Agent]?
    let liveShells: [Shell]?
    let focusPhrase, summaryHeadline, shellLabel: String?
    let shellCount, agentCount, failedCount: Int?
    let shellStartedAt: Double?
    let liveProse, suppressAuthor: Bool?
    var shellOnly: Bool { kind == "live-agents" && (shellCount ?? 0) > 0 && (agentCount ?? 0) == 0 }
    let id, kind, text: String
    let name, path, detail, turnId, patch, resultText, footer, badge, summary: String?
    let runningCmd, agentLabel, activeToolName, activeToolId: String?
    let agentStartedAt, cmdStartedAt, startedAt: Double?
    let hasResult, expanded, inProcess, failed, isError: Bool?
    struct DiffStat: Decodable { let added, removed: Int }
    let diffStat: DiffStat?
    struct TurnStats: Decodable { let finishedAt: Double }
    let turnStats: TurnStats?
    let logOffset: Int?
    let liveSteps: [Step]?
    let blocks: [MarkdownBlock]?
    let files, attachments, references: [FileReference]?
}

@MainActor
enum Conversation {
    static let context = makeContext()

    nonisolated static func makeContext() -> JSContext? {
        guard let js = JSContext(), let source = try? Remote.resource("ConversationEngine") else { return nil }
        js.evaluateScript(source)
        return js
    }

    static func call(_ name: String, _ args: [Any]) throws -> JSValue {
        try invoke(context,name,args)
    }

    nonisolated static func invoke(_ context: JSContext?, _ name: String, _ args: [Any]) throws -> JSValue {
        guard let js = context, let api = js.objectForKeyedSubscript("Harmony"), !api.isUndefined
        else { throw RemoteError("无法载入会话解析器") }
        js.exception = nil
        let result = api.invokeMethod(name, withArguments: args)
        if let exception = js.exception { throw RemoteError("会话解析失败 · " + (exception.toString() ?? name)) }
        guard let result, !result.isUndefined else { throw RemoteError("会话解析器没有返回结果") }
        return result
    }
    static func rows(_ events: [Event], active: Bool, fold: Bool, overrides: [String: Bool],
                     background: String, busy: Bool, cwd: String, idle: Bool = false, pendingNew: Bool = false) throws -> [ConversationRow] {
        try TranscriptProjection(events:events,active:active,fold:fold,overrides:overrides,background:background,
                                 busy:busy,cwd:cwd,idle:idle,pendingNew:pendingNew).rows(in:context)
    }
}

struct TranscriptProjection {
    let events: [Event]
    let active, fold: Bool
    let overrides: [String:Bool]
    let background: String
    let busy: Bool
    let cwd: String
    let idle, pendingNew: Bool
    var firstTurn = 0

    func rows(in context: JSContext?) throws -> [ConversationRow] {
        let value = try Conversation.invoke(context,"project",[events.map(\.raw),active,fold,overrides,background,busy,cwd,idle,pendingNew,firstTurn])
        guard let json = value.toString() else { throw RemoteError("会话内容无效") }
        return try JSONDecoder().decode([ConversationRow].self,from:Data(json.utf8))
    }
}

// Keep polling work off the UI thread. Each actor owns its JavaScript context;
// only decoded Swift rows cross back to the chat.
actor LiveTranscriptProjector {
    private lazy var context = Conversation.makeContext()
    func rows(_ input: TranscriptProjection) throws -> [ConversationRow] {
        try Task.checkCancellation()
        return try input.rows(in:context)
    }
}
