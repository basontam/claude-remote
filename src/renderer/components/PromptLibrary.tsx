import React, { useEffect, useState, useCallback } from 'react'

interface PromptItem {
  id: string
  name: string
  content: string
  category: string
  tags?: string[]
  createdAt: number
}

interface Props {
  onInject?: (text: string) => void
}

const CATEGORIES: Record<string, string> = {
  General: '通用', 'Code Review': '代码审查', Debug: '调试', Refactor: '重构',
  Testing: '测试', Documentation: '文档', Custom: '自定义',
}

export default function PromptLibrary({ onInject }: Props) {
  const [prompts, setPrompts] = useState<PromptItem[]>([])
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<string>('all')
  const [showAdd, setShowAdd] = useState(false)
  const [editing, setEditing] = useState<PromptItem | null>(null)
  const [message, setMessage] = useState('')
  const [importText, setImportText] = useState<string | null>(null)

  // 新增提示词
  const [newName, setNewName] = useState('')
  const [newContent, setNewContent] = useState('')
  const [newCategory, setNewCategory] = useState('General')

  const load = useCallback(async () => {
    const items = await window.ttmux?.prompts?.load()
    setPrompts(items || [])
  }, [])

  useEffect(() => { load() }, [load])

  const save = async (items: PromptItem[]) => {
    await window.ttmux?.prompts?.save(items)
    setPrompts(items)
  }

  const addPrompt = async () => {
    if (!newName.trim() || !newContent.trim()) return
    const item: PromptItem = {
      id: crypto.randomUUID(),
      name: newName.trim(),
      content: newContent.trim(),
      category: newCategory,
      createdAt: Date.now(),
    }
    await save([item, ...prompts])
    setNewName('')
    setNewContent('')
    setShowAdd(false)
    flash('已添加')
  }

  const deletePrompt = async (id: string) => {
    await save(prompts.filter(p => p.id !== id))
    flash('已删除')
  }

  const saveEdit = async () => {
    if (!editing) return
    await save(prompts.map(p => p.id === editing.id ? editing : p))
    setEditing(null)
    flash('已保存')
  }

  const inject = (content: string) => {
    onInject?.(content)
    flash('已插入终端')
  }

  const flash = (msg: string) => { setMessage(msg); setTimeout(() => setMessage(''), 2000) }

  async function exportPrompts() {
    try {
      await window.ttmux.copyText(JSON.stringify(prompts, null, 2))
      flash('已复制提示词 JSON')
    } catch {
      flash('无法复制提示词 JSON')
    }
  }

  const filtered = prompts.filter(p => {
    if (category !== 'all' && p.category !== category) return false
    if (search && !p.name.toLowerCase().includes(search.toLowerCase()) && !p.content.toLowerCase().includes(search.toLowerCase())) return false
    return true
  })

  return (
    <div className="h-full flex flex-col bg-term-bg">
      {/* 提示词栏 */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-border-subtle bg-sidebar-bg">
        <span className="text-xs text-text-muted font-medium uppercase tracking-wider">全部提示词</span>
        <div className="flex items-center gap-1">
          {message && <span role="status" className="text-xs text-text-muted">{message}</span>}
          <button onClick={() => setShowAdd(!showAdd)} className="text-xs text-accent hover:text-accent/80 px-2 py-0.5 rounded hover:bg-surface-hover">＋ 新增</button>
        </div>
      </div>

      {/* 搜索工具 */}
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-border-subtle bg-surface">
        <select value={category} onChange={e => setCategory(e.target.value)}
          className="bg-term-bg text-xs text-text-secondary px-1.5 py-0.5 rounded border border-border-subtle outline-none">
          <option value="all">全部分类</option>
          {Object.entries(CATEGORIES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <input type="text" value={search} onChange={e => setSearch(e.target.value)}
          placeholder="搜索提示词…" aria-label="搜索提示词"
          className="min-w-0 flex-1 bg-term-bg text-xs text-text-secondary px-2 py-0.5 rounded border border-border-subtle outline-none focus:border-accent" />
      </div>

      {/* 新增表单 */}
      {showAdd && (
        <div className="px-2 py-2 border-b border-border-subtle bg-surface space-y-1.5">
          <div className="flex gap-2">
            <input type="text" value={newName} onChange={e => setNewName(e.target.value)} placeholder="提示词名称" aria-label="提示词名称"
              className="min-w-0 flex-1 bg-term-bg text-xs text-text-primary px-2 py-1 rounded border border-border-subtle outline-none focus:border-accent" />
            <select value={newCategory} onChange={e => setNewCategory(e.target.value)}
              className="bg-term-bg text-xs text-text-secondary px-1.5 py-0.5 rounded border border-border-subtle outline-none">
              {Object.entries(CATEGORIES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </div>
          <textarea value={newContent} onChange={e => setNewContent(e.target.value)} placeholder="提示词内容（可使用 {{cwd}} 和 {{file}}）" aria-label="提示词内容"
            className="w-full bg-term-bg text-xs text-text-secondary px-2 py-1 rounded border border-border-subtle outline-none resize-none h-20 font-mono focus:border-accent" />
          <div className="flex justify-end gap-1"><span className="dialog-action-group">
            <button onClick={() => setShowAdd(false)} className="text-xs text-text-muted px-2 py-0.5 rounded hover:bg-surface-hover">取消</button>
            <button onClick={addPrompt} className="text-xs text-white bg-accent px-2 py-0.5 rounded hover:opacity-90">保存</button></span>
          </div>
        </div>
      )}

      {/* 提示词列表 */}
      <div className="flex-1 overflow-y-auto">
        {filtered.length === 0 && (
          <div className="p-4 text-center text-xs text-text-muted">
            <div className="text-2xl mb-2 opacity-30">💬</div>
            <div>{search || category !== 'all' ? '没有匹配的提示词' : '暂无提示词'}</div>
          </div>
        )}
        {filtered.map(p => (
          <PromptCard key={p.id} item={p} onInject={() => inject(p.content)} onEdit={() => setEditing(p)} onDelete={() => deletePrompt(p.id)} />
        ))}
      </div>

      {/* 导入与导出 */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-t border-border-subtle text-xs text-text-muted">
        <button onClick={exportPrompts}
          className="hover:text-accent">导出 JSON</button>
        <span>|</span>
        <button onClick={() => setImportText(importText === null ? '' : null)} className="hover:text-accent">导入 JSON</button>
        <span className="ml-auto">{prompts.length} 条提示词</span>
      </div>

      {importText !== null && <div className="px-3 py-2 border-t border-border-subtle bg-sidebar-bg">
        <textarea aria-label="粘贴提示词 JSON" placeholder="粘贴提示词 JSON" value={importText}
          onChange={event => setImportText(event.target.value)}
          className="w-full rounded p-2 bg-term-bg text-sm border border-border-subtle" />
        <div className="flex justify-end gap-3 text-xs"><span className="dialog-action-group">
          <button onClick={() => setImportText(null)}>取消</button>
          <button disabled={!importText.trim()} onClick={async () => {
            try {
              const items: unknown = JSON.parse(importText)
              if (!Array.isArray(items) || items.some(item => !item || typeof item.id !== 'string' ||
                typeof item.name !== 'string' || typeof item.content !== 'string' || typeof item.category !== 'string')) {
                flash('请选择有效的提示词 JSON')
                return
              }
              await save([...items, ...prompts])
              setImportText(null)
              flash('已导入')
            } catch {
              flash('无法导入提示词 JSON')
            }
          }}>确认导入</button></span>
        </div>
      </div>}

      {/* 编辑提示词 */}
      {editing && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-50" onClick={() => setEditing(null)}>
          <div className="bg-term-bg rounded-lg border border-border-subtle p-3 w-[90%] max-h-[70%] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex gap-2 mb-2">
              <input type="text" value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })}
                className="flex-1 bg-surface text-xs text-text-primary px-2 py-1 rounded border border-border-subtle outline-none" />
              <select value={editing.category} onChange={e => setEditing({ ...editing, category: e.target.value })}
                className="bg-surface text-xs text-text-secondary px-1.5 py-0.5 rounded border border-border-subtle outline-none">
                {Object.entries(CATEGORIES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </div>
            <textarea value={editing.content} onChange={e => setEditing({ ...editing, content: e.target.value })}
              className="flex-1 bg-surface text-xs text-text-secondary p-2 rounded border border-border-subtle outline-none resize-none min-h-[100px] font-mono" />
            <div className="flex justify-end gap-1 mt-2"><span className="dialog-action-group">
              <button onClick={() => setEditing(null)} className="text-xs text-text-muted px-2 py-0.5 rounded hover:bg-surface-hover">取消</button>
              <button onClick={saveEdit} className="text-xs text-white bg-accent px-2 py-0.5 rounded hover:opacity-90">保存</button></span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function PromptCard({ item, onInject, onEdit, onDelete }: { item: PromptItem; onInject: () => void; onEdit: () => void; onDelete: () => void }) {
  return (
    <div className="px-3 py-2 border-b border-border-subtle/30 hover:bg-sidebar-hover group">
      <div className="flex items-center gap-2">
        <span className="text-xs text-text-primary font-medium truncate flex-1">{item.name}</span>
        <span className="text-xs text-text-placeholder bg-surface px-1.5 py-0.5 rounded">{Object.hasOwn(CATEGORIES, item.category) ? CATEGORIES[item.category] : item.category}</span>
      </div>
      <div className="text-xs text-text-muted mt-0.5 line-clamp-2 font-mono">{item.content}</div>
      <div className="flex items-center gap-1 mt-1">
        <button onClick={onInject} className="text-xs text-accent px-1.5 py-0.5 rounded hover:bg-surface">插入终端</button>
        <button onClick={onEdit} className="text-xs text-text-muted px-1.5 py-0.5 rounded hover:bg-surface">编辑</button>
        <button onClick={onDelete} className="text-xs text-red-400 px-1.5 py-0.5 rounded hover:bg-surface">删除</button>
      </div>
    </div>
  )
}
