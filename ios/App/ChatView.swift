import PhotosUI
import CryptoKit
import SwiftUI
import UniformTypeIdentifiers

struct Outbox: Codable {
    var waiting: [String] = []
    var pending: String?
    var guide: Guide? // Pre-1.0.30 outboxes stored one receipt.
    var receipts: [Guide]?
    var guides: [Guide] {
        get { receipts ?? guide.map { [$0] } ?? [] }
        set { receipts = newValue; guide = nil }
    }
}

struct Guide: Codable, Equatable {
    var id: String
    var text: String
    var uncertain: Bool
    var guide: String
    var log: String
    var offset: Int
    var process: String
    var digest: String
    var commandId, deliveryId: String?
}

@MainActor
final class ChatState: ObservableObject {
    let remote: Remote
    let row: SessionRow
    private var create: Bool
    private var log = ""
    private var offset = 0
    @Published var before = 0
    @Published private(set) var firstTurn = 0
    var hasEarlier: Bool { firstTurn > 0 || before > 0 }
    private var events: [Event] = []
    private var echoes: [Event] = []
    private var overrides: [String: Bool] = [:]
    @Published private(set) var rows: [ConversationRow] = []
    private(set) var transcriptItems: [TranscriptItem] = []
    @Published private(set) var revision = 0
    @Published var fold = UserDefaults.standard.object(forKey: "chat.fold") as? Bool ?? true {
        didSet { UserDefaults.standard.set(fold, forKey: "chat.fold"); overrides = [:]; rebuild() }
    }
    @Published private(set) var existingFiles: Set<String> = []
    private var checkedMissing: [String:Date] = [:]
    private let liveProjector = LiveTranscriptProjector()
    private var refRevision = 0
    private var lastFileCheck = -1
    private var fileRetry = Date.distantPast
    let projectRoot: String
    private var cacheFile: URL {
        URL.cachesDirectory.appending(path: "transcript-" + storage + ".json")
    }
    @Published var attachments: [String] = [] {
        didSet { UserDefaults.standard.set(attachments, forKey: storage + ".attachments") }
    }
    var message: String {
        (try? Conversation.call("messageWithAttachments", [draft, attachments.map { ["path":$0] }]).toString()) ?? draft
    }
    @Published var snapshot = Snapshot()
    @Published var proof: BindingProof?
    @Published var working = false
    @Published var connecting = false
    @Published var issue = "" { didSet { if !issue.isEmpty && issue != oldValue { AppLog.shared.write("WARN","Session",issue) } } }
    @Published var conflict: SessionConflict?
    @Published var ended = false
    @Published var draft: String {
        didSet { UserDefaults.standard.set(draft, forKey: storage + ".draft") }
    }
    @Published var outbox: Outbox {
        didSet {
            if let data = try? JSONEncoder().encode(outbox) { UserDefaults.standard.set(data, forKey: storage + ".outbox") }
        }
    }
    var queue: [String] {
        get { outbox.waiting }
        set { outbox.waiting = newValue }
    }
    private let storage: String
    private weak var connection: SSHConnection?
    private var polling = false
    private var lastControlAt: ContinuousClock.Instant?
    private let activityObserver = UUID()
    private var lastUserSend: Date?
    private var observedWork = false
    private var noticeCandidate: (key:String,since:Date)?
    private var terminalIdle: Bool {
        proof != nil && conflict?.externallyBusy != true && ["idle","draft"].contains(snapshot.view.phase ?? "")
            && snapshot.view.nativeInput != "busy" && (snapshot.view.backgroundTasks ?? "").isEmpty
    }
    private func considerCompletion() {
        let active = rows.contains { $0.kind == "live-work" || $0.kind == "live-agents" } || snapshot.view.phase == "busy" || snapshot.view.nativeInput == "busy" || !(snapshot.view.backgroundTasks ?? "").isEmpty
        if active { observedWork = true; noticeCandidate = nil; return }
        guard observedWork, terminalIdle, echoes.isEmpty, snapshot.approvals.isEmpty,
              Parser.parse(snapshot.promptLines,snapshot.promptStyledLines) == nil, let last = rows.last else { noticeCandidate = nil; return }
        let final = rows.reversed().prefix { $0.kind != "user" }.first { $0.turnStats != nil }
        let footer = final?.footer ?? ""
        let key = final.map { $0.id + "-" + String($0.turnStats?.finishedAt ?? 0) } ?? "term-idle-" + last.id
        guard UserDefaults.standard.string(forKey:storage+".lastNotice") != key else { observedWork = false; return }
        guard let earlier = noticeCandidate, earlier.key == key else { noticeCandidate = (key,Date()); return }
        guard Date().timeIntervalSince(earlier.since) >= 1.5 else { return }
        observedWork = false; noticeCandidate = nil
        UserDefaults.standard.set(key,forKey:storage+".lastNotice")
        Task { await CompletionNotice.publish(host:remote.hostID,row:row,preview:final?.kind == "assistant" ? final?.text ?? "" : "任务已完成，点击查看结果",summary:footer) }
    }

