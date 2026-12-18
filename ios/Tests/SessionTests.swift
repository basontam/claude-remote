import XCTest
import QuickLook
import CoreGraphics
import Security
@testable import ClaudeRemote

final class SessionTests: XCTestCase {
    func testWorkspaceBoundaryAndShellQuoting() throws {
        XCTAssertEqual(try Remote.directory("/workspace/claude/"), Remote.workspace + "/claude")
        XCTAssertThrowsError(try Remote.directory("/workspace-other"))
        XCTAssertThrowsError(try Remote.directory("/workspace/../home"))
        XCTAssertThrowsError(try Remote.directory("/workspace/a\nb"))
        XCTAssertEqual(Remote.quote("a'b"), "'a'\\''b'")
    }

    func testLocalPreviewVerifiesActualMenuAndPassesCheckedModel() throws {
        var view = Screen()
        view.phase = "idle"; view.generation = "g"; view.model = "claude-sonnet-5-5"
        let local = ChoiceMenu.preview("model",view:view,token:"a")
        let opus = try XCTUnwrap(local.choices.firstIndex(of:"Opus 5.5"))
        let older = try XCTUnwrap(local.choices.firstIndex(of:"Opus 4.8"))
        XCTAssertFalse(local.choices.contains("Opus"))
        func live(_ labels:[String], _ types:[String?]) throws -> ChoiceMenu {
            try ChoiceMenu(["menu":["revision":"r","checked":0,"choices":labels,"modelTypes":types]],
                           field:"model",view:view,token:"a")
        }
        let actual = try live(["Sonnet 5.5","Default (recommended)","Opus 5.5"],["Sonnet 5.5","Opus 5.5","Opus 5.5"])
        XCTAssertEqual(local.resolve(opus,in:actual),2)
        XCTAssertEqual(actual.title(at:1),"Default (recommended) · Opus 5.5")
        XCTAssertEqual(actual.title(at:2),"Opus 5.5")
        let aliases = try live(["Opus 4.8","Opus"],[nil,"Opus 5.5"])
        XCTAssertEqual(aliases.title(at:1),"Opus 5.5")
        XCTAssertEqual(ChoiceMenu(aliases.saved,field:"model",token:"a").title(at:1),"Opus 5.5")
        XCTAssertEqual(local.resolve(opus,in:aliases),1)
        XCTAssertEqual(local.resolve(older,in:aliases),0)
        XCTAssertEqual(aliases.arguments(1)["expectedLabel"] as? String,"Opus")
        XCTAssertNil(local.resolve(opus,in:try live(["Opus 5.4","Opus"],[nil,nil])))
        XCTAssertNil(local.resolve(opus,in:try live(["Opus 5.5"],["Opus 5.4"])))
        XCTAssertNil(local.resolve(opus,in:try live(["Opus 5.5","Opus 5.5"],[])))
        XCTAssertNil(local.resolve(opus,in:try live(["Opus Team"],["Opus 5.5"])))
        XCTAssertTrue(actual.isCurrent(0,in:view))
        XCTAssertFalse(actual.isCurrent(2,in:view))
        var after = view
        after.model = "claude-opus-5-5"
        XCTAssertTrue(actual.confirmedChange(2,from:view,to:after))
        // The cached default also maps to Opus, so only the live checkmark can distinguish them.
        XCTAssertFalse(ChoiceMenu(actual.saved,field:"model",token:"a").isCurrent(2,in:after))
        XCTAssertTrue(ChoiceMenu(aliases.saved,field:"model",token:"a").isCurrent(1,in:after))
        XCTAssertFalse(actual.confirmedChange(2,from:view,to:view))
        after.generation = "other"
        XCTAssertFalse(actual.confirmedChange(2,from:view,to:after))
        after.generation = view.generation; after.model = "claude-opus-5-4"
        XCTAssertFalse(actual.confirmedChange(2,from:view,to:after))
        let request = actual.arguments(2)
        XCTAssertEqual(request["checkedModelType"] as? String,"Sonnet 5.5")
        XCTAssertEqual(request["expectedModelType"] as? String,"Opus 5.5")
        XCTAssertNil(actual.arguments(nil)["checkedModelType"])
        XCTAssertTrue(ChoiceMenu.preview("effort",view:view,token:"a").choices.contains("xhigh"))
    }

