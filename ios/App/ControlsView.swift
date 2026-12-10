import SwiftUI

private struct ChoiceMenu {
    let field: String
    let revision: String
    let choices: [String]
    let types: [String]
    let nav: [Int]
    let total: Int?
    let prior: String?
    init(_ raw: [String: Any], field: String) throws {
        guard let menu = raw["menu"] as? [String: Any], let revision = menu["revision"] as? String, !revision.isEmpty,
              let choices = menu["choices"] as? [String], !choices.isEmpty else { throw RemoteError("远端选项目录无效") }
        self.field = field; self.revision = revision; self.choices = choices
        types = menu["modelTypes"] as? [String] ?? []
        nav = raw["navIndices"] as? [Int] ?? []; total = raw["totalNav"] as? Int; prior = raw["priorReceipt"] as? String
    }
    func arguments(_ index: Int?) -> [String: Any] {
        var args: [String: Any] = ["field":field,"revision":revision,"includeSnapshot":index != nil]
        args["priorReceipt"] = prior
        if let index {
            args["index"] = index; args["expectedLabel"] = choices[index]; args["totalChoices"] = choices.count
            if types.indices.contains(index) { args["expectedModelType"] = types[index] }
            if nav.indices.contains(index) { args["targetNav"] = nav[index] }
            args["totalNav"] = total
        }
        return args
    }
}

