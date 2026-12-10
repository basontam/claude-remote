// 文件系统 IPC — 提供给渲染进程的文件浏览能力
import { ipcMain, dialog, BrowserWindow } from 'electron'
import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'fs'
import { join, basename, resolve, relative, isAbsolute, dirname, parse } from 'path'
import { homedir } from 'os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { loadSession } from './session'
import { loadConfig } from './config'

const executeFile = promisify(execFile)
const gitJobs = new Map<string, Promise<string>>()
const branchQueries = new Map<string, Promise<string>>()

// 同一仓库保持请求顺序，例如暂存之后立即提交。其他仓库可以独立运行。
function runGit(cwd: string, args: string[], timeout: number, maxBuffer = 1024 * 1024): Promise<string> {
  if (typeof cwd !== 'string') return Promise.reject(new Error('工作目录无效'))
  const key = resolve(cwd)
  if (['push', 'pull', 'add', 'commit'].includes(args[0])) branchQueries.delete(key)
  const start = async () => {
    const command = executeFile('git', args, { cwd, timeout, maxBuffer, encoding: 'utf8', windowsHide: true })
    command.child.stdin?.end()
    return (await command).stdout
  }
  const previous = gitJobs.get(key)
  const job = (previous ? previous.then(start, start) : start())
    .finally(() => { if (gitJobs.get(key) === job) gitJobs.delete(key) })
  gitJobs.set(key, job)
  return job
}

// ─── H-1 路径白名单（防渲染端被攻破后读取全盘）───

/**
 * 允许访问的根目录集合。来源：
 *  1. 所有 workspace 的 cwd（session.json，App.tsx 在 workspaces 变化时即时落盘）
 *  2. ~/.ttmux（截图粘贴、日志等自有数据）
 *  3. ~/.claude* （CLAUDE.md / Vault 会话读取需要）
 *  4. 用户通过 fs:pickDir 主动选择的目录（运行时追加）
 * 用 Set 缓存，session:save 时由 refreshAllowedRoots() 更新，避免每次读盘。
 */
let allowedRoots: string[] = []
const runtimeGrantedRoots = new Set<string>()
const previewGrants = new Map<string, [string, string]>()

export function grantedPreviewPath(file: string): string | undefined {
  if (!isAbsolute(file)) return
  const normalized = resolve(file)
  if (process.platform === 'win32' ? normalized.toLowerCase() !== file.toLowerCase() : normalized !== file) return
  for (const [selected, canonical] of previewGrants.values()) {
    for (const base of [selected, canonical]) {
      const rel = relative(base, normalized)
      if (rel && !isAbsolute(rel) && !rel.split(/[\\/]/).includes('..')) return join(canonical, rel)
    }
  }
}
// 用户通过文件树实际浏览过的目录（仅授权其直属文件的读取，不含子树递归）
const browsedDirs = new Set<string>()

function normalizeRoot(p: string): string {
  // Windows 大小写不敏感，统一小写比较，防大小写变体绕过
  return resolve(p).toLowerCase()
}

export function refreshAllowedRoots(): void {
  const home = homedir()
  const roots = new Set<string>()

  roots.add(normalizeRoot(join(home, '.ttmux')))
  roots.add(normalizeRoot(join(home, '.claude')))
  roots.add(normalizeRoot(join(home, '.claude-internal')))
  roots.add(normalizeRoot(join(home, '.codex')))
  roots.add(normalizeRoot(join(home, '.gemini')))

  try {
    const session = loadSession()
    for (const ws of session?.workspaces ?? []) {
      if (ws.cwd) roots.add(normalizeRoot(ws.cwd))
      for (const pane of ws.panes ?? []) {
        if (!pane.cwd || !isAbsolute(pane.cwd) || dirname(pane.cwd)===pane.cwd) continue
        const localDirectory = pane.type==='terminal' && !pane.remote &&
          (process.platform!=='win32' || parse(pane.cwd).root.length>=2)
        if (pane.remote?.claudeSessionId || localDirectory) {
          roots.add(normalizeRoot(pane.cwd))
        }
      }
    }
  } catch {
    // session 读取失败不应导致白名单为空而全盘拒绝
  }

  try {
    const cfg = loadConfig()
    const bound = (cfg.claudeWorkspacePath || '').trim()
    if (
      bound &&
      cfg.claudeWorkspaceScope !== 'remote' &&
      isAbsolute(bound) &&
      (process.platform !== 'win32' || parse(bound).root.length >= 2) &&
      dirname(bound) !== bound &&
      !/^\/(?:workspace|opt\/claude-code\/workspace)(?:\/|$)/.test(bound)
    ) {
      roots.add(normalizeRoot(bound))
    }
  } catch {
    // 配置读取失败不影响白名单初始化
  }

  for (const r of runtimeGrantedRoots) roots.add(r)

  allowedRoots = [...roots]
}

/** 用户主动通过对话框选目录 → 运行时授权（含其子树） */
export function grantRuntimeRoot(dir: string): void {
  const key = normalizeRoot(dir)
  runtimeGrantedRoots.add(key)
  const selected = resolve(dir)
  try { previewGrants.set(key, [selected, realpathSync.native(selected)]) } catch { previewGrants.delete(key) }
  refreshAllowedRoots()
}

