// Vault — 扫描本地多个 AI Agent 的会话历史
// 支持：Claude Code, OpenCode, Codex, Gemini, Copilot
import { ipcMain } from 'electron'
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join, resolve, normalize, sep } from 'path'
import { homedir } from 'os'

export interface VaultSession {
  agent: 'claude' | 'opencode' | 'codex' | 'gemini' | 'copilot' | 'other'
  agentDisplay: string         // "Claude Code", "OpenCode" ...
  agentVariant?: string        // 具体变体：'claude' | 'claude-internal' | 'codex' | 'codex-internal'
  sessionId: string            // 文件名（去后缀）
  filePath: string
  cwd: string                  // 该会话所在的工作目录
  title: string                // 第一条 user 消息（截断）
  createdAt: number            // mtime ms
  updatedAt: number
  messageCount: number
}

const HOME = homedir()

function decodeProjectName(encoded: string): string {
  // Claude 编码：cwd 中非字母数字 → '-'
  // 反编码不能完美还原，只能近似（连续 -- 可能来自 :\）
  if (/^[A-Za-z]--/.test(encoded)) {
    // C--Users-example-user-示例项目 → C:\Users\example-user\示例项目（粗略）
    return encoded[0] + ':\\' + encoded.slice(3).replace(/-/g, '\\')
  }
  // Unix: -Users-xxx → /Users/xxx
  return '/' + encoded.replace(/^-/, '').replace(/-/g, '/')
}

function readFirstUserMessage(filePath: string): string {
  try {
    const content = readFileSync(filePath, 'utf-8')
    const lines = content.split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const obj = JSON.parse(line)
        if (obj.type === 'user' || obj.role === 'user') {
          const msg = obj.message?.content || obj.content
          if (typeof msg === 'string') return msg.slice(0, 100)
          if (Array.isArray(msg)) {
            for (const part of msg) {
              if (part.type === 'text' && part.text) return part.text.slice(0, 100)
              if (typeof part === 'string') return part.slice(0, 100)
            }
          }
        }
      } catch {}
    }
  } catch {}
  return '(no title)'
}

// 从 jsonl 文件读取第一个含 cwd 字段的行（Claude Code 格式），得到精确工作目录
function readSessionCwd(filePath: string): string | null {
  try {
    const content = readFileSync(filePath, 'utf-8')
    const lines = content.split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const obj = JSON.parse(line)
        if (typeof obj.cwd === 'string' && obj.cwd) return obj.cwd
      } catch {}
    }
  } catch {}
  return null
}

function countLines(filePath: string): number {
  try {
    return readFileSync(filePath, 'utf-8').split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}

function scanClaudeSessions(): VaultSession[] {
  const sessions: VaultSession[] = []
  const dirs: Array<{ path: string; variant: string; display: string }> = [
    { path: join(HOME, '.claude', 'projects'), variant: 'claude', display: 'Claude Code' },
    { path: join(HOME, '.claude-internal', 'projects'), variant: 'claude-internal', display: 'Claude Code Internal' },
  ]
  for (const { path: projectsDir, variant, display } of dirs) {
    if (!existsSync(projectsDir)) continue
    try {
      const projects = readdirSync(projectsDir)
      for (const proj of projects) {
        const projDir = join(projectsDir, proj)
        try {
          if (!statSync(projDir).isDirectory()) continue
          const fallbackCwd = decodeProjectName(proj)
          const files = readdirSync(projDir).filter(f => f.endsWith('.jsonl'))
          for (const f of files) {
            const fp = join(projDir, f)
            try {
              const st = statSync(fp)
              if (st.size === 0) continue
              const sessionId = f.replace(/\.jsonl$/, '')
              const accurateCwd = readSessionCwd(fp) || fallbackCwd
              sessions.push({
                agent: 'claude',
                agentDisplay: display,
                agentVariant: variant,
                sessionId,
                filePath: fp,
                cwd: accurateCwd,
                title: readFirstUserMessage(fp),
                createdAt: st.birthtimeMs || st.mtimeMs,
                updatedAt: st.mtimeMs,
                messageCount: countLines(fp),
              })
            } catch {}
          }
        } catch {}
      }
    } catch {}
  }
  return sessions
}

function scanOpenCodeSessions(): VaultSession[] {
  const sessions: VaultSession[] = []
  const dir = join(HOME, '.opencode', 'sessions')
  if (!existsSync(dir)) return sessions
  try {
    const files = readdirSync(dir).filter(f => f.endsWith('.json') || f.endsWith('.jsonl'))
    for (const f of files) {
      const fp = join(dir, f)
      try {
        const st = statSync(fp)
        if (st.size === 0) continue
        sessions.push({
          agent: 'opencode',
          agentDisplay: 'OpenCode',
          sessionId: f.replace(/\.(jsonl?|json)$/, ''),
          filePath: fp,
          cwd: '',
          title: readFirstUserMessage(fp),
          createdAt: st.birthtimeMs || st.mtimeMs,
          updatedAt: st.mtimeMs,
          messageCount: countLines(fp),
        })
      } catch {}
    }
  } catch {}
  return sessions
}

function scanCodexSessions(): VaultSession[] {
  const sessions: VaultSession[] = []
  const dirs: Array<{ path: string; variant: string }> = [
    { path: join(HOME, '.codex', 'sessions'), variant: 'codex' },
    { path: join(HOME, '.codex-internal', 'sessions'), variant: 'codex-internal' },
  ]
  for (const { path: dir, variant } of dirs) {
    if (!existsSync(dir)) continue
    try {
      const files = readdirSync(dir, { recursive: true } as any) as string[]
      for (const f of files) {
        if (!f.endsWith('.jsonl') && !f.endsWith('.json')) continue
        const fp = join(dir, f as string)
        try {
          const st = statSync(fp)
          if (!st.isFile() || st.size === 0) continue
          // 从文件名中提取 session UUID（rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl）
          const fileName = (f as string).split(/[\\/]/).pop() || ''
          const uuidMatch = fileName.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)
          const sessionId = uuidMatch ? uuidMatch[1] : fileName.replace(/\.(jsonl?|json)$/, '').replace(/[\\/]/g, '_')
          // 尝试读取 cwd
          const sessionCwd = readCodexSessionCwdFromFile(fp)
          sessions.push({
            agent: 'codex',
            agentDisplay: variant === 'codex-internal' ? 'Codex Internal' : 'Codex',
            agentVariant: variant,
            sessionId,
            filePath: fp,
            cwd: sessionCwd,
            title: readFirstUserMessage(fp),
            createdAt: st.birthtimeMs || st.mtimeMs,
            updatedAt: st.mtimeMs,
            messageCount: countLines(fp),
          })
        } catch {}
      }
    } catch {}
  }
  return sessions
}