    init(_ remote: Remote, _ destination: OpenSession) {
        self.remote = remote; row = destination.row; create = destination.create
        projectRoot = (try? Conversation.call("projectFileRoot", [row.cwd]).toString()) ?? row.cwd
        storage = "chat.\(remote.hostID).\(row.id)"
        draft = UserDefaults.standard.string(forKey: storage + ".draft") ?? ""
        outbox = UserDefaults.standard.data(forKey: storage + ".outbox").flatMap { try? JSONDecoder().decode(Outbox.self, from: $0) } ?? Outbox()
        outbox.guides = outbox.guides.map { item in
            var saved = item
            if saved.guide == "writing" { saved.guide = "uncertain"; saved.uncertain = true }
            return saved
        }
        attachments = UserDefaults.standard.stringArray(forKey: storage + ".attachments") ?? []
        var cached: Page?
        do { cached = try LocalStore.shared.load(remote.hostID,row.id) }
        catch { AppLog.shared.write("WARN","LocalStore",error.localizedDescription) }
        if cached == nil, FileManager.default.fileExists(atPath:cacheFile.path) {
            do {
                let old = try Data(contentsOf:cacheFile)
                let page = try Page(Remote.dict(String(decoding:old,as:UTF8.self)))
                cached = try Page(["identity":"","offset":0,"before":0,"reset":true,"events":page.events.map(\.raw)])
                try LocalStore.shared.save(remote.hostID,row:row,log:"",offset:0,before:0,events:page.events,change:.replace)
                try? FileManager.default.removeItem(at:cacheFile)
            } catch { cacheNeedsReplace = true; AppLog.shared.write("WARN","LocalStore",error.localizedDescription) }
        }
        if let page = cached, (try? Conversation.call("needsTranscriptRefresh",[page.events.map(\.raw)]).toBool()) == true {
            // Keep the stored transcript until a fresh remote read replaces it.
            cacheNeedsReplace = true
        } else if let page = cached {
            events = page.events; offset = page.offset; before = page.before ?? 0; log = page.identity
            firstTurn = (try? Conversation.call("initialTurnIndex",[events.map(\.raw)]).toInt32()).map(Int.init) ?? 0
            rebuild(); AppLog.shared.write("INFO","LocalStore","恢复 \(events.count) 条消息")
        }

    }

    func run(connection: SSHConnection) async {
        self.connection = connection
        ended = false; connecting = true; issue = ""; conflict = nil; lastControlAt = nil
        var lastRefreshError = ""
        var nextPeerCheck = Date.distantPast
        var attached: BindingProof?
        do {
            guard connection.remote === remote else { return }
            if let sid = UUID(uuidString:row.id) { WorkActivity.shared.observe(activityObserver,host:remote.hostID,session:sid) }
            // A lost create reply may already have created the UUID. Always ensure it on retry.
            let new = create
            create = false
            var creating = new
            var connected: BindingProof?
            while connected == nil {
                try Task.checkCancellation()
                guard connection.remote === remote else { throw CancellationError() }
                if connection.status != .connected { try await Task.sleep(for:.milliseconds(350)); continue }
                do { connected = try await remote.attach(row, create: creating); conflict = nil }
                catch let blocked as SessionConflict {
                    creating = false; conflict = blocked; connecting = false; snapshot = Snapshot()
                    repeat {
                        if working || connection.status != .connected || connection.background {
                            try await Task.sleep(for:.milliseconds(350)); continue
                        }
                        polling = true
                        let page: Page
                        do { page = try await nextPage() }
                        catch { polling = false; throw error }
                        polling = false
                        try Task.checkCancellation()
                        if apply(page) || rows.isEmpty { try await rebuildFromPoll() }
                        if page.more == true { continue }
                        try await Task.sleep(for: .milliseconds(blocked.externallyBusy ? 350 : 2000))
                        if blocked.externallyBusy, let fresh = try? await remote.inspectSession(row.id),
                           fresh.active || fresh.state == "absent" || (fresh.state == "unmapped" && fresh.instances.count == 1 && fresh.instances[0].status == "idle") { break }
                    } while !Task.isCancelled
                }
            }
            guard let binding = connected else { throw CancellationError() }
            attached = binding
            try Task.checkCancellation()
            proof = binding; connecting = false
            if let data = try? JSONEncoder().encode(row) {
                UserDefaults.standard.set(data, forKey: "active." + remote.hostID.uuidString)
            }
            while !Task.isCancelled {
                if connection.paused || connection.status != .connected || (connection.background && !observedWork && !WorkActivity.shared.needsObservation(activityObserver)) {
                    try await Task.sleep(for:.seconds(1)); continue
                }
                let cycle = ContinuousClock.now
                if !working && !polling {
                    polling = true
                    do {
                        try await remote.drain(row.id,binding)
                        let page = try await nextPage()
                        try Task.checkCancellation()
                        let changed = apply(page)
                        // Publish streaming text before waiting for the separate terminal snapshot.
                        let published = changed && page.more != true
                        if published { try await rebuildFromPoll() }
                        var state = try await remote.snapshot(row.id, binding)
                        if !state.exclusive, state.view.canControl == true, Date() >= nextPeerCheck {
                            nextPeerCheck = Date().addingTimeInterval(8)
                            if (try? await remote.control("detach-peers", row.id, binding, ["includeSnapshot":true])) != nil {
                                state = try await remote.snapshot(row.id, binding)
                            }
                        }
                        if !issue.isEmpty && issue == lastRefreshError { issue = "" }
                        lastRefreshError = ""
                        try Task.checkCancellation()
                        let phaseChanged = visualKey(snapshot) != visualKey(state)
                        lastControlAt = .now
                        if snapshot != state { snapshot = state }
                        if (changed && !published) || phaseChanged { try await rebuildFromPoll() }
                        considerCompletion()
                        if let sid = UUID(uuidString:row.id) {
                            let action = rows.last { $0.kind == "live-work" || $0.kind == "live-agents" }
                            let live = action?.kind == "live-work" ? action : nil
                            let tool = live?.activeToolName?.isEmpty == false
                            let agents = (action?.agentCount ?? 0) > 0 || (!terminalIdle && live?.activeToolName == "Agent")
                            let phase = WorkActivity.phase(state,liveWork:live != nil,tool:tool,agents:agents,thinking:live?.activeToolName == "thinking" || (!tool && live?.text.contains("思考") == true), shells:action?.shellOnly == true, terminalIdle:terminalIdle)
                            let detail = WorkActivity.detail(phase:phase,live:action,events:events,snapshot:state)
                            if phase != nil { observedWork = true }
                            await WorkActivity.shared.update(activityObserver,host:remote.hostID,session:sid,title:row.title,phase:phase,detail:detail,live:action,idle:terminalIdle,remote:remote,lastSend:lastUserSend,turn:action?.turnId ?? action?.id)
                        }
                        await checkFileReferences()
                        try Task.checkCancellation()
                        if state.writable && outbox.guides.isEmpty && outbox.pending == nil && !queue.isEmpty && !working { await deliverQueued(binding) }
                        polling = false
                        if page.more == true { continue }
                    } catch {
                        polling = false
                        try Task.checkCancellation()
                        let reason = error.localizedDescription
                        if SSHConnection.peerDetached(reason) { throw RemoteError("其他客户端已接管此会话，可重新接回") }
                        if SSHConnection.transportError(reason) { throw error }
                        lastRefreshError = reason; issue = reason; snapshot = Snapshot(); rebuild()
                    }
                }
                let interval = connection.background ? 6000 : (observedWork || !echoes.isEmpty ? 350 : 1050)
                try await Task.sleep(until:cycle.advanced(by:.milliseconds(interval)),clock:.continuous)
            }
        } catch {
            if !Task.isCancelled { issue = error.localizedDescription; ended = true }
        }
        if let attached {
            if proof?.token == attached.token { proof = nil }
            if !Task.isCancelled { await remote.detach(attached) }
        }
        connecting = false
    }

