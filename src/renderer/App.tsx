import { newRemoteSession } from './utils/newRemoteSession'
import Icon from './components/WorkbenchIcon'
import type { RemoteSessionCandidate } from './components/RemoteSessionPopover'
import React, { useState, useCallback, useEffect, useMemo, createContext, useContext, useRef } from 'react'
import {createPortal} from 'react-dom'
import { themes, ThemeName } from './utils/themeConfig'
import {loadSaved as loadSyncSettings,pairKey,type Pair} from './components/SyncWorkbenchData'
import SyncWorkbench from './components/SyncWorkbench'
import TitleBar from './components/TitleBar'
import { ProductTabs, ThemeButtons, WorkbenchSidebarRail } from './components/WorkbenchSidebarControls'
import Sidebar from './components/Sidebar'
import WorkspaceBrowser, {collectLeafPaneIds, type WorkspaceBrowserHandle} from './components/WorkspaceBrowser'
import NotificationPanel from './components/NotificationPanel'
import RightPanel, { RightPaneType, type WorkspaceOpenRequest } from './components/RightPanel'
import { ProjectFilesVisible } from './utils/projectFilesVisible'
import CommandPalette from './components/CommandPalette'
import SettingsPanel,{type SettingsDestination} from './components/SettingsPanel'
import ClaudeUsageBar from './components/ClaudeUsageBar'
import NewWorkspaceDialog from './components/NewWorkspaceDialog'
import WorkspaceSwitcher from './components/WorkspaceSwitcher'
import { terminalReady, binding, directAttachTarget, legacyLaunch, type FileDirectory, type RemoteBinding, type RemoteStatus } from '../shared/remoteWorkspace'
import { remoteSessionDialogOpen, useHotkeys } from './hooks/useHotkeys'
import { workspaceLabel, activateRestoredPane, applyExternalWorkspaceMetadata, assignMissingBufferKeys, restoreWorkspacePanes, serializeWorkspaceSession } from './utils/workspaceSession'
import { terminalScrollbacks } from './utils/terminalScrollback'
import { applyLocalTasks, collectLocalTasks, type LocalTaskUpdate } from './utils/localTaskSession'
import { sameNotificationTarget, type BallEvent, type BallEventType, type NotificationPane } from '../shared/notification'
import { savedSessionPair } from './utils/sessionPair'

type PaneRemoteStatus = RemoteStatus & { missingTmux?: true }

export interface Workspace {
  id: number
  uuid: string
  name: string
  /** ServerSync 当前选中的 Claude 会话摘要；不是工作区复用键。 */
  topic?: string
  splits: SplitNode
  activePaneId: number
  notification?: string
  unread: boolean
  gitBranch?: string
  cwd?: string
  lastSession?: {
    sessionId: string
    title: string
    updatedAt: number
    messageCount: number
    agentVariant?: string
  }
}

export type SplitNode =
  | { type: 'leaf'; paneId: number }
  | { type: 'split'; direction: 'horizontal' | 'vertical'; ratio: number; first: SplitNode; second: SplitNode }

export interface PaneInfo {
  id: number
  ptyId: number | null
  title: string
  cwd: string
  type: 'terminal' | 'browser'
  url?: string
  /**
   * V6-2：滚动缓冲的持久化键。
   * 形如 `<workspaceUuid>-<序号>` —— 不能用 paneId，因为它是进程内自增的，
   * 重启后会重新分配，用旧 paneId 匹配缓冲必然错位。
   */
  bufferKey?: string
  /** 本次 Shell 的起始目录只用于运行中的文件面板，不改写原保存目录。 */
  localStart?: { cwd: string; requestedCwd: string; workspaceCwd: string }
  localStartError?: string
  /** 已验证的任务重连命令；仅保存显式启动入口，不重放普通终端输入。 */
  restoreCommand?: string
  /** 从磁盘恢复时执行一次，重挂载时不重复运行。 */
  startupCommand?: string
  remote?: RemoteBinding
  /** 历史远端终端在用户选中前只保留布局与绑定。 */
  deferredRestore?: boolean
  remoteStatus?: PaneRemoteStatus
  remoteAttempt?: number
  launchTicket?: string
  ensureDirectory?: string
  freshLaunch?: { title?: string; directory?: string }
}

export interface Notification {
  id: number
  workspaceId?: number
  paneId?: number
  title: string
  body: string
  timestamp: number
  read: boolean
  agent?: string
  type?: BallEventType
}

let nextWorkspaceId = 1
let nextPaneId = 1

const { workspace: initialWs, pane: initialPane } = createLocalWorkspace()

// ─── Theme Context ───
export const ThemeContext = createContext<{ theme: ThemeName; setTheme: (t: ThemeName) => void }>({
  theme: 'light',
  setTheme: () => {},
})
export const useTheme = () => useContext(ThemeContext)

function quotePath(path: string) { return "'" + path.replaceAll("'", "'\\''") + "'" }

