import XCTest
import UIKit
import SwiftUI
@testable import ClaudeRemote

@MainActor final class MobileUpdateTests: XCTestCase {
    func testGuideReceiptsKeepOlderMessagesAndMigrateSingleReceipt() throws {
        let old = Guide(id:"first", text:"one", uncertain:false, guide:"written", log:"a", offset:20, process:"p", digest:"a")
        var box = Outbox(guide:old)
        var new = old
        new.id = "second"; new.text = "two"; new.digest = "b"
        box.guides.append(new)
        let stored = try JSONDecoder().decode(Outbox.self, from:JSONEncoder().encode(box))
        XCTAssertEqual(stored.guides,[old,new])
        XCTAssertNil(stored.guide)
    }

    func testGuideNormalizesPasteAndRejectsTerminalMarkers() throws {
        XCTAssertEqual(try Remote.normalizedGuide("  第一行\r\nA\tB\u{2060}\u{00a0}C  "), "第一行\nA  B C")
        for text in [" /model", "!ls", "[Image #1]", "[...Truncated text #2]", "[Pasted text #3]", "a\u{0085}b"] {
            XCTAssertThrowsError(try Remote.normalizedGuide(text))
        }
    }

    func testAPNsEndStateDecodesInWidget() throws {
        let bytes = Data(#"{"phase":"finished","stride":0}"#.utf8)
        let state = try JSONDecoder().decode(WorkAttributes.ContentState.self, from:bytes)
        XCTAssertEqual(state.phase,.finished)
        XCTAssertFalse(state.phase.isWorking)
        XCTAssertNil(state.startedAt)
    }

    func testLiveActivityUsesSessionStateAndRoutesToItsHost() throws {
        var snapshot = Snapshot()
        snapshot.view.phase = "idle"
        XCTAssertNil(WorkActivity.phase(snapshot,liveWork:false))
        snapshot.view.phase = "busy"
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:false),.working)
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:true,tool:true),.tool)
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:true,tool:true,agents:true),.agents)
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:false,agents:true,shells:true),.shells)
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:false,agents:true,terminalIdle:true),.agents)
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:true,tool:true,agents:true,terminalIdle:true),.agents)
        XCTAssertNil(WorkActivity.phase(snapshot,liveWork:true,tool:true,terminalIdle:true))
        snapshot.view.phase = "menu"
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:true),.question)
        snapshot.view.pendingApprovalCount = 1
        XCTAssertEqual(WorkActivity.phase(snapshot,liveWork:true),.approval)
        let a = WorkAttributes(host:UUID(),session:UUID(),title:"测试会话")
        let route = try XCTUnwrap(WorkAttributes.destination(a.url))
        XCTAssertEqual(route.host,a.host)
        XCTAssertEqual(route.session,a.session)
        XCTAssertNil(WorkAttributes.destination(URL(string:"clauderemote://session/invalid/route")!))
    }

    func testIslandDetailsComeFromCurrentInvocation() throws {
        var snapshot = Snapshot()
        snapshot.view.phase = "busy"
        for (tool,text,path,expected) in [
            ("Read","读取内容","/workspace/docs/README.md","读取 README.md"),
            ("Edit","更新实现","/workspace/App/ChatView.swift","编辑 ChatView.swift"),
            ("Bash","npm test -- --runInBand","","运行测试"),
            ("Bash","echo private-value","","执行终端命令")
        ] {
            let events = [
                Event(raw:["id":"u","kind":"user","text":"检查修改"]),
                Event(raw:["id":"old","kind":"start","name":tool,"tool":"old-call","text":"previous","path":"/other/old.txt"]),
                Event(raw:["id":"now","kind":"start","name":tool,"tool":"new-call","text":text,"path":path])
            ]
            let rows = try Conversation.rows(events,active:true,fold:true,overrides:[:],background:"",busy:true,cwd:"/workspace")
            let live = try XCTUnwrap(rows.last { $0.kind == "live-work" })
            let detail = WorkActivity.detail(phase:.tool,live:live,events:events,snapshot:snapshot)
            XCTAssertEqual(detail,expected)
            let title = WorkAttributes.ContentState(phase:.tool,detail:detail).shortTitle
            XCTAssertEqual(title,["读取 README.md":"读文件","编辑 ChatView.swift":"编辑中","运行测试":"跑测试","执行终端命令":"执行中"][expected])
            XCTAssertFalse(WorkAttributes.Phase.question.isWorking)
            XCTAssertFalse(WorkAttributes.Phase.approval.isWorking)
        }
    }

    func testRichBlocksAndPDFReferences() throws {
        let cwd = "/workspace/claude/project"
        let markdown = """
        > [!WARNING] 发布清单
        > [打开本地 PDF](<reports/季度 报告.pdf>)

        [外部 PDF](https://example.org/report.pdf)

        <details>
        <summary>附件</summary>

        reports/result.PDF

        </details>

        ```csv
        name,score
        Alice,98
        ```
        """
        let rows = try Conversation.rows([Event(raw:["id":"m","kind":"assistant","text":markdown])],active:false,fold:false,overrides:[:],background:"",busy:false,cwd:cwd)
        let row = try XCTUnwrap(rows.first(where:{ $0.kind == "assistant" }))
        XCTAssertTrue(row.files?.contains(where:{ $0.path == "reports/季度 报告.pdf" && $0.isPDF }) == true)
        let blocks = try XCTUnwrap(row.blocks)
        XCTAssertTrue(blocks.first(where:{ $0.kind == "callout" })?.children?.flatMap(\.runs).contains(where:{ $0.reference?.isPDF == true }) == true)
        XCTAssertTrue(blocks.flatMap(\.runs).contains(where:{ $0.href == "https://example.org/report.pdf" && $0.reference == nil }))
        XCTAssertTrue(blocks.first(where:{ $0.kind == "details" })?.children?.flatMap(\.runs).contains(where:{ $0.reference?.path == "reports/result.PDF" }) == true)
        XCTAssertEqual(blocks.first(where:{ $0.language == "csv" })?.cells.count,2)
        let tool = Event(raw:["id":"tool","kind":"start","tool":"w","name":"Write","path":"/workspace/claude/project/report.pdf","text":"Write"])
        let work = try Conversation.rows([Event(raw:["id":"u","kind":"user","text":"生成报告"]),tool,Event(raw:["id":"r","kind":"result","tool":"w","text":"ok"]),Event(raw:["id":"a","kind":"assistant","text":"完成"])],active:false,fold:false,overrides:[:],background:"",busy:false,cwd:cwd)
        XCTAssertTrue(work.contains(where:{ $0.kind == "start" && $0.files?.first?.isPDF == true }))
    }

    func testStyledQuestionTabs() throws {
        let plain = [" ← ☐ 主题  ☐ 风格  ✔ Submit →"," 请选择风格？","   1. 极简"," ❯ 2. "," Enter to select · Tab/Arrow keys to navigate · Esc to cancel"]
        var styled = plain
        styled[0] = " ← ☐ 主题  \u{1b}[7m☐ 风格\u{1b}[27m  ✔ Submit →"
        let question = try XCTUnwrap(Parser.parse(plain,styled))
        XCTAssertEqual(question.tabs?.firstIndex(where: \.active),1)
    }

    func testIslandElapsedTimeTracksEachToolInvocation() {
        let now = Date(timeIntervalSince1970:1000)
        var first = WorkAttributes.ContentState(phase:.tool,detail:"运行测试")
        first.trackAction("one",timestamp:995000,previous:nil,now:now)
        XCTAssertEqual(first.startedAt,now.addingTimeInterval(-5))
        var repeatPoll = WorkAttributes.ContentState(phase:.tool,detail:"运行测试")
        repeatPoll.trackAction("one",timestamp:nil,previous:first,now:now)
        XCTAssertEqual(first.startedAt,repeatPoll.startedAt)
        var second = WorkAttributes.ContentState(phase:.tool,detail:"运行测试")
        second.trackAction("two",timestamp:nil,previous:repeatPoll,now:now)
        XCTAssertEqual(second.startedAt,now)
        var waiting = WorkAttributes.ContentState(phase:.question)
        waiting.trackAction(nil,timestamp:nil,previous:second,now:now)
        XCTAssertNil(waiting.startedAt)
    }

    func testWrappedMarkdownTableGrowsWithItsCells() throws {
        let detail = "直接保留 LaTeX 源码，默认用行内公式；网页交给 MathJax 或 KaTeX 渲染，演示文稿使用原生公式。"
        func table(_ text: String, width: CGFloat, type: DynamicTypeSize) throws -> UIImage {
            let source = "| 交付物 | 做法 |\n| --- | --- |\n| Markdown、文档、`.tex` | " + text + " |\n| PPTX / DOCX | " + text + " |\n| 图表 | 原生绘图 |"
            let projected = try XCTUnwrap(Conversation.call("projectMarkdown",[source,"/workspace","/workspace"]).toDictionary()?["blocks"] as? [[String:Any]])
            let blocks = try JSONDecoder().decode([MarkdownBlock].self, from:JSONSerialization.data(withJSONObject:projected))
            let block = try XCTUnwrap(blocks.first { $0.kind == "table" })
            let view = MarkdownSection(block:block, compact:false, existingFiles:[], root:"/workspace") { _ in }
                .frame(width:width).fixedSize(horizontal:false,vertical:true)
                .environment(\.dynamicTypeSize,type).background(Color.white)
            let renderer = ImageRenderer(content:view)
            renderer.scale = 2
            return try XCTUnwrap(renderer.uiImage)
        }
        let short = try table("原生公式",width:320,type:.large)
        let narrow = try table(detail,width:320,type:.large)
        let wider = try table(detail,width:390,type:.large)
        let larger = try table(detail,width:320,type:.xxxLarge)
        XCTAssertGreaterThan(narrow.size.height, short.size.height + 60)
        XCTAssertGreaterThan(narrow.size.height, wider.size.height)
        XCTAssertGreaterThan(larger.size.height, narrow.size.height)
        let shot = XCTAttachment(image:narrow)
        shot.name = "窄屏中文 Markdown 表格"; shot.lifetime = .keepAlways; add(shot)
    }

    func testLaunchCoverInLightAndDark() throws {
        XCTAssertEqual(Bundle.main.infoDictionary?["UILaunchStoryboardName"] as? String,"LaunchScreen")
        func title(in view: UIView) -> UILabel? {
            if let label = view as? UILabel { return label }
            return view.subviews.lazy.compactMap(title(in:)).first
        }
        for style: UIUserInterfaceStyle in [.light,.dark] {
            let vc = try XCTUnwrap(UIStoryboard(name:"LaunchScreen",bundle:.main).instantiateInitialViewController())
            vc.overrideUserInterfaceStyle = style
            vc.loadViewIfNeeded()
            vc.view.frame = CGRect(x:0,y:0,width:393,height:852)
            vc.view.layoutIfNeeded()
            let label = try XCTUnwrap(title(in:vc.view))
            XCTAssertEqual(label.text,"Claude Remote")
            let traits = vc.traitCollection
            func white(_ color: UIColor) -> CGFloat {
                var w: CGFloat = -1
                XCTAssertTrue(color.resolvedColor(with:traits).getWhite(&w,alpha:nil))
                return w
            }
            XCTAssertEqual(white(label.textColor),style == .dark ? 1 : 0,accuracy:0.001)
            XCTAssertEqual(white(try XCTUnwrap(vc.view.backgroundColor)),style == .dark ? 0 : 1,accuracy:0.001)
            let image = UIGraphicsImageRenderer(bounds:vc.view.bounds).image { ctx in vc.view.layer.render(in:ctx.cgContext) }
            let attachment = XCTAttachment(image:image)
            attachment.name = style == .dark ? "开屏深色" : "开屏浅色"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }
    func testMathDecodingAndNativeRasterization() async throws {
        let tex = #"\frac{1}{2}\sum_{i=1}^{n}x_i"#
        let message = Event(raw:["id":"a","kind":"assistant","text":"值 $x^2$，费用 $100 到 $200。\n\n\\["+tex+"\\]\n\n`$not_math$`"])
        let rows = try Conversation.rows([message],active:false,fold:true,overrides:[:],background:"",busy:false,cwd:"/workspace/claude")
        let blocks = try XCTUnwrap(rows.first?.blocks)
        XCTAssertEqual(blocks.first?.runs.filter { $0.math == true }.map(\.text),["x^2"])
        XCTAssertEqual(blocks.first { $0.kind == "math" }?.runs.first?.text,tex)
        XCTAssertFalse(blocks.last?.runs.contains { $0.math == true } ?? true)
        for dark in [false,true] {
            let result = await Formula.render(tex,display:true,size:17,scale:3,dark:dark)
            let image = try XCTUnwrap(result.image)
            XCTAssertGreaterThan(image.size.width,20)
            XCTAssertGreaterThan(image.size.height,17)
            let cg = try XCTUnwrap(image.cgImage)
            var pixels = [UInt8](repeating:0,count:cg.width*cg.height*4)
            let context = try XCTUnwrap(CGContext(data:&pixels,width:cg.width,height:cg.height,bitsPerComponent:8,bytesPerRow:cg.width*4,space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(cg,in:CGRect(x:0,y:0,width:cg.width,height:cg.height))
            let opaque = stride(from:0,to:pixels.count,by:4).filter { pixels[$0+3] > 220 }
            XCTAssertGreaterThan(opaque.count,20)
            if let first = opaque.first { XCTAssertEqual(pixels[first] > 128,dark) }
        }
    }
    func testMixedAttachmentsAndDraftRemovalBoundary() throws {
        let root = "/workspace/p", base = root+"/.tmp/"
        let paths = ["a.png","report.pdf","b.jpeg"].map { base+$0 }
        let text = try Conversation.call("messageWithAttachments",["说明",paths.map { ["path":$0] }]).toString() ?? ""
        let parsed = try XCTUnwrap(Conversation.call("attachmentPresentation",[text,root]).toDictionary())
        XCTAssertEqual(parsed["body"] as? String,"说明")
        let files = try XCTUnwrap(parsed["files"] as? [[String:Any]])
        XCTAssertEqual(files.compactMap { $0["displayName"] as? String },["图片1","report.pdf","图片2"])
        XCTAssertEqual(files.compactMap { $0["path"] as? String },paths)
        XCTAssertEqual(try Remote.draftDeleteRequest(paths[0],root:root)["name"] as? String,"a.png")
        for invalid in ["/workspace/other/.tmp/a.png",root+"/project.pdf",base+"../x",base+"sub/x",base] {
            XCTAssertThrowsError(try Remote.draftDeleteRequest(invalid,root:root))
        }
        XCTAssertEqual(fileSymbol("CLAUDE.md"),"doc.text")
        XCTAssertEqual(fileSymbol("archive.zip"),"archivebox")
    }
}