    private func visualKey(_ state: Snapshot) -> [String] {
        [state.view.phase ?? "", state.view.nativeInput ?? "", state.view.backgroundTasks ?? "",
         Parser.parse(state.promptLines,state.promptStyledLines)?.id ?? ""]
    }

    func toggleTurn(_ turn: String, _ open: Bool) {
        overrides[turn] = open
        rebuild(advance: false)
    }

    private func projection(for source: [Event]) -> TranscriptProjection {
        let phase = snapshot.view.phase ?? ""
        return TranscriptProjection(events:source,active:conflict?.externallyBusy == true || ["busy","approval"].contains(phase) || Parser.parse(snapshot.promptLines,snapshot.promptStyledLines) != nil,
            fold:fold,overrides:overrides,background:snapshot.view.backgroundTasks ?? "",busy:phase == "busy" || snapshot.view.nativeInput == "busy",
            cwd:row.cwd,idle:terminalIdle,pendingNew:!echoes.isEmpty,firstTurn:firstTurn)
    }

    private func rebuild(advance: Bool = true) {
        do { try publish(projection(for: events).rows(in:Conversation.context),advance:advance) }
        catch { issue = error.localizedDescription }
    }

    private func rebuildFromPoll() async throws {
        let revisionAtStart = refRevision
        let projected = try await liveProjector.rows(projection(for: events))
        try Task.checkCancellation()
        // A local action may already have rendered newer fold, queue or echo state.
        guard revisionAtStart == refRevision else { return }
        try publish(projected,advance:true)
    }

    private func publish(_ projected: [ConversationRow], advance: Bool) throws {
        var next = projected
        let live = next.last.flatMap { ["live-work","live-agents"].contains($0.kind) ? $0 : nil }
        if live != nil { next.removeLast() }
        for guide in outbox.guides where !guide.uncertain {
            let index = next.firstIndex { ($0.logOffset ?? -1) >= guide.offset } ?? next.endIndex
            let raw: [String:Any] = ["id":"guide-" + guide.id,"kind":"user","text":guide.text]
            next.insert(try localRow(Event(raw:raw)), at: index)
        }
        if !echoes.isEmpty {
            // Project echoes individually so command-like user text never starts a second turn.
            for echo in echoes { next.append(try localRow(echo)) }
        }
        if let live { next.append(live) }
        transcriptItems = TranscriptItem.items(for: next)
        rows = next
        refRevision += 1
        if advance { revision += 1 }
    }

    private func checkFileReferences() async {
        guard proof != nil, lastFileCheck != refRevision || Date() >= fileRetry else { return }
        lastFileCheck = refRevision
        let now = Date()
        fileRetry = now.addingTimeInterval(15)
        var batches: [String: [String: [String:Any]]] = [:]
        func enqueue(_ root: String, _ key: String, _ paths: [String]) {
            guard let path = paths.first, batches[root]?[key] == nil, (batches[root]?.count ?? 0) < 60 else { return }
            batches[root, default:[:]][key] = ["key":key,"paths":paths,"name":(path as NSString).lastPathComponent]
        }
        for row in rows.reversed() {
            for ref in row.references ?? [] {
                let key = ref.existenceKey(projectRoot)
                guard !existingFiles.contains(key), now.timeIntervalSince(checkedMissing[key] ?? .distantPast) >= 15 else { continue }
                enqueue(ref.root ?? projectRoot,key,[ref.path] + (ref.alternatives ?? []))
                if ref.root == nil {
                    for other in ref.siblingCandidates ?? [] { if let root = other.root { enqueue(root,key,[other.path]) } }
                }
            }
        }
        for (root, items) in batches {
            do {
                let (cmd, script) = try remote.fileRequest(["op":"exists-batch","root":try Remote.directory(root),"path":"","items":Array(items.values)])
                let raw = try await Remote.dict(remote.exec(cmd,script))
                guard let result = raw["exists"] as? [String:Bool], !Task.isCancelled else { continue }
                for (key, exists) in result {
                    if exists { existingFiles.insert(key) } else { checkedMissing[key] = now }
                }
            } catch { /* File links are retried after the next probe interval. */ }
        }
    }

    private func localRow(_ echo: Event) throws -> ConversationRow {
        var raw = echo.raw
        if let parsed = try Conversation.call("attachmentPresentation", [echo.text,row.cwd]).toDictionary() {
            raw["text"] = parsed["body"]; raw["attachments"] = parsed["files"]
        }
        return try JSONDecoder().decode(ConversationRow.self, from: Remote.json(raw))
    }

    @discardableResult private func rememberSent(_ text: String, cursor: Int) -> String? {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") else { return nil }
        lastUserSend = Date()
        let id = "sent-" + UUID().uuidString
        echoes.append(Self.sentEcho(id:id,text:text,cursor:cursor))
        rebuild()
        return id
    }

    static func sentEcho(id:String, text:String, cursor:Int) -> Event {
        let normalized = text.replacingOccurrences(of:"\r\n", with:"\n").replacingOccurrences(of:"\r", with:"\n")
        var raw: [String:Any] = ["id":id, "kind":"user", "text":normalized, "logOffset":cursor]
        if text.utf8.count > 64_000 {
            raw["historyDigest"] = SHA256.hash(data:Data(normalized.utf8)).map { String(format:"%02x",$0) }.joined()
        }
        return Event(raw:raw)
    }

