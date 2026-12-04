import React, { useEffect, useState } from 'react'
import SessionViewer from './SessionViewer'

interface VaultSession {
  agent: 'claude' | 'opencode' | 'codex' | 'gemini' | 'copilot' | 'other'
  agentDisplay: string
  agentVariant?: string
  sessionId: string
  filePath: string
  cwd: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
}

interface Props {
  cwd?: string
  onOpenSession?: (session: VaultSession) => void
  onResumeSession?: (session: VaultSession) => void
}

type ViewMode = 'agent' | 'folder'

const AGENT_COLORS: Record<string, string> = {
  claude: 'text-orange-400',
  opencode: 'text-cyan-400',
  codex: 'text-purple-400',
  gemini: 'text-blue-400',
  copilot: 'text-green-400',
  other: 'text-text-muted',
}

const AGENT_ICONS: Record<string, string> = {
  claude: '✶',
  opencode: '⬡',
  codex: '◆',
  gemini: '✦',
  copilot: '⬢',
  other: '●',
}

export default function VaultPane({ cwd, onOpenSession, onResumeSession }: Props) {
  const [sessions, setSessions] = useState<VaultSession[]>([])
  const [loading, setLoading] = useState(true)
  const [viewMode, setViewMode] = useState<ViewMode>('agent')
  const [thisFolderOnly, setThisFolderOnly] = useState(false)
  const [search, setSearch] = useState('')
  const [viewingSession, setViewingSession] = useState<VaultSession | null>(null)
  const clickTimerRef = React.useRef<any>(null)

  function handleSessionClick(s: VaultSession) {
    // 延迟 250ms 判断是否为双击，避免单击打开预览遮住双击恢复
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    clickTimerRef.current = setTimeout(() => {
      setViewingSession(s)
      onOpenSession?.(s)
    }, 250)
  }

  function handleSessionDoubleClick(s: VaultSession) {
    // 取消单击的延迟预览
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    onResumeSession?.(s)
  }

  useEffect(() => {
    loadSessions()
  }, [])

  async function loadSessions() {
    setLoading(true)
    try {
      const list = await window.ttmux?.vault?.scan()
      setSessions(list || [])
    } catch (e: any) {
      console.error('Vault scan failed', e)
    } finally {
      setLoading(false)
    }
  }

  // 过滤
  let filtered = sessions
  if (thisFolderOnly && cwd) {
    const cwdLower = cwd.toLowerCase()
    filtered = filtered.filter(s => s.cwd && s.cwd.toLowerCase() === cwdLower)
  }
  if (search.trim()) {
    const q = search.toLowerCase()
    filtered = filtered.filter(s =>
      s.title.toLowerCase().includes(q) ||
      s.agentDisplay.toLowerCase().includes(q) ||
      s.cwd.toLowerCase().includes(q)
    )
  }

  // 分组
  const groups: Record<string, VaultSession[]> = {}
  if (viewMode === 'agent') {
    for (const s of filtered) {
      const key = s.agentDisplay
      if (!groups[key]) groups[key] = []
      groups[key].push(s)
    }
  } else {
    for (const s of filtered) {
      const key = s.cwd ? s.cwd.split(/[\\/]/).pop() || s.cwd : '未知目录'
      if (!groups[key]) groups[key] = []
      groups[key].push(s)
    }
  }

  return (
    <div className="h-full flex flex-col bg-term-bg">
      {/* 顶部工具栏 */}
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-border-subtle bg-sidebar-bg">
        <button
          onClick={() => setViewMode('folder')}
          className={`px-2 py-0.5 text-xs rounded ${viewMode === 'folder' ? 'bg-sidebar-active text-text-primary' : 'text-text-muted hover:text-text-secondary'}`}
        >按目录</button>
        <button
          onClick={() => setViewMode('agent')}
          className={`px-2 py-0.5 text-xs rounded ${viewMode === 'agent' ? 'bg-sidebar-active text-text-primary' : 'text-text-muted hover:text-text-secondary'}`}
        >按助手</button>
        <div className="flex-1" />
        <label className="text-xs text-text-muted flex items-center gap-1 cursor-pointer">
          <input
            type="checkbox"
            checked={thisFolderOnly}
            onChange={e => setThisFolderOnly(e.target.checked)}
            className="accent-accent"
          />
          仅当前目录
        </label>
        <button
          onClick={loadSessions}
          className="text-text-muted hover:text-text-primary p-0.5 rounded"
          title="刷新历史会话" aria-label="刷新历史会话"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
        </button>
      </div>

      {/* 搜索 */}
      <div className="px-2 py-1 border-b border-border-subtle bg-sidebar-bg">
        <input
          type="text"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="搜索历史会话…" aria-label="搜索历史会话"
          className="w-full bg-surface text-xs text-text-secondary px-2 py-1 rounded outline-none focus:ring-1 focus:ring-accent"
        />
      </div>

      {/* 会话列表 */}
      <div className="flex-1 overflow-y-auto">
        {loading && <div className="p-3 text-xs text-text-muted">正在读取历史会话…</div>}

        {!loading && filtered.length === 0 && (
          <div className="p-4 text-xs text-text-muted text-center">
            <div className="mb-1">{search.trim() || thisFolderOnly ? '没有匹配的会话' : '暂无历史会话'}</div>
            {!search.trim() && !thisFolderOnly && <div className="text-text-muted">可在终端运行 claude、opencode 或 codex 创建会话。</div>}
          </div>
        )}

        {Object.entries(groups).map(([groupName, items]) => (
          <GroupSection
            key={groupName}
            name={groupName}
            sessions={items}
            viewMode={viewMode}
            onOpen={handleSessionClick}
            onResume={handleSessionDoubleClick}
          />
        ))}
      </div>

      {/* 会话详情 */}
      {viewingSession && (
        <SessionViewer
          session={viewingSession}
          onClose={() => setViewingSession(null)}
        />
      )}
    </div>
  )
}

