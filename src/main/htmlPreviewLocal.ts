import { BrowserWindow, dialog, type WebContents } from 'electron'
import { constants } from 'node:fs'
import { open, realpath, lstat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { grantedPreviewPath } from './filesystem'
import { createHtmlPreview, MAX_PREVIEW_BYTES } from './htmlPreview'

export async function readLocalPreviewFile(path: string, signal: AbortSignal) {
  if (!isAbsolute(path) || resolve(path) !== path) throw Error('无效的预览路径')
  signal.throwIfAborted()
  // Darwin O_NOFOLLOW_ANY rejects symlinks in every component atomically; Node exposes only O_NOFOLLOW.
  const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW || 0
  if (process.platform !== 'darwin' && await realpath(path) !== path) throw Error('不允许预览符号链接')
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow)
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.size > MAX_PREVIEW_BYTES) throw Error('请选择不超过 8 MiB 的普通文件')
    if (process.platform !== 'darwin') {
      const current = await lstat(await realpath(path))
      if (current.dev !== st.dev || current.ino !== st.ino || await realpath(path) !== path) throw Error('文件已变化')
    }
    const bytes = Buffer.alloc(st.size)
    let pos = 0
    while (pos < bytes.length) {
      signal.throwIfAborted()
      const {bytesRead} = await handle.read(bytes, pos, Math.min(262144, bytes.length - pos), pos)
      if (!bytesRead) throw Error('文件已变化')
      pos += bytesRead
    }
    const final = await handle.stat()
    if (st.size !== final.size || st.ctimeMs !== final.ctimeMs) throw Error('文件已变化')
    return bytes
  } finally { await handle.close() }
}

export async function openLocalHtml(owner: WebContents, path: string) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || !/\.html?$/i.test(path)) throw Error('请选择 HTML 文件')
  const granted = grantedPreviewPath(path)
  let entryPath = granted
  if (!entryPath) {
    const window = BrowserWindow.fromWebContents(owner)
    if (!window) throw Error('文件选择器不可用')
    const choice = await dialog.showOpenDialog(window, {title:'授权预览此 HTML 文件', defaultPath:path, properties:['openFile','dontAddToRecent'], filters:[{name:'HTML',extensions:['html','htm']}]})
    if (choice.canceled || choice.filePaths[0] !== path) throw Error('未授权此 HTML 文件')
    entryPath = join(await realpath(dirname(path)), basename(path))
  }
  const entry = basename(entryPath), parent = dirname(entryPath)
  return createHtmlPreview(owner, {entry, read:(relative, signal) => {
    if (relative !== entry && !granted) throw Error('未授权交付目录')
    return readLocalPreviewFile(join(parent, relative), signal)
  }})
}
