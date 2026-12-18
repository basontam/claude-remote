import SwiftUI

// Keep long replies in the outer scroll layout so an offscreen section needs no views.
struct TranscriptItem: Identifiable {
    struct ID: Hashable {
        let row: String
        let firstBlock: Int
    }
    let row: ConversationRow
    let blocks: Range<Int>
    let showsAuthor: Bool
    var id: ID { ID(row: row.id, firstBlock: blocks.lowerBound) }
    var isLast: Bool { blocks.upperBound == (row.blocks?.count ?? 0) }

    static func items(for rows: [ConversationRow]) -> [Self] {
        var items: [Self] = []
        var needsAuthor = true
        for row in rows {
            if row.kind == "user" { needsAuthor = true }
            let showsAuthor = needsAuthor && row.suppressAuthor != true && row.inProcess != true
                && ["process", "assistant", "live-work"].contains(row.kind)
            if showsAuthor { needsAuthor = false }
            let count = row.blocks?.count ?? 0
            if row.kind == "assistant" && row.inProcess != true && count > 12 {
                for start in stride(from: 0, to: count, by: 6) {
                    items.append(Self(row: row, blocks: start..<min(start + 6, count), showsAuthor: showsAuthor && start == 0))
                }
            } else {
                items.append(Self(row: row, blocks: 0..<count, showsAuthor: showsAuthor))
            }
        }
        return items
    }
}

