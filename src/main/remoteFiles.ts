import { app, BrowserWindow, dialog, shell, ipcMain } from 'electron'
import { execFile, spawn } from 'child_process'
import {textHashPolicy} from './workbench'
import {uploadFolderFiles} from './folderUpload'
import { localDigest } from './deliveryVerification'
import { posix } from 'path'
import { randomUUID } from 'crypto'
import { createWriteStream, existsSync, rmSync } from 'fs'
import { lstat, mkdir, mkdtemp, rename, rm, link, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { homedir } from 'os'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { promisify } from 'util'
import { inflateSync } from 'zlib'
import { quote, sshArgs, sshExecutable } from './remoteAttach'
import type { FileClient, FileOrigin } from './fileDiscovery'
import {
  RemoteFileHelperError,
  canUsePersistentFileWorker,
  closeAllFileWorkers,
  runPersistentFileOp,
  warmFileWorker,
} from './remoteFileWorker'
import { isManagedClaudeWorkspace } from '../shared/conversation'
import helper from '../../resources/remote/workspace-read.py?raw'
import uploadScript from '../../resources/remote/workspace-upload.py?raw'

const exec = promisify(execFile)
const MAX_PREVIEW = 8 * 1024 * 1024
const INLINE_PREVIEW_LIMIT = 1024 * 1024
const PREVIEW_CACHE_MAX = 64
const FRESH_PREVIEW_MS = 3000
const helperErrors = new Set([
  '路径无效或超出远端目录范围', '查询范围超出当前项目', '尚未定位到具体项目，请使用完整项目路径',
  '远端项目目录不可访问，请检查挂载和目录权限', '路径不可访问：存在符号链接或中间路径不是目录',
  '没有权限读取远端路径', '文件在校验期间发生变化',
])
function previewRestriction(path:string,size:number){
  if(size>MAX_PREVIEW)return '文件超过 8 MiB，请下载查看'
  if(/\.(exe|dll|lnk|bat|cmd|ps1|com|msi|msp|msix|msixbundle|appx|appxbundle|scr|url|dmg|pkg|mpkg|apk|aab|ipa|deb|rpm|appimage|iso|so|dylib|bin|zip|rar|7z|gz|xz|tgz|bz2|zst|tar)$/i.test(path))return '此类型支持下载到本机'
  return ''
}
function helperArgs(target: FileOrigin, req: object) {
  const encoded = Buffer.from(JSON.stringify(req)).toString('base64')
  return sshCommandArgs(target, 'python3 -I -B -c ' + quote(helper) + ' ' + quote(encoded))
}
function sshCommandArgs(target: FileOrigin, command: string) {
  return ['-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no', ...(target.options || []), ...sshArgs(target.host, false), command]
}
export async function discoverDirectory(target: FileOrigin, hint: string | undefined, signal: AbortSignal) {
  const {stdout} = await exec(sshExecutable, helperArgs(target, { op: 'directory', root: target.root,
    projectRoot: target.attachmentRoot, session: target.session, identity: target.identity, hint, manual: target.manual }), {
    windowsHide: true, timeout: 13000, maxBuffer: 8192, signal,
  })
  return JSON.parse(stdout)
}
function args(client: FileClient, op: string, path: string, extra: Record<string, unknown> = {}) {
  if (
    !client.target.root ||
    typeof path !== 'string' ||
    path.length > 4096 ||
    (path && path.split('/').some((p) => !p || p === '.' || p === '..' || /[\\\x00-\x1f]/.test(p)))
  )
    throw Error('路径无效或超出远端目录范围')
  return helperArgs(client.target, { root: client.target.root, path, op, ...extra })
}
function mapHelperError(op: string, reason: string): Error {
  if (reason === 'TTMUX_PATH_MISSING') return Error(op === 'inspect' || op === 'open-preview' ? reason : '文件不存在')
  if (helperErrors.has(reason)) return Error(reason)
  return Error('远端读取失败，请检查 SSH、Python 3 和目录权限')
}
async function json(
  client: FileClient,
  op: string,
  path: string,
  signal: AbortSignal,
  extra?: Record<string, unknown>,
) {
  if (op !== 'hash' && canUsePersistentFileWorker()) {
    validatePathArgs(client, path)
    const req = { root: client.target.root, path, op, ...extra }
    try {
      return await runPersistentFileOp(client, req, signal)
    } catch (e) {
      if (signal.aborted) throw Error('已取消')
      if (e instanceof RemoteFileHelperError) throw mapHelperError(op, e.remoteReason)
      throw Error('远端读取失败，请检查 SSH、Python 3 和目录权限')
    }
  }
  const { stdout } = await exec(sshExecutable, args(client, op, path, extra), {
    windowsHide: true,
    timeout: op === 'hash' ? 300000 : 15000,
    maxBuffer: 1024 * 1024,
    signal,
  }).catch((e) => {
    const stderr = String(e.stderr || '').trim()
    if (signal.aborted) throw Error('已取消')
    const reason = stderr.split(/\r?\n/).at(-1) || ''
    throw mapHelperError(op, reason)
  })
  return JSON.parse(stdout)
}
function validatePathArgs(client: FileClient, path: string) {
  if (
    !client.target.root ||
    typeof path !== 'string' ||
    path.length > 4096 ||
    (path && path.split('/').some((p) => !p || p === '.' || p === '..' || /[\\\x00-\x1f]/.test(p)))
  )
    throw Error('路径无效或超出远端目录范围')
}
function mutationArgs(target: FileOrigin, op: 'create-folder' | 'delete-file', root: string, name: string) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' ||
      name.includes('/') || name.includes(String.fromCharCode(92)) ||
      [...name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      (op === 'create-folder' && !name.trim())) throw Error('名称无效，不能包含路径或控制字符')
  const spec = Buffer.from(JSON.stringify({op, root, name})).toString('base64')
  return sshCommandArgs(target, 'python3 -I -B -c ' + quote(uploadScript) + ' ' + quote(spec))
}
function writableDirectory(client: FileClient, path: string) {
  validatePathArgs(client, path)
  const root = client.target.root.replace(/^\/workspace(?=\/|$)/, '/opt/claude-code/workspace')
  if (!root.startsWith('/') || root.split('/').includes('..') || posix.normalize(root) === '/') throw Error('远端项目目录无效')
  return posix.join(root, path).replace(/\/$/, '')
}
function normalizeConfiguredWorkspaceRoot(configured?: string): string {
  const trimmed = (configured || '').trim()
  if (!trimmed) return ''
  const normalized = trimmed.replace(/^\/workspace(?=\/|$)/, '/opt/claude-code/workspace').replace(/\/+$/, '')
  if (
    !normalized.startsWith('/') ||
    normalized === '/' ||
    normalized.split('/').some((p) => p === '.' || p === '..' || /[\\\x00-\x1f]/.test(p))
  ) {
    return ''
  }
  return normalized
}
export function resolveClientForRoot(client: FileClient, projectRoot?: string, configuredWorkspaceRoot?: string): FileClient {
  if (!projectRoot || projectRoot === client.target.root) return client
  const normalizedBase = client.target.root.replace(/^\/workspace(?=\/|$)/, '/opt/claude-code/workspace').replace(/\/+$/, '')
  const normalizedTarget = projectRoot.replace(/^\/workspace(?=\/|$)/, '/opt/claude-code/workspace').replace(/\/+$/, '')
  if (normalizedTarget === normalizedBase) return client
  const normalizedConfigured = normalizeConfiguredWorkspaceRoot(configuredWorkspaceRoot)
  if (normalizedConfigured && normalizedTarget === normalizedConfigured) {
    return { ...client, target: { ...client.target, root: normalizedTarget } }
  }
  const targetIsManagedProject =
    /^\/opt\/claude-code\/workspace\/claude\/[^/\x00-\x1f\\]+$/.test(normalizedTarget) &&
    !normalizedTarget.endsWith('/.') &&
    !normalizedTarget.endsWith('/..')
  if (!isManagedClaudeWorkspace(normalizedBase) || !targetIsManagedProject) {
    throw Error('路径无效或超出远端目录范围')
  }
  return { ...client, target: { ...client.target, root: normalizedTarget } }
}
export async function readRemoteHtmlResource(client: FileClient, path: string, signal: AbortSignal): Promise<Buffer> {
  const info = await json(client, 'open-preview', path, signal, {inlineLimit: 256 * 1024})
  if (info.kind !== 'file' || !Number.isSafeInteger(info.size) || info.size < 0 || typeof info.version !== 'string') throw Error('请选择普通文件')
  if (info.size > MAX_PREVIEW) throw Error('文件超过 8 MiB，请下载查看')
  signal.throwIfAborted()
  if (info.encoding === 'zlib+b64' && typeof info.data === 'string') {
    const bytes = inflateSync(Buffer.from(info.data, 'base64'), {maxOutputLength: Math.max(1, info.size)})
    if (bytes.length !== info.size) throw Error('传输不完整')
    return bytes
  }
  const {stdout} = await exec(sshExecutable, args(client, 'read', path, {version:info.version}), {
    windowsHide: true, timeout: 60000, maxBuffer: Math.max(8192, info.size), encoding:'buffer', signal,
  })
  if (stdout.length !== info.size) throw Error('传输不完整')
  return stdout
}

