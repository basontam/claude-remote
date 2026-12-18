import SwiftUI

struct SavedChoices: Codable {
    let date: Date
    let scope, model: String?
    let choices: [String]
    let types: [String?]
    func usable(_ field: String, _ view: Screen) -> Bool {
        let age = -date.timeIntervalSinceNow
        guard age >= 0, age < 30*86400, view.phase == "idle", (view.openMenuField ?? "").isEmpty,
              !choices.isEmpty, choices.count <= 24, types.isEmpty || types.count == choices.count,
              scope == nil || view.catalogScope == nil || scope == view.catalogScope else { return false }
        return field != "effort" || view.model == model
    }
}

struct ChoiceMenu {
    let saved: SavedChoices
    let cached: Bool
    let suggested: Bool
    let checked: Int?
    var checkedModelType: String? {
        guard field == "model", let checked, types.indices.contains(checked) else { return nil }
        return types[checked]
    }
    let token: String
    let field: String
    let revision: String
    let choices: [String]
    let types: [String?]
    let nav: [Int]
    let total: Int?
    let prior: String?
    static func preview(_ field: String, view: Screen, token: String) -> ChoiceMenu {
        // Cold start has no verified catalog. Resolve a suggestion against live labels only on submit.
        let choices = field == "effort" ? ["low","medium","high","xhigh","max"] : [
            "Default","Opus 5.5","Fable 5.2","Sonnet 5.5","Haiku 5.5","Fable 5.1","Haiku 4.5",
            "Sonnet 5","Opus 5","Fable 5","Opus 4.8","Opus 4.7","Opus 4.6","Sonnet 4.6"
        ]
        let saved = SavedChoices(date:Date(),scope:nil,model:view.model,choices:choices,types:[])
        return ChoiceMenu(saved,field:field,token:token,suggested:true)
    }
    init(_ local: SavedChoices, field: String, token: String, suggested: Bool = false) {
        self.suggested = suggested; checked = nil
        self.field = field; self.token = token; saved = local; cached = true
        choices = local.choices; types = local.types
        revision = ""; nav = []; total = nil; prior = nil
    }
    init(_ raw: [String: Any], field: String, view: Screen, token: String) throws {
        guard let menu = raw["menu"] as? [String: Any], let revision = menu["revision"] as? String, !revision.isEmpty,
              let choices = menu["choices"] as? [String], !choices.isEmpty else { throw RemoteError("远端选项目录无效") }
        self.field = field; self.revision = revision; self.choices = choices
        types = (menu["modelTypes"] as? [Any] ?? []).map { $0 as? String }
        cached = false; suggested = false; self.token = token
        checked = menu["checked"] as? Int
        saved = SavedChoices(date:Date(),scope:raw["scope"] as? String ?? view.catalogScope,
                             model:raw["model"] as? String ?? view.model,choices:choices,types:types)
        nav = raw["navIndices"] as? [Int] ?? []; total = raw["totalNav"] as? Int; prior = raw["priorReceipt"] as? String
    }
    func resolve(_ index: Int, in live: ChoiceMenu) -> Int? {
        guard token == live.token, field == live.field, choices.indices.contains(index),
              field != "effort" || live.saved.model == saved.model else { return nil }
        guard suggested else { return choices == live.choices && types == live.types ? index : nil }
        let label = choices[index]
        guard field == "model" else { return live.choices.firstIndex(of:label) }
        if label == "Default" {
            return live.choices.firstIndex(of:label) ?? live.choices.firstIndex(of:"Default (recommended)")
        }
        // A default or custom alias can point to the same version as a dedicated model row.
        let version = normalized(label)
        let family = String(version.prefix { $0 != " " })
        let matches = live.choices.indices.filter {
            let row = normalized(live.choices[$0])
            return (row == version || row == family) && live.modelName(at:$0) == version
        }
        return matches.count == 1 ? matches[0] : nil
    }
    func title(at index: Int) -> String {
        let label = choices[index]
        guard field == "model", types.indices.contains(index), let type = types[index],
              !type.isEmpty, normalized(label) != normalized(type) else { return label }
        if normalized(type).hasPrefix(normalized(label) + " ") { return type }
        return "\(label) · \(type)"
    }
    private func normalized(_ value: String) -> String {
        value.lowercased().replacingOccurrences(of:"^claude[ -]",with:"",options:.regularExpression)
            .replacingOccurrences(of:"[. -]+",with:" ",options:.regularExpression)
    }
    private func modelName(at index: Int) -> String {
        normalized(types.indices.contains(index) ? types[index] ?? choices[index] : choices[index])
    }
    func isCurrent(_ index: Int, in view: Screen) -> Bool {
        if field == "effort" { return cached && view.effort == choices[index] }
        if !cached { return checked == index }
        guard let model = view.model, !choices[index].hasPrefix("Default") else { return false }
        let name = normalized(model)
        return modelName(at:index) == name && choices.indices.filter { modelName(at:$0) == name }.count == 1
    }
    func confirmedChange(_ index: Int, from before: Screen, to after: Screen) -> Bool {
        guard after.phase == "idle", let generation = before.generation, generation == after.generation,
              let newModel = after.model else { return false }
        if field == "effort" {
            guard before.model == newModel, let old = before.effort, old != choices[index],
                  after.effort == choices[index], let at = after.effortSampledAt else { return false }
            return at > (before.effortSampledAt ?? 0)
        }
        guard let oldModel = checkedModelType ?? before.model else { return false }
        return normalized(oldModel) != normalized(newModel) && modelName(at:index) == normalized(newModel)
    }
    func arguments(_ index: Int?) -> [String: Any] {
        var args: [String: Any] = ["field":field,"revision":revision,"includeSnapshot":index != nil]
        args["priorReceipt"] = prior
        if let index {
            args["index"] = index; args["expectedLabel"] = choices[index]; args["totalChoices"] = choices.count
            if types.indices.contains(index) { args["expectedModelType"] = types[index] }
            args["checkedModelType"] = checkedModelType
            if nav.indices.contains(index) { args["targetNav"] = nav[index] }
            args["totalNav"] = total
        }
        return args
    }
}