    func testEffortReconciliationNeedsSameProcessModelAndNewReading() {
        var before = Screen()
        before.generation = "g1"; before.phase = "idle"; before.model = "claude-opus-5-5"
        before.effort = "high"; before.effortSampledAt = 80
        var after = before
        after.effort = "xhigh"; after.effortSampledAt = 90
        let menu = ChoiceMenu.preview("effort",view:before,token:"a")
        let target = menu.choices.firstIndex(of:"xhigh")!
        XCTAssertTrue(menu.confirmedChange(target,from:before,to:after))
        after.effortSampledAt = 80
        XCTAssertFalse(menu.confirmedChange(target,from:before,to:after))
        after.effortSampledAt = 90; after.generation = "g2"
        XCTAssertFalse(menu.confirmedChange(target,from:before,to:after))
        after.generation = "g1"; after.model = "Sonnet"
        XCTAssertFalse(menu.confirmedChange(target,from:before,to:after))
        after.model = before.model; after.effort = "max"
        XCTAssertFalse(menu.confirmedChange(target,from:before,to:after))
    }

    func testLocalChoiceLifetimeAndIsolation() throws {
        var view = Screen()
        view.phase = "idle"; view.model = "Opus"; view.catalogScope = "scope"
        let entry = SavedChoices(date:Date(),scope:"scope",model:"Opus",choices:["low","high"],types:[])
        let decoded = try JSONDecoder().decode(SavedChoices.self,from:JSONEncoder().encode(entry))
        XCTAssertTrue(decoded.usable("effort",view))
        view.model = "Sonnet"
        XCTAssertFalse(decoded.usable("effort",view))
        XCTAssertTrue(decoded.usable("model",view))
        view.catalogScope = "different"
        XCTAssertFalse(decoded.usable("model",view))
        view.catalogScope = "scope"; view.phase = "menu"; view.openMenuField = "model"
        XCTAssertFalse(decoded.usable("model",view))
        view.phase = "idle"; view.openMenuField = nil
        let expired = SavedChoices(date:Date(timeIntervalSinceNow:-31*86400),scope:nil,model:nil,choices:["Opus"],types:[nil])
        XCTAssertFalse(expired.usable("model",view))
    }

    func testSessionMenusStayOutOfChatWithoutHidingQuestions() {
        var state = Snapshot()
        state.view.phase = "menu"
        state.promptLines = ["1. Option"]
        for field in ["model", "effort"] {
            state.view.openMenuField = field
            XCTAssertEqual(state.settingMenu, field)
            XCTAssertFalse(state.showsPrompt)
        }
        state.view.phase = "approval"
        XCTAssertNil(state.settingMenu)
        XCTAssertTrue(state.showsPrompt)
        state.view.phase = "menu"
        state.view.openMenuField = nil
        XCTAssertTrue(state.showsPrompt)
        state.promptLines = []
        XCTAssertTrue(state.showsPrompt)
    }

    func testBusyAndSharedPromptGuards() {
        var state = Snapshot()
        state.view.phase = "idle"; state.view.nativeInput = "idle"
        XCTAssertFalse(state.writable)
        state.view.canControl = true
        XCTAssertTrue(state.writable)
        state.view.pendingApprovalCount = 1
        XCTAssertFalse(state.writable)
        state.view.pendingApprovalCount = 0
        state.view.openMenuField = "model"
        XCTAssertFalse(state.writable)
        state.view.openMenuField = nil
        state.view.phase = "busy"
        XCTAssertFalse(state.writable)
    }

    func testSteerKeyAndPeerTakeoverReceipts() {
        var view = Screen()
        view.sendNowHint = "alt+enter"
        XCTAssertEqual(Remote.steerKey(view),"\u{1b}\r")
        view.sendNowHint = "ctrl+enter"
        XCTAssertEqual(Remote.steerKey(view),"\u{18}\u{13}")
        view.extendedKeys = true
        XCTAssertEqual(Remote.steerKey(view),"\u{1b}[13;5u")
        view.sendNowHint = "ctrl+s"
        XCTAssertEqual(Remote.steerKey(view),"\u{13}")
        for reason in ["PEER_DETACHED","原终端连接已更换","已在其他设备接管","已在其他终端接管"] {
            XCTAssertTrue(SSHConnection.peerDetached(reason))
            XCTAssertFalse(SSHConnection.transportError(reason))
        }
        XCTAssertTrue(SSHConnection.transportError("SSH connection reset"))
    }