/** 硬拦的系统敏感目录（即使是 workspace 祖先链也不放行） */
const SENSITIVE_DIRS = [
  'c:\\windows', 'c:\\program files', 'c:\\program files (x86)',
  'c:\\programdata', 'c:\\$recycle.bin',
]

function isSensitive(p: string): boolean {
  return SENSITIVE_DIRS.some(d => p === d || p.startsWith(d + '\\'))
}

/**
 * 校验 target 是否位于任一白名单根目录内。
 * 用 path.relative 而非 startsWith —— 后者会让 C:\proj-evil 误匹配 C:\proj 前缀。
 */
function isPathAllowed(target: string): boolean {
  if (allowedRoots.length === 0) refreshAllowedRoots()
  const t = normalizeRoot(target)
  const inRoots = allowedRoots.some(base => {
    if (t === base) return true
    const rel = relative(base, t)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })
  if (inRoots) return true
  // 放行「用户已通过文件树浏览过的目录」的直属文件（不含其子目录），
  // 使「向上导航后点开文件预览」可用，同时不等于放开整盘。
  const parent = normalizeRoot(dirname(t))
  return browsedDirs.has(parent) && !isSensitive(parent)
}

/**
 * 目录浏览的宽松校验：除白名单子树外，额外允许 workspace 的「祖先目录链」。
 * 原因：FileTreePane 的「上一级」按钮（goUp）需要能向上导航，
 * 若只允许子树，用户点一次上一级就得到空列表 —— 安全加固反而弄坏功能。
 * 只放行「列目录 / stat」这类元数据操作；读文件内容仍走 isPathAllowed。
 */
function isDirListingAllowed(target: string): boolean {
  const t = normalizeRoot(target)
  if (isSensitive(t)) return false
  if (isPathAllowed(t)) return true
  // 是否为任一白名单根的祖先（即 base 在 t 之内）
  return allowedRoots.some(base => {
    const rel = relative(t, base)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })
}

/** 校验失败时抛错，错误信息不回显完整路径（避免信息泄露给被注入的渲染端） */
function assertPathAllowed(target: string): string {
  const safePath = resolve(target)
  if (!isPathAllowed(safePath)) {
    console.warn(`[FS] blocked out-of-scope access: ${safePath}`)
    throw new Error('Access denied: path is outside allowed workspace directories')
  }
  return safePath
}

