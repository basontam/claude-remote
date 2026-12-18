// Electron 主进程 — 窗口管理 + PTY 进程池
import { app, BrowserWindow, nativeTheme, ipcMain, shell, Notification, webContents, nativeImage, dialog, powerMonitor } from 'electron'
import { requestSessionFlush } from './sessionFlush'
import { completeMacUpdateStartup } from './macUpdateInstall'
import { promises as rawFs } from 'original-fs'
import { configureAppIdentity, WINDOWS_APP_ID } from './appIdentity'
import { offerFirstRunInstall } from './firstRunInstall'
import { findOwnedLocalTask, hasLiveLocalRegistration } from './localTask'
import { homedir } from 'os'
import { isAbsolute, join, parse, posix, resolve } from 'path'
import * as pty from 'node-pty'
import { RemoteAttach, probe, sshExecutable, type FreshLaunchSpec } from './remoteAttach'
import { readTranscript, peekTranscript, readEarlierTranscript, readSubagentTranscript, onActiveSubagentsChanged, onSessionCwdObserved, onRemoteTurnEnded } from './conversation'
import { discoverDirectory, readRemoteHtmlResource, resolveClientForRoot, setupRemoteFiles, warmFileWorker } from './remoteFiles'
import { attachBrowserGuests, createHtmlPreview, registerHtmlPreviewScheme, releaseHtmlPreview } from './htmlPreview'
import { openLocalHtml } from './htmlPreviewLocal'
import { closeAllFileWorkers, closeFileWorkersByKey, closeIdleFileWorkers } from './remoteFileWorker'
import { directoryReporter, managedDirectoryReporter, FileDirectories, manualOrigin, type FileOrigin } from './fileDiscovery'
import { binding, type RemoteBinding } from '../shared/remoteWorkspace'
import { saveSession, loadSession, setupSessionBufferIPC } from './session'
import { getNotifications, pushBallEvent, setNotificationPanes, syncRemoteApprovals, clearRemoteApproval, clearRemoteApprovalsForPty } from './floatingBall'
import type { NewNotification, NotificationPane } from '../shared/notification'
import { setupSmartPaste } from './smartPaste'
import { setupFileSystemIPC, refreshAllowedRoots } from './filesystem'
import { setupConfigIPC, loadConfig } from './config'
import { startSocketServer, stopSocketServer, handleRendererResponse } from './socket'
import { setupCustomCommandsIPC } from './customCommands'
import { setupClaudeTeamsIPC } from './claudeTeams'
import { createTray, destroyTray, revealWorkspaceWindow } from './tray'
import { forceDetachPeers, onControlIdleObserved, onVerifiedSessionContext, setupSessionControlsIPC, submitNativeSendNow } from './sessionControls'
import { closeAllHostWorkers, closeControlWorker, closeIdleControlWorker, closeIdleHostWorkers, probeHostCommands, probeHostConfirm, probeHostEnsure, probeHostInspect, probeHostVersion, warmupHostSession } from './sessionControlWorker'
import { bindManagedContext, receiveVerifiedContext, reconcileRemoteIdle, setupClaudeMonitorIPC, updateActiveSubagents } from './claudeMonitor'
import { setupNotchBridgeIPC } from './notchBridge'
import { QUEUE_SUBMIT_KEYS, quotaSample } from '../shared/sessionControls'
import { setupVaultIPC } from './vault'
import { setupUrlDetectorIPC } from './urlDetector'
import { buildAppMenu, loadRecent, addRecent, clearRecent } from './appMenu'
import { macTerminalsIdle, setupAutoUpdater, settleMacUpdate, stopAutoUpdater } from './updater'
import { updateMacDockProgress } from './macDockProgress'
import { applyBallSettingsFromConfig, createFloatingBall, destroyFloatingBall, getFloatingBallWindow } from './floatingBall'
import { setupQuakeHotkey, teardownQuakeHotkey } from './hotkey'
import { mlog, logRendererFailure } from './log'
import { closeTranscriptReaders, onTranscriptChanged, warmLiveReader } from './transcriptReader'
import { buildInstallCommand } from './usageRelay'
import relaySource from '../../resources/remote/ttmux-relay.py?raw'
import { type ProcessRecord, isProcessRecordMatch, isAgentProcessRecord, isAgentPgrepLine, isRemoteLauncherRecord, isRemoteLauncherPgrepLine } from './agentProcess'

registerHtmlPreviewScheme()
configureAppIdentity()
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.exit(0)

// 显式退出时才销毁会话。
let isQuitting = false
let savingBeforeQuit = false
let installInFlight: Promise<void> | undefined
app.on('before-quit', event => {
  if (isQuitting) return
  const win = getMainWindowSafe()
  if (!win) { isQuitting = true; return }
  event.preventDefault()
  if (savingBeforeQuit) return
  savingBeforeQuit = true
  void (async () => {
    try {
      await installInFlight
      await settleMacUpdate()
      await requestSessionFlush(win.webContents)
    } catch (error) {
      console.error('[Session] 退出前保存失败:', error)
      const result = await dialog.showMessageBox({
        type: 'warning', title: '会话尚未保存',
        message: '未能确认会话和终端输出已保存。直接退出可能丢失最近的内容。',
        buttons: ['取消退出', '仍然退出'], defaultId: 0, cancelId: 0,
      })
      if (result.response !== 1) return
    } finally {
      savingBeforeQuit = false
    }
    isQuitting = true
    app.quit()
  })()
})
app.on('will-quit', () => {
  isQuitting = true
  ptyProcesses.forEach(proc => { try { proc.kill() } catch {} })
  ptyProcesses.clear()
  for (const client of remotes.values()) client.close()
  remotes.clear()
  stopSocketServer()
  // T8：updater.ts 导出了 stopAutoUpdater 但从未被调用，
  // 4 小时轮询的 interval 在退出流程中不会被清理
  stopAutoUpdater()
  // V6-3：注销全局热键，否则残留注册会影响下次启动
  teardownQuakeHotkey()
  destroyFloatingBall()
  destroyTray()
})

