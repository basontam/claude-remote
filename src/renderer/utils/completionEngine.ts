// Tab 补全引擎：PATH 可执行文件 + Shell 内置命令 + 命令历史（持久化到 localStorage）
import { debug } from './debug'

export interface CompletionSuggestion {
  text: string
  type: 'command' | 'path' | 'history' | 'builtin'
}

const HISTORY_STORAGE_KEY = 'ttmux.completion.history'
const HISTORY_MAX = 500

// Shell 内置命令（PATH 里没有，但用户常用）
const SHELL_BUILTINS = [
  // 通用
  'cd', 'ls', 'dir', 'pwd', 'echo', 'cat', 'type', 'cls', 'clear', 'exit',
  'mkdir', 'rmdir', 'rm', 'del', 'cp', 'copy', 'mv', 'move', 'ren', 'rename',
  'grep', 'find', 'where', 'which',
  // PowerShell cmdlets (常用)
  'Get-ChildItem', 'Set-Location', 'Get-Content', 'Set-Content', 'Get-Process',
  'Stop-Process', 'Get-Service', 'Test-Path', 'New-Item', 'Remove-Item',
  'Get-Help', 'Get-Command', 'Select-Object', 'Where-Object', 'ForEach-Object',
  // 开发常用
  'git', 'npm', 'node', 'python', 'pip', 'docker', 'kubectl', 'curl',
  'ssh', 'scp', 'tail', 'head', 'less', 'more',
]

export class CompletionEngine {
  private commands: string[] = []
  private history: string[] = []
  private loaded: boolean = false

  constructor() {
    this.loadHistoryFromStorage()
  }

  // 从主进程获取 PATH 中的可执行文件列表
  async loadCommands(): Promise<void> {
    if (this.loaded) return
    if (window.ttmux?.completion?.getCommands) {
      try {
        const cmds = await window.ttmux.completion.getCommands()
        // 合并：PATH commands + Shell builtins，去重
        const merged = new Set<string>([...(cmds || []), ...SHELL_BUILTINS])
        this.commands = Array.from(merged).sort()
        debug('CompletionEngine', 'Loaded', this.commands.length, 'commands (PATH + builtins)')
      } catch (err) {
        console.error('[CompletionEngine] Failed to load commands:', err)
        this.commands = [...SHELL_BUILTINS]
      }
    } else {
      console.warn('[CompletionEngine] IPC not available, using builtins only')
      this.commands = [...SHELL_BUILTINS]
    }
    this.loaded = true
  }

  // 从 localStorage 加载历史
  private loadHistoryFromStorage(): void {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY)
      if (raw) {
        const arr = JSON.parse(raw)
        if (Array.isArray(arr)) this.history = arr.slice(0, HISTORY_MAX)
      }
    } catch {}
  }

  // 持久化历史到 localStorage
  private saveHistoryToStorage(): void {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(this.history))
    } catch {}
  }

  // 添加历史命令
  addHistory(cmd: string): void {
    const trimmed = cmd.trim()
    if (!trimmed) return
    // 去重，最新的放前面
    this.history = [trimmed, ...this.history.filter(h => h !== trimmed)].slice(0, HISTORY_MAX)
    this.saveHistoryToStorage()
  }

  // 根据当前输入获取补全建议
  getSuggestions(input: string, maxResults: number = 20): CompletionSuggestion[] {
    if (!input.trim()) return []
    const lower = input.toLowerCase()
    const results: CompletionSuggestion[] = []
    const seen = new Set<string>()

    const push = (text: string, type: CompletionSuggestion['type']) => {
      if (seen.has(text) || text === input) return
      seen.add(text)
      results.push({ text, type })
    }

    // 优先从历史中匹配
    for (const h of this.history) {
      if (h.toLowerCase().startsWith(lower)) push(h, 'history')
      if (results.length >= maxResults) return results
    }

    // 然后从 PATH 命令 + builtins 匹配
    for (const cmd of this.commands) {
      if (cmd.toLowerCase().startsWith(lower)) {
        push(cmd, SHELL_BUILTINS.includes(cmd) ? 'builtin' : 'command')
      }
      if (results.length >= maxResults) return results
    }

    return results
  }

  // 获取最佳单条建议（用于 inline suggestion）
  // index: 候选索引（用于 Shift+Tab 循环切换）
  getBestSuggestion(input: string, index: number = 0): string | null {
    const list = this.getSuggestions(input, 20)
    if (list.length === 0) return null
    const i = ((index % list.length) + list.length) % list.length
    return list[i].text
  }

  // 获取候选数量
  countSuggestions(input: string): number {
    return this.getSuggestions(input, 20).length
  }

  // 调试：返回当前数据规模
  getStats(): { commands: number; history: number } {
    return { commands: this.commands.length, history: this.history.length }
  }
}

// 全局单例
export const completionEngine = new CompletionEngine()
