import { readLocalQuota } from './quotas'
import type { LocalQuotaMode, LocalQuotaProvider } from '../shared/remoteQuota'
import { showToast, showAppNotice, closeAppNotice } from './notify'
import { openNotificationQueue } from './notificationQueue'
import type { BallEvent, NewNotification, NotificationPane } from '../shared/notification'
// 悬浮球主进程模块 — 创建/管理悬浮球窗口
import { app, BrowserWindow, ipcMain, screen, Menu } from 'electron'
import { join } from 'path'
import { createServer, Server, Socket } from 'net'
import { loadConfig, saveConfig } from './config'
import { freeBallLayout } from '../shared/ballLayout'

const APPROVAL_PIPE = '\\\\.\\pipe\\ttmux-approval'

let userHiddenBall = false
let floatingBallWin: BrowserWindow | null = null
let approvalServer: Server | null = null
// B3：位置落盘 debounce 计时器 + 强制 flush 钩子（供 destroy 时调用）
let posSaveTimer: NodeJS.Timeout | null = null
let flushBallPosition: (() => void) | null = null
let applyClickThrough: ((on: boolean) => void) | undefined
let restoreFreeBall: (() => void) | undefined
// 待处理审批队列：{ id, tool, toolInput, timestamp, socket?, remoteKey?, ptyId?, onRespond?, paneId?, wsName? }
const pendingApprovals: Array<{
  id: number
  tool: string
  toolInput: any
  hookEvent?: string
  timestamp: number
  socket: Socket | null
  paneId?: number
  ptyId?: number
  wsName?: string
  remoteKey?: string
  onRespond?: (action: 'allow' | 'always_allow' | 'deny' | 'fallback', reason?: string) => Promise<void>
}> = []
let nextApprovalId = Date.now()

// 主窗保留通知历史，悬浮球只用未读条目计算角标。
let notificationQueue: ReturnType<typeof openNotificationQueue> | undefined
let notificationPanes = new Map<number, NotificationPane>()
let noticeHost: (() => BrowserWindow | null) | undefined
function queue() {
  return notificationQueue ??= openNotificationQueue(join(app.getPath('userData'), 'notification-queue.json'))
}

export function getNotifications(): BallEvent[] {
  return queue().list()
}

export function setNotificationPanes(panes: NotificationPane[]) {
  notificationPanes = new Map(panes.map(pane => [pane.paneId, pane]))
}

function markNotificationRead(id: number) {
  if (queue().markRead(id)) broadcastBallEvents()
  closeAppNotice(id)
}

export function pushBallEvent(evt: NewNotification): number {
  const scope = notificationPanes.get(evt.paneId)
  const { event, added } = queue().add({ target: scope?.target, project: scope?.project, ...evt })
  if (!added) return event.id
  broadcastBallEvents()
  const settings = readBallSettings()
  const cfg = loadConfig()
  if (settings.dndActiveNow || !cfg.enableNotifications) return event.id
  const openMain = () => {
    const main = noticeHost?.()
    if (!main || main.isDestroyed()) return
    markNotificationRead(event.id)
    if (main.isMinimized()) main.restore()
    main.show()
    main.focus()
    main.webContents.send('notify:open', event)
  }
  const open = () => {
    if (!floatingBallWin?.isVisible()) { openMain(); return }
    floatingBallWin.focus()
    floatingBallWin.webContents.send('ball:detail', event)
  }
  const main = noticeHost?.()
  if (main?.isVisible() && !main.isMinimized()) showAppNotice(main, { event, dark: settings.dark }, open)
  if (!main?.isVisible() || main.isMinimized() || (!main.isFocused() && !floatingBallWin?.isFocused())) {
    showToast(event.title, event.detail || '', event.approvalId ? open : openMain, !cfg.notificationSound)
  }
  return event.id
}

function broadcastBallEvents(): void {
  const rows = getNotifications()
  const main = noticeHost?.()
  if (main && !main.isDestroyed()) main.webContents.send('notify:changed', rows)
  if (floatingBallWin && !floatingBallWin.isDestroyed()) {
    floatingBallWin.webContents.send('ball:events', rows.filter(event => !event.read))
  }
}

function broadcastBallVisibility(visible: boolean): void {
  const main = noticeHost?.()
  if (main && !main.isDestroyed()) {
    try { main.webContents.send('floatingBall:visibility', visible) } catch {}
  }
}