// PTY 实例池
const ptyProcesses = new Map<number, pty.IPty>()
const launchedShells = new WeakMap<pty.IPty,string>()
let nextPtyId = 1
const remotes = new Map<number, RemoteAttach>()
const remotePaneIds = new Map<number, number>()
let activeQuotaPty:number|null=null
let activeQuotaHost=''
const directories = new FileDirectories(discoverDirectory)
const directoryHints = new Map<number, {key: string; path: string; source?: 'pty' | 'transcript'}>()
function forgetDirectory(id: number) {
  const hint = directoryHints.get(id)
  if (hint) closeFileWorkersByKey(hint.key)
  const managed = remotes.get(id)
  if (managed) closeFileWorkersByKey('tmux:' + id + ':' + managed.target.identity)
  directories.forget(id)
  directoryHints.delete(id)
}
async function fileOrigin(id: number): Promise<FileOrigin | undefined> {
  const managed = remotes.get(id)
  if (managed) return managed.status.phase === 'connected'
    ? { ...managed.target, session: managed.connectedSession ?? managed.target.session, key: 'tmux:' + id + ':' + managed.target.identity } : undefined
  const shell = ptyProcesses.get(id)
  if (!shell || process.platform !== 'win32') return
  const records = await readWindowsProcesses()
  if (shell === ptyProcesses.get(id)) return manualOrigin(shell.pid, records)
}
async function locateDirectory(id: number) {
  const origin = await fileOrigin(id), hint = directoryHints.get(id)
  if (!origin || hint?.key !== origin.key) directoryHints.delete(id)
  const view = await directories.locate(id, origin, origin && hint?.key === origin.key ? hint.path : undefined)
  if (view?.root && !view.loginFallback) {
    try {
      warmFileWorker(directories.client(id, view.key))
    } catch {
      /* ignore warmup error */
    }
  }
  return view
}
import { registerWorkbench, scheduleBackground, syncInProgress } from './workbench'
import {readTokenActivity} from './tokenActivity'
import {registerAdvisor} from './advisor'
import {registerRemoteRelay} from './remoteRelay'
import { emptyRemoteQuota, forgetRemoteQuotaRoute, publishedQuotaChanged, readHostQuota, readRemoteQuota, recordRemoteQuota } from './remoteQuota'
import {PublishedQuotas} from './publishedQuotas'
import {fetchLifecycleQuota,validQuotaHost} from './lifecycleQuota'
import type { RemoteQuotaScreenSample, RemoteQuotaTarget } from '../shared/remoteQuota'
import { registerAttachments, uploadingAttachments } from './attachments'
registerWorkbench(requireWorkspaceWindow)
registerAdvisor(requireWorkspaceWindow)
registerRemoteRelay(requireWorkspaceWindow)
const publishedQuotas=new PublishedQuotas(fetchLifecycleQuota,publishedQuotaChanged,()=>join(app.getPath('userData'),'published-quotas'))
ipcMain.handle('workbench:tokenActivity',(e,target)=>{requireWorkspaceWindow(e);return readTokenActivity(target)})
ipcMain.handle('remoteQuota:read', (event, target:RemoteQuotaTarget={}) => {
  const fromBall=event.sender===getFloatingBallWindow()?.webContents
  if(!fromBall)requireWorkspaceWindow(event)
  if(event.senderFrame!==event.sender.mainFrame)throw Error('无权查询远端额度')
  const id=fromBall?activeQuotaPty:target?.paneId
  const managed=typeof id==='number'?remotes.get(id):undefined
  const connection=managed?.status.phase==='connected'?managed.status.clientToken:undefined
  const sender=event.sender
  const senderId=sender.id
  const host=fromBall?activeQuotaHost:(managed?.target.host??target?.host)
  const refresh=target?.mode==='refresh'||target?.mode==='manual'
  const hostOnly=fromBall?host!==managed?.target.host || !connection || !managed?.target.claudeSessionId:
    id==null && !target?.connection
  if(hostOnly && host && host===activeQuotaHost){
    const value=readHostQuota(host,senderId,reading=>{
      if(sender.isDestroyed())forgetRemoteQuotaRoute(senderId)
      else if(activeQuotaHost===host)sender.send('remoteQuota:updated',reading)
    },publishedQuotas)
    if(refresh)void publishedQuotas.refresh(host,target?.mode==='manual')
    return value
  }
  if(typeof id!=='number' || !managed?.target.claudeSessionId || !connection ||
      !fromBall && target?.connection!==connection || fromBall && host!==managed.target.host)
    return emptyRemoteQuota(managed?.target.host??'','等待远端主机或会话连接')
  const value=readRemoteQuota(id,managed,connection,senderId,reading=>{
    if(sender.isDestroyed())forgetRemoteQuotaRoute(senderId)
    else if((!fromBall || (id===activeQuotaPty && host===activeQuotaHost)) && remotes.get(id)===managed &&
      managed.status.phase==='connected' && managed.status.clientToken===connection)sender.send('remoteQuota:updated',reading)
  },publishedQuotas)
  if(refresh)void publishedQuotas.refresh(managed.target.host,target?.mode==='manual')
  return value
})
ipcMain.handle('remoteQuota:screen', (event, sample:RemoteQuotaScreenSample) => {
  requireWorkspaceWindow(event)
  if(!sample || typeof sample.paneId!=='number' || !Number.isInteger(sample.paneId) ||
    typeof sample.connection!=='string' || !sample.connection)return
  const managed=remotes.get(sample.paneId)
  if(!managed?.target.claudeSessionId || managed.status.phase!=='connected' ||
    managed.status.clientToken!==sample.connection)return
  const now=Date.now()
  const sampledAt=typeof sample.sampledAt==='number' && Number.isFinite(sample.sampledAt) &&
    sample.sampledAt>=now-60000 && sample.sampledAt<=now+5000 ? Math.min(now,sample.sampledAt) : now
  const validPct=(v:unknown):v is number=>typeof v==='number' && Number.isFinite(v) && v>=0 && v<=100
  const fiveHour=validPct(sample.fiveHourPct)?{usedPct:sample.fiveHourPct,resetsAt:null}:undefined
  const sevenDay=validPct(sample.sevenDayPct)?{usedPct:sample.sevenDayPct,resetsAt:null}:undefined
  if(!fiveHour && !sevenDay)return
  recordRemoteQuota(sample.paneId,managed,sample.connection,{sampledAt,...(fiveHour?{fiveHour}:{}),...(sevenDay?{sevenDay}:{})},'终端状态行')
})
setupSessionControlsIPC(
  id=>remotes.get(id),
  requireWorkspaceWindow,
  (id,client,token,quota,startedAt)=>recordRemoteQuota(id,client,token,quota,'会话缓存',startedAt),
  {
    sync:(target,items,respond)=>syncRemoteApprovals(target.id,remotePaneIds.get(target.id),items,respond),
    resolved:(target,requestId)=>clearRemoteApproval(target.id,target.sid,requestId),
  },
)
registerAttachments(requireWorkspaceWindow,fileOrigin)

function isWorkspaceFrame(event: Pick<Electron.IpcMainEvent, 'sender' | 'senderFrame'>): boolean {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender.isDestroyed() || event.sender !== mainWindow.webContents) return false
  const frame = event.senderFrame
  return frame !== null && frame === event.sender.mainFrame && !frame.detached
}