struct ControlsView: View {
    @ObservedObject var chat: ChatState
    @Environment(\.dismiss) private var dismiss
    @State private var menu: ChoiceMenu?
    @State private var highRisk = false
    @State private var busy = false
    @State private var pendingChoice: String?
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
    private var openField: String? { chat.snapshot.settingMenu }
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
                if busy { ProgressView(pendingChoice.map { "正在切换至 \($0)…" } ?? "正在读取远端选项…") }
                if !issue.isEmpty { Text(issue).foregroundStyle(.red) }
                if let menu {
                    Section(menu.field == "model" ? "选择模型" : "选择推理强度") {
                        ForEach(menu.choices.indices, id: \.self) { i in
                            Button(menu.title(at:i)) { finish(menu, i) }
                        }
                    }.disabled(!canChange)
                    if menu.suggested {
                        Text("常用选项，提交时核对当前会话支持的选项。").font(.footnote).foregroundStyle(.secondary)
                    }
                    if menu.cached {
                        Button("刷新选项") { open(menu.field,adoptOnly:false,refresh:true) }.disabled(!canChange || !idle)
                    }
                    Button("取消选择") { finish(menu, nil) }.disabled(!canChange)
                } else {
                    Section {
                        ForEach(["model","effort"], id: \.self) { field in
                            let value = field == "model" ? modelTitle : chat.snapshot.view.effort
                            Button {
                                open(field,adoptOnly:openField == field)
                            } label: {
                                LabeledContent(field == "model" ? "模型" : "推理强度", value: value ?? "选择")
                            }
                            .disabled(!canChange || (!idle && openField != field))
                            .accessibilityIdentifier("control-" + field)
                            .accessibilityValue(value ?? "选择")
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
            .onAppear { if let field = openField { open(field,adoptOnly:true) } }
            .interactiveDismissDisabled(menu != nil || busy)
            .alert("允许 Claude 完全访问？", isPresented: $highRisk) {
                Button("启用完全访问", role: .destructive) { setMode("bypassPermissions") }
                Button("取消", role: .cancel) {}
            } message: { Text("此会话中的工具操作可以跳过权限询问。") }
        }
    }
    private func key(_ field: String) -> String {
        let model = field == "effort" ? (chat.snapshot.view.model ?? chat.row.id) : ""
        return "session-options-v1.\(chat.remote.hostID).\(field).\(model)"
    }
    private func cachedMenu(_ field: String, token: String) -> ChoiceMenu? {
        guard let bytes = UserDefaults.standard.data(forKey:key(field)),
              let local = try? JSONDecoder().decode(SavedChoices.self,from:bytes),
              local.usable(field,chat.snapshot.view) else { return nil }
        return ChoiceMenu(local,field:field,token:token)
    }
    private var modelTitle: String? {
        let view = chat.snapshot.view
        guard let model = view.model, !model.contains(where: { $0.isNumber }),
              let token = chat.proof?.token, let local = cachedMenu("model",token:token),
              local.saved.scope == view.catalogScope,
              let index = local.choices.firstIndex(of:model),
              local.choices.lastIndex(of:model) == index else { return view.model }
        return local.title(at:index)
    }
    private func open(_ field: String, adoptOnly: Bool, refresh: Bool = false) {
        guard canChange, let token = chat.proof?.token else { return }
        let cacheKey = key(field)
        if !adoptOnly, !refresh {
            issue = ""
            menu = cachedMenu(field,token:token) ?? ChoiceMenu.preview(field,view:chat.snapshot.view,token:token)
            return
        }
        action { proof in
            let data = try await chat.remote.control("open",chat.row.id,proof,["field":field,"adoptOnly":adoptOnly])
            guard chat.proof?.token == token else { throw RemoteError("会话连接已变化") }
            let live = try ChoiceMenu(data,field:field,view:chat.snapshot.view,token:token)
            menu = live
            if let bytes = try? JSONEncoder().encode(live.saved) { UserDefaults.standard.set(bytes,forKey:cacheKey) }
        }
    }
    private func action(choice: String? = nil, verified: ((Screen) -> Bool)? = nil, _ operation: @escaping @MainActor (BindingProof) async throws -> Void) {
        guard canChange, let proof = chat.proof else { return }
        busy = true; issue = ""; pendingChoice = choice
        Task {
            defer { busy = false; pendingChoice = nil }
            do { try await operation(proof) } catch {
                let reason = error.localizedDescription
                guard chat.proof?.token == proof.token else { return }
                if let state = try? await chat.remote.snapshot(chat.row.id,proof) {
                    guard chat.proof?.token == proof.token else { return }
                    chat.snapshot = state
                    if reason.hasPrefix("未收到此次会话级切换的回执"), verified?(state.view) == true { return }
                }
                issue = chat.snapshot.view.openMenuField?.isEmpty == false ? reason + "。可重新打开远端选项继续选择。" : reason
            }
        }
    }
    private func finish(_ current: ChoiceMenu, _ index: Int?, closing: Bool = false) {
        if current.cached && index == nil {
            menu = nil
            if closing { dismiss() }
            return
        }
        guard chat.proof?.token == current.token else { menu = nil; issue = "会话连接已变化，请重新选择。"; return }
        guard canChange else { return }
        let before = chat.snapshot.view
        menu = nil
        if current.cached, let index, current.isCurrent(index,in:before) { issue = ""; return }
        var submitted: (ChoiceMenu,Int)?
        action(choice:index.map { current.title(at:$0) }, verified:{ after in
            guard let (actual, target) = submitted else { return false }
            return actual.confirmedChange(target,from:before,to:after)
        }) { proof in
            guard let (actual, target) = try await prepare(current,index,proof) else { return }
            let remote = chat.remote, sid = chat.row.id
            let result: [String:Any]
            if let target, actual.cached || !actual.isCurrent(target,in:before) {
                submitted = (actual,target)
                if actual.cached, let scope = actual.saved.scope {
                    var args: [String:Any] = ["field":actual.field,"label":actual.choices[target],"scope":scope,
                                              "choices":actual.choices,"includeSnapshot":true]
                    if actual.field == "effort" { args["model"] = actual.saved.model }
                    if !actual.types.isEmpty { args["modelTypes"] = actual.types }
                    let cacheKey = key(actual.field)
                    do {
                        result = try await remote.control("select",sid,proof,args)
                    } catch {
                        if error.localizedDescription.hasPrefix("远端选项已更新") {
                            UserDefaults.standard.removeObject(forKey:cacheKey)
                        }
                        throw error
                    }
                } else {
                    result = try await remote.control("apply",sid,proof,actual.arguments(target))
                }
                guard let receipt = result["receipt"] as? String, !receipt.isEmpty,
                      actual.field != "effort" || receipt == actual.choices[target] else {
                    throw RemoteError("远端回执已变化，请重新核对")
                }
            } else {
                result = try await remote.control("cancel",sid,proof,actual.arguments(nil))
            }
            let next = try await chat.remote.afterSetting(result,chat.row.id,proof)
            guard chat.proof?.token == proof.token else { return }
            chat.snapshot = next
            if closing { dismiss() }
        }
    }
    private func prepare(_ current: ChoiceMenu, _ index: Int?, _ proof: BindingProof) async throws -> (ChoiceMenu,Int?)? {
        guard current.cached, let index else { return (current,index) }
        let remote = chat.remote, sid = chat.row.id
        let view = chat.snapshot.view, field = current.field
        guard current.saved.usable(field,view) else { throw RemoteError("会话状态已变化，请重新选择") }
        if let scope = current.saved.scope, !scope.isEmpty, scope == view.catalogScope { return (current,index) }
        let cacheKey = key(field)
        let data = try await remote.control("open",sid,proof,["field":field])
        let live = try ChoiceMenu(data,field:field,view:view,token:proof.token)
        guard chat.proof?.token == proof.token else { throw RemoteError("会话连接已变化") }
        if let bytes = try? JSONEncoder().encode(live.saved) { UserDefaults.standard.set(bytes,forKey:cacheKey) }
        guard let resolved = current.resolve(index,in:live) else {
            menu = live
            issue = "当前会话的选项不同，请从实际列表中选择。"
            return nil
        }
        return (live,resolved)
    }
    private func setMode(_ mode: String) {
        action(choice:modes[mode] ?? mode) { proof in
            let result = try await chat.remote.control("set-mode", chat.row.id, proof, ["targetMode":mode, "expectedMode":chat.snapshot.view.mode ?? "", "confirmedHighRisk":mode == "bypassPermissions", "includeSnapshot":true])
            let next = try await chat.remote.afterSetting(result,chat.row.id,proof)
            guard chat.proof?.token == proof.token else { return }
            chat.snapshot = next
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
