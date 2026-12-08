// 系统托盘 — 后台运行 + 快速操作
import { Tray, Menu, BrowserWindow, app, nativeImage } from 'electron'
import { join } from 'path'
import { applyBallSettingsFromConfig, setFloatingBallVisible } from './floatingBall'
import { loadConfig, saveConfig } from './config'

let tray: Tray | null = null

export function revealWorkspaceWindow(win: BrowserWindow | null) {
  if (!win || win.isDestroyed()) return
  try {
    if (win.isMinimized()) win.restore()
    // Windows 可能只闪烁被遮挡的窗口，短暂置顶后恢复原置顶状态。
    const wasOnTop = win.isAlwaysOnTop()
    if (!wasOnTop) win.setAlwaysOnTop(true)
    try {
      win.show()
      win.focus()
      win.moveTop()
    } finally {
      if (!wasOnTop && !win.isDestroyed()) win.setAlwaysOnTop(false)
    }
  } catch (e) {
    console.warn('无法将工作台恢复到前台', e)
  }
}

export function createTray(getMainWindow: () => BrowserWindow | null) {
  // 托盘图标：打包后从 extraResources，开发模式从项目 resources/
  const trayIconPath = app.isPackaged
    ? join(process.resourcesPath, 'tray-16.png')
    : join(__dirname, '../../resources/tray-16.png')
  let icon: Electron.NativeImage
  try {
    icon = nativeImage.createFromPath(trayIconPath)
    if (icon.isEmpty()) throw new Error('empty')
  } catch {
    // fallback: 从 exe 提取
    icon = nativeImage.createFromPath(app.getPath('exe')).resize({ width: 16, height: 16 })
  }

  tray = new Tray(icon)
  tray.setToolTip(app.getName())

  const revealMainWindow = () => revealWorkspaceWindow(getMainWindow())

  const updateMenu = () => {
    // 注意：不在此处捕获 win —— updateMenu 可能在主窗尚未就绪时执行，
    // 那样闭包里会永久持有 null，菜单项点了没反应。
    // 所有菜单项都在 click 时实时取窗口。
    const menu = Menu.buildFromTemplate([
      {
        label: `显示 ${app.getName()}`,
        click: () => revealMainWindow(),
      },
      {
        label: 'Hide',
        click: () => getMainWindow()?.hide(),
      },
      { type: 'separator' },
      {
        label: 'New Workspace',
        click: () => getMainWindow()?.webContents.send('socket:request', { id: 0, action: 'new_workspace', params: {} }),
      },
      { type: 'separator' },
      // B4：悬浮球控制入口必须放在托盘 —— 开启穿透后球本身点不到（右键菜单也失效），
      // 若只在球上提供开关就会把用户锁死在穿透模式里。
      {
        label: '悬浮球',
        submenu: [
          {
            label: '显示悬浮球',
            type: 'checkbox',
            id: 'ball-visible',
            checked: loadConfig().ballVisible !== false,
            click: (item) => {
              item.checked = setFloatingBallVisible(item.checked)
            },
          },
          { type: 'separator' },
          {
            label: '鼠标穿透',
            type: 'checkbox',
            checked: !!loadConfig().ballClickThrough,
            click: (item) => {
              try {
                const cfg = loadConfig()
                cfg.ballClickThrough = item.checked
                saveConfig(cfg)
                applyBallSettingsFromConfig()
              } catch {}
            },
          },
          {
            label: '免打扰',
            type: 'checkbox',
            checked: !!loadConfig().ballDoNotDisturb,
            click: (item) => {
              try {
                const cfg = loadConfig()
                cfg.ballDoNotDisturb = item.checked
                saveConfig(cfg)
                applyBallSettingsFromConfig()
              } catch {}
            },
          },
        ],
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          app.quit()
        },
      },
    ])
    menu.on('menu-will-show', () => {
      const item = menu.getMenuItemById('ball-visible')
      if (item) item.checked = loadConfig().ballVisible !== false
    })
    tray?.setContextMenu(menu)
  }

  updateMenu()

  // B4：菜单里的 checkbox（穿透/免打扰）读的是构建那一刻的 config，
  // 若不刷新，用户在设置面板改过之后托盘会显示过期状态。
  tray.on('right-click', () => {
    updateMenu()
    tray?.popUpContextMenu()
  })

  tray.on('click', revealMainWindow)
  tray.on('double-click', revealMainWindow)
}

export function setTrayUpdateProgress(state: { active: boolean; progress: number; installing?: boolean; version?: string }) {
  if (!tray) return
  try {
    if (!state.active) {
      tray.setToolTip(app.getName())
      return
    }
    const ver = state.version ? ` v${state.version}` : ''
    if (state.installing) {
      tray.setToolTip(`${app.getName()} — 正在静默更新${ver}…`)
    } else {
      const pct = Math.max(0, Math.min(100, Math.round(state.progress)))
      tray.setToolTip(`${app.getName()} — 正在下载更新${ver}（${pct}%）`)
    }
  } catch {}
}

export function destroyTray() {
  tray?.destroy()
  tray = null
}