function requireWorkspaceWindow(e: Electron.IpcMainInvokeEvent) {
  if (!isWorkspaceFrame(e)) throw Error('非工作区窗口')
}

let windowsProcessSnapshot: ProcessRecord[] = []
let windowsProcessSnapshotAt = 0
let windowsProcessSnapshotPromise: Promise<ProcessRecord[]> | null = null
const WINDOWS_PROCESS_CACHE_MS = 1500

function runProcessCommand(file: string, args: string[], timeout: number): Promise<string> {
  const { execFile } = require('child_process')
  return new Promise(resolve => {
    execFile(file, args, {
      encoding: 'utf-8',
      maxBuffer: 8 * 1024 * 1024,
      timeout,
      windowsHide: true,
    }, (error: any, stdout: string) => {
      resolve(error ? '' : String(stdout || ''))
    })
  })
}

function readWindowsProcesses(): Promise<ProcessRecord[]> {
  const now = Date.now()
  if (now - windowsProcessSnapshotAt < WINDOWS_PROCESS_CACHE_MS) {
    return Promise.resolve(windowsProcessSnapshot)
  }
  if (windowsProcessSnapshotPromise) return windowsProcessSnapshotPromise

  windowsProcessSnapshotPromise = runProcessCommand('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ConvertTo-Json -Compress',
  ], 5000).then(output => {
    try {
      const parsed = JSON.parse(output.replace(/^\uFEFF/, '').trim())
      windowsProcessSnapshot = !parsed ? [] : (Array.isArray(parsed) ? parsed : [parsed])
    } catch {
      windowsProcessSnapshot = []
    }
    windowsProcessSnapshotAt = Date.now()
    return windowsProcessSnapshot
  }).finally(() => {
    windowsProcessSnapshotPromise = null
  })
  return windowsProcessSnapshotPromise
}

async function hasWindowsDescendant(rootPid: number, predicate: (record: ProcessRecord) => boolean): Promise<boolean> {
  const processes = await readWindowsProcesses()
  const children = new Map<number, ProcessRecord[]>()
  for (const record of processes) {
    const parentId = Number(record.ParentProcessId)
    if (!Number.isFinite(parentId)) continue
    const list = children.get(parentId) || []
    list.push(record)
    children.set(parentId, list)
  }

  const queue = [rootPid]
  const visited = new Set<number>()
  while (queue.length > 0) {
    const parentId = queue.shift()!
    if (visited.has(parentId)) continue
    visited.add(parentId)
    for (const child of children.get(parentId) || []) {
      const childId = Number(child.ProcessId)
      if (predicate(child)) return true
      if (Number.isFinite(childId) && !visited.has(childId)) queue.push(childId)
    }
  }
  return false
}

async function hasDescendantProcess(rootPid: number, processName: string): Promise<boolean> {
  if (process.platform === 'win32') {
    return await hasWindowsDescendant(rootPid, record => isProcessRecordMatch(record, processName))
  }
  const output = await runProcessCommand('pgrep', ['-P', String(rootPid), '-la'], 3000)
  return output.toLowerCase().includes(processName.toLowerCase())
}

async function hasAgentDescendant(rootPid: number): Promise<boolean> {
  if (process.platform === 'win32') {
    return await hasWindowsDescendant(rootPid, isAgentProcessRecord)
  }
  const output = await runProcessCommand('pgrep', ['-P', String(rootPid), '-la'], 3000)
  return output.split('\n').some(isAgentPgrepLine)
}

/**
 * 主窗口的明确引用。
 *
 * 原先各处都用 `BrowserWindow.getAllWindows()[0]` 拿主窗，但那是按创建顺序的
 * 第一个窗口 —— 悬浮球同样是 BrowserWindow，一旦顺序变化（主窗重建、悬浮球先
 * 就绪等），托盘点击/全局热键就会作用到悬浮球上，表现为"点托盘没反应"。
 */
let mainWindow: BrowserWindow | null = null

/** 返回可用的主窗；已销毁或从未创建时返回 null */
export function getMainWindowSafe(): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow
  // 兜底：从现有窗口里挑一个不是悬浮球的
  const fb = getFloatingBallWindow()
  const candidate = BrowserWindow.getAllWindows().find(w =>
    !w.isDestroyed() && w !== fb
  )
  mainWindow = candidate || null
  return mainWindow
}

function createWindow(): BrowserWindow {
  // 窗口图标：打包后从 extraResources，开发模式从项目 resources/
  const iconPath = app.isPackaged
    ? join(process.resourcesPath, 'icon-256.png')
    : join(__dirname, '../../resources/icon-256.png')
  let windowIcon: Electron.NativeImage | undefined
  try {
    const img = nativeImage.createFromPath(iconPath)
    if (!img.isEmpty()) windowIcon = img
  } catch {}

  const dark=loadConfig().theme==='dark'
  nativeTheme.themeSource=dark?'dark':'light'
  const win = new BrowserWindow({
    title: app.getName(),
    frame:process.platform!=='win32',
    autoHideMenuBar:process.platform==='win32',
    ...(process.platform === 'darwin' && {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 18, y: 19 },
      transparent: true,
    }),
    width: process.platform === 'darwin' ? 1180 : 1400,
    height: process.platform === 'darwin' ? 760 : 900,
    minWidth: 800,
    minHeight: 500,
    backgroundColor: process.platform === 'darwin' ? '#00000000' : dark?'#19191a':'#ffffff',
    icon: windowIcon,
    // 首帧绘制完成后再显示，避免启动期间先弹出纯白窗口。
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
    },
  })

  attachBrowserGuests(win.webContents)
  if (process.platform === 'darwin') {
    win.setWindowButtonVisibility(true)
    const kickMacRepaint = () => {
      if (win.isDestroyed()) return
      try { win.webContents.invalidate() } catch {}
      setTimeout(() => {
        if (!win.isDestroyed()) {
          try { win.webContents.invalidate() } catch {}
        }
      }, 140)
    }
    const syncFullScreen = (full: boolean) => {
      if (!win.isDestroyed()) win.webContents.send('window:fullscreen', full)
      kickMacRepaint()
    }
    win.on('enter-full-screen', () => syncFullScreen(true))
    win.on('leave-full-screen', () => syncFullScreen(false))
    win.on('show', kickMacRepaint)
    win.webContents.on('did-finish-load', () => syncFullScreen(win.isFullScreen()))
    try {
      const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'dist')
      const glass = require(join(resources, 'macos', 'glass.node'))
      if (!glass(win.getNativeWindowHandle())) throw Error('AppKit window unavailable')
    } catch (error) {
      console.warn('Native glass unavailable', error)
      win.setVibrancy('sidebar')
    }
  }

  win.webContents.on('did-navigate', () => win.webContents.setIgnoreMenuShortcuts(false))
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) logRendererFailure(`页面加载失败 code=${code} ${description} url=${url}`)
  })
  const releaseRemotes = () => {
    directories.clear()
    directoryHints.clear()
    closeAllFileWorkers()
    for (const [id, client] of remotes) {
      closeControlWorker(client)
      clearRemoteApprovalsForPty(id)
      client.close()
    }
    remotes.clear()
    remotePaneIds.clear()
  }
  win.once('closed',releaseRemotes)
  win.webContents.on('render-process-gone', (_event, details) => {
    releaseRemotes()
    logRendererFailure(`渲染进程退出 reason=${details.reason} exitCode=${details.exitCode}`)
  })
  win.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    if (level === 'error') logRendererFailure(`${sourceId}:${lineNumber} ${message}`)
  })
  win.on('unresponsive', () => logRendererFailure('主窗口无响应'))
  win.on('responsive', () => mlog('Renderer', '主窗口恢复响应'))

  // 开发模式用 vite dev server，生产模式加载打包文件
  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  // 开发模式打开 DevTools
  if (process.env.ELECTRON_RENDERER_URL) {
    win.webContents.openDevTools({ mode: 'bottom' })
  }

  win.once('ready-to-show', () => win.show())

  // Windows 主窗最小化后继续保留任务栏入口；macOS 全屏态先退出全屏再隐藏，避免残留空白全屏空间。
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault()
      if (process.platform==='win32') {
        win.minimize()
      } else if (win.isFullScreen()) {
        win.once('leave-full-screen', () => {
          if (!win.isDestroyed() && !isQuitting) win.hide()
        })
        win.setFullScreen(false)
      } else {
        win.hide()
      }
    }
  })

  // 记录为主窗，供托盘 / 全局热键 / 悬浮球定位
  mainWindow = win
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  return win
}

