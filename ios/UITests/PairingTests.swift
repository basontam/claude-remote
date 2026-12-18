import XCTest

final class PairingTests: XCTestCase {
    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    private func launchAtHosts() -> XCUIApplication {
        let app = XCUIApplication()
        app.launch()
        let sidebar = app.buttons["打开侧边栏"]
        XCTAssertTrue(sidebar.waitForExistence(timeout:20))
        sidebar.tap()
        let hosts = app.buttons["主机管理"]
        hosts.tap()
        if !app.navigationBars["主机管理"].waitForExistence(timeout:3), hosts.isHittable { hosts.tap() }
        return app
    }

    func testAddHostAndReadDeviceKey() throws {
        let app = launchAtHosts()
        let addHost = app.buttons["添加主机"].firstMatch
        XCTAssertTrue(addHost.waitForExistence(timeout: 15))
        addHost.tap()
        let address = app.textFields["主机地址"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["保存"].isEnabled)
        address.tap(); address.typeText("127.0.0.1")
        let user = app.textFields["登录账户"]
        user.tap(); user.typeText("tester")
        XCTAssertTrue(app.buttons["保存"].isEnabled)
        app.buttons["host-form-device-key"].tap()
        XCTAssertTrue(app.buttons["复制公钥"].waitForExistence(timeout: 15))
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = "iPhone 设备公钥"
        capture.lifetime = .keepAlways
        add(capture)
    }
}

