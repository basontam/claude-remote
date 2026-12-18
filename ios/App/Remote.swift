import Foundation
import Combine

struct SessionRow: Codable, Identifiable, Hashable {
    var id: String
    var summary: String
    var cwd: String
    var conversationExcerpt: String?
    var hasConversation: Bool?
    var mtime: Double?
    var revision: String?
    var unchanged: Bool?
    init(id: String, summary: String, cwd: String) { self.id = id; self.summary = summary; self.cwd = cwd }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        summary = try values.decodeIfPresent(String.self, forKey: .summary) ?? ""
        cwd = try values.decodeIfPresent(String.self, forKey: .cwd) ?? ""
        if cwd.isEmpty { cwd = Remote.workspace }
        conversationExcerpt = try values.decodeIfPresent(String.self, forKey: .conversationExcerpt)
        hasConversation = try values.decodeIfPresent(Bool.self, forKey: .hasConversation)
        revision = try values.decodeIfPresent(String.self, forKey:.revision)
        unchanged = try values.decodeIfPresent(Bool.self, forKey:.unchanged)
        mtime = try values.decodeIfPresent(Double.self, forKey: .mtime)
    }
    var title: String { summary.isEmpty ? String(id.prefix(8)) : summary }
}

struct Event: Identifiable {
    let raw: [String: Any]
    var id: String { raw["id"] as? String ?? "" }
    var text: String { raw["text"] as? String ?? "" }
}

struct Page {
    let identity: String
    let offset: Int
    let before: Int?
    let reset: Bool
    let more: Bool?
    let events: [Event]

    init(_ raw: [String: Any]) throws {
        guard let identity = raw["identity"] as? String, let offset = raw["offset"] as? Int,
              let reset = raw["reset"] as? Bool, let events = raw["events"] as? [[String: Any]],
              events.allSatisfy({ $0["id"] is String && $0["kind"] is String })
        else { throw RemoteError("会话日志格式无效") }
        self.identity = identity
        self.offset = offset
        self.reset = reset
        before = raw["before"] as? Int
        more = raw["more"] as? Bool
        self.events = events.map(Event.init)
    }
}

struct Screen: Decodable, Equatable {
    var phase, nativeInput, generation, openMenuField, catalogScope, mode, model, effort, backgroundTasks: String?
    var effortSampledAt: Double?
    var pendingApprovalCount, attachedClients: Int?
    var canControl, canCycle, sendNow, queuedOnScreen, extendedKeys: Bool?
    var sendNowHint: String?
    var availableModes: [String]?
}

struct Approval: Identifiable, Equatable {
    let id, tool, details: String
}

struct UsageMeter: Identifiable, Equatable {
    var id: String { label }
    let label: String
    let value: Double
    var resetText: String?
}
struct Snapshot: Equatable {
    var meters: [UsageMeter] = []
    var quotaSource = ""
    var sampled: Double = 0
    var view = Screen()
    var exclusive = false
    var approvals: [Approval] = []
    var promptLines: [String] = []
    var promptStyledLines: [String] = []
    var peerRevision: String?
    var settingMenu: String? {
        guard approvals.isEmpty, (view.pendingApprovalCount ?? 0) == 0, view.phase == "menu",
              let field = view.openMenuField, ["model","effort"].contains(field) else { return nil }
        return field
    }
    var showsPrompt: Bool {
        approvals.isEmpty && settingMenu == nil && (!promptLines.isEmpty || unparsedPrompt)
    }
    var unparsedPrompt: Bool {
        approvals.isEmpty && (view.openMenuField ?? "").isEmpty && ["menu","approval"].contains(view.phase ?? "")
    }
    var writable: Bool {
        (exclusive || view.canControl == true) && view.phase == "idle" && view.nativeInput == "idle"
        && (view.openMenuField ?? "").isEmpty && (view.pendingApprovalCount ?? 0) == 0
    }
}

struct BindingProof {
    let token, identity, session: String
}