// ─── Tab 补全：PATH 可执行文件扫描 ───

ipcMain.handle('completion:getCommands', async () => {
  const fs = require('fs')
  const path = require('path')
  const pathDirs = (process.env.PATH || '').split(path.delimiter)
  const exts = process.platform === 'win32'
    ? ['.exe', '.cmd', '.bat', '.ps1', '.com']
    : ['']
  const commands = new Set<string>()

  for (const dir of pathDirs) {
    if (!dir) continue
    let entries: string[] = []
    try { entries = fs.readdirSync(dir) } catch { continue }
    for (const entry of entries) {
      const lower = entry.toLowerCase()
      if (process.platform === 'win32') {
        if (exts.some(ext => lower.endsWith(ext))) {
          // 去掉扩展名
          const name = entry.replace(/\.(exe|cmd|bat|ps1|com)$/i, '')
          commands.add(name)
        }
      } else {
        // Unix: check if executable
        try {
          const stat = fs.statSync(path.join(dir, entry))
          if (stat.mode & 0o111) commands.add(entry)
        } catch {}
      }
    }
  }

  return Array.from(commands).sort()
})

// ─── 最近工作区 IPC ───

ipcMain.handle('recent:list', () => loadRecent())
ipcMain.handle('recent:add', (_e, folderPath: string) => {
  const list = addRecent(folderPath)
  buildAppMenu(getMainWindowSafe)
  return list
})
ipcMain.handle('recent:clear', () => {
  clearRecent()
  buildAppMenu(getMainWindowSafe)
  return []
})

// ─── PTY IPC 处理 ───

ipcMain.handle('pty:create', async (event, options: { cols: number; rows: number; cwd?: string; paneId?:number; remote?: RemoteBinding; ticket?: string; ensureDirectory?: string; freshLaunch?: FreshLaunchSpec }) => {
  const id = nextPtyId++
  if (options.remote) {
    requireWorkspaceWindow(event)
    const send = (channel:string, data:unknown, token?:string) => {
      if (!event.sender.isDestroyed()) event.sender.send(channel,id,data,token)
    }
    const target = binding(options.remote)
    // The PTY can report Claude's cwd before the independent attach proof returns.
    let reported: string | undefined
    let feed: ReturnType<typeof directoryReporter>
    const resetReporter = () => {
      reported = undefined
      feed = managedDirectoryReporter(client.target, path => {
        reported = path
        if (client.status.phase === 'connected') remember()
      },payload=>{
        const token=client.status.clientToken
        if(!token || payload.sid!==client.target.claudeSessionId)return
        recordRemoteQuota(id,client,token,quotaSample(payload.sample_ts,payload.limits),'中继')
      })
    }
    const remember = () => {
      if (!reported || directoryHints.get(id)?.path === reported) return
      directoryHints.set(id, { key: 'tmux:' + id + ':' + client.target.identity, path: reported, source: 'pty' })
      send('remote:directory-changed', null)
    }
    const hostConfigDir = loadConfig().claudeConfigDirs?.[target.host]
    const client: RemoteAttach = new RemoteAttach(target, {
      spawn: (args,cols,rows) => {
        const terminal=pty.spawn(sshExecutable,args,{ cols,rows,name:'xterm-256color',env:{...process.env,TERM:'xterm-256color'} })
        warmLiveReader(client)
        return terminal
      },
      probe,
      protocol: 'v1',
      hostVersion: signal => probeHostVersion(target.host, hostConfigDir, signal),
      hostEnsure: (runtime, sid, dir, signal, onDispatch) => probeHostEnsure(target.host, runtime, sid, dir, signal, onDispatch),
      hostInspect: (runtime, sid, signal) => probeHostInspect(target.host, runtime, sid, signal),
      hostConfirm: (runtime, sid, token, signal) => probeHostConfirm(target.host, runtime, sid, token, signal),
    }, data => { feed(data); send('pty:data',data,client.status.clientToken) }, status => {
      if (status.phase === 'connected') {
        remember()
        if (!client.peersDetachedOnConfirm) void forceDetachPeers(client)
      } else { forgetDirectory(id); resetReporter(); closeTranscriptReaders(client); closeControlWorker(client); clearRemoteApprovalsForPty(id) }
      send('remote:status',status)
      if(id===activeQuotaPty)getFloatingBallWindow()?.webContents.send('ball:quotaTarget',id)
    }, options.cols,options.rows,options.ticket,options.ensureDirectory,options.freshLaunch)
    remotes.set(id,client)
    if (options.paneId != null && Number.isSafeInteger(options.paneId)) {
      remotePaneIds.set(id, options.paneId)
      bindManagedContext(options.paneId,id,client)
    }
    client.request()
    return {id,pid:0}
  }
  const shellPath = getDefaultShell()
  try {
    // 已移走的目录或误存的文件路径不能阻止本机 Shell 启动。
    const requested = fullLocalPath(options.cwd)
    let effectiveCwd: string | undefined
    for (const candidate of new Set([requested, fullLocalPath(homedir()), fullLocalPath(app.getPath('userData'))])) {
      if (candidate && await rawFs.stat(candidate).then(info => info.isDirectory(), () => false)) {
        effectiveCwd = candidate
        break
      }
    }
    if (!effectiveCwd) throw Error('找不到可用的本机终端工作目录')
    const cwdFallback = Boolean(options.cwd) && effectiveCwd !== requested
    mlog('PTY', `Creating PTY #${id}, shell: ${shellPath}, cols: ${options.cols}, rows: ${options.rows}, cwd: ${effectiveCwd}`)
    const proc = pty.spawn(shellPath, [], {
      name: 'xterm-256color',
      cols: options.cols || 120,
      rows: options.rows || 40,
      cwd: effectiveCwd,
      // Windows ConPTY 不会像 Unix PTY 一样根据 name 设置 TERM；SSH 需要真实终端能力。
      env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
    })

    ptyProcesses.set(id, proc)
    if (process.platform === 'darwin') launchedShells.set(proc, shellPath)
    mlog('PTY', `#${id} spawned, PID: ${proc.pid}`)

    const report = directoryReporter(path => {
      void fileOrigin(id).then(origin => {
        if (origin?.manual && ptyProcesses.get(id) === proc && (directoryHints.get(id)?.key !== origin.key || directoryHints.get(id)?.path !== path)) {
          directoryHints.set(id, {key: origin.key, path})
          if (!event.sender.isDestroyed()) event.sender.send('remote:directory-changed', id)
        }
      }).catch(() => {})
    })
    proc.onData((data) => {
      report(data)
      BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('pty:data', id, data)
      })
    })

    proc.onExit(({ exitCode }) => {
      forgetDirectory(id)
      mlog('PTY', `#${id} exited with code ${exitCode}`)
      BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('pty:exit', id, exitCode)
      })
      ptyProcesses.delete(id)
    })

    return { id, pid: proc.pid, cwd: effectiveCwd, cwdFallback, shellName: process.platform === 'darwin' ? parse(shellPath).base : undefined }
  } catch (err: any) {
    console.error(`[PTY] Failed to create:`, err.message)
    throw err
  }
})