function GroupSection({ name, sessions, viewMode, onOpen, onResume }: {
  name: string
  sessions: VaultSession[]
  viewMode: ViewMode
  onOpen?: (s: VaultSession) => void
  onResume?: (s: VaultSession) => void
}) {
  const [expanded, setExpanded] = useState(true)
  const firstAgent = sessions[0]?.agent || 'other'
  const colorClass = AGENT_COLORS[firstAgent] || AGENT_COLORS.other
  const icon = AGENT_ICONS[firstAgent] || '●'

  return (
    <div className="border-b border-border-subtle/30">
      <div
        onClick={() => setExpanded(v => !v)}
        className="flex items-center gap-2 px-3 py-1.5 cursor-pointer hover:bg-sidebar-hover sticky top-0 bg-term-bg z-10"
      >
        <span className={`text-xs ${colorClass}`}>{viewMode === 'agent' ? icon : '📁'}</span>
        <span className="text-xs text-text-primary font-medium truncate flex-1">{name}</span>
        <span className="text-xs text-text-muted">{sessions.length}</span>
        <span className="text-xs text-text-muted">{expanded ? '▾' : '▸'}</span>
      </div>
      {expanded && sessions.map(s => (
        <SessionRow key={s.filePath} session={s} onOpen={onOpen} onResume={onResume} />
      ))}
    </div>
  )
}

function SessionRow({ session, onOpen, onResume }: {
  session: VaultSession
  onOpen?: (s: VaultSession) => void
  onResume?: (s: VaultSession) => void
}) {
  const colorClass = AGENT_COLORS[session.agent] || AGENT_COLORS.other
  const icon = AGENT_ICONS[session.agent] || '●'
  const canResume = !!session.cwd && !!onResume

  return (
    <div
      onClick={() => onOpen?.(session)}
      onDoubleClick={() => canResume && onResume?.(session)}
      className="group px-3 py-1.5 pl-7 cursor-pointer hover:bg-sidebar-hover flex items-center gap-2"
      title={
        canResume
          ? `${session.filePath}\n\n${session.title}\n\n单击预览 · 双击用 ${session.agentVariant || 'claude'} 恢复`
          : `${session.filePath}\n\n${session.title}`
      }
    >
      <span className={`text-xs flex-shrink-0 ${colorClass}`}>{icon}</span>
      <span className="text-xs text-text-secondary truncate flex-1">{session.title}</span>
      {canResume && (
        <button
          onClick={(e) => { e.stopPropagation(); onResume?.(session) }}
          className="text-xs text-accent-green hover:text-accent-green flex-shrink-0 opacity-0 focus-visible:opacity-100 hover:opacity-100 group-hover:opacity-100 px-1.5 py-0.5 rounded hover:bg-surface"
          title="恢复此会话"
        >
          ▶ 恢复
        </button>
      )}
      <span className="text-xs text-text-placeholder flex-shrink-0">{relativeTime(session.updatedAt)}</span>
    </div>
  )
}

function relativeTime(ms: number): string {
  const diff = Date.now() - ms
  const sec = Math.floor(diff / 1000)
  if (sec < 60) return '刚刚'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day < 7) return `${day} 天前`
  const wk = Math.floor(day / 7)
  if (wk < 4) return `${wk} 周前`
  const mo = Math.floor(day / 30)
  if (mo < 12) return `${mo} 个月前`
  return `${Math.floor(day / 365)} 年前`
}


