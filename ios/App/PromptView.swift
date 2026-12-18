import SwiftUI
import JavaScriptCore

struct Prompt: Decodable {
    struct Option: Decodable, Identifiable {
        var id: Int { index }
        let index: Int
        let label: String
        let freeText: Bool
        let isSubmit, checked, selected: Bool?
        let description: String?
    }
    struct Tab: Decodable { let label: String; let active, done: Bool }
    struct Display: Decodable { let title: String; let summaryLines, detailLines: [String] }
    struct Pair: Decodable { let yes, no: Int; let yesLabel, noLabel: String }
    let tabs: [Tab]?
    let badge, id, signature: String
    let display: Display
    let pair: Pair?
    let recommended: [Int]
    let options: [Option]
    let selectedIndex: Int
    let canCancel, multiSelect: Bool
    let isSubmitTab: Bool?
    var reviewing: Bool { isSubmitTab == true && !multiSelect && options.contains { $0.isSubmit == true } }
    var choices: [Option] {
        options.filter { !$0.freeText && $0.isSubmit != true &&
            !(reviewing && canCancel && ["cancel","取消"].contains($0.label.lowercased())) }
    }
}

@MainActor enum Parser {
    static func value(_ lines: [String], _ styled: [String] = []) -> JSValue? {
        guard !lines.isEmpty, let value = try? Conversation.call("questionFromScreen", [lines,styled]), !value.isNull else { return nil }
        return value
    }
    static func parse(_ lines: [String], _ styled: [String] = []) -> Prompt? {
        guard let dict = value(lines,styled)?.toDictionary(), let data = try? JSONSerialization.data(withJSONObject: dict) else { return nil }
        return try? JSONDecoder().decode(Prompt.self, from: data)
    }
}

struct PromptView: View {
    @ObservedObject var chat: ChatState
    @State private var answer = ""
    var body: some View {
        if let q = Parser.parse(chat.snapshot.promptLines,chat.snapshot.promptStyledLines) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Label(q.badge, systemImage: q.multiSelect ? "checklist" : "questionmark.bubble").foregroundStyle(.secondary)
                    Spacer()
                    if let tabs = q.tabs, tabs.count > 1, let i = tabs.firstIndex(where: \.active) {
                        Menu("\(i + 1) / \(tabs.count) · \(tabs[i].label)") {
                            ForEach(tabs.indices,id: \.self) { tab in
                                Button(tabs[tab].label) { respond(q,"gotoTab",tab) }.disabled(i == tab)
                            }
                        }
                    }
                }.font(.caption.weight(.medium))
                Text(q.display.title).font(.headline).accessibilityAddTraits(.isHeader)
                if !q.display.summaryLines.isEmpty { Text(q.display.summaryLines.joined(separator: "\n")).font(.callout).textSelection(.enabled) }
                if !q.display.detailLines.isEmpty {
                    DisclosureGroup("查看命令或代码") { SelectableCode(text: q.display.detailLines.joined(separator: "\n")) }.font(.callout)
                }
                if let pair = q.pair {
                    HStack {
                        Button(pair.noLabel) { respond(q,"select",pair.no) }.buttonStyle(.bordered)
                        Button(pair.yesLabel) { respond(q,"select",pair.yes) }.buttonStyle(.borderedProminent)
                    }
                } else {
                    ForEach(q.choices) { o in
                        let on = q.multiSelect ? o.checked == true : o.selected == true
                        Button { respond(q,q.multiSelect ? "toggle" : "select",o.index) } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 10) {
                                Image(systemName: q.multiSelect ? (on ? "checkmark.square.fill" : "square") : (on ? "inset.filled.circle" : "circle")).foregroundStyle(.tint)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(o.label).foregroundStyle(.primary)
                                    if let detail = o.description, !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(.secondary) }
                                }
                                Spacer(minLength: 4)
                                if !q.multiSelect && q.recommended.contains(o.index) && o.label.range(of: "推荐|recommended", options:[.caseInsensitive,.regularExpression]) == nil {
                                    Text("推荐").font(.caption).foregroundStyle(.secondary)
                                }
                            }.frame(minHeight: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityValue(on ? "已选中" : "未选中").accessibilityIdentifier("question-option-\(o.index)")
                    }
                }
                ForEach(q.options.filter(\.freeText)) { option in
                    HStack {
                        TextField(option.label, text: $answer, axis: .vertical).textFieldStyle(.roundedBorder)
                        Button("发送") { respond(q,"text",option.index) }.disabled(answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                HStack {
                    if q.canCancel && q.pair == nil { Button("取消") { respond(q,"cancel") } }
                    Spacer()
                    let submits = q.options.filter { $0.isSubmit == true && !$0.freeText }
                    ForEach(submits) { o in
                        Button(q.reviewing ? "提交答案" : o.label) { respond(q,"submit",o.index) }
                            .buttonStyle(.borderedProminent)
                    }
                    if q.multiSelect && submits.isEmpty { Button("提交选择") { respond(q,"submit") }.buttonStyle(.borderedProminent) }
                }
                if let tabs = q.tabs, tabs.count > 1, let i = tabs.firstIndex(where: \.active) {
                    HStack {
                        Button("上一题", systemImage:"chevron.left") { respond(q,"prevTab") }.disabled(i == 0)
                        Spacer()
                        if !q.reviewing && i + 1 < tabs.count { Button("跳过此题") { respond(q,"skip") } }
                        Spacer()
                        Button("下一题",systemImage:"chevron.right") { respond(q,"nextTab") }.disabled(i + 1 == tabs.count)
                    }
                }
            }.padding().background(Color(uiColor:.secondarySystemBackground), in: RoundedRectangle(cornerRadius:14))
                .disabled(!(chat.snapshot.exclusive || chat.snapshot.view.canControl == true) || chat.working)
                .onChange(of:q.id) { _,_ in answer = "" }
        } else if chat.snapshot.unparsedPrompt {
            VStack(alignment:.leading,spacing:10) {
                Text("远端终端正在等待选择或确认").font(.headline)
                if !chat.snapshot.promptLines.isEmpty {
                    SelectableCode(text:chat.snapshot.promptLines.joined(separator:"\n"))
                }
                HStack {
                    Button("跳过") { fallback("\u{1b}") }
                    Button("刷新") { chat.act { chat.snapshot = try await chat.remote.snapshot(chat.row.id,$0) } }
                    Spacer()
                    Button("确认") { fallback("\r") }.buttonStyle(.borderedProminent)
                }.buttonStyle(.bordered)
            }.padding().frame(maxWidth:.infinity,alignment:.leading)
                .background(Color(uiColor:.secondarySystemBackground),in:RoundedRectangle(cornerRadius:14))
                .disabled(chat.working || !(chat.snapshot.exclusive || chat.snapshot.view.canControl == true))
        } else {
            DisclosureGroup("查看远端提示") { SelectableCode(text: chat.snapshot.promptLines.joined(separator:"\n")) }
        }
    }
    private func fallback(_ key: String) {
        let shown = chat.snapshot
        chat.act { proof in
            let fresh = try await chat.exclusiveControl(proof)
            chat.snapshot = fresh
            chat.snapshot = try await chat.remote.fallbackKey(key,shown:shown,fresh:fresh,proof:proof,sid:chat.row.id)
        }
    }
    private func respond(_ q: Prompt, _ type: String, _ index: Int = -1) {
        let text = answer, shownGeneration = chat.snapshot.view.generation
        chat.act { proof in
            let initial = try await chat.exclusiveControl(proof)
            guard let generation = initial.view.generation, !generation.isEmpty, initial.approvals.isEmpty,
                  generation == shownGeneration, Parser.parse(initial.promptLines,initial.promptStyledLines)?.signature == q.signature else { throw RemoteError("问题已更新，请重新选择") }
            let state = try await chat.remote.answer(q, action:type, index:index, text:text, initial:initial, proof:proof, sid:chat.row.id)
            chat.snapshot = state
            if type == "text" || Parser.parse(state.promptLines,state.promptStyledLines)?.id != q.id { answer = "" }
        }
    }
}