function scanGeminiSessions(): VaultSession[] {
  const sessions: VaultSession[] = []
  const dir = join(HOME, '.gemini', 'history')
  if (!existsSync(dir)) return sessions
  try {
    const files = readdirSync(dir).filter(f => f.endsWith('.json'))
    for (const f of files) {
      const fp = join(dir, f)
      try {
        const st = statSync(fp)
        if (st.size === 0) continue
        sessions.push({
          agent: 'gemini',
          agentDisplay: 'Gemini',
          sessionId: f.replace(/\.json$/, ''),
          filePath: fp,
          cwd: '',
          title: readFirstUserMessage(fp),
          createdAt: st.birthtimeMs || st.mtimeMs,
          updatedAt: st.mtimeMs,
          messageCount: 0,
        })
      } catch {}
    }
  } catch {}
  return sessions
}

export function setupVaultIPC() {
  ipcMain.handle('vault:scan', () => {
    const all: VaultSession[] = [
      ...scanClaudeSessions(),
      ...scanOpenCodeSessions(),
      ...scanCodexSessions(),
      ...scanGeminiSessions(),
    ]
    // 按更新时间倒序
    all.sort((a, b) => b.updatedAt - a.updatedAt)
    return all
  })

  // 读取某个 session 的全部消息（用于详情查看）
  ipcMain.handle('vault:readSession', (_event, filePath: string) => {
    // H-5: 只允许读取已知 agent 会话目录下的文件，防止任意路径读取
    const allowedBases = [
      join(HOME, '.claude', 'projects'),
      join(HOME, '.claude-internal', 'projects'),
      join(HOME, '.opencode', 'sessions'),
      join(HOME, '.codex', 'sessions'),
      join(HOME, '.codex-internal', 'sessions'),
      join(HOME, '.gemini', 'history'),
    ]
    const resolved = normalize(resolve(filePath))
    const isAllowed = allowedBases.some(base => {
      const normalBase = normalize(base)
      return resolved.startsWith(normalBase + sep)
    })
    if (!isAllowed) return 'Error: access denied'
    try {
      return readFileSync(resolved, 'utf-8')
    } catch (e: any) {
      return `Error: ${e.message}`
    }
  })

  // 按 cwd 查找最近的会话（Claude + Codex）（用于 workspace 自动关联）
  ipcMain.handle('vault:findSessionByCwd', (_event, cwd: string) => {
    if (!cwd) return null
    const normalizedCwd = cwd.replace(/[\\/]+$/, '').toLowerCase()

    // 搜索 Claude 会话
    const claudeSessions = scanClaudeSessions()
      .filter(s => s.cwd.replace(/[\\/]+$/, '').toLowerCase() === normalizedCwd)

    // 搜索 Codex 会话（需从文件内容获取 cwd）
    const codexSessions = scanCodexSessions()
      .filter(s => {
        // Codex sessions 的 cwd 可能从文件中解析
        if (!s.cwd) {
          // 尝试从 session 文件读取 cwd
          const fileCwd = readCodexSessionCwdFromFile(s.filePath)
          if (fileCwd) s.cwd = fileCwd
        }
        return s.cwd.replace(/[\\/]+$/, '').toLowerCase() === normalizedCwd
      })

    const all = [...claudeSessions, ...codexSessions].sort((a, b) => b.updatedAt - a.updatedAt)
    if (all.length === 0) return null
    const best = all[0]
    return {
      sessionId: best.sessionId,
      title: best.title,
      updatedAt: best.updatedAt,
      messageCount: best.messageCount,
      agentVariant: best.agentVariant || null,
    }
  })
}

// 从 Codex session JSONL 读取 cwd（session_meta 在第一行）
function readCodexSessionCwdFromFile(filePath: string): string {
  try {
    const content = readFileSync(filePath, 'utf-8')
    const firstLine = content.split('\n')[0]
    if (firstLine) {
      const obj = JSON.parse(firstLine)
      if (obj.type === 'session_meta' && obj.payload?.cwd) {
        return obj.payload.cwd
      }
    }
  } catch {}
  return ''
}