function applyBallVisibility(visible: boolean, persist: boolean): void {
  if (persist) {
    saveConfig({ ballVisible: visible })
    visible = loadConfig().ballVisible !== false
  }
  const changed = userHiddenBall === visible
  userHiddenBall = !visible
  if (floatingBallWin && !floatingBallWin.isDestroyed()) {
    try {
      if (visible) {
        if (changed) restoreFreeBall?.()
        if (!floatingBallWin.isVisible()) floatingBallWin.showInactive()
        floatingBallWin.setAlwaysOnTop(true)
        floatingBallWin.webContents.send('ball:settings', readBallSettings())
      } else if (floatingBallWin.isVisible()) {
        floatingBallWin.hide()
      }
    } catch {}
  }
  if (changed || persist) broadcastBallVisibility(visible)
}

export function setFloatingBallVisible(visible: boolean): boolean {
  applyBallVisibility(visible, true)
  return !userHiddenBall
}

export function isFloatingBallVisible(): boolean {
  return !userHiddenBall
}

/** 隐藏悬浮球（用户主动行为）。持久化 ballVisible=false，期间提示性事件不再自动弹回。 */
export function hideFloatingBall(): void {
  applyBallVisibility(false, true)
}

/** 显示悬浮球（用户主动行为），持久化 ballVisible=true。showInactive 不抢当前焦点。 */
export function showFloatingBall(): void {
  applyBallVisibility(true, true)
}

