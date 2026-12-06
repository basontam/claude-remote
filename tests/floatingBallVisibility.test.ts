import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ttmux-ball-vis-'))
  return {
    home,
    configFile: path.join(home, '.ttmux', 'config.json'),
    createdOptions: [] as Array<Record<string, any>>,
    windows: [] as any[],
    mainSent: [] as Array<[string, ...any[]]>,
    appNoticeClicks: [] as Array<() => void>,
    toastClicks: [] as Array<() => void>,
  }
})

vi.mock('os', async (original) => {
  const os = await original<typeof import('os')>()
  return { ...os, homedir: () => fixture.home }
})

vi.mock('net', () => ({
  createServer: () => ({
    listen: vi.fn(),
    on: vi.fn(),
    close: vi.fn(),
  }),
}))

vi.mock('../src/main/notify', () => ({
  showToast: vi.fn((_title: string, _body: string, onClick?: () => void) => {
    if (onClick) fixture.toastClicks.push(onClick)
  }),
  showAppNotice: vi.fn((_main: any, _notice: any, onOpen: () => void) => {
    fixture.appNoticeClicks.push(onOpen)
  }),
  closeAppNotice: vi.fn(),
}))

vi.mock('electron', () => {
  class MockBrowserWindow {
    opts: Record<string, any>
    visible: boolean
    destroyed = false
    bounds: { x: number; y: number; width: number; height: number }
    sent: Array<[string, ...any[]]> = []
    webContents: { send: (channel: string, ...args: any[]) => void }
    showInactive = vi.fn(() => { this.visible = true })
    show = vi.fn(() => { this.visible = true })
    hide = vi.fn(() => { this.visible = false })
    focus = vi.fn()
    close = vi.fn(() => { this.destroyed = true; this.visible = false })
    destroy = vi.fn(() => { this.destroyed = true; this.visible = false })
    setBounds = vi.fn((next: any) => { this.bounds = { ...next } })
    getBounds = vi.fn(() => ({ ...this.bounds }))
    setShape = vi.fn()
    setIgnoreMouseEvents = vi.fn()
    setAlwaysOnTop = vi.fn()
    loadURL = vi.fn()
    loadFile = vi.fn()
    on = vi.fn()
    isDestroyed = () => this.destroyed
    isVisible = () => this.visible
    isFocused = () => false

    constructor(opts: Record<string, any>) {
      this.opts = opts
      this.visible = opts.show !== false
      this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width ?? 64, height: opts.height ?? 64 }
      this.webContents = {
        send: vi.fn((channel: string, ...args: any[]) => {
          this.sent.push([channel, ...args])
        }),
      }
      fixture.createdOptions.push(opts)
      fixture.windows.push(this)
    }
  }

  return {
    app: {
      getPath: () => fixture.home,
    },
    BrowserWindow: MockBrowserWindow,
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn(),
      removeHandler: vi.fn(),
      removeAllListeners: vi.fn(),
    },
    screen: {
      getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    },
    Menu: {
      buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })),
    },
    nativeTheme: { themeSource: 'light' },
  }
})

import { loadConfig, saveConfig } from '../src/main/config'
import {
  applyBallSettingsFromConfig,
  createFloatingBall,
  destroyFloatingBall,
  hideFloatingBall,
  isFloatingBallVisible,
  pushBallEvent,
  showFloatingBall,
} from '../src/main/floatingBall'

function createMockMainWindow() {
  const main = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: {
      send: vi.fn((channel: string, ...args: any[]) => {
        fixture.mainSent.push([channel, ...args])
      }),
    },
  }
  return main as any
}

