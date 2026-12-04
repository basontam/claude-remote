// V6-3：全局热键（Quake 模式）
//
// 项目此前完全没有 globalShortcut —— 主窗一旦被其他窗口遮挡，
// 就只能靠托盘或 Alt+Tab 找回来。这里提供一个全局呼出/收回热键。
//
// 关键约束：
//  - globalShortcut 是系统级独占，被别的软件占用时 register 返回 false，
//    必须把失败明确告诉用户，否则会以为是 ttmux 坏了。
//  - 用户可能配置出无效或危险的组合，注册前做基本校验。
import { app, globalShortcut, BrowserWindow, ipcMain } from 'electron'
import { loadConfig, saveConfig } from './config'
import { mlog, mwarn } from './log'

const DEFAULT_ACCELERATOR = 'Alt+Space'

let registered: string | null = null
let getMainWindowRef: (() => BrowserWindow | null) | null = null

/** 合法性粗校验：必须含至少一个修饰键，避免注册成单个字母把系统按键吃掉 */
function isReasonableAccelerator(acc: string): boolean {
  if (!acc || acc.length > 40) return false
  if (!/^[A-Za-z0-9+ ]+$/.test(acc.replace(/(Ctrl|Control|Alt|Shift|Super|Cmd|Command|Meta)/g, ''))) {
    // 允许 F1-F12、方向键等命名键
    if (!/^(?:(?:Ctrl|Control|Alt|Shift|Super|Cmd|Command|Meta)\+)+(?:F\d{1,2}|Space|Tab|Backquote|`|[A-Za-z0-9])$/i.test(acc)) {
      return false
    }
  }
  return /(?:Ctrl|Control|Alt|Shift|Super|Cmd|Command|Meta)\+/i.test(acc)
}

function toggleMainWindow(): void {
  const win = getMainWindowRef?.()
  if (!win || win.isDestroyed()) return
  // 已在前台且可见 → 收起；否则呼出并聚焦
  if (win.isVisible() && win.isFocused()) {
    win.hide()
  } else {
    try {
      if (win.isMinimized()) win.restore()
      // 与托盘一致：短暂置顶绕开 Windows 限制后台进程抢焦点的行为，
      // 否则热键呼出常常只是任务栏闪一下、窗口不到前台
      win.setAlwaysOnTop(true)
      win.show()
      win.focus()
      win.setAlwaysOnTop(false)
      win.moveTop()
    } catch (e) {
      mwarn('Hotkey', 'failed to reveal window: ' + e)
    }
  }
}

function doRegister(acc: string): { ok: boolean; error?: string } {
  unregisterQuakeHotkey()
  if (!acc) return { ok: true }            // 空字符串 = 用户主动关闭该功能
  if (!isReasonableAccelerator(acc)) {
    return { ok: false, error: '快捷键格式不合法，需包含修饰键（如 Alt+Space）' }
  }
  try {
    const success = globalShortcut.register(acc, toggleMainWindow)
    if (!success) {
      // 通常是被其他程序占用（输入法、截图工具等常抢 Alt+Space）
      return { ok: false, error: `${acc} 已被其他程序占用，请换一个组合` }
    }
    registered = acc
    mlog('Hotkey', `registered global hotkey: ${acc}`)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message || '注册失败' }
  }
}

export function setupQuakeHotkey(getMainWindow: () => BrowserWindow | null): void {
  getMainWindowRef = getMainWindow

  const cfg: any = (() => { try { return loadConfig() } catch { return {} } })()
  // 未设置过则用默认值；显式设为空字符串表示关闭
  const acc = cfg.quakeHotkey === undefined ? DEFAULT_ACCELERATOR : cfg.quakeHotkey
  const result = doRegister(acc)
  if (!result.ok) {
    mwarn('Hotkey', result.error || 'register failed')
    // 启动时注册失败不弹窗打扰，改为在设置面板查询时反馈
  }

  ipcMain.handle('hotkey:get', () => ({
    accelerator: registered ?? '',
    configured: acc,
    active: !!registered,
  }))

  ipcMain.handle('hotkey:set', (_event, accelerator: string) => {
    const next = typeof accelerator === 'string' ? accelerator.trim() : ''
    const r = doRegister(next)
    if (r.ok) {
      try {
        const c = loadConfig()
        ;(c as any).quakeHotkey = next
        saveConfig(c)
      } catch {}
    }
    return { ...r, accelerator: registered ?? '' }
  })

  app.on('will-quit', () => { unregisterQuakeHotkey() })
}

export function unregisterQuakeHotkey(): void {
  if (registered) {
    try { globalShortcut.unregister(registered) } catch {}
    registered = null
  }
}

export function teardownQuakeHotkey(): void {
  unregisterQuakeHotkey()
  try { globalShortcut.unregisterAll() } catch {}
  ipcMain.removeHandler('hotkey:get')
  ipcMain.removeHandler('hotkey:set')
}