export default function App() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([initialWs])
  const [selectedWorkspaceId, setActiveWorkspaceId] = useState(initialWs.id)
  const activeWorkspace = workspaces.find(ws => ws.id === selectedWorkspaceId) ?? workspaces.at(-1)
  const activeWorkspaceId = activeWorkspace?.id ?? null
  const [module,setModule] = useState<'ttmux'|'ServerSync'>('ttmux')
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [focusMode,setFocusMode]=useState(false)
  useEffect(()=>{
    let native=false
    const focus=(event:FocusEvent)=>{
      const el=event.type==='focusout'?event.relatedTarget:event.target
      const next=el instanceof Element && !!el.closest('[data-native-cli=true] .xterm')
      if(native!==next){native=next;window.ttmux.window.nativeKeys(next)}
    }
    document.addEventListener('focusin',focus);document.addEventListener('focusout',focus)
    return ()=>{document.removeEventListener('focusin',focus);document.removeEventListener('focusout',focus);if(native)window.ttmux.window.nativeKeys(false)}
  },[])
  const [syncToolbarSlot, setSyncToolbarSlot] = useState<HTMLSpanElement | null>(null)
  const [syncSidebar,setSyncSidebar]=useState(true)
  const [syncSettings, setSyncSettings] = useState(loadSyncSettings)
  const { pairs: sessionPairs, host: syncHost } = syncSettings
  const [settingsSection,setSettingsSection]=useState('')
  const [syncDestination,setSyncDestination]=useState<{target:SettingsDestination;settingsTitle?:string}>()
  // The same mounted workbench owns active transfers and runtime jobs in both views.
  const [syncSurface]=useState(()=>Object.assign(document.createElement('div'),{className:'sync-workbench-surface'}))
  const attachSyncSurface=useCallback((slot:HTMLDivElement|null)=>{slot?.appendChild(syncSurface)},[syncSurface])
  useEffect(()=>{
    if(module!=='ttmux')return
    const focus=(event:KeyboardEvent)=>{
      if(remoteSessionDialogOpen())return
      if(event.target instanceof Element && event.target.closest('[data-native-cli=true] .xterm'))return
      if(event.altKey && event.key==='Enter' && !event.isComposing){event.preventDefault();setFocusMode(v=>!v)}
    }
    window.addEventListener('keydown',focus,true)
    return ()=>window.removeEventListener('keydown',focus,true)
  },[module])
  const [notificationHistory, setNotificationHistory] = useState<BallEvent[]>([])
  const [paneWorkState, setPaneWorkState] = useState<Record<number, { working: boolean; activeSubagents: number }>>({})
  const [paneConvActivity, setPaneConvActivity] = useState<Record<number, { working: boolean; activeSubagents: number }>>({})
  const [paneSubagents, setPaneSubagents] = useState<Record<number, number>>({})
  useEffect(() => {
    const applyStates = (states: Record<number, { isWorking?: boolean; currentTool?: string | null; activeSubagents?: number }> | undefined) => {
      if (!states) return
      const next: Record<number, { working: boolean; activeSubagents: number }> = {}
      for (const [idStr, st] of Object.entries(states)) {
        const id = Number(idStr)
        if (!Number.isFinite(id) || !st) continue
        next[id] = {
          working: Boolean(st.isWorking || st.currentTool),
          activeSubagents: st.activeSubagents ?? 0,
        }
      }
      setPaneWorkState(next)
    }
    const unsub = window.ttmux?.claude?.onUpdate?.(applyStates)
    const onSubagents = (event: Event) => {
      const detail = (event as CustomEvent<{ paneId: number; count: number }>).detail
      if (detail && typeof detail.paneId === 'number') {
        setPaneSubagents(prev => prev[detail.paneId] === detail.count ? prev : { ...prev, [detail.paneId]: detail.count })
      }
    }
    const onPaneActivity = (event: Event) => {
      const detail = (event as CustomEvent<{ paneId: number; working: boolean; activeSubagents: number }>).detail
      if (detail && typeof detail.paneId === 'number') {
        setPaneConvActivity(prev => {
          const cur = prev[detail.paneId]
          if (cur && cur.working === detail.working && cur.activeSubagents === detail.activeSubagents) return prev
          return { ...prev, [detail.paneId]: { working: detail.working, activeSubagents: detail.activeSubagents } }
        })
      }
    }
    window.addEventListener('ttmux:pane-subagents', onSubagents)
    window.addEventListener('ttmux:pane-activity', onPaneActivity)
    return () => {
      unsub?.()
      window.removeEventListener('ttmux:pane-subagents', onSubagents)
      window.removeEventListener('ttmux:pane-activity', onPaneActivity)
    }
  }, [])
  const [notifPanelOpen, setNotifPanelOpen] = useState(false)
  const [panes, setPanes] = useState<Map<number, PaneInfo>>(new Map([[initialPane.id, initialPane]]))
  // V6-2：供缓冲落盘的定时器在闭包外读取最新 panes（避免把 panes 放进 effect 依赖导致反复重建定时器）
  const panesRef = useRef(panes)
  useEffect(() => { panesRef.current = panes }, [panes])
  const notificationPanes = useMemo(() => workspaces.flatMap(ws => collectLeafPaneIds(ws.splits).flatMap(paneId => {
    const pane = panes.get(paneId)
    if (!pane?.bufferKey) return []
    const remote = pane.remote && JSON.stringify([pane.remote.host, pane.remote.session, pane.remote.claudeSessionId])
    const info: NotificationPane & { workspaceId: number } = {
      paneId, workspaceId: ws.id, target: { workspaceUuid: ws.uuid, bufferKey: pane.bufferKey, remote },
      project: workspaceLabel(ws, pane.remote?.root),
    }
    return [info]
  })), [panes, workspaces])
  const notifications = useMemo<Notification[]>(() => notificationHistory.slice().reverse().map(event => {
    const target = event.target
    const pane = target && notificationPanes.find(info => sameNotificationTarget(info.target, target))
    return { ...event, body: event.detail ?? '', paneId: pane?.paneId, workspaceId: pane?.workspaceId }
  }), [notificationHistory, notificationPanes])
  const unreadPanes = new Set(notifications.flatMap(n => !n.read && n.paneId != null ? [n.paneId] : []))
  const workspaceActivity = useMemo(() => {
    const map: Record<number, { working: boolean; activeSubagents: number }> = {}
    for (const ws of workspaces) {
      let working = false
      let activeSubagents = 0
      for (const paneId of collectLeafPaneIds(ws.splits)) {
        const st = paneWorkState[paneId]
        const conv = paneConvActivity[paneId]
        if (st?.working || conv?.working) working = true
        activeSubagents += Math.max(st?.activeSubagents ?? 0, conv?.activeSubagents ?? 0, paneSubagents[paneId] ?? 0)
      }
      if (working || activeSubagents > 0) map[ws.id] = { working, activeSubagents }
    }
    return map
  }, [workspaces, paneWorkState, paneConvActivity, paneSubagents])
  const notificationsRef = useRef(notifications)
  notificationsRef.current = notifications
  const markWorkspaceNotificationsRead = useCallback((workspaceId: number) => {
    for (const n of notificationsRef.current) {
      if (n.workspaceId === workspaceId && !n.read) {
        void window.ttmux?.notify?.readEvent(n.id).catch(() => {})
      }
    }
  }, [])
  const [rightPaneType, setRightPaneType] = useState<RightPaneType>(null)
  const [claudeWorkspacePath, setClaudeWorkspacePath] = useState('')
  const [claudeWorkspaceScope, setClaudeWorkspaceScope] = useState<'remote' | 'local' | ''>('')
  const [workspaceOpen, setWorkspaceOpen] = useState<WorkspaceOpenRequest | null>(null)
  const [filesFocus, focusRemoteFiles] = useState(0)
  const [selectedFile, setSelectedFile] = useState<string>('')
  const [paletteOpen, setPaletteOpen] = useState<false | 'panel' | 'dialog'>(false)
  useEffect(() => { setPaletteOpen(false) }, [selectedWorkspaceId, module])
  const [sessionLoaded, setSessionLoaded] = useState(false)
  const pendingRestoresRef = useRef(new Map<number, string>())
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsDetail=settingsOpen ? syncDestination?.settingsTitle : undefined
  const [currentTheme, setCurrentTheme] = useState<ThemeName>('light')
  const [defaultAgent, setDefaultAgent] = useState<string>('claude')
  const [newWorkspaceDialog, setNewWorkspaceDialog] = useState<'default' | 'remote' | null>(null)
  const [ballVisible, setBallVisible] = useState<boolean>(true)
  const [showWsSwitcher, setShowWsSwitcher] = useState(false)
  // 渐进初始化：追踪哪些 workspace 已被激活（display:flex），其余 display:none
  const [initializedWsIds, setInitializedWsIds] = useState<Set<number>>(new Set([initialWs.id]))

  // 加载主题配置 + defaultAgent
  useEffect(() => {
    const applyTheme = (t: ThemeName) => {
      setCurrentTheme(t)
      document.documentElement.setAttribute('data-theme', t)
    }
    if (window.ttmux?.config?.load) {
      window.ttmux.config.load().then((cfg: any) => {
        const t = cfg?.theme === 'dark' ? 'dark' : 'light'
        applyTheme(t)
        if (cfg?.defaultAgent) setDefaultAgent(cfg.defaultAgent)
        if (typeof cfg?.claudeWorkspacePath === 'string') setClaudeWorkspacePath(cfg.claudeWorkspacePath)
        if (cfg?.claudeWorkspaceScope === 'remote' || cfg?.claudeWorkspaceScope === 'local' || cfg?.claudeWorkspaceScope === '') {
          setClaudeWorkspaceScope(cfg.claudeWorkspaceScope)
        }
        setBallVisible(cfg?.ballVisible !== false)
      })
    } else {
      applyTheme('light')
    }
    // 监听设置保存后的配置更新
    const onConfigUpdated = (e: any) => {
      const cfg = e.detail
      if (cfg?.defaultAgent) setDefaultAgent(cfg.defaultAgent)
      if (typeof cfg?.claudeWorkspacePath === 'string') setClaudeWorkspacePath(cfg.claudeWorkspacePath)
      if (cfg?.claudeWorkspaceScope === 'remote' || cfg?.claudeWorkspaceScope === 'local' || cfg?.claudeWorkspaceScope === '') {
        setClaudeWorkspaceScope(cfg.claudeWorkspaceScope)
      }
    }
    window.addEventListener('ttmux:config-updated', onConfigUpdated)
    const offBallVisibility = window.ttmux?.floatingBall?.onVisibilityChange?.((visible) => {
      setBallVisible(visible)
    })
    return () => {
      window.removeEventListener('ttmux:config-updated', onConfigUpdated)
      offBallVisibility?.()
    }
  }, [])

  const handleSetTheme = useCallback((t: ThemeName) => {
    setCurrentTheme(t)
    document.documentElement.setAttribute('data-theme', t)
    void window.ttmux?.config?.save({theme:t})
  }, [])

  const handleToggleBall = useCallback((visible: boolean) => {
    void window.ttmux.config.setBallVisible(visible).then(setBallVisible).catch(console.error)
  }, [])

  // ─── 会话持久化：启动时恢复工作区布局，不自动认领外部 Agent 会话 ───
  useEffect(() => {
    if (!window.ttmux?.session?.load) {
      setSessionLoaded(true)
      return
    }
    window.ttmux.session.load().then(async (data: any) => {
      if (!Array.isArray(data?.workspaces) || !data.workspaces.length) {
        setSessionLoaded(true)
        return
      }
      // 重建工作区
      const restoredWs: Workspace[] = []
      const restoredPanes = new Map<number, PaneInfo>()
      for (const [index, saved] of data.workspaces.entries()) {
        const ws = createWorkspace(saved.name || 'Terminal', saved.uuid || undefined)
        restoredWs.push(ws)
        const wasActive = data.version === 2 && index === data.activeWorkspaceIndex
        for (const pane of restoreWorkspacePanes(saved, ws, () => nextPaneId++, wasActive)) {
          restoredPanes.set(pane.id, pane)
          if (pane.startupCommand) pendingRestoresRef.current.set(pane.id, pane.startupCommand)
        }
      }
      const selected = restoredWs[data.activeWorkspaceIndex] ?? restoredWs[0]
      if (![...restoredPanes.values()].some(pane => pane.type === 'terminal' && !pane.remote)) {
        const local = createLocalWorkspace()
        restoredWs.push(local.workspace)
        restoredPanes.set(local.pane.id, local.pane)
      }
      setWorkspaces(restoredWs)
      if (selected) setActiveWorkspaceId(selected.id)
      setPanes(restoredPanes)
      setSessionLoaded(true)
    }).catch(() => { setSessionLoaded(true) })
  }, [])

  const readyPtysRef = useRef(new Map<number, number>()) // paneId → ptyId
  const workspacesRef = useRef(workspaces)
  useEffect(() => { workspacesRef.current = workspaces }, [workspaces])
  // Socket API 的 handler 在闭包外读取当前活动工作区
  const activeWorkspaceIdRef = useRef(activeWorkspaceId)
  useEffect(() => { activeWorkspaceIdRef.current = activeWorkspaceId }, [activeWorkspaceId])
  const sessionSnapshotRef = useRef<any>(null)
  const latestSessionWrite=useRef<{json:string}>()
  const localTaskQueryRef = useRef<Promise<LocalTaskUpdate[]> | null>(null)
  const refreshLocalTasks = useCallback(async () => {
    if (!localTaskQueryRef.current) {
      localTaskQueryRef.current = collectLocalTasks(panesRef.current, window.ttmux.localTask)
        .finally(() => { localTaskQueryRef.current = null })
    }
    const updates = await localTaskQueryRef.current
    const next = applyLocalTasks(panesRef.current, updates)
    if (next !== panesRef.current) setPanes(prev => applyLocalTasks(prev, updates))
    return next
  }, [])

  useEffect(() => {
    if (!sessionLoaded) return
    const timer = setInterval(() => {
      void refreshLocalTasks().catch(error => console.error('[Session] 本地任务识别失败:', error))
    }, 3000)
    return () => clearInterval(timer)
  }, [sessionLoaded, refreshLocalTasks])

  // ─── V6-2：滚动缓冲定期落盘 + 退出前 flush ───
  // 让"关闭 ttmux 后重启，终端历史仍在"真正成立（此前只存了 cwd 与布局）。
  useEffect(() => {
    const api = (window as any).ttmux
    if (!api?.session?.saveBuffer) return

    const flushAll = async () => {
      const writes: Promise<void>[] = []
      for (const [paneId, buffer] of terminalScrollbacks) {
        const info = panesRef.current.get(paneId)
        if (!info) terminalScrollbacks.delete(paneId)
        else if (info.bufferKey) writes.push(buffer.flush(info.bufferKey, api.session.saveBuffer))
      }
      const results = await Promise.allSettled(writes)
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    }

    // 30s 周期落盘：足够降低丢失窗口，又不至于频繁写盘
    const onBeforeUnload = () => { void flushAll().catch(error => console.error('[Session]', error)) }
    const timer = setInterval(onBeforeUnload, 30000)
    // 主进程在确认所有写入完成前保留窗口和 PTY。
    const unsubscribe = api.session.onFlush(async () => {
      if (!sessionSnapshotRef.current) throw new Error('历史会话仍在加载，请稍后退出')
      const taskPanes = await refreshLocalTasks()
      // 使用刚识别的任务直接序列化，不等待 React 异步更新，否则立即退出会丢失会话身份。
      const snapshot = serializeWorkspaceSession(workspacesRef.current, taskPanes, activeWorkspaceIdRef.current)
      await flushAll()
      await api.session.save(snapshot)
    })
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      clearInterval(timer)
      window.removeEventListener('beforeunload', onBeforeUnload)
      unsubscribe()
      onBeforeUnload()
    }
  }, [])

  // 清理不再属于任何 workspace 的孤儿缓冲（会话恢复完成后执行一次）
  useEffect(() => {
    if (!sessionLoaded) return
    const api = (window as any).ttmux
    if (!api?.session?.pruneBuffers) return
    const keys: string[] = []
    for (const info of panesRef.current.values()) {
      if (info.bufferKey) keys.push(info.bufferKey)
    }
    try { api.session.pruneBuffers(keys) } catch {}
  }, [sessionLoaded])

  const activateDeferredPane = useCallback((paneId: number) => {
    setPanes(prev => activateRestoredPane(prev, paneId))
  }, [])

  const selectWorkspace = useCallback((id: number, paneId?: number) => {
    const ws = workspacesRef.current.find(ws => ws.id === id)
    if (!ws || (paneId !== undefined && !collectLeafPaneIds(ws.splits).includes(paneId))) return
    const target = paneId ?? ws.activePaneId
    activateDeferredPane(target)
    if (target !== ws.activePaneId || ws.unread) {
      setWorkspaces(all => all.map(item => item.id === id ? {...item, activePaneId:target, unread:false} : item))
    }
    markWorkspaceNotificationsRead(id)
    setActiveWorkspaceId(id)
  }, [activateDeferredPane, markWorkspaceNotificationsRead])

  const focusNotificationPane = useCallback((paneId: number) => {
    const target = workspacesRef.current.find(ws => collectLeafPaneIds(ws.splits).includes(paneId))
    if (!target) return
    activateDeferredPane(paneId)
    setModule('ttmux')
    setActiveWorkspaceId(target.id)
    setWorkspaces(prev => prev.map(ws => ws.id === target.id ? { ...ws, activePaneId: paneId } : ws))
  }, [activateDeferredPane])

  const retryRemotePane = useCallback(async (paneId: number) => {
    const id = readyPtysRef.current.get(paneId)
    if (id != null) {
      await window.ttmux.remote.retry(id)
      return
    }
    setPanes(prev => {
      const pane = prev.get(paneId)
      if (pane?.deferredRestore) return activateRestoredPane(prev, paneId)
      if (!pane?.remote || pane.ptyId != null || pane.remoteStatus?.phase !== 'paused') return prev
      return new Map(prev).set(paneId, { ...pane, launchTicket: undefined, ensureDirectory: undefined, remoteStatus: { phase: 'connecting' }, remoteAttempt: (pane.remoteAttempt ?? 0) + 1 })
    })
  }, [])

  const recoveringHistory = useRef(new Set<number>())
  const recoverFromSidebar = useCallback(async (pane: PaneInfo, workspace: Workspace | undefined) => {
    const remote = pane.remote
    const sid = remote?.claudeSessionId
    if (!sid || pane.remoteStatus?.phase !== 'paused' || !pane.remoteStatus.missingTmux) {
      await retryRemotePane(pane.id)
      return
    }
    if (recoveringHistory.current.has(pane.id)) return
    const pair = savedSessionPair(remote.host, sid) ?? savedSessionPair(remote.host, sid.toLowerCase())
    const candidates = [pair?.remote, remote.attachmentRoot, remote.root]
    const hostDirectory = candidates.find(p => typeof p === 'string' && p.startsWith('/opt/claude-code/workspace'))
      || candidates.find(p => typeof p === 'string' && (p === '/workspace' || p.startsWith('/workspace/')))
      || '/opt/claude-code/workspace'
    recoveringHistory.current.add(pane.id)
    try {
      // 用户手动点「继续」：直接走共享会话协议 v1（version -> ensure -> attach -> confirmed），不回退旧脚本。
      const id = readyPtysRef.current.get(pane.id)
      if (id != null && window.ttmux?.remote?.continueSession) {
        await window.ttmux.remote.continueSession(id, hostDirectory)
        return
      }
      setPanes(prev => {
        const current = prev.get(pane.id)
        if (!current?.remote || current.ptyId != null) return prev
        return new Map(prev).set(pane.id, {
          ...current,
          launchTicket: undefined,
          ensureDirectory: hostDirectory,
          remoteStatus: { phase: 'connecting', reason: '正在通过共享会话协议继续原会话' },
          remoteAttempt: (current.remoteAttempt ?? 0) + 1,
        })
      })
    } finally {
      recoveringHistory.current.delete(pane.id)
    }
  }, [retryRemotePane])

  // 先订阅变化，再取初始历史，避免较旧的请求结果覆盖新快照。
  useEffect(() => {
    const api = window.ttmux?.notify
    if (!api?.list) return
    let initial = true
    const unsubscribe = api.onChange(events => {
      initial = false
      setNotificationHistory(events)
    })
    void api.list().then(events => { if (initial) setNotificationHistory(events) }).catch(console.error)
    return () => { initial = false; unsubscribe() }
  }, [])

  useEffect(() => {
    if (!sessionLoaded) return
    const api = window.ttmux?.notify
    if (!api?.setPanes) return
    const unsubscribe = api.onOpen(({ target }) => {
      const pane = target && notificationPanes.find(info => sameNotificationTarget(info.target, target))
      if (pane) focusNotificationPane(pane.paneId)
      else { setModule('ttmux'); setNotifPanelOpen(true) }
    })
    void api.setPanes(notificationPanes).catch(console.error)
    return unsubscribe
  }, [sessionLoaded, notificationPanes, focusNotificationPane])

  useEffect(() => window.ttmux?.onFocusPane?.(focusNotificationPane), [focusNotificationPane])

  // ─── T5：git 分支回传（Sidebar 的 ws.gitBranch 此前无任何赋值处，是死 UI）───
  // 直接用已有的 fs:gitBranch IPC，而非依赖 claudeMonitor 的 hook 数据
  //（后者只在 agent 运行时才有值，agent 未启动时分支就不显示了）
  useEffect(() => {
    if (!window.ttmux?.fs?.gitBranch) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>

    async function syncBranches() {
      const branches = new Map<string, string>([['', '']])
      const directories = new Set(workspacesRef.current.flatMap(ws => ws.cwd ? [ws.cwd] : []))
      for (const cwd of directories) {
        if (cancelled || document.hidden) break
        try { branches.set(cwd, await window.ttmux.fs.gitBranch(cwd) || '') } catch {}
      }
      if (cancelled) return
      setWorkspaces(workspaces => {
        if (!workspaces.some(ws => branches.has(ws.cwd || '') && branches.get(ws.cwd || '') !== (ws.gitBranch || ''))) return workspaces
        return workspaces.map(ws => {
          const branch = branches.get(ws.cwd || '')
          return branch === undefined || branch === (ws.gitBranch || '') ? ws : { ...ws, gitBranch: branch || undefined }
        })
      })
      timer = setTimeout(syncBranches, 5000)
    }

    void syncBranches()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [])

  // 监听 pty-ready 事件
  useEffect(() => {
    const project = (id:number,s:PaneRemoteStatus) => setPanes(prev => {
      const pane = [...prev.values()].find(p=>p.remote && p.ptyId===id)
      if (!pane?.remote) return prev
      return new Map(prev).set(pane.id,{...pane, remoteStatus:s, remote:{...pane.remote,identity:s.identity ?? pane.remote.identity}})
    })
    const pending=new Map<number,symbol>()
    const off=window.ttmux?.remote?.onStatus((id,s)=>{pending.delete(id);project(id,s)})
    const wake = () => { void window.ttmux?.remote?.wake() }
    window.addEventListener('online',wake)
    function sync(e:Event) {
      const id=(e as CustomEvent).detail.ptyId
      const check=Symbol()
      pending.set(id,check)
      void window.ttmux?.remote?.status(id).then(s=>{
        if(pending.get(id)!==check)return
        pending.delete(id)
        if(s)project(id,s)
      }).catch(()=>{if(pending.get(id)===check)pending.delete(id)})
    }
    window.addEventListener('ttmux:pty-ready',sync)
    return () => { pending.clear(); off?.(); window.removeEventListener('online',wake); window.removeEventListener('ttmux:pty-ready',sync) }
  }, [])

  useEffect(() => {
    const handlePtyReady = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (!detail?.paneId || !detail?.ptyId) return
      readyPtysRef.current.set(detail.paneId, detail.ptyId)
      if (detail.cwdFallback) pendingRestoresRef.current.delete(detail.paneId)
      if (pendingRestoresRef.current.has(detail.paneId)) {
        // 调度属于工作区而非 TerminalPane，分屏重挂载不会取消恢复或重复发送。
        window.setTimeout(() => {
          if (readyPtysRef.current.get(detail.paneId) !== detail.ptyId) return
          const command = pendingRestoresRef.current.get(detail.paneId)
          if (!command) return
          window.ttmux.pty.write(detail.ptyId, `${command}\r`)
          pendingRestoresRef.current.delete(detail.paneId)
          setPanes(prev => {
            const pane = prev.get(detail.paneId)
            return pane ? new Map(prev).set(detail.paneId, { ...pane, startupCommand: undefined }) : prev
          })
        }, 250)
      }
      setPanes(prev => {
        const pane = prev.get(detail.paneId)
        if (!pane) return prev
        const next = new Map(prev)
        const workspace = workspacesRef.current.find(ws => collectLeafPaneIds(ws.splits).includes(pane.id))
        const localStart = !pane.remote && typeof detail.localCwd === 'string'
          ? { cwd: detail.localCwd, requestedCwd: pane.cwd, workspaceCwd: workspace?.cwd || '' } : undefined
        next.set(detail.paneId, { ...pane, ptyId: detail.ptyId, title: !pane.remote && detail.shellName ? detail.shellName : pane.title, launchTicket:undefined, ensureDirectory:undefined, localStart, localStartError:undefined,
          startupCommand: detail.cwdFallback ? undefined : pane.startupCommand })
        return next
      })
    }
    const handlePtyExit = (ptyId: number) => {
      for (const [paneId, readyPtyId] of readyPtysRef.current) {
        if (readyPtyId !== ptyId) continue
        readyPtysRef.current.delete(paneId)
        setPanes(prev => {
          const pane = prev.get(paneId)
          if (!pane || pane.ptyId !== ptyId) return prev
          const next = new Map(prev)
          next.set(paneId, { ...pane, ptyId: null, localStartError:pane.remote ? undefined : '本地终端已退出', remoteStatus: pane.remote ? { phase: 'paused', reason: '终端已退出' } : undefined })
          return next
        })
      }
    }
    const failed = (e: Event) => {
      const { paneId, attempt, reason } = (e as CustomEvent).detail
      setPanes(prev => {
        const pane = prev.get(paneId)
        if (!pane?.remote || pane.ptyId != null || (pane.remoteAttempt ?? 0) !== attempt) return prev
        return new Map(prev).set(paneId, { ...pane, launchTicket: undefined, ensureDirectory: undefined, remoteStatus: { phase: 'paused', reason } })
      })
    }
    const localFailed = (e: Event) => {
      const { paneId, reason } = (e as CustomEvent).detail
      setPanes(prev => {
        const pane = prev.get(paneId)
        return pane && !pane.remote && pane.ptyId == null
          ? new Map(prev).set(paneId, { ...pane, localStartError: reason }) : prev
      })
    }
    window.addEventListener('ttmux:local-start-failed', localFailed)
    window.addEventListener('ttmux:remote-start-failed', failed)
    window.addEventListener('ttmux:pty-ready', handlePtyReady)
    const offPtyExit = window.ttmux?.pty?.onExit(handlePtyExit)
    return () => {
      window.removeEventListener('ttmux:pty-ready', handlePtyReady)
      window.removeEventListener('ttmux:remote-start-failed', failed)
      window.removeEventListener('ttmux:local-start-failed', localFailed)
      offPtyExit?.()
    }
  }, [])

  // ─── 按需挂载：仅在用户切换到某个 workspace 时才挂载其终端/会话，避免启动时后台批量初始化导致卡顿 ───
  useEffect(() => {
    if (activeWorkspaceId == null) return
    setInitializedWsIds(prev => {
      if (prev.has(activeWorkspaceId)) return prev
      return new Set(prev).add(activeWorkspaceId)
    })
  }, [activeWorkspaceId])

  // ─── 会话持久化：workspaces 变化时立即保存 ───
  useEffect(() => {
    // 启动恢复完成前不能用初始空白工作区覆盖磁盘上的历史布局。
    if (!sessionLoaded || !window.ttmux?.session?.save) return
    try {
      const data = serializeWorkspaceSession(workspaces, panes, activeWorkspaceId)
      sessionSnapshotRef.current = data
      const json=JSON.stringify(data)
      if(latestSessionWrite.current?.json===json)return
      const write={json}
      latestSessionWrite.current=write
      window.ttmux.session.save(data).catch(error=>{
        if(latestSessionWrite.current===write)latestSessionWrite.current=undefined
        console.error('[Session] 布局保存失败:',error)
      })
    } catch (error) {
      sessionSnapshotRef.current = null
      console.error('[Session] 布局尚不完整，保留上一次磁盘记录:', error)
    }
  }, [sessionLoaded, workspaces, activeWorkspaceId, panes])

  const activeRemote = activeWorkspace && panes.get(activeWorkspace.activePaneId)
  const filePty = activeRemote?.ptyId
  const filePhase = activeRemote?.remoteStatus?.phase
  const fileBinding = activeRemote?.remote
  const managedFiles = !!fileBinding
  const pair = fileBinding?.claudeSessionId ? sessionPairs[pairKey(fileBinding.host,fileBinding.claudeSessionId)] : undefined
  const needsPair = !!(pair?.remote && pair.local && fileBinding?.attachmentRoot !== pair.remote)
  const filePaneId=activeRemote?.id
  const savedLocal=pair?.local
  useEffect(()=>{
    if (filePaneId==null || !savedLocal || activeRemote?.cwd===savedLocal) return
    setPanes(prev=>{
      const pane=prev.get(filePaneId)
      return pane?.remote?.claudeSessionId===fileBinding?.claudeSessionId && pane && pane.cwd!==savedLocal
        ? new Map(prev).set(filePaneId,{...pane,cwd:savedLocal}) : prev
    })
  },[filePaneId,fileBinding?.claudeSessionId,activeRemote?.cwd,savedLocal])
  const [located, setLocated] = useState<{id:number; dir:FileDirectory} | null>(null)
  const directory = !needsPair && located?.id === filePty ? located?.dir : undefined
  const browsingFiles = module==='ttmux' && rightPaneType==='files' && !focusMode
  useEffect(() => {
    if (filePty == null || !window.ttmux?.remote?.directory || (managedFiles && filePhase !== 'connected')) return
    let stopped = false, request = 0, shown = ''
    async function check() {
      const revision = ++request
      try {
        if (needsPair && fileBinding && pair && activeRemote) {
          await window.ttmux.remote.bindingRoot(filePty!,{
            host:fileBinding.host,session:fileBinding.session,claudeSessionId:fileBinding.claudeSessionId,attachmentRoot:pair.remote,
          })
          if (stopped) return
          setPanes(prev=>{
            const pane=prev.get(activeRemote.id)
            if (pane?.ptyId!==filePty || !pane?.remote || pane.remote.claudeSessionId!==fileBinding.claudeSessionId) return prev
            return new Map(prev).set(pane.id,{...pane,remote:{...pane.remote,attachmentRoot:pair.remote}})
          })
          return
        }
        const dir = await window.ttmux.remote.directory(filePty!)
        if (stopped || request !== revision) return
        setLocated(prev => dir ? prev && prev.id === filePty && prev.dir.key === dir.key && prev.dir.root === dir.root && prev.dir.error === dir.error
          ? prev : {id:filePty!,dir} : null)
        const project = dir?.root ? JSON.stringify([dir.connection, dir.root, !!dir.loginFallback]) : ''
        if (project && shown !== project) {
          focusRemoteFiles(n => n + 1)
        }
        shown = project
      } catch { if (!stopped && request === revision) setLocated(null) }
    }
    const unsubscribe=window.ttmux.remote.onDirectoryChanged(id=>{if(id===filePty)void check()})
    if (managedFiles || browsingFiles) void check()
    else setLocated(null)
    return () => { stopped = true; unsubscribe() }
  }, [filePty, managedFiles, filePhase, activeRemote?.remoteStatus?.clientToken, browsingFiles, needsPair, pair?.remote, pair?.local, fileBinding?.attachmentRoot, fileBinding?.root, fileBinding?.claudeSessionId])
  const quotaHost=(module==='ServerSync'?syncHost:fileBinding?.host) || syncHost || ''
  useEffect(()=>{ void window.ttmux?.remote?.prefer(filePty ?? null,quotaHost) },[filePty,quotaHost])

  // 悬浮球优先显示当前活跃 pane 的会话：活跃 pane 变化时上报主进程
  useEffect(() => {
    const id = activeWorkspace?.activePaneId
    if (id == null) return
    try { window.ttmux.claude.setActivePane(id).catch(() => {}) } catch {}
  }, [activeWorkspace?.activePaneId])

  // ─── 工作区 ───
  const addWorkspace = useCallback(() => {
    setNewWorkspaceDialog('default')
  }, [])

  const confirmNewWorkspace = useCallback((customName?: string, remote?: RemoteBinding, cwd = '', startupCommand?: string, freshLaunch?: { title?: string; directory?: string }, ensureDirectory?: string) => {
    const name = customName?.trim() || `Workspace ${workspaces.length + 1}`
    const ws = createWorkspace(name)
    ws.cwd = cwd
    const pane: PaneInfo = {
      id: ws.activePaneId, ptyId: null, title: 'PowerShell', cwd, type: 'terminal',
      bufferKey: makeBufferKey(ws.uuid, 0), remote, freshLaunch, ensureDirectory,
      ...(remote && freshLaunch ? { remoteStatus: { phase: 'connecting' as const, creating: true as const } } : remote && ensureDirectory ? { remoteStatus: { phase: 'connecting' as const } } : {}),
    }
    if (startupCommand) pendingRestoresRef.current.set(pane.id, startupCommand)
    setPanes(prev => new Map(prev).set(pane.id, pane))
    setWorkspaces(prev => [...prev, ws])
    setActiveWorkspaceId(ws.id)
  }, [workspaces])

  const [sshHosts, setSshHosts] = useState<string[]>([])
  const [remoteHostsError, setRemoteHostsError] = useState('')
  const [preferredHost, setPreferredHost] = useState(() => localStorage.getItem('ttmux.terminal.remoteHost') || '')
  const currentRemoteHost = activeWorkspace && panes.get(activeWorkspace.activePaneId)?.remote?.host
  const remoteHosts = [...new Set([...sshHosts, currentRemoteHost, preferredHost, syncHost,
    ...Array.from(panes.values(), pane => pane.remote?.host)].filter((host): host is string => !!host))]
  const remoteHost = preferredHost || currentRemoteHost || syncHost || remoteHosts[0] || ''
  const refreshRemoteHosts = useCallback(async () => {
    try {
      setSshHosts(await window.ttmux.workbench.request({op:'ssh-hosts'}))
      setRemoteHostsError('')
    } catch (error) {
      setRemoteHostsError('读取 SSH 配置失败 · ' + (error instanceof Error ? error.message : String(error)))
    }
  }, [])
  useEffect(() => { void refreshRemoteHosts() }, [refreshRemoteHosts])
  const selectRemoteHost = useCallback((host:string) => {
    setPreferredHost(host)
    localStorage.setItem('ttmux.terminal.remoteHost', host)
  }, [])
  useEffect(() => {
    if (currentRemoteHost) selectRemoteHost(currentRemoteHost)
  }, [currentRemoteHost, selectRemoteHost])

  const remoteRequests = useRef(new Map<string, { id: string; name: string; running?:Promise<void> }>())
  function openCreatedWorkspace(name?: string, remote?: RemoteBinding, freshLaunch?: { title?: string; directory?: string }, pair?: Pair) {
    if (pair) {
      if (!remote?.claudeSessionId) throw Error('远端未返回会话标识，无法绑定同步目录')
      const key = pairKey(remote.host, remote.claudeSessionId)
      setSyncSettings(current => ({ ...current, pairs: { ...current.pairs, [key]: pair } }))
      remote = { ...remote, attachmentRoot: pair.remote }
    }
    confirmNewWorkspace(name, remote, pair?.local, undefined, freshLaunch)
  }
  async function createRemote(host: string, customName?: string, pair?: Pair) {
    const name = customName?.trim() || `会话 ${workspaces.length + 1}`
    const key = JSON.stringify([host, customName?.trim() || ''])
    const request: {id:string; name:string; running?:Promise<void>} = remoteRequests.current.get(key) ?? {id:crypto.randomUUID(), name}
    if (request.running) return request.running
    remoteRequests.current.set(key, request)
    request.running = newRemoteSession(host, request.id, request.name).then(({remote, freshLaunch}) => {
      openCreatedWorkspace(request.name, remote, freshLaunch, pair)
      remoteRequests.current.delete(key)
    }).finally(() => { request.running = undefined })
    return request.running
  }

  const loadRemoteSessions = useCallback(async (host: string): Promise<RemoteSessionCandidate[]> => {
    return window.ttmux.workbench.request({op:'sessions', host})
  }, [])
  const pendingRemoteResumes = useRef(new Map<string, Promise<void>>())
  const restoreRemoteSession = useCallback((host: string, session: RemoteSessionCandidate) => {
    const sid = session.id.toLowerCase()
    const key = pairKey(host, sid)
    const pending = pendingRemoteResumes.current.get(key)
    if (pending) return pending
    // 直达恢复快路径：已有工作区直接切换并接回，否则直接创建远端工作区并走协议 v1 常驻通道 ensure + attach，
    // 彻底消除旧路径中冷启 .NET Workbench.Engine + 重复全量扫描会话列表导致的 3-5 秒等待。
    const run = (async () => {
      const existingWs = workspacesRef.current.find(ws =>
        collectLeafPaneIds(ws.splits).some(id => {
          const p = panesRef.current.get(id)
          return p?.remote?.host === host && p.remote.claudeSessionId?.toLowerCase() === sid
        }),
      )
      if (existingWs) {
        const targetPaneId = collectLeafPaneIds(existingWs.splits).find(id => {
          const p = panesRef.current.get(id)
          return p?.remote?.host === host && p.remote.claudeSessionId?.toLowerCase() === sid
        }) ?? existingWs.activePaneId
        const existingPane = panesRef.current.get(targetPaneId)
        selectWorkspace(existingWs.id)
        if (existingPane) {
          if (existingPane.deferredRestore) {
            activateDeferredPane(existingPane.id)
          } else if (existingPane.remoteStatus?.phase !== 'connected' && existingPane.remoteStatus?.phase !== 'connecting') {
            await recoverFromSidebar(existingPane, existingWs)
          }
        }
        return
      }
      const pair = loadSyncSettings().pairs[pairKey(host, session.id)] ?? loadSyncSettings().pairs[key]
      const rawDir = (pair?.remote || session.workingDirectory || '').trim()
      const hostDir = rawDir
        ? rawDir.replace(/^\/workspace(?=\/|$)/, '/opt/claude-code/workspace').replace(/\/+$/, '')
        : '/opt/claude-code/workspace'
      const safeDir = hostDir.startsWith('/opt/claude-code/workspace') ? hostDir : '/opt/claude-code/workspace'
      const title = (session.titleText || session.displayName || '').trim() || `会话 ${sid.slice(0, 8)}`
      const remote: RemoteBinding = {
        host,
        session: 'ttmux-claude--' + sid,
        claudeSessionId: sid,
        root: safeDir,
        attachmentRoot: pair?.remote || safeDir,
      }
      confirmNewWorkspace(title, remote, pair?.local || '', undefined, undefined, safeDir)
    })().finally(() => pendingRemoteResumes.current.delete(key))
    pendingRemoteResumes.current.set(key, run)
    return run
  }, [confirmNewWorkspace, recoverFromSidebar])

  const closeWorkspace = useCallback((id: number) => {
    const workspace = workspacesRef.current.find(ws => ws.id === id)
    if (!workspace) return
    const paneIds = collectLeafPaneIds(workspace.splits)
    for (const paneId of paneIds) {
      const ptyId = readyPtysRef.current.get(paneId) ?? panesRef.current.get(paneId)?.ptyId
      readyPtysRef.current.delete(paneId)
      pendingRestoresRef.current.delete(paneId)
      // For a remote pane this closes the local SSH client attached to tmux.
      if (ptyId != null) void window.ttmux.pty.kill(ptyId)
      void window.ttmux.claude.unbind(paneId)
    }
    const replacement = workspacesRef.current.length===1 ? createLocalWorkspace() : undefined
    setWorkspaces(prev => replacement ? [replacement.workspace] : prev.filter(ws => ws.id !== id))
    setPanes(prev => {
      const next = new Map(prev)
      for (const paneId of paneIds) next.delete(paneId)
      if (replacement) next.set(replacement.pane.id,replacement.pane)
      return next
    })
    if (replacement) {
      setActiveWorkspaceId(replacement.workspace.id)
      setSelectedFile('')
      setRightPaneType(prev=>prev==='preview'?'files':prev)
    }
  }, [])

  // ─── 分屏 ───
  const splitPane = useCallback((direction: 'horizontal' | 'vertical') => {
    if (activeWorkspaceId == null) return
    const paneId = nextPaneId++
    const newPane: PaneInfo = { id: paneId, ptyId: null, title: 'PowerShell', cwd: '', type: 'terminal' }
    setPanes(prev => new Map(prev).set(paneId, newPane))

    setWorkspaces(prev => prev.map(ws => {
      if (ws.id !== activeWorkspaceId) return ws
      return { ...ws, splits: splitNodeAt(ws.splits, ws.activePaneId, direction, paneId), activePaneId: paneId }
    }))
  }, [activeWorkspaceId])

  // 从指定 pane 分屏（用于 PaneHeader 按钮）
  const splitPaneFrom = useCallback((sourcePaneId: number, direction: 'horizontal' | 'vertical') => {
    const paneId = nextPaneId++
    const newPane: PaneInfo = { id: paneId, ptyId: null, title: 'PowerShell', cwd: '', type: 'terminal' }
    setPanes(prev => new Map(prev).set(paneId, newPane))
    setWorkspaces(prev => prev.map(ws => {
      if (ws.id !== activeWorkspaceId) return ws
      return { ...ws, splits: splitNodeAt(ws.splits, sourcePaneId, direction, paneId), activePaneId: paneId }
    }))
  }, [activeWorkspaceId])

  // ─── V6-2：布局变化后同步各 pane 的 bufferKey ───
  // 已有键随 pane 保持不变，避免分屏顺序改变后串用其他任务的历史输出。
  useEffect(() => {
    setPanes(prev => assignMissingBufferKeys(prev, workspaces.flatMap(ws => collectLeafPaneIds(ws.splits)), () => crypto.randomUUID()))
  }, [workspaces])

  // T4：拖拽分隔条调整分屏比例（session 持久化由 workspaces 变化的 effect 自动处理）
  const updateSplitRatio = useCallback((wsId: number, path: string, ratio: number) => {
    setWorkspaces(prev => prev.map(ws =>
      ws.id === wsId ? { ...ws, splits: setRatioAtPath(ws.splits, path, ratio) } : ws
    ))
  }, [])

  // 关闭指定 pane（如果是最后一个则不允许关闭）
  const closePaneById = useCallback((paneId: number) => {
    const owner = workspacesRef.current.find(ws=>collectLeafPaneIds(ws.splits).includes(paneId))
    if (!owner || owner.splits.type==='leaf') return
    // 显式杀掉 PTY（TerminalPane unmount 时不再自动 kill）
    const pane = panesRef.current.get(paneId)
    if (pane?.ptyId != null) {
      try { window.ttmux.pty.kill(pane.ptyId) } catch {}
    }
    // 远端 monitor 没有本地 agent 进程可探测，关 pane 时显式解绑，避免悬浮球残留
    try { window.ttmux.claude.unbind(paneId).catch(() => {}) } catch {}
    setWorkspaces(prev => prev.map(ws => {
      if (ws.id !== activeWorkspaceId) return ws
      const result = removeLeaf(ws.splits, paneId)
      if (!result) return ws  // 只剩一个 pane 时拒绝关闭
      const newActiveId = ws.activePaneId === paneId ? findFirstLeaf(result) : ws.activePaneId
      return { ...ws, splits: result, activePaneId: newActiveId ?? ws.activePaneId }
    }))
    setPanes(prev => {
      const next = new Map(prev)
      next.delete(paneId)
      return next
    })
  }, [activeWorkspaceId])

  // 把 pane 转为终端（替换 browser pane）
  const convertToTerminal = useCallback((paneId: number) => {
    setPanes(prev => {
      const next = new Map(prev)
      const p = next.get(paneId)
      if (p) next.set(paneId, { ...p, type: 'terminal', url: undefined, ptyId: null, title: 'PowerShell' })
      return next
    })
  }, [])

  const workspaceBrowsers=useRef(new Map<number,WorkspaceBrowserHandle>())
  const openBrowserPane=useCallback((ws:Workspace,url?:string)=>
    workspaceBrowsers.current.get(ws.id)?.open(ws.activePaneId,url?{kind:'web',url}:undefined)??false,[])

  // ─── 通知 ───
  const addNotification = useCallback((paneId: number, title: string, detail: string, agent?: string, type: BallEventType = 'attention') => {
    void window.ttmux?.notify?.toast({ paneId, title, detail, agent, type, sourceId: crypto.randomUUID() }).catch(console.error)
  }, [])

  const readNotification = useCallback((id: number, paneId?: number) => {
    void window.ttmux?.notify?.readEvent(id).catch(console.error)
    if (paneId != null) {
      focusNotificationPane(paneId)
      setNotifPanelOpen(false)
    }
  }, [focusNotificationPane])

  const jumpToNextUnread = () => {
    const event = notifications.find(n => !n.read && n.paneId != null)
    if (event) readNotification(event.id, event.paneId)
  }
  // 会话交付物和项目面板共用右侧空间。
  useEffect(()=>{
    const reveal=(e:Event)=>{
      if ((e as CustomEvent).detail?.paneId===filePaneId) setRightPaneType(null)
    }
    window.addEventListener('ttmux:conversation-reveal',reveal)
    return ()=>window.removeEventListener('ttmux:conversation-reveal',reveal)
  },[filePaneId])
  useEffect(()=>{
    if (rightPaneType && filePaneId!=null) {
      window.dispatchEvent(new CustomEvent('ttmux:project-panel',{detail:{paneId:filePaneId}}))
    }
  },[rightPaneType,filePaneId])

  // ─── 切换右侧面板 ───
  const toggleRightPane = useCallback((type: RightPaneType) => {
    setPaletteOpen(false)
    setWorkspaceOpen(null)
    setRightPaneType(prev => prev === type ? null : type)
  }, [])
  useEffect(() => {
    setWorkspaceOpen(null)
  }, [activeWorkspaceId])
  useEffect(() => {
    const onOpenClaudeWorkspace = () => {
      const trimmed = claudeWorkspacePath.trim()
      if (!trimmed) {
        setSettingsSection('连接与同步')
        setSettingsOpen(true)
        return
      }
      const hasRemotePane = !!activeRemote?.remote
      let scope: 'remote' | 'local'
      if (claudeWorkspaceScope === 'local') {
        scope = 'local'
      } else if (claudeWorkspaceScope === 'remote' || /^\/(?:workspace|opt\/claude-code\/workspace)(?:\/|$)/.test(trimmed)) {
        scope = hasRemotePane ? 'remote' : 'local'
      } else if (hasRemotePane && trimmed.startsWith('/') && !trimmed.startsWith('/Users/')) {
        scope = 'remote'
      } else {
        scope = 'local'
      }
      setPaletteOpen(false)
      setFocusMode(false)
      setWorkspaceOpen({ seq: Date.now(), path: trimmed, scope })
      setRightPaneType('files')
    }
    window.addEventListener('ttmux:open-claude-workspace', onOpenClaudeWorkspace)
    return () => window.removeEventListener('ttmux:open-claude-workspace', onOpenClaudeWorkspace)
  }, [claudeWorkspacePath, claudeWorkspaceScope, activeRemote?.remote])
  useEffect(() => {
    const onAutoReconnect = (event: Event) => {
      const paneId = (event as CustomEvent<{ paneId?: number }>).detail?.paneId
      if (typeof paneId !== 'number') return
      const pane = panesRef.current.get(paneId)
      if (!pane?.remote) return
      if (pane.deferredRestore) {
        activateDeferredPane(paneId)
        return
      }
      if (pane.remoteStatus?.phase === 'paused') {
        const ws = workspacesRef.current.find(w => collectLeafPaneIds(w.splits).includes(paneId))
        void recoverFromSidebar(pane, ws)
      }
    }
    window.addEventListener('ttmux:auto-reconnect-pane', onAutoReconnect)
    return () => window.removeEventListener('ttmux:auto-reconnect-pane', onAutoReconnect)
  }, [recoverFromSidebar])

  // ─── 快捷键 ───
  useHotkeys({
    'ctrl+shift+t': addWorkspace,
    'ctrl+shift+d': () => splitPane('horizontal'),
    'ctrl+shift+e': () => splitPane('vertical'),
    'ctrl+shift+b': () => module==='ttmux'?setSidebarVisible(v=>!v):setSyncSidebar(v=>!v),
    'ctrl+shift+i': () => setNotifPanelOpen(v => !v),
    'ctrl+shift+w': () => { if (activeWorkspaceId != null) closeWorkspace(activeWorkspaceId) },
    'ctrl+shift+f': () => toggleRightPane('files'),
    'ctrl+shift+g': () => toggleRightPane('git'),
    'ctrl+shift+v': () => toggleRightPane('vault'),
    'ctrl+shift+k': () => toggleRightPane('kanban'),
    'ctrl+shift+u': () => toggleRightPane('usage'),
    'ctrl+shift+m': () => toggleRightPane('memory'),
    'ctrl+shift+l': () => toggleRightPane('prompts'),
    'ctrl+shift+p': () => setPaletteOpen('dialog'),
    // V6-4：跳到最近一个未读 pane（Next unread）。
    // 键位选择说明：Ctrl+K 是 bash/readline 的"删除到行尾"，不能全局拦截；
    // Ctrl+Shift+K 已被 kanban 面板占用（同一对象里重复键会静默覆盖）；
    // 故用 Ctrl+Shift+N。
    'ctrl+shift+n': jumpToNextUnread,
    'ctrl+,': () => setSettingsOpen(true),
    'ctrl+w': () => setShowWsSwitcher(true),
    'ctrl+1': () => workspaces[0] && selectWorkspace(workspaces[0].id),
    'ctrl+2': () => workspaces[1] && selectWorkspace(workspaces[1].id),
    'ctrl+3': () => workspaces[2] && selectWorkspace(workspaces[2].id),
    'ctrl+4': () => workspaces[3] && selectWorkspace(workspaces[3].id),
  })

  // ─── 文件选择 → 自动切到 preview（延迟 300ms，避免双击时抢先切换面板导致 onDoubleClick 失效）───
  const fileSelectTimerRef = useRef<ReturnType<typeof setTimeout>|null>(null)
  const fileSelectionSeq=useRef(0)
  const [filePreviewError,setFilePreviewError]=useState('')
  useEffect(()=>{
    setFilePreviewError('')
    return ()=>{if(fileSelectTimerRef.current)clearTimeout(fileSelectTimerRef.current)}
  },[activeWorkspaceId,filePaneId])
  const handleFileSelect = useCallback((path:string) => {
    if(!activeWorkspace)return
    const {id,activePaneId}=activeWorkspace
    const seq=++fileSelectionSeq.current
    const isCurrent=()=>activeWorkspaceIdRef.current===id && workspacesRef.current.find(w=>w.id===id)?.activePaneId===activePaneId
    setFilePreviewError('')
    if(fileSelectTimerRef.current)clearTimeout(fileSelectTimerRef.current)
    fileSelectTimerRef.current=setTimeout(async()=>{
      fileSelectTimerRef.current=null
      if(!isCurrent())return
      if(!/\.html?$/i.test(path)){setSelectedFile(path);setRightPaneType('preview');return}
      const showSource=()=>{
        if(!workspacesRef.current.some(ws=>ws.id===id&&collectLeafPaneIds(ws.splits).includes(activePaneId)))return
        selectWorkspace(id,activePaneId)
        setFocusMode(false);setPaletteOpen(false);setSelectedFile(path)
        setWorkspaceOpen({seq:++fileSelectionSeq.current,path:path.replace(/[^/\\]+$/,''),scope:'local'})
        setRightPaneType('preview')
      }
      try{
        const preview=await window.ttmux.browser.previewLocal(path)
        const accepted=seq===fileSelectionSeq.current && workspaceBrowsers.current.get(id)?.open(activePaneId,{
          kind:'html',preview,title:path.split(/[\\/]/).pop()||path,identity:JSON.stringify(['local',path]),showSource,
        })
        if(!accepted)await window.ttmux.browser.releasePreview(preview.id)
        else if(isCurrent())setRightPaneType(null)
      }catch(err){
        if(isCurrent()&&seq===fileSelectionSeq.current)setFilePreviewError(err instanceof Error?err.message:'无法预览本地 HTML')
      }
    },300)
  },[activeWorkspace,selectWorkspace])

  // ─── 双击 Vault 会话 → 新开/复用 workspace + 销毁重建 PTY + 恢复会话 ───
  const handleResumeSession = useCallback((session: any) => {
    if (!session?.cwd || !session?.sessionId) return
    const folder: string = session.cwd
    const sessionId: string = session.sessionId
    // 优先用会话自身的 agentVariant，回退到 defaultAgent
    const cmdName: string = session.agentVariant || defaultAgent
    if (/claude/i.test(cmdName)) { setModule('ServerSync'); return }
    const resumeCmd = buildResumeCommand(cmdName, sessionId)

    const currentCwd = activeWorkspace?.cwd || ''
    const isSameFolder = currentCwd && folder.replace(/[\\/]+$/, '').toLowerCase() === currentCwd.replace(/[\\/]+$/, '').toLowerCase()
    // 如果当前 workspace 没有 cwd（空白状态），直接复用当前 workspace
    const reuseCurrentWs = activeWorkspace && !panesRef.current.get(activeWorkspace.activePaneId)?.remote && (!currentCwd || isSameFolder)

    if (reuseCurrentWs) {
      // 复用当前 workspace：销毁重建 PTY，干净地执行恢复
      const wsId = activeWorkspaceId
      const currentPaneId = activeWorkspace.activePaneId
      setPanes(prev => {
        const pane = prev.get(currentPaneId)
        return pane ? new Map(prev).set(currentPaneId, { ...pane, cwd: folder, restoreCommand: resumeCmd }) : prev
      })
      setWorkspaces(prev => prev.map(ws => ws.id === wsId ? { ...ws, cwd: folder, name: folder.split(/[\\/]/).pop() || ws.name } : ws))
      setRightPaneType('files')

      // 新 PTY 已使用目标 cwd，不向 PowerShell 发送 cmd.exe 的 cd /d 语法。
      const initCmd = resumeCmd

      // 派发 reset-pty 事件 → TerminalPane 会 kill 旧 PTY → 清屏 → 创建新 PTY → 自动执行 initCmd
      window.dispatchEvent(new CustomEvent('ttmux:reset-pty', {
        detail: { paneId: currentPaneId, cwd: folder, initCmd }
      }))

    } else {
      // 不同目录且当前 workspace 已有内容：新开 workspace
      const wsName = folder.split(/[\\/]/).pop() || `Workspace ${workspaces.length + 1}`
      const ws = createWorkspace(wsName)
      const pane: PaneInfo = { id: ws.activePaneId, ptyId: null, title: 'PowerShell', cwd: folder, type: 'terminal', restoreCommand: resumeCmd }
      setPanes(prev => new Map(prev).set(pane.id, pane))
      setWorkspaces(prev => [...prev, { ...ws, cwd: folder }])
      setActiveWorkspaceId(ws.id)
      setRightPaneType('files')

      // 监听新 pane 的 PTY 就绪事件，就绪后写入恢复命令
      const targetPaneId = ws.activePaneId

      const onPtyReady = (e: Event) => {
        const detail = (e as CustomEvent).detail
        if (detail?.paneId !== targetPaneId) return
        window.removeEventListener('ttmux:pty-ready', onPtyReady)
        // PTY 刚创建完毕且 cwd 已是目标目录，直接写入 resume 命令
        if (detail.ptyId != null) {
          setTimeout(() => {
            try { window.ttmux.pty.write(detail.ptyId, `${resumeCmd}\r`) } catch {}
          }, 200)
        }
      }
      window.addEventListener('ttmux:pty-ready', onPtyReady)

      // 超时清理（5s）
      setTimeout(() => {
        window.removeEventListener('ttmux:pty-ready', onPtyReady)
      }, 5000)
    }
    try { (window as any).ttmux?.recent?.add?.(folder) } catch {}
  }, [activeWorkspaceId, workspaces, panes, defaultAgent, activeWorkspace])

  // ─── Socket API 请求处理（外部 CLI / ServerSync 等通过命名管道调用）───
  //
  // 重要：改造前 preload 暴露了 ttmux.socket.onRequest、global.d.ts 也有类型声明，
  // 但**渲染端从未订阅** —— 除 ping/info（主进程直接答）外，其余 7 个方法
  // 全部会在 askRenderer 的 5 秒超时后返回 null。整套 socket API 是死的。
  // 这里补上唯一的订阅方。
  useEffect(() => {
    const sock: any = (window as any).ttmux?.socket
    if (!sock?.onRequest) return
    const remoteWorkspaceNames = new Map<string, number>()
    const replacingRemote = new Set<number>()

    // 旧启动器需要连接挑战。先等主进程给出结果，失败时把具体原因返回工作台。
    async function waitForRemoteStatus(paneId: number, attempt?: number) {
      const deadline = Date.now() + 14000
      while (Date.now() < deadline) {
        const id = readyPtysRef.current.get(paneId)
        const pane = panesRef.current.get(paneId)
        const status = id == null ? (attempt === undefined || pane?.remoteAttempt === attempt ? pane?.remoteStatus : undefined) :
          await window.ttmux.remote.status(id)
        if (status && status.phase !== 'connecting') return status
        await new Promise(resolve => setTimeout(resolve, 150))
      }
      return { phase: 'paused', reason: '等待远端 tmux 核验超时' } satisfies RemoteStatus
    }

    /** 等指定 pane 的 PTY 就绪后再执行 —— 这正是外部调用方无法自行判断的信息 */
    const runWhenPtyReady = (paneId: number, cmd: string, timeoutMs = 10000): Promise<boolean> => {
      return new Promise((resolve) => {
        // 已就绪则直接写入。用 readyPtysRef 而非 panesRef：
        // 前者由 pty-ready 事件同步写入，后者依赖 React 渲染完成，
        // 而这里刚 setWorkspaces/setPanes、状态尚未提交。
        const readyPty = readyPtysRef.current.get(paneId)
        if (readyPty != null) {
          try { window.ttmux.pty.write(readyPty, `${cmd}\r`) } catch {}
          resolve(true)
          return
        }
        let done = false
        const onReady = (e: Event) => {
          const detail = (e as CustomEvent).detail
          if (detail?.paneId !== paneId) return
          done = true
          window.removeEventListener('ttmux:pty-ready', onReady)
          clearTimeout(timer)
          // 略等一下让 shell 打完首个提示符，否则命令会与 banner 混在一起
          setTimeout(() => {
            try { window.ttmux.pty.write(detail.ptyId, `${cmd}\r`) } catch {}
            resolve(true)
          }, 250)
        }
        window.addEventListener('ttmux:pty-ready', onReady)
        const timer = setTimeout(() => {
          if (done) return
          window.removeEventListener('ttmux:pty-ready', onReady)
          resolve(false)
        }, timeoutMs)
      })
    }

    /** 把主窗带到前台（外部调用方通常期望"点一下就看到"）*/
    const revealMain = () => {
      // 终端有可见尺寸后才会创建 PTY，必须在远端附着核验之前展示。
      setModule('ttmux')
      try { (window as any).ttmux?.window?.focus?.() } catch {}
    }

    const off = sock.onRequest(async (req: { id: number; action: string; params: any }) => {
      const { id, action, params } = req
      const reply = (result: any) => { try { sock.respond(id, result) } catch {} }

      try {
        switch (action) {
          case 'list_workspaces': {
            reply({
              workspaces: workspacesRef.current.map(w => ({
                workspaceId: `w-${w.id}`,
                name: w.name,
                cwd: w.cwd || '',
                paneCount: collectLeafPaneIds(w.splits).length,
                active: w.id === activeWorkspaceIdRef.current,
              })),
            })
            break
          }

          case 'new_workspace': {
            const name = (params?.name || '').trim() || `Workspace ${workspacesRef.current.length + 1}`
            const ws = createWorkspace(name)
            ws.cwd = params?.cwd || ''
            const pane: PaneInfo = {
              id: ws.activePaneId, ptyId: null, title: 'PowerShell',
              cwd: params?.cwd || '', type: 'terminal',
              bufferKey: makeBufferKey(ws.uuid, 0),
            }
            setPanes(prev => new Map(prev).set(pane.id, pane))
            setWorkspaces(prev => [...prev, ws])
            setActiveWorkspaceId(ws.id)
            reply({ workspaceId: `w-${ws.id}`, paneId: `p-${ws.activePaneId}`, name: ws.name })
            break
          }

          // ServerSync 请求新增：创建或复用工作区，并在 shell 就绪后执行命令。
          // 相比 new_workspace + 盲等 + send_keys 的组合，这里的关键价值是
          // "等 PTY 真的就绪再写入"，不再依赖固定延迟。
          case 'run_workspace': {
            const name = (params?.name || '').trim()
            if (!name) {
              reply({ error: { code: -32602, message: 'params.name is required' } })
              break
            }
            const cmd: string = params?.cmd || ''
            const cwd: string = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
            const topic: string = typeof params?.topic === 'string' ? params.topic.trim() : ''
            const reuse: boolean = params?.reuse === true
            const legacy = legacyLaunch(cmd, params?.workspaceDirectory, params?.claudeSessionId)
            const remote = params?.remote ? binding(params.remote) : legacy?.remote ?? directAttachTarget(cmd)
            if(remote && typeof params?.attachmentRoot==='string')remote.attachmentRoot=params.attachmentRoot || null
            if (params?.remote && cmd) { reply({warning:'结构化接回请求不能包含启动命令',delivered:false}); break }
            if (!remote?.claudeSessionId && (params?.claudeSessionId || (legacy && /--resume\s/.test(legacy.script)))) {
              reply({ warning:'缺少有效的 Claude 会话 UUID，无法核验恢复目标',delivered:false }); break
            }
            // ServerSync 的 SSH 入口会挂接远端 tmux；普通命令不自动重放。
            const restoreCommand = /^ssh(?:\.exe)?\s/i.test(cmd.trim()) ? cmd : undefined

            const sid = remote?.claudeSessionId?.toLowerCase()
            const managedMatch = reuse && remote && sid && workspacesRef.current.flatMap(ws => collectLeafPaneIds(ws.splits).flatMap(id => {
              const b = panesRef.current.get(id)?.remote
              return b?.host === remote.host && b.claudeSessionId?.toLowerCase() === sid ? [{ ws, id }] : []
            }))
            const matched = managedMatch && (managedMatch.find(({ ws }) => ws.name === name) ?? managedMatch[0])
            const existing = matched ? matched.ws : reuse && !sid ? workspacesRef.current.find(w => w.name === name) : undefined

            if (existing) {
              setActiveWorkspaceId(existing.id)
              revealMain()
              const targetPane = matched ? matched.id : remote ? collectLeafPaneIds(existing.splits).find(id=>{
                const b=panesRef.current.get(id)?.remote
                return b?.host===remote.host && b.session===remote.session
              }) ?? existing.activePaneId : existing.activePaneId
              const current = panesRef.current.get(targetPane)
              if (remote || current?.remote) {
                if (!remote || !current?.remote || current.remote.host!==remote.host ||
                    (!matched && (current.remote.session!==remote.session || current.remote.claudeSessionId)) ||
                    (remote.identity && remote.identity!==current.remote.identity)) {
                  reply({warning:'此工作区绑定不同的终端，未发送命令',delivered:false}); break
                }
                if ((remote.attachmentRoot!==undefined && current.remote.attachmentRoot!==remote.attachmentRoot) || (remote.root && current.remote.root !== remote.root)) {
                  const updated = { ...current.remote, root: remote.root || current.remote.root,
                    attachmentRoot: remote.attachmentRoot === undefined ? current.remote.attachmentRoot : remote.attachmentRoot }
                  if (current.ptyId!=null) await window.ttmux.remote.bindingRoot(current.ptyId,updated)
                  setPanes(prev => {
                    const p = prev.get(targetPane)
                    return p?.remote ? new Map(prev).set(p.id,{...p,remote:{...p.remote,
                      root:updated.root, attachmentRoot:updated.attachmentRoot}}) : prev
                  })
                }
                setWorkspaces(prev=>prev.map(w=>w.id===existing.id ? {...applyExternalWorkspaceMetadata(w,cwd,topic),activePaneId:targetPane} : w))
                focusRemoteFiles(n=>n+1)
                let status: RemoteStatus | undefined
                if (legacy && sid && params.ticket && !replacingRemote.has(targetPane)) {
                  replacingRemote.add(targetPane)
                  try {
                    const id = readyPtysRef.current.get(targetPane)
                    const previous = id == null ? current.remoteStatus : await window.ttmux.remote.status(id)
                    if (!previous || previous.phase === 'paused' || previous.phase === 'waiting') {
                      // 只有工作台的显式恢复选择能给保存的窗格换入一次性票据。
                      if (id != null) await window.ttmux.pty.kill(id)
                      readyPtysRef.current.delete(targetPane)
                      const nextAttempt = (current.remoteAttempt ?? 0) + 1
                      setPanes(prev => {
                        const p = prev.get(targetPane)
                        return p?.remote ? new Map(prev).set(p.id, { ...p, ptyId: null, deferredRestore: undefined, remoteAttempt: nextAttempt,
                          remote: { ...p.remote, session: remote.session },
                          remoteStatus: { phase: 'connecting' }, launchTicket: params.ticket }) : prev
                      })
                      status = await waitForRemoteStatus(targetPane, nextAttempt)
                    } else await retryRemotePane(targetPane)
                  } finally { replacingRemote.delete(targetPane) }
                } else if (!replacingRemote.has(targetPane)) await retryRemotePane(targetPane)
                status ??= legacy && sid ? await waitForRemoteStatus(targetPane) :
                  current.ptyId!=null ? await window.ttmux.remote.status(current.ptyId) : undefined
                if (legacy && sid && status?.phase !== 'connected') {
                  reply({ warning:status?.reason || '未能接回原 tmux',delivered:false }); break
                }
                if (legacy) remoteWorkspaceNames.set(name, existing.id)
                reply({workspaceId:`w-${existing.id}`,paneId:`p-${targetPane}`,created:false,attached:status?.phase==='connected',
                  ...(legacy ? {warning:'当前终端已连接远端或正在接回，请核验原连接', clientToken:status?.clientToken} : {})})
                break
              }
              const ptyId = readyPtysRef.current.get(targetPane) ?? current?.ptyId
              const metadata = applyExternalWorkspaceMetadata(existing, cwd, topic)
              const syncMetadata = () => {
                setWorkspaces(prev => prev.map(ws =>
                  ws.id === existing.id ? metadata : ws
                ))
                setPanes(prev => {
                  const pane = prev.get(targetPane)
                  return pane
                    ? new Map(prev).set(targetPane, { ...pane, cwd, restoreCommand })
                    : prev
                })
              }
              if (cmd && ptyId != null && await window.ttmux.pty.isRemoteLaunched(ptyId)) {
                // 已挂接的 SSH 不能接收第二条 shell 命令，否则命令会成为 Claude 提示词。
                if (current?.restoreCommand === cmd) {
                  syncMetadata()
                  reply({ workspaceId: `w-${existing.id}`, paneId: `p-${targetPane}`, created: false, attached: false, warning:'当前终端已连接远端，尚未核验 tmux' })
                } else {
                  reply({ workspaceId: `w-${existing.id}`, paneId: `p-${targetPane}`, created: false,
                    warning: '当前终端已连接远端，请先退出连接再切换任务' })
                }
                break
              }
              let delivered = true
              if (cmd) delivered = await runWhenPtyReady(targetPane, cmd)
              if (delivered) syncMetadata()
              reply({
                workspaceId: `w-${existing.id}`,
                paneId: `p-${targetPane}`,
                created: false,
                ...(cmd && !delivered ? { warning: 'pty not ready within timeout; command not sent' } : {}),
              })
              break
            }

            if (workspacesRef.current.length >= MAX_WORKSPACES) {
              reply({ error: { code: -32002, message: `workspace limit reached (${MAX_WORKSPACES})` } })
              break
            }

            const ws = createWorkspace(name)
            ws.cwd = cwd
            ws.topic = topic || undefined
            const pane: PaneInfo = {
              id: ws.activePaneId, ptyId: null, title: 'PowerShell',
              cwd, type: 'terminal', bufferKey: makeBufferKey(ws.uuid, 0), remote, launchTicket: legacy ? params.ticket : undefined, restoreCommand:remote ? undefined : restoreCommand,
            }
            setPanes(prev => new Map(prev).set(pane.id, pane))
            setWorkspaces(prev => [...prev, ws])
            setActiveWorkspaceId(ws.id)
            revealMain()

            let delivered = true
            let createdClientToken: string | undefined
            if (cmd && !remote) delivered = await runWhenPtyReady(ws.activePaneId, cmd)
            if (legacy && sid) {
              const status = await waitForRemoteStatus(pane.id)
              if (status.phase !== 'connected') {
                reply({ warning:status.reason || '未能接回原 tmux',delivered:false }); break
              }
              createdClientToken = status.clientToken
              remoteWorkspaceNames.set(name, ws.id)
            }
            reply({
              workspaceId: `w-${ws.id}`,
              paneId: `p-${ws.activePaneId}`,
              created: true,
              ...(createdClientToken ? { clientToken: createdClientToken } : {}),
              ...(cmd && !delivered ? { warning: 'pty not ready within timeout; command not sent' } : {}),
            })
            break
          }

          // ServerSync 请求新增：按名字切到已存在的工作区并置顶窗口
          case 'select_workspace': {
            const name = (params?.name || '').trim()
            if (!name) {
              reply({ error: { code: -32602, message: 'params.name is required' } })
              break
            }
            const ws = workspacesRef.current.find(w => w.id === remoteWorkspaceNames.get(name)) ??
              workspacesRef.current.find(w => w.name === name)
            if (!ws) {
              reply({ error: { code: -32003, message: `workspace not found: ${name}` } })
              break
            }
            selectWorkspace(ws.id)
            revealMain()
            reply({ workspaceId: `w-${ws.id}`, activated: true })
            break
          }

          case 'send_keys': {
            const keys: string = params?.keys ?? ''
            if (!keys) {
              reply({ error: { code: -32602, message: 'params.keys is required' } })
              break
            }
            // 支持可选定向：workspaceId / paneId 缺省时沿用"发到当前 active pane"
            let targetPaneId: number | null = null
            if (params?.paneId != null) {
              const n = parseInt(String(params.paneId).replace(/^p-/, ''), 10)
              if (!Number.isNaN(n)) targetPaneId = n
            } else if (params?.workspaceId != null) {
              const wid = parseInt(String(params.workspaceId).replace(/^w-/, ''), 10)
              const ws = workspacesRef.current.find(w => w.id === wid)
              if (!ws) {
                reply({ error: { code: -32003, message: `workspace not found: ${params.workspaceId}` } })
                break
              }
              targetPaneId = ws.activePaneId
            } else {
              const ws = workspacesRef.current.find(w => w.id === activeWorkspaceIdRef.current)
                || workspacesRef.current[0]
              targetPaneId = ws?.activePaneId ?? null
            }
            const info = targetPaneId != null ? panesRef.current.get(targetPaneId) : undefined
            // readyPtysRef 由 pty-ready 事件同步写入，比 panes 状态更及时
            const ptyId = (targetPaneId != null ? readyPtysRef.current.get(targetPaneId) : undefined)
              ?? info?.ptyId ?? null
            if (ptyId == null) {
              reply({ error: { code: -32004, message: 'target pane has no live pty' } })
              break
            }
            try { window.ttmux.pty.write(ptyId, keys) } catch {}
            reply({ ok: true, paneId: `p-${targetPaneId}` })
            break
          }

          case 'split': {
            if (activeWorkspaceIdRef.current == null) {
              reply({ error: { code: -32003, message: 'no active workspace' } })
              break
            }
            const dir = params?.direction === 'vertical' ? 'vertical' : 'horizontal'
            splitPane(dir)
            reply({ ok: true })
            break
          }

          case 'open_browser': {
            const url: string = params?.url || ''
            if (!url) {
              reply({ error: { code: -32602, message: 'params.url is required' } })
              break
            }
            const ws = workspacesRef.current.find(w => w.id === activeWorkspaceIdRef.current)
            if (!ws) {
              reply({ error: { code: -32003, message: 'no active workspace' } })
              break
            }
            reply(openBrowserPane(ws,url)?{ok:true}:{error:{code:-32602,message:'browser requires an available workspace and HTTP(S) URL'}})
            break
          }

          case 'capture': {
            // 返回目标 pane 的当前终端内容（用于外部读取输出）
            const wsId = activeWorkspaceIdRef.current
            const ws = workspacesRef.current.find(w => w.id === wsId)
            const paneId = params?.paneId != null
              ? parseInt(String(params.paneId).replace(/^p-/, ''), 10)
              : ws?.activePaneId
            const table = (window as any).__ttmuxBuffers as Map<number, () => string> | undefined
            if (paneId == null) {
              reply({ error: { code: -32003, message: 'no active workspace' } })
              break
            }
            const getter = table?.get(paneId)
            reply({ paneId: `p-${paneId}`, content: getter ? getter() : '' })
            break
          }

          default:
            reply({ error: { code: -32601, message: `Unknown action: ${action}` } })
        }
      } catch (e: any) {
        reply({ error: { code: -32000, message: e?.message || 'internal error' } })
      }
    })

    return () => { try { off?.() } catch {} }
  }, [splitPane, openBrowserPane, retryRemotePane])

  // ─── 监听应用菜单事件（来自主进程 File/Edit/View 菜单）───
  useEffect(() => {
    const menu: any = (window as any).ttmux?.menu
    if (!menu?.on) return
    const offs: Array<() => void> = []
    const onMenu = (channel: string, action: (...args: any[]) => void) =>
      menu.on(channel, (...args: any[]) => { if (!remoteSessionDialogOpen()) action(...args) })
    offs.push(onMenu('menu:new-workspace', () => addWorkspace()))
    offs.push(onMenu('menu:open-folder', (folder: string) => {
      if (activeWorkspaceId == null) {
        confirmNewWorkspace(folder.split(/[\\/]/).pop(), undefined, folder)
        setRightPaneType('files')
        void window.ttmux.recent?.add(folder)
        return
      }
      // 切换当前工作区 cwd + cd + 打开文件树
      const wsId = activeWorkspaceId
      setWorkspaces(prev => prev.map(ws => ws.id === wsId ? { ...ws, cwd: folder, name: folder.split(/[\\/]/).pop() || ws.name } : ws))
      setRightPaneType('files')
      const ws = workspaces.find(w => w.id === wsId)
      if (ws) {
        const pane = panes.get(ws.activePaneId)
        if (pane?.ptyId != null) {
          const isWindows = navigator.platform.toLowerCase().includes('win')
          const cdCmd = isWindows ? `cd /d "${folder}"\r` : `cd -- ${quotePath(folder)}\r`
          window.ttmux?.pty?.write(pane.ptyId, cdCmd)
        }
      }
      try { (window as any).ttmux?.recent?.add?.(folder) } catch {}
    }))
    // 最近目录只打开本地终端；远端 Claude 统一从受管入口启动。
    offs.push(onMenu('menu:open-recent', (folder: string) => {
      if (activeWorkspaceId == null) {
        confirmNewWorkspace(folder.split(/[\\/]/).pop(), undefined, folder, /claude/i.test(defaultAgent) ? undefined : `${defaultAgent} -c`)
        setRightPaneType('files')
        return
      }
      const wsId = activeWorkspaceId
      setWorkspaces(prev => prev.map(ws => ws.id === wsId ? { ...ws, cwd: folder, name: folder.split(/[\\/]/).pop() || ws.name } : ws))
      setRightPaneType('files')
      const ws = workspaces.find(w => w.id === wsId)
      if (ws) {
        window.dispatchEvent(new CustomEvent('ttmux:reset-pty', {
          detail: { paneId: ws.activePaneId, cwd: folder, initCmd: /claude/i.test(defaultAgent) ? undefined : `${defaultAgent} -c` }
        }))
      }
      try { (window as any).ttmux?.recent?.add?.(folder) } catch {}
    }))
    offs.push(onMenu('menu:split-horizontal', () => splitPane('horizontal')))
    offs.push(onMenu('menu:split-vertical', () => splitPane('vertical')))
    offs.push(onMenu('menu:settings', () => setSettingsOpen(true)))
    offs.push(onMenu('menu:command-palette', () => setPaletteOpen('dialog')))
    offs.push(onMenu('menu:toggle-sidebar', () => module==='ttmux'?setSidebarVisible(v=>!v):setSyncSidebar(v=>!v)))
    offs.push(onMenu('menu:toggle-files', () => toggleRightPane('files')))
    offs.push(onMenu('menu:toggle-diff', () => toggleRightPane('git')))
    offs.push(onMenu('menu:toggle-vault', () => toggleRightPane('vault')))
    return () => { offs.forEach(fn => { try { fn() } catch {} }) }
  }, [activeWorkspaceId, addWorkspace, confirmNewWorkspace, splitPane, workspaces, panes, defaultAgent, module])

  const currentPane=activeWorkspace && panes.get(activeWorkspace.activePaneId)
  const hostLabel=currentPane?.remote?.host || '本机'
  const phase=currentPane?.remoteStatus?.phase
  const localStart = currentPane?.localStart
  const localFileCwd = !currentPane?.remote && localStart && localStart.requestedCwd===currentPane?.cwd &&
    localStart.workspaceCwd===(activeWorkspace?.cwd || '') ? localStart.cwd : activeWorkspace?.cwd || currentPane?.cwd || ''
  const connectionLabel=currentPane?.remote ? (currentPane.deferredRestore?'待恢复':terminalReady(currentPane)?'SSH 已连接':phase==='paused' && currentPane.remoteStatus?.blockKind?'会话接入暂停':phase==='paused'||phase==='waiting'?'SSH 已断开':'SSH 连接中') :
    currentPane?.ptyId!=null?'本地终端已就绪':currentPane?.localStartError?'本地终端未就绪，点击本机重试':'正在打开终端'
  const syncSelection=settingsOpen?loadSyncSettings():undefined
  const usageHost=(module==='ServerSync'?syncSelection?.host:currentPane?.remote?.host) || syncSelection?.host || ''
  const usageSession=module==='ServerSync'?syncSelection?.selected[usageHost]:currentPane?.remote?.claudeSessionId
  if (!sessionLoaded) return <div className="h-full bg-term-bg" />
  const openTool = (type: RightPaneType) => { setFocusMode(false); setRightPaneType(type) }
  const workspaceTools = paletteOpen && (
    <CommandPalette
      mode={paletteOpen} onClose={() => setPaletteOpen(false)}
      actions={[
        { id:'browse', group: 'development',label:'浏览器窗格',shortcut:'',run:()=>{if(activeWorkspace)openBrowserPane(activeWorkspace)} },
        { id:'preview', group: 'files',label:'文件预览',shortcut:'',run:()=>openTool('preview') },
        { id:'connect', group: 'sessions',label:'选择远端会话',shortcut:'',run:()=>setModule('ServerSync') },
        { id: 'new-ws', group: 'sessions', label: '新建会话', shortcut: 'Ctrl+Shift+T', run: addWorkspace },
        { id: 'split-h', group: 'sessions', label: '左右分屏', shortcut: 'Ctrl+Shift+D', run: () => splitPane('horizontal') },
        { id: 'split-v', group: 'sessions', label: '上下分屏', shortcut: 'Ctrl+Shift+E', run: () => splitPane('vertical') },
        { id: 'files', group: 'files', label: '文件', shortcut: 'Ctrl+Shift+F', run: () => openTool('files') },
        { id: 'git', group: 'development', label: 'Git 变更', shortcut: 'Ctrl+Shift+G', run: () => openTool('git') },
        { id: 'kanban', group: 'development', label: '项目看板', shortcut: 'Ctrl+Shift+K', run: () => openTool('kanban') },
        { id: 'usage', group: 'development', label: '用量与上下文', shortcut: 'Ctrl+Shift+U', run: () => openTool('usage') },
        { id: 'memory', group: 'memory', label: '项目记忆', shortcut: 'Ctrl+Shift+M', run: () => openTool('memory') },
        { id: 'prompts', group: 'development', label: '提示词库', shortcut: 'Ctrl+Shift+L', run: () => openTool('prompts') },
        { id: 'vault', group: 'sessions', label: '历史会话', shortcut: 'Ctrl+Shift+V', run: () => openTool('vault') },
        { id: 'notif', group: 'sessions', label: '通知', shortcut: 'Ctrl+Shift+I', run: () => setNotifPanelOpen(v => !v) },
        { id: 'settings', group: 'development', label: '设置与更新', shortcut: 'Ctrl+,', run: () => setSettingsOpen(true) },
      ]}
    />
  )

  const dark=currentTheme==='dark'
  const products=<ProductTabs product={module} onProduct={setModule}/>
  const themes=<ThemeButtons dark={dark} onDark={value=>handleSetTheme(value?'dark':'light')}/>

  return (
    <ThemeContext.Provider value={{ theme: currentTheme, setTheme: handleSetTheme }}>
    <div className="h-full flex flex-col bg-term-bg text-text-primary">
      <TitleBar onConnect={()=>{setModule('ServerSync');setSyncDestination({target:'diagnostics'})}}/>
      <div ref={attachSyncSurface} style={{display:module==='ServerSync'?'flex':'none',flex:1,minHeight:0}}/>
      {createPortal(<SyncWorkbench toolbarSlot={module==='ttmux' && !settingsOpen && paletteOpen!=='panel' ? syncToolbarSlot : null}
        toolbarSession={currentPane?.remote?.claudeSessionId ? {host:currentPane.remote.host,session:currentPane.remote.claudeSessionId,title:activeWorkspace?.name} : undefined}
        products={products} themes={themes} onSettings={()=>setSettingsOpen(true)}
        sidebarRail={settingsDetail ? null : <WorkbenchSidebarRail products={products} themes={themes} dark={dark} onExpand={()=>setSyncSidebar(true)}/>}
        visible={module==='ServerSync'||!!settingsDetail} saved={syncSettings} save={setSyncSettings} sidebarOpen={!settingsDetail && syncSidebar}
        onSidebar={()=>setSyncSidebar(v=>!v)} navigation={syncDestination} onResume={()=>{if(!settingsDetail)setModule('ttmux')}}
        onResumeFailure={()=>{if(!settingsDetail)setModule('ServerSync')}}/>,syncSurface)}
      <div className="terminal-shell flex-1 flex overflow-hidden" style={{display:module==='ttmux'?'flex':'none'}}>
        {sidebarVisible && !focusMode ? (
          <Sidebar products={products} themes={themes} onCollapse={()=>setSidebarVisible(false)}
            panes={panes}
            workspaces={workspaces}
            activeId={activeWorkspaceId}
            onReconnect={(wsId, paneId) => {
              const pane = panes.get(paneId)
              if (!pane?.remote) return
              setActiveWorkspaceId(wsId)
              setWorkspaces(prev => prev.map(ws => ws.id === wsId ? { ...ws, activePaneId: paneId, unread: false } : ws))
              if (!pane.deferredRestore && pane.remoteStatus?.phase === 'connected') {
                if (pane.ptyId != null) void window.ttmux?.remote?.detachPeers?.(pane.ptyId)
                window.dispatchEvent(new CustomEvent('ttmux:refresh-pane', { detail: { paneId } }))
                return
              }
              const id = readyPtysRef.current.get(paneId)
              void recoverFromSidebar(pane, workspaces.find(ws => ws.id === wsId)).catch(() => {
                setPanes(prev => {
                  const p = prev.get(paneId)
                  if (!p?.remote || p.ptyId !== id || p.remoteStatus?.phase === 'connected') return prev
                  return new Map(prev).set(paneId, { ...p, remoteStatus: { phase: 'paused', reason: '无法请求重连，请重试' } })
                })
              })
            }}
            onSelect={selectWorkspace}
            onClose={closeWorkspace}
            onRename={(id, name) => {
              setWorkspaces(prev => prev.map(ws => ws.id === id ? { ...ws, name } : ws))
            }}
            onChangeCwd={(id, cwd) => {
              setWorkspaces(prev => prev.map(ws => ws.id === id ? { ...ws, cwd } : ws))
              // 自动打开文件树
              setRightPaneType('files')
              // 加入 Recent
              try { (window as any).ttmux?.recent?.add?.(cwd) } catch {}
              // 通过 PTY 写入 cd 命令切换目录（兼容 cmd / PowerShell / bash）
              const ws = workspaces.find(w => w.id === id)
              if (ws) {
                const pane = panes.get(ws.activePaneId)
                if (!pane?.remote && pane?.ptyId !== null && pane?.ptyId !== undefined) {
                  // cmd 需要 /d 才能跨盘；PowerShell 和 bash 都接受 cd /d (PowerShell 会忽略 /d 但能 cd)
                  // 最稳健做法：先用反引号包裹 /d，PowerShell 会当成参数；或者分两步
                  // 直接用 `cd /d "path"` 在 cmd 中工作；PowerShell 中等价于 Set-Location 也支持
                  // 为兼容 PowerShell，用 Push-Location 或先切盘符
                  // 简单稳妥：发送 `Set-Location -LiteralPath "..."` 太长。改用最通用的方案：
                  // cmd:  cd /d "D:\path"
                  // pwsh: cd "D:\path"  (能切盘符)
                  // 检测当前 shell 不易，直接用 cmd 的 /d 写法（pwsh 中 /d 会报警告但仍 cd 成功）
                  const isWindows = navigator.platform.toLowerCase().includes('win')
                  const cdCmd = isWindows
                    ? `cd /d "${cwd}"\r`
                    : `cd -- ${quotePath(cwd)}\r`
                  window.ttmux?.pty?.write(pane.ptyId, cdCmd)
                }
              }
            }}
            onSettings={() => setSettingsOpen(true)}
            onFiles={()=>toggleRightPane('files')} onMemory={()=>toggleRightPane('memory')} toolsOpen={paletteOpen==='panel'} onTools={()=>setPaletteOpen(mode=>mode==='panel'?false:'panel')}
            remoteHost={remoteHost} remoteHosts={remoteHosts} remoteHostsError={remoteHostsError}
            onRefreshRemoteHosts={refreshRemoteHosts} onRemoteHostChange={selectRemoteHost}
            loadRemoteSessions={loadRemoteSessions} onRestoreRemote={restoreRemoteSession}
            onNewRemote={createRemote} onLocal={()=>confirmNewWorkspace('本地终端')} onBall={()=>{setSettingsSection('悬浮球');setSettingsOpen(true)}} ballVisible={ballVisible} onToggleBall={handleToggleBall}
            notifications={notifications}
            workspaceActivity={workspaceActivity}
          />
        ) : <WorkbenchSidebarRail products={products} themes={themes} dark={dark} onExpand={()=>{setFocusMode(false);setSidebarVisible(true)}}/>}

        <main className="terminal-main">
          <header className="terminal-command" hidden={paletteOpen==='panel'}><div className="terminal-crumb"><Icon name="term"/><span>{hostLabel}</span><i>/</i><b>{activeWorkspace && workspaceLabel(activeWorkspace,currentPane?.remote?.root)}</b></div><span id="chat-toolbar-slot"/><div className="terminal-actions">
            {/Mac/.test(navigator.platform) && <span className="directory-sync-slot" ref={setSyncToolbarSlot}/>}
            <button aria-label="文件" title="文件" aria-pressed={rightPaneType==='files'&&!focusMode} onClick={()=>{setFocusMode(false);toggleRightPane('files')}}><Icon name="folder"/><span>文件</span></button>
            <button aria-label="项目交接" title="项目交接" aria-pressed={rightPaneType==='memory'&&!focusMode} onClick={()=>{setFocusMode(false);toggleRightPane('memory')}}><Icon name="book"/><span>项目交接</span></button>
            <button aria-label={focusMode?'退出专注':'专注'} title={focusMode?'退出专注':'专注'} aria-pressed={focusMode} onClick={()=>setFocusMode(v=>!v)}><Icon name="focus"/><span>{focusMode?'退出专注':'专注'}</span></button>
          </div></header>
          <div className="terminal-body">
        {paletteOpen === 'panel' && workspaceTools}
        {activeWorkspace && <RightPanel
          key={activeWorkspace.activePaneId + ':' + (directory?.key || '')}
          pane={panes.get(activeWorkspace.activePaneId)}
          directory={directory}
          filesFocus={filesFocus}
          localRoot={savedLocal}
          workspaceOpen={workspaceOpen}
          onClearWorkspaceOpen={() => setWorkspaceOpen(null)}
          visible={rightPaneType !== null && !focusMode}
          type={rightPaneType}
          cwd={activeWorkspace.cwd || ''}
          fileCwd={localFileCwd}
          selectedFile={selectedFile}
          activePaneId={activeWorkspace.activePaneId}
          onSelectFile={handleFileSelect}
          filePreviewError={filePreviewError}
          onChangeType={setRightPaneType}
          onClearSelectedFile={() => setSelectedFile('')}
          onFileInsert={(path) => {
            // 双击插入 → 取消单击触发的预览切换
            ++fileSelectionSeq.current
            if (fileSelectTimerRef.current) {
              clearTimeout(fileSelectTimerRef.current)
              fileSelectTimerRef.current = null
            }
            const pane = panes.get(activeWorkspace.activePaneId)
            if (pane?.ptyId !== null && pane?.ptyId !== undefined) {
              const cwd = (pane.remote ? activeWorkspace.cwd || '' : localStart?.cwd || '').replace(/[\\/]+$/, '')
              let displayPath = path
              if (cwd && path.toLowerCase().startsWith(cwd.toLowerCase()) && /^[\\/]/.test(path.slice(cwd.length))) {
                displayPath = path.slice(cwd.length).replace(/^[\\/]/, '')
              }
              const text = displayPath.includes(' ') ? `"${displayPath}"` : displayPath
              window.ttmux?.pty?.write(pane.ptyId, text)
            }
          }}
          onResumeSession={handleResumeSession}
          onPromptInject={(text) => {
            // 注入 prompt 到当前活跃终端，支持模板变量替换
            const pane = panes.get(activeWorkspace.activePaneId)
            if (pane?.ptyId != null) {
              const resolved = text
                .replace(/\{\{cwd\}\}/g, activeWorkspace.cwd || '')
                .replace(/\{\{file\}\}/g, selectedFile || '')
              window.ttmux?.pty?.write(pane.ptyId, resolved)
            }
          }}
        />}

        <div className="flex-1 h-full overflow-hidden relative">
          <ProjectFilesVisible.Provider value={module==='ttmux' && !focusMode && paletteOpen!=='panel' &&
            (rightPaneType==='files' || rightPaneType==='preview')}>
          {workspaces.map(ws => {
            const isActive = ws.id === activeWorkspaceId
            const isReady = isActive || initializedWsIds.has(ws.id)
            return (
            <div
              key={ws.id}
              className="absolute inset-0 overflow-hidden"
              style={{ display: isReady ? 'flex' : 'none', zIndex: isActive ? 10 : 0, pointerEvents: isActive ? 'auto' : 'none' }}
            >
              {isReady && <WorkspaceBrowser
                ref={handle=>{if(handle)workspaceBrowsers.current.set(ws.id,handle);else workspaceBrowsers.current.delete(ws.id)}}
                visible={isActive && module==='ttmux'}
                sessionHeading={workspaceLabel(ws,panes.get(ws.activePaneId)?.remote?.root)}
                node={ws.splits}
                panes={panes}
                activePaneId={ws.activePaneId}
                onFocus={(paneId) => {
                  activateDeferredPane(paneId)
                  if (ws.activePaneId === paneId) return
                  setWorkspaces(prev => prev.map(w =>
                    w.id === ws.id ? { ...w, activePaneId: paneId } : w
                  ))
                }}
                onNotification={addNotification}
                onSplitPane={(paneId, dir) => {
                  if (ws.id === activeWorkspaceId) splitPaneFrom(paneId, dir)
                }}
                onRatioChange={(path, ratio) => updateSplitRatio(ws.id, path, ratio)}
                unreadPanes={unreadPanes}
                onClosePane={(paneId) => {
                  if (ws.id === activeWorkspaceId) closePaneById(paneId)
                }}
                onConvertToTerminal={(paneId) => {
                  if (ws.id === activeWorkspaceId) convertToTerminal(paneId)
                }}
                isSinglePane={countLeaves(ws.splits) <= 1}
              />}
            </div>
            )
          })}
          </ProjectFilesVisible.Provider>
        </div>

          </div><footer className="terminal-status" hidden={paletteOpen==='panel'}><div className="terminal-status-inner">
            <span className="status-connection" title={[currentPane?.localStartError || connectionLabel, hostLabel, currentPane?.remoteStatus?.reason].filter(Boolean).join(' · ')}><i data-ready={terminalReady(currentPane)}/><span>{[connectionLabel, hostLabel, currentPane?.remoteStatus?.reason].filter(Boolean).join(' · ')}</span></span>
            <div id="status-quota-slot"/>
            {!currentPane?.remote && activeWorkspace?.gitBranch && <span className="status-branch"><Icon name="branch"/>{activeWorkspace.gitBranch}</span>}
          </div></footer>
        </main>
        {notifPanelOpen && (
          <NotificationPanel
            notifications={notifications}
            onClose={() => setNotifPanelOpen(false)}
            onRead={readNotification}
          />
        )}
      </div>

      {/* Claude 用量状态栏 */}
      {module==='ttmux' && !focusMode && rightPaneType==='usage' && activeWorkspace && <ClaudeUsageBar
        paneId={activeWorkspace.activePaneId}
        ptyId={panes.get(activeWorkspace.activePaneId)?.ptyId ?? null}
        cwd={panes.get(activeWorkspace.activePaneId)?.cwd || activeWorkspace.cwd || ''}
      />}

      {paletteOpen === 'dialog' && workspaceTools}

      {/* 设置面板 */}
      {settingsOpen && <SettingsPanel usageHost={usageHost} remoteHost={remoteHost} usageSession={usageSession} section={settingsSection}
        remoteQuota={currentPane?.remote?.claudeSessionId && currentPane.remote.host===quotaHost && terminalReady(currentPane)
          ?{host:quotaHost,pty:currentPane.ptyId,connection:currentPane.remoteStatus?.clientToken,connected:true}
          :{host:quotaHost,pty:null,connected:!!quotaHost}}
        syncSurface={syncSurface} detailTitle={settingsDetail}
        onNavigate={setSyncDestination} onClose={() => {setSettingsOpen(false);setSettingsSection('');if(settingsDetail)setSyncDestination(undefined)}} />}

      {/* 新建 Workspace 命名弹窗 */}
      {newWorkspaceDialog && (
        <NewWorkspaceDialog
          remoteOnly={newWorkspaceDialog === 'remote'}
          defaultName={`会话 ${workspaces.length + 1}`}
          currentHost={currentPane?.remote?.host}
          onConfirm={(name, remote, freshLaunch, pair) => { openCreatedWorkspace(name, remote, freshLaunch, pair); setNewWorkspaceDialog(null) }}
          onCancel={() => setNewWorkspaceDialog(null)}
        />
      )}

      {/* Workspace 快捷切换面板 */}
      {showWsSwitcher && (
        <WorkspaceSwitcher
          workspaces={workspaces}
          activeId={activeWorkspaceId}
          onSelect={(id) => { selectWorkspace(id); setShowWsSwitcher(false) }}
          onClose={() => setShowWsSwitcher(false)}
        />
      )}
    </div>
    </ThemeContext.Provider>
  )
}