extension Remote {
    @MainActor func fallbackKey(_ key: String, shown: Snapshot, fresh: Snapshot, proof: BindingProof, sid: String) async throws -> Snapshot {
        guard ["\r","\u{1b}"].contains(key), fresh.exclusive, fresh.unparsedPrompt,
              let generation = shown.view.generation, !generation.isEmpty, fresh.view.generation == generation,
              fresh.view.phase == shown.view.phase, fresh.promptLines == shown.promptLines,
              fresh.promptStyledLines == shown.promptStyledLines, bindings[sid.lowercased()]?.token == proof.token,
              Parser.parse(fresh.promptLines,fresh.promptStyledLines) == nil
        else { throw RemoteError("远端提示已变化，请核对后再操作") }
        _ = try await SSH.shared.run("input",[owner,proof.token,key])
        try await Task.sleep(for:.milliseconds(220))
        return try await snapshot(sid,proof)
    }

    @MainActor func answer(_ shown: Prompt, action: String, index: Int, text: String, initial: Snapshot, proof: BindingProof, sid: String) async throws -> Snapshot {
        guard let generation = initial.view.generation, !generation.isEmpty, initial.exclusive, initial.approvals.isEmpty,
              Parser.parse(initial.promptLines,initial.promptStyledLines)?.signature == shown.signature, let input = Parser.value(initial.promptLines,initial.promptStyledLines),
              let steps = try Conversation.call("buildPromptKeystrokes",[input,["type":action,"index":index,"text":text] as [String:Any]]).toArray() as? [[String:Any]], !steps.isEmpty
        else { throw RemoteError("当前选项不可提交") }
        func fresh() async throws -> Snapshot {
            let state = try await snapshot(sid,proof)
            guard state.exclusive, state.view.generation == generation else { throw RemoteError("会话已更换或正在共享") }
            return state
        }
        var navigated = false
        for step in steps {
            guard let data = step["data"] as? String else { throw RemoteError("输入步骤无效") }
            try await Task.sleep(for:.milliseconds(step["delayMs"] as? Int ?? 0))
            let arrow = ["\u{1b}[A","\u{1b}[B"].contains(data)
            if navigated && !arrow && ["select","toggle","text","submit"].contains(action) {
                let state = try await fresh()
                let expected = action == "submit" ? shown.options.first(where: { $0.isSubmit == true })?.index : index
                guard state.approvals.isEmpty, let q = Parser.parse(state.promptLines,state.promptStyledLines), q.id == shown.id, q.selectedIndex == expected else { throw RemoteError("选项位置已变化，请核对后提交") }
                navigated = false
            }
            _ = try await SSH.shared.run("input",[owner,proof.token,data])
            if arrow { navigated = true }
        }
        for attempt in 0..<5 {
            try await Task.sleep(for:.milliseconds(170))
            let state = try await fresh()
            if Parser.parse(state.promptLines,state.promptStyledLines)?.signature != shown.signature { return state }
            if attempt == 1, ["nextTab","prevTab","skip"].contains(action),
               steps.contains(where: { ["\u{1b}[C","\u{1b}[D"].contains($0["data"] as? String ?? "") }),
               state.approvals.isEmpty {
                _ = try await SSH.shared.run("input",[owner,proof.token,action == "prevTab" ? "\u{1b}[Z" : "\t"])
            }
        }
        throw RemoteError("远端问题仍未变化，请核对结果")
    }
}
