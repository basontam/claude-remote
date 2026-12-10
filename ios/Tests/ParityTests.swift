import XCTest
import SQLite3
@testable import ClaudeRemote

@MainActor final class ParityTests: XCTestCase {
    func testDatabaseOrderIsolationRollbackAndCompaction() throws {
        let dir = URL.temporaryDirectory.appending(path:UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:dir) }
        let location = dir.appending(path:"cache.db"), db = LocalStore(location:location)
        let host = UUID(), other = UUID(), row = SessionRow(id:UUID().uuidString,summary:"历史",cwd:"/workspace/claude")
        func event(_ id: String, _ kind: String, _ text: String) -> Event { .init(raw:["id":id,"kind":kind,"text":text]) }
        try db.save(host,row:row,log:"one",offset:20,before:10,events:[event("m","thinking",String(repeating:"x",count:500))],change:.replace)
        try db.save(host,row:row,log:"one",offset:30,before:10,events:[event("b","assistant","完成")],change:.append)
        try db.save(host,row:row,log:"one",offset:30,before:0,events:[event("a","user","检查")],change:.prepend)
        XCTAssertThrowsError(try db.save(host,row:row,log:"rotated",offset:42,before:40,events:[event("z","notice","旧页")],change:.append))
        let restored = try XCTUnwrap(LocalStore(location:location).load(host,row.id))
        XCTAssertEqual(restored.events.map(\.id),["a","m","b"])
        XCTAssertEqual(restored.events[1].text.count,361)
        XCTAssertEqual(restored.offset,30)
        XCTAssertEqual(restored.before,0)
        XCTAssertNil(try db.load(other,row.id))
        try db.save(host,row:row,log:"two",offset:1,before:0,events:[event("c","user","新日志")],change:.replace)
        XCTAssertEqual(try db.stats().1,1)
        XCTAssertEqual(try db.load(host,row.id)?.identity,"two")
    }

    func testCacheUpgradePreservesOfflineHistoryUntilRemoteReplacesIt() throws {
        let dir = URL.temporaryDirectory.appending(path:UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:dir) }
        let url = dir.appending(path:"cache.db")
        let host = UUID(), row = SessionRow(id:UUID().uuidString,summary:"旧历史",cwd:"/workspace/claude")
        try LocalStore(location:url).save(host,row:row,log:"old",offset:100,before:50,
            events:[Event(raw:["id":"a","kind":"assistant","text":"可离线查看"])],change:.replace)
        var handle: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path,&handle),SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(handle,"PRAGMA user_version=0",nil,nil,nil),SQLITE_OK)
        sqlite3_close(handle)
        let migrated = try XCTUnwrap(LocalStore(location:url).load(host,row.id))
        XCTAssertEqual(migrated.events.first?.text,"可离线查看")
        XCTAssertEqual(migrated.identity,"")
        XCTAssertEqual(migrated.offset,0)
        XCTAssertEqual(migrated.before,0)
    }

    func testLogRetentionPersistenceAndRedaction() throws {
        let dir = URL.temporaryDirectory.appending(path:UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:dir) }
        let logger = AppLog(folder:dir)
        for i in 0..<405 { logger.write("INFO","Test",String(i)) }
        logger.write("WARN","Test","token=fixture-delete\nfailed")
        XCTAssertEqual(logger.lines("ALL").count,400)
        XCTAssertFalse(logger.lines("WARN")[0].contains("fixture-delete"))
        XCTAssertEqual(AppLog(folder:dir).lines("WARN"),logger.lines("WARN"))
        try logger.clear()
        XCTAssertTrue(AppLog(folder:dir).lines("ALL").isEmpty)
    }

    func testAutomaticAndManualCompactionAndEffortReceipts() throws {
        func item(_ id: String,_ text: String,_ compact: Bool = false) -> Event {
            .init(raw:["id":id,"kind":"user","text":text,"compactSummary":compact])
        }
        let records = [item("auto","Summary: 自动压缩前的工作",true),item("cmd","<command-name>/compact</command-name>"),
                       item("out","<local-command-stdout>Compacted</local-command-stdout>"),item("summary","Summary: 手动摘要",true),
                       item("effort","<command-name>/effort</command-name>"),item("level","<local-command-stdout>Set effort level to high (this session only)</local-command-stdout>")]
        let rows = try Conversation.rows(records,active:false,fold:true,overrides:[:],background:"",busy:false,cwd:"/workspace/claude")
        XCTAssertEqual(rows.map(\.kind),["command-divider","command-divider","command-divider"])
        XCTAssertEqual(rows[0].text,"已自动压缩上下文")
        XCTAssertTrue(rows[0].detail?.contains("自动压缩前的工作") == true)
        XCTAssertTrue(rows[1].detail?.contains("手动摘要") == true)
        XCTAssertTrue(rows[2].text.contains("high") || rows[2].text.contains("高"))
    }

    func testQuotaUsesLatestValidSource() throws {
        let remote = Remote(owner:UUID().uuidString,hostID:UUID())
        let sample: [String:Any] = ["sid":"mine","sample_ts":100,"ctx":["used_pct":40],"limits":["five_hour":["used_pct":99]]]
        let lifecycle: [String:Any] = ["sampled_ts":200,"source":"服务器快照","limits":["five_hour":["used_pct":15,"resets_at":Date().timeIntervalSince1970 + 3600]]]
        let state = try remote.usage(["sample":sample,"lifecycleQuota":lifecycle],sid:"mine")
        XCTAssertEqual(state.meters.map(\.value),[40,15])
        XCTAssertFalse(state.meters.last?.resetText?.isEmpty ?? true)
        let next = try remote.usage(["sample":sample],sid:"another")
        XCTAssertEqual(next.meters.map(\.value),[15])
    }
}