ipcMain.handle('pty:submit-message',async(event,target:import('../shared/sessionControls').ControlTarget,text:string,mode:'enter'|'sendNow'|'directSteer'='enter',detailed=false,sequence?:string)=>{
  requireWorkspaceWindow(event)
  const client=remotes.get(target?.id)
  let reason:string|undefined
  let failureStage:string|undefined
  const status=!client?'unavailable':mode==='directSteer'?
    await client.submitDirectSteer(target,text,sequence,value=>{reason=value}):mode==='sendNow'?
    await submitNativeSendNow(client,target,text,(value,stage)=>{reason=value;failureStage=stage},sequence===QUEUE_SUBMIT_KEYS):await client.submitMessage(target,text,mode)
  if((mode==='sendNow'||mode==='directSteer')&&status!=='written'){
    // 仅记录固定分类，无正文、远端原始错误或连接凭据。
    const cause=!client?'disconnected':reason?.includes('回执')?'receipt':
      reason?.includes('输入框')?'screen':reason?.includes('正在处理')?'busy':'unconfirmed'
    logRendererFailure(`[steer] ${mode} ${status} ${failureStage??cause}`)
  }
  return detailed===true?{status,reason:reason??(!client?'终端连接已断开。':undefined)}:status
})
ipcMain.handle('pty:clear-draft',(_event,target:import('../shared/sessionControls').ControlTarget,lines=1)=>{
  requireWorkspaceWindow(_event)
  const client=remotes.get(target?.id)
  return client?client.clearDraft(target,lines):false
})
ipcMain.handle('pty:prompt-key', (event,target:import('../shared/sessionControls').ControlTarget,data:string) => {
  requireWorkspaceWindow(event)
  return remotes.get(target?.id)?.writePromptKey(target,data) ?? false
})

ipcMain.handle('pty:write', (_event, id: number, data: string) => {
  if (remotes.has(id)) { requireWorkspaceWindow(_event); return remotes.get(id)!.write(data) }
  const proc = ptyProcesses.get(id)
  if (proc) proc.write(data)
})

ipcMain.handle('pty:resize', (_event, id: number, cols: number, rows: number) => {
  if (remotes.has(id)) { requireWorkspaceWindow(_event); return remotes.get(id)!.resize(cols,rows) }
  const proc = ptyProcesses.get(id)
  if (proc) proc.resize(cols, rows)
})

ipcMain.handle('pty:kill', (_event, id: number) => {
  requireWorkspaceWindow(_event)
  forgetDirectory(id)
  remotePaneIds.delete(id)
  clearRemoteApprovalsForPty(id)
  if (remotes.has(id)) {
    requireWorkspaceWindow(_event)
    const client = remotes.get(id)!
    closeControlWorker(client)
    client.close()
    remotes.delete(id)
    return
  }
  const proc = ptyProcesses.get(id)
  if (proc) {
    proc.kill()
    ptyProcesses.delete(id)
  }
})

// 检测 PTY 中是否有指定名称的子进程在运行（幂等恢复保护）
ipcMain.handle('pty:isProcessRunning', async (_event, id: number, processName: string) => {
  // H-8: 验证 processName，防止命令注入
  if (!processName || !/^[\w.\-]+$/.test(processName)) return false
  const proc = ptyProcesses.get(id)
  if (!proc) return false
  try {
    // node-pty 暴露 pid；Agent 可能经过 npm/node 多层启动，因此要递归检查整个子树。
    return await hasDescendantProcess(proc.pid, processName)
  } catch {
    return false
  }
})

// 检测 PTY 的整个子进程树中是否有 Claude/Codex，避免把外部 Agent 的会话归到普通终端。
ipcMain.handle('pty:localTask', async (_event, id: number) => {
  const proc = ptyProcesses.get(id)
  if (!proc || process.platform !== 'win32') return null
  const home=homedir()
  if(!await hasLiveLocalRegistration(home))return null
  const processes=await readWindowsProcesses()
  return ptyProcesses.get(id)===proc?findOwnedLocalTask(proc.pid,processes,home):null
})