final class Remote: Hashable, ObservableObject {
    static func == (lhs: Remote, rhs: Remote) -> Bool { lhs === rhs }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }

    private let onTransportLoss: (@MainActor (Remote) -> Void)?
    init(owner: String, hostID: UUID, onTransportLoss: (@MainActor (Remote) -> Void)? = nil) {
        self.owner = owner; self.hostID = hostID; self.onTransportLoss = onTransportLoss
    }

    deinit {
        let closedOwner = owner
        Task { _ = try? await SSH.shared.run("close", [closedOwner]) }
    }

    static let workspace = "/opt/claude-code/workspace"
    static let config = "/opt/claude-code/home/.claude"
    static let entry = "/usr/local/bin/serversync-session"
    let owner: String
    let hostID: UUID

    static func directory(_ value: String) throws -> String {
        var path = value
        if path == "/workspace" || path.hasPrefix("/workspace/") {
            path = workspace + path.dropFirst("/workspace".count)
        }
        while path.hasSuffix("/") { path.removeLast() }
        guard path == workspace || path.hasPrefix(workspace + "/"),
              !path.split(separator: "/").contains(".."), !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { throw RemoteError("请选择受管工作区内的目录") }
        return path
    }

    static func quote(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'" }
    static func json(_ fields: [String: Any]) throws -> Data { try JSONSerialization.data(withJSONObject: fields) }
    static func dict(_ raw: String) throws -> [String: Any] {
        guard let result = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any] else {
            throw RemoteError("远端响应格式无效")
        }
        return result
    }
    static func resource(_ name: String, _ ext: String = "txt") throws -> String {
        guard let url = Bundle.main.url(forResource: name, withExtension: ext) else { throw RemoteError("程序缺少资源 " + name) }
        return try String(contentsOf: url, encoding: .utf8)
    }
    private var packed: String {
        "python3 -I -B -c " + Self.quote("import sys,zlib,base64;exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())))")
    }

    func registerActivity(id: String, sid: UUID, token: Data?, environment: String) async throws -> Bool {
        let helper = "/opt/claude-code/home/.ttmux/apple-liveview.py"
        let config = Self.config + "/apple-liveview.json"
        let available = try await exec("test -f " + Self.quote(helper) + " && test -f " + Self.quote(config) + " && echo ready || true")
        guard available.trimmingCharacters(in:.whitespacesAndNewlines) == "ready" else { return false }
        let command = "if test -f " + Self.quote(helper) + " && test -f " + Self.quote(config) +
            "; then CLAUDE_CONFIG_DIR=" + Self.quote(Self.config) + " python3 -I -B " + Self.quote(helper) + (token == nil ? " --unbind; fi" : " --bind; fi")
        let data = try Self.json(["activity":id, "sid":sid.uuidString.lowercased(),
                                  "token":token?.map { String(format:"%02x",$0) }.joined() ?? "", "environment":environment])
        return try await exec(command, String(decoding:data,as:UTF8.self)).trimmingCharacters(in:.whitespacesAndNewlines) == (token == nil ? "retired" : "registered")
    }

    func exec(_ command: String, _ input: String = "") async throws -> String {
        try Task.checkCancellation()
        do { return try await SSH.shared.run("exec",[owner,command,input]) }
        catch {
            if !Task.isCancelled, SSHConnection.transportError(error.localizedDescription), let onTransportLoss {
                // Remote programs can also return e.g. "connection refused". Only
                // invalidate a transport which fails the protocol-level probe.
                if (try? await SSH.shared.run("keepalive",[owner])) != "online" { await onTransportLoss(self) }
            }
            throw error
        }
    }
    @MainActor private var catalogRows: [String:SessionRow] = [:]
    @MainActor private var catalogRequest: Task<[SessionRow],Error>?
    @MainActor func catalog() async throws -> [SessionRow] {
        if let catalogRequest { return try await catalogRequest.value }
        let request = Task { try await readCatalog() }
        catalogRequest = request
        defer { catalogRequest = nil }
        return try await request.value
    }

    @MainActor private func readCatalog() async throws -> [SessionRow] {
        let known = catalogRows.compactMapValues(\.revision)
        let request = String(decoding:try JSONEncoder().encode(known),as:UTF8.self)
        let raw = try await exec("CLAUDE_CONFIG_DIR=" + Self.quote(Self.config) + " " + packed + " --known-revisions", Self.resource("catalog") + "\n" + request + "\n")
        var next: [String:SessionRow] = [:]
        for line in raw.split(separator:"\n") {
            let row = try JSONDecoder().decode(SessionRow.self,from:Data(line.utf8))
            guard UUID(uuidString:row.id) != nil else { continue }
            if row.unchanged == true {
                guard let saved = catalogRows[row.id], saved.revision == row.revision else { throw RemoteError("会话目录版本已变化，请刷新") }
                next[row.id] = saved
            } else { next[row.id] = row }
        }
        catalogRows = next
        return next.values.filter { $0.hasConversation == true }.sorted { ($0.mtime ?? 0) > ($1.mtime ?? 0) }
    }

    @MainActor private var protocolVerified = false
    @MainActor private var supportsLaunch: Bool?
    // A Remote belongs to exactly one authenticated SSH connection. Proofs never cross owners.
    @MainActor @Published private(set) var bindings: [String:BindingProof] = [:]
    @MainActor @Published private(set) var takenOver: Set<String> = []
    @MainActor private var opening: [String:(id:UUID,task:Task<BindingProof,Error>)] = [:]
    @MainActor private var invalidated = false

    @MainActor func attach(_ row: SessionRow, create: Bool) async throws -> BindingProof {
        let sid = row.id.lowercased()
        guard !invalidated else { throw RemoteError("SSH 连接已更换") }
        let task: Task<BindingProof,Error>
        if let pending = opening[sid] { task = pending.task }
        else {
            let id = UUID()
            task = Task {
                defer { if opening[sid]?.id == id { opening.removeValue(forKey:sid) } }
                if let proof = bindings[sid] {
                    do {
                        try await drain(sid,proof)
                        try Task.checkCancellation()
                        return proof
                    } catch {
                        guard error.localizedDescription == "远端会话已结束或已切换" else { throw error }
                    }
                }
                try Task.checkCancellation()
                let proof = try await openBinding(row,create:create)
                guard !Task.isCancelled, !invalidated, opening[sid]?.id == id else {
                    await detach(proof)
                    throw CancellationError()
                }
                bindings[sid] = proof
                takenOver.remove(sid)
                return proof
            }
            opening[sid] = (id,task)
        }
        let proof = try await task.value
        try Task.checkCancellation()
        guard bindings[sid]?.token == proof.token else { throw RemoteError("终端绑定已更换") }
        return proof
    }

    @MainActor private func forget(_ token: String, peer: Bool = false) {
        checkedKeys.remove(token); extendedKeys.remove(token); settings.removeValue(forKey:token)
        guard let sid = bindings.first(where:{ $0.value.token == token })?.key else { return }
        bindings.removeValue(forKey:sid)
        if peer { takenOver.insert(sid) }
    }

    @MainActor private func consumeDrain(_ report: String) {
        for line in report.split(separator:"\n") {
            let parts = line.split(separator:"\t")
            if parts.count == 2 { forget(String(parts[0]),peer:parts[1] == "detached") }
        }
    }

    @MainActor func drain(_ sid: String, _ proof: BindingProof) async throws {
        let key = sid.lowercased()
        guard bindings[key]?.token == proof.token else {
            throw RemoteError(takenOver.contains(key) ? "PEER_DETACHED" : "远端会话已结束或已切换")
        }
        do { consumeDrain(try await SSH.shared.run("drain",[owner,proof.token])) }
        catch {
            let msg = error.localizedDescription
            let peer = SSHConnection.peerDetached(msg)
            if peer || msg == "远端会话已结束或已切换" { forget(proof.token,peer:peer) }
            throw error
        }
    }

    @MainActor func drainParked(excluding foreground: String?) async {
        guard bindings.keys.contains(where:{ $0 != foreground?.lowercased() }),
              let report = try? await SSH.shared.run("drain",[owner,""]) else { return }
        consumeDrain(report)
    }

    @MainActor @discardableResult func closeSession(_ sid: String) -> Task<Void,Never>? {
        let key = sid.lowercased()
        opening.removeValue(forKey:key)?.task.cancel()
        takenOver.remove(key)
        guard let proof = bindings.removeValue(forKey:key) else { return nil }
        settings.removeValue(forKey:proof.token)
        return Task { await detach(proof) }
    }

    @MainActor func invalidateBindings() {
        invalidated = true
        for pending in opening.values { pending.task.cancel() }
        opening.removeAll()
        checkedKeys.removeAll(); extendedKeys.removeAll(); settings.removeAll()
        bindings.removeAll()
        takenOver.removeAll()
    }

    @MainActor private func openBinding(_ row: SessionRow, create: Bool) async throws -> BindingProof {
        guard let uuid = UUID(uuidString: row.id) else { throw RemoteError("无效会话 ID") }
        let sid = uuid.uuidString.lowercased()
        let root = try Self.directory(row.cwd)
        guard row.summary.count <= 120 || !create, !create || !row.summary.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { throw RemoteError("会话名称含控制字符或超过 120 字") }
        if !protocolVerified {
            guard try await exec(Self.entry + " version").trimmingCharacters(in:.whitespacesAndNewlines) == "1" else {
                throw RemoteError("主机需要 serversync-session 协议 v1")
            }
            protocolVerified = true
        }
        if create && supportsLaunch == nil {
            let probe = "grep -q 'action == \"launch\"' " + Self.entry + " && echo LAUNCH_OK || true"
            supportsLaunch = try await exec(probe).trimmingCharacters(in:.whitespacesAndNewlines) == "LAUNCH_OK"
        }
        let name = create && !row.summary.isEmpty ? " " + Self.quote("--name=" + row.summary) : ""
        let direct = create && supportsLaunch == true
        if !direct {
            let command = Self.entry + (create ? " new" : " ensure") + " managed " + sid + " " + Self.quote(root) + name
            let raw: String
            do { raw = try await exec(command) }
            catch {
                let kind: String? = await MainActor.run {
                    let failure = try? Conversation.call("classifyProtocolError", [error.localizedDescription]).toDictionary()
                    return failure?["blockKind"] as? String
                }
                guard let kind, ["conflict","unmapped","uncertain"].contains(kind),
                      let inspected = try? await inspectSession(sid) else { throw error }
                if !inspected.active { throw try await conflict(inspected) }
                raw = try await exec(command)
            }
            let report = try JSONDecoder().decode(SessionReport.self, from: Data(raw.utf8))
            guard report.active else { throw try await conflict(report) }
        }
        let token = UUID().uuidString.lowercased()
        let pending = BindingProof(token: token, identity: "", session: "")
        try Task.checkCancellation()
        let command = direct ? Self.entry + " launch managed " + sid + " " + token + " " + Self.quote(root) + name
                             : Self.entry + " attach managed " + sid + " " + token
        _ = try await SSH.shared.run("attach", [owner,command,token])
        // The shared native transport evicts its least-recently-used PTY at capacity.
        // Compare only tokens that were already known when the inventory was requested.
        let known = bindings.values.map(\.token)
        if !known.isEmpty, let inventory = try? await SSH.shared.run("pty-tokens",[owner]) {
            let present = Set(inventory.split(separator:"\n").map(String.init))
            for prior in known where !present.contains(prior) { forget(prior) }
        }
        let historyKey = tokenKey(sid)
        let previous = UserDefaults.standard.stringArray(forKey: historyKey) ?? []
        UserDefaults.standard.set(Array(([token] + previous).prefix(12)), forKey: historyKey)
        do {
            for _ in 0..<(direct ? 16 : 8) {
                let result = try await control("host-confirm", sid, pending, ["detachPeers":true])
                if result["confirmed"] as? Bool == true, let identity = result["identity"] as? String, !identity.isEmpty,
                   let session = result["session"] as? String, !session.isEmpty {
                    try Task.checkCancellation()
                    return BindingProof(token: token, identity: identity, session: session)
                }
                try await Task.sleep(for: .milliseconds(direct ? 160 : 300))
            }
            throw RemoteError("未收到终端的接回确认")
        } catch {
            await detach(pending)
            if !Task.isCancelled, let report = try? await inspectSession(sid), !report.active, report.state != "absent" {
                throw try await conflict(report)
            }
            throw error
        }
    }

    @MainActor func detach(_ proof: BindingProof) async {
        forget(proof.token)
        _ = try? await SSH.shared.run("detach",[owner,proof.token])
    }

    private func tokenKey(_ sid: String) -> String { "tokens.\(hostID).\(sid)" }
    func control(_ op: String, _ sid: String, _ proof: BindingProof, _ fields: [String: Any] = [:]) async throws -> [String: Any] {
        if !["snapshot","status","lifecycle-quota"].contains(op) { AppLog.shared.write("INFO","Control",op) }
        var req = fields
        if ["read","open","select","apply","set-mode"].contains(op) {
            req["confirmation"] = await settings[proof.token]
        }
        req.merge(["op": op, "sid": sid, "runtime": "managed", "config": Self.config,
                   "token": proof.token, "identity": proof.identity, "session": proof.session]) { _, new in new }
        req["priorTokens"] = (UserDefaults.standard.stringArray(forKey: tokenKey(sid)) ?? []).filter { $0 != proof.token }
        let script = "import sys,zlib,base64;n={'__name__':'mobile'};exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())),n);n['serve']()"
        let raw = try await exec("python3 -I -B -c " + Self.quote(script), Self.resource("controls") + "\n" + String(decoding: Self.json(req), as: UTF8.self) + "\n")
        let envelope = try Self.dict(raw)
        let result = envelope["data"] as? [String: Any] ?? [:]
        guard envelope["ok"] as? Bool == true, (result["reason"] as? String ?? "").isEmpty else {
            let reason = result["reason"] as? String ?? "远端控制失败"
            if SSHConnection.peerDetached(reason) {
                await forget(proof.token,peer:true)
                throw RemoteError(reason)
            }
            if op == "send-now", envelope["ok"] as? Bool == false { return ["submission":"unavailable","reason":reason] }
            throw RemoteError(reason)
        }
        return result
    }

    @MainActor private var latestQuota: [String:Any] = [:]
    @MainActor func usage(_ data:[String:Any], sid:String) throws -> Snapshot {
        var state = Snapshot()
        let info = try Conversation.call("quotaSummary",[data,sid,latestQuota]).toDictionary() ?? [:]
        latestQuota = info["lifecycle"] as? [String:Any] ?? [:]
        state.quotaSource = info["source"] as? String ?? ""
        state.sampled = info["sampled"] as? Double ?? 0
        state.meters = (info["meters"] as? [[String:Any]] ?? []).compactMap { meter in
            guard let label = meter["label"] as? String, let value = meter["percent"] as? Double else { return nil }
            return UsageMeter(label:label,value:value,resetText:meter["resetText"] as? String)
        }
        return state
    }
    func lifecycleUsage() async throws -> Snapshot {
        let script = "import base64,zlib,sys,json;n={'__name__':'mobile'};exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())),n);print(json.dumps(n['read_lifecycle_quota']() or {}))"
        let raw = try await exec("python3 -I -B -c "+Self.quote(script),Self.resource("controls")+"\n")
        return try await usage(["lifecycleQuota":Self.dict(raw)],sid:"")
    }
    @MainActor private var settings: [String:[String:Any]] = [:]
    @MainActor private var checkedKeys: Set<String> = []
    @MainActor private var extendedKeys: Set<String> = []
    @MainActor func snapshot(_ sid: String, _ proof: BindingProof) async throws -> Snapshot {
        let requestKeys = checkedKeys.insert(proof.token).inserted
        let previous = settings[proof.token] as NSDictionary?
        var data = try await control("read", sid, proof, requestKeys ? ["enableExtendedKeys":true] : [:])
        // 设置面板可以与轮询同时使用，不能让切换前发出的读取覆盖已确认的新型号。
        if previous != (settings[proof.token] as NSDictionary?), bindings[sid.lowercased()]?.token == proof.token {
            data = try await control("read",sid,proof)
        }
        return try await decodeSnapshot(data,sid,proof)
    }
    @MainActor func afterSetting(_ result: [String:Any], _ sid: String, _ proof: BindingProof) async throws -> Snapshot {
        guard let data = result["snapshot"] as? [String:Any], data["view"] is [String:Any] else {
            if let confirmed = result["confirmation"] as? [String:Any], bindings[sid.lowercased()]?.token == proof.token {
                settings[proof.token] = confirmed
            }
            return try await snapshot(sid,proof)
        }
        return try await decodeSnapshot(data,sid,proof)
    }
    @MainActor private func decodeSnapshot(_ data: [String:Any], _ sid: String, _ proof: BindingProof) async throws -> Snapshot {
        var snap = try usage(data,sid:sid)
        snap.view = try JSONDecoder().decode(Screen.self, from: Self.json(data["view"] as? [String: Any] ?? [:]))
        if bindings[sid.lowercased()]?.token == proof.token {
            if let generation = snap.view.generation, snap.view.model != nil || settings[proof.token]?["generation"] as? String != generation {
                settings[proof.token] = data["confirmation"] as? [String:Any]
            }
            if snap.view.extendedKeys == true { extendedKeys.insert(proof.token) }
            if extendedKeys.contains(proof.token) { snap.view.extendedKeys = true }
        }
        if let kind = (data["hook"] as? [String: Any])?["kind"] as? String {
            if kind == "approval" { snap.view.phase = "approval" }
            else if ["prompt","pre_tool","post_tool"].contains(kind), snap.view.phase != "menu", !(snap.view.phase == "idle" && snap.view.nativeInput == "idle") { snap.view.phase = "busy" }
        }
        snap.exclusive = data["exclusive"] as? Bool == true
        snap.peerRevision = data["peerRevision"] as? String
        snap.promptStyledLines = data["promptStyledLines"] as? [String] ?? []
        snap.promptLines = data["promptLines"] as? [String] ?? []
        if (snap.view.pendingApprovalCount ?? 0) > 0 {
            let response = try await control("approval-read", sid, proof)
            snap.approvals = (response["approvals"] as? [[String: Any]] ?? []).compactMap {
                guard let id = $0["id"] as? String, let tool = $0["tool"] as? String else { return nil }
                let json = try? JSONSerialization.data(withJSONObject: $0["toolInput"] as? [String: Any] ?? [:], options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
                return Approval(id: id, tool: tool, details: json.map { String(decoding: $0, as: UTF8.self) } ?? "")
            }
        }
        return snap
    }

    func page(_ row: SessionRow, identity: String, offset: Int, before: Int? = nil, agents: [[String:String]] = []) async throws -> Page {
        var req: [String: Any] = ["sid":row.id, "config":Self.config, "root":try Self.directory(row.cwd), "identity":identity,
                                  "offset":offset, "recent":true, "recentTurns":3, "turnBoundary":true, "skipSnapshots":true]
        if before == nil {
            req["fastForward"] = true
            if !identity.isEmpty, offset > 0, !agents.isEmpty { req["reconcileAgents"] = agents }
        }
        if let before { req["before"] = before; req["historyTurns"] = 2; req["compactHistory"] = true }
        let raw = try await exec(packed + " " + Self.quote(Self.json(req).base64EncodedString()), Self.resource("conversation") + "\n")
        return try Page(Self.dict(raw))
    }

    static func validatedMessage(_ text: String) throws -> String {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let hasControl = normalized.unicodeScalars.contains { scalar in
            scalar.value < 9 || (11...31).contains(scalar.value) || scalar.value == 127
        }
        guard !normalized.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, normalized.utf16.count <= 24000, !hasControl else { throw RemoteError("消息为空、过长或含控制字符") }
        return normalized
    }

    @MainActor static func normalizedGuide(_ raw: String) throws -> String {
        guard let text = try Conversation.call("normalizeSteerText", [raw]).toString() else { throw RemoteError("无法读取引导正文") }
        if let reason = try Conversation.call("guideError", [text]).toString(), !reason.isEmpty { throw RemoteError(reason) }
        return text
    }

    @MainActor func steer(_ raw: String, sid: String, proof: BindingProof, state: Snapshot, queueOnly: Bool = false) async throws -> String {
        let text = try Self.normalizedGuide(raw)
        guard state.exclusive, state.view.phase == "busy", state.view.nativeInput == "busy",
              (state.view.pendingApprovalCount ?? 0) == 0,
              (state.view.openMenuField ?? "").isEmpty, state.approvals.isEmpty, state.promptLines.isEmpty,
              let generation = state.view.generation, !generation.isEmpty,
              bindings[sid.lowercased()]?.token == proof.token else { return "unavailable" }
        if state.view.sendNow == true {
            let reply = try await control("send-now",sid,proof,["text":text,"generation":generation,"queueOnly":queueOnly])
            let submission = reply["submission"] as? String ?? "uncertain"
            guard submission == "unavailable" else { return submission }
            let reason = reply["reason"] as? String ?? ""
            guard reason.isEmpty || ["队列为空","账本","部署","版本","核实"].contains(where:reason.contains) else { return "unavailable" }
        }
        // Recheck after the transcript read or a definite RPC refusal, before the first byte is written.
        let fresh = try await snapshot(sid,proof)
        guard bindings[sid.lowercased()]?.token == proof.token, fresh.exclusive, fresh.view.generation == generation,
              fresh.view.phase == "busy", fresh.view.nativeInput == "busy",
              (fresh.view.openMenuField ?? "").isEmpty, (fresh.view.pendingApprovalCount ?? 0) == 0,
              fresh.approvals.isEmpty, fresh.promptLines.isEmpty else { return "unavailable" }
        let key = queueOnly ? "\u{18}\r" : Self.steerKey(fresh.view)
        _ = try await SSH.shared.run("input",[owner,proof.token,"\u{1b}[200~" + text.replacingOccurrences(of:"\n",with:"\r") + "\u{1b}[201~"])
        try await Task.sleep(for:.milliseconds(120))
        guard bindings[sid.lowercased()]?.token == proof.token else { return "uncertain" }
        _ = try await SSH.shared.run("input",[owner,proof.token,key])
        return "written"
    }

    static func steerKey(_ view: Screen) -> String {
        switch view.sendNowHint {
        case "ctrl+enter" where view.extendedKeys == true: return "\u{1b}[13;5u"
        case "alt+enter": return "\u{1b}\r"
        case "ctrl+s": return "\u{13}"
        default: return "\u{18}\u{13}"
        }
    }

    @MainActor @discardableResult func send(_ text: String, _ sid: String, _ proof: BindingProof, queued: Bool = false, recentIdle: Snapshot? = nil) async throws -> Bool {
        let normalized = try Self.validatedMessage(text)
        let state: Snapshot
        if !queued, let recentIdle, recentIdle.exclusive, recentIdle.writable,
           recentIdle.approvals.isEmpty, recentIdle.promptLines.isEmpty {
            state = recentIdle
        } else { state = try await snapshot(sid,proof) }
        func checkTarget() throws {
            try Task.checkCancellation()
            guard bindings[sid.lowercased()]?.token == proof.token else { throw RemoteError("终端绑定已更换") }
        }
        try checkTarget()
        guard state.exclusive || state.view.canControl == true else {
            if queued { return false }
            throw RemoteError("另一台设备正在操作，草稿已保留")
        }
        if !state.writable {
            let question = Parser.parse(state.promptLines,state.promptStyledLines) != nil
            if queued || state.view.phase == "busy" || state.view.phase == "approval" || !(state.view.openMenuField ?? "").isEmpty || question { return false }
        }
        guard state.writable, state.exclusive || (state.view.generation?.isEmpty == false && state.peerRevision?.isEmpty == false)
        else { throw RemoteError("远端输入框尚未就绪，草稿已保留") }
        let paste = "\u{1b}[200~" + normalized.replacingOccurrences(of: "\n", with: "\r") + "\u{1b}[201~"
        _ = try await SSH.shared.run("input", [owner, proof.token, paste])
        do {
            let short = normalized.utf16.count <= 400 && !normalized.contains("\n")
            try await Task.sleep(for: .milliseconds(short ? 60 : 120))
            try checkTarget()
            if !state.exclusive {
                let after = try await control("read", sid, proof, ["expectedDraft": normalized])
                let view = after["view"] as? [String: Any] ?? [:]
                guard view["canControl"] as? Bool == true, after["draftMatches"] as? Bool == true,
                      after["peerRevision"] as? String == state.peerRevision, view["generation"] as? String == state.view.generation,
                      ["draft","unknown"].contains(view["phase"] as? String ?? ""), (view["openMenuField"] as? String ?? "").isEmpty,
                      (view["pendingApprovalCount"] as? Int ?? 0) == 0 else { throw RemoteError("共享输入已变化") }
            }
            try checkTarget()
            _ = try await SSH.shared.run("input", [owner, proof.token, "\r"])
        } catch { throw RemoteError("消息已粘贴，提交结果未确认。请先核对远端输入框。") }
        return true
    }
}
