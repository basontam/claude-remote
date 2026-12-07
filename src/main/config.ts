// 配置文件管理 — ~/.ttmux/config.json
import { ipcMain, nativeTheme, BrowserWindow } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { homedir } from 'os'

const CONFIG_DIR = join(homedir(), '.ttmux')
const CONFIG_FILE = join(CONFIG_DIR, 'config.json')

export interface Config {
  fontFamily: string
  fontSize: number
  lineHeight: number
  cursorBlink: boolean
  cursorStyle: 'block' | 'underline' | 'bar'
  shell: string
  theme: string
  enableNotifications: boolean
  notificationSound: boolean
  customCommands?: CustomCommand[]
  mcpServers?: McpServer[]
  claudeConfigDirs?: Record<string,string>
  ttmuxExecutable?: string
  newSessionClaude?: 'ask' | 'always' | 'never'
  newSessionHost?: string
  updateServerUrl?: string
  floatingBallPosition?: { x: number; y: number }
  // B4：悬浮球（桌宠）设置
  ballVisible?: boolean               // 是否显示悬浮球（默认 true，关闭后重启保持隐藏）
  ballShape?: 'A' | 'B'               // 悬浮球显示样式
  ballDoNotDisturb?: boolean          // 免打扰：只涨角标不弹审批卡
  ballDndStart?: string               // 免打扰时段起 'HH:MM'，与 End 同为空表示全天生效
  ballDndEnd?: string                 // 免打扰时段止 'HH:MM'
  ballClickThrough?: boolean          // 鼠标穿透：球变纯展示，不挡下层窗口
  ballSize?: 64 | 96 | 128            // 球体尺寸档位
  // V6-3：Quake 模式全局热键（空字符串 = 关闭；undefined = 用默认 Alt+Space）
  quakeHotkey?: string
  // 会话模式：任务完成后自动折叠思考、工具调用与中间过渡说明（默认 true）
  autoCollapseWorkDetails?: boolean
  // 用户绑定的 Claude 工作区路径（点击会话「+ → 选择工作区」直达该目录）
  claudeWorkspacePath?: string
  claudeWorkspaceScope?: 'remote' | 'local' | ''
}

export interface CustomCommand {
  id: string
  name: string
  command: string
  description?: string
  tags?: string[]
}

export interface McpServer {
  name: string
  command: string
  args?: string[]
  enabled: boolean
}

const DEFAULT_CONFIG: Config = {
  fontFamily: process.platform === 'darwin' ? 'Menlo, Monaco, monospace' : '"Cascadia Code", "Microsoft YaHei", Consolas, monospace',
  fontSize: 14,
  lineHeight: 1.2,
  cursorBlink: true,
  cursorStyle: 'block',
  shell: 'auto',
  theme: 'dark',
  enableNotifications: true,
  notificationSound: false,
  customCommands: [],
  mcpServers: [],
  updateServerUrl: '',
  ballVisible: true,
  ballDoNotDisturb: false,
  ballClickThrough: false,
  ballSize: 64,
  autoCollapseWorkDetails: true,
  claudeWorkspacePath: '',
  claudeWorkspaceScope: '',
}

function ensureConfigDir() {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
}

export function loadConfig(): Config {
  try {
    ensureConfigDir()
    if (!existsSync(CONFIG_FILE)) {
      const initial = process.platform === 'darwin' ? { ...DEFAULT_CONFIG, theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' } : DEFAULT_CONFIG
      writeFileSync(CONFIG_FILE, JSON.stringify(initial, null, 2), 'utf-8')
      return initial
    }
    const raw = readFileSync(CONFIG_FILE, 'utf-8')
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) }
  } catch (e) {
    console.error('Failed to load config:', e)
    return DEFAULT_CONFIG
  }
}

export function saveConfig(config: Partial<Config>): void {
  try {
    ensureConfigDir()
    const current = loadConfig()
    const merged = { ...current, ...config }
    writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf-8')
  } catch (e) {
    console.error('Failed to save config:', e)
  }
}