export { warmFileWorker }
export function setupRemoteFiles(
  clientFor: (id: number, key: string) => Promise<FileClient>,
  check: (e: Electron.IpcMainInvokeEvent) => void,
  getConfiguredWorkspaceRoot?: () => string | undefined,
) {
  ipcMain.handle('remote:verify-file',async(e,id:number,key:string,path:string,pair:{local:string;remote:string},projectRoot?:string)=>{
    check(e)
    const c=resolveClientForRoot(await clientFor(id,key),projectRoot,getConfiguredWorkspaceRoot?.())
    if(!pair?.local || !pair.remote)return {state:'未建立同步'}
    const remoteRoot=posix.normalize(pair.remote).replace(/\/+$/,'')
    const full=posix.join(c.target.root,path)
    if(!remoteRoot.startsWith('/')||!full.startsWith(remoteRoot+'/'))return {state:'不在同步目录内'}
    const rel=full.slice(remoteRoot.length+1)
    const textMode=await textHashPolicy(c.target.host,rel)
    const [local,remote]=await Promise.all([localDigest(pair.local,rel,c.lifetime.signal,textMode),json(c,'hash',path,c.lifetime.signal,{textMode})])
    if(!/^[a-f0-9]{64}$/.test(remote.digest))throw Error('远端文件摘要无效')
    return {state:local===null?'仅远端':local===remote.digest?'已校验一致':'待同步',at:Date.now(),relative:rel}
  })
  const downloads=new Map<number,string>()
  ipcMain.handle('remote:reveal-download',(e,id:number)=>{
    check(e)
    const path=downloads.get(id)
    if(path)shell.showItemInFolder(path)
  })
  const running = new Map<string, AbortController>()
  const cacheBase = join(homedir(), '.ttmux', 'previews')
  let cache: Promise<string> | undefined
  let cacheDir: string | undefined
  const previewCache = new Map<string, { version: string; size: number; localPath: string; verifiedAt: number }>()
  const freshStats = new Map<string, { version: string; size: number; at: number }>()

  const previewKey = (target: FileOrigin & { root: string }, relPath: string) =>
    JSON.stringify([target.host, target.options || [], target.root, relPath])

  const getCachedPreview = (key: string) => {
    const entry = previewCache.get(key)
    if (!entry) return undefined
    if (!existsSync(entry.localPath)) {
      previewCache.delete(key)
      return undefined
    }
    // 刷新 LRU 位置
    previewCache.delete(key)
    previewCache.set(key, entry)
    return entry
  }

  const putCachedPreview = (key: string, entry: { version: string; size: number; localPath: string; verifiedAt: number }) => {
    previewCache.delete(key)
    previewCache.set(key, entry)
    while (previewCache.size > PREVIEW_CACHE_MAX) {
      const oldest = previewCache.keys().next().value
      if (oldest === undefined) break
      previewCache.delete(oldest)
    }
  }

  const safePreviewName = (filePath: string) => {
    const name = filePath
      .split('/')
      .pop()!
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[ .]+$/, '')
    return !name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name
  }

  const writePreviewBuffer = async (filePath: string, bytes: Buffer): Promise<string> => {
    cache ??= mkdir(cacheBase, { recursive: true })
      .then(() => mkdtemp(join(cacheBase, 'session-')))
      .then((dir) => (cacheDir = dir))
    const folder = join(await cache, randomUUID())
    await mkdir(folder)
    const dest = join(folder, safePreviewName(filePath).slice(0, 150))
    const stage = join(folder, '.ttmux-' + randomUUID() + '.part')
    try {
      await writeFile(stage, bytes, { flag: 'wx', mode: 0o600 })
      await rename(stage, dest)
      return dest
    } finally {
      await rm(stage, { force: true }).catch(() => {})
    }
  }

  app.on('will-quit', () => {
    for (const c of running.values()) c.abort()
    closeAllFileWorkers()
  })
  ipcMain.handle('remote:cancel', (_e, request: string) => {
    check(_e)
    running.get(request)?.abort()
  })
  ipcMain.handle('remote:create-folder', async (e, id:number, key:string, path:string, name:string, projectRoot?:string) => {
    check(e)
    const c = resolveClientForRoot(await clientFor(id, key), projectRoot, getConfiguredWorkspaceRoot?.())
    const parent = writableDirectory(c, path)
    const args = mutationArgs(c.target, 'create-folder', parent, name)
    try {
      await exec(sshExecutable, args, {windowsHide:true,timeout:15000,signal:c.lifetime.signal})
    } catch (e) {
      throw Error((e as {stderr?:string}).stderr?.trim() || '创建文件夹失败，请检查远端连接')
    }
  })
  ipcMain.handle('remote:files', async (e, id: number, req: string, op: string, path: string, offset = 0, key: string, projectRoot?: string) => {
    check(e)
    if (!/^[\w-]{1,80}$/.test(req) || running.has(req)) throw Error('无效请求')
    const controller = new AbortController(),
      signal = controller.signal
    const abort = () => controller.abort()
    running.set(req, controller)
    let stage: string | undefined
    let c: FileClient | undefined
    try {
      c = resolveClientForRoot(await clientFor(id, key), projectRoot, getConfiguredWorkspaceRoot?.())
      c.lifetime.signal.throwIfAborted()
      signal.throwIfAborted()
      c.lifetime.signal.addEventListener('abort', abort, { once: true })
      if (op === 'delete-file') {
        validatePathArgs(c, path)
        if (!path) throw Error('请选择要删除的文件')
        const slash = path.lastIndexOf('/')
        const parent = writableDirectory(c, slash < 0 ? '' : path.slice(0, slash))
        const args = mutationArgs(c.target, 'delete-file', parent, path.slice(slash + 1))
        try {
          await exec(sshExecutable, args, { windowsHide:true, timeout:15000, signal })
        } catch (error) {
          throw Error((error as {stderr?:string}).stderr?.trim() || '未能确认删除结果，请刷新目录')
        }
        const key = previewKey(c.target, path)
        previewCache.delete(key)
        freshStats.delete(key)
        return true
      }
      if (op === 'upload') {
        const root = writableDirectory(c, path)
        const win = BrowserWindow.fromWebContents(e.sender)
        if (!win) throw Error('文件选择窗口不可用')
        const choice = await dialog.showOpenDialog(win, {title:'选择要上传的文件',properties:['openFile','multiSelections','dontAddToRecent']})
        if (choice.canceled || !choice.filePaths[0]) return null
        signal.throwIfAborted()
        return await uploadFolderFiles(c.target, root, choice.filePaths, signal, (sent, total) => {
          if (!e.sender.isDestroyed()) e.sender.send('remote:progress', req, sent, total)
        })
      }
      if (op === 'search') {
        if (typeof path !== 'string' || path.length > 256 || path.includes('..') || /[\\\x00-\x1f]/.test(path)) {
          throw Error('路径无效或超出远端目录范围')
        }
        return await json(c, 'search', '', signal, { query: path.replace(/^\/+|\/+$/g, '') })
      }
      if (op === 'find') {
        if (!path) throw Error('尚未定位到具体项目，请使用完整项目路径')
        return await json(c, 'find', path, signal)
      }
      if (op === 'exists-batch') {
        let items: unknown = []
        try { items = JSON.parse(path || '[]') } catch { throw Error('无效请求') }
        if (!Array.isArray(items) || items.length > 60) throw Error('无效请求')
        return await json(c, 'exists-batch', '', signal, { items })
      }
      if (op === 'inspect') {
        const keyForPreview = path ? previewKey(c.target, path) : ''
        const cached = keyForPreview ? getCachedPreview(keyForPreview) : undefined
        const nameForRestrict = path ? safePreviewName(path) : ''
        const inlineLimit = path && !previewRestriction(nameForRestrict, 0) ? INLINE_PREVIEW_LIMIT : 0
        const info = await json(c, 'open-preview', path, signal, {
          inlineLimit,
          ...(cached ? { cachedVersion: cached.version } : {}),
        })
        if (info.kind === 'file' && typeof info.version === 'string' && Number.isSafeInteger(info.size)) {
          const now = Date.now()
          freshStats.delete(keyForPreview)
          freshStats.set(keyForPreview, { version: info.version, size: info.size, at: now })
          while (freshStats.size > PREVIEW_CACHE_MAX) {
            const oldest = freshStats.keys().next().value
            if (oldest === undefined) break
            freshStats.delete(oldest)
          }
          if (info.unchanged === true && cached) {
            cached.verifiedAt = now
          } else if (info.encoding === 'zlib+b64' && typeof info.data === 'string' && !previewRestriction(nameForRestrict, info.size)) {
            const bytes = inflateSync(Buffer.from(info.data, 'base64'))
            if (bytes.length === info.size) {
              const localPath = await writePreviewBuffer(path, bytes)
              putCachedPreview(keyForPreview, { version: info.version, size: info.size, localPath, verifiedAt: now })
            }
          }
        }
        signal.throwIfAborted()
        return {
          kind: info.kind,
          size: info.size,
          downloadReason: info.kind === 'file' ? previewRestriction(path, info.size) : '',
        }
      }
      if (op === 'list') return await json(c, 'list', path, signal, { offset })
      if (op !== 'preview' && op !== 'download') throw Error('不支持的操作')
      const pKey = previewKey(c.target, path)
      const cached = op === 'preview' ? getCachedPreview(pKey) : undefined
      if (op === 'preview' && cached && Date.now() - cached.verifiedAt < FRESH_PREVIEW_MS) {
        return cached.localPath
      }
      let size: number
      let version: string
      if (op === 'preview') {
        const nameForRestrict = safePreviewName(path)
        const baseRestrict = previewRestriction(nameForRestrict, 0)
        if (baseRestrict) throw Error(baseRestrict)
        const fresh = freshStats.get(pKey)
        if (fresh && Date.now() - fresh.at < FRESH_PREVIEW_MS && fresh.size > INLINE_PREVIEW_LIMIT) {
          size = fresh.size
          version = fresh.version
        } else {
          const info = await json(c, 'open-preview', path, signal, {
            inlineLimit: INLINE_PREVIEW_LIMIT,
            ...(cached ? { cachedVersion: cached.version } : {}),
          })
          if (info.kind !== 'file') throw Error('暂不支持预览此类型')
          if (!Number.isSafeInteger(info.size) || info.size < 0 || typeof info.version !== 'string')
            throw Error('远端元数据无效')
          const restriction = previewRestriction(nameForRestrict, info.size)
          if (restriction) throw Error(restriction)
          if (info.unchanged === true && cached) {
            cached.verifiedAt = Date.now()
            return cached.localPath
          }
          if (info.encoding === 'zlib+b64' && typeof info.data === 'string') {
            const bytes = inflateSync(Buffer.from(info.data, 'base64'))
            if (bytes.length !== info.size) throw Error('传输不完整')
            const localPath = await writePreviewBuffer(path, bytes)
            putCachedPreview(pKey, { version: info.version, size: info.size, localPath, verifiedAt: Date.now() })
            return localPath
          }
          size = info.size
          version = info.version
        }
      } else {
        const statInfo = await json(c, 'stat', path, signal)
        size = statInfo.size
        version = statInfo.version
      }
      if (!Number.isSafeInteger(size) || size < 0 || typeof version !== 'string')
        throw Error('远端元数据无效')
      let dest: string
      let previous: Awaited<ReturnType<typeof lstat>> | undefined
      const name = path
        .split('/')
        .pop()!
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/[ .]+$/, '')
      const safeName = !name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name
      if (op === 'preview') {
        const restriction=previewRestriction(name,size)
        if(restriction)throw Error(restriction)
        cache ??= mkdir(cacheBase, { recursive: true })
          .then(() => mkdtemp(join(cacheBase, 'session-')))
          .then((dir) => (cacheDir = dir))
        const folder = join(await cache, randomUUID())
        await mkdir(folder)
        dest = join(folder, safeName.slice(0, 150))
      } else {
        const win = BrowserWindow.fromWebContents(e.sender)
        if (!win) throw Error('保存窗口不可用')
        const choice = await dialog.showSaveDialog(win, {
          defaultPath: safeName,
          properties: ['showOverwriteConfirmation'],
        })
        if (choice.canceled || !choice.filePath) return null
        dest = choice.filePath
        previous = await lstat(dest).catch((err) => {
          if (err.code === 'ENOENT') return undefined
          throw err
        })
        if (previous && !previous.isFile()) throw Error('请选择普通文件')
      }
      signal.throwIfAborted()
      stage = join(dirname(dest), '.ttmux-' + randomUUID() + '.part')
      const ssh = spawn(sshExecutable, args(c, 'read', path, { version }), {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        signal,
      })
      const done = new Promise<void>((resolve, reject) => {
        ssh.once('error', reject)
        ssh.once('close', (code) => (code === 0 ? resolve() : reject(Error('远端读取中断或文件已变化'))))
      })
      ssh.stderr.resume()
      let received = 0,
        last = 0
      const idle = setTimeout(abort, 60000)
      const count = new Transform({
        transform(chunk, _enc, cb) {
          idle.refresh()
          received += chunk.length
          if (received > size) return cb(Error('文件大小已变化'))
          if (Date.now() - last > 120 || received === size) {
            last = Date.now()
            if (!e.sender.isDestroyed()) e.sender.send('remote:progress', req, received, size)
          }
          cb(null, chunk)
        },
      })
      const streaming = pipeline(ssh.stdout, count, createWriteStream(stage, { flags: 'wx', mode: 0o600 }), {
        signal,
      })
      try {
        await Promise.all([done, streaming])
      } finally {
        clearTimeout(idle)
        ssh.kill()
        await Promise.allSettled([done, streaming])
      }
      signal.throwIfAborted()
      if (received !== size) throw Error('传输不完整')
      if (previous) {
        const now = await lstat(dest)
        if (now.ino !== previous.ino || now.size !== previous.size || now.mtimeMs !== previous.mtimeMs)
          throw Error('本地目标已变化，未覆盖')
        await rename(stage, dest)
      } else if (op === 'preview') {
        await rename(stage, dest)
        putCachedPreview(pKey, { version, size, localPath: dest, verifiedAt: Date.now() })
      } else await link(stage, dest) // exclusive publication; do not replace a file that appeared during download
      if(op==='download')downloads.set(id,dest)
      return dest
    } finally {
      c?.lifetime.signal.removeEventListener('abort', abort)
      controller.abort()
      running.delete(req)
      if (stage) await rm(stage, { force: true }).catch(() => {})
    }
  })
  // Each run owns its private preview directory; never remove a user-selected download.
  app.on('will-quit', () => {
    if (cacheDir) {
      try {
        rmSync(cacheDir, { recursive: true, force: true })
      } catch {
        /* open preview on Windows */
      }
    }
  })
}