describe('悬浮球显示开关与持久化', () => {
  beforeEach(() => {
    destroyFloatingBall()
    fixture.createdOptions.length = 0
    fixture.windows.length = 0
    fixture.mainSent.length = 0
    fixture.appNoticeClicks.length = 0
    fixture.toastClicks.length = 0
    if (existsSync(fixture.configFile)) rmSync(fixture.configFile, { force: true })
    mkdirSync(join(fixture.home, '.ttmux'), { recursive: true })
  })

  afterEach(() => {
    destroyFloatingBall()
  })

  afterAll(() => {
    rmSync(fixture.home, { recursive: true, force: true })
  })

  it('默认显示悬浮球，关闭后落盘并在重启时保持隐藏', () => {
    const main = createMockMainWindow()
    expect(loadConfig().ballVisible).toBe(true)

    createFloatingBall(() => main)
    expect(fixture.createdOptions[0]?.show).toBe(true)
    expect(isFloatingBallVisible()).toBe(true)

    hideFloatingBall()
    const firstWin = fixture.windows[0]
    expect(firstWin.hide).toHaveBeenCalledTimes(1)
    expect(isFloatingBallVisible()).toBe(false)
    expect(JSON.parse(readFileSync(fixture.configFile, 'utf-8')).ballVisible).toBe(false)
    expect(fixture.mainSent).toContainEqual(['floatingBall:visibility', false])

    // 模拟重启：重建悬浮球窗口时不应闪现
    destroyFloatingBall()
    createFloatingBall(() => main)
    const restartedWin = fixture.windows[1]
    expect(fixture.createdOptions[1]?.show).toBe(false)
    expect(restartedWin.isVisible()).toBe(false)
    expect(restartedWin.showInactive).not.toHaveBeenCalled()
    expect(isFloatingBallVisible()).toBe(false)

    // 再次开启：显示窗口并持久化为 true
    showFloatingBall()
    expect(restartedWin.showInactive).toHaveBeenCalledTimes(1)
    expect(restartedWin.setAlwaysOnTop).toHaveBeenCalledWith(true)
    expect(restartedWin.isVisible()).toBe(true)
    expect(isFloatingBallVisible()).toBe(true)
    expect(JSON.parse(readFileSync(fixture.configFile, 'utf-8')).ballVisible).toBe(true)
    expect(fixture.mainSent).toContainEqual(['floatingBall:visibility', true])
  })

  it('通过设置保存 ballVisible 后立即生效并通知主窗口同步开关', () => {
    const main = createMockMainWindow()
    createFloatingBall(() => main)
    const win = fixture.windows[0]

    saveConfig({ ballVisible: false })
    applyBallSettingsFromConfig()
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(isFloatingBallVisible()).toBe(false)
    expect(fixture.mainSent).toContainEqual(['floatingBall:visibility', false])

    saveConfig({ ballVisible: true })
    applyBallSettingsFromConfig()
    expect(win.showInactive).toHaveBeenCalledTimes(1)
    expect(isFloatingBallVisible()).toBe(true)
    expect(fixture.mainSent).toContainEqual(['floatingBall:visibility', true])
  })

  it('悬浮球隐藏状态下点击应用内通知或系统审批通知只聚焦主窗口，不会把悬浮球弹回', () => {
    writeFileSync(fixture.configFile, JSON.stringify({ ballVisible: false, enableNotifications: true, ballDoNotDisturb: false }))
    const main = createMockMainWindow()
    createFloatingBall(() => main)
    const win = fixture.windows[0]

    pushBallEvent({
      type: 'attention',
      paneId: 7,
      approvalId: 99,
      agent: 'Claude',
      title: '远端工具等待审批',
      detail: 'Bash',
      sourceId: 'hidden-ball-approval-test',
    })

    expect(fixture.appNoticeClicks).toHaveLength(1)
    expect(fixture.toastClicks).toHaveLength(1)

    fixture.appNoticeClicks[0]()
    fixture.toastClicks[0]()

    expect(win.showInactive).not.toHaveBeenCalled()
    expect(win.focus).not.toHaveBeenCalled()
    expect(isFloatingBallVisible()).toBe(false)
    expect(main.focus).toHaveBeenCalledTimes(2)
    expect(fixture.mainSent.filter(([ch]) => ch === 'notify:open')).toHaveLength(2)
  })
})