export function createFloatingBall(getMainWindow: () => BrowserWindow | null, isQuitting = () => false) {
  if (floatingBallWin) return floatingBallWin

  noticeHost = getMainWindow
  // 读取保存的位置与显示开关
  const cfg = loadConfig()
  const visible = cfg.ballVisible !== false
  userHiddenBall = !visible
  const display = screen.getPrimaryDisplay()
  let ballPx = readBallSettings().size
  const isMac = process.platform === 'darwin'
  const defaultX = isMac ? display.workArea.x + display.workArea.width - ballPx - 16 : display.bounds.x + display.bounds.width - 80
  const savedPos = cfg.floatingBallPosition || { x: defaultX, y: display.bounds.y + display.bounds.height - 200 }
  let anchor = { ...savedPos }
  const reservePanel = isMac || process.platform === 'win32'
  const workArea = () => screen.getDisplayMatching({ ...anchor, width: ballPx, height: ballPx }).workArea
  let freeBounds = freeBallLayout(anchor, ballPx, workArea(), null, reservePanel).bounds

  floatingBallWin = new BrowserWindow({
    ...freeBounds,
    show: visible,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    acceptFirstMouse: isMac,
    webPreferences: {
      preload: join(__dirname, '../preload/floatingBall.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  })

  // 加载悬浮球页面
  if (process.env.ELECTRON_RENDERER_URL) {
    floatingBallWin.loadURL(`${process.env.ELECTRON_RENDERER_URL}/floatingBall.html`)
  } else {
    floatingBallWin.loadFile(join(__dirname, '../renderer/floatingBall.html'))
  }

  // 拖拽结束后保存位置 + 发送移动事件到 renderer（驱动液面晃动）
  // B3：Windows 拖动中 'moved' 会高频连发，原实现每次都同步 loadConfig+saveConfig，
  // 造成主进程同步 I/O 抖动。改为：移动事件照常实时下发（动画需要），
  // 但落盘 debounce 400ms，并在窗口关闭/退出时强制 flush。
  let lastX = savedPos.x, lastY = savedPos.y
  let pendingPos: { x: number; y: number } | null = null

  const flushPosition = () => {
    if (posSaveTimer) { clearTimeout(posSaveTimer); posSaveTimer = null }
    if (!pendingPos) return
    try {
      const cfg = loadConfig()
      cfg.floatingBallPosition = pendingPos
      saveConfig(cfg)
    } catch (e) {
      console.warn('[FloatingBall] failed to persist position:', e)
    }
    pendingPos = null
  }
  flushBallPosition = flushPosition

  type Edge = 'left' | 'right' | 'top' | 'bottom'
  let dock: { edge: Edge; area: Electron.Rectangle; center: number } | null = null
  let dockOpen = false
  let panel: { w: number; h: number } | null = null
  let drag: { x: number; y: number; left: number; top: number; moved: boolean } | null = null
  const win = floatingBallWin
  if (isMac) {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    win.on('close', event => {
      if (isQuitting()) return
      event.preventDefault()
      hideFloatingBall()
    })
    restoreFreeBall = () => {
      const wasDocked = !!dock
      if (wasDocked) {
        dock = null
        dockOpen = false
        win.webContents.send('ball:dock', null, false)
      }
      layoutFree(wasDocked)
    }
  }
  const fit = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(n, max)))
  let freeShape = ''
  let hitRects: Electron.Rectangle[] = []
  let clickThrough = !!cfg.ballClickThrough
  let ignored: boolean | undefined

  function updateMousePolicy(local?: Electron.Point) {
    let ignore = clickThrough
    if (isMac && !ignore && !dock && !drag) {
      if (!local) {
        const cursor = screen.getCursorScreenPoint()
        local = { x: cursor.x - freeBounds.x, y: cursor.y - freeBounds.y }
      }
      const { x, y } = local
      ignore = !hitRects.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height)
    }
    if (ignored === ignore) return
    win.setIgnoreMouseEvents(ignore, { forward: true })
    ignored = ignore
  }
  applyClickThrough = on => { clickThrough = on; updateMousePolicy() }
  if (isMac) win.webContents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseMove') updateMousePolicy(mouse)
    else if (mouse.type === 'mouseLeave') updateMousePolicy()
  })

  function shapeDock(open: boolean) {
    if (!dock) return
    freeShape = ''
    dockOpen = open
    const { edge, area, center } = dock
    const vertical = edge === 'left' || edge === 'right'
    const length = Math.round(ballPx * .7 + 48)
    const thickness = open ? 24 : 4
    const width = Math.min(area.width, vertical ? Math.max(40, panel ? panel.w + 28 : 0) : Math.max(length, panel?.w || 0))
    const height = Math.min(area.height, vertical ? Math.max(length, panel?.h || 0) : Math.max(40, panel ? panel.h + 28 : 0))
    const x = vertical ? (edge === 'left' ? area.x : area.x + area.width - width) : fit(center - width/2, area.x, area.x + area.width - width)
    const y = !vertical ? (edge === 'top' ? area.y : area.y + area.height - height) : fit(center - height/2, area.y, area.y + area.height - height)
    win.setBounds({ x, y, width, height })
    const bounds = win.getBounds()
    const along = vertical ? fit(center - y - length/2, 0, bounds.height - length) : fit(center - x - length/2, 0, bounds.width - length)
    if (process.platform === 'win32') win.setShape(panel ? [] : [{
      x: vertical ? (edge === 'right' ? bounds.width - thickness : 0) : along,
      y: !vertical ? (edge === 'bottom' ? bounds.height - thickness : 0) : along,
      width: vertical ? thickness : length, height: vertical ? length : thickness,
    }])
    updateMousePolicy()
    win.webContents.send('ball:layout', { along })
    win.webContents.send('ball:dock', edge, open)
  }

  function layoutFree(fromDock = false) {
    const { bounds, ball, region, panelLeft } = freeBallLayout(anchor, ballPx, workArea(), panel, reservePanel)
    anchor = { x: bounds.x + ball.x, y: bounds.y + ball.y }
    if (fromDock || bounds.x !== freeBounds.x || bounds.y !== freeBounds.y ||
        bounds.width !== freeBounds.width || bounds.height !== freeBounds.height) {
      freeBounds = bounds
      win.setBounds(bounds)
    }
    if (reservePanel) {
      // 包含球和卡片之间的间隔，允许鼠标移入卡片；其余透明区域仍可操作桌面。
      const card = { ...region, x: region.x - (panelLeft ? 0 : 8), width: region.width + 8 }
      hitRects = panel && region.width > 0 ? [ball, card] : [ball]
      if (isMac) updateMousePolicy()
      else {
        const key = JSON.stringify(hitRects)
        if (key !== freeShape) {
          win.setShape(hitRects)
          freeShape = key
        }
      }
    }
    win.webContents.send('ball:layout', { x: ball.x, y: ball.y, size: ballPx, region, macFree: isMac, panelLeft })
  }

  function snap(cursor?: Electron.Point) {
    if (dock || (drag && !cursor) || panel) return
    const b = { ...anchor, width: ballPx, height: ballPx }
    const area = screen.getDisplayMatching(b).workArea
    const edges: [Edge, number][] = [['left', b.x-area.x], ['right', area.x+area.width-b.x-b.width],
      ['top', b.y-area.y], ['bottom', area.y+area.height-b.y-b.height]]
    const [edge, distance] = edges.sort((a,b) => a[1]-b[1])[0]
    if (distance <= 12) {
      dock = { edge, area, center: edge === 'left' || edge === 'right' ? b.y+b.height/2 : b.x+b.width/2 }
      if (cursor && drag) {
        drag.x = cursor.x; drag.y = cursor.y
      }
      shapeDock(!!cursor)
    }
  }
  // 在页面首次绘制前裁出球体，以免预留空间遮挡其他窗口。
  layoutFree()
  // macOS 恢复旧坐标时先显示完整球体，用户拖动到边缘时才收起。
  let snapOnFirstLayout = !isMac
  win.on('move', () => {
    if (dock || drag) return
    const actual = win.getBounds()
    const dx = actual.x - freeBounds.x, dy = actual.y - freeBounds.y
    // 忽略程序布局以及显示缩放取整；由系统移动窗口时，球随窗口移动。
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) return
    anchor = { x: anchor.x + dx, y: anchor.y + dy }
    freeBounds = actual
    layoutFree()
    if (!isMac) snap()
  })
  ipcMain.on('ball:drag', (e, action, point?: Electron.Point) => {
    if (e.sender !== win.webContents) return
    // 坐标取按下或移动事件发生的时刻，避免渲染或 IPC 拥堵时丢掉起点。
    const cursor = point && Number.isFinite(point.x) && Number.isFinite(point.y) ?
      {x:Math.round(point.x), y:Math.round(point.y)} : screen.getCursorScreenPoint()
    if (action === 'start') {
      drag = { ...cursor, left: anchor.x, top: anchor.y, moved: false }
      return
    }
    if (!drag) return
    if (action === 'end') {
      const moved = drag.moved
      drag = null
      if (moved && dock) shapeDock(false)
      else if (moved) snap()
      if (isMac) updateMousePolicy()
      return
    }
    if (action !== 'move') return
    const fromDock = !!dock
    if (dock) {
      const dx = cursor.x - drag.x, dy = cursor.y - drag.y
      const inward = { left: dx, right: -dx, top: dy, bottom: -dy }[dock.edge]
      if (inward < 32) return
      const {area} = dock
      drag = { ...cursor, left: fit(cursor.x - ballPx/2, area.x+18, area.x+area.width-ballPx-18),
        top: fit(cursor.y - ballPx/2, area.y+18, area.y+area.height-ballPx-18), moved: true }
      dock = null
      dockOpen = false
      if (process.platform === 'win32') win.setShape([])
      win.webContents.send('ball:dock', null, false)
    }
    if (!drag.moved) { lastX = drag.left; lastY = drag.top }
    drag.moved = true
    panel = null
    const x = drag.left + cursor.x - drag.x, y = drag.top + cursor.y - drag.y
    anchor = { x, y }
    layoutFree(fromDock)
    win.webContents.send('floatingBall:moved', x-lastX, y-lastY)
    lastX = x; lastY = y
    pendingPos = { ...anchor }
    if (posSaveTimer) clearTimeout(posSaveTimer)
    posSaveTimer = setTimeout(flushPosition, 400)
    snap(cursor)
  })
  ipcMain.handle('ball:dockHover', (e, open: boolean) => {
    if (e.sender !== win.webContents || !dock || drag || open === dockOpen) return
    dockOpen = open
    if (!panel) shapeDock(open)
  })
  floatingBallWin.on('closed', () => {
    flushPosition()   // 防止最后一次移动丢失
    floatingBallWin = null
  })

  // ─── IPC ───

  // 点击悬浮球 → 聚焦主窗口
  ipcMain.handle('floatingBall:focusMain', () => {
    if (!floatingBallWin || floatingBallWin.isDestroyed()) return
    const main = getMainWindow()
    if (main) {
      if (main.isMinimized()) main.restore()
      main.show()
      main.focus()
    }
  })

  ipcMain.handle('floatingBall:setVisible', (event, visible: boolean) => {
    if (event.sender !== getMainWindow()?.webContents || typeof visible !== 'boolean') return
    return setFloatingBallVisible(visible)
  })
  ipcMain.handle('floatingBall:hide', event => {
    if (event.sender === win.webContents) setFloatingBallVisible(false)
  })

  ipcMain.handle('floatingBall:resize', (e, expanded: boolean, size?: { w: number; h: number }) => {
    if (e.sender !== win.webContents || drag?.moved) return
    ballPx = readBallSettings().size
    panel = expanded && size ? size : null
    if (snapOnFirstLayout) { snapOnFirstLayout = false; snap() }
    if (dock) shapeDock(!!panel || dockOpen)
    else layoutFree()
  })

  // 打开主窗口只改变焦点，真实审批由用户在审批入口处理。
  ipcMain.handle('floatingBall:dismissToMain', (_event, approvalId: number) => {
    const idx = pendingApprovals.findIndex(a => a.id===approvalId && !a.socket)
    if (idx>=0) { pendingApprovals.splice(idx,1); broadcastApprovalCount() }
    const main = getMainWindow()
    if (main) {
      if (main.isMinimized()) main.restore()
      main.show()
      main.focus()
    }
  })

  // 审批响应：用户在弹窗中 allow/deny/always_allow
  ipcMain.handle('floatingBall:approvalResponse', async (event, approvalId: number, response: string) => {
    if (!floatingBallWin || floatingBallWin.isDestroyed() || event.sender !== floatingBallWin.webContents) return
    const idx = pendingApprovals.findIndex(a => a.id === approvalId)
    if (idx === -1) return
    const approval = pendingApprovals[idx]
    pendingApprovals.splice(idx, 1)
    if (approval.onRespond) {
      let action: 'allow' | 'always_allow' | 'deny' | 'fallback' = 'allow'
      let reason: string | undefined
      if (response === 'always_allow') action = 'always_allow'
      else if (response === 'deny') action = 'deny'
      else if (response === 'fallback') action = 'fallback'
      else if (response !== 'allow') {
        action = 'deny'
        reason = String(response).slice(0, 500)
      }
      try {
        await approval.onRespond(action, reason)
      } catch {
        /* 远端失败时交由主窗重试或超时回退原生终端 */
      }
      const main = noticeHost?.()
      if (main && !main.isDestroyed()) {
        main.webContents.send('remote:approvals-changed', approval.ptyId ?? approval.paneId ?? 0)
      }
      broadcastApprovalCount()
      return
    }
    // 回写给 hook 客户端 — 格式与 claude-island 一致: {"decision":"allow","reason":...}
    // 如果 socket 为 null（终端检测的 Codex 审批），跳过 socket 写入
    if (approval.socket) {
      try {
        let decision: string
        let reason: string | null = null
        if (response === 'allow' || response === 'always_allow') {
          decision = 'allow'
        } else if (response === 'deny') {
          decision = 'deny'
        } else {
          // 自定义输入：视为 allow + 附带 reason
          decision = 'allow'
          reason = response
        }
        const resp = JSON.stringify({ decision, reason })
        approval.socket.write(resp)
        approval.socket.end()
      } catch {}
    }
    // 通知悬浮球更新 badge 数量
    broadcastApprovalCount()
  })

  // 通用 Agent 审批通知（来自终端检测，如 Codex 权限请求）
  // 不走 pipe 协议，仅显示 badge + "回到 App" 按钮
  ipcMain.handle('floatingBall:agentNeedsAttention', (_event, info: { agent: string; tool: string; message: string; paneId?: number }) => {
    if (!floatingBallWin || floatingBallWin.isDestroyed()) return
    const approval = {
      id: nextApprovalId++,
      tool: info.tool || info.agent,
      toolInput: { message: info.message },
      hookEvent: 'TerminalApproval',
      timestamp: Date.now(),
      socket: null as any,  // 无 socket — 不支持远程响应
    }
    pendingApprovals.push(approval)
    floatingBallWin.webContents.send('approval:new', {
      id: approval.id,
      tool: `[${info.agent}] ${info.tool}`,
      toolInput: { message: info.message },
      hookEvent: 'TerminalApproval',
      timestamp: approval.timestamp,
      silent: readBallSettings().dndActiveNow,
    })
    pushBallEvent({ type: 'attention', paneId: info.paneId ?? 0, agent: info.agent, approvalId: approval.id,
      title: info.tool || '终端等待输入', detail: info.message })
    broadcastApprovalCount()
  })

  ipcMain.handle('ball:quotas',(e,provider:LocalQuotaProvider,mode:LocalQuotaMode='snapshot')=>{
    if(e.sender!==floatingBallWin?.webContents || (provider!=='codex' && provider!=='antigravity'))throw Error('无法读取额度')
    return readLocalQuota(provider,mode==='refresh'||mode==='manual'?mode:'snapshot',value=>{
      if(!e.sender.isDestroyed())e.sender.send('ball:quotaUpdated',provider,value)
    })
  })
  ipcMain.handle('ball:getEvents', () => getNotifications().filter(event => !event.read))
  ipcMain.handle('ball:resolveEvent', (e, eventId: number) => {
    if (e.sender !== win.webContents && e.sender !== getMainWindow()?.webContents) return
    if (e.senderFrame !== e.sender.mainFrame) return
    markNotificationRead(eventId)
  })

  ipcMain.handle('ball:clearEvents', () => {
    if (queue().markAllRead()) broadcastBallEvents()
    closeAppNotice()
  })

  // B5：点击迷你面板中的会话 → 聚焦主窗并切到对应 pane
  ipcMain.handle('ball:focusPane', (_event, paneId: number) => {
    const main = getMainWindow()
    if (!main) return
    if (main.isMinimized()) main.restore()
    main.show()
    main.focus()
    try { main.webContents.send('ttmux:focus-pane', paneId) } catch {}
  })

  // V6-1：渲染端 Trigger 引擎命中 → 产生桌宠事件。
  // 这补上了 B1 遗留的缺口：此前 error 事件类型只有定义和消费方，
  // 没有任何生产者，导致状态机的 alert 态永远不会触发。
  ipcMain.handle('ball:reportTrigger', (_event, info: {
    paneId: number; action: 'error' | 'done' | 'notify'; ruleName: string; line: string
  }) => {
    if (!info || typeof info.paneId !== 'number') return
    if (info.action === 'notify') return   // notify 类只做系统通知，不惊动桌宠
    pushBallEvent({
      type: info.action === 'error' ? 'error' : 'done',
      paneId: info.paneId,
      title: info.ruleName || (info.action === 'error' ? '检测到错误' : '任务完成'),
      detail: (info.line || '').slice(0, 100),
    })
  })

  // ─── B4：设置读写 / 免打扰 / 鼠标穿透 / 右键菜单 ───

  ipcMain.handle('ball:showSources', e => {
    if (e.sender !== win.webContents) return
    if (!win.isVisible()) return
    win.focus()
  })
  ipcMain.handle('ball:getSettings', () => readBallSettings())

  ipcMain.handle('ball:setSetting', (_event, key: string, value: any) => {
    const allowed = ['ballVisible', 'ballDoNotDisturb', 'ballDndStart', 'ballDndEnd', 'ballClickThrough', 'ballSize', 'ballShape']
    if (!allowed.includes(key) || (key === 'ballShape' && value !== 'A' && value !== 'B')) return readBallSettings()
    try {
      const cfg = loadConfig()
      ;(cfg as any)[key] = key === 'ballVisible' ? value !== false : value
      saveConfig(cfg)
    } catch (e) {
      console.warn('[FloatingBall] failed to save setting:', e)
    }
    if (key === 'ballVisible') applyBallVisibility(value !== false, false)
    if (key === 'ballClickThrough') applyClickThrough?.(!!value)
    if (key === 'ballSize') applyBallSize(Number(value) || 64)
    const next = readBallSettings()
    try { floatingBallWin?.webContents.send('ball:settings', next) } catch {}
    return next
  })

  ipcMain.handle('ball:showMenu', () => {
    if (!floatingBallWin || floatingBallWin.isDestroyed()) return
    const s = readBallSettings()
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: '打开主窗口',
        click: () => {
          const main = getMainWindow()
          if (main) { if (main.isMinimized()) main.restore(); main.show(); main.focus() }
        },
      },
      { type: 'separator' },
      {
        label: '免打扰（只显示角标，不弹审批卡）',
        type: 'checkbox',
        checked: !!s.doNotDisturb,
        click: (item) => {
          const cfg = loadConfig()
          cfg.ballDoNotDisturb = item.checked
          saveConfig(cfg)
          try { floatingBallWin?.webContents.send('ball:settings', readBallSettings()) } catch {}
        },
      },
      {
        label: '鼠标穿透（不遮挡下层窗口）',
        type: 'checkbox',
        checked: !!s.clickThrough,
        click: (item) => {
          const cfg = loadConfig()
          cfg.ballClickThrough = item.checked
          saveConfig(cfg)
          applyClickThrough?.(item.checked)
          try { floatingBallWin?.webContents.send('ball:settings', readBallSettings()) } catch {}
        },
      },
      {
        label: '球体大小',
        submenu: ([64, 96, 128] as const).map(size => ({
          label: `${size} px`,
          type: 'radio' as const,
          checked: s.size === size,
          click: () => {
            const cfg = loadConfig()
            cfg.ballSize = size
            saveConfig(cfg)
            applyBallSize(size)
            try { floatingBallWin?.webContents.send('ball:settings', readBallSettings()) } catch {}
          },
        })),
      },
      { type: 'separator' },
      {
        label: '隐藏悬浮球',
        click: () => setFloatingBallVisible(false),
      },
    ]
    Menu.buildFromTemplate(template).popup({ window: floatingBallWin })
  })

  // 启动时应用一次已保存的穿透/尺寸设置
  const initSettings = readBallSettings()
  if (initSettings.clickThrough) applyClickThrough(true)
  if (initSettings.size && initSettings.size !== 64) applyBallSize(initSettings.size)

  // 启动审批管道监听
  startApprovalPipe()

  return floatingBallWin
}