export function setupFileSystemIPC() {
  refreshAllowedRoots()
  // 获取主目录
  ipcMain.handle('fs:home', () => homedir())

  // 选择目录对话框
  ipcMain.handle('fs:pickDir', async () => {
    const win = BrowserWindow.getFocusedWindow()
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    // 用户主动选择即视为授权，加入白名单（否则新目录的文件树/预览会被拦）
    grantRuntimeRoot(result.filePaths[0])
    return result.filePaths[0]
  })
  // 读取目录
  ipcMain.handle('fs:readDir', (_event, dirPath: string) => {
    const safePath = resolve(dirPath)
    // 目录列举用宽松规则（允许向上导航到 workspace 祖先），但拦系统敏感目录
    if (!isDirListingAllowed(safePath)) {
      throw Error('此目录尚未授权浏览，请点击“选择目录”打开。')
    }
    // 用户已通过文件树浏览到此目录 → 授权读取该目录内的文件（不含子目录递归），
    // 使「向上导航后点开文件预览」可用，同时不放开整盘。
    browsedDirs.add(normalizeRoot(safePath))
    try {
      const entries = readdirSync(safePath,{withFileTypes:true}).map(entry=>({
        name:entry.name,path:join(safePath,entry.name),isDir:entry.isDirectory(),
        unsupported:!entry.isFile() && !entry.isDirectory(),
      }))
      return entries
    } catch (e: any) {
      throw Error('读取本地目录失败：'+e.message)
    }
  })

  // 读取文件内容
  ipcMain.handle('fs:readFile', (_event, filePath: string) => {
    let safePath: string
    try {
      safePath = assertPathAllowed(filePath)
    } catch (e: any) {
      return `Error reading file: ${e.message}`
    }
    try {
      return readFileSync(safePath, 'utf-8')
    } catch (e: any) {
      return `Error reading file: ${e.message}`
    }
  })

  // 读取二进制文件 (返回 Uint8Array, 用于 xlsx/pdf/图片)
  ipcMain.handle('fs:readFileBuffer', (_event, filePath: string) => {
    const safePath = assertPathAllowed(filePath)
    try {
      const buf = readFileSync(safePath)
      return new Uint8Array(buf)
    } catch (e: any) {
      throw new Error(`Failed to read: ${e.message}`)
    }
  })

  // 文件统计 (大小、修改时间)
  ipcMain.handle('fs:stat', (_event, filePath: string) => {
    const safePath = resolve(filePath)
    // stat 只暴露元数据（大小/时间），与目录列举同级，用宽松规则
    // 否则向上导航后文件树无法显示条目信息
    if (!isDirListingAllowed(safePath)) return null
    try {
      const st = statSync(safePath)
      return {
        size: st.size,
        mtime: st.mtimeMs,
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
      }
    } catch {
      return null
    }
  })

  // 查询和写入都在子进程中运行，主进程可以继续响应输入、窗口及其他 IPC。
  ipcMain.handle('fs:gitDiff', (_event, cwd: string) =>
    runGit(cwd, ['diff', '--no-color', '-U3', 'HEAD'], 8000, 10 * 1024 * 1024).catch(() => ''))

  ipcMain.handle('fs:gitStatus', (_event, cwd: string) =>
    runGit(cwd, ['status', '--porcelain'], 5000).catch(() => ''))

  ipcMain.handle('fs:gitBranch', (_event, cwd: string) => {
    if (typeof cwd !== 'string') return ''
    const key = resolve(cwd)
    const existing = branchQueries.get(key)
    if (existing) return existing
    const query = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000)
      .then(output => output.trim(), () => '')
      .finally(() => { if (branchQueries.get(key) === query) branchQueries.delete(key) })
    branchQueries.set(key, query)
    return query
  })

  ipcMain.handle('fs:gitLog', async (_event, cwd: string, count: number = 50) => {
    try {
      const output = await runGit(cwd, ['log', '--oneline', '--format=%H|%h|%s|%an|%ar', `-${count}`], 8000)
      return output.trim().split('\n').filter(Boolean).map(line => {
        const [hash, short, message, author, time] = line.split('|')
        return { hash, short, message, author, time }
      })
    } catch {
      return []
    }
  })

  ipcMain.handle('fs:gitBranchList', async (_event, cwd: string) => {
    try {
      const output = await runGit(cwd, ['branch', '-a', '--format=%(refname:short)|%(HEAD)'], 5000)
      return output.trim().split('\n').filter(Boolean).map(line => {
        const [name, isCurrent] = line.split('|')
        return { name: name.trim(), current: isCurrent.trim() === '*' }
      })
    } catch {
      return []
    }
  })

  ipcMain.handle('fs:gitPush', async (_event, cwd: string) => {
    try {
      const out = await runGit(cwd, ['push'], 60000)
      return { ok: true, output: out.trim() || 'Pushed.' }
    } catch (e: any) {
      const msg = (e.stderr || e.stdout || e.message || '').toString().trim()
      return { ok: false, error: msg || 'push failed' }
    }
  })

  ipcMain.handle('fs:gitPull', async (_event, cwd: string) => {
    try {
      const out = await runGit(cwd, ['pull', '--ff-only'], 60000)
      return { ok: true, output: out.trim() || 'Pulled.' }
    } catch (e: any) {
      const msg = (e.stderr || e.stdout || e.message || '').toString().trim()
      return { ok: false, error: msg || 'pull failed' }
    }
  })

  ipcMain.handle('fs:gitAdd', async (_event, cwd: string, files: string[]) => {
    try {
      if (!Array.isArray(files) || files.length === 0) return { error: 'no files specified' }
      await runGit(cwd, ['add', '--', ...files], 5000)
      return true
    } catch (e: any) {
      return { error: e.message }
    }
  })

  ipcMain.handle('fs:gitCommit', async (_event, cwd: string, message: string) => {
    try {
      if (!message || !message.trim()) return { error: 'empty commit message' }
      await runGit(cwd, ['commit', '-m', message], 10000)
      return true
    } catch (e: any) {
      return { error: e.message }
    }
  })

  // 读取 CLAUDE.md 文件（项目级 + 全局）
  ipcMain.handle('fs:readMemory', (_event, cwd: string) => {
    const results: { type: string; path: string; content: string }[] = []
    const home = homedir()

    // 项目级 CLAUDE.md
    if (cwd) {
      const projectMd = join(cwd, 'CLAUDE.md')
      try {
        if (existsSync(projectMd)) {
          results.push({ type: 'project', path: projectMd, content: readFileSync(projectMd, 'utf-8') })
        }
      } catch {}
    }

    // 全局 CLAUDE.md
    const globalPaths = [
      join(home, '.claude-internal', 'CLAUDE.md'),
      join(home, '.claude', 'CLAUDE.md'),
    ]
    for (const gp of globalPaths) {
      try {
        if (existsSync(gp)) {
          results.push({ type: 'global', path: gp, content: readFileSync(gp, 'utf-8') })
          break
        }
      } catch {}
    }

    return results
  })

  // 写入 CLAUDE.md 文件
  ipcMain.handle('fs:writeMemory', (_event, filePath: string, content: string) => {
    try {
      // 写操作同样受白名单约束（比读取更敏感）
      const safePath = assertPathAllowed(filePath)
      // 仅允许写 .md / .json 记忆文件，防越权改写工程内任意源码
      if (!/\.(md|json)$/i.test(safePath)) {
        return { error: 'Only .md / .json files can be written here' }
      }
      const dir = require('path').dirname(safePath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      writeFileSync(safePath, content, 'utf-8')
      return true
    } catch (e: any) {
      return { error: e.message }
    }
  })
}
