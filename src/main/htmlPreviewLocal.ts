import { BrowserWindow, dialog, type WebContents } from 'electron'
import { constants } from 'node:fs'
import { open, realpath, lstat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { grantedPreviewPath } from './filesystem'
import { createHtmlPreview, MAX_PREVIEW_BYTES } from './htmlPreview'

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

function sameLocalPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function assertSafeLocalPath(path: string): void {
  if (!isAbsolute(path) || !sameLocalPath(resolve(path), path)) throw Error('无效的预览路径')
  if (process.platform === 'win32') {
    // 拒绝 UNC / 设备命名空间、NTFS 备用数据流、尾随点或空格及 DOS 保留设备名（Windows 无 O_NONBLOCK）。
    if (path.startsWith('\\\\')) throw Error('不支持预览网络或设备路径')
    const rest = path.replace(/^[A-Za-z]:\\+/, '')
    for (const seg of rest.split('\\')) {
      if (!seg) continue
      if (seg.includes(':') || /[. ]$/.test(seg) || WINDOWS_RESERVED_NAME.test(seg)) {
        throw Error('无效的预览路径')
      }
    }
  }
}

export async function readLocalPreviewFile(path: string, signal: AbortSignal) {
  assertSafeLocalPath(path)
  signal.throwIfAborted()
  // Darwin O_NOFOLLOW_ANY rejects symlinks in every component atomically; Node exposes only O_NOFOLLOW.
  const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW || 0
  if (process.platform !== 'darwin') {
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw Error('不允许预览符号链接')
    const canonical = await realpath(path)
    if (!sameLocalPath(canonical, path)) throw Error('不允许预览符号链接')
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | noFollow)
  try {
    const st = await handle.stat({ bigint: true })
    if (!st.isFile() || st.size > BigInt(MAX_PREVIEW_BYTES)) throw Error('请选择不超过 8 MiB 的普通文件')
    if (process.platform !== 'darwin') {
      const real = await realpath(path)
      if (!sameLocalPath(real, path)) throw Error('文件已变化')
      const current = await lstat(real, { bigint: true })
      if (current.isSymbolicLink() || current.dev !== st.dev || current.ino !== st.ino) throw Error('文件已变化')
    }
    const bytes = Buffer.alloc(Number(st.size))
    let pos = 0
    while (pos < bytes.length) {
      signal.throwIfAborted()
      const {bytesRead} = await handle.read(bytes, pos, Math.min(262144, bytes.length - pos), pos)
      if (!bytesRead) throw Error('文件已变化')
      pos += bytesRead
    }
    const final = await handle.stat({ bigint: true })
    if (st.size !== final.size || st.ctimeNs !== final.ctimeNs || st.mtimeNs !== final.mtimeNs) throw Error('文件已变化')
    return bytes
  } finally { await handle.close() }
}

export async function openLocalHtml(owner: WebContents, path: string) {
  if (typeof path !== 'string' || !/\.html?$/i.test(path)) throw Error('请选择 HTML 文件')
  assertSafeLocalPath(path)
  const granted = grantedPreviewPath(path)
  let entryPath = granted
  if (!entryPath) {
    const window = BrowserWindow.fromWebContents(owner)
    if (!window) throw Error('文件选择器不可用')
    const choice = await dialog.showOpenDialog(window, {title:'授权预览此 HTML 文件', defaultPath:path, properties:['openFile','dontAddToRecent'], filters:[{name:'HTML',extensions:['html','htm']}]})
    if (choice.canceled || !choice.filePaths[0] || !sameLocalPath(resolve(choice.filePaths[0]), path)) throw Error('未授权此 HTML 文件')
    const chosen = resolve(choice.filePaths[0])
    entryPath = join(await realpath(dirname(chosen)), basename(chosen))
  }
  const entry = basename(entryPath), parent = dirname(entryPath)
  return createHtmlPreview(owner, {entry, read:(relative, signal) => {
    if (relative !== entry && !granted) throw Error('未授权交付目录')
    return readLocalPreviewFile(join(parent, relative), signal)
  }})
}
