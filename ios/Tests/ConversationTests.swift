import XCTest
@testable import ClaudeRemote

@MainActor final class ConversationTests: XCTestCase {
    private let cwd = "/workspace/claude"
    func testRecentTurnsKeepRepeatedMessagesAndExpandFromCache() throws {
        let events = (0..<8).flatMap { i in
            [Event(raw:["id":"u\(i)","kind":"user","text":"继续","logOffset":i]),
             Event(raw:["id":"a\(i)","kind":"assistant","text":"收到"]),
             Event(raw:["id":"e\(i)","kind":"end","text":""])]
        }
        let start = try Conversation.call("initialTurnIndex",[events.map(\.raw)]).toInt32()
        XCTAssertEqual(start,2)
        var projection = TranscriptProjection(events:events,active:false,fold:true,overrides:[:],background:"",
                                            busy:false,cwd:cwd,idle:false,pendingNew:false,firstTurn:Int(start))
        XCTAssertEqual(try projection.rows(in:Conversation.context).filter { $0.kind == "user" }.map(\.id),
                       (2..<8).map { "u\($0)" })
        projection.firstTurn = 0
        XCTAssertEqual(try projection.rows(in:Conversation.context).filter { $0.kind == "user" }.count,8)
    }

    func testReviewActionsAndWrappedFooter() throws {
        for actions in [["❯ 1. Submit answers","  2. Cancel"], ["❯ Submit answers"], []] {
            let lines = ["Review your answers","  • 格式 → PDF",""] + actions + ["Enter to","submit · Esc to cancel"]
            let prompt = try XCTUnwrap(Parser.parse(lines))
            XCTAssertTrue(prompt.reviewing)
            XCTAssertTrue(prompt.choices.isEmpty)
            XCTAssertEqual(prompt.display.summaryLines,["• 格式 → PDF"])
            let input = try XCTUnwrap(Parser.value(lines))
            let keys = try Conversation.call("buildPromptKeystrokes",[input,["type":"submit"]]).toArray() as? [[String:Any]]
            XCTAssertEqual(keys?.compactMap { $0["data"] as? String },["\r"])
        }
        XCTAssertNil(Parser.parse(["Review your answers","❯ 1. Cancel","Enter to select · Esc to cancel"]))
    }

    func testLongPasteAndNewTranscriptReceipt() throws {
        let echo = ChatState.sentEcho(id:"local",text:String(repeating:"日",count:64_001)+"\r\n报告",cursor:20)
        let hash = try XCTUnwrap(echo.raw["historyDigest"] as? String)
        let receipt:[String:Any] = ["history":"user_message","logOffset":21,"historyDigest":hash,"text":"摘要"]
        XCTAssertTrue(ChatState.matchesEcho(echo, receipt:Event(raw:receipt)))
        XCTAssertFalse(ChatState.matchesEcho(echo,receipt:Event(raw:["logOffset":19,"historyDigest":hash])))
        XCTAssertFalse(ChatState.matchesEcho(echo,receipt:Event(raw:["logOffset":21,"historyDigest":"wrong","text":echo.text])))
        let item:[String:Any] = ["id":"g","guide":"uncertain","log":"absent:first","process":"pane","offset":0,"digest":hash]
        let pending = try Conversation.call("reconcileGuides",[[item],[receipt],"log","pane","first"]).toArray()
        XCTAssertEqual(pending?.count,0)
    }

    func testMonitorStaysInWorkAndEnglishProseStaysVisible() throws {
        let old = ["kind":"user","text":"<task-notification><event>ok</event></task-notification>"]
        XCTAssertTrue(try Conversation.call("needsTranscriptRefresh",[[old]]).toBool())
        XCTAssertFalse(try Conversation.call("needsTranscriptRefresh",[[old.merging(["history":"user_message"]){$1}]]).toBool())
        let events = [Event(raw:["id":"u","kind":"user","text":"开始"]),
                      Event(raw:["id":"a","kind":"assistant","text":"Decompose monthly unit totals"]),
                      Event(raw:["id":"m","kind":"monitor","description":"构建进度","text":"完成 20 项"])]
        let live = try Conversation.rows(events,active:true,fold:true,overrides:[:],background:"2 个后台子 Agent 运行中",busy:true,cwd:cwd)
        XCTAssertEqual(live[1].text, events[1].text)
        XCTAssertEqual(live.last?.agentCount,2)
        XCTAssertEqual(live.last?.liveSteps?.last?.text,"完成 20 项")
        let done = events + [Event(raw:["id":"e","kind":"end","text":""])]
        let folded = try Conversation.rows(done,active:false,fold:true,overrides:[:],background:"",busy:false,cwd:cwd)
        XCTAssertEqual(folded.map(\.kind),["user","process","assistant"])
        let opened = try Conversation.rows(done,active:false,fold:false,overrides:[:],background:"",busy:false,cwd:cwd)
        XCTAssertEqual(opened.first(where: { $0.kind == "monitor" })?.summary,"构建进度")
    }

