// 应用菜单：File / Edit / View / Window / Help
import { app, Menu, MenuItemConstructorOptions, BrowserWindow, dialog, shell } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

const RECENT_FILE = path.join(os.homedir(), '.ttmux', 'recent.json')
const MAX_RECENT = 10

interface RecentEntry {
  path: string
  name: string
  ts: number
}

function ensureDir() {
  try {
    fs.mkdirSync(path.dirname(RECENT_FILE), { recursive: true })
  } catch {}
}

export function loadRecent(): RecentEntry[] {
  try {
    if (fs.existsSync(RECENT_FILE)) {
      const data = JSON.parse(fs.readFileSync(RECENT_FILE, 'utf-8'))
      if (Array.isArray(data)) return data
    }
  } catch {}
  return []
}

export function saveRecent(list: RecentEntry[]) {
  ensureDir()
  try {
    fs.writeFileSync(RECENT_FILE, JSON.stringify(list, null, 2), 'utf-8')
  } catch {}
}

export function addRecent(folderPath: string) {
  if (!folderPath) return
  const list = loadRecent()
  const filtered = list.filter(e => e.path !== folderPath)
  const entry: RecentEntry = {
    path: folderPath,
    name: path.basename(folderPath) || folderPath,
    ts: Date.now(),
  }
  const next = [entry, ...filtered].slice(0, MAX_RECENT)
  saveRecent(next)
  return next
}

export function clearRecent() {
  saveRecent([])
}

async function openFolderDialog(win: BrowserWindow | null): Promise<string | null> {
  if (!win) return null
  const result = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
    title: 'Open Folder',
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
}

export function buildAppMenu(getWorkspaceWindow: () => BrowserWindow | null) {
  const sendToRenderer = (channel: string, ...args: unknown[]) => getWorkspaceWindow()?.webContents.send(channel, ...args)
  const recent = loadRecent()

  const recentSubmenu: MenuItemConstructorOptions[] = recent.length
    ? [
        ...recent.map(r => ({
          label: `${r.name}    ${r.path}`,
          click: () => {
            addRecent(r.path)
            sendToRenderer('menu:open-recent', r.path)
            buildAppMenu(getWorkspaceWindow) // 重建菜单刷新顺序
          },
        })),
        { type: 'separator' as const },
        {
          label: 'Clear Recent',
          click: () => {
            clearRecent()
            buildAppMenu(getWorkspaceWindow)
          },
        },
      ]
    : [{ label: 'No Recent Folders', enabled: false }]

  const mac = process.platform === 'darwin'
  const preferences: MenuItemConstructorOptions = {
    label: mac ? '设置…' : 'Settings', accelerator: 'CmdOrCtrl+,',
    click: () => sendToRenderer('menu:settings'),
  }
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ label: app.getName(), submenu: [
      { role: 'about' }, { type: 'separator' }, preferences, { type: 'separator' },
      { role: 'services' }, { type: 'separator' }, { role: 'hide' },
      { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ] } as MenuItemConstructorOptions] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Workspace',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: () => sendToRenderer('menu:new-workspace'),
        },
        { type: 'separator' },
        {
          label: 'Open Folder...',
          accelerator: 'CmdOrCtrl+O',
          click: async () => {
            const folder = await openFolderDialog(getWorkspaceWindow())
            if (folder) {
              addRecent(folder)
              sendToRenderer('menu:open-folder', folder)
              buildAppMenu(getWorkspaceWindow)
            }
          },
        },
        {
          label: 'Open Recent',
          submenu: recentSubmenu,
          toolTip: 'Open recent folder and resume Claude session (claude-internal -c)',
        },
        { type: 'separator' },
        {
          label: 'Split Horizontal',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => sendToRenderer('menu:split-horizontal'),
        },
        {
          label: 'Split Vertical',
          accelerator: 'CmdOrCtrl+Shift+E',
          click: () => sendToRenderer('menu:split-vertical'),
        },
        { type: 'separator' },
        ...(mac ? [] : [preferences, {type:'separator'} as const, {
          label:'Exit', accelerator:'Alt+F4', role:'quit' as const,
        }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Find',
          accelerator: 'CmdOrCtrl+F',
          click: () => sendToRenderer('menu:find'),
        },
        {
          label: 'Command Palette',
          accelerator: 'CmdOrCtrl+Shift+P',
          click: () => sendToRenderer('menu:command-palette'),
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle Sidebar',
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => sendToRenderer('menu:toggle-sidebar'),
        },
        {
          label: 'Toggle File Tree',
          accelerator: 'CmdOrCtrl+Shift+F',
          click: () => sendToRenderer('menu:toggle-files'),
        },
        {
          label: 'Toggle Diff View',
          accelerator: 'CmdOrCtrl+Shift+G',
          click: () => sendToRenderer('menu:toggle-diff'),
        },
        {
          label: 'Toggle Vault (Sessions)',
          accelerator: 'CmdOrCtrl+Shift+V',
          click: () => sendToRenderer('menu:toggle-vault'),
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'close' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          // T8：原先两项都指向 'https://github.com/' 占位地址，点了只会打开 GitHub 首页。
          // 改为打开随包分发的 README.md。
          label: `${app.getName()} 文档`,
          click: () => {
            const candidates = [
              path.join(app.getAppPath(), 'README.md'),
              path.join(process.resourcesPath || '', 'README.md'),
              path.join(app.getAppPath(), '..', 'README.md'),
            ]
            const found = candidates.find(p => { try { return fs.existsSync(p) } catch { return false } })
            if (found) {
              // 打包后 README 位于 app.asar 内部：fs 能读，但 shell.openPath 无法打开
              // （操作系统看不到 asar 内的虚拟路径）。先复制到临时目录再打开。
              if (found.includes('.asar')) {
                try {
                  const tmp = path.join(app.getPath('temp'), 'ttmux-README.md')
                  fs.writeFileSync(tmp, fs.readFileSync(found))
                  shell.openPath(tmp)
                } catch {
                  shell.openPath(path.dirname(found.split('.asar')[0]))
                }
              } else {
                shell.openPath(found)
              }
            } else {
              const win = getWorkspaceWindow()
              if (win) {
                dialog.showMessageBox(win, {
                  type: 'info',
                  title: 'Documentation',
                  message: '未找到本地文档',
                  detail: '请查看项目源码根目录中的 README.md。',
                  buttons: ['OK'],
                })
              }
            }
          },
        },
        {
          label: 'Open Config Folder',
          click: () => {
            // 比"Report an Issue"占位链接实用：直接打开配置目录便于排查与备份
            shell.openPath(path.join(os.homedir(), '.ttmux'))
          },
        },
        { type: 'separator' },
        {
          label: `关于 ${app.getName()} v${app.getVersion()}`,
          click: () => {
            const win = getWorkspaceWindow()
            if (win) {
              dialog.showMessageBox(win, {
                type: 'info',
                title: `关于 ${app.getName()}`,
                message: app.getName(),
                detail: `Version: ${app.getVersion()}\nElectron: ${process.versions.electron}\nNode: ${process.versions.node}\nChromium: ${process.versions.chrome}`,
                buttons: ['OK'],
              })
            }
          },
        },
      ],
    },
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}
