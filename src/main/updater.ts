// 从 GitHub Release 获取并校验安装程序。
import { BrowserWindow, app, ipcMain } from 'electron'
import { createReadStream, createWriteStream } from 'fs'
import { rm } from 'fs/promises'
import { pipeline } from 'stream/promises'
import { join } from 'path'
import { spawn } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import type { UpdaterState } from '../shared/updater'
import { mlog } from './log'

interface UpdateInfo {
  version: string
  url: string
  hash?: string
  hashAlgorithm?: 'sha256' | 'sha512'
  size?: number
  releaseNotes?: string
  releaseDate?: string
}

const REPO_OWNER = 'basontam'
const REPO_NAME = 'claude-remote'
const LATEST_YML_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest/download/latest.yml`
const API_LATEST_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`
const RELEASES_DOWNLOAD_BASE = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/`

export interface ParsedLatestYml {
  version: string
  path: string
  sha512: string
  releaseDate?: string
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1)
  }
  return s
}

/**
 * 严格解析 electron-builder 生成的 latest.yml：
 * 仅接受语义化版本号、受信任的官方安装包文件名以及合法 64 字节 base64 SHA-512 摘要。
 */
export function parseLatestYml(raw: string): ParsedLatestYml | null {
  if (!raw || raw.length > 65536) return null
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)
  let version = ''
  let path = ''
  let sha512 = ''
  let releaseDate = ''
  let inFiles = false
  const fileEntries: Array<{ url?: string; sha512?: string }> = []

  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (!/^\s/.test(line)) {
      inFiles = false
      const m = /^([A-Za-z0-9_]+):(.*)$/.exec(line)
      if (!m) continue
      const key = m[1]
      const val = unquoteYamlScalar(m[2])
      if (key === 'files') {
        inFiles = true
      } else if (key === 'version') {
        version = val
      } else if (key === 'path') {
        path = val
      } else if (key === 'sha512') {
        sha512 = val
      } else if (key === 'releaseDate') {
        releaseDate = val
      }
      continue
    }
    if (inFiles) {
      const itemStart = /^\s+-\s+([A-Za-z0-9_]+):(.*)$/.exec(line)
      if (itemStart) {
        const entry: { url?: string; sha512?: string } = {}
        const key = itemStart[1]
        const val = unquoteYamlScalar(itemStart[2])
        if (key === 'url') entry.url = val
        else if (key === 'sha512') entry.sha512 = val
        fileEntries.push(entry)
        continue
      }
      const itemProp = /^\s+([A-Za-z0-9_]+):(.*)$/.exec(line)
      if (itemProp && fileEntries.length > 0) {
        const current = fileEntries[fileEntries.length - 1]
        const key = itemProp[1]
        const val = unquoteYamlScalar(itemProp[2])
        if (key === 'url') current.url = val
        else if (key === 'sha512') current.sha512 = val
      }
    }
  }

  if (!/^\d+\.\d+\.\d+$/.test(version)) return null
  const allowedNames = [`Claude-Remote-${version}-x64-setup.exe`, `ttmux-${version}-x64-setup.exe`]
  if (!allowedNames.includes(path)) return null
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sha512) || Buffer.from(sha512, 'base64').length !== 64) return null

  const matchingEntry = fileEntries.find(e => e.url === path)
  if (matchingEntry?.sha512 && matchingEntry.sha512 !== sha512) return null

  return { version, path, sha512, ...(releaseDate ? { releaseDate } : {}) }
}

export type { UpdaterState }

// 简单 semver 比较：返回 true 如果 remote > local
function isNewerVersion(remote: string, local: string): boolean {
  const r = remote.split('.').map(Number)
  const l = local.split('.').map(Number)
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const rv = r[i] || 0
    const lv = l[i] || 0
    if (rv > lv) return true
    if (rv < lv) return false
  }
  return false
}

async function downloadFile(info:UpdateInfo,dest:string,onProgress:(percent:number)=>void) {
  const res=await fetch(info.url,{signal:AbortSignal.timeout(15*60*1000)})
  if(!res.ok||!res.body)throw Error('安装包下载失败（'+res.status+'）')
  const length=Number(res.headers.get('content-length'))
  const total=info.size ?? length
  const sizeMismatch='安装包大小与发布记录不符'
  if(info.size && length>0 && !res.headers.has('content-encoding') && length!==info.size){
    await res.body.cancel()
    throw Error(sizeMismatch)
  }
  const body=res.body as unknown as AsyncIterable<Uint8Array>
  async function* checkedChunks() {
    let received=0,last=-1
    for await(const chunk of body){
      received+=chunk.byteLength
      if(info.size && received>info.size)throw Error(sizeMismatch)
      const percent=Math.min(100,Math.floor(received/total*100))
      if(total>0&&percent!==last){last=percent;onProgress(percent)}
      yield chunk
    }
    if(info.size && received!==info.size)throw Error(sizeMismatch)
  }
  await pipeline(checkedChunks(),createWriteStream(dest,{flags:'wx'}))
}

async function verifyFileHash(file: string, algorithm: 'sha256' | 'sha512', expected: string) {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest(algorithm === 'sha512' ? 'base64' : 'hex') === expected
}

function digestKey(info: UpdateInfo | null | undefined): string {
  return info?.hash && info.hashAlgorithm ? `${info.hashAlgorithm}:${info.hash}` : ''
}

let notifiedVersion: string | null = null
let checkInterval: ReturnType<typeof setInterval> | null = null
let retryCheck: ReturnType<typeof setTimeout> | undefined
let initialCheck:ReturnType<typeof setTimeout>|undefined
let cleanupFocusListener: (() => void) | undefined
let cleanupProgress: (() => void) | undefined

export interface UpdateProgressState {
  active: boolean
  progress: number
  installing?: boolean
  version?: string
}

const AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000
const FOCUS_CHECK_COOLDOWN_MS = 15 * 60 * 1000

export function setupAutoUpdater(
  getMainWindow: () => BrowserWindow | null,
  canInstall: (force?: boolean) => Promise<boolean>,
  authorize?: (event: Electron.IpcMainInvokeEvent) => void,
  onProgress?: (state: UpdateProgressState) => boolean | void,
) {
  const currentVersion = app.getVersion()
  let installing=false, downloading=false
  let downloadedFilePath:string|null=null, latestUpdateInfo:UpdateInfo|null=null
  let checking:Promise<UpdateInfo>|undefined
  let retryAt=0
  let lastAutoCheckAt=0
  let lastProgressKey = ''
  const releaseMetaCache = new Map<string, { releaseNotes: string; releaseDate: string }>()

  function reportProgress(state: UpdateProgressState) {
    const pct = state.active ? (state.installing ? 100 : Math.max(0, Math.min(100, Math.round(state.progress)))) : -1
    const key = `${state.active ? 1 : 0}:${state.installing ? 1 : 0}:${pct}:${state.version || ''}`
    if (key === lastProgressKey) return
    lastProgressKey = key
    const allowTaskbar = onProgress?.({ ...state, progress: Math.max(0, pct) }) !== false
    if (!allowTaskbar) return
    const win = getMainWindow()
    if (!win || win.isDestroyed() || typeof win.setProgressBar !== 'function') return
    try {
      if (!state.active) {
        win.setProgressBar(-1)
      } else if (state.installing || pct <= 0) {
        win.setProgressBar(2, { mode: 'indeterminate' })
      } else {
        win.setProgressBar(Math.min(1, pct / 100), { mode: 'normal' })
      }
    } catch {}
  }
  cleanupProgress = () => reportProgress({ active: false, progress: 0 })
  let snapshot: UpdaterState = {
    status: 'idle',
    currentVersion,
    ...(process.argv.includes('--updated') ? { justUpdated: true } : {}),
  }

  function emitState() {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('updater:state', { ...snapshot })
    }
  }

  function setSnapshot(next: Partial<UpdaterState>) {
    snapshot = { ...snapshot, ...next, currentVersion }
    emitState()
  }

  function rateLimitMessage() {
    return 'GitHub API 已限流，可在 '+new Date(retryAt).toLocaleString('zh-CN')+' 后重试'
  }

  function applyApiRateLimit(response: Response): boolean {
    if (response.status===429 || (response.status===403 && response.headers.get('x-ratelimit-remaining')==='0')) {
      const after=Number(response.headers.get('retry-after'))
      const reset=after>0?Date.now()+after*1000:Number(response.headers.get('x-ratelimit-reset'))*1000
      if (Number.isFinite(reset) && reset>Date.now()) {
        retryAt=reset
        return true
      }
    }
    return false
  }

  async function fetchOptionalReleaseMeta(version: string): Promise<{ releaseNotes: string; releaseDate: string }> {
    const cached = releaseMetaCache.get(version)
    if (cached !== undefined) return cached
    if (Date.now() < retryAt) return { releaseNotes: '', releaseDate: '' }
    try {
      const res = await fetch(
        `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/tags/v${version}`,
        { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ttmux-workbench' }, signal: AbortSignal.timeout(4000) },
      )
      if (applyApiRateLimit(res) || !res.ok) return { releaseNotes: '', releaseDate: '' }
      const data = await res.json() as { body?: unknown; published_at?: unknown }
      const meta = {
        releaseNotes: typeof data?.body === 'string' ? data.body : '',
        releaseDate: typeof data?.published_at === 'string' ? data.published_at : '',
      }
      releaseMetaCache.set(version, meta)
      return meta
    } catch {
      return { releaseNotes: '', releaseDate: '' }
    }
  }

  async function fetchReleaseFromLatestYml(): Promise<UpdateInfo | null> {
    try {
      const res = await fetch(LATEST_YML_URL, {
        headers: { 'User-Agent': 'ttmux-workbench', 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) return null
      const text = await res.text()
      const parsed = parseLatestYml(text)
      if (!parsed) return null
      if (!isNewerVersion(parsed.version, currentVersion)) {
        return { version: parsed.version, url: '', hash: '', hashAlgorithm: 'sha512' }
      }
      const meta = await fetchOptionalReleaseMeta(parsed.version)
      return {
        version: parsed.version,
        url: `${RELEASES_DOWNLOAD_BASE}v${parsed.version}/${parsed.path}`,
        hash: parsed.sha512,
        hashAlgorithm: 'sha512',
        releaseNotes: meta.releaseNotes,
        releaseDate: parsed.releaseDate || meta.releaseDate,
      }
    } catch {
      return null
    }
  }

  async function fetchReleaseFromApi(): Promise<UpdateInfo> {
    if (Date.now()<retryAt) throw Error(rateLimitMessage())
    const response=await fetch(API_LATEST_URL,{headers:{Accept:'application/vnd.github+json','User-Agent':'ttmux-workbench'},signal:AbortSignal.timeout(20000)})
    if (applyApiRateLimit(response)) {
      throw Error(rateLimitMessage())
    }
    if(!response.ok)throw Error('GitHub Release 检查失败（'+response.status+'）')
    const r=await response.json() as {tag_name:string;draft:boolean;prerelease:boolean;assets:{name:string;browser_download_url:string;digest?:string}[];body?:string;published_at:string}
    const version=r.tag_name.replace(/^v/,'')
    if(r.draft || r.prerelease || !/^\d+\.\d+\.\d+$/.test(version))throw Error('发布版本无效')
    if(!isNewerVersion(version,currentVersion))return {version,url:'',hash:'',hashAlgorithm:'sha256'}
    const asset=r.assets.find(a=>a.name===`Claude-Remote-${version}-x64-setup.exe`)
      ?? r.assets.find(a=>a.name===`ttmux-${version}-x64-setup.exe`)
    if(!asset?.digest?.match(/^sha256:[0-9a-f]{64}$/) || asset.browser_download_url!==RELEASES_DOWNLOAD_BASE+r.tag_name+'/'+asset.name)throw Error('未找到带校验码的统一客户端安装包')
    return {version,url:asset.browser_download_url,hash:asset.digest.slice(7),hashAlgorithm:'sha256',releaseNotes:r.body,releaseDate:r.published_at}
  }

  async function fetchRelease():Promise<UpdateInfo> {
    // 优先走 GitHub Release 静态分发通道读取 latest.yml（含 SHA-512，不受 api.github.com 60次/小时匿名限流影响）；
    // 仅当静态清单不可用或解析失败（如历史旧版发布无 latest.yml）时才回退到 GitHub REST API。
    const fromStatic = await fetchReleaseFromLatestYml()
    if (fromStatic) return fromStatic
    return fetchReleaseFromApi()
  }

  function releaseInfo() {
    checking??=fetchRelease().finally(()=>{checking=undefined})
    return checking
  }

  const updateInProgress = () => downloading || installing || snapshot.status === 'downloaded'

  async function checkForUpdates(allowRetry = true) {
    if (updateInProgress()) return
    clearTimeout(retryCheck)
    lastAutoCheckAt = Date.now()
    try {
      const info=await releaseInfo()
      setSnapshot({autoCheck: {completedAt: Date.now(), failed: false}})
      if (updateInProgress()) return
      if (!isNewerVersion(info.version, currentVersion)) {
        latestUpdateInfo=null
        notifiedVersion=null
        if (!downloading && !installing) {
          setSnapshot({ status: 'idle', version: undefined, releaseNotes: undefined, releaseDate: undefined, progress: undefined, error: undefined })
        }
        return
      }

      // 重复通知抑制
      if (notifiedVersion === info.version && digestKey(latestUpdateInfo)===digestKey(info)) return
      notifiedVersion = info.version
      latestUpdateInfo = info
      if (!downloading && !installing) {
        setSnapshot({
          status: 'available',
          version: info.version,
          releaseNotes: info.releaseNotes || '',
          releaseDate: info.releaseDate || '',
          progress: undefined,
          error: undefined,
        })
      }

      mlog('Updater', `New version available: ${info.version} (current: ${currentVersion})`)

      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        win.webContents.send('updater:available', {
          version: info.version,
          releaseNotes: info.releaseNotes || '',
          releaseDate: info.releaseDate || '',
        })
      }
    } catch (e: any) {
      setSnapshot({autoCheck: {completedAt: Date.now(), failed: true}})
      if (allowRetry) {
        retryCheck = setTimeout(() => void checkForUpdates(false), Math.max(60_000, retryAt - Date.now()))
      }
      console.warn('[Updater] Check failed:', e.message)
    }
  }

  ipcMain.handle('updater:state', () => ({ ...snapshot }))
  ipcMain.handle('updater:dismiss-updated', () => {
    if (snapshot.justUpdated) {
      setSnapshot({ justUpdated: false })
    }
  })

  // IPC: 手动触发检测，返回结果
  ipcMain.handle('updater:check', async event => {
    authorize?.(event)
    notifiedVersion = null // 允许重新通知
    lastAutoCheckAt = Date.now()
    try {
      const info=await releaseInfo()
      if (!isNewerVersion(info.version, currentVersion)) {
        latestUpdateInfo=null
        if (!downloading && !installing) {
          setSnapshot({ status: 'idle', version: undefined, releaseNotes: undefined, releaseDate: undefined, progress: undefined, error: undefined })
        }
        return { status: 'up-to-date', version: currentVersion, publishedVersion:info.version }
      }

      notifiedVersion = info.version
      latestUpdateInfo = info
      if (!downloading && !installing) {
        setSnapshot({
          status: 'available',
          version: info.version,
          releaseNotes: info.releaseNotes || '',
          releaseDate: info.releaseDate || '',
          progress: undefined,
          error: undefined,
        })
      }

      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        win.webContents.send('updater:available', {
          version: info.version,
          releaseNotes: info.releaseNotes || '',
          releaseDate: info.releaseDate || '',
        })
      }
      return { status: 'available', version: info.version }
    } catch (e: any) {
      return { status: 'error', message: e.message }
    }
  })

  // IPC: 触发下载
  ipcMain.handle('updater:download', async event => {
    authorize?.(event)
    const info=latestUpdateInfo
    const expectedKey = digestKey(info)
    if (!info?.hash || !info.hashAlgorithm || !expectedKey) return {success:false,error:'缺少更新信息'}
    if(downloading||installing)return {success:false,error:'更新正在进行'}
    downloading=true
    setSnapshot({ status: 'downloading', version: info.version, progress: 0, error: undefined })
    reportProgress({ active: true, progress: 0, version: info.version })
    const win=getMainWindow()
    const destPath=join(app.getPath('temp'),`Claude-Remote-setup-${info.version}-${randomUUID()}.exe`)
    try {
      await downloadFile(info,destPath,percent=>{
        snapshot = { ...snapshot, status: 'downloading', progress: percent }
        reportProgress({ active: true, progress: percent, version: info.version })
        if(win&&!win.isDestroyed()){
          win.webContents.send('updater:progress',{percent})
          win.webContents.send('updater:state', { ...snapshot })
        }
      })
      if(!await verifyFileHash(destPath,info.hashAlgorithm,info.hash))throw Error(`${info.hashAlgorithm.toUpperCase()} 校验失败，文件可能损坏`)
      if(digestKey(latestUpdateInfo)!==expectedKey)throw Error('发布版本已变更，请重新下载')
      if(downloadedFilePath)await rm(downloadedFilePath,{force:true})
      downloadedFilePath=destPath
      setSnapshot({ status: 'downloaded', version: info.version, progress: 100, error: undefined })
      reportProgress({ active: true, progress: 100, installing: true, version: info.version })
      if(win&&!win.isDestroyed())win.webContents.send('updater:downloaded',{path:destPath,version:info.version})
      return {success:true}
    } catch (e: any) {
      await rm(destPath,{force:true})
      setSnapshot({ status: 'error', error: e.message })
      reportProgress({ active: false, progress: 0 })
      if (win && !win.isDestroyed()) {
        win.webContents.send('updater:error', { message: e.message })
      }
      return { success: false, error: e.message }
    }finally{downloading=false}
  })

  // IPC: 触发安装（免打扰静默 NSIS：退出旧端 → 无弹窗覆盖安装 → 自动启动新版）
  ipcMain.handle('updater:install', async (event, force?: boolean) => {
    authorize?.(event)
    if (force !== undefined && typeof force !== 'boolean') throw Error('更新确认参数无效')
    if(installing||downloading)return 'busy'
    installing=true
    let launched=false
    try {
      const info=latestUpdateInfo
      const expectedKey = digestKey(info)
      if(!await canInstall(force)){
        reportProgress({ active: false, progress: 0 })
        return 'busy'
      }
      if(!downloadedFilePath||!info?.hash||!info.hashAlgorithm||!await verifyFileHash(downloadedFilePath,info.hashAlgorithm,info.hash))
        throw Error('已下载的安装文件需要重新校验')
      if(!await canInstall(force)){
        reportProgress({ active: false, progress: 0 })
        return 'busy'
      }
      if(digestKey(latestUpdateInfo)!==expectedKey)throw Error('发布版本已变更，请重新下载')
      setSnapshot({ status: 'installing', version: info.version, error: undefined })
      reportProgress({ active: true, progress: 100, installing: true, version: info.version })
      // /S 静默无弹窗；--updated 优雅等待当前进程退出并保留快捷方式；--force-run 安装完成后自动重新打开新版。
      const child = spawn(downloadedFilePath, ['/S', '--updated', '--force-run'], {
        windowsHide:true,
        detached: true,
        stdio: 'ignore',
      })
      await new Promise<void>((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject)})
      launched=true
      child.unref()

      // 快速退出当前实例，让 NSIS 在优雅等待窗口内无缝完成替换并自动重启新版
      setTimeout(() => app.quit(), 150)
      return 'installing'
    } catch (e: any) {
      setSnapshot({ status: 'error', error: e.message })
      reportProgress({ active: false, progress: 0 })
      throw Error('安装程序启动失败：'+e.message)
    }finally{if(!launched)installing=false}
  })

  // 启动时延迟 5 秒开始第一次检测
  initialCheck=setTimeout(checkForUpdates, 5000)

  // 每 30 分钟后台自动探测一次 GitHub Release
  checkInterval = setInterval(checkForUpdates, AUTO_CHECK_INTERVAL_MS)

  // 窗口重新聚焦（例如休眠/锁屏恢复）时按 15 分钟冷却自动补检
  const mainWin = getMainWindow()
  if (mainWin && !mainWin.isDestroyed() && typeof mainWin.on === 'function') {
    const onFocus = () => {
      if (downloading || installing) return
      if (Date.now() - lastAutoCheckAt >= FOCUS_CHECK_COOLDOWN_MS) {
        void checkForUpdates()
      }
    }
    mainWin.on('focus', onFocus)
    cleanupFocusListener = () => {
      try { if (!mainWin.isDestroyed()) mainWin.removeListener('focus', onFocus) } catch {}
    }
  }
}

export function stopAutoUpdater() {
  clearTimeout(initialCheck)
  clearTimeout(retryCheck)
  if (checkInterval) {
    clearInterval(checkInterval)
    checkInterval = null
  }
  cleanupFocusListener?.()
  cleanupFocusListener = undefined
  cleanupProgress?.()
  cleanupProgress = undefined
}