    func testDeviceKeyGeneration() async throws {
        let url = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let publicKey = try await SSH.shared.run("generate", [url.path, "local-test-passphrase", "Ed25519"])
        XCTAssertTrue(publicKey.hasPrefix("ssh-ed25519 "))
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    }

    @MainActor func testLiveSSHFixture() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["CR_PORT"], let pin = env["CR_PIN"], let encoded = env["CR_KEY"],
              let bytes = Data(base64Encoded: encoded) else { throw XCTSkip("需要本地 SSH 测试端") }
        let endpoint = ["127.0.0.1", port, "tester"]
        let actual = try await SSH.shared.run("probe", endpoint)
        XCTAssertEqual(actual, pin)
        let url = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        _ = try await SSH.shared.run("import", [url.path, "test-pass", String(decoding: bytes, as: UTF8.self), ""])
        let owner = UUID().uuidString
        do {
            _ = try await SSH.shared.run("login", endpoint + ["wrong", url.path, "test-pass", owner])
            XCTFail("指纹不匹配时不应登录")
        } catch { XCTAssertTrue(error.localizedDescription.contains("指纹")) }
        _ = try await SSH.shared.run("login", endpoint + [pin, url.path, "test-pass", owner])
        let remote = Remote(owner: owner, hostID: UUID())
        let rows = try await remote.catalog()
        let row = try XCTUnwrap(rows.first)
        XCTAssertEqual(row.title, "测试会话")
        let proof = try await remote.attach(row, create: false)
        let page = try await remote.page(row, identity: "", offset: 0)
        XCTAssertEqual(page.events.first?.text, "请核对报告里的合计，并列出检查结果。")
        let reference = FileReference(path: "report.csv")
        let located = try await resolveMessageFile(reference, remote: remote, root: row.cwd)
        XCTAssertEqual(located["path"] as? String, "report.csv")
        let file = try await remote.localCopy(root: row.cwd, path: reference.path)
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "item,count\ninput,2\ntotal,3\n")
        let pdfEvents = [Event(raw:["id":"answer","kind":"assistant","text":"[打开 PDF](<reports/季度 报告.PDF>)"])]
        let projected = try Conversation.rows(pdfEvents,active:false,fold:false,overrides:[:],background:"",busy:false,cwd:row.cwd)
        let pdf = try XCTUnwrap(projected.first(where:{ $0.kind == "assistant" })?.files?.first(where: \.isPDF))
        let target = try await resolveMessageFile(pdf,remote:remote,root:row.cwd)
        let pdfPath = try XCTUnwrap(target["path"] as? String)
        XCTAssertEqual(pdfPath,"reports/季度 报告.PDF")
        let local = try await remote.localCopy(root:row.cwd,path:pdfPath)
        XCTAssertEqual(CGPDFDocument(local as CFURL)?.numberOfPages,1)
        XCTAssertTrue(QLPreviewController.canPreview(local as NSURL))
        let chosenRoot = "/srv/reports"
        XCTAssertThrowsError(try remote.readDirectory(chosenRoot))
        UserDefaults.standard.set(chosenRoot,forKey:remote.browsePreference)
        defer { UserDefaults.standard.removeObject(forKey:remote.browsePreference) }
        XCTAssertEqual(try remote.readDirectory(chosenRoot),chosenRoot)
        XCTAssertThrowsError(try remote.readDirectory("/srv/reports-old"))
        XCTAssertThrowsError(try Remote.browseDirectory(chosenRoot + "/../other"))
        let browsed = try await resolveMessageFile(FileReference(path:pdfPath,root:chosenRoot),remote:remote,root:chosenRoot)
        XCTAssertEqual(browsed["root"] as? String,chosenRoot)
        let browsedCopy = try await remote.localCopy(root:chosenRoot,path:pdfPath)
        XCTAssertEqual(CGPDFDocument(browsedCopy as CFURL)?.numberOfPages,1)
        for key in ["\u{1b}","\r"] {
            _ = try await remote.exec("test-unparsed")
            let raw = try await remote.snapshot(row.id,proof)
            XCTAssertTrue(raw.unparsedPrompt)
            var stale = raw
            stale.view.generation = "previous"
            do {
                _ = try await remote.fallbackKey(key,shown:stale,fresh:raw,proof:proof,sid:row.id)
                XCTFail("过期提示不应提交")
            } catch { XCTAssertTrue(error.localizedDescription.contains("已变化")) }
            let after = try await remote.fallbackKey(key,shown:raw,fresh:raw,proof:proof,sid:row.id)
            XCTAssertFalse(after.unparsedPrompt)
        }
        let idle = try await remote.snapshot(row.id,proof)
        let beforeRead = try await remote.exec("test-read-count")
        try await remote.send("来自 iOS 的测试", row.id, proof,recentIdle:idle)
        let afterRead = try await remote.exec("test-read-count")
        XCTAssertEqual(beforeRead,afterRead)
        let receipt = try await remote.exec("test-receipt")
        XCTAssertEqual(receipt, "来自 iOS 的测试")
        _ = try await remote.exec("test-question")
        let initial = try await remote.snapshot(row.id,proof)
        let question = try XCTUnwrap(Parser.parse(initial.promptLines))
        XCTAssertTrue(question.multiSelect)
        XCTAssertFalse(question.options[0].checked == true)
        let toggled = try await remote.answer(question,action:"toggle",index:1,text:"",initial:initial,proof:proof,sid:row.id)
        let checked = try XCTUnwrap(Parser.parse(toggled.promptLines))
        XCTAssertEqual(checked.id,question.id)
        XCTAssertNotEqual(checked.signature,question.signature)
        XCTAssertTrue(checked.options[1].checked == true)
        do {
            _ = try await remote.answer(question,action:"submit",index:3,text:"",initial:toggled,proof:proof,sid:row.id)
            XCTFail("过期问题仍可提交")
        } catch { XCTAssertEqual(error.localizedDescription,"当前选项不可提交") }
        let review = try await remote.answer(checked,action:"submit",index:3,text:"",initial:toggled,proof:proof,sid:row.id)
        let confirmation = try XCTUnwrap(Parser.parse(review.promptLines))
        XCTAssertTrue(confirmation.reviewing)
        XCTAssertEqual(confirmation.display.title, "确认提交答案")
        let submitted = try await remote.answer(confirmation,action:"submit",index:0,text:"",initial:review,proof:proof,sid:row.id)
        XCTAssertNil(Parser.parse(submitted.promptLines))
        _ = try await remote.exec("test-steer-busy")
        let busy = try await remote.snapshot(row.id,proof)
        let written = try await remote.steer(" \u{200b}先核对结果\t",sid:row.id,proof:proof,state:busy)
        XCTAssertEqual(written,"written")
        _ = try await remote.exec("test-steer-queued")
        let queued = try await remote.snapshot(row.id,proof)
        XCTAssertEqual(queued.view.queuedOnScreen,true)
        let second = try await remote.steer("第二条",sid:row.id,proof:proof,state:queued,queueOnly:true)
        let third = try await remote.steer("第三条",sid:row.id,proof:proof,state:queued)
        XCTAssertEqual([second,third],["written","written"])
        let attachment = "示例2024年信息披露报告 \"/workspace/claude/example_pdf_analysis/.tmp/示例在线财产保险股份有限公司2024年年度信息披露报告.pdf\""
        let withAttachment = try await remote.steer(attachment,sid:row.id,proof:proof,state:queued)
        XCTAssertEqual(withAttachment,"written")
        let typed = try await remote.exec("test-steer-bytes")
        let expected = "\u{1b}[200~先核对结果\u{1b}[201~\u{1b}\r"
            + "\u{1b}[200~第二条\u{1b}[201~\u{18}\r"
            + "\u{1b}[200~第三条\u{1b}[201~\u{1b}\r"
            + "\u{1b}[200~\(attachment)\u{1b}[201~\u{1b}\r"
        XCTAssertEqual(Data(base64Encoded:typed),Data(expected.utf8))
        _ = try await remote.exec("test-steer-end")
        let other = SessionRow(id:UUID().uuidString.lowercased(),summary:"B",cwd:row.cwd)
        let b = try await remote.attach(other,create:true)
        let resumed = try await remote.attach(row,create:false)
        XCTAssertEqual(resumed.token,proof.token)
        XCTAssertNotEqual(b.token,proof.token)
        _ = try await remote.snapshot(other.id,b)
        await remote.closeSession(other.id)?.value
        XCTAssertNil(remote.bindings[other.id])
        _ = try await remote.snapshot(row.id,proof)
        let reopened = try await remote.attach(other,create:false)
        XCTAssertNotEqual(reopened.token,b.token)
        _ = try await remote.exec("test-takeover " + reopened.token)
        for _ in 0..<15 {
            await remote.drainParked(excluding:row.id)
            if remote.takenOver.contains(other.id) { break }
            try await Task.sleep(for:.milliseconds(100))
        }
        XCTAssertTrue(remote.takenOver.contains(other.id))
        XCTAssertNil(remote.bindings[other.id])
        XCTAssertEqual(remote.bindings[row.id]?.token,proof.token)
        // Switching among more sessions than the native pool holds evicts the oldest, without logging out.
        for n in 1...6 {
            let next = SessionRow(id:UUID().uuidString.lowercased(),summary:"并行终端 \(n)",cwd:row.cwd)
            _ = try await remote.attach(next,create:true)
        }
        XCTAssertEqual(remote.bindings.count,6)
        XCTAssertNil(remote.bindings[row.id])
        let returned = try await remote.attach(row,create:false)
        XCTAssertNotEqual(returned.token,proof.token)
        await remote.detach(proof)
        XCTAssertEqual(remote.bindings[row.id]?.token,returned.token)
        await remote.detach(returned)
        _ = try await SSH.shared.run("close", [owner])
    }
}

