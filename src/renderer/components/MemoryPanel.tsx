import React, { useEffect, useState, useCallback } from 'react'

type MemoryType = 'instruction' | 'fact' | 'preference' | 'context' | 'observation' | 'decision' | 'rule' | 'snippet'

interface MemoryItem {
  id: string
  type: MemoryType
  content: string
  tags?: string[]
  createdAt: number
  updatedAt: number
  project?: string
}

interface Props {
  cwd: string
}

const MEMORY_TYPES: { key: MemoryType; label: string; icon: string }[] = [
  { key: 'instruction', label: '指令', icon: '📌' },
  { key: 'fact', label: '事实', icon: '📋' },
  { key: 'preference', label: '偏好', icon: '⚙' },
  { key: 'context', label: '背景', icon: '🔗' },
  { key: 'observation', label: '观察', icon: '👁' },
  { key: 'decision', label: '决策', icon: '⚖' },
  { key: 'rule', label: '规则', icon: '📐' },
  { key: 'snippet', label: '片段', icon: '✂' },
]

type Tab = 'memories' | 'claudemd'

export default function MemoryPanel({ cwd }: Props) {
  const [tab, setTab] = useState<Tab>('memories')
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [filter, setFilter] = useState<MemoryType | 'all'>('all')
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<MemoryItem | null>(null)
  const [newContent, setNewContent] = useState('')
  const [newType, setNewType] = useState<MemoryType>('fact')
  const [showAdd, setShowAdd] = useState(false)
  const [message, setMessage] = useState('')

  // 项目指令页状态
  const [claudeMdFiles, setClaudeMdFiles] = useState<{ type: string; path: string; content: string }[]>([])
  const [claudeMdIdx, setClaudeMdIdx] = useState(0)
  const [claudeMdEditing, setClaudeMdEditing] = useState(false)
  const [claudeMdContent, setClaudeMdContent] = useState('')

  const loadMemories = useCallback(async () => {
    const items = await window.ttmux?.memories?.load(cwd)
    setMemories(items || [])
  }, [cwd])

  const loadClaudeMd = useCallback(async () => {
    const files = await window.ttmux?.fs?.readMemory(cwd)
    setClaudeMdFiles(files || [])
  }, [cwd])

  useEffect(() => { loadMemories(); loadClaudeMd() }, [loadMemories, loadClaudeMd])

  const saveMemories = async (items: MemoryItem[]) => {
    await window.ttmux?.memories?.save(items, cwd)
    setMemories(items)
  }

  const addMemory = async () => {
    if (!newContent.trim()) return
    const item: MemoryItem = {
      id: crypto.randomUUID(),
      type: newType,
      content: newContent.trim(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      project: cwd || undefined,
    }
    const updated = [item, ...memories]
    await saveMemories(updated)
    setNewContent('')
    setShowAdd(false)
    flash('已添加')
  }

  const deleteMemory = async (id: string) => {
    const updated = memories.filter(m => m.id !== id)
    await saveMemories(updated)
    flash('已删除')
  }

  const saveEdit = async () => {
    if (!editing) return
    const updated = memories.map(m => m.id === editing.id ? { ...editing, updatedAt: Date.now() } : m)
    await saveMemories(updated)
    setEditing(null)
    flash('已保存')
  }

  const flash = (msg: string) => { setMessage(msg); setTimeout(() => setMessage(''), 2000) }

  // 筛选和搜索
  const filtered = memories.filter(m => {
    if (filter !== 'all' && m.type !== filter) return false
    if (search && !m.content.toLowerCase().includes(search.toLowerCase())) return false
    return true
  })

  // 保存项目指令
  const saveClaudeMd = async () => {
    const file = claudeMdFiles[claudeMdIdx]
    if (!file) return
    await window.ttmux?.fs?.writeMemory(file.path, claudeMdContent)
    setClaudeMdEditing(false)
    loadClaudeMd()
    flash('已保存')
  }

  return (
    <div className="h-full min-h-0 flex flex-col bg-term-bg">
      {/* 标签栏 */}
      <div className="flex shrink-0 items-center border-b border-border-subtle bg-sidebar-bg">
        <button onClick={() => setTab('memories')} className={`px-3 py-2 text-xs border-b-2 ${tab === 'memories' ? 'border-accent text-text-primary' : 'border-transparent text-text-muted'}`}>
          记忆条目
        </button>
        <button onClick={() => setTab('claudemd')} className={`px-3 py-2 text-xs border-b-2 ${tab === 'claudemd' ? 'border-accent text-text-primary' : 'border-transparent text-text-muted'}`}>
          CLAUDE.md
        </button>
        <div className="flex-1" />
        {message && <span role="status" className="text-xs text-text-secondary mr-2">{message}</span>}
      </div>

      {/* 项目记忆 */}
      {tab === 'memories' && (
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* 筛选工具栏 */}
          <div className="flex items-center gap-1 px-2 py-1.5 border-b border-border-subtle bg-surface">
            <select
              aria-label="记忆类型筛选"
              value={filter}
              onChange={e => setFilter(e.target.value as MemoryType | 'all')}
              className="bg-term-bg text-xs text-text-secondary px-1.5 py-0.5 rounded border border-border-subtle outline-none"
            >
              <option value="all">全部类型</option>
              {MEMORY_TYPES.map(t => <option key={t.key} value={t.key}>{t.icon} {t.label}</option>)}
            </select>
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              aria-label="搜索记忆" placeholder="搜索记忆…"
              className="min-w-0 flex-1 bg-term-bg text-sm text-text-primary px-2 py-1 rounded border border-border-subtle outline-none focus:border-accent"
            />
            <button onClick={() => setShowAdd(!showAdd)} className="shrink-0 whitespace-nowrap text-sm text-accent hover:text-accent/80 px-2 py-1 rounded hover:bg-surface-hover">
              ＋ 新增
            </button>
          </div>

          {/* 新增记忆 */}
          {showAdd && (
            <div className="px-2 py-2 border-b border-border-subtle bg-surface space-y-1.5">
              <div className="flex items-center gap-2">
                <select aria-label="新记忆类型" value={newType} onChange={e => setNewType(e.target.value as MemoryType)} className="bg-term-bg text-xs text-text-secondary px-1.5 py-0.5 rounded border border-border-subtle outline-none">
                  {MEMORY_TYPES.map(t => <option key={t.key} value={t.key}>{t.icon} {t.label}</option>)}
                </select>
                <span className="text-xs text-text-muted">{cwd ? '当前项目' : '全局'}</span>
              </div>
              <textarea
                value={newContent}
                onChange={e => setNewContent(e.target.value)}
                aria-label="记忆内容" placeholder="输入记忆内容…"
                className="w-full bg-term-bg text-sm text-text-primary px-2 py-1 rounded border border-border-subtle outline-none resize-none h-14 focus:border-accent"
              />
              <div className="flex justify-end gap-1"><span className="dialog-action-group">
                <button onClick={() => setShowAdd(false)} className="text-xs text-text-muted px-2 py-1 rounded hover:bg-surface-hover">取消</button>
                <button onClick={addMemory} className="text-xs text-white bg-accent px-2 py-1 rounded hover:opacity-90">保存</button></span>
              </div>
            </div>
          )}

          {/* 记忆列表 */}
          <div className="flex-1 overflow-y-auto">
            {filtered.length === 0 && (
              <div className="p-4 text-center text-xs text-text-muted">
                <div className="text-2xl mb-2 opacity-30">🧠</div>
                <div>{filter !== 'all' || search ? '没有匹配的记忆' : '暂无记忆条目'}</div>
              </div>
            )}
            {filtered.map(m => (
              <MemoryCard key={m.id} item={m} onEdit={() => setEditing(m)} onDelete={() => deleteMemory(m.id)} />
            ))}
          </div>

          {/* 编辑记忆 */}
          {editing && (
            <div role="dialog" aria-label="编辑记忆" className="absolute inset-0 bg-black/40 flex items-center justify-center z-50" onClick={() => setEditing(null)}>
              <div className="bg-term-bg rounded-lg border border-border-subtle p-3 w-[90%] max-h-[70%] flex flex-col" onClick={e => e.stopPropagation()}>
                <div className="flex items-center gap-2 mb-2">
                  <select aria-label="编辑记忆类型" value={editing.type} onChange={e => setEditing({ ...editing, type: e.target.value as MemoryType })} className="bg-surface text-xs px-1.5 py-0.5 rounded border border-border-subtle outline-none text-text-secondary">
                    {MEMORY_TYPES.map(t => <option key={t.key} value={t.key}>{t.icon} {t.label}</option>)}
                  </select>
                  <span className="text-xs text-text-muted flex-1">正在编辑</span>
                </div>
                <textarea
                  aria-label="编辑记忆内容"
                  value={editing.content}
                  onChange={e => setEditing({ ...editing, content: e.target.value })}
                  className="flex-1 bg-surface text-sm text-text-primary p-2 rounded border border-border-subtle outline-none resize-none min-h-[80px]"
                />
                <div className="flex justify-end gap-1 mt-2"><span className="dialog-action-group">
                  <button onClick={() => setEditing(null)} className="text-xs text-text-muted px-2 py-1 rounded hover:bg-surface-hover">取消</button>
                  <button onClick={saveEdit} className="text-xs text-white bg-accent px-2 py-1 rounded hover:opacity-90">保存</button></span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 项目指令文件 */}
      {tab === 'claudemd' && (
        <div className="flex-1 flex flex-col overflow-hidden">
          {claudeMdFiles.length > 0 && (
            <div className="flex border-b border-border-subtle bg-sidebar-bg">
              {claudeMdFiles.map((f, idx) => (
                <button key={f.path} onClick={() => { setClaudeMdIdx(idx); setClaudeMdEditing(false) }}
                  className={`px-3 py-1.5 text-xs border-b-2 ${idx === claudeMdIdx ? 'border-accent text-text-primary' : 'border-transparent text-text-muted'}`}>
                  {f.type === 'project' ? '项目指令' : '全局指令'}
                </button>
              ))}
            </div>
          )}
          {claudeMdFiles.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-xs text-text-muted">未找到 CLAUDE.md</div>
          ) : !claudeMdEditing ? (
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex items-center justify-between px-3 py-1 bg-surface border-b border-border-subtle">
                <span className="text-xs text-text-muted truncate">{claudeMdFiles[claudeMdIdx]?.path}</span>
                <button onClick={() => { setClaudeMdContent(claudeMdFiles[claudeMdIdx]?.content || ''); setClaudeMdEditing(true) }} className="text-xs text-accent px-2 py-1 rounded hover:bg-surface-hover">编辑</button>
              </div>
              <div className="flex-1 overflow-y-auto p-3 text-sm text-text-primary font-mono whitespace-pre-wrap break-words leading-relaxed">
                {claudeMdFiles[claudeMdIdx]?.content || '文件为空'}
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex items-center justify-between px-3 py-1 bg-surface border-b border-border-subtle">
                <span className="text-xs text-text-secondary">正在编辑</span>
                <div className="flex gap-1"><span className="dialog-action-group">
                  <button onClick={() => setClaudeMdEditing(false)} className="text-xs text-text-muted px-2 py-1 rounded hover:bg-surface-hover">取消</button>
                  <button onClick={saveClaudeMd} className="text-xs text-white bg-accent px-2 py-1 rounded hover:opacity-90">保存</button></span>
                </div>
              </div>
              <textarea aria-label="编辑指令文件" value={claudeMdContent} onChange={e => setClaudeMdContent(e.target.value)}
                className="flex-1 p-3 bg-term-bg text-sm text-text-primary font-mono resize-none outline-none" spellCheck={false} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function MemoryCard({ item, onEdit, onDelete }: { item: MemoryItem; onEdit: () => void; onDelete: () => void }) {
  const typeInfo = MEMORY_TYPES.find(t => t.key === item.type) || MEMORY_TYPES[1]
  return (
    <div className="px-3 py-2 border-b border-border-subtle/30 hover:bg-sidebar-hover group">
      <div className="flex items-start gap-2">
        <span aria-hidden="true" className="text-sm shrink-0">{typeInfo.icon}</span>
        <div className="flex-1 min-w-0">
          <div className="text-sm text-text-primary leading-relaxed line-clamp-3 break-words">{item.content}</div>
          <div className="flex items-center gap-2 mt-1">
            <span className="text-xs text-text-muted">{typeInfo.label}</span>
            <span className="text-xs text-text-muted">{new Date(item.updatedAt).toLocaleDateString('zh-CN')}</span>
            {item.project && <span className="text-xs text-text-muted">项目</span>}
          </div>
        </div>
        <div className="flex gap-1 flex-shrink-0">
          <button onClick={onEdit} className="text-xs text-accent px-1.5 py-1 hover:bg-surface rounded">编辑</button>
          <button onClick={onDelete} className="text-xs text-text-muted px-1.5 py-1 hover:bg-surface rounded">删除</button>
        </div>
      </div>
    </div>
  )
}