    func testBoxDiagramUsesNativeCells() throws {
        let diagram = "┌─────┐\n│ 说明 │\n├──┬──┤\n│甲│乙│\n├──┴──┤\n│项目 | 数量│\n│合计 | 2│\n└─────┘"
        for source in [diagram,"~~~text\n"+diagram+"\n~~~"] {
            let rows = try Conversation.rows([Event(raw:["id":"a","kind":"assistant","text":source])],
                active:false,fold:true,overrides:[:],background:"",busy:false,cwd:cwd)
            let blocks = try XCTUnwrap(rows.last?.blocks)
            XCTAssertEqual(blocks.map(\.kind),["table","table","table"])
            XCTAssertEqual(blocks.last?.cells.last?.last?.first?.text,"2")
        }
    }

    private func fixture() throws -> [Event] {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "conversation", withExtension: "json"))
        let records = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [[String:Any]])
        return try Page(["identity":"test","offset":100,"reset":true,"events":records]).events
    }

    func testCompletedTurnAndExpandedTool() throws {
        let events = try fixture()
        let rows = try Conversation.rows(events, active: false, fold: true, overrides: [:], background: "", busy: false, cwd: cwd)
        XCTAssertEqual(rows.map(\.kind), ["user","process","assistant"])
        let final = try XCTUnwrap(rows.last)
        XCTAssertTrue(final.footer?.contains("360 tokens") == true)
        XCTAssertNotNil(final.footer?.range(of:#"\d{2}:\d{2} · 消耗 360 tokens$"#,options:.regularExpression))
        XCTAssertEqual(final.blocks?.map(\.kind), ["heading","paragraph","table","code","paragraph"])
        XCTAssertEqual(final.blocks?[2].align, ["left","right"])
        XCTAssertEqual(final.files?.first?.path, "report.csv")
        let expanded = try Conversation.rows(events, active: false, fold: true, overrides: ["u":true], background: "", busy: false, cwd: cwd)
        let step = try XCTUnwrap(expanded.first { $0.id == "edit" })
        XCTAssertEqual(step.badge, "编辑")
        XCTAssertEqual(step.resultText, "已更新 report.md")
        XCTAssertEqual(step.patch, "-total = 2\n+total = 3")
        XCTAssertTrue(step.inProcess == true)
        XCTAssertFalse(expanded.contains { $0.kind == "result" })
    }

    func testLongReplyScrollItemsPreserveContentAndIdentityAfterPrepending() throws {
        let body = (1...50).map { "### 小节 \($0)\n\n内容 \($0)" }.joined(separator: "\n\n")
        let events = [Event(raw: ["id":"u", "kind":"user", "text":"整理记录"]),
                      Event(raw: ["id":"a", "kind":"assistant", "text":body])]
        func items(_ events: [Event]) throws -> [TranscriptItem] {
            let rows = try Conversation.rows(events, active:false, fold:true, overrides:[:], background:"", busy:false, cwd:cwd)
            return TranscriptItem.items(for:rows).filter { $0.row.id == "a" }
        }
        let parts = try items(events)
        let first = try XCTUnwrap(parts.first)
        XCTAssertGreaterThan(parts.count, 1)
        XCTAssertEqual(parts.flatMap { $0.blocks }, Array(0..<(first.row.blocks?.count ?? 0)))
        XCTAssertEqual(parts.filter(\.showsAuthor).map(\.id), [first.id])
        XCTAssertEqual(parts.filter(\.isLast).count, 1)
        XCTAssertEqual(parts.last?.row.text, body)
        let older = [Event(raw: ["id":"older", "kind":"user", "text":"前一轮"])]
        XCTAssertEqual(try items(older + events).map(\.id), parts.map(\.id))
    }

    func testLiveAgentAndBusyAcrossEndMarker() throws {
        let events = try fixture()
        let rows = try Conversation.rows(Array(events.prefix(5)), active: true, fold: true, overrides: [:], background: "", busy: true, cwd: cwd)
        let live = try XCTUnwrap(rows.last)
        XCTAssertEqual(live.kind, "live-work")
        XCTAssertTrue(live.agentLabel?.contains("校验报告") == true)
        XCTAssertEqual(live.liveSteps?.last?.running, true)
        XCTAssertEqual(live.cmdStartedAt, 1796461204000)
        let busy = try Conversation.rows(events, active: true, fold: true, overrides: [:], background: "", busy: true, cwd: cwd)
        XCTAssertEqual(busy.last?.kind, "live-work")
        XCTAssertFalse(busy.contains { $0.footer != nil })
    }

    func testWrittenGuideRequiresMatchingLogProcessAndReceipt() throws {
        let item: [String:Any] = ["id":"ios","text":"继续核对","guide":"written","log":"a","offset":40,"process":"p","digest":"abc"]
        var receipt: [String:Any] = ["id":"r","text":"继续核对","history":"native_queued","logOffset":41,"nativeQueue":["commandId":"123"]]
        func reconcile(_ items: [[String:Any]], _ event: [String:Any], _ log: String, _ process: String) throws -> [[String:Any]] {
            try XCTUnwrap(Conversation.call("reconcileGuides",[items,[event],log,process]).toArray() as? [[String:Any]])
        }
        XCTAssertEqual(try reconcile([item],receipt,"b","p").first?["guide"] as? String, "written")
        XCTAssertEqual(try reconcile([item],receipt,"a","other").first?["guide"] as? String, "written")
        let accepted = try reconcile([item],receipt,"a","p")
        XCTAssertEqual(accepted.first?["guide"] as? String, "accepted")
        receipt["history"] = "queued_command"
        receipt["nativeQueue"] = ["commandId":"999"]
        XCTAssertEqual(try reconcile(accepted,receipt,"a","p").count, 1)
        receipt["nativeQueue"] = ["commandId":"123"]
        XCTAssertTrue(try reconcile(accepted,receipt,"a","p").isEmpty)
    }

    func testCachedTranscriptRendersBeforeConnecting() throws {
        let host = UUID()
        let row = SessionRow(id: UUID().uuidString, summary: "缓存会话", cwd: cwd)
        let file = URL.cachesDirectory.appending(path: "transcript-chat.\(host).\(row.id).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let records = try fixture().map(\.raw)
        let data = try Remote.json(["identity":"existing-log","reset":true,"before":3,"offset":80,"events":records])
        try data.write(to: file)
        let remote = Remote(owner: UUID().uuidString, hostID: host)
        let state = ChatState(remote, OpenSession(row: row, remote: remote, create: false))
        XCTAssertNil(state.proof)
        XCTAssertEqual(state.before, 0)
        let migrated = try XCTUnwrap(LocalStore.shared.load(host,row.id))
        XCTAssertEqual(migrated.identity, "")
        XCTAssertEqual(migrated.offset, 0)
        XCTAssertEqual(migrated.events.count, records.count)
        XCTAssertEqual(state.rows.last?.kind, "assistant")
        state.toggleTurn("u", true)
        XCTAssertEqual(state.rows.first(where: { $0.kind == "start" })?.resultText, "已更新 report.md")
    }

    func testConflictPlanRetainsMappedInstanceAndRejectsReusedPID() throws {
        let remote = Remote(owner: UUID().uuidString, hostID: UUID())
        let sid = UUID().uuidString.lowercased()
        func report(_ start: String) throws -> SessionReport {
            let instances: [[String:Any]] = [
                ["pid":101,"start":"111","status":"idle","updatedAt":200,"target":["pane":"%1"]],
                ["pid":102,"start":start,"status":"idle","updatedAt":100]]
            return try JSONDecoder().decode(SessionReport.self, from: Remote.json(["state":"conflict","instances":instances]))
        }
        let fresh = try report("112")
        let shown = try remote.conflict(fresh)
        XCTAssertEqual(shown.keep, 101)
        XCTAssertEqual(shown.terminate, [102])
        XCTAssertTrue(try XCTUnwrap(remote.resolutionCommand(shown, fresh: fresh, sid: sid)).contains("resolve"))
        XCTAssertThrowsError(try remote.resolutionCommand(shown, fresh: report("999"), sid: sid))
    }

    func testCommandReceiptAndAttachment() throws {
        let inputs = ["<local-command-caveat>internal</local-command-caveat>", "<command-name>/compact</command-name>",
                      "<local-command-stdout>Compacted</local-command-stdout>", "检查附件 \"/workspace/claude/.tmp/报告 A.pdf\""]
        let records = inputs.enumerated().map { Event(raw: ["kind":"user","id":String($0.offset),"text":$0.element]) }
        let rows = try Conversation.rows(records, active: false, fold: true, overrides: [:], background: "", busy: false, cwd: cwd)
        XCTAssertEqual(rows.map(\.kind), ["command-divider","user"])
        XCTAssertEqual(rows.first?.text, "已压缩上下文")
        XCTAssertEqual(rows.last?.text, "检查附件")
        XCTAssertEqual(rows.last?.attachments?.first?.label, "报告 A.pdf")
    }
}