struct TranscriptRow: View {
    let item: TranscriptItem
    private var row: ConversationRow { item.row }
    let existingFiles: Set<String>
    let root: String
    let chat: ChatState
    let copied: Bool
    let copyReply: () -> Void
    let toggleTurn: (String, Bool) -> Void
    let open: (FileReference) -> Void
    @ScaledMetric(relativeTo: .caption) private var authorMarkSize: CGFloat = 16
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if item.showsAuthor {
                Label {
                    Text("Claude").font(.subheadline.weight(.semibold))
                } icon: {
                    Image("ClaudeMark").renderingMode(.original).resizable().scaledToFit()
                        .frame(width: authorMarkSize, height: authorMarkSize)
                        .accessibilityHidden(true)
                }
            }
            switch row.kind {
            case "user":
                VStack(alignment: .trailing, spacing: 5) {
                    if !row.text.isEmpty {
                        Text(row.text).textSelection(.enabled).padding(.horizontal, 13).padding(.vertical, 9)
                            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
                            .accessibilityLabel("你，" + row.text)
                    }
                    ForEach(row.attachments ?? []) { file in
                        Button { open(file) } label: {
                            AttachmentLabel(path:file.path,chat:chat,title:file.displayName)
                        }.buttonStyle(.bordered)
                    }
                }.padding(.leading, 28).frame(maxWidth: .infinity, alignment: .trailing)
            case "assistant":
                VStack(alignment: .leading, spacing: 9) {
                    if let blocks = row.blocks {
                        ForEach(item.blocks, id: \.self) { index in
                            MarkdownSection(remote: chat.remote, block: blocks[index], compact: row.inProcess == true,
                                            existingFiles: existingFiles, root: root, open: open)
                        }
                    }
                    if item.isLast {
                        fileLinks(row.files?.filter { $0.isPDF || (row.inProcess != true && existingFiles.contains($0.existenceKey(root))) })
                    }
                }
                .padding(.leading, row.inProcess == true ? 10 : 0)
                .overlay(alignment: .leading) {
                    if row.inProcess == true { Rectangle().fill(.quaternary).frame(width: 2) }
                }
            case "process":
                Button { if let turn = row.turnId { toggleTurn(turn, row.expanded != true) } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "list.bullet")
                        Text(row.text)
                        Image(systemName: row.expanded == true ? "chevron.down" : "chevron.right").imageScale(.small)
                    }.font(.subheadline).padding(.vertical, 8)
                }.buttonStyle(.plain).foregroundStyle(.secondary).accessibilityIdentifier("turn-process")
            case "monitor":
                VStack(alignment: .leading, spacing: 5) {
                    Label(row.summary ?? "后台监控", systemImage: "waveform.path.ecg")
                        .font(.caption.weight(.medium)).foregroundStyle(.secondary)
                    Text(verbatim: row.text).font(.footnote).textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
            case "start", "thinking", "result":
                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 8) {
                        if let ref = row.files?.first(where: \.isPDF) {
                            Button { open(ref) } label: { Label(ref.label,systemImage:"doc.richtext") }
                        }
                        if let path = row.path { Text(verbatim: path).font(.caption.monospaced()).textSelection(.enabled) }
                        if !row.text.isEmpty { SelectableCode(text: row.text) }
                        if let patch = row.patch { SelectableCode(text: patch, diff: true) }
                        if let result = row.resultText { SelectableCode(text: result) }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: toolIcon)
                            .foregroundStyle(row.failed == true || row.isError == true ? Color.red : Color.secondary)
                        Text(row.badge ?? row.name ?? "工具").font(.caption.weight(.semibold))
                        Text(row.summary ?? row.text).lineLimit(2).font(.footnote).foregroundStyle(.secondary)
                        if let stat = row.diffStat, stat.added + stat.removed > 0 {
                            Text("+\(stat.added) −\(stat.removed)").font(.caption.monospacedDigit()).fixedSize()
                        }
                        if row.hasResult == true { Image(systemName: row.failed == true ? "xmark.circle" : "checkmark.circle").imageScale(.small) }
                    }.padding(.vertical, 5)
                }.tint(.secondary).accessibilityIdentifier("work-step")
            case "command-divider":
                if let detail = row.detail, !detail.isEmpty {
                    DisclosureGroup { SelectableCode(text: detail) } label: { commandLabel }
                } else { commandLabel }
            case "live-work", "live-agents":
                if let focus = row.focusPhrase, !focus.isEmpty {
                    Text(focus).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 10) {
                        if let headline = row.summaryHeadline, !headline.isEmpty { Text(headline).font(.callout) }
                        ForEach(row.liveAgents ?? [],id: \.key) { agent in
                            Label([agent.name,agent.activity ?? ""].filter { !$0.isEmpty }.joined(separator:" · "),systemImage:"person")
                        }
                        ForEach(row.liveShells ?? [],id: \.key) { shell in
                            Label(shell.label,systemImage:"terminal")
                            if !shell.command.isEmpty && shell.command != shell.label { SelectableCode(text:shell.command) }
                        }
                        if (row.liveShells ?? []).isEmpty, let count = row.shellCount, count > 0 { Text("\(count) 个后台终端") }
                        if let count = row.failedCount, count > 0 { Text("\(count) 项失败").foregroundStyle(.red) }
                        ForEach(Array((row.liveSteps ?? []).enumerated()), id: \.offset) { _, step in
                            HStack(alignment: .top) {
                                Image(systemName: step.failed == true ? "xmark.circle" : step.running == true ? "ellipsis.circle" : "checkmark.circle")
                                VStack(alignment: .leading, spacing: 4) {
                                    if !step.text.isEmpty { Text(step.text).textSelection(.enabled) }
                                    if let command = step.command, !command.isEmpty { Text(command).font(.footnote.monospaced()).textSelection(.enabled) }
                                }
                                if let ms = step.durationMs { Text(Duration.seconds(ms / 1000).formatted(.time(pattern: .minuteSecond))).font(.caption.monospacedDigit()) }
                            }
                        }
                    }.font(.callout).frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: row.shellOnly ? "terminal" : row.kind == "live-agents" ? "person.2" : "waveform").foregroundStyle(.tint)
                        Text(row.badge ?? "处理中").font(.caption.weight(.semibold)).fixedSize()
                        Text(row.summary ?? row.text).font(.footnote).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                        let ts = row.shellOnly ? row.shellStartedAt : row.kind == "live-agents" ? row.agentStartedAt : row.cmdStartedAt
                        CommandClock(timestamp: ts).id((row.activeToolName ?? "") + (row.runningCmd ?? "") + String(ts ?? 0))
                        if let count = row.liveSteps?.count, count > 1 { Text("\(count)步").font(.caption2).fixedSize() }
                    }
                }.padding(10).background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityIdentifier("live-work")
            default:
                Label(row.name ?? (row.kind == "notice" ? "会话提示" : row.kind), systemImage: "info.circle").font(.caption).foregroundStyle(.secondary)
                Text(row.text).textSelection(.enabled)
            }
            let hasReply = item.isLast && row.kind == "assistant" && row.liveProse != true && !row.text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
            if item.isLast && (row.turnStats != nil || (hasReply && row.inProcess != true)) {
                VStack(alignment:.leading,spacing:0) {
                    Divider()
                    HStack(spacing:8) {
                        if hasReply {
                            Button(action:copyReply) {
                                Image(systemName:copied ? "checkmark" : "doc.on.doc")
                                    .font(.footnote).foregroundStyle(copied ? Color.green : Color.secondary)
                                    .frame(width:22,height:44,alignment:.leading)
                                    .contentShape(Rectangle().size(width:44,height:44).offset(x:-14,y:0))
                            }.buttonStyle(.plain).accessibilityLabel("复制回复")
                                .accessibilityValue(copied ? "已复制" : "")
                                .accessibilityIdentifier("copy-reply-" + row.id)
                        }
                        if let footer = row.footer, !footer.isEmpty {
                            Text(verbatim:footer).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                .fixedSize(horizontal:false,vertical:true).accessibilityIdentifier("turn-stats")
                        }
                    }.frame(maxWidth:.infinity,alignment:.leading)
                }.padding(.top,4)
            } else if item.isLast, let footer = row.footer, !footer.isEmpty {
                Text(footer).font(.caption).foregroundStyle(.secondary).accessibilityIdentifier("turn-stats")
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    private var toolIcon: String {
        switch row.badge {
        case "终端": "terminal"
        case "编辑","写入": "pencil"
        case "思考": "ellipsis.bubble"
        case "读取": "doc.text"
        case "检索": "magnifyingglass"
        case "联网": "globe"
        case "子智能体": "person.2"
        default: "chevron.left.forwardslash.chevron.right"
        }
    }
    private var commandLabel: some View {
        HStack { Divider().frame(maxWidth: 30); Label(row.text, systemImage: "command"); Rectangle().fill(.quaternary).frame(height: 1) }
            .font(.caption.weight(.medium)).foregroundStyle(row.isError == true ? Color.red : Color.secondary)
    }
    @ViewBuilder private func fileLinks(_ files: [FileReference]?) -> some View {
        ForEach(files ?? []) { file in
            Button { open(file) } label: { Label(file.label,systemImage:fileSymbol(file.label)) }.buttonStyle(.bordered).controlSize(.small)
        }
    }
}

