import { app, ipcMain, type BrowserWindow } from 'electron'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import type { NotchSessionStatus, NotchStatusPayload, NotchWorkPhase } from '../shared/notchStatus'
import { revealWorkspaceWindow } from './tray'

const STATUS_DIR = join(homedir(), 'Library', 'Application Support', 'ClaudeRemote')
const STATUS_FILE = join(STATUS_DIR, 'notch-status.json')
const FOCUS_FILE = join(STATUS_DIR, 'notch-focus.json')
// 结束状态由灵动岛在用户鼠标首次触碰后即时消失，此处仅保留长时兜底上限避免孤儿常驻。
const FINISHED_TTL_MS = 12 * 60 * 60 * 1000
const HEARTBEAT_MS = 12_000

const sessions = new Map<number, NotchSessionStatus>()
let heartbeatTimer: NodeJS.Timeout | null = null
let pruneTimer: NodeJS.Timeout | null = null
let focusWatcher: FSWatcher | null = null
let lastFocusTs = 0
let lastSerialized = ''
let disposed = false

function phasePriority(phase: NotchWorkPhase): number {
  switch (phase) {
    case 'approval': return 0
    case 'question': return 1
    case 'tool':
    case 'agents':
    case 'thinking':
    case 'working': return 2
    case 'finished': return 3
    default: return 4
  }
}

function isActivePhase(phase: NotchWorkPhase): boolean {
  return phase !== 'idle'
}

function ensureStatusDir(): boolean {
  if (process.platform !== 'darwin') return false
  try {
    mkdirSync(STATUS_DIR, { recursive: true })
    return true
  } catch {
    return false
  }
}