extension PairingTests {
    private func connectLocalHost() throws -> XCUIApplication {
        let env = ProcessInfo.processInfo.environment
        guard let port = env["CR_PORT"], let password = env["CR_PASSWORD"] else { throw XCTSkip("需要本地配对测试端") }
        let app = launchAtHosts()
        let saved = app.buttons.matching(NSPredicate(format:"label CONTAINS %@", "tester@127.0.0.1:" + port)).firstMatch
        if saved.exists {
            saved.tap()
            let closeDrawer = app.buttons["关闭侧边栏"]
            if closeDrawer.waitForExistence(timeout:3), closeDrawer.isHittable { closeDrawer.tap() }
            return app
        }
        let addHost = app.buttons["添加主机"].firstMatch
        XCTAssertTrue(addHost.waitForExistence(timeout: 12))
        addHost.tap()
        let address = app.textFields["主机地址"]
        address.tap(); address.typeText("127.0.0.1")
        let portField = app.textFields["端口"]
        portField.tap()
        portField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 2) + port)
        let user = app.textFields["登录账户"]
        user.tap(); user.typeText("tester")
        app.buttons["保存"].tap()
        let connect = app.buttons["连接主机"]
        XCTAssertTrue(connect.waitForExistence(timeout:15))
        connect.tap()
        let trust = app.buttons["信任并连接"]
        XCTAssertTrue(trust.waitForExistence(timeout: 15))
        trust.tap()
        let authorize = app.buttons["用登录密码授权本机公钥"]
        let composer = app.buttons["会话操作"]
        let ready = XCTNSPredicateExpectation(predicate:NSPredicate { _,_ in
            authorize.exists || composer.exists
        },object:nil)
        XCTAssertEqual(XCTWaiter.wait(for:[ready],timeout:20),.completed)
        if composer.exists && !authorize.exists { return app }
        // A saved fingerprint takes the automatic login path on cold launch.
        app.terminate()
        app.launch()
        XCTAssertTrue(app.staticTexts["tester@127.0.0.1:" + port].waitForExistence(timeout: 20))
        XCTAssertTrue(authorize.waitForExistence(timeout: 20))
        authorize.tap()
        let secret = app.secureTextFields["SSH 登录密码"]
        secret.tap(); secret.typeText(password)
        app.buttons["授权"].tap()
        return app
    }

    func testLongTableWrapsScrollsHorizontallyAndOpensCellLink() throws {
        let app = try connectLocalHost()
        app.buttons["打开侧边栏"].tap()
        let session = app.buttons["长表格验收"]
        XCTAssertTrue(session.waitForExistence(timeout:20))
        session.tap()
        let last = app.staticTexts["测试行 75"].firstMatch
        XCTAssertTrue(last.waitForExistence(timeout:20))
        let wrapped = app.staticTexts["表格长行需要自动换行，完整保留每一行内容，并且下一行应当显示在其下方。"].firstMatch
        XCTAssertGreaterThan(wrapped.frame.height, last.frame.height * 2)
        XCTAssertLessThanOrEqual(wrapped.frame.maxY,last.frame.minY)
        let y = last.frame.midY
        let origin = app.coordinate(withNormalizedOffset:.zero)
        let right = origin.withOffset(CGVector(dx:app.frame.width-35,dy:y))
        let left = origin.withOffset(CGVector(dx:40,dy:y))
        let note = app.staticTexts["右侧备注 75"].firstMatch
        XCTAssertFalse(note.isHittable)
        right.press(forDuration:0.06,thenDragTo:left)
        XCTAssertTrue(note.isHittable)
        left.press(forDuration:0.06,thenDragTo:right)
        XCTAssertTrue(last.isHittable)
        let link = app.descendants(matching:.any).matching(NSPredicate(format:"label == %@", "打开季度报告")).firstMatch
        XCTAssertTrue(link.isHittable)
        link.tap()
        XCTAssertTrue(app.navigationBars["季度 报告.PDF"].waitForExistence(timeout:12))
    }

    func testPrependingLongReplyKeepsCurrentPageVisible() throws {
        let app = try connectLocalHost()
        app.buttons["打开侧边栏"].tap()
        let session = app.buttons["历史分页验收"]
        XCTAssertTrue(session.waitForExistence(timeout: 20))
        session.tap()
        let load = app.buttons["载入更早的消息"]
        XCTAssertTrue(load.waitForExistence(timeout: 15))
        load.tap()
        expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: load)
        waitForExpectations(timeout: 15)
        XCTAssertTrue(app.staticTexts["你，当前分页问题"].firstMatch.isHittable)

        app.scrollViews.firstMatch.swipeDown()
        let older = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "历史小节 "))
        XCTAssertTrue(older.allElementsBoundByIndex.contains { $0.isHittable })
    }

    func testBrowsingHistoryWhileNewToolEventsArrive() throws {
        let app = try connectLocalHost()
        app.buttons["打开侧边栏"].tap()
        let session = app.buttons["运行中翻阅历史"]
        XCTAssertTrue(session.waitForExistence(timeout:20))
        session.tap()
        let live = app.buttons["live-work"]
        XCTAssertTrue(live.waitForExistence(timeout:20))
        let firstStatus = live.label
        let transcript = app.scrollViews.firstMatch
        transcript.swipeDown()
        let latest = app.buttons["回到最新消息"]
        XCTAssertTrue(latest.waitForExistence(timeout:5))
        let labels = app.staticTexts.matching(NSPredicate(format:"label BEGINSWITH %@", "你，历史问题 "))
        let visible = try XCTUnwrap(labels.allElementsBoundByIndex.first { $0.isHittable && app.frame.insetBy(dx:0,dy:140).contains(CGPoint(x:$0.frame.midX,y:$0.frame.midY)) })
        let anchor = app.staticTexts[visible.label].firstMatch
        let y = anchor.frame.midY
        // Let more than two foreground polling cycles deliver their new tool rows.
        let until = Date().addingTimeInterval(4)
        while Date() < until {
            XCTAssertTrue(latest.exists)
            XCTAssertEqual(anchor.frame.midY,y,accuracy:4)
            RunLoop.current.run(until:Date().addingTimeInterval(0.3))
        }
        latest.tap()
        XCTAssertTrue(live.waitForExistence(timeout:8))
        XCTAssertTrue(live.isHittable)
        XCTAssertNotEqual(live.label,firstStatus)
        live.tap()
        let received = app.staticTexts.matching(NSPredicate(format:"label MATCHES %@", ".*progress-([3-9]|[1-9][0-9]+).*")).firstMatch
        XCTAssertTrue(received.waitForExistence(timeout:8))
    }

    func testConnectAndSendToLocalSession() throws {
        let app = try connectLocalHost()
        app.buttons["打开侧边栏"].tap()
        let session = app.buttons["测试会话"].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 20))
        let drawer = XCTAttachment(screenshot:app.screenshot())
        drawer.name = "新版侧边栏"; drawer.lifetime = .keepAlways; add(drawer)
        app.buttons["设置"].tap()
        XCTAssertTrue(app.buttons["运行日志"].waitForExistence(timeout:8))
        let settings = XCTAttachment(screenshot:app.screenshot())
        settings.name = "新版设置"; settings.lifetime = .keepAlways; add(settings)
        app.buttons["完成"].tap()
        session.tap()
        let reply = app.staticTexts["校验结果"]
        XCTAssertTrue(reply.waitForExistence(timeout: 20))
        let process = app.buttons["turn-process"]
        XCTAssertTrue(process.exists)
        XCTAssertTrue(app.staticTexts["校验结果"].exists)
        XCTAssertTrue(app.staticTexts["合计"].exists)
        process.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "work-step").firstMatch.waitForExistence(timeout: 4))
        let edit = try XCTUnwrap(app.descendants(matching: .any).matching(identifier: "work-step").allElementsBoundByIndex.last)
        edit.tap()
        XCTAssertTrue(app.staticTexts["+total = 3"].waitForExistence(timeout: 5))
        let expanded = XCTAttachment(screenshot: app.screenshot())
        expanded.name = "iPhone 工作明细"; expanded.lifetime = .keepAlways; add(expanded)
        process.tap()
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = "iPhone 远程会话"
        capture.lifetime = .keepAlways
        add(capture)
        app.buttons["会话操作"].tap()
        XCTAssertTrue(app.buttons["自动折叠工作过程"].waitForExistence(timeout:5))
        let menu = XCTAttachment(screenshot:app.screenshot())
        menu.name = "新版会话菜单"; menu.lifetime = .keepAlways; add(menu)
        app.buttons["会话设置"].tap()
        let effort = app.buttons["control-effort"]
        XCTAssertTrue(effort.waitForExistence(timeout:12))
        effort.tap()
        XCTAssertTrue(app.buttons["刷新选项"].waitForExistence(timeout:2))
        app.buttons["high"].tap()
        expectation(for:NSPredicate(format:"value == %@", "high"),evaluatedWith:effort)
        waitForExpectations(timeout:10)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format:"label CONTAINS %@", "未收到此次")).firstMatch.exists)
        effort.tap()
        XCTAssertTrue(app.buttons["刷新选项"].waitForExistence(timeout:3))
        app.buttons["取消选择"].tap()
        XCTAssertTrue(effort.waitForExistence(timeout:3))
        app.buttons["完成"].tap()
        let input = app.textViews.firstMatch
        let message = "iOS UI message"
        if input.exists { input.tap(); input.typeText(message) }
        else {
            let field = app.textFields["给 Claude 发消息"]
            field.tap(); field.typeText(message)
        }
        XCUIDevice.shared.press(.home)
        app.activate()
        let send = app.buttons["发送"]
        expectation(for:NSPredicate(format:"exists == true AND enabled == true"),evaluatedWith:send)
        waitForExpectations(timeout:20)
        send.tap()
        // The exact message received after returning from Home also verifies the draft survived.
        XCTAssertTrue(app.staticTexts["你，" + message].waitForExistence(timeout: 15))
        let live = app.descendants(matching: .any).matching(identifier: "live-work").firstMatch
        XCTAssertTrue(live.waitForExistence(timeout: 15))
        if ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] == "iPhone18,1" {
            try verifyIslandReturn(to:app)
            XCTAssertTrue(live.waitForExistence(timeout:12))
        }
        app.buttons["Claude，会话设置"].tap()
        XCTAssertTrue(app.staticTexts["Claude 正在工作，本轮结束后可修改设置。"].waitForExistence(timeout:10))
        XCTAssertFalse(app.buttons["control-model"].isEnabled)
        app.buttons["完成"].tap()
        live.tap()
        XCTAssertTrue(app.staticTexts["正在检查生成的明细。"].waitForExistence(timeout: 5))
        let active = XCTAttachment(screenshot: app.screenshot())
        active.name = "iPhone 运行中的回合"; active.lifetime = .keepAlways; add(active)
        app.buttons["中断回合"].tap()
        app.alerts.buttons["中断"].tap()
        let option = app.buttons["question-option-1"]
        XCTAssertTrue(option.waitForExistence(timeout:15))
        option.tap()
        let didCheck = NSPredicate(format:"value == %@", "已选中")
        expectation(for:didCheck,evaluatedWith:option)
        waitForExpectations(timeout:10)
        let question = XCTAttachment(screenshot:app.screenshot())
        question.name = "iPhone 交互问答"; question.lifetime = .keepAlways; add(question)
        app.buttons["Next"].tap()
        let submit = app.buttons["提交答案"]
        XCTAssertTrue(submit.waitForExistence(timeout:15))
        XCTAssertFalse(app.staticTexts["已启用自动保存。"].exists)
        submit.tap()
        XCTAssertTrue(app.staticTexts["已启用自动保存。"].waitForExistence(timeout:15))
        let rendered = app.images.matching(identifier:"rendered-equation").firstMatch
        XCTAssertTrue(rendered.waitForExistence(timeout:15))
        let math = XCTAttachment(screenshot:app.screenshot())
        math.name = "iPhone 数学公式"; math.lifetime = .keepAlways; add(math)
    }

    func testSessionSettingsFromSidebarAndTitle() throws {
        let app = try connectLocalHost()
        app.buttons["新建会话"].tap()
        app.buttons["Claude，设置"].tap()
        app.buttons["选择会话"].tap()
        let session = app.buttons["测试会话"].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout:15))
        session.tap()
        app.buttons["打开侧边栏"].tap()
        app.buttons["设置"].tap()
        app.buttons["会话设置"].tap()
        let model = app.buttons["control-model"]
        expectation(for:NSPredicate(format:"exists == true AND enabled == true"),evaluatedWith:model)
        waitForExpectations(timeout:20)
        model.tap()
        XCTAssertTrue(app.buttons["Opus 5.5"].waitForExistence(timeout:2))
        if !app.buttons["取消选择"].isHittable { app.swipeUp() }
        XCTAssertTrue(app.buttons["刷新选项"].waitForExistence(timeout:2))
        app.buttons["取消选择"].tap()
        model.tap()
        app.buttons["Opus 5.5"].tap()
        expectation(for:NSPredicate(format:"value == %@", "Opus 5.5"),evaluatedWith:model)
        waitForExpectations(timeout:10)
        XCTAssertEqual(app.buttons["control-effort"].value as? String,"max")
        model.tap()
        XCTAssertTrue(app.buttons["刷新选项"].waitForExistence(timeout:3))
        app.buttons["取消选择"].tap()
        XCTAssertTrue(model.waitForExistence(timeout:3))
        app.buttons["计划"].tap()
        app.buttons["完成"].tap()
        app.buttons["Claude，会话设置"].tap()
        XCTAssertTrue(model.waitForExistence(timeout:8))
        XCTAssertEqual(model.value as? String,"Opus 5.5")
        XCTAssertEqual(app.buttons["control-effort"].value as? String,"max")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format:"label CONTAINS %@ AND label CONTAINS %@", "计划","已选择")).firstMatch.exists)
        model.tap()
        app.buttons["Sonnet 5.5"].tap()
        expectation(for:NSPredicate(format:"enabled == true AND value == %@", "claude-sonnet-5-5"),evaluatedWith:model)
        waitForExpectations(timeout:12)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format:"label CONTAINS %@", "未收到此次")).firstMatch.exists)
        app.buttons["完成"].tap()
    }

    func testBrowseWorkspaceAndCreateDirectory() throws {
        let app = try connectLocalHost()
        app.buttons["新建会话"].tap()
        app.buttons["会话操作"].tap()
        app.buttons["工作区文件"].tap()
        let choose = app.buttons["选择工作区"]
        let picker = app.collectionViews.containing(.staticText,identifier:"picker-path").firstMatch
        XCTAssertTrue(choose.waitForExistence(timeout:10))
        choose.tap()
        XCTAssertTrue(picker.buttons["子项目"].waitForExistence(timeout:10))
        XCTAssertFalse(picker.buttons["说明.txt"].exists)
        picker.buttons["子项目"].tap()
        XCTAssertTrue(app.staticTexts["没有子目录"].waitForExistence(timeout:10))
        picker.buttons["上一级目录"].tap()
        XCTAssertTrue(picker.buttons["子项目"].waitForExistence(timeout:10))
        picker.buttons["子项目"].tap()
        app.buttons["取消"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format:"label CONTAINS %@", "说明.txt")).firstMatch.waitForExistence(timeout:10))
        choose.tap()
        picker.buttons["子项目"].tap()
        let confirm = app.buttons["选择此目录"]
        expectation(for:NSPredicate(format:"enabled == true"),evaluatedWith:confirm)
        waitForExpectations(timeout:10)
        confirm.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format:"label CONTAINS %@", "结果.txt")).firstMatch.waitForExistence(timeout:10))
        app.buttons["完成"].tap()
        app.buttons["会话操作"].tap()
        app.buttons["工作区文件"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format:"label CONTAINS %@", "结果.txt")).firstMatch.waitForExistence(timeout:10))
        app.buttons["完成"].tap()
        app.buttons["会话操作"].tap()
        try XCTUnwrap(app.buttons.matching(identifier:"新建会话").allElementsBoundByIndex.last(where:{ $0.isHittable })).tap()
        app.buttons["浏览远端目录"].tap()
        picker.buttons["上一级目录"].tap()
        XCTAssertTrue(picker.buttons["claude"].waitForExistence(timeout:10))
        XCTAssertFalse(picker.buttons["上一级目录"].exists)
        picker.buttons["claude"].tap()
        picker.buttons["子项目"].tap()
        XCTAssertTrue(app.staticTexts["没有子目录"].waitForExistence(timeout:10))
        confirm.tap()
        XCTAssertEqual(app.textFields["/workspace/claude"].value as? String,"/opt/claude-code/workspace/claude/子项目")
    }

    func testChatPDFPreview() throws {
        let app = try connectLocalHost()
        app.buttons["新建会话"].tap()
        XCTAssertTrue(app.staticTexts["有什么可以帮你？"].waitForExistence(timeout:8))
        let first = app.textFields["给 Claude 发消息"]
        first.tap()
        first.typeText("New chat from home")
        app.buttons["发送"].tap()
        XCTAssertTrue(app.staticTexts["你，New chat from home"].waitForExistence(timeout:20))
        // The fixture deliberately omits the PDF from exists-batch. Tapping still resolves it.
        let pdf = app.buttons["季度 报告.PDF"].firstMatch
        XCTAssertTrue(pdf.waitForExistence(timeout:15))
        pdf.tap()
        let previewTitle = NSPredicate(format:"identifier CONTAINS %@ OR label CONTAINS %@","季度 报告","季度 报告")
        let title = app.navigationBars.matching(previewTitle).firstMatch
        XCTAssertTrue(title.waitForExistence(timeout:15))
        let preview = XCTAttachment(screenshot:app.screenshot())
        preview.name = "聊天 PDF 预览"; preview.lifetime = .keepAlways; add(preview)
    }

    func testReplyFooter() throws {
        let app = try connectLocalHost()
        app.buttons["打开侧边栏"].tap()
        let session = app.buttons["复制回归会话"].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout:20))
        session.tap()
        let stats = app.staticTexts["turn-stats"].firstMatch
        XCTAssertTrue(stats.waitForExistence(timeout:15))
        XCTAssertNotNil(stats.label.range(of:#"\d{2}:\d{2} · 消耗 360 tokens$"#,options:.regularExpression))
        let copy = app.buttons["copy-reply-final"]
        XCTAssertTrue(copy.exists)
        let heading = app.staticTexts["校验结果"].firstMatch
        XCTAssertEqual(stats.frame.minX - heading.frame.minX,30,accuracy:2)
        XCTAssertEqual(copy.frame.midY,stats.frame.midY,accuracy:2)
        copy.tap()
        XCTAssertEqual(copy.value as? String,"已复制")
        let screenshot = XCTAttachment(screenshot:app.screenshot())
        screenshot.name = "回复末尾的复制与统计"; screenshot.lifetime = .keepAlways; add(screenshot)
        expectation(for:NSPredicate(format:"value != %@", "已复制"),evaluatedWith:copy)
        waitForExpectations(timeout:5)
    }
}