// ─── B4 辅助函数 ───

export interface BallSettings {
  visible: boolean
  dark:boolean
  shape?: 'A' | 'B'
  doNotDisturb: boolean
  dndStart?: string
  dndEnd?: string
  clickThrough: boolean
  size: 64 | 96 | 128
  /** 当前是否处于免打扰生效状态（已结合时段计算） */
  dndActiveNow: boolean
}

function readBallSettings(): BallSettings {
  let cfg: any = {}
  try { cfg = loadConfig() } catch {}
  const doNotDisturb = !!cfg.ballDoNotDisturb
  return {
    visible: cfg.ballVisible !== false,
    doNotDisturb,
    shape:cfg.ballShape,
    dark:cfg.theme==='dark',
    dndStart: cfg.ballDndStart,
    dndEnd: cfg.ballDndEnd,
    clickThrough: !!cfg.ballClickThrough,
    size: (cfg.ballSize as 64 | 96 | 128) || 64,
    dndActiveNow: doNotDisturb && isWithinDndWindow(cfg.ballDndStart, cfg.ballDndEnd),
  }
}

/**
 * 判断当前时间是否落在免打扰时段内。
 * 起止都为空 → 视为全天生效（用户只是打开了总开关）。
 * 支持跨午夜区间（如 22:00 → 07:00）。
 */