private struct CommandClock: View {
    let timestamp: Double?
    @State private var mounted = Date()
    var body: some View {
        let remote = Date(timeIntervalSince1970: (timestamp ?? 0) / 1000)
        let age = mounted.timeIntervalSince(remote)
        let start = age >= -5 && age <= 43_200 ? min(mounted, remote) : mounted
        Text(start, style: .timer).font(.caption.monospacedDigit()).foregroundStyle(.secondary).fixedSize()
    }
}

struct SelectableCode: View {
    let text: String
    var diff = false
    var body: some View {
        ScrollView(.horizontal) {
            if diff {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(text.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                        Text(verbatim: line.isEmpty ? " " : line)
                            .foregroundStyle(line.hasPrefix("+") ? Color.green : line.hasPrefix("-") ? .red : .secondary)
                    }
                }.padding(8)
            } else { Text(TerminalText.formatted(text)).padding(8) }
        }.font(.footnote.monospaced()).textSelection(.enabled)
            .background(Color(uiColor: .tertiarySystemFill), in: RoundedRectangle(cornerRadius: 7))
            .contextMenu { Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = text } }
    }
}

struct MarkdownSection: View {
    @Environment(\.colorScheme) private var colors
    @Environment(\.displayScale) private var scale
    @ScaledMetric(relativeTo:.body) private var mathSize: CGFloat = 17
    @ScaledMetric(relativeTo:.subheadline) private var minColumnWidth: CGFloat = 96
    @State private var equations: [String:Formula.Rendered] = [:]
    private let sources: [String]
    private let columnCount: Int
    private let references: [FileReference]
    private let linkIndices: [FileReference:Int]
    private struct FormulaStyle: Hashable {
        let sources: [String]
        let display, dark: Bool
        let size, scale: CGFloat
    }
    var remote: Remote? = nil
    let block: MarkdownBlock
    let compact: Bool
    let existingFiles: Set<String>
    let root: String
    let open: (FileReference) -> Void
    init(remote: Remote? = nil, block: MarkdownBlock, compact: Bool, existingFiles: Set<String>, root: String, open: @escaping (FileReference) -> Void) {
        self.remote = remote
        self.block = block
        self.compact = compact
        self.existingFiles = existingFiles
        self.root = root
        self.open = open
        var indices: [FileReference:Int] = [:]
        var links: [FileReference] = []
        var formulas = Set<String>()
        func collect(_ runs: [MarkdownRun]) {
            for run in runs {
                if let ref = run.reference, indices[ref] == nil {
                    indices[ref] = links.count
                    links.append(ref)
                }
                if run.math == true || block.kind == "math" { formulas.insert(run.text) }
            }
        }
        collect(block.runs)
        for row in block.cells { for cell in row { collect(cell) } }
        references = links
        linkIndices = indices
        columnCount = block.cells.map(\.count).max() ?? 0
        sources = formulas.sorted()
    }

