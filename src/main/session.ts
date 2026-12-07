// 会话持久化
import { app, ipcMain } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, readdirSync, unlinkSync, statSync } from 'fs'

export interface SessionData {
  version: number
  workspaces: {
    uuid: string
    name: string
    topic?: string
    cwd: string
    splitLayout: any
    activePaneIndex?: number
    panes?: {
      cwd: string
      title: string
      type: 'terminal' | 'browser'
      state?: 'active' | 'idle'
      deferredRestore?: true
      url?: string
      bufferKey?: string
      restoreCommand?: string
      remote?: import('../shared/remoteWorkspace').RemoteBinding
    }[]
  }[]
  activeWorkspaceIndex: number
  windowBounds?: { x: number; y: number; width: number; height: number }
}

function getSessionFile() {
  const dir = join(app.getPath('userData'), 'sessions')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return join(dir, 'session.json')
}

export function saveSession(data: SessionData): boolean {
  try {
    const file = getSessionFile()
    // 完整写入临时文件后再替换，避免写入中断时截断上次的会话记录。
    const temporaryFile = file + '.tmp'
    writeFileSync(temporaryFile, JSON.stringify(data, null, 2), 'utf-8')
    renameSync(temporaryFile, file)
    return true
  } catch (e) {
    console.error('Failed to save session:', e)
    return false
  }
}

export function loadSession(): SessionData | null {
  try {
    const file = getSessionFile()
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

// ─── V6-2：终端滚动缓冲持久化 ───
//
// 此前 session 只存 cwd + splitLayout，终端里的历史输出重启即丢
// （serialize addon 的结果只用于同一次运行内的 unmount/remount 恢复）。
// 这里把序列化内容落盘，实现跨重启恢复。
//
// 键用 "workspace uuid + pane 在布局中的序号"，而不是 paneId：
// paneId 是进程内自增的，重启后重新分配，拿旧 paneId 匹配必然错位。

const BUFFER_LIMIT = 256 * 1024               // 单 pane 上限 256KB，防止写满磁盘
const BUFFER_TTL_MS = 7 * 24 * 3600 * 1000    // 7 天未更新视为过期

function getBufferDir(): string {
  const dir = join(app.getPath('userData'), 'buffers')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 文件名只允许安全字符，防止 key 被构造成路径穿越 */
function bufferKeyToFile(key: string): string | null {
  if (!key || !/^[A-Za-z0-9_.-]+$/.test(key)) return null
  return join(getBufferDir(), `${key}.txt`)
}

export function saveTerminalBuffer(key: string, content: string): boolean {
  const file = bufferKeyToFile(key)
  if (!file) return false
  try {
    // 只保留尾部 —— 用户关心的是最近输出
    const text = content.length > BUFFER_LIMIT ? content.slice(-BUFFER_LIMIT) : content
    writeFileSync(file, text, 'utf-8')
    return true
  } catch (e) {
    console.warn('[Session] failed to save terminal buffer:', e)
    return false
  }
}

export function loadTerminalBuffer(key: string): string | null {
  const file = bufferKeyToFile(key)
  if (!file || !existsSync(file)) return null
  try {
    return readFileSync(file, 'utf-8')
  } catch {
    return null
  }
}

/** 清理过期缓冲与不再属于任何 workspace 的孤儿文件 */
export function pruneTerminalBuffers(validKeys: string[]): void {
  try {
    const dir = getBufferDir()
    const keep = new Set(validKeys)
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.txt')) continue
      const key = name.slice(0, -4)
      const full = join(dir, name)
      let expired = false
      try { expired = now - statSync(full).mtimeMs > BUFFER_TTL_MS } catch {}
      if (expired || !keep.has(key)) {
        try { unlinkSync(full) } catch {}
      }
    }
  } catch {}
}

export function setupSessionBufferIPC(): void {
  ipcMain.handle('session:saveBuffer', (_event, key: string, content: string) =>
    saveTerminalBuffer(key, content))
  ipcMain.handle('session:loadBuffer', (_event, key: string) =>
    loadTerminalBuffer(key))
  ipcMain.handle('session:pruneBuffers', (_event, validKeys: string[]) => {
    pruneTerminalBuffers(Array.isArray(validKeys) ? validKeys : [])
  })
}