    static func matchesEcho(_ echo:Event, receipt:Event) -> Bool {
        guard let cursor = receipt.raw["logOffset"] as? Int, cursor >= (echo.raw["logOffset"] as? Int ?? 0) else { return false }
        if let digest = receipt.raw["historyDigest"] as? String { return digest == echo.raw["historyDigest"] as? String }
        let text = receipt.raw["historyText"] as? String ?? receipt.text
        return text.replacingOccurrences(of:"\r\n",with:"\n").replacingOccurrences(of:"\r",with:"\n") == echo.text
    }

    private var nextAgentCheck = Date.distantPast
    private func nextPage() async throws -> Page {
        let checkAgents = !log.isEmpty && offset > 0 && Date() >= nextAgentCheck
        let refs = checkAgents
            ? (try Conversation.call("activeAgentRefs",[events.map(\.raw)]).toArray() as? [[String:String]] ?? []) : []
        let page = try await remote.page(row,identity:log,offset:offset,agents:refs)
        if checkAgents { nextAgentCheck = Date().addingTimeInterval(45) }
        return page
    }

    private var cacheNeedsReplace = false
    private func persist(_ changed: [Event], _ action: LocalStore.Change) {
        do {
            try LocalStore.shared.save(remote.hostID,row:row,log:log,offset:offset,before:before,events:cacheNeedsReplace ? events : changed,change:cacheNeedsReplace ? .replace : action)
            cacheNeedsReplace = false
        } catch { cacheNeedsReplace = true; AppLog.shared.write("ERROR","LocalStore",error.localizedDescription) }
    }

    private func unseenEvents(_ incoming: [Event]) -> [Event] {
        guard !incoming.isEmpty else { return [] }
        var known = Set(events.lazy.map(\.id))
        return incoming.filter { known.insert($0.id).inserted }
    }

    @discardableResult private func apply(_ page: Page) -> Bool {
        let reset = page.reset || log != page.identity
        if reset {
            events = []; echoes = []; nextAgentCheck = .distantPast
            if log != page.identity { overrides = [:]; existingFiles = []; checkedMissing = [:] }
            firstTurn = 0; before = 0
        }
        let oldBefore = before
        if let earlier = page.before { before = earlier }
        let added = unseenEvents(page.events)
        for event in added where event.raw["kind"] as? String == "user" {
            if let i = echoes.firstIndex(where: { Self.matchesEcho($0,receipt:event) }) { echoes.remove(at:i) }
        }
        let previous = outbox.guides
        if !previous.isEmpty, !added.isEmpty, let identity = proof?.identity {
            do {
                let items = try JSONSerialization.jsonObject(with: JSONEncoder().encode(previous))
                let result = try Conversation.call("reconcileGuides", [items,added.map(\.raw),page.identity,identity,row.id])
                if let array = result.toArray() {
                    let updated = try JSONDecoder().decode([Guide].self, from: JSONSerialization.data(withJSONObject: array))
                    if previous != updated { outbox.guides = updated }
                }
            } catch { issue = error.localizedDescription }
        }
        if added.contains(where: { $0.raw["kind"] as? String == "agent" }) { nextAgentCheck = .distantPast }
        events.append(contentsOf: added)
        let moved = offset != page.offset || before != oldBefore
        log = page.identity; offset = page.offset
        if reset || moved || !added.isEmpty || cacheNeedsReplace { persist(added, reset ? .replace : .append) }
        return reset || !added.isEmpty || previous != outbox.guides
    }

    private func deliverQueued(_ binding: BindingProof) async {
        // Claim before writing so an interruption can never send the same queued text twice.
        let cursor = offset
        let text = queue[0]
        outbox = Outbox(waiting: Array(queue.dropFirst()), pending: text)
        working = true
        defer { working = false }
        do {
            if try await remote.send(text, row.id, binding, queued: true) {
                outbox.pending = nil; snapshot = Snapshot(); rememberSent(text, cursor: cursor)
            } else {
                var box = outbox; box.waiting.insert(text, at: 0); box.pending = nil; outbox = box
            }
        }
        catch {
            issue = error.localizedDescription
        }
    }

    func act(_ body: @escaping @MainActor (BindingProof) async throws -> Void) {
        guard !working, let proof, connection?.remote === remote, connection?.status == .connected else { return }
        working = true; issue = ""
        Task {
            defer { working = false }
            do { try await body(proof) } catch { issue = error.localizedDescription }
        }
    }

    func earlier() async {
        guard !working else { return }
        if firstTurn > 0 {
            firstTurn = max(0, firstTurn - 6)
            rebuild(advance:false)
            return
        }
        guard before > 0, proof != nil || conflict != nil else { return }
        let token = proof?.token
        working = true
        defer { working = false }
        do {
            while self.polling { try await Task.sleep(for: .milliseconds(60)) }
            let original = Set(self.rows.map(\.id))
            for _ in 0..<3 {
                let start = self.before
                let page = try await self.remote.page(self.row, identity: self.log, offset: self.offset, before: start)
                guard self.proof?.token == token, (token != nil || self.conflict != nil), page.identity == self.log, !page.reset, page.offset == start, let next = page.before, next < start
                else { throw RemoteError("历史记录已变化，请重新接回") }
                let added = unseenEvents(page.events)
                // Folding or changing session ownership can occur while the history is projected.
                // Commit the new cursor with the matching rows only after the result is current.
                while true {
                    let version = refRevision
                    let combined = added + events
                    let projected = try await liveProjector.rows(projection(for: combined))
                    try Task.checkCancellation()
                    guard proof?.token == token, (token != nil || conflict != nil),
                          log == page.identity, before == start else { return }
                    guard version == refRevision else { continue }
                    try publish(projected, advance: false)
                    events = combined
                    before = next
                    persist(added, .prepend)
                    break
                }
                if next == 0 || self.rows.contains(where: { !original.contains($0.id) }) { break }
            }
        } catch { if !Task.isCancelled { issue = error.localizedDescription } }
    }

    var queuesInput: Bool {
        !queue.isEmpty || outbox.pending != nil || !outbox.guides.isEmpty || ["busy","approval"].contains(snapshot.view.phase ?? "") ||
            !(snapshot.view.openMenuField ?? "").isEmpty || Parser.parse(snapshot.promptLines,snapshot.promptStyledLines) != nil
    }