function writeStatusAtomic(payload: NotchStatusPayload, force = false): void {
  if (process.platform !== 'darwin') return
  const comparable = JSON.stringify({ sessions: payload.sessions })
  if (!force && comparable === lastSerialized && payload.sessions.length === 0) return
  if (!ensureStatusDir()) return
  const tmp = `${STATUS_FILE}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o644 })
    try { chmodSync(tmp, 0o644) } catch {}
    renameSync(tmp, STATUS_FILE)
    lastSerialized = comparable
  } catch {
    try { unlinkSync(tmp) } catch {}
  }
}

function sortedSessions(now: number): NotchSessionStatus[] {
  const active: NotchSessionStatus[] = []
  for (const [paneId, entry] of sessions) {
    if (!isActivePhase(entry.phase)) {
      sessions.delete(paneId)
      continue
    }
    if (entry.phase === 'finished' && now - entry.updatedAtMs > FINISHED_TTL_MS) {
      sessions.delete(paneId)
      continue
    }
    active.push(entry)
  }
  active.sort((a, b) => {
    const pa = phasePriority(a.phase)
    const pb = phasePriority(b.phase)
    if (pa !== pb) return pa - pb
    if (a.isFocused !== b.isFocused) return a.isFocused ? -1 : 1
    return b.updatedAtMs - a.updatedAtMs
  })
  return active
}

function flushStatus(force = false): void {
  if (disposed || process.platform !== 'darwin') return
  const now = Date.now()
  const list = sortedSessions(now)
  writeStatusAtomic({
    version: 1,
    appPid: process.pid,
    updatedAtMs: now,
    sessions: list,
  }, force)
  scheduleTimers(list)
}

function scheduleTimers(list: NotchSessionStatus[]): void {
  const hasAnyActive = list.some(s => s.phase !== 'idle')
  const hasFinished = list.some(s => s.phase === 'finished')

  if (hasAnyActive && !heartbeatTimer) {
    heartbeatTimer = setInterval(() => {
      if (disposed) return
      flushStatus(true)
    }, HEARTBEAT_MS)
  } else if (!hasAnyActive && heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }

  if (pruneTimer) {
    clearTimeout(pruneTimer)
    pruneTimer = null
  }
  if (hasFinished) {
    const now = Date.now()
    let earliestRemaining = FINISHED_TTL_MS
    for (const s of list) {
      if (s.phase === 'finished') {
        const rem = Math.max(250, FINISHED_TTL_MS - (now - s.updatedAtMs) + 100)
        if (rem < earliestRemaining) earliestRemaining = rem
      }
    }
    pruneTimer = setTimeout(() => {
      pruneTimer = null
      flushStatus(true)
    }, earliestRemaining)
  }
}

function clampText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/\s+/g, ' ').trim()
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + '…' : cleaned
}

function sanitizeStatus(raw: Partial<NotchSessionStatus> | null | undefined): NotchSessionStatus | null {
  if (!raw || typeof raw.paneId !== 'number' || !Number.isFinite(raw.paneId)) return null
  const validPhases: NotchWorkPhase[] = ['working', 'thinking', 'tool', 'agents', 'approval', 'question', 'finished', 'idle']
  const phase: NotchWorkPhase = validPhases.includes(raw.phase as NotchWorkPhase) ? (raw.phase as NotchWorkPhase) : 'idle'
  const now = Date.now()
  return {
    paneId: raw.paneId,
    sessionId: clampText(raw.sessionId || `pane-${raw.paneId}`, 96),
    title: clampText(raw.title || 'Claude 会话', 90),
    project: raw.project ? clampText(raw.project, 48) : undefined,
    host: raw.host ? clampText(raw.host, 48) : undefined,
    phase,
    shortTitle: clampText(raw.shortTitle || '工作中', 20),
    detail: clampText(raw.detail || '', 160),
    toolName: raw.toolName ? clampText(raw.toolName, 48) : undefined,
    toolTag: raw.toolTag ? clampText(raw.toolTag, 24) : undefined,
    startedAtMs: typeof raw.startedAtMs === 'number' && Number.isFinite(raw.startedAtMs) && raw.startedAtMs > 0 ? raw.startedAtMs : undefined,
    turnStartedAtMs: typeof raw.turnStartedAtMs === 'number' && Number.isFinite(raw.turnStartedAtMs) && raw.turnStartedAtMs > 0 ? raw.turnStartedAtMs : undefined,
    stepCount: typeof raw.stepCount === 'number' && Number.isFinite(raw.stepCount) && raw.stepCount >= 0 ? Math.floor(raw.stepCount) : 0,
    activeSubagents: typeof raw.activeSubagents === 'number' && Number.isFinite(raw.activeSubagents) && raw.activeSubagents >= 0 ? Math.floor(raw.activeSubagents) : 0,
    isFocused: Boolean(raw.isFocused),
    updatedAtMs: now,
  }
}

function startFocusWatcher(getMainWindow: () => BrowserWindow | null): void {
  if (process.platform !== 'darwin' || focusWatcher || !ensureStatusDir()) return
  const checkFocusFile = () => {
    if (disposed || !existsSync(FOCUS_FILE)) return
    try {
      const raw = readFileSync(FOCUS_FILE, 'utf8')
      const parsed = JSON.parse(raw) as { paneId?: number; ts?: number }
      const ts = typeof parsed.ts === 'number' ? parsed.ts : 0
      if (ts <= lastFocusTs || Date.now() - ts > 15_000) return
      lastFocusTs = ts
      try { unlinkSync(FOCUS_FILE) } catch {}
      const win = getMainWindow()
      revealWorkspaceWindow(win)
      if (win && !win.isDestroyed() && typeof parsed.paneId === 'number' && parsed.paneId > 0) {
        const existing = sessions.get(parsed.paneId)
        if (existing?.phase === 'finished') {
          sessions.delete(parsed.paneId)
          flushStatus(true)
        }
        win.webContents.send('ttmux:focus-pane', parsed.paneId)
      }
    } catch {}
  }
  try {
    focusWatcher = watch(STATUS_DIR, (_eventType, filename) => {
      if (!filename || filename === 'notch-focus.json') checkFocusFile()
    })
    focusWatcher.on('error', () => {})
  } catch {}
}

export function updateNotchSession(raw: Partial<NotchSessionStatus>): void {
  if (disposed || process.platform !== 'darwin') return
  const entry = sanitizeStatus(raw)
  if (!entry) return
  if (entry.phase === 'idle') {
    if (sessions.delete(entry.paneId)) flushStatus(true)
    return
  }
  const prev = sessions.get(entry.paneId)
  // Avoid redundant disk writes if only updatedAtMs changed and less than 4s elapsed
  const sameContent = Boolean(
    prev &&
    prev.sessionId === entry.sessionId &&
    prev.title === entry.title &&
    prev.project === entry.project &&
    prev.phase === entry.phase &&
    prev.shortTitle === entry.shortTitle &&
    prev.detail === entry.detail &&
    prev.toolName === entry.toolName &&
    prev.toolTag === entry.toolTag &&
    prev.startedAtMs === entry.startedAtMs &&
    prev.turnStartedAtMs === entry.turnStartedAtMs &&
    prev.stepCount === entry.stepCount &&
    prev.activeSubagents === entry.activeSubagents &&
    prev.isFocused === entry.isFocused
  )
  const stored = sameContent && prev && entry.phase === 'finished'
    ? { ...entry, updatedAtMs: prev.updatedAtMs }
    : entry
  sessions.set(entry.paneId, stored)
  if (!sameContent || !prev || entry.updatedAtMs - prev.updatedAtMs >= 4000) {
    flushStatus(true)
  }
}

export function clearNotchSession(paneId: number): void {
  if (disposed || process.platform !== 'darwin') return
  if (sessions.delete(paneId)) flushStatus(true)
}

export function clearAllNotchStatus(): void {
  disposed = true
  sessions.clear()
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
  if (pruneTimer) { clearTimeout(pruneTimer); pruneTimer = null }
  if (focusWatcher) { try { focusWatcher.close() } catch {}; focusWatcher = null }
  if (process.platform !== 'darwin') return
  writeStatusAtomic({
    version: 1,
    appPid: process.pid,
    updatedAtMs: Date.now(),
    sessions: [],
  }, true)
}

export function setupNotchBridgeIPC(getMainWindow: () => BrowserWindow | null): void {
  if (process.platform !== 'darwin') {
    ipcMain.handle('notch:updateStatus', () => {})
    ipcMain.handle('notch:clearPane', () => {})
    return
  }
  disposed = false
  flushStatus(true)
  startFocusWatcher(getMainWindow)
  ipcMain.handle('notch:updateStatus', (_event, status: Partial<NotchSessionStatus>) => {
    updateNotchSession(status)
  })
  ipcMain.handle('notch:clearPane', (_event, paneId: number) => {
    if (typeof paneId === 'number') clearNotchSession(paneId)
  })
  app.once('will-quit', clearAllNotchStatus)
}
