// Agent 检测 — 通过终端输出内容匹配 AI 编码代理
// 检测 "waiting for input" 类型的提示

const ANSI_CONTROL = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g

const AGENT_PATTERNS: [RegExp, string][] = [
  [/\bclaude(?:\s+code)?\s+is\s+waiting\s+for\s+(?:your\s+)?input\b|\bwaiting\s+for\s+your\s+input\b/i, 'Claude Code'],
  [/codex.*\$\s*$/m, 'Codex'],
  [/gemini.*waiting|gemini>.*$/im, 'Gemini'],
  [/copilot.*waiting/i, 'Copilot'],
  [/codebuddy.*waiting/i, 'CodeBuddy'],
  [/opencode.*\$|opencode>.*$/im, 'OpenCode'],
  [/amp.*waiting/i, 'Amp'],
  [/cursor.*waiting/i, 'Cursor'],
  [/rovo.*waiting/i, 'Rovo Dev'],
  [/factory.*waiting/i, 'Factory'],
  [/qoder.*waiting/i, 'Qoder'],
]

// Codex 权限请求检测模式 — 必须严格匹配 Codex TUI 的审批提示格式
// Codex 审批提示特征：包含工具名 (shell_command / apply_patch / file_write) + 选项格式
const CODEX_APPROVAL_PATTERNS: RegExp[] = [
  // Codex 特有的 "Allow <tool_name>" 格式（tool_name 含下划线是 Codex 特征）
  /\bAllow\s+(shell_command|apply_patch|file_write|file_read)\b/,
  // Codex TUI 选项行：(y)es  (n)o  (a)lways —— 注意 Codex 用的是括号包裹单字母
  /\(y\)es\s+\(n\)o\s+\(a\)lways/,
  // Codex 审批带 box-drawing 字符的 UI
  /[┌│└╭│╰].*\b(allow|deny|approve)\b/i,
]

// 节流：每个 pane 每 5 秒最多触发一次
const lastNotifyTime = new Map<string, number>()
const THROTTLE_MS = 5000

export function detectAgent(data: string, paneId: number): string | null {
  const clean = data.replace(ANSI_CONTROL, '')
  for (const [pattern, name] of AGENT_PATTERNS) {
    if (pattern.test(clean)) {
      const key = `${paneId}:${name}`
      const now = Date.now()
      const last = lastNotifyTime.get(key) || 0
      if (now - last < THROTTLE_MS) return null
      lastNotifyTime.set(key, now)
      return name
    }
  }
  return null
}

// 检测 Codex 权限请求 — 返回匹配的提示文本
// 只在严格匹配 Codex 特有格式时触发，避免误识别 npm/pip/git 的 y/n 提示
export function detectCodexApproval(data: string, paneId: number): string | null {
  // 先去除 ANSI 颜色码再匹配
  const clean = data.replace(/\x1b\[[0-9;]*m/g, '')
  for (const pattern of CODEX_APPROVAL_PATTERNS) {
    const match = clean.match(pattern)
    if (match) {
      const key = `${paneId}:codex-approval`
      const now = Date.now()
      const last = lastNotifyTime.get(key) || 0
      if (now - last < THROTTLE_MS) return null
      lastNotifyTime.set(key, now)
      // 提取匹配上下文
      const idx = clean.indexOf(match[0])
      const start = Math.max(0, idx - 20)
      const end = Math.min(clean.length, idx + match[0].length + 40)
      return clean.slice(start, end).trim()
    }
  }
  return null
}