function isWithinDndWindow(start?: string, end?: string): boolean {
  if (!start || !end) return true
  const toMinutes = (s: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim())
    if (!m) return null
    const h = Number(m[1]), min = Number(m[2])
    if (h > 23 || min > 59) return null
    return h * 60 + min
  }
  const s = toMinutes(start), e = toMinutes(end)
  if (s == null || e == null) return true
  const now = new Date()
  const cur = now.getHours() * 60 + now.getMinutes()
  if (s === e) return true
  return s < e ? (cur >= s && cur < e) : (cur >= s || cur < e)
}

function applyBallSize(size: number): void {
  if (!floatingBallWin || floatingBallWin.isDestroyed()) return
  try {
    floatingBallWin.webContents.send('ball:size', size)
  } catch {}
}

/**
 * B4：主窗设置面板保存后调用 —— 把 config 里的悬浮球设置立即应用到窗口，
 * 并把最新设置推给悬浮球渲染端（否则免打扰/穿透要重启才生效）。
 */
export function applyBallSettingsFromConfig(): void {
  const s = readBallSettings()
  if (s.dndActiveNow) closeAppNotice()
  applyBallVisibility(s.visible, false)
  if (!floatingBallWin || floatingBallWin.isDestroyed()) return
  applyClickThrough?.(s.clickThrough)
  applyBallSize(s.size)
  try { floatingBallWin.webContents.send('ball:settings', s) } catch {}
}