ipcMain.handle('pty:isAgentRunning', async (_event, id: number) => {
  const proc = ptyProcesses.get(id)
  if (!proc) return false
  try {
    return await hasAgentDescendant(proc.pid)
  } catch {
    return false
  }
})

// 远端会话所在 pane 里是否还有 ssh 之类的远程启动器进程；ssh 退出后 ClaudeUsageBar 据此立即解绑远端 monitor
ipcMain.handle('pty:isRemoteLaunched', async (_event, id: number) => {
  if (remotes.has(id)) return remotes.get(id)!.status.phase === 'connected'
  const proc = ptyProcesses.get(id)
  if (!proc) return false
  try {
    if (process.platform === 'win32') {
      return await hasWindowsDescendant(proc.pid, isRemoteLauncherRecord)
    }
    const output = await runProcessCommand('pgrep', ['-P', String(proc.pid), '-la'], 3000)
    return output.split('\n').some(isRemoteLauncherPgrepLine)
  } catch {
    // 探测失败（pgrep 缺失/超时等）不能当成"ssh 已退出"，否则会误解绑仍在活动的远端会话
    return true
  }
})

// ─── 文件系统 + 智能粘贴 ───

setupFileSystemIPC()
onActiveSubagentsChanged(updateActiveSubagents)
onTranscriptChanged(client=>{
  if(!mainWindow || mainWindow.isDestroyed() || client.status.phase!=='connected')return
  for(const [id,entry] of remotes){
    if(entry===client)mainWindow.webContents.send('remote:transcript-changed',id,client.status.clientToken)
  }
})
onRemoteTurnEnded(reconcileRemoteIdle)
onControlIdleObserved(reconcileRemoteIdle)
onSessionCwdObserved((client, cwd) => {
  if (client.status.phase !== 'connected' || !client.target.identity) return
  for (const [id, entry] of remotes) {
    if (entry !== client) continue
    const key = 'tmux:' + id + ':' + client.target.identity
    const existing = directoryHints.get(id)
    if (existing?.key === key) {
      if (existing.path === cwd) return
      const existingGeneric = /^\/(?:opt\/claude-code\/)?workspace(?:\/claude)?\/?$/.test(existing.path)
      if (existing.source === 'pty' && !existingGeneric) return
    }
    directoryHints.set(id, { key, path: cwd, source: 'transcript' })
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('remote:directory-changed', id)
    return
  }
})
ipcMain.handle('remote:subagent-transcript',(e,id:number,tool:string,childId:string,identity:string,offset:number)=>{
  requireWorkspaceWindow(e)
  return readSubagentTranscript(remotes.get(id),tool,childId,identity,offset)
})
ipcMain.handle('remote:transcript',(e,id:number,identity:string,offset:number,knownAgents?:import('../shared/conversation').KnownAgentHint[],forceReconcile?:boolean)=>{requireWorkspaceWindow(e);return readTranscript(remotes.get(id),identity,offset,knownAgents,Boolean(forceReconcile))})
ipcMain.handle('remote:peek-transcript',(e,id:number,identity:string,offset:number)=>{requireWorkspaceWindow(e);return peekTranscript(remotes.get(id),identity,offset)})
ipcMain.handle('remote:earlierTranscript',(e,id:number,identity:string,before:number)=>{requireWorkspaceWindow(e);return readEarlierTranscript(remotes.get(id),identity,before)})
ipcMain.handle('remote:directory', (e,id:number) => { requireWorkspaceWindow(e); return locateDirectory(id) })
ipcMain.handle('remote:bindingRoot', (e,id:number,value:RemoteBinding) => {
  requireWorkspaceWindow(e)
  const client = remotes.get(id), b = binding(value)
  if (!client || client.target.host !== b.host || client.target.session !== b.session ||
      (b.claudeSessionId && client.target.claudeSessionId && b.claudeSessionId !== client.target.claudeSessionId)) throw Error('工作区绑定不匹配')
  if (b.attachmentRoot!==undefined && client.target.attachmentRoot!==b.attachmentRoot) {
    directories.forget(id)
    client.target.attachmentRoot=b.attachmentRoot
  }
  if ((b.root && client.target.root !== b.root) || (b.claudeSessionId && !client.target.claudeSessionId)) {
    forgetDirectory(id)
    if (b.root) client.target.root = b.root
    if (b.claudeSessionId) client.target.claudeSessionId = b.claudeSessionId
  }
})
async function clientForDirectory(id: number, key: string) {
  const view = await locateDirectory(id)
  if (!view || view.key !== key) throw Error('远端目录已切换或尚未接回')
  return directories.client(id,key)
}
setupRemoteFiles(clientForDirectory, requireWorkspaceWindow, () => loadConfig().claudeWorkspacePath)
ipcMain.handle('browser:preview-remote', async (e, id:number, key:string, path:string, projectRoot?:string) => {
  requireWorkspaceWindow(e)
  if (typeof path !== 'string' || !/\.html?$/i.test(path) || path.length > 4096 || path.split('/').some(p => !p || p === '.' || p === '..' || /[\\\x00-\x1f]/.test(p))) throw Error('无效的 HTML 文件路径')
  const resolveCurrent = async () => resolveClientForRoot(await clientForDirectory(id, key), projectRoot, loadConfig().claudeWorkspacePath)
  const original = await resolveCurrent(), parent = posix.dirname(path)
  requireWorkspaceWindow(e)
  return createHtmlPreview(e.sender, {entry:posix.basename(path), lifetime:original.lifetime.signal, validate:async () => {
    const current = await resolveCurrent()
    if (current.lifetime !== original.lifetime || current.target.key !== original.target.key || current.target.host !== original.target.host || current.target.root !== original.target.root) throw Error('原会话已变化')
  }, read:(rel, signal) => readRemoteHtmlResource(original, posix.join(parent, rel), signal)})
})
ipcMain.handle('browser:preview-local', (e, path:string) => { requireWorkspaceWindow(e); return openLocalHtml(e.sender, path) })
ipcMain.handle('browser:preview-release', (e, id:string) => { requireWorkspaceWindow(e); releaseHtmlPreview(e.sender, id) })
ipcMain.handle('remote:status', (e,id:number) => {requireWorkspaceWindow(e); return remotes.get(id)?.status})
ipcMain.handle('remote:retry', (e,id:number) => {requireWorkspaceWindow(e); remotes.get(id)?.request(true)})
ipcMain.handle('remote:detach-peers', (e,id:number) => {
  requireWorkspaceWindow(e)
  const client = remotes.get(id)
  return client ? forceDetachPeers(client) : Promise.resolve({ detached: 0, reason: '远端连接尚未就绪' })
})
ipcMain.handle('remote:continue', (e,id:number,hostDirectory?:string) => {requireWorkspaceWindow(e); remotes.get(id)?.requestContinue(hostDirectory)})
ipcMain.handle('remote:reclaim', (e,id:number,expectedPid:number,hostDirectory?:string) => {
  requireWorkspaceWindow(e)
  return remotes.get(id)?.reclaimAndContinue(expectedPid,hostDirectory) ?? { ok: false, error: '远端连接尚未就绪' }
})
ipcMain.handle('remote:resolve-conflict', (e,id:number,keepPid:number,terminatePids:number[],hostDirectory?:string) => {
  requireWorkspaceWindow(e)
  return remotes.get(id)?.resolveConflictAndContinue(keepPid,terminatePids,hostDirectory) ?? { ok: false, error: '远端连接尚未就绪' }
})
ipcMain.handle('remote:inspect-session', (e,id:number) => {
  requireWorkspaceWindow(e)
  return remotes.get(id)?.inspectSession() ?? Promise.resolve(undefined)
})
ipcMain.handle('remote:warmup', (e, host: string) => {
  requireWorkspaceWindow(e)
  if (typeof host === 'string' && validQuotaHost(host)) {
    void warmupHostSession(host, loadConfig().claudeConfigDirs?.[host])
  }
})
ipcMain.handle('remote:prepare-new-session', async (e, host: string) => {
  requireWorkspaceWindow(e)
  if (typeof host !== 'string' || !validQuotaHost(host)) throw Error('请输入有效的 SSH 主机或别名')
  const configDir = loadConfig().claudeConfigDirs?.[host]
  const caps = await warmupHostSession(host, configDir)
  if (caps?.version && caps.version !== '1') throw Error('远端共享会话协议版本不兼容')
  return { directLaunch: caps?.supportsLaunch === true || caps?.supportsNew === true, initialControls: caps?.defaults }
})
ipcMain.handle('remote:commands', async (e, host: string, projectDir?: string, force?: boolean) => {
  requireWorkspaceWindow(e)
  if (typeof host !== 'string' || !validQuotaHost(host)) return { skills: [], commands: [] }
  const cleanProject = typeof projectDir === 'string' && projectDir.startsWith('/') && projectDir.length <= 512 && !/[\x00-\x1f]/.test(projectDir)
    ? projectDir
    : undefined
  try {
    return await probeHostCommands(host, loadConfig().claudeConfigDirs?.[host], cleanProject, Boolean(force))
  } catch {
    return { skills: [], commands: [] }
  }
})
ipcMain.handle('remote:prefer', (e,id:number|null,selectedHost?:string) => {
  requireWorkspaceWindow(e)
  for(const [key,c] of remotes)c.preferred=key===id
  const host=selectedHost===undefined && id!=null?remotes.get(id)?.target.host??'':
    validQuotaHost(selectedHost)?selectedHost:''
  if (host) void warmupHostSession(host, loadConfig().claudeConfigDirs?.[host])
  if(activeQuotaPty!==id || activeQuotaHost!==host){
    activeQuotaPty=id
    activeQuotaHost=host
    getFloatingBallWindow()?.webContents.send('ball:quotaTarget',id)
  }
})
function retryWaiting() {
  for (const c of remotes.values()) if (c.preferred && c.status.phase==='waiting') c.request(true)
  for (const client of remotes.values()) if (client.status.phase === 'waiting') client.request()
}
let lastWake = -Infinity
function recycleWorkersAndWake() {
  const now = Date.now()
  if (now >= lastWake && now - lastWake < 2000) return
  lastWake = now
  closeIdleHostWorkers()
  closeIdleFileWorkers()
  for (const client of remotes.values()) closeIdleControlWorker(client)
  retryWaiting()
}
ipcMain.handle('remote:wake', e=>{requireWorkspaceWindow(e); recycleWorkersAndWake()})
app.whenReady().then(()=>{
  powerMonitor.on('resume', recycleWorkersAndWake)
  powerMonitor.on('unlock-screen', recycleWorkersAndWake)
  const cfg = loadConfig()
  const defaultHost = cfg.newSessionHost
  if (typeof defaultHost === 'string' && validQuotaHost(defaultHost)) {
    void warmupHostSession(defaultHost, cfg.claudeConfigDirs?.[defaultHost])
  }
})
app.once('will-quit', closeAllHostWorkers)
// V6-2：终端滚动缓冲的落盘/读取 IPC
setupSessionBufferIPC()
setupSmartPaste()
setupConfigIPC(applyBallSettingsFromConfig, (saved) => {
  if ('claudeWorkspacePath' in saved || 'claudeWorkspaceScope' in saved) refreshAllowedRoots()
})
setupCustomCommandsIPC()
setupClaudeTeamsIPC()
setupClaudeMonitorIPC()
setupNotchBridgeIPC(() => getMainWindowSafe())
app.once('will-quit', onVerifiedSessionContext(receiveVerifiedContext))
// 远端用量中继：设置面板"复制安装命令"
ipcMain.handle('relay:installCommand', () => buildInstallCommand(relaySource))
setupVaultIPC()
setupUrlDetectorIPC()

