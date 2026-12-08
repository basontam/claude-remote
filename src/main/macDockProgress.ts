import { app, nativeImage } from 'electron'
import { join } from 'path'

const TWO_PI = Math.PI * 2

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/**
 * 在图标位图上叠加 iOS 主屏风格的「暗化圆角底板 + 居中白环 + 12 点钟起顺时针扇形揭示」进度。
 * 仅混合纯黑/纯白并保留原有 Alpha 通道，天然兼容 macOS BGRA 与 RGBA 预乘位图，不破坏圆角外缘抗锯齿。
 */
export function composeIosSectorOverlay(
  src: Buffer,
  width: number,
  height: number,
  progress: number,
): Buffer {
  const out = Buffer.from(src)
  if (width <= 0 || height <= 0 || out.length < width * height * 4) return out

  const clamped = clamp01(progress)
  const cx = width * 0.5
  const cy = height * 0.5
  const size = Math.min(width, height)
  const outerR = size * 0.305
  const ringHalf = Math.max(1.1, size * 0.015)
  const pieR = outerR - ringHalf * 2.2
  const aa = 1.0
  const sweep = clamped * TWO_PI
  const outerDim = 0.48
  const innerDim = 0.54
  const ringAlpha = 0.92

  for (let y = 0; y < height; y++) {
    const dy = y + 0.5 - cy
    const rowOff = y * width * 4
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x * 4
      const alpha = out[idx + 3]
      if (alpha === 0) continue

      const dx = x + 0.5 - cx
      const dist = Math.hypot(dx, dy)

      // 1. 圆环外侧整体暗化
      const outsideMask = smoothstep(outerR + ringHalf - aa, outerR + ringHalf + aa, dist)
      let darkA = outsideMask * outerDim

      // 2. 中心白色圆环
      const ringDist = Math.abs(dist - outerR)
      const whiteA = (1 - smoothstep(ringHalf - aa * 0.7, ringHalf + aa * 0.7, ringDist)) * ringAlpha

      // 3. 圆内顺时针扇形：已完成的 [0, sweep] 区域透出原图标，未完成的 [sweep, 2π] 保持暗色扇区
      if (dist < pieR + aa && clamped < 0.999) {
        const insidePie = 1 - smoothstep(pieR - aa, pieR + aa, dist)
        let remMask = 1
        if (clamped > 0.001) {
          let angle = Math.atan2(dx, -dy)
          if (angle < 0) angle += TWO_PI
          // 沿半径方向换算弧度抗锯齿宽度，避免扇形边缘锯齿
          const angAa = dist > 1 ? Math.min(0.18, aa / dist) : 0.18
          const afterSweep = smoothstep(sweep - angAa, sweep + angAa, angle)
          const beforeTop = 1 - smoothstep(TWO_PI - angAa, TWO_PI, angle)
          remMask = afterSweep * beforeTop
        }
        const pieDark = insidePie * remMask * innerDim
        if (pieDark > darkA) darkA = pieDark
      }

      if (darkA <= 0 && whiteA <= 0) continue

      const premulWhite = (alpha / 255) * 255
      for (let c = 0; c < 3; c++) {
        let v = out[idx + c]
        if (darkA > 0) v = v * (1 - darkA)
        if (whiteA > 0) v = v * (1 - whiteA) + premulWhite * whiteA
        out[idx + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v)
      }
    }
  }
  return out
}

let cachedBase: { image: Electron.NativeImage; bitmap: Buffer; width: number; height: number } | null = null
let lastRenderedStep = -2

function loadBaseDockIcon() {
  if (cachedBase) return cachedBase
  const iconPath = app.isPackaged
    ? join(process.resourcesPath, 'icon-256.png')
    : join(__dirname, '../../resources/icon-256.png')
  try {
    const img = nativeImage.createFromPath(iconPath)
    if (img.isEmpty()) return null
    const { width, height } = img.getSize()
    const bitmap = img.toBitmap()
    if (!width || !height || bitmap.length < width * height * 4) return null
    cachedBase = { image: img, bitmap, width, height }
    return cachedBase
  } catch {
    return null
  }
}

export function updateMacDockProgress(state: { active: boolean; progress: number; installing?: boolean }): void {
  if (process.platform !== 'darwin' || !app.dock?.setIcon) return
  const base = loadBaseDockIcon()
  if (!base) return

  if (!state.active) {
    if (lastRenderedStep !== -1) {
      lastRenderedStep = -1
      try { app.dock.setIcon(base.image) } catch {}
    }
    return
  }

  const pct = state.installing ? 100 : Math.max(0, Math.min(100, Math.round(state.progress)))
  if (pct === lastRenderedStep) return
  lastRenderedStep = pct

  try {
    const composed = composeIosSectorOverlay(base.bitmap, base.width, base.height, pct / 100)
    const nextImg = nativeImage.createFromBitmap(composed, { width: base.width, height: base.height })
    if (!nextImg.isEmpty()) app.dock.setIcon(nextImg)
  } catch { /* best-effort dock progress icon */ }
}