function startApprovalPipe() {
  if (approvalServer) return
  approvalServer = createServer((socket: Socket) => {
    let buffer = ''
    socket.on('data', (data) => {
      buffer += data.toString('utf-8')
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        try {
          const req = JSON.parse(line)
          const approval = {
            id: nextApprovalId++,
            tool: req.tool || 'unknown',
            toolInput: req.toolInput || req.input || {},
            hookEvent: req.hookEventName || 'PermissionRequest',
            timestamp: Date.now(),
            socket,
          }
          pendingApprovals.push(approval)
          // 转发到悬浮球 renderer
          if (floatingBallWin && !floatingBallWin.isDestroyed()) {
            floatingBallWin.webContents.send('approval:new', {
              id: approval.id,
              tool: approval.tool,
              toolInput: approval.toolInput,
              hookEvent: approval.hookEvent,
              timestamp: approval.timestamp,
              // B4：免打扰生效时渲染端只涨角标、不自动弹卡
              silent: readBallSettings().dndActiveNow,
            })
          }
          pushBallEvent({ type: 'attention', paneId: 0, approvalId: approval.id, agent: 'Claude',
            title: '终端等待确认', detail: approval.tool })
          broadcastApprovalCount()
        } catch {}
      }
    })
    socket.on('error', () => {})
    socket.on('end', () => {
      // 客户端断开 → 移除其未响应的审批（仅 socket 类型）
      const before = pendingApprovals.length
      for (let i = pendingApprovals.length - 1; i >= 0; i--) {
        if (pendingApprovals[i].socket && pendingApprovals[i].socket === socket) pendingApprovals.splice(i, 1)
      }
      if (pendingApprovals.length !== before) broadcastApprovalCount()
    })
  })
  approvalServer.listen(APPROVAL_PIPE, () => {})
  approvalServer.on('error', () => {})
}

