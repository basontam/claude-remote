import AppKit
import ObjectiveC

private var glassObserverKey: UInt8 = 0

private final class WorkbenchBackdropView: NSView {
    override var wantsUpdateLayer: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func updateLayer() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        layer?.backgroundColor = (
            isDark
                ? NSColor(srgbRed: 0x11 / 255.0, green: 0x11 / 255.0, blue: 0x12 / 255.0, alpha: 1)
                : NSColor(srgbRed: 0xf9 / 255.0, green: 0xf9 / 255.0, blue: 0xf9 / 255.0, alpha: 1)
        ).cgColor
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

private final class GlassFullScreenObserver: NSObject {
    private weak var window: NSWindow?
    private weak var root: NSView?
    private weak var glass: NSView?
    private weak var backdrop: NSView?
    private var tokens: [NSObjectProtocol] = []

    init(window: NSWindow, root: NSView, glass: NSView, backdrop: NSView) {
        self.window = window
        self.root = root
        self.glass = glass
        self.backdrop = backdrop
        super.init()

        let nc = NotificationCenter.default
        tokens.append(nc.addObserver(forName: NSWindow.willEnterFullScreenNotification, object: window, queue: .main) { [weak self] _ in
            self?.setFullScreen(true)
        })
        tokens.append(nc.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: window, queue: .main) { [weak self] _ in
            self?.setFullScreen(true)
        })
        tokens.append(nc.addObserver(forName: NSWindow.willExitFullScreenNotification, object: window, queue: .main) { [weak self] _ in
            self?.setFullScreen(false)
        })
        tokens.append(nc.addObserver(forName: NSWindow.didExitFullScreenNotification, object: window, queue: .main) { [weak self] _ in
            self?.setFullScreen(false)
        })
        setFullScreen(window.styleMask.contains(.fullScreen))
    }

    private func setFullScreen(_ fullScreen: Bool) {
        if let root, let backdrop, let glass {
            backdrop.frame = root.bounds
            glass.frame = root.bounds
            // 始终确保背景与玻璃层位于 Electron WebContentsView 之下，绝不因全屏或视图重排盖住页面内容。
            if root.subviews.first !== backdrop {
                backdrop.removeFromSuperviewWithoutNeedingDisplay()
                root.addSubview(backdrop, positioned: .below, relativeTo: nil)
            }
            if root.subviews.count > 1 && root.subviews[1] !== glass {
                glass.removeFromSuperviewWithoutNeedingDisplay()
                root.addSubview(glass, positioned: .above, relativeTo: backdrop)
            }
        }
        backdrop?.isHidden = !fullScreen
        glass?.isHidden = fullScreen
        backdrop?.needsDisplay = true
        window?.invalidateShadow()
    }

    deinit {
        let nc = NotificationCenter.default
        for token in tokens {
            nc.removeObserver(token)
        }
    }
}

// Electron supplies a borrowed NSView pointer on its AppKit main thread.
@_cdecl("installWorkbenchGlass")
public func installWorkbenchGlass(_ handle: UnsafeRawPointer) -> Bool {
    guard Thread.isMainThread else { return false }
    let root = Unmanaged<NSView>.fromOpaque(handle).takeUnretainedValue()
    guard let window = root.window else { return false }

    let backdrop = WorkbenchBackdropView(frame: root.bounds)
    backdrop.autoresizingMask = [.width, .height]
    backdrop.isHidden = true

    let glass = NSGlassEffectView(frame: root.bounds)
    glass.cornerRadius = 0
    glass.autoresizingMask = [.width, .height]

    root.addSubview(glass, positioned: .below, relativeTo: nil)
    root.addSubview(backdrop, positioned: .below, relativeTo: glass)

    let observer = GlassFullScreenObserver(window: window, root: root, glass: glass, backdrop: backdrop)
    objc_setAssociatedObject(window, &glassObserverKey, observer, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)

    window.isOpaque = false
    window.backgroundColor = .clear
    return true
}