    @State private var disclosure: Bool?
    @ViewBuilder private var nestedBlocks: some View {
        ForEach(Array((block.children ?? []).enumerated()),id: \.offset) { _, child in
            MarkdownSection(remote:remote,block:child,compact:compact,existingFiles:existingFiles,root:root,open:open)
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            if block.quote { Rectangle().fill(.tertiary).frame(width: 3) }
            if !block.prefix.isEmpty { Text(block.prefix).foregroundStyle(.secondary) }
            switch block.kind {
            case "callout":
                VStack(alignment:.leading,spacing:5) {
                    Label(block.alertTitle ?? "提示",systemImage:"info.circle").font(.headline)
                    nestedBlocks
                }.padding(9).background(.thinMaterial,in:RoundedRectangle(cornerRadius:8))
            case "details":
                DisclosureGroup(block.summary ?? "详情",isExpanded:Binding(get:{ disclosure ?? block.defaultOpen ?? false },set:{ disclosure = $0 })) { nestedBlocks }
            case "image":
                if let ref = block.runs.first?.reference {
                    Button { open(ref) } label: { MarkdownImage(remote:remote,reference:ref,root:root,label:block.runs.first?.text ?? ref.label) }
                } else { rich(block.runs) }
            case "mermaid": MermaidCard(source:block.rawText ?? block.runs.map(\.text).joined())
            case "diff": SelectableCode(text:block.rawText ?? block.runs.map(\.text).joined(),diff:true)
            case "thematicBreak": Divider().padding(.vertical, 4)
            case "math":
                let source = block.runs.first?.text ?? ""
                let formula = equations[source]
                ScrollView(.horizontal) {
                    if let image = formula?.image {
                        Image(uiImage:image).accessibilityLabel(formula?.fallback ?? source).accessibilityIdentifier("rendered-equation")
                    } else { Text(verbatim:formula?.fallback ?? source) }
                }.frame(height:Formula.displayHeight(source,size:mathSize,dark:colors == .dark)).padding(.vertical,4)
                    .contextMenu { Button("复制 LaTeX",systemImage:"doc.on.doc") { UIPasteboard.general.string = source } }
            case "code" where block.jsonNodes != nil:
                JSONTree(items:block.jsonNodes ?? [],summary:block.jsonSummary ?? "JSON",source:block.rawText ?? "")
            case "table" where !block.cells.isEmpty, "code" where !block.cells.isEmpty:
                Group {
                    if block.cells.count > 12 {
                        LongMarkdownTable(minimumWidth:minimumTableWidth, wideWidth:wideTableWidth) {
                            tableRows
                        }
                    } else {
                        ViewThatFits(in:.horizontal) {
                            table
                            ScrollView(.horizontal) { table.frame(width:wideTableWidth) }
                        }
                    }
                }
                .font(.subheadline)
                .background(Color(uiColor:.systemBackground))
                .clipShape(RoundedRectangle(cornerRadius:10))
                .overlay { RoundedRectangle(cornerRadius:10).strokeBorder(.quaternary) }
            case "code":
                VStack(alignment: .leading, spacing: 0) {
                    HStack {
                        Text(block.language).foregroundStyle(.secondary)
                        Spacer()
                        Button("复制代码", systemImage: "doc.on.doc") { UIPasteboard.general.string = block.runs.map(\.text).joined() }
                            .labelStyle(.iconOnly)
                    }.font(.caption).padding(8)
                    Divider()
                    ScrollView(.horizontal) { rich(block.runs).font(.footnote.monospaced()).fixedSize().padding(10) }
                }.background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 9))
            case "heading":
                rich(block.runs).font(block.depth < 2 ? .title2.bold() : block.depth == 2 ? .title3.bold() : .headline)
                    .accessibilityAddTraits(.isHeader)
            default:
                rich(block.runs).font(compact ? .callout : .body).lineSpacing(3)
            }
        }.task(id:FormulaStyle(sources:sources,display:block.kind == "math",dark:colors == .dark,size:mathSize,scale:scale)) {
            guard !sources.isEmpty else { return }
            var rendered: [String:Formula.Rendered] = [:]
            for source in sources {
                rendered[source] = await Formula.render(source,display:block.kind == "math",size:mathSize,scale:scale,dark:colors == .dark)
                guard !Task.isCancelled else { return }
            }
            equations = rendered
        }.padding(.leading, CGFloat(min(8, block.indent)) * 12)
            .textSelection(.enabled)
            .environment(\.openURL, OpenURLAction { url in
                if ["http","https"].contains(url.scheme?.lowercased() ?? ""), url.host?.isEmpty == false { return .systemAction }
                guard url.scheme == "conversation-file", let i = Int(url.lastPathComponent), references.indices.contains(i) else { return .discarded }
                open(references[i]); return .handled
            })
    }
    private var minimumTableWidth: CGFloat { CGFloat(columnCount) * minColumnWidth + tableSpacing }
    private var wideTableWidth: CGFloat { CGFloat(columnCount) * minColumnWidth * 1.6 + tableSpacing }
    private var tableSpacing: CGFloat { 20 + CGFloat(max(0, columnCount - 1)) * 12 }

    private var table: some View {
        VStack(alignment:.leading, spacing:0) { tableRows }
            .fixedSize(horizontal:false, vertical:true)
    }

    private var tableRows: some View {
        ForEach(block.cells.indices, id: \.self) { row in
            MarkdownTableRow(minimumWidth: minColumnWidth) {
                ForEach(0..<columnCount, id: \.self) { column in
                    let cells = block.cells[row]
                    let align = block.align.indices.contains(column) ? block.align[column] : ""
                    rich(cells.indices.contains(column) ? cells[column] : [])
                        .fontWeight(row == 0 && block.cells.count > 1 ? .semibold : .regular)
                        .frame(maxWidth: .infinity, alignment: align == "right" ? .trailing : align == "center" ? .center : .leading)
                }
            }
            .padding(.horizontal,10).padding(.vertical,7)
            .background(row == 0 && block.cells.count > 1 ? Color(uiColor:.secondarySystemBackground) : Color.clear)
            .overlay(alignment:.bottom) { if row + 1 < block.cells.count { Divider() } }
        }
    }
    private func rich(_ runs: [MarkdownRun]) -> Text {
        if runs.count == 1, let run = runs.first, run.reference == nil, run.href == nil,
           run.math != true, run.bold != true, run.italic != true, run.code != true,
           run.strike != true, run.token == nil { return Text(verbatim:run.text) }
        var result = Text("")
        for run in runs {
            if run.math == true {
                let formula = equations[run.text]
                if let image = formula?.image {
                    result = result + Text(Image(uiImage:image)).baselineOffset(-(formula?.descent ?? 0))
                } else { result = result + Text(verbatim:formula?.fallback ?? run.text) }
                continue
            }
            var s = AttributedString(run.text)
            var intent: InlinePresentationIntent = []
            if run.bold == true { intent.insert(.stronglyEmphasized) }
            if run.italic == true { intent.insert(.emphasized) }
            if run.strike == true { intent.insert(.strikethrough) }
            if run.code == true { intent.insert(.code); s.backgroundColor = Color(uiColor: .tertiarySystemFill) }
            s.inlinePresentationIntent = intent
            if let ref = run.reference, (ref.isPDF || existingFiles.contains(ref.existenceKey(root))), let i = linkIndices[ref] { s.link = URL(string: "conversation-file://ref/\(i)") }
            if s.link == nil, let href = run.href, let url = URL(string:href),
               ["http","https"].contains(url.scheme?.lowercased() ?? ""), url.host?.isEmpty == false { s.link = url }
            switch run.token {
            case "keyword": s.foregroundColor = .purple
            case "string": s.foregroundColor = .green
            case "number", "literal": s.foregroundColor = .orange
            case "comment": s.foregroundColor = .secondary
            case "function","type": s.foregroundColor = .blue
            default: break
            }
            result = result + Text(s)
        }
        return result
    }
}