extension PairingTests {
    // Wait for SpringBoard to render the compact leading mark before interacting.
    private func verifyIslandReturn(to app: XCUIApplication) throws {
        XCUIDevice.shared.press(.home)
        let home = XCUIApplication(bundleIdentifier:"com.apple.springboard")
        XCTAssertTrue(home.wait(for:.runningForeground,timeout:8))
        func buddyCenterY() -> Double? {
            guard let screen = XCUIScreen.main.screenshot().image.cgImage else { return nil }
            let region = CGRect(x:Double(screen.width)*0.12,y:Double(screen.height)*0.015,
                                width:Double(screen.width)*0.31,height:Double(screen.height)*0.04)
            guard let crop = screen.cropping(to:region) else { return nil }
            let w = crop.width, h = crop.height
            var bytes = [UInt8](repeating:0,count:w*h*4)
            guard let ctx = CGContext(data:&bytes,width:w,height:h,bitsPerComponent:8,bytesPerRow:w*4,
                                      space:CGColorSpace(name:CGColorSpace.sRGB)!,bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
            ctx.draw(crop,in:CGRect(x:0,y:0,width:w,height:h))
            var count = 0, sum = 0
            for i in stride(from:0,to:bytes.count,by:4) {
                // Only the sprite fill; adjacent text uses a different shade.
                if abs(Int(bytes[i])-226)<5 && abs(Int(bytes[i+1])-140)<5 && abs(Int(bytes[i+2])-104)<5 {
                    count += 1; sum += i / (4*w)
                }
            }
            return count > 150 ? Double(sum)/Double(count) : nil
        }
        expectation(for:NSPredicate { _,_ in buddyCenterY() != nil },evaluatedWith:nil)
        waitForExpectations(timeout:35)
        let initial = try XCTUnwrap(buddyCenterY())
        let island = XCTAttachment(screenshot:XCUIScreen.main.screenshot())
        island.name = "Claude 工作状态灵动岛"; island.lifetime = .keepAlways; add(island)
        expectation(for:NSPredicate { _,_ in
            guard let current = buddyCenterY() else { return false }
            return abs(current-initial) > 6
        },evaluatedWith:nil)
        waitForExpectations(timeout:25)
        let nextPose = XCTAttachment(screenshot:XCUIScreen.main.screenshot())
        nextPose.name = "Claude 小人迈步"; nextPose.lifetime = .keepAlways; add(nextPose)
        let mark = home.coordinate(withNormalizedOffset:CGVector(dx:0.32,dy:0.037))
        mark.press(forDuration:1)
        let expanded = XCTAttachment(screenshot:XCUIScreen.main.screenshot())
        expanded.name = "Claude 灵动岛展开"; expanded.lifetime = .keepAlways; add(expanded)
        home.coordinate(withNormalizedOffset:CGVector(dx:0.32,dy:0.085)).tap()
        XCTAssertTrue(app.wait(for:.runningForeground,timeout:15))
    }
}
