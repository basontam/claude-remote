import Foundation

struct SessionReport: Codable {
    struct Instance: Codable, Identifiable {
        struct Target: Codable { let key, sid, win, pane, dead, name: String? }
        let target: Target?
        let updatedAt: Double?
        let pid: Int
        let start, status: String?
        let canonical, ambiguous, switched, quietClients, orphan, detachedTmux: Bool?
        var id: Int { pid }
    }
    let state: String
    let instances: [Instance]
    let unidentified: [Int]?
    var active: Bool {
        state == "active" && instances.count == 1 && (unidentified?.isEmpty != false || instances[0].canonical == true)
    }
}

struct SessionConflict: LocalizedError {
    let report: SessionReport
    let reason: String
    let keep: Int
    let terminate: [Int]
    var errorDescription: String? { reason }
    var externallyBusy: Bool { report.state == "unmapped" && report.instances.count == 1 && report.instances[0].status == "busy" }
}

extension Remote {
    @MainActor func conflict(_ report: SessionReport) throws -> SessionConflict {
        let instances = try JSONSerialization.jsonObject(with: JSONEncoder().encode(report.instances))
        let plan = try Conversation.call("recommendConflictResolution", [instances]).toDictionary() ?? [:]
        let pids = report.instances.map(\.pid) + (report.unidentified ?? [])
        let state = report.instances.count > 1 ? "conflict" : report.state == "active" ? "uncertain" : report.state
        let message = "Session \(state); PIDs \(pids)"
        let failure = try Conversation.call("classifyProtocolError", [message]).toDictionary()
        return SessionConflict(report: report, reason: failure?["reason"] as? String ?? message,
                               keep: plan["keepPid"] as? Int ?? -1, terminate: plan["terminatePids"] as? [Int] ?? [])
    }

    func inspectSession(_ sid: String) async throws -> SessionReport {
        guard UUID(uuidString: sid) != nil else { throw RemoteError("无效会话 ID") }
        let raw = try await exec(Self.entry + " inspect managed " + sid)
        return try JSONDecoder().decode(SessionReport.self, from: Data(raw.utf8))
    }

    @MainActor func resolutionCommand(_ shown: SessionConflict, fresh: SessionReport, sid: String) throws -> String? {
        if fresh.active || fresh.state == "absent" { return nil }
        let current = try conflict(fresh)
        guard fresh.unidentified?.isEmpty != false, fresh.state == shown.report.state, current.keep == shown.keep,
              Set(current.terminate) == Set(shown.terminate), !current.externallyBusy
        else { throw RemoteError("进程状态已变化，请重新检测后确认") }
        func identity(_ pid: Int) throws -> String {
            guard let instance = fresh.instances.first(where: { $0.pid == pid }), let start = instance.start,
                  instance.ambiguous != true, shown.report.instances.first(where: { $0.pid == pid })?.start == start
            else { throw RemoteError("进程身份已变化，请重新检测") }
            return start
        }
        if fresh.state == "unmapped", fresh.instances.count == 1 {
            let pid = fresh.instances[0].pid
            return try Conversation.call("reclaimCommand", ["managed",sid,pid,identity(pid)]).toString()
        }
        guard ["conflict","unmapped"].contains(fresh.state), !current.terminate.isEmpty else { throw RemoteError("没有可核验的清理目标") }
        if current.keep > 0 { _ = try identity(current.keep) }
        let targets = try current.terminate.filter { $0 != current.keep }.map { ["pid":$0,"start":try identity($0)] as [String:Any] }
        return try Conversation.call("resolveCommand", ["managed",sid,current.keep,targets]).toString()
    }
}