struct ControlsView: View {
    @ObservedObject var chat: ChatState
    var resumeField: String? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var menu: ChoiceMenu?
    @State private var highRisk = false
    @State private var busy = false
    @State private var issue = ""
    @EnvironmentObject private var connection: SSHConnection
    private var statusReason: String? {
        if connection.remote !== chat.remote || connection.status != .connected { return "主机未连接，重新连接后可修改会话设置。" }
        if let conflict = chat.conflict { return conflict.reason }
        if chat.proof == nil || chat.snapshot.view.phase == nil {
            if !chat.issue.isEmpty { return chat.issue }
            return chat.proof == nil ? "正在等待接回会话终端。" : "正在读取远端会话状态。"
        }
        if !(chat.snapshot.exclusive || chat.snapshot.view.canControl == true) { return "其他客户端正在使用终端，释放输入权后可修改设置。" }
        return nil
    }
    private var canChange: Bool { statusReason == nil && !busy }
    private var openField: String? { chat.snapshot.view.openMenuField }
    private var idle: Bool { chat.snapshot.view.phase == "idle" }
    private var phaseHint: String? {
        if statusReason != nil || idle || menu != nil { return nil }
        if openField == "model" { return "远端已打开模型菜单，点“模型”继续选择。" }
        if openField == "effort" { return "远端已打开推理强度菜单，点“推理强度”继续选择。" }
        switch chat.snapshot.view.phase {
        case "busy": return "Claude 正在工作，本轮结束后可修改设置。"
        case "approval", "menu": return "请先在聊天中处理远端的待确认事项。"
        case "draft": return "终端有未提交的输入，处理后可修改设置。"
        default: return "等待远端终端空闲后可修改设置。"
        }
    }
    private let modes = ["default":"默认","manual":"手动审批","acceptEdits":"接受编辑","plan":"计划","auto":"自动","bypassPermissions":"完全访问","dontAsk":"免询问"]
    var body: some View {
        NavigationStack {
            Form {
                if let hint = statusReason ?? phaseHint { Text(hint).foregroundStyle(.secondary) }
                if busy { ProgressView("正在读取远端回执…") }
                if !issue.isEmpty { Text(issue).foregroundStyle(.red) }
                if let menu {
                    Section(menu.field == "model" ? "选择模型" : "选择推理强度") {
                        ForEach(menu.choices.indices, id: \.self) { i in
                            Button(menu.choices[i]) { finish(menu, i) }
                        }
                    }.disabled(!canChange)
                    Button("取消选择") { finish(menu, nil) }.disabled(!canChange)
                } else {
                    Section {
                        ForEach(["model","effort"], id: \.self) { field in
                            Button {
                                open(field,adoptOnly:openField == field)
                            } label: {
                                LabeledContent(field == "model" ? "模型" : "推理强度", value: (field == "model" ? chat.snapshot.view.model : chat.snapshot.view.effort) ?? "选择")
                            }
                            .disabled(!canChange || (!idle && openField != field))
                            .accessibilityIdentifier("control-" + field)
                            .accessibilityValue((field == "model" ? chat.snapshot.view.model : chat.snapshot.view.effort) ?? "选择")
                        }
                    }
                    Section("权限模式") {
                        ForEach(chat.snapshot.view.availableModes ?? ["default","acceptEdits","plan","auto","bypassPermissions"], id: \.self) { mode in
                            Button { if mode == "bypassPermissions" { highRisk = true } else { setMode(mode) } } label: {
                                HStack { Text(modes[mode] ?? mode); Spacer()
                                    if chat.snapshot.view.mode == mode { Image(systemName: "checkmark").accessibilityLabel("已选择") }
                                }
                            }
                        }
                    }.disabled(!canChange || !idle || chat.snapshot.view.canCycle == false)
                    if canChange && idle && chat.snapshot.view.canCycle == false {
                        Text("远端当前未提供权限模式切换。").foregroundStyle(.secondary)
                    }
                    QuotaSection(state:chat.snapshot)

                }
            }
            .navigationTitle("会话设置").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) {
                Button("完成") { if let menu, canChange { finish(menu, nil, closing: true) } else { dismiss() } }.disabled(busy)
            } }
            .onAppear { if let field = resumeField { open(field,adoptOnly:true) } }
            .interactiveDismissDisabled(menu != nil || busy)
            .alert("允许 Claude 完全访问？", isPresented: $highRisk) {
                Button("启用完全访问", role: .destructive) { setMode("bypassPermissions") }
                Button("取消", role: .cancel) {}
            } message: { Text("此会话中的工具操作可以跳过权限询问。") }
        }
    }
    private func open(_ field: String, adoptOnly: Bool) {
        action { proof in
            let data = try await chat.remote.control("open",chat.row.id,proof,["field":field,"adoptOnly":adoptOnly])
            menu = try ChoiceMenu(data,field:field)
        }
    }
    private func action(_ operation: @escaping @MainActor (BindingProof) async throws -> Void) {
        guard canChange, let proof = chat.proof else { return }
        busy = true; issue = ""
        Task {
            defer { busy = false }
            do { try await operation(proof) } catch {
                let reason = error.localizedDescription
                if let state = try? await chat.remote.snapshot(chat.row.id,proof) { chat.snapshot = state }
                issue = chat.snapshot.view.openMenuField?.isEmpty == false ? reason + "。可重新打开远端选项继续选择。" : reason
            }
        }
    }
    private func finish(_ current: ChoiceMenu, _ index: Int?, closing: Bool = false) {
        action { proof in
            defer { menu = nil }
            let result = try await chat.remote.control(index == nil ? "cancel" : "apply", chat.row.id, proof, current.arguments(index))
            if current.field == "effort", let index, result["receipt"] as? String != current.choices[index] { throw RemoteError("推理强度回执已变化，请重新核对") }
            chat.snapshot = try await chat.remote.snapshot(chat.row.id,proof)
            if closing { dismiss() }
        }
    }
    private func setMode(_ mode: String) {
        action { proof in
            _ = try await chat.remote.control("set-mode", chat.row.id, proof, ["targetMode":mode, "expectedMode":chat.snapshot.view.mode ?? "", "confirmedHighRisk":mode == "bypassPermissions"])
            chat.snapshot = try await chat.remote.snapshot(chat.row.id,proof)
        }
    }
}

struct QuotaSection: View {
    let state: Snapshot
    var body: some View {
        Section("上下文与额度") {
            if state.meters.isEmpty { Text("暂无用量快照").foregroundStyle(.secondary) }
            ForEach(state.meters) { meter in
                VStack(alignment:.leading,spacing:4) {
                    Gauge(value:meter.value,in:0...100) { Text(meter.label) } currentValueLabel: { Text(meter.value/100,format:.percent.precision(.fractionLength(0))) }
                    if let reset = meter.resetText, !reset.isEmpty { Text(reset).font(.caption).foregroundStyle(.secondary) }
                }
            }
            if !state.quotaSource.isEmpty {
                Text(state.quotaSource + (state.sampled > 0 ? " · "+Date(timeIntervalSince1970:state.sampled).formatted() : "")).font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}
