import ActivityKit
import UIKit

@MainActor
final class WorkActivity {
    static let shared = WorkActivity()
    private typealias Live = Activity<WorkAttributes>
    private var tokenWatch: Task<Void, Never>?
    private var bindingJob: Task<Void, Never>?
    private weak var registrationHost: Remote?
    private var watchedID: String?
    private var registeredToken: Data?
    private var retryAfter = Date.distantPast
    private var environment: String? {
        let value = Bundle.main.object(forInfoDictionaryKey: "CRLivePushEnvironment") as? String
        return value == "development" || value == "production" ? value : nil
    }

    private func stopWatching() {
        tokenWatch?.cancel(); bindingJob?.cancel()
        tokenWatch = nil; bindingJob = nil; watchedID = nil
        registeredToken = nil; retryAfter = .distantPast
    }

    private func retire(_ activity: Live) {
        guard watchedID == activity.id, let remote = registrationHost, let environment else { return }
        Task { _ = try? await remote.registerActivity(id:activity.id, sid:activity.attributes.session, token:nil, environment:environment) }
    }

    private func bind(_ token: Data, activity: Live, remote: Remote) {
        guard let environment, watchedID == activity.id, token != registeredToken,
              bindingJob == nil, Date() >= retryAfter else { return }
        bindingJob = Task {
            do {
                let reply = try await remote.registerActivity(id: activity.id, sid: activity.attributes.session,
                                                             token: token, environment: environment)
                guard !Task.isCancelled, watchedID == activity.id else { return }
                if reply {
                    registeredToken = token
                    AppLog.shared.write("INFO", "LiveActivity", "已登记当前活动的远程结束通知")
                } else { retryAfter = Date().addingTimeInterval(60) }
            } catch {
                guard !Task.isCancelled, watchedID == activity.id else { return }
                retryAfter = Date().addingTimeInterval(15)
            }
            bindingJob = nil
        }
    }

    private func watch(_ activity: Live, remote: Remote) {
        guard environment != nil else { return }
        if watchedID != activity.id {
            stopWatching()
            watchedID = activity.id
            registrationHost = remote
            tokenWatch = Task {
                for await token in activity.pushTokenUpdates {
                    guard !Task.isCancelled, watchedID == activity.id else { return }
                    bind(token, activity: activity, remote: remote)
                }
            }
        }
        if let token = activity.pushToken { bind(token, activity: activity, remote: remote) }
    }

    private var activity: Activity<WorkAttributes>?
    private var observer: UUID?
    private var idleSince: Date?
    private var nextRequest = Date.distantPast
    private var visibleTurn: String?
    private var closedTurn: String?

    static func phase(_ snapshot: Snapshot, liveWork: Bool, tool: Bool = false, agents: Bool = false, thinking: Bool = false, shells: Bool = false, terminalIdle: Bool = false) -> WorkAttributes.Phase? {
        if !snapshot.approvals.isEmpty || snapshot.view.phase == "approval" || (snapshot.view.pendingApprovalCount ?? 0) > 0 { return .approval }
        if Parser.parse(snapshot.promptLines,snapshot.promptStyledLines) != nil || snapshot.view.phase == "menu" { return .question }
        if shells { return .shells }
        if agents { return .agents }
        if terminalIdle { return nil }
        if thinking { return .thinking }
        if tool { return .tool }
        if liveWork || snapshot.view.phase == "busy" || snapshot.view.nativeInput == "busy" || !(snapshot.view.backgroundTasks ?? "").isEmpty { return .working }
        return nil
    }