function broadcastApprovalCount() {
  if (floatingBallWin && !floatingBallWin.isDestroyed()) {
    floatingBallWin.webContents.send('approval:count', pendingApprovals.length, pendingApprovals.map(a => a.id))
  }
}

export function getFloatingBallWindow(): BrowserWindow | null {
  return floatingBallWin
}

// 远端容器合规审批队列同步（按 remoteKey 去重，与主窗会话卡片共享同一份审批状态；区分 ptyId 与 UI paneId）
export function syncRemoteApprovals(
  ptyId: number,
  paneId: number | undefined,
  items: Array<{ id: string; sid: string; tool: string; toolInput: Record<string, unknown>; exclusive: boolean }>,
  respond: (requestId: string, action: 'allow' | 'always_allow' | 'deny' | 'fallback', reason?: string) => Promise<void>,
): void {
  const activeKeys = new Set(items.map(item => `remote:${ptyId}:${item.sid}:${item.id}`))
  let changed = false
  for (let i = pendingApprovals.length - 1; i >= 0; i--) {
    const entry = pendingApprovals[i]
    if (entry.remoteKey && entry.ptyId === ptyId && !activeKeys.has(entry.remoteKey)) {
      pendingApprovals.splice(i, 1)
      changed = true
    }
  }
  for (const item of items) {
    const remoteKey = `remote:${ptyId}:${item.sid}:${item.id}`
    const existing = pendingApprovals.find(entry => entry.remoteKey === remoteKey)
    const nextHookEvent = item.exclusive ? 'PermissionRequest' : 'TerminalApproval'
    const nextRespond = item.exclusive
      ? (action: 'allow' | 'always_allow' | 'deny' | 'fallback', reason?: string) => respond(item.id, action, reason)
      : undefined
    if (existing) {
      // 重连或独占状态变化时刷新 responder 闭包、paneId 与 hookEvent
      existing.paneId = paneId ?? existing.paneId
      existing.hookEvent = nextHookEvent
      existing.onRespond = nextRespond
      continue
    }
    const approval = {
      id: nextApprovalId++,
      tool: item.tool,
      toolInput: item.toolInput,
      hookEvent: nextHookEvent,
      timestamp: Date.now(),
      socket: null,
      paneId,
      ptyId,
      remoteKey,
      onRespond: nextRespond,
    }
    pendingApprovals.push(approval)
    changed = true
    if (floatingBallWin && !floatingBallWin.isDestroyed()) {
      floatingBallWin.webContents.send('approval:new', {
        id: approval.id,
        tool: approval.tool,
        toolInput: approval.toolInput,
        hookEvent: approval.hookEvent,
        timestamp: approval.timestamp,
        silent: readBallSettings().dndActiveNow,
      })
    }
    pushBallEvent({
      type: 'attention',
      paneId: paneId ?? 0,
      approvalId: approval.id,
      agent: 'Claude',
      title: '远端工具等待审批',
      detail: item.tool,
    })
  }
  if (changed) broadcastApprovalCount()
}

