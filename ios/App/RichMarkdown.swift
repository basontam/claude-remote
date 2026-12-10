import ImageIO
import SwiftUI
import WebKit

struct MarkdownImage: View {
    let remote: Remote?
    let reference: FileReference
    let root, label: String
    @State private var thumbnail: UIImage?

    var body: some View {
        Group {
            if let thumbnail {
                Image(uiImage:thumbnail).resizable().scaledToFit().frame(maxHeight:220)
                    .accessibilityLabel(label)
            } else { Label(label,systemImage:"photo") }
        }.task(id:reference.existenceKey(root)) {
            thumbnail = nil
            guard let remote, let local = try? await remote.localCopy(root:reference.root ?? root,path:reference.path,maxBytes:4*1024*1024),
                  let source = CGImageSourceCreateWithURL(local as CFURL,nil) else { return }
            let options = [kCGImageSourceCreateThumbnailFromImageAlways:true,
                           kCGImageSourceCreateThumbnailWithTransform:true,kCGImageSourceThumbnailMaxPixelSize:900] as CFDictionary
            if let image = CGImageSourceCreateThumbnailAtIndex(source,0,options), !Task.isCancelled {
                thumbnail = UIImage(cgImage:image)
            }
        }
    }
}

struct JSONTree: View {
    let items: [MarkdownBlock.JSONItem]
    let summary, source: String
    @State private var collapsed = Set<String>()
    var body: some View {
        DisclosureGroup(summary) {
            let visible = visibleItems
            ForEach(visible, id: \.item.id) { entry in
                let item = entry.item
                HStack(spacing:4) {
                    if item.childCount > 0 {
                        Button {
                            if !collapsed.insert(item.id).inserted { collapsed.remove(item.id) }
                        } label: { Image(systemName:collapsed.contains(item.id) ? "chevron.right" : "chevron.down") }
                        .accessibilityLabel(item.key)
                    }
                    Text(verbatim:(item.key.isEmpty ? "" : item.key + "  ") + item.valueText)
                }.padding(.leading,CGFloat(min(entry.depth,10))*10)
            }.font(.caption.monospaced()).frame(maxWidth:.infinity,alignment:.leading)
        }.contextMenu { Button("复制 JSON") { UIPasteboard.general.string = source } }
    }

    private var visibleItems: [(item:MarkdownBlock.JSONItem,depth:Int)] {
        var depths: [String:Int] = [:]
        return items.compactMap { item in
            let depth = item.parentId.isEmpty ? 0 : (depths[item.parentId] ?? -2) + 1
            guard depth >= 0 else { return nil }
            if !collapsed.contains(item.id) { depths[item.id] = depth }
            return (item, depth)
        }
    }
}

struct MermaidCard: View {
    let source: String
    @Environment(\.colorScheme) private var colors
    @State private var height: CGFloat = 130
    @State private var failed = false
    var body: some View {
        VStack(alignment:.leading) {
            MermaidCanvas(source:source,dark:colors == .dark) { size in
                failed = size == nil
                if let size { height = max(56,min(size,500)) }
            }.frame(height:failed ? 0 : height)
            if failed { SelectableCode(text:source) }
            else { DisclosureGroup("图表源码") { SelectableCode(text:source) }.font(.caption) }
        }
    }
}

private struct MermaidCanvas: UIViewRepresentable {
    let source: String
    let dark: Bool
    let finished: (CGFloat?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame:.zero,configuration:config)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.navigationDelegate = context.coordinator
        if let page = Bundle.main.url(forResource:"mermaid_viewer",withExtension:"html",subdirectory:"Diagrams") {
            web.loadFileURL(page,allowingReadAccessTo:page.deletingLastPathComponent())
        } else { Task { @MainActor in finished(nil) } }
        return web
    }
    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.view = self
        context.coordinator.render(web)
    }
    @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
        var view: MermaidCanvas
        private var ready = false
        private var previous: String?
        init(_ view: MermaidCanvas) { self.view = view }
        func webView(_ web: WKWebView,didFinish navigation: WKNavigation!) { ready = true; render(web) }
        func webView(_ web: WKWebView,decidePolicyFor action: WKNavigationAction,decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.isFileURL == true && action.navigationType == .other ? .allow : .cancel)
        }
        func webView(_ web: WKWebView,didFailProvisionalNavigation navigation: WKNavigation!,withError error: Error) { view.finished(nil) }
        func render(_ web: WKWebView) {
            let key = (view.dark ? "D" : "L") + view.source
            guard ready, key != previous else { return }
            previous = key
            web.callAsyncJavaScript("""
                await window.renderMermaidDiagram(source, dark, false);
                const svg = document.querySelector('#stage svg');
                return svg ? Math.ceil(svg.getBoundingClientRect().height + 24) : null;
                """,arguments:["source":view.source,"dark":view.dark],in:nil,in:.page) { [weak self] result in
                guard let self, self.previous == key else { return }
                self.view.finished((try? result.get() as? NSNumber).map { CGFloat($0.doubleValue) })
            }
        }
    }
}

@MainActor enum TerminalText {
    static func formatted(_ text: String) -> AttributedString {
        guard text.contains("\u{1b}"),
              let runs = try? Conversation.call("parseAnsiSegments",[text]).toArray() as? [[String:Any]] else {
            return AttributedString(text)
        }
        var output = AttributedString()
        for run in runs {
            var part = AttributedString(run["text"] as? String ?? "")
            let style = run["style"] as? [String:Any] ?? [:]
            var intent: InlinePresentationIntent = []
            if style["bold"] as? Bool == true { intent.insert(.stronglyEmphasized) }
            if style["italic"] as? Bool == true { intent.insert(.emphasized) }
            if style["strike"] as? Bool == true { intent.insert(.strikethrough) }
            part.inlinePresentationIntent = intent
            if style["underline"] as? Bool == true { part.underlineStyle = .single }
            if let fg = color(style,"fg") { part.foregroundColor = fg }
            else if style["dim"] as? Bool == true { part.foregroundColor = .secondary }
            if let bg = color(style,"bg") { part.backgroundColor = bg }
            output.append(part)
        }
        return output
    }

    private static func color(_ style: [String:Any], _ channel: String) -> Color? {
        if let hex = style[channel+"Hex"] as? String, hex.hasPrefix("#"), let rgb = Int(hex.dropFirst(),radix:16) {
            return Color(red:Double(rgb >> 16 & 255)/255,green:Double(rgb >> 8 & 255)/255,blue:Double(rgb & 255)/255)
        }
        let palette: [Color] = [.secondary,.red,.green,.yellow,.blue,.purple,.cyan,.primary]
        guard let index = style[channel+"Palette"] as? Int, (0..<16).contains(index) else { return nil }
        return palette[index % 8]
    }
}