// Keep rows in the chat's vertical lazy layout. A nested horizontal ScrollView
// otherwise asks for the full table height before the first row can appear.
private struct LongMarkdownTable<Rows: View>: View {
    let minimumWidth: CGFloat
    let wideWidth: CGFloat
    @ViewBuilder let rows: () -> Rows
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var direction
    @State private var viewport: CGFloat = 0
    @State private var offset: CGFloat = 0
    @State private var dragOrigin: CGFloat?

    private var width: CGFloat { viewport >= minimumWidth ? viewport : wideWidth }
    private var limit: CGFloat { max(0,width - viewport) }
    private var sign: CGFloat { direction == .rightToLeft ? 1 : -1 }
    private func clamped(_ value: CGFloat) -> CGFloat { min(limit,max(0,value)) }

    var body: some View {
        LazyVStack(alignment:.leading,spacing:0,content:rows)
            .frame(width:width)
            .offset(x:sign * clamped(offset))
            .frame(minWidth:0,maxWidth:.infinity,alignment:.leading)
            .clipped()
            .contentShape(Rectangle())
            .onGeometryChange(for:CGFloat.self) { $0.size.width } action: { viewport = $0 }
            .simultaneousGesture(DragGesture(minimumDistance:8,coordinateSpace:.global)
                .onChanged { drag in
                    guard limit > 0, dragOrigin != nil || abs(drag.translation.width) > abs(drag.translation.height) else { return }
                    let origin = dragOrigin ?? clamped(offset)
                    dragOrigin = origin
                    offset = clamped(origin + sign * drag.translation.width)
                }
                .onEnded { drag in
                    guard let origin = dragOrigin else { return }
                    dragOrigin = nil
                    withAnimation(reduceMotion ? nil : .easeOut(duration:0.22)) {
                        offset = clamped(origin + sign * drag.predictedEndTranslation.width)
                    }
                })
            .accessibilityElement(children:.contain)
            .accessibilityActions {
                if clamped(offset) < limit { Button("显示后面的列") { offset = clamped(offset + viewport) } }
                if clamped(offset) > 0 { Button("显示前面的列") { offset = clamped(offset - viewport) } }
            }
    }
}

// Measure wrapped text at the same column width used to place it.
private struct MarkdownTableRow: Layout {
    let minimumWidth: CGFloat
    private let spacing: CGFloat = 12

    private func columnWidth(_ column: Int, width: CGFloat, count: Int) -> CGFloat {
        let available = width - CGFloat(count - 1) * spacing
        if count == 2 {
            let label = max(minimumWidth, available / 3)
            return column == 0 ? label : available - label
        }
        return available / CGFloat(count)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        let minimum = minimumWidth * CGFloat(subviews.count) + spacing * CGFloat(subviews.count - 1)
        let width = max(minimum, proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? minimum)
        let height = subviews.indices.map { column in
            let w = columnWidth(column,width:width,count:subviews.count)
            return subviews[column].sizeThatFits(ProposedViewSize(width:w,height:nil)).height
        }.max() ?? 0
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard !subviews.isEmpty else { return }
        var x = bounds.minX
        for column in subviews.indices {
            let w = columnWidth(column,width:bounds.width,count:subviews.count)
            subviews[column].place(at:CGPoint(x:x,y:bounds.minY),anchor:.topLeading,proposal:ProposedViewSize(width:w,height:nil))
            x += w + spacing
        }
    }
}
