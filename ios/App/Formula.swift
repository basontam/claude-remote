import JavaScriptCore
import UIKit
import WebKit

@MainActor enum Formula {
    struct Rendered {
        let image: UIImage?
        let fallback: String
        let descent: CGFloat
    }
    private final class Entry: NSObject {
        let value: Rendered
        init(_ value: Rendered) { self.value = value }
    }
    private static let cache: NSCache<NSString,Entry> = {
        let cache = NSCache<NSString,Entry>()
        cache.countLimit = 256
        cache.totalCostLimit = 16 * 1024 * 1024
        return cache
    }()
    private static let engine: JSValue? = {
        guard let js = JSContext(), let source = try? Remote.resource("MathEngine") else { return nil }
        js.evaluateScript(source)
        return js.objectForKeyedSubscript("HarmonyMath")
    }()
    private static let web = WKWebView(frame:.zero)
    private static let vectors: NSCache<NSString,NSDictionary> = {
        let cache = NSCache<NSString,NSDictionary>()
        cache.countLimit = 256
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()
    private static func vector(_ tex: String,display: Bool,dark: Bool) -> NSDictionary {
        let key = "\(display)-\(dark)-\(tex)" as NSString
        if let hit = vectors.object(forKey:key) { return hit }
        let data = engine?.invokeMethod("renderLatexToSvg",withArguments:[tex,display,dark ? "#F0F0F0" : "#1A1A1A"])?.toDictionary() as NSDictionary? ?? [:]
        vectors.setObject(data,forKey:key,cost:(data["svg"] as? String)?.utf8.count ?? 0)
        return data
    }
    static func displayHeight(_ tex: String,size: CGFloat,dark: Bool) -> CGFloat {
        let height = vector(tex,display:true,dark:dark)["heightEm"] as? Double ?? 0
        return ceil(max(size*1.2,height*size*1.18))
    }
    static func render(_ tex: String, display: Bool, size: CGFloat, scale: CGFloat, dark: Bool) async -> Rendered {
        let key = "\(display)-\(dark)-\(size)-\(scale)-\(tex)" as NSString
        if let hit = cache.object(forKey:key) { return hit.value }
        let result = vector(tex,display:display,dark:dark)
        let fallback = result["fallback"] as? String ?? tex
        let em = size * (display ? 1.18 : 1.06)
        guard let svg = result["svg"] as? String, !svg.isEmpty,
              let w = result["widthEm"] as? Double, let h = result["heightEm"] as? Double, w > 0, h > 0 else {
            return Rendered(image:nil,fallback:fallback,descent:0)
        }
        let width = max(display ? 16 : 8,w*em)
        let height = max(size*(display ? 1.2 : 0.92),h*em)
        let density = min(scale,4096/max(width,height),sqrt(4_000_000/(width*height)))
        let args: [String:Any] = ["svg":svg,"width":max(1,Int(ceil(width*density))),"height":max(1,Int(ceil(height*density)))]
        // MathJax emits a self-contained SVG. Decode it as an image in a local WebKit
        // document, then cache the bitmap for native, wrapping SwiftUI text.
        let program = """
            const img = new Image();
            img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
            await img.decode();
            const canvas = document.createElement('canvas');
            canvas.width = width; canvas.height = height;
            const fit = Math.min(width/img.naturalWidth,height/img.naturalHeight);
            const w = img.naturalWidth*fit, h = img.naturalHeight*fit;
            canvas.getContext('2d').drawImage(img,(width-w)/2,(height-h)/2,w,h);
            return canvas.toDataURL('image/png').split(',')[1];
            """
        let png = try? await web.callAsyncJavaScript(program,arguments:args,in:nil,contentWorld:.defaultClient) as? String
        let image = png.flatMap { Data(base64Encoded:$0) }.flatMap { UIImage(data:$0,scale:density) }
        let value = Rendered(image:image,fallback:fallback,descent:(result["depthEm"] as? Double ?? 0)*em)
        if let cg = image?.cgImage { cache.setObject(Entry(value),forKey:key,cost:cg.bytesPerRow*cg.height) }
        return value
    }
}