extension ParityTests {
    func testSingleChoiceFreeTextTabsAndConfirmation() throws {
        let rule = "────────────────────────────────"
        let help = " Enter to select · ↑/↓ to navigate · Esc to cancel"
        let lines = [rule," ← ☐ Auth  ☐ Storage  ✔ Submit →"," Which authentication method should we use?",
                     " ❯ 1. JWT (Recommended)","      Stateless tokens","   2. Session cookies","   3. Type something.","",help]
        let q = try XCTUnwrap(Parser.parse(lines))
        XCTAssertEqual(q.recommended,[0])
        XCTAssertEqual(q.tabs?.map(\.label),["Auth","Storage","Submit"])
        XCTAssertTrue(q.options[2].freeText)
        XCTAssertEqual(q.options[0].description,"Stateless tokens")
        let value = try XCTUnwrap(Parser.value(lines))
        func keys(_ action: String,_ index: Int = 0,_ text: String = "") throws -> [String] {
            let steps = try Conversation.call("buildPromptKeystrokes",[value,["type":action,"index":index,"text":text] as [String:Any]])
            return (steps.toArray() as? [[String:Any]])?.compactMap { $0["data"] as? String } ?? []
        }
        XCTAssertEqual(try keys("select",1),["\u{1b}[B","\r"])
        XCTAssertEqual(try keys("text",2,"first\nsecond"),["\u{1b}[B","\u{1b}[B","first second","\r"])
        XCTAssertEqual(try keys("nextTab"),["\u{1b}[C"])
        XCTAssertEqual(try keys("prevTab"),["\u{1b}[D"])
        XCTAssertEqual(try keys("cancel"),["\u{1b}"])
        let confirmation = try XCTUnwrap(Parser.parse([rule," Do you want to proceed?"," ❯ 1. Yes","   2. No","",help]))
        XCTAssertEqual(confirmation.pair?.yes,0)
        XCTAssertEqual(confirmation.pair?.no,1)
    }
}