export function setupConfigIPC(applyBallSettings: () => void, onConfigSaved?: (config: Partial<Config>) => void) {
  ipcMain.handle('config:load', () => loadConfig())
  ipcMain.handle('config:save', (_event, config: Partial<Config>) => {
    saveConfig(config)
    onConfigSaved?.(config)
    if(config.theme==='dark' || config.theme==='light'){
      nativeTheme.themeSource=config.theme
      if (process.platform !== 'darwin') BrowserWindow.fromWebContents(_event.sender)?.setBackgroundColor(config.theme==='dark'?'#19191a':'#ffffff')
    }
    // MCP 联动：同步写入 Claude Code settings.json
    if (config.mcpServers) {
      syncMcpToClaudeSettings(config.mcpServers)
    }
    // B4：悬浮球设置联动 —— 穿透/尺寸需立即作用于窗口，否则要重启才生效。
    if ('theme' in config || 'ballVisible' in config || 'ballShape' in config || 'ballClickThrough' in config || 'ballSize' in config ||
        'ballDoNotDisturb' in config || 'ballDndStart' in config || 'ballDndEnd' in config) {
      applyBallSettings()
    }
    return loadConfig()
  })
  ipcMain.handle('config:path', () => CONFIG_FILE)

  // ─── Memories (语义分类记忆) ───
  ipcMain.handle('memories:load', (_event, cwd?: string) => loadMemories(cwd))
  ipcMain.handle('memories:save', (_event, memories: MemoryItem[], cwd?: string) => saveMemories(memories, cwd))

  // ─── Prompts (提示词库) ───
  ipcMain.handle('prompts:load', () => loadPrompts())
  ipcMain.handle('prompts:save', (_event, prompts: PromptItem[]) => savePrompts(prompts))
}

// ─── MCP 联动 Claude Code settings.json ───
function syncMcpToClaudeSettings(mcpServers: McpServer[]) {
  const home = homedir()
  const candidates = [
    join(home, '.claude-internal', 'settings.json'),
    join(home, '.claude', 'settings.json'),
  ]
  for (const fp of candidates) {
    try {
      if (!existsSync(fp)) continue
      const content = readFileSync(fp, 'utf-8')
      const settings = JSON.parse(content)
      // 转换为 Claude Code 的 mcpServers 格式
      const claudeMcp: Record<string, any> = {}
      for (const srv of mcpServers) {
        if (!srv.enabled) continue
        claudeMcp[srv.name] = {
          command: srv.command,
          args: srv.args || [],
        }
      }
      settings.mcpServers = claudeMcp
      writeFileSync(fp, JSON.stringify(settings, null, 2), 'utf-8')
      break // 只写第一个找到的
    } catch {}
  }
}

// ─── 语义分类记忆系统 ───
export type MemoryType = 'instruction' | 'fact' | 'preference' | 'context' | 'observation' | 'decision' | 'rule' | 'snippet'

export interface MemoryItem {
  id: string
  type: MemoryType
  content: string
  tags?: string[]
  createdAt: number
  updatedAt: number
  project?: string  // 项目路径，为空则为全局
}

function getMemoryFile(cwd?: string): string {
  if (cwd) {
    // 项目级记忆存在项目目录下
    const projMemFile = join(cwd, '.ttmux-memories.json')
    return projMemFile
  }
  return join(CONFIG_DIR, 'memories.json')
}

function loadMemories(cwd?: string): MemoryItem[] {
  try {
    ensureConfigDir()
    const files: string[] = []
    // 全局记忆
    const globalFile = join(CONFIG_DIR, 'memories.json')
    if (existsSync(globalFile)) files.push(globalFile)
    // 项目记忆
    if (cwd) {
      const projFile = join(cwd, '.ttmux-memories.json')
      if (existsSync(projFile)) files.push(projFile)
    }
    const all: MemoryItem[] = []
    for (const fp of files) {
      try {
        const raw = readFileSync(fp, 'utf-8')
        const items = JSON.parse(raw)
        if (Array.isArray(items)) all.push(...items)
      } catch {}
    }
    return all.sort((a, b) => b.updatedAt - a.updatedAt)
  } catch {
    return []
  }
}

function saveMemories(memories: MemoryItem[], cwd?: string): void {
  try {
    ensureConfigDir()
    const global = memories.filter(m => !m.project)
    const project = memories.filter(m => !!m.project)

    // 保存全局记忆
    const globalFile = join(CONFIG_DIR, 'memories.json')
    writeFileSync(globalFile, JSON.stringify(global, null, 2), 'utf-8')

    // 保存项目记忆
    if (cwd && project.length > 0) {
      const projFile = join(cwd, '.ttmux-memories.json')
      writeFileSync(projFile, JSON.stringify(project, null, 2), 'utf-8')
    }
  } catch {}
}

// ─── Prompt 库 ───
export interface PromptItem {
  id: string
  name: string
  content: string
  category: string
  tags?: string[]
  createdAt: number
}

function loadPrompts(): PromptItem[] {
  try {
    ensureConfigDir()
    const fp = join(CONFIG_DIR, 'prompts.json')
    if (!existsSync(fp)) return []
    const raw = readFileSync(fp, 'utf-8')
    return JSON.parse(raw) || []
  } catch {
    return []
  }
}

function savePrompts(prompts: PromptItem[]): void {
  try {
    ensureConfigDir()
    const fp = join(CONFIG_DIR, 'prompts.json')
    writeFileSync(fp, JSON.stringify(prompts, null, 2), 'utf-8')
  } catch {}
}