    func send() {
        let text = message, oldDraft = draft, oldFiles = attachments, cursor = offset
        act { proof in
            _ = try Remote.validatedMessage(text)
            if !self.queue.isEmpty || self.outbox.pending != nil || !self.outbox.guides.isEmpty {
                self.queue.append(text); self.draft = ""; self.attachments = []
                return
            }
            self.outbox.pending = text
            self.draft = ""; self.attachments = []
            let echo = self.rememberSent(text,cursor:cursor)
            do {
                while self.polling { try await Task.sleep(for:.milliseconds(40)) }
                guard self.proof?.token == proof.token, self.connection?.remote === self.remote else {
                    throw RemoteError("当前会话已更换")
                }
                let recent = self.lastControlAt.map { $0.duration(to:.now) < .milliseconds(2500) } == true
                self.lastControlAt = nil
                if try await self.remote.send(text,self.row.id,proof,recentIdle:recent ? self.snapshot : nil) {
                    self.snapshot = Snapshot()
                } else {
                    self.echoes.removeAll { $0.id == echo }; self.rebuild()
                    self.queue.append(text)
                }
                self.outbox.pending = nil
            } catch {
                self.echoes.removeAll { $0.id == echo }; self.rebuild()
                if !error.localizedDescription.contains("已粘贴"), self.draft.isEmpty && self.attachments.isEmpty {
                    self.draft = oldDraft; self.attachments = oldFiles; self.outbox.pending = nil
                }
                throw error
            }
        }
    }

    func exclusiveControl(_ proof: BindingProof) async throws -> Snapshot {
        var state = try await remote.snapshot(row.id, proof)
        if !state.exclusive && state.view.canControl == true {
            _ = try await remote.control("detach-peers", row.id, proof, ["includeSnapshot": true])
            state = try await remote.snapshot(row.id, proof)
        }
        guard state.exclusive else { throw RemoteError("请等待当前客户端释放输入权") }
        return state
    }

    func removeAttachment(_ path: String) {
        guard attachments.contains(path) else { return }
        attachments.removeAll { $0 == path }
        try? FileManager.default.removeItem(at:DraftThumbnail.location(host:remote.hostID,path:path))
        Task {
            do { try await remote.deleteDraftUpload(path,root:row.cwd) }
            catch { AppLog.shared.write("WARN","Attachment","远端临时附件清理失败 · " + error.localizedDescription) }
        }
    }

    func clearGuide(_ id:String) { outbox.guides.removeAll { $0.id == id && $0.uncertain }; rebuild() }

    func guide(_ index: Int) {
        guard queue.indices.contains(index) else { return }
        let batch = queue
        act { proof in
            while self.polling { try await Task.sleep(for:.milliseconds(40)) }
            for (i, text) in batch.enumerated() {
                guard self.proof?.token == proof.token, self.queue.first == text else { throw RemoteError("会话或队列已变化") }
                try await self.submitGuide(text, proof:proof, queueOnly:i + 1 < batch.count)
            }
        }
    }

    private func submitGuide(_ text: String, proof: BindingProof, queueOnly: Bool) async throws {
        var state = try await self.exclusiveControl(proof)
        if state.view.phase == "busy" && state.view.nativeInput != "busy" {
            try await Task.sleep(for:.milliseconds(350))
            state = try await self.exclusiveControl(proof)
        }
        if state.writable {
            guard self.outbox.pending == nil, self.queue.first == text else { throw RemoteError("队列已变化") }
            var box = self.outbox; box.waiting.removeFirst(); box.pending = text; self.outbox = box
            let cursor = self.offset
            if try await self.remote.send(text,self.row.id,proof,queued:true) {
                self.outbox.pending = nil; self.rememberSent(text,cursor:cursor); return
            }
            box = self.outbox; box.pending = nil; box.waiting.insert(text,at:0); self.outbox = box
            throw RemoteError("输入状态已变化，消息保留在队列中")
        }
        let guideText = try Remote.normalizedGuide(text)
        guard state.view.phase == "busy", state.view.nativeInput == "busy", Parser.parse(state.promptLines,state.promptStyledLines) == nil,
              state.view.generation?.isEmpty == false,
              (state.view.openMenuField ?? "").isEmpty, (state.view.pendingApprovalCount ?? 0) == 0, state.approvals.isEmpty
        else { throw RemoteError("当前状态只支持普通排队") }
        if self.log.isEmpty { self.apply(try await self.nextPage()) }
        guard self.queue.first == text else { throw RemoteError("队列已变化") }
        let hash = SHA256.hash(data: Data(guideText.utf8)).map { String(format: "%02x", $0) }.joined()
        var marked = Guide(id: UUID().uuidString, text: guideText, uncertain: false, guide: "writing", log: self.log,
                           offset: self.offset, process: proof.identity, digest: hash)
        var box = self.outbox
        box.waiting.removeFirst()
        box.guides.append(marked); self.outbox = box; self.rebuild()
        let submission = try? await self.remote.steer(guideText,sid:self.row.id,proof:proof,state:state,queueOnly:queueOnly)
        guard let slot = self.outbox.guides.firstIndex(where: { $0.id == marked.id }),
              self.outbox.guides[slot].guide != "accepted" else { return }
        if submission == "unavailable" {
            var restored = self.outbox
            restored.guides.remove(at:slot); restored.waiting.insert(text, at:0)
            self.outbox = restored; self.rebuild()
            throw RemoteError("远端未接受引导，消息仍在队列中")
        }
        if submission == "written" { self.lastUserSend = Date() }
        marked.guide = submission == "written" ? "written" : "uncertain"
        marked.uncertain = marked.guide == "uncertain"
        self.outbox.guides[slot] = marked
        self.rebuild()
        if marked.uncertain { throw RemoteError("远端回执待核对") }
    }