function buildResumeCommand(agent: string, sessionId: string): string {
  // Claude 使用 --resume 选项；当前 Codex CLI 使用 resume 子命令。
  return agent.toLowerCase().includes('codex')
    ? `${agent} resume ${sessionId}`
    : `${agent} --resume ${sessionId}`
}

function createLocalWorkspace(): { workspace: Workspace; pane: PaneInfo } {
  const workspace = createWorkspace('本地终端')
  return { workspace, pane: { id:workspace.activePaneId, ptyId:null, title:'PowerShell', cwd:'', type:'terminal',
    bufferKey:makeBufferKey(workspace.uuid,0) } }
}

function createWorkspace(name: string, uuid?: string): Workspace {
  const id = nextWorkspaceId++
  const paneId = nextPaneId++
  return { id, uuid: uuid || crypto.randomUUID(), name, splits: { type: 'leaf', paneId }, activePaneId: paneId, unread: false }
}

/**
 * 工作区数量上限。
 * 每个工作区至少一个 PTY（node-pty 各占一个 conhost 进程），无节制创建会拖垮机器。
 * 外部 Socket API 可被脚本高频调用，必须有这道闸。
 */
const MAX_WORKSPACES = 32

/**
 * V6-2：生成滚动缓冲的持久化键。
 * uuid 里的连字符是合法字符，但主进程只放行 [A-Za-z0-9_.-]，
 * 这里仍做一次清洗，避免异常 uuid 导致写盘被拒。
 */