export function clearRemoteApproval(ptyId: number, sid: string, requestId: string): void {
  const remoteKey = `remote:${ptyId}:${sid}:${requestId}`
  const idx = pendingApprovals.findIndex(entry => entry.remoteKey === remoteKey)
  if (idx >= 0) {
    pendingApprovals.splice(idx, 1)
    broadcastApprovalCount()
  }
}

export function clearRemoteApprovalsForPty(ptyId: number): void {
  let changed = false
  for (let i = pendingApprovals.length - 1; i >= 0; i--) {
    if (pendingApprovals[i].remoteKey && pendingApprovals[i].ptyId === ptyId) {
      pendingApprovals.splice(i, 1)
      changed = true
    }
  }
  if (changed) broadcastApprovalCount()
}

// 外部调用：清除所有 pending approvals（用户在终端内直接授权后调用）
export function clearPendingApprovals() {
  if (pendingApprovals.length === 0) return
  // 关闭所有等待中的 socket（终端检测的无 socket，跳过）
  for (const approval of pendingApprovals) {
    if (approval.socket) {
      try { approval.socket.end() } catch {}
    }
  }
  pendingApprovals.length = 0
  broadcastApprovalCount()
}

export function destroyFloatingBall() {
  closeAppNotice()
  noticeHost = undefined
  // B3：退出前把未落盘的位置写掉，否则最后一次拖动会丢
  try { flushBallPosition?.() } catch {}
  flushBallPosition = null
  applyClickThrough = undefined
  restoreFreeBall = undefined
  if (posSaveTimer) { clearTimeout(posSaveTimer); posSaveTimer = null }
  if (approvalServer) {
    approvalServer.close()
    approvalServer = null
  }
  // 先移除 IPC handlers 防止退出时 renderer 还在调用
  ipcMain.removeHandler('floatingBall:focusMain')
  ipcMain.removeHandler('floatingBall:setVisible')
  ipcMain.removeHandler('floatingBall:hide')
  ipcMain.removeHandler('floatingBall:resize')
  ipcMain.removeHandler('floatingBall:dismissToMain')
  ipcMain.removeHandler('floatingBall:approvalResponse')
  ipcMain.removeHandler('floatingBall:agentNeedsAttention')
  // B1/B5 新增的 handler 同样要摘掉，否则重建悬浮球时会重复注册报错
  ipcMain.removeHandler('ball:dockHover')
  ipcMain.removeHandler('ball:quotas')
  ipcMain.removeAllListeners('ball:drag')
  ipcMain.removeHandler('ball:getEvents')
  ipcMain.removeHandler('ball:resolveEvent')
  ipcMain.removeHandler('ball:clearEvents')
  ipcMain.removeHandler('ball:focusPane')
  ipcMain.removeHandler('ball:reportTrigger')
  ipcMain.removeHandler('ball:showSources')
  ipcMain.removeHandler('ball:getSettings')
  ipcMain.removeHandler('ball:setSetting')
  ipcMain.removeHandler('ball:showMenu')
  if (floatingBallWin && !floatingBallWin.isDestroyed()) {
    floatingBallWin.destroy()
  }
  floatingBallWin = null
}
