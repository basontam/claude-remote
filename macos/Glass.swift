import AppKit

// Electron supplies a borrowed NSView pointer on its AppKit main thread.
@_cdecl("installWorkbenchGlass")
public func installWorkbenchGlass(_ handle: UnsafeRawPointer) -> Bool {
    guard Thread.isMainThread else { return false }
    let root = Unmanaged<NSView>.fromOpaque(handle).takeUnretainedValue()
    guard let window = root.window else { return false }
    let glass = NSGlassEffectView(frame: root.bounds)
    glass.cornerRadius = 0
    glass.autoresizingMask = [.width, .height]
    root.addSubview(glass, positioned: .below, relativeTo: nil)
    window.isOpaque = false
    window.backgroundColor = .clear
    return true
}