// ─── 自动更新检测（在 app.whenReady 后初始化）───

// 渲染进程响应 socket 请求
ipcMain.on('socket:response', (_event, id: number, result: any) => {
  handleRendererResponse(id, result)
})

// ─── 窗口控制 ───

ipcMain.on('window:nativeKeys', (event, active) => {
  // 失焦通知可能在旧页面关闭后到达，单向消息没有接收异常的调用方。
  if (isWorkspaceFrame(event)) event.sender.setIgnoreMenuShortcuts(active === true)
})
ipcMain.handle('window:minimize', () => {
  BrowserWindow.getFocusedWindow()?.minimize()
})
ipcMain.handle('window:maximize', () => {
  const win = BrowserWindow.getFocusedWindow()
  if (win?.isMaximized()) win.unmaximize()
  else win?.maximize()
})
ipcMain.handle('window:close', e => {
  BrowserWindow.fromWebContents(e.sender)?.close()
})
// Socket API 被外部程序调用后把主窗带到前台（复用平台感知的 revealWorkspaceWindow）。
ipcMain.handle('window:focus', () => {
  revealWorkspaceWindow(getMainWindowSafe())
})

// ─── 通知 ───

ipcMain.handle('notify:toast', (e, { type, paneId, title, detail, agent, sourceId }: NewNotification) => {
  requireWorkspaceWindow(e)
  return pushBallEvent({ type, paneId, title, detail, agent, sourceId })
})
ipcMain.handle('notify:list', e => {
  requireWorkspaceWindow(e)
  return getNotifications()
})
ipcMain.handle('notify:setPanes', (e, panes: NotificationPane[]) => {
  requireWorkspaceWindow(e)
  setNotificationPanes(panes)
})