    static func detail(phase: WorkAttributes.Phase?, live: ConversationRow?, events: [Event], snapshot: Snapshot) -> String? {
        if phase == .approval { return snapshot.approvals.first.map { "请求使用 " + String($0.tool.prefix(40)) } }
        if phase == .question {
            return Parser.parse(snapshot.promptLines, snapshot.promptStyledLines).map { String($0.display.title.prefix(56)) }
        }
        if phase == .shells { return live?.liveShells?.first?.label ?? live?.shellLabel }
        if phase == .agents { return live?.agentLabel.map { String($0.prefix(70)) } }
        guard phase == .tool, let name = live?.activeToolName else { return nil }
        // Match the actual invocation; a previous tool can have the same name.
        let start = live?.activeToolId.flatMap { id in events.last { $0.raw["kind"] as? String == "start" && $0.raw["tool"] as? String == id } }
        let path = (start?.raw["path"] as? String).map { ($0 as NSString).lastPathComponent } ?? ""
        let file = path.isEmpty ? "文件" : String(path.prefix(70))
        switch name.lowercased() {
        case "read": return "读取 " + file
        case "write": return "写入 " + file
        case "edit", "multiedit", "notebookedit": return "编辑 " + file
        case "grep": return "搜索文件内容"
        case "glob": return "查找文件"
        case "websearch": return "搜索网页"
        case "webfetch": return "读取网页"
        case "bash":
            let cmd = (start?.text ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
            let words = cmd.split(whereSeparator: { $0.isWhitespace }).map(String.init)
            if ["pytest","jest","vitest"].contains(words.first ?? "") ||
                [["npm","test"],["npm","run","test"],["swift","test"],["cargo","test"],["go","test"],["python","-m","pytest"],["python3","-m","pytest"]].contains(where: { words.starts(with:$0) }) ||
                words.first == "xcodebuild" && words.contains("test") { return "运行测试" }
            if words.first == "xcodebuild" || [["npm","run","build"],["swift","build"],["cargo","build"]].contains(where:{ words.starts(with:$0) }) { return "构建项目" }
            return "执行终端命令"
        default: return "调用 " + String(name.prefix(48))
        }
    }

    func observe(_ token: UUID, host: UUID, session: UUID) {
        if let current = activity, current.attributes.host != host || current.attributes.session != session {
            retire(current); visibleTurn = nil; closedTurn = nil
        }
        stopWatching()
        observer = token; idleSince = nil; nextRequest = .distantPast
        let remaining = Activity<WorkAttributes>.activities
        // A reconnect may replace the chat object while its island is still live.
        activity = remaining.first { $0.attributes.host == host && $0.attributes.session == session }
        for old in remaining where old.id != activity?.id { Task { await old.end(nil,dismissalPolicy:.immediate) } }
    }

    func update(_ token: UUID, host: UUID, session: UUID, title: String, phase: WorkAttributes.Phase?, detail: String?, live: ConversationRow?, idle: Bool, remote: Remote, lastSend: Date?, turn: String?) async {
        guard observer == token else { return }
        let now = Date()
        if let current = activity, current.activityState == .ended || current.activityState == .dismissed {
            // Respect a manual dismissal. An early server Stop can end an activity
            // while a confirmed child is still working in the same turn.
            closedTurn = current.activityState == .ended && phase == .agents ? nil : visibleTurn
            retire(current); stopWatching(); activity = nil; idleSince = nil
        }
        if phase == nil && idle { closedTurn = nil }
        if let closedTurn, closedTurn == turn { return }
        guard let phase else {
            guard idle, let current = activity else { idleSince = nil; return }
            // The terminal can briefly look idle between a tool and the next prompt.
            guard let since = idleSince else { idleSince = now; return }
            guard now.timeIntervalSince(since) >= 1.5 else { return }
            retire(current); stopWatching(); activity = nil; idleSince = nil
            await current.end(ActivityContent(state:.init(phase:.finished),staleDate:nil),dismissalPolicy:.after(now.addingTimeInterval(30)))
            return
        }
        idleSince = nil
        visibleTurn = turn
        var state = WorkAttributes.ContentState(phase:phase,detail:detail)
        state.activeCount = phase == .shells ? live?.shellCount : phase == .agents ? live?.agentCount : nil
        var timestamp = (phase == .shells ? live?.shellStartedAt : phase == .agents ? live?.agentStartedAt : live?.cmdStartedAt) ?? live?.startedAt
        if let lastSend, now.timeIntervalSince(lastSend) < 30,
           (timestamp ?? 0) < (lastSend.timeIntervalSince1970 - 2) * 1000 {
            timestamp = lastSend.timeIntervalSince1970 * 1000
        }
        state.trackAction(live?.activeToolId ?? live?.id,timestamp:timestamp,previous:activity?.content.state,now:now)
        let deadline = now.addingTimeInterval(60)
        if let current = activity {
            guard current.activityState == .active || current.activityState == .stale else { return }
            watch(current, remote: remote)
            let previous = current.content
            let remaining = previous.staleDate?.timeIntervalSince(now) ?? 0
            let changed = previous.state.phase != phase || previous.state.detail != detail || previous.state.actionID != state.actionID || previous.state.activeCount != state.activeCount
            // Animate only while SSH continues to confirm work. Pending user input stays still.
            guard changed || remaining <= (phase.isWorking ? 50 : 30) else { return }
            state.stride = phase.isWorking ? (previous.state.stride + 1) % 2 : 0
            await current.update(ActivityContent(state:state,staleDate:deadline))
        } else if UIApplication.shared.applicationState == .active, ActivityAuthorizationInfo().areActivitiesEnabled, now >= nextRequest {
            do {
                let attributes = WorkAttributes(host:host,session:session,title:String(title.prefix(80)))
                let content = ActivityContent(state:state,staleDate:deadline)
                if environment != nil {
                    do { activity = try Live.request(attributes:attributes,content:content,pushType:.token) }
                    catch { activity = try Live.request(attributes:attributes,content:content,pushType:nil) }
                } else { activity = try Live.request(attributes:attributes,content:content,pushType:nil) }
                if let activity { watch(activity, remote: remote) }
                AppLog.shared.write("INFO","LiveActivity","已开始显示工作状态")
            } catch {
                nextRequest = now.addingTimeInterval(30)
                AppLog.shared.write("WARN","LiveActivity","系统暂时无法显示会话状态：" + error.localizedDescription)
            }
        }
    }

    func needsObservation(_ token: UUID) -> Bool { observer == token && activity != nil }

    func clear(host: UUID? = nil, session: UUID? = nil) {
        if host == nil || (activity?.attributes.host == host && (session == nil || activity?.attributes.session == session)) {
            if let activity { retire(activity) }
            stopWatching(); observer = nil; activity = nil; idleSince = nil; visibleTurn = nil; closedTurn = nil
        }
        for old in Activity<WorkAttributes>.activities where (host == nil || old.attributes.host == host) && (session == nil || old.attributes.session == session) {
            Task { await old.end(nil,dismissalPolicy:.immediate) }
        }
    }
}
