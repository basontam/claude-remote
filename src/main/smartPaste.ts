// 智能粘贴模块
// 截图粘贴 → 保存为文件 → 返回 {placeholder, path}
// 文件拖拽 → 插入路径到终端
// 24h 自动清理过期截图

import { ipcMain, clipboard, nativeImage } from 'electron'
import { join } from 'path'
import { writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { mlog } from './log'

const PASTE_DIR = join(homedir(), '.ttmux', 'pastes')
const RETENTION_MS = 24 * 60 * 60 * 1000  // 24小时

// 每窗口的截图计数器（用于生成 [img#1], [img#2]）
let imageCounter = 1

function ensureDir() {
  if (!existsSync(PASTE_DIR)) {
    mkdirSync(PASTE_DIR, { recursive: true })
  }
}

function cleanupExpired() {
  try {
    if (!existsSync(PASTE_DIR)) return
    const now = Date.now()
    const files = readdirSync(PASTE_DIR)
    for (const name of files) {
      const filepath = join(PASTE_DIR, name)
      try {
        const stat = statSync(filepath)
        if (now - stat.mtimeMs > RETENTION_MS) {
          unlinkSync(filepath)
          mlog('SmartPaste', `Cleaned expired: ${name}`)
        }
      } catch {}
    }
  } catch (e: any) {
    console.warn('[SmartPaste] Cleanup error:', e.message)
  }
}

export function setupSmartPaste() {
  ensureDir()

  // 启动时清理一次
  cleanupExpired()
  // 每小时清理一次
  setInterval(cleanupExpired, 60 * 60 * 1000)

  // 处理截图粘贴：返回 { placeholder, path } 或 null
  ipcMain.handle('paste:image', async () => {
    const items = await clipboard.read()
    const item = items.find(entry => entry.types.includes('image/png') || entry.types.includes('image/jpeg'))
    if (!item) return null
    const blob = await item.getType(item.types.includes('image/png') ? 'image/png' : 'image/jpeg')
    const img = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()))
    if (img.isEmpty()) return null

    ensureDir()
    const timestamp = Date.now()
    const filename = `screenshot_${timestamp}.png`
    const filepath = join(PASTE_DIR, filename)

    writeFileSync(filepath, img.toPNG())
    const placeholder = `[img#${imageCounter}]`
    imageCounter++

    mlog('SmartPaste', `Screenshot saved: ${filepath} as ${placeholder}`)

    return { placeholder, path: filepath }
  })

  // 处理文件拖拽（返回路径字符串）
  ipcMain.handle('paste:filePaths', (_event, paths: string[]) => {
    if (!paths || paths.length === 0) return null
    return paths.map(p => p.includes(' ') ? `"${p}"` : p).join(' ')
  })

  // 手动触发清理
  ipcMain.handle('paste:cleanup', () => {
    cleanupExpired()
    return true
  })
}
