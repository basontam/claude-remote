import React, { useEffect, useState } from 'react'

interface VaultSession {
  agent: string
  agentDisplay: string
  sessionId: string
  filePath: string
  cwd: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
}

interface ParsedMessage {
  role: 'user' | 'assistant' | 'system' | 'tool' | 'unknown'
  timestamp?: number
  text: string
  toolUses?: { name: string; input: any }[]
  toolResults?: { name: string; output: string }[]
  isSidechain?: boolean
  model?: string
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheCreate?: number }
}

interface Props {
  session: VaultSession
  onClose: () => void
  onResume?: (session: VaultSession) => void
}

export default function SessionViewer({ session, onClose, onResume }: Props) {
  const [raw, setRaw] = useState<string>('')
  const [messages, setMessages] = useState<ParsedMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>('')
  const [filter, setFilter] = useState<'all' | 'user' | 'assistant'>('all')
  const [showRaw, setShowRaw] = useState(false)

  useEffect(() => {
    setLoading(true)
    setError('')
    ;(async () => {
      try {
        const content = await window.ttmux?.vault?.readSession(session.filePath)
        if (typeof content === 'string' && content.startsWith('Error:')) {
          setError('无法读取会话 · ' + content.slice('Error:'.length).trim())
          setLoading(false)
          return
        }
        setRaw(content || '')
        setMessages(parseSessionContent(content || '', session.agent))
      } catch (e: any) {
        setError('无法读取会话，请检查记录是否可访问。')
      } finally {
        setLoading(false)
      }
    })()
  }, [session.filePath])

  const filtered = messages.filter(m => filter === 'all' || m.role === filter)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={onClose}
    >
      <div
        role="dialog" aria-label="会话详情" className="w-[90vw] max-w-[1200px] h-[85vh] bg-sidebar-bg rounded-lg shadow-2xl border border-border-subtle flex flex-col"
        onClick={e => e.stopPropagation()}
      >
        {/* 会话标题 */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-border-subtle">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-xs text-text-muted mb-0.5">
              <span className="text-orange-400">✶</span>
              <span>{session.agentDisplay}</span>
              <span>·</span>
              <span className="truncate font-mono">{session.sessionId.slice(0, 16)}</span>
              {session.cwd && (
                <>
                  <span>·</span>
                  <span className="truncate" title={session.cwd}>{session.cwd}</span>
                </>
              )}
            </div>
            <div className="text-sm text-text-primary font-medium truncate" title={session.title}>
              {session.title}
            </div>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {onResume && (
              <button
                onClick={() => onResume(session)}
                className="px-3 py-1 text-xs bg-accent text-text-primary rounded hover:bg-accent-dim"
                title="在新终端恢复此会话"
              >恢复会话</button>
            )}
            <button
              onClick={() => setShowRaw(v => !v)}
              className="px-3 py-1 text-xs text-text-muted hover:text-text-primary"
            >{showRaw ? '格式化视图' : '原始 JSON'}</button>
            <button
              onClick={onClose}
              className="text-text-muted hover:text-text-primary text-lg w-7 h-7 flex items-center justify-center rounded hover:bg-sidebar-hover"
             aria-label="关闭会话详情">✕</button>
          </div>
        </div>

        {/* 筛选工具 */}
        {!showRaw && (
          <div className="flex items-center gap-2 px-5 py-2 border-b border-border-subtle bg-term-bg/50">
            <FilterTab label={`全部（${messages.length}）`} active={filter === 'all'} onClick={() => setFilter('all')} />
            <FilterTab label={`用户（${messages.filter(m => m.role === 'user').length}）`} active={filter === 'user'} onClick={() => setFilter('user')} />
            <FilterTab label={`助手（${messages.filter(m => m.role === 'assistant').length}）`} active={filter === 'assistant'} onClick={() => setFilter('assistant')} />
            <div className="flex-1" />
            <span className="text-xs text-text-muted">
              更新于 {new Date(session.updatedAt).toLocaleString('zh-CN')}
            </span>
          </div>
        )}

        {/* 会话正文 */}
        <div className="flex-1 overflow-auto px-5 py-3">
          {loading && <div className="text-text-muted text-sm p-3">正在读取会话…</div>}
          {error && <div className="text-red-400 text-sm p-3">{error}</div>}

          {!loading && !error && showRaw && (
            <pre className="text-[10px] font-mono text-text-muted whitespace-pre-wrap break-all">
              {raw.slice(0, 1024 * 1024)}
              {raw.length > 1024 * 1024 && '\n\n…（仅显示开头部分）'}
            </pre>
          )}

          {!loading && !error && !showRaw && (
            <div className="space-y-3">
              {filtered.length === 0 && (
                <div className="text-text-muted text-sm text-center py-8">没有可显示的消息</div>
              )}
              {filtered.map((m, i) => (
                <MessageCard key={i} message={m} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function FilterTab({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-1 text-xs rounded ${
        active ? 'bg-accent/20 text-accent' : 'text-text-muted hover:text-text-secondary'
      }`}
    >{label}</button>
  )
}

function MessageCard({ message: m }: { message: ParsedMessage }) {
  const roleColors: Record<string, string> = {
    user: 'border-blue-500/40 bg-blue-900/10',
    assistant: 'border-orange-500/40 bg-orange-900/10',
    system: 'border-border-subtle bg-sidebar-bg/30',
    tool: 'border-purple-500/40 bg-purple-900/10',
    unknown: 'border-border-subtle',
  }
  const roleLabels: Record<string, string> = {
    user: '用户',
    assistant: '助手',
    system: '系统',
    tool: '工具',
    unknown: '',
  }
  const roleIcons: Record<string, string> = {
    user: '👤',
    assistant: '✶',
    system: 'ⓘ',
    tool: '⚙',
    unknown: '',
  }

  return (
    <div className={`border-l-2 ${roleColors[m.role]} pl-3 py-1.5 pr-2 rounded-r`}>
      <div className="flex items-center gap-2 mb-1 text-xs text-text-muted">
        <span>{roleIcons[m.role]}</span>
        <span className="font-medium text-text-secondary">{roleLabels[m.role]}</span>
        {m.isSidechain && <span className="text-purple-400">子智能体</span>}
        {m.model && <span className="text-text-placeholder">· {m.model.replace(/^claude-/, '')}</span>}
        {m.timestamp && (
          <span className="ml-auto text-text-placeholder">
            {new Date(m.timestamp).toLocaleString()}
          </span>
        )}
      </div>

      {m.text && (
        <div className="text-sm text-text-primary whitespace-pre-wrap break-words leading-relaxed">
          {m.text}
        </div>
      )}

      {m.toolUses && m.toolUses.length > 0 && (
        <div className="mt-2 space-y-1">
          {m.toolUses.map((t, i) => (
            <div key={i} className="text-xs">
              <div className="flex items-center gap-1 text-purple-300">
                <span>⚙</span>
                <span className="font-mono">{t.name}</span>
              </div>
              {t.input && (
                <div className="ml-4 text-text-muted text-[10px] font-mono mt-0.5 max-h-32 overflow-y-auto bg-sidebar-bg/50 px-2 py-1 rounded">
                  {summarizeToolInput(t.name, t.input)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {m.toolResults && m.toolResults.length > 0 && (
        <div className="mt-2 space-y-1">
          {m.toolResults.map((r, i) => (
            <div key={i} className="text-xs ml-4 text-text-muted text-[10px] font-mono max-h-24 overflow-y-auto bg-sidebar-bg/30 px-2 py-1 rounded">
              <span className="text-green-400">↳</span> {String(r.output).slice(0, 500)}
              {String(r.output).length > 500 && '...'}
            </div>
          ))}
        </div>
      )}

      {m.tokens && (m.tokens.input || m.tokens.output) && (
        <div className="mt-1 text-[10px] text-text-placeholder font-mono">
          {m.tokens.input ? `输入 ${formatNum(m.tokens.input)} ` : ''}
          {m.tokens.output ? `输出 ${formatNum(m.tokens.output)} ` : ''}
          {m.tokens.cacheRead ? `缓存读取 ${formatNum(m.tokens.cacheRead)} ` : ''}
          {m.tokens.cacheCreate ? `缓存写入 ${formatNum(m.tokens.cacheCreate)}` : ''}
        </div>
      )}
    </div>
  )
}

function formatNum(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function summarizeToolInput(toolName: string, input: any): string {
  if (!input) return ''
  // 常见工具的简洁展示
  if (toolName === 'Bash' && input.command) return input.command.slice(0, 300)
  if (toolName === 'Read' && input.file_path) return input.file_path
  if (toolName === 'Write' && input.file_path) return `→ ${input.file_path}`
  if (toolName === 'Edit' && input.file_path) {
    return `${input.file_path}\n- ${(input.old_string || '').slice(0, 80)}\n+ ${(input.new_string || '').slice(0, 80)}`
  }
  if (toolName === 'TodoWrite' && input.todos) {
    return input.todos.map((t: any) => `[${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◐' : '○'}] ${t.content}`).join('\n').slice(0, 500)
  }
  if (toolName === 'Task' && input.prompt) return input.prompt.slice(0, 200)
  if (toolName === 'Grep' && input.pattern) return `在 ${input.path || '.'} 搜索 ${input.pattern}`
  if (toolName === 'Glob' && input.pattern) return input.pattern
  // 默认 JSON
  try {
    return JSON.stringify(input).slice(0, 300)
  } catch {
    return String(input).slice(0, 300)
  }
}

// ─── 解析 ─────────────────────────────────────────────────

function parseSessionContent(content: string, agent: string): ParsedMessage[] {
  const lines = content.split('\n').filter(Boolean)
  const messages: ParsedMessage[] = []

  // 第一步：解析为粗对象数组
  const objs: any[] = []
  for (const line of lines) {
    try {
      objs.push(JSON.parse(line))
    } catch {
      // 跳过无法解析的行
    }
  }

  // 第二步：根据 agent 类型解析
  if (agent === 'claude') {
    return parseClaudeMessages(objs)
  } else if (agent === 'opencode') {
    return parseOpenCodeMessages(objs)
  } else if (agent === 'codex') {
    return parseCodexMessages(objs)
  }
  return parseGenericMessages(objs)
}

function parseClaudeMessages(objs: any[]): ParsedMessage[] {
  const out: ParsedMessage[] = []
  // tool_use_id → tool_use 名称，用于后续 tool_result 匹配
  const toolUseIdToName = new Map<string, string>()

  for (const obj of objs) {
    if (obj.type === 'user' && obj.message) {
      const content = obj.message.content
      const msg: ParsedMessage = {
        role: 'user',
        timestamp: parseTimestamp(obj.timestamp),
        text: '',
        toolResults: [],
      }
      if (typeof content === 'string') {
        msg.text = content
      } else if (Array.isArray(content)) {
        const texts: string[] = []
        for (const part of content) {
          if (part.type === 'text' && part.text) {
            texts.push(part.text)
          } else if (part.type === 'tool_result') {
            const name = toolUseIdToName.get(part.tool_use_id) || 'tool'
            let outStr = ''
            if (typeof part.content === 'string') outStr = part.content
            else if (Array.isArray(part.content)) {
              outStr = part.content.map((c: any) => c.text || '').join('\n')
            }
            msg.toolResults!.push({ name, output: outStr })
          }
        }
        msg.text = texts.join('\n\n')
      }
      // 跳过纯 tool_result 没有文本的伪 user 消息（避免噪音）
      if (msg.text || (msg.toolResults && msg.toolResults.length > 0)) {
        // 但如果只有 tool_result，归并到上一条 assistant
        if (!msg.text && msg.toolResults && out.length > 0 && out[out.length - 1].role === 'assistant') {
          out[out.length - 1].toolResults = (out[out.length - 1].toolResults || []).concat(msg.toolResults)
          continue
        }
        out.push(msg)
      }
    } else if (obj.type === 'assistant' && obj.message) {
      const content = obj.message.content
      const usage = obj.message.usage
      const msg: ParsedMessage = {
        role: 'assistant',
        timestamp: parseTimestamp(obj.timestamp),
        text: '',
        toolUses: [],
        isSidechain: obj.isSidechain === true,
        model: obj.message.model,
      }
      if (usage) {
        msg.tokens = {
          input: usage.input_tokens,
          output: usage.output_tokens,
          cacheRead: usage.cache_read_input_tokens,
          cacheCreate: usage.cache_creation_input_tokens,
        }
      }
      if (typeof content === 'string') {
        msg.text = content
      } else if (Array.isArray(content)) {
        const texts: string[] = []
        for (const part of content) {
          if (part.type === 'text' && part.text) {
            texts.push(part.text)
          } else if (part.type === 'tool_use') {
            msg.toolUses!.push({ name: part.name, input: part.input })
            toolUseIdToName.set(part.id, part.name)
          } else if (part.type === 'thinking' && part.thinking) {
            // 思考片段，简化处理
          }
        }
        msg.text = texts.join('\n\n')
      }
      if (msg.text || (msg.toolUses && msg.toolUses.length > 0)) {
        out.push(msg)
      }
    } else if (obj.type === 'summary' && obj.summary) {
      out.push({
        role: 'system',
        text: `摘要 · ${obj.summary}`,
      })
    }
  }
  return out
}

function parseOpenCodeMessages(objs: any[]): ParsedMessage[] {
  const out: ParsedMessage[] = []
  for (const obj of objs) {
    const role = obj.role || obj.type
    let text = ''
    if (typeof obj.content === 'string') text = obj.content
    else if (typeof obj.message === 'string') text = obj.message
    else if (Array.isArray(obj.content)) {
      text = obj.content.map((c: any) => c.text || '').filter(Boolean).join('\n\n')
    }
    if (!text) continue
    out.push({
      role: (role === 'user' || role === 'assistant') ? role : 'unknown',
      timestamp: parseTimestamp(obj.timestamp || obj.created_at),
      text,
    })
  }
  return out
}

function parseCodexMessages(objs: any[]): ParsedMessage[] {
  return parseOpenCodeMessages(objs)
}

function parseGenericMessages(objs: any[]): ParsedMessage[] {
  const out: ParsedMessage[] = []
  for (const obj of objs) {
    let text = ''
    if (typeof obj.content === 'string') text = obj.content
    else if (typeof obj.text === 'string') text = obj.text
    else if (typeof obj.message === 'string') text = obj.message
    if (text) {
      out.push({
        role: (obj.role === 'user' || obj.role === 'assistant') ? obj.role : 'unknown',
        timestamp: parseTimestamp(obj.timestamp || obj.created_at),
        text,
      })
    }
  }
  return out
}

function parseTimestamp(ts: any): number | undefined {
  if (!ts) return undefined
  if (typeof ts === 'number') return ts
  if (typeof ts === 'string') {
    const t = Date.parse(ts)
    return isNaN(t) ? undefined : t
  }
  return undefined
}