// ─── 会话 ───

  ipcMain.handle('session:save', (_event, data: any) => {
    if (!saveSession(data)) throw new Error('会话保存失败')
  // workspace 增删或 cwd 变更后同步刷新路径白名单，
  // 否则新建 workspace 的文件树/预览会被 H-1 校验拦住
  refreshAllowedRoots()
})
ipcMain.handle('session:load', event => {
  const session = loadSession()
  const win = getMainWindowSafe()
  if (process.platform === 'darwin' && win && event.sender === win.webContents) {
    void completeMacUpdateStartup().then(recovered => {
      if (recovered && !win.isDestroyed()) void dialog.showMessageBox(win, {
        type: 'warning', message: '新版未能完成启动，已恢复原版本。', buttons: ['好'],
      })
    }).catch(error => console.warn('无法确认更新启动状态', error))
  }
  return session
})

// ─── 应用生命周期 ───

app.on('second-instance', () => revealWorkspaceWindow(getMainWindowSafe()))

app.whenReady().then(() => {
  if (!gotLock) return  // 第二实例已在上面处理退出
  scheduleBackground()
  app.setAppUserModelId(WINDOWS_APP_ID)
  const win = createWindow()

  // 构建应用菜单 (File / Edit / View / Window / Help)
  buildAppMenu(getMainWindowSafe)

  // ─── 自动更新检测 ───
  const mac = process.platform === 'darwin'
  setupAutoUpdater(
    getMainWindowSafe,
    async (force?: boolean) => {
      const host = getMainWindowSafe()
      if (!host || isQuitting || savingBeforeQuit || installInFlight) return false
      if (!force) {
        if (syncInProgress() || uploadingAttachments()) return false
        const localShells = [...ptyProcesses].filter(([id]) => !remotes.has(id)).map(([,proc]) => proc)
        if (mac && localShells.length) {
          const output = await runProcessCommand('/bin/ps', ['-axww', '-o', 'pid=,ppid=,stat=,comm='], 3000)
          const expected = new Map(localShells.map(proc => [proc.pid, launchedShells.get(proc)]))
          if (!macTerminalsIdle(output, expected)) return false
        } else if (!mac) {
          for (const proc of localShells) {
            if (await hasWindowsDescendant(proc.pid,r=>!/^conhost\.exe$/i.test(r.Name || ''))) return false
          }
        }
      }
      await requestSessionFlush(host.webContents)
      return !isQuitting && !savingBeforeQuit && (!!force || (!syncInProgress() && !uploadingAttachments()))
    },
    mac ? { arch:process.arch, onProgressIcon:updateMacDockProgress, quit() {
      // 原生助手已经就绪，上面的最后一次保存已获确认。
      isQuitting = true
      app.quit()
    } } : undefined,
    requireWorkspaceWindow,
  )

  // 启动 Socket API 服务器（CLI 接入点）
  // 用 getMainWindowSafe 而非 getFocusedWindow —— 悬浮球聚焦时
  // getFocusedWindow 会返回悬浮球，CLI 命令就发错窗口了
  startSocketServer(() => getMainWindowSafe())

  const localAppData = process.env.LOCALAPPDATA
  if (process.platform === 'win32' && app.isPackaged && localAppData) {
    win.once('ready-to-show', () => {
      const visible = () => !win.isDestroyed() && !savingBeforeQuit && !isQuitting
      void offerFirstRunInstall(rawFs, {
        exe: process.execPath, localAppData, userData: app.getPath('userData'),
      }, {
        choose: async target => {
          if (!visible()) return 'dismiss'
          const { response } = await dialog.showMessageBox(win, {
            type: 'question', title: '首次运行 Claude Remote', message: '如何运行 Claude Remote？',
            detail: '安装会将完整程序复制到：\n' + target + '\n\n便携运行将直接使用当前目录，不复制文件。',
            buttons: ['安装到本机', '便携运行'], defaultId: 1, cancelId: 1,
          })
          return !visible() ? 'dismiss' : response === 0 ? 'install' : 'portable'
        },
        copying: work => {
          win.setProgressBar(2)
          const finish = () => {
            installInFlight = undefined
            if (!win.isDestroyed()) win.setProgressBar(-1)
          }
          installInFlight = work.then(finish, finish)
        },
        installed: async exe => {
          if (visible()) await dialog.showMessageBox(win, {
            type: 'info', message: 'Claude Remote 已安装到本机',
            detail: '当前会话继续运行。下次可从此处启动：\n' + exe,
          })
        },
      }).catch(error => {
        if (visible()) dialog.showErrorBox('Claude Remote 安装提示', String(error.message || error))
      })
    })
  }

  // 创建系统托盘
  try {
    createTray(() => getMainWindowSafe())
  } catch (e: any) {
    console.warn('Tray creation failed:', e.message)
  }

  // V6-3：注册 Quake 模式全局热键（默认 Alt+Space 呼出/收回主窗）
  try {
    setupQuakeHotkey(() => getMainWindowSafe())
  } catch (e: any) {
    console.warn('Quake hotkey setup failed:', e.message)
  }

  // 创建悬浮球
  try {
    createFloatingBall(() => getMainWindowSafe(), () => isQuitting)
  } catch (e: any) {
    console.warn('FloatingBall creation failed:', e.message)
  }

  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) revealWorkspaceWindow(mainWindow)
    else createWindow()
  })
})

app.on('window-all-closed', () => {
  // 保持后台任务，显式退出时统一保存。
  // 真正退出由托盘 Quit 菜单触发 app.quit()，先等待会话保存。
})

// ─── 工具函数 ───

function fullLocalPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) return
  // Windows 的 \foo 依赖当前盘符，不是可恢复的绝对工作目录。
  if (process.platform === 'win32' && parse(value).root.length<2) return
  return resolve(value)
}

function getDefaultShell(): string {
  if (process.platform === 'win32') {
    // 优先 pwsh，其次 powershell，最后 cmd
    const pwsh = process.env.PATH?.split(';')
      .map(dir => join(dir, 'pwsh.exe'))
      .find(p => {
        try { require('fs').accessSync(p); return true } catch { return false }
      })
    if (pwsh) return pwsh
    return process.env.COMSPEC || 'cmd.exe'
  }
  const selected = loadConfig().shell
  if (process.platform === 'darwin' && ['/bin/zsh','/bin/bash'].includes(selected)) return selected
  return process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
}
