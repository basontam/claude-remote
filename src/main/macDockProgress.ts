import { app, nativeImage, systemPreferences } from 'electron'
import { join } from 'path'

const clamp = (value: number) => Math.max(0, Math.min(1, value))
const tau = Math.PI * 2

export function composeDockFrame(src: Buffer, width: number, height: number, progress: number, burst = 0): Buffer {
  const out = Buffer.from(src)
  const unit = Math.min(width, height) / 1024
  const outer = (328 + 290 * burst) * unit, inner = 318 * unit
  const sweep = clamp(progress) * tau
  // macOS nativeImage bitmaps are premultiplied BGRA.
  const scrim = [23, 25, 28]
  for (let y = 0; y < height; y++) {
    const dy = y + .5 - height / 2
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, alpha = src[i + 3]
      if (!alpha) continue
      const dx = x + .5 - width / 2, r = Math.hypot(dx, dy)
      let mask = clamp(r - outer + .5)
      if (progress < 1 && r < inner + .5) {
        let remaining = 1
        if (progress > 0) {
          const angle = (Math.atan2(dx, -dy) + tau) % tau
          remaining = clamp((angle - sweep) * r + .5) * clamp((tau - angle) * r + .5)
        }
        mask += clamp(inner - r + .5) * remaining
      }
      const opacity = mask * .38 * (1 - burst)
      for (let c = 0; c < 3; c++) out[i + c] = Math.round(src[i + c] * (1 - opacity) + scrim[c] * alpha / 255 * opacity)
    }
  }
  return out
}

function loadBase() {
  const path = app.isPackaged ? join(process.resourcesPath, 'icon-1024.png') : join(__dirname, '../../resources/icon-1024.png')
  const original = nativeImage.createFromPath(path)
  if (original.isEmpty()) return
  const frame = original.resize({ width: 256, quality: 'best' })
  return { original, bitmap: frame.toBitmap(), ...frame.getSize() }
}

let base: ReturnType<typeof loadBase>
let last: number | 'complete' | null = null
let timer: ReturnType<typeof setInterval> | undefined

export function updateMacDockProgress(value: number | 'complete' | null): void {
  if (process.platform !== 'darwin' || !app.dock || value === last) return
  clearInterval(timer)
  last = value
  try {
    const icon = base ??= loadBase()
    if (!icon) return
    const dock = app.dock
    const draw = (progress: number, burst = 0) => dock.setIcon(nativeImage.createFromBitmap(
      composeDockFrame(icon.bitmap, icon.width, icon.height, progress, burst), { width: icon.width, height: icon.height }))
    if (typeof value === 'number') { draw(value / 100); return }
    if (value === null || systemPreferences.getAnimationSettings().prefersReducedMotion) { dock.setIcon(icon.original); return }
    draw(1)
    const start = performance.now()
    timer = setInterval(() => {
      try {
        const t = clamp((performance.now() - start) / 340)
        if (t === 1) { clearInterval(timer); dock.setIcon(icon.original) }
        else draw(1, 1 - (1 - t) ** 3)
      } catch { clearInterval(timer) }
    }, 1000 / 30)
    timer.unref()
  } catch { /* Dock feedback must never interrupt an update. */ }
}
