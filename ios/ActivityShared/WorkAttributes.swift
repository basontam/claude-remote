import ActivityKit
import Foundation

struct WorkAttributes: ActivityAttributes {
    enum Phase: String, Codable, Hashable {
        case working, thinking, tool, agents, shells, approval, question, finished
        var title: String {
            switch self {
            case .working: "正在工作"
            case .thinking: "正在思考"
            case .tool: "正在执行工具"
            case .shells: "后台终端运行中"
            case .agents: "子代理运行中"
            case .approval: "等待审批"
            case .question: "等待选择"
            case .finished: "回合已结束"
            }
        }
        var isWorking: Bool { [.working,.thinking,.tool,.agents,.shells].contains(self) }
        var symbol: String {
            switch self {
            case .working: "waveform"
            case .thinking: "ellipsis"
            case .tool: "wrench.and.screwdriver.fill"
            case .shells: "terminal"
            case .agents: "person.2.fill"
            case .approval: "hand.raised.fill"
            case .question: "questionmark.bubble.fill"
            case .finished: "checkmark.circle.fill"
            }
        }
    }
    struct ContentState: Codable, Hashable {
        let phase: Phase
        var detail: String?
        var activeCount: Int?
        var stride: Int = 0
        var actionID: String?
        var startedAt: Date?

        mutating func trackAction(_ id: String?, timestamp: Double?, previous: Self?, now: Date) {
            guard phase.isWorking else { return }
            actionID = id
            if let previous, previous.phase == phase, previous.actionID == id,
               let start = previous.startedAt {
                startedAt = start
            } else if let timestamp, timestamp.isFinite, timestamp > 0 {
                startedAt = min(now, Date(timeIntervalSince1970:timestamp / 1000))
            } else {
                startedAt = now
            }
        }

        var shortTitle: String {
            switch phase {
            case .working: return "工作中"
            case .thinking: return "思考中"
            case .approval: return "待审批"
            case .question: return "待选择"
            case .shells: return (activeCount ?? 0) > 1 ? "\(activeCount ?? 0)个终端" : "后台终端"
            case .agents: return (activeCount ?? 0) > 1 ? "\(activeCount ?? 0)个代理" : "子代理"
            case .finished: return "已结束"
            case .tool:
                switch detail {
                case "读取网页": return "联网中"
                case "运行测试": return "跑测试"
                case "构建项目": return "构建中"
                case "搜索文件内容", "搜索网页", "查找文件": return "搜索中"
                default:
                    if detail?.hasPrefix("读取 ") == true { return "读文件" }
                    if detail?.hasPrefix("编辑 ") == true { return "编辑中" }
                    if detail?.hasPrefix("写入 ") == true { return "写文件" }
                    return "执行中"
                }
            }
        }
    }
    let host: UUID
    let session: UUID
    let title: String
    var url: URL { URL(string:"clauderemote://session/\(host.uuidString)/\(session.uuidString)")! }

    static func destination(_ url: URL) -> (host: UUID, session: UUID)? {
        let parts = url.pathComponents
        guard url.scheme == "clauderemote", url.host == "session", parts.count == 3,
              let host = UUID(uuidString:parts[1]), let session = UUID(uuidString:parts[2]) else { return nil }
        return (host,session)
    }
}