    func respond(_ request: Approval, _ action: String) {
        act { proof in
            let state = try await self.exclusiveControl(proof)
            guard state.approvals.contains(where: { $0.id == request.id }) else { throw RemoteError("审批请求已变化") }
            let data = try await self.remote.control("approval-respond", self.row.id, proof, ["requestId": request.id, "action": action])
            guard data["receipt"] as? String == action, data["id"] as? String == request.id else { throw RemoteError("审批回执不匹配，请核对远端") }
            self.snapshot.approvals.removeAll { $0.id == request.id }
        }
    }
}

struct ChatView: View {
    @StateObject private var chat: ChatState
    @EnvironmentObject private var connection: SSHConnection
    @State private var retry = 0
    @State private var selectedFile: FileReference?
    @State private var copiedReplyID: String?
    @State private var historyAnchor: String?
    @State private var files = false
    @State private var importing = false
    @State private var photosOpen = false
    @State private var photos: [PhotosPickerItem] = []
    @StateObject private var transfer = AttachmentTransfer()
    @State private var resumeField: String?
    @Binding private var settings: Bool
    @Binding private var attachmentAction: String?
    @State private var stop = false
    @State private var confirmConflict = false
    @AppStorage("chat.fold") private var preferredFold = true
    @State private var follow = true
    @State private var bottomVisible = true
    @FocusState private var focused: Bool

    init(remote: Remote, destination: OpenSession, settings: Binding<Bool>, attachmentAction: Binding<String?>) {
        _attachmentAction = attachmentAction
        _settings = settings
        _chat = StateObject(wrappedValue: ChatState(remote, destination))
    }