extension SessionTests {
    @MainActor func testPersistentTransportRecovery() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["CR_PORT"], let pin = env["CR_PIN"], let encoded = env["CR_KEY"],
              let bytes = Data(base64Encoded:encoded) else { throw XCTSkip("需要本地 SSH 测试端") }
        let file = URL.temporaryDirectory.appending(path:UUID().uuidString)
        let suite = "ssh-tests."+UUID().uuidString, defaults = try XCTUnwrap(UserDefaults(suiteName:suite))
        defer { try? FileManager.default.removeItem(at:file); defaults.removePersistentDomain(forName:suite) }
        _ = try await SSH.shared.run("import",[file.path,"test",String(decoding:bytes,as:UTF8.self),""])
        let target = Host(address:"127.0.0.1",port:port,user:"tester",pin:pin)
        var logins = 0
        let manager = SSHConnection(monitorNetwork:false,defaults:defaults) { host,owner in
            logins += 1
            _ = try await SSH.shared.run("login",host.endpoint + [host.pin,file.path,"test",owner])
        }
        defer { manager.disconnect() }
        func until(_ condition: () -> Bool) async throws {
            for _ in 0..<150 {
                if condition() { return }
                try await Task.sleep(for:.milliseconds(80))
            }
            throw RemoteError("等待连接状态变化超时 · "+manager.status.label+" "+manager.errorText)
        }
        manager.networkChanged(available:true,signature:"wifi")
        manager.select(target)
        manager.select(target)
        try await until { manager.status == .connected }
        let first = try XCTUnwrap(manager.remote)
        let catalog = try await first.catalog(), row = try XCTUnwrap(catalog.first)
        let originalChat = ChatState(first,OpenSession(row:row,remote:first))
        let polling = Task { await originalChat.run(connection:manager) }
        defer { polling.cancel() }
        try await until { originalChat.proof != nil && !originalChat.rows.isEmpty }
        let proof = try XCTUnwrap(originalChat.proof)
        originalChat.draft = "断线时保留的草稿"
        let rowIDs = originalChat.rows.map(\.id)
        manager.suspend()
        manager.phaseChanged(.active)
        try await until { manager.status == .connected }
        XCTAssertTrue(manager.remote === first)
        XCTAssertEqual(logins,1)
        let state = try await first.snapshot(row.id,proof)
        XCTAssertTrue(state.exclusive)
        // Abort an in-flight read outside the actor which is blocked inside libssh.
        let blocked = Task { try await first.exec("test-blocking-read") }
        try await Task.sleep(for:.milliseconds(300))
        manager.networkChanged(available:false,signature:"")
        polling.cancel()
        XCTAssertEqual(manager.status,.waitingForNetwork)
        do { _ = try await blocked.value; XCTFail("网络中断后仍完成旧读取") } catch {}
        manager.networkChanged(available:true,signature:"cellular")
        try await until { manager.status == .connected }
        let second = try XCTUnwrap(manager.remote)
        XCTAssertNotEqual(second.owner,first.owner)
        await polling.value
        let restoredChat = ChatState(second,OpenSession(row:row,remote:second))
        XCTAssertEqual(restoredChat.draft,originalChat.draft)
        XCTAssertEqual(restoredChat.rows.map(\.id),rowIDs)
        let resumedPolling = Task { await restoredChat.run(connection:manager) }
        defer { resumedPolling.cancel() }
        try await until { restoredChat.proof != nil }
        let rebound = try XCTUnwrap(restoredChat.proof)
        XCTAssertNotEqual(rebound.token,proof.token)
        let verified = try await second.snapshot(row.id,rebound)
        XCTAssertTrue(verified.exclusive)
        do { _ = try await first.exec("test-receipt"); XCTFail("旧连接仍可执行命令") } catch {}
        XCTAssertEqual(logins,2)
        resumedPolling.cancel()
        await resumedPolling.value
        // Leaving the chat cancels its view task while the host still owns the PTY.
        XCTAssertEqual(second.bindings[row.id]?.token,rebound.token)
        let revisited = try await second.attach(row,create:false)
        XCTAssertEqual(revisited.token,rebound.token)
        // Peer closes while the OS still reports a usable network.
        _ = try? await SSH.shared.run("exec",[second.owner,"test-drop-transport",""])
        manager.phaseChanged(.background)
        manager.phaseChanged(.active)
        try await until { manager.status == .connected && manager.remote !== second }
        XCTAssertEqual(logins,3)
        manager.disconnect()
        manager.networkChanged(available:true,signature:"wifi")
        manager.select(target)
        XCTAssertNil(manager.remote)
        XCTAssertEqual(manager.status,.disconnected)
        let cold = SSHConnection(monitorNetwork:false,defaults:defaults)
        cold.select(target)
        XCTAssertEqual(cold.status,.disconnected)
    }

    @MainActor func testReconnectBackoffAndStop() async throws {
        let suite = "ssh-tests."+UUID().uuidString, defaults = try XCTUnwrap(UserDefaults(suiteName:suite))
        defer { defaults.removePersistentDomain(forName:suite) }
        var attempts = 0
        let manager = SSHConnection(monitorNetwork:false,defaults:defaults) { _,_ in
            attempts += 1; throw RemoteError("Connection refused")
        }
        let host = Host(address:"127.0.0.1",port:"22",user:"test",pin:"saved")
        manager.select(host)
        for _ in 0..<60 where attempts < 3 { try await Task.sleep(for:.milliseconds(50)) }
        XCTAssertGreaterThanOrEqual(attempts,3)
        manager.disconnect()
        let stopped = attempts
        try await Task.sleep(for:.milliseconds(650))
        XCTAssertEqual(attempts,stopped)
        XCTAssertEqual(SSHConnection.delays,[1,2,4,8,15,30])
    }
}