function makeBufferKey(uuid: string, index: number): string {
  const safe = (uuid || 'ws').replace(/[^A-Za-z0-9_.-]/g, '')
  return `${safe}-${index}`
}

/**
 * T4：按路径更新指定 split 节点的 ratio。
 * path 由 SplitContainer 递归拼接：'' = 根，'f' = first 子树，'s' = second 子树。
 * 用路径而非节点 id，是为了不改动 SplitNode 类型与 session.json 持久化格式
 * （旧版本存的 layout 可以直接继续读）。
 */
function setRatioAtPath(node: SplitNode, path: string, ratio: number): SplitNode {
  if (node.type !== 'split') return node
  if (path === '') return { ...node, ratio }
  const head = path[0]
  const rest = path.slice(1)
  if (head === 'f') return { ...node, first: setRatioAtPath(node.first, rest, ratio) }
  if (head === 's') return { ...node, second: setRatioAtPath(node.second, rest, ratio) }
  return node
}

function splitNodeAt(node: SplitNode, targetPaneId: number, direction: 'horizontal' | 'vertical', newPaneId: number): SplitNode {
  let found = false
  function walk(n: SplitNode): SplitNode {
    if (found) return n
    if (n.type === 'leaf') {
      if (n.paneId === targetPaneId) {
        found = true
        return {
          type: 'split', direction, ratio: 0.5,
          first: { type: 'leaf', paneId: targetPaneId },
          second: { type: 'leaf', paneId: newPaneId },
        }
      }
      return n
    }
    const first = walk(n.first)
    const second = walk(n.second)
    if (first === n.first && second === n.second) return n
    return { ...n, first, second }
  }
  return walk(node)
}

// 从布局树中移除指定 leaf；如果是根 leaf 则返回 null（不允许）
function removeLeaf(node: SplitNode, paneId: number): SplitNode | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? null : node
  }
  const first = removeLeaf(node.first, paneId)
  const second = removeLeaf(node.second, paneId)
  // 一个子树被删 → 用另一个子树替代当前 split
  if (first === null && second !== null) return second
  if (second === null && first !== null) return first
  if (first === null && second === null) return null
  return { ...node, first: first!, second: second! }
}

function findFirstLeaf(node: SplitNode): number | null {
  if (node.type === 'leaf') return node.paneId
  return findFirstLeaf(node.first) ?? findFirstLeaf(node.second)
}

function countLeaves(node: SplitNode): number {
  if (node.type === 'leaf') return 1
  return countLeaves(node.first) + countLeaves(node.second)
}