    var body: some View {
        ScrollViewReader { scroller in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if chat.hasEarlier { Button("载入更早的消息") { Task { await loadHistory() } }.disabled(chat.working) }
                    if connection.status != .connected { Text(connection.status.label).font(.callout).foregroundStyle(.secondary) }
                    if chat.connecting { ProgressView("正在接回会话…") }
                    if !chat.issue.isEmpty {
                        Label(chat.issue, systemImage: "exclamationmark.circle").font(.callout).textSelection(.enabled)
                        if chat.ended { Button("重新接回") { retry += 1 } }
                    }
                    if chat.proof != nil && chat.rows.isEmpty {
                        ContentUnavailableView("开始对话", systemImage: "bubble.left.and.text.bubble.right", description: Text(chat.row.cwd))
                    }
                    ForEach(chat.transcriptItems) { item in
                        let row = item.row
                        TranscriptRow(item: item, existingFiles: chat.existingFiles, root: chat.projectRoot, chat:chat, copied:copiedReplyID == row.id, copyReply:{
                            UIPasteboard.general.string = row.text
                            copiedReplyID = row.id
                        }, toggleTurn: chat.toggleTurn) { selectedFile = $0 }
                            .padding(.bottom, item.isLast ? 0 : -7)
                            .id(item.id)
                    }
                    ForEach(chat.snapshot.approvals) { item in
                        VStack(alignment: .leading, spacing: 8) {
                            let input = (try? JSONSerialization.jsonObject(with: Data(item.details.utf8))) ?? [:]
                            let card = try? Conversation.call("summarizeApprovalCard", [["tool":item.tool,"toolInput":input]]).toDictionary()
                            Label(card?["title"] as? String ?? item.tool, systemImage: "hand.raised").font(.headline)
                            if let summary = card?["summaryLines"] as? [String], !summary.isEmpty {
                                Text(summary.joined(separator: "\n")).font(.callout).textSelection(.enabled)
                            }
                            if let details = card?["detailLines"] as? [String], !details.isEmpty {
                                DisclosureGroup("查看参数") { SelectableCode(text:details.joined(separator:"\n")) }
                            }
                            HStack {
                                Button("拒绝", role: .destructive) { chat.respond(item, "deny") }
                                Button("允许一次") { chat.respond(item, "allow") }.buttonStyle(.borderedProminent)
                            }.buttonStyle(.bordered).disabled(chat.working || !(chat.snapshot.exclusive || chat.snapshot.view.canControl == true))
                        }.padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                    }
                    if let field = chat.snapshot.view.openMenuField, ["model","effort"].contains(field),
                       chat.snapshot.exclusive || chat.snapshot.view.canControl == true {
                        Button(field == "effort" ? "继续选择推理强度" : "继续选择模型") { resumeField = field; settings = true }
                    }
                    if (!chat.snapshot.promptLines.isEmpty || chat.snapshot.unparsedPrompt) && chat.snapshot.approvals.isEmpty {
                        PromptView(chat: chat)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                        .onAppear {
                            if #unavailable(iOS 18) { bottomVisible = true; follow = true }
                        }
                        .onDisappear {
                            if #unavailable(iOS 18) { bottomVisible = false; follow = false }
                        }
                }.padding()
            }
            .onAppear { if follow && !chat.rows.isEmpty { scroller.scrollTo("bottom", anchor: .bottom) } }
            .refreshable { await loadHistory() }
            .scrollDismissesKeyboard(.interactively)
            .modifier(HistoryScrollTracking(follow:$follow, bottomVisible:$bottomVisible))
            .onChange(of: chat.revision) { _, _ in
                if follow { scroller.scrollTo("bottom", anchor: .bottom) }
            }
            .onChange(of: historyAnchor) { _, anchor in
                if let anchor {
                    scroller.scrollTo(TranscriptItem.ID(row: anchor, firstBlock: 0), anchor: .top); historyAnchor = nil
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if !follow && !chat.rows.isEmpty {
                    Button("回到最新消息", systemImage: "arrow.down") { follow = true; scroller.scrollTo("bottom", anchor: .bottom) }
                        .labelStyle(.iconOnly).padding(10).background(.regularMaterial, in: Circle()).padding(8)
                }
            }
        }
        .safeAreaInset(edge:.bottom,spacing:0) { composer }
        .onChange(of:preferredFold) { _,value in if chat.fold != value { chat.fold = value } }
        .onChange(of:chat.proof?.token) { _,token in
            guard token != nil, let action = attachmentAction else { return }
            attachmentAction = nil
            if action == "photo" { photosOpen = true } else { importing = true }
        }

        .sheet(isPresented: $files) {
            NavigationStack {
                let base = (try? Remote.directory(chat.projectRoot)) ?? chat.projectRoot
                let preferred = base == Remote.workspace ? Remote.workspace + "/claude" : base
                WorkspaceBrowser(remote:chat.remote,root:preferred,fallbackToWorkspace:preferred == Remote.workspace + "/claude")
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { files = false } } }
            }
        }
        .sheet(item: $selectedFile) { ref in
            let root = (try? Conversation.call("projectFileRoot", [chat.row.cwd]).toString()) ?? chat.row.cwd
            let normalized = ref.path.hasPrefix("/") ? (try? Conversation.call("deliveryReference", [ref.path,chat.row.cwd,root]).toDictionary()) : nil
            let target = normalized.flatMap { $0 as? [String:Any] }.flatMap { try? JSONDecoder().decode(FileReference.self, from: Remote.json($0)) } ?? ref
            MessageFileView(ref: target, remote: chat.remote, root: root)
        }
        .sheet(isPresented:$settings,onDismiss:{ resumeField = nil }) { ControlsView(chat:chat,resumeField:resumeField) }
        .fileImporter(isPresented:$importing, allowedContentTypes:[.item], allowsMultipleSelection:true) { reply in
            guard case .success(let urls) = reply else { return }
            chat.act { _ in try await transfer.upload(urls,chat:chat) }
        }
        .photosPicker(isPresented:$photosOpen,selection:$photos,maxSelectionCount:100,matching:.images)
        .onChange(of:photos) { _,items in
            guard !items.isEmpty else { return }
            chat.act { _ in
                var urls:[URL] = []
                defer { photos = []; for url in urls { try? FileManager.default.removeItem(at:url.deletingLastPathComponent()) } }
                for item in items {
                    guard let image = try await item.loadTransferable(type:PickedPhoto.self) else { throw RemoteError("无法读取选中的照片") }
                    urls.append(image.url)
                }
                try await transfer.upload(urls,chat:chat)
            }
        }
        .confirmationDialog("确认处理远端进程并接回？", isPresented: $confirmConflict, titleVisibility: .visible) {
            if let conflict = chat.conflict {
                Button("确认处理并接回", role: .destructive) {
                    Task {
                        chat.working = true
                        defer { chat.working = false }
                        do {
                            let fresh = try await chat.remote.inspectSession(chat.row.id)
                            if let cmd = try chat.remote.resolutionCommand(conflict, fresh: fresh, sid: chat.row.id) { _ = try await chat.remote.exec(cmd) }
                            retry += 1
                        } catch { chat.issue = error.localizedDescription }
                    }
                }
            }
        } message: {
            if let conflict = chat.conflict {
                Text("将结束的 PID " + conflict.terminate.map(String.init).joined(separator: "、"))
            }
        }
        .alert("中断当前回合？", isPresented: $stop) {
            Button("中断", role: .destructive) { chat.act { _ = try await chat.remote.control("interrupt", chat.row.id, $0) } }
            Button("取消", role: .cancel) {}
        }
        .task(id:copiedReplyID) {
            guard copiedReplyID != nil else { return }
            do { try await Task.sleep(for:.milliseconds(1600)) } catch { return }
            copiedReplyID = nil
        }
        .task(id:"\(retry)-\(connection.remote?.owner ?? "")") {
            var attempt = 0
            while !Task.isCancelled && connection.remote === chat.remote {
                await chat.run(connection:connection)
                guard !Task.isCancelled, chat.ended, SSHConnection.transportError(chat.issue),
                      connection.remote === chat.remote else { return }
                if (try? await SSH.shared.run("keepalive",[chat.remote.owner])) != "online" {
                    connection.transportLost(chat.remote); return
                }
                // Only the PTY ended. Rebind the same SID without replacing a healthy socket.
                let delay = SSHConnection.delays[min(attempt,SSHConnection.delays.count-1)]
                attempt = min(attempt+1,SSHConnection.delays.count)
                do { try await Task.sleep(for:.seconds(delay)) } catch { return }
            }
        }
    }

    private func loadHistory() async {
        guard chat.hasEarlier, !chat.working else { return }
        let boundary = chat.before, localStart = chat.firstTurn
        let anchor = chat.rows.first?.id
        follow = false
        await chat.earlier()
        if !Task.isCancelled && (chat.before < boundary || chat.firstTurn < localStart) { historyAnchor = anchor }
    }

    private var queueItems: some View {
        VStack(alignment:.leading,spacing:4) {
            ForEach(Array(chat.queue.enumerated()),id:\.offset) { index,text in
                HStack(spacing:8) {
                    Image(systemName:"clock").font(.caption).foregroundStyle(.secondary).accessibilityLabel("待发送")
                    VStack(alignment:.leading) {
                        QueuedAttachmentBody(text:text,chat:chat) { selectedFile = $0 }
                    }.frame(maxWidth:.infinity,alignment:.leading)
                    Button {
                        guard chat.queue.indices.contains(index), chat.queue[index] == text else { return }
                        chat.guide(index)
                    } label: { Image(systemName:"paperplane").frame(width:44,height:44) }
                    .accessibilityLabel("立即插话发送").disabled(chat.working || chat.proof == nil)
                    Button {
                        guard chat.queue.indices.contains(index), chat.queue[index] == text else { return }
                        let removed = chat.queue.remove(at:index)
                        chat.draft += (chat.draft.isEmpty ? "" : "\n") + removed
                    } label: { Image(systemName:"arrow.uturn.backward").frame(width:44,height:44) }
                    .accessibilityLabel("撤回到草稿")
                }.padding(.horizontal,8).background(.quaternary,in:RoundedRectangle(cornerRadius:10))
            }
        }.disabled(chat.working)
    }

    @ViewBuilder private var composer: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let conflict = chat.conflict {
                DisclosureGroup(conflict.externallyBusy ? "其他终端正在工作 · 同步会话中" : "会话进程需要核对") {
                    Text(conflict.reason).font(.footnote)
                    ForEach(conflict.report.instances) { instance in
                        Text("PID \(instance.pid) · " + (instance.status ?? "未知状态")).font(.caption.monospaced())
                    }
                    HStack {
                        Button("重新检测并接回") { retry += 1 }
                        if !conflict.externallyBusy && !conflict.terminate.isEmpty && conflict.report.unidentified?.isEmpty != false {
                            Button("处理进程…", role: .destructive) { confirmConflict = true }
                        }
                    }.disabled(chat.working)
                }.font(.callout)
            } else if !chat.snapshot.exclusive && (chat.snapshot.view.attachedClients ?? 0) > 1 {
                Label(chat.snapshot.view.canControl == true ? "另一台设备已静默，可以接管" : "另一台设备正在输入", systemImage: "desktopcomputer").font(.caption)
            }
            if let pending = chat.outbox.pending, !chat.working {
                Text("待核对的发送 · " + pending).font(.callout).lineLimit(2)
                HStack {
                    Button("已在远端收到") { chat.outbox.pending = nil }
                    Button("移回草稿") {
                        chat.draft = chat.draft.isEmpty ? pending : pending + "\n" + chat.draft
                        chat.outbox.pending = nil
                    }
                }.font(.callout)
            }
            if let phase = chat.snapshot.view.phase, phase != "idle" {
                let label = ["idle":"就绪","busy":"Claude 正在工作","approval":"等待审批","menu":"等待选择","draft":"远端有草稿"][phase] ?? "正在同步"
                Text([label, chat.snapshot.view.model, chat.snapshot.view.effort].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary)
            }
            ForEach(chat.outbox.guides.filter(\.uncertain), id: \.id) { guide in
                HStack {
                    Text("待核对").foregroundStyle(.orange)
                    Text(verbatim: guide.text).lineLimit(2).frame(maxWidth:.infinity,alignment:.leading)
                    Button("已核对") { chat.clearGuide(guide.id) }.disabled(chat.working)
                }.font(.callout)
            }
            if chat.queue.count == 1 {
                queueItems
            } else if chat.queue.count > 1 {
                ScrollView { queueItems }.frame(height:min(CGFloat(chat.queue.count) * 60,152))
            }
            if !transfer.filename.isEmpty {
                HStack {
                    ProgressView()
                    Text(transfer.filename+" · "+ByteCountFormatter.string(fromByteCount:transfer.bytes,countStyle:.file)).lineLimit(1)
                    Spacer(); Button("取消上传") { transfer.cancel() }
                }.font(.caption)
            }
            if !chat.attachments.isEmpty {
                ScrollView(.horizontal) {
                    HStack {
                        ForEach(chat.attachments, id: \.self) { path in
                            Menu {
                                Button("预览") { selectedFile = FileReference(path:path) }
                                Button("移除",role:.destructive) { chat.removeAttachment(path) }
                            } label: { AttachmentLabel(path:path,chat:chat,title:nil) }

                        }
                    }
                }.font(.footnote)
            }
            HStack(alignment: .bottom) {
                Menu {
                    if !chat.snapshot.exclusive && chat.snapshot.view.canControl == true {
                        Button("接管空闲客户端", systemImage: "arrow.left.arrow.right") {
                            chat.act { _ = try await chat.remote.control("detach-peers", chat.row.id, $0, ["includeSnapshot":true]) }
                        }
                    }
                    Button {
                        chat.fold.toggle()
                    } label: {
                        Label("自动折叠工作过程", systemImage: chat.fold ? "checkmark.square" : "square")
                    }
                    .accessibilityValue(chat.fold ? "已开启" : "已关闭")
                    .accessibilityAddTraits(chat.fold ? .isSelected : [])
                    Button("会话设置", systemImage: "slider.horizontal.3") { settings = true }
                    Button("从照片添加",systemImage:"photo") { photosOpen = true }.disabled(chat.proof == nil || chat.working)
                    Button("上传附件", systemImage: "paperclip") { importing = true }.disabled(chat.proof == nil)
                    Button("工作区文件", systemImage: "folder") { files = true }
                    if chat.snapshot.view.phase == "busy" { Button("中断回合", systemImage: "stop.circle", role: .destructive) { stop = true } }
                } label: { ComposerPlus() }.accessibilityLabel("会话操作")
                HStack(spacing:2) {
                    TextField("给 Claude 发消息", text: $chat.draft, axis: .vertical).lineLimit(1...4).focused($focused)
                        .padding(.leading,14).padding(.vertical,9)
                    let empty = chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && chat.attachments.isEmpty
                    let interrupt = empty && chat.snapshot.view.phase == "busy"
                    let queued = chat.queuesInput
                    Button {
                        if interrupt { stop = true }
                        else { focused = false; follow = true; chat.send() }
                    } label: {
                        Image(systemName: interrupt ? "stop.circle.fill" : queued ? "text.badge.plus" : "arrow.up.circle.fill").font(.title).frame(width: 44, height: 44)
                    }.accessibilityLabel(interrupt ? "中断回合" : queued ? "排队发送" : "发送")
                        .disabled(connection.remote !== chat.remote || connection.status != .connected || chat.working || chat.proof == nil || (!interrupt && (empty || (!queued && !chat.snapshot.writable))))
                }.background(Color(uiColor:.secondarySystemBackground),in:RoundedRectangle(cornerRadius:23))
            }.buttonStyle(.plain)
        }.padding(.horizontal,12).padding(.vertical,6).background(Color(uiColor:.systemBackground))
    }
}



private struct HistoryScrollTracking: ViewModifier {
    @Binding var follow: Bool
    @Binding var bottomVisible: Bool
    @State private var readingGesture = false

    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content
                .onScrollPhaseChange { _, phase, context in
                    switch phase {
                    case .tracking, .interacting:
                        readingGesture = true
                        follow = false
                    case .idle where readingGesture:
                        readingGesture = false
                        follow = context.geometry.contentSize.height - context.geometry.visibleRect.maxY <= 12
                    default: break
                    }
                }
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    geometry.contentSize.height - geometry.visibleRect.maxY <= 12
                } action: { _, nearBottom in
                    if nearBottom && !readingGesture { follow = true }
                }
        } else {
            content.simultaneousGesture(DragGesture(minimumDistance:3)
                .onChanged { value in
                    if value.translation.height > abs(value.translation.width) { follow = false }
                }
                .onEnded { value in
                    if value.translation.height < 0 && bottomVisible { follow = true }
                })
        }
    }
}