extension SessionTests {
    func testExistingKeyMigratesWithoutRePairing() async throws {
        let service = "ClaudeRemote.test."+UUID().uuidString
        let match: [String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service,kSecAttrAccount as String:"identity"]
        let initial = SSH(identityService:service)
        let original = try await initial.makeKey()
        defer {
            SecItemDelete(match as CFDictionary)
            try? FileManager.default.removeItem(atPath:original.path)
        }
        try FileManager.default.setAttributes([.protectionKey:FileProtectionType.complete],ofItemAtPath:original.path)
        #if !targetEnvironment(simulator)
        XCTAssertEqual(try URL(fileURLWithPath:original.path).resourceValues(forKeys:[.fileProtectionKey]).fileProtection,.complete)
        #endif
        XCTAssertEqual(SecItemUpdate(match as CFDictionary,[kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly] as CFDictionary),errSecSuccess)
        let migrated = try await SSH(identityService:service).key()
        XCTAssertEqual(migrated.publicKey,original.publicKey)
        XCTAssertEqual(migrated.file,original.file)
        var lookup = match; lookup[kSecReturnAttributes as String] = true
        var record: CFTypeRef?
        XCTAssertEqual(SecItemCopyMatching(lookup as CFDictionary,&record),errSecSuccess)
        XCTAssertEqual((record as? [String:Any])?[kSecAttrAccessible as String] as? String,kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        // The simulator exposes the file protection class via URL resource values.
        let file = try URL(fileURLWithPath:original.path).resourceValues(forKeys:[.fileProtectionKey])
        XCTAssertEqual(file.fileProtection,.completeUntilFirstUserAuthentication)
    }
}
