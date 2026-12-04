import React, { useEffect, useState } from 'react'

interface Todo {
  content: string
  status: string
}

interface ClaudeState {
  sessionId: string | null
  todos: Todo[]
  isWorking: boolean
  currentTool: string | null
}

interface Props {
  paneId: number | null
}

const COLUMNS = [
  { key: 'pending', label: '待处理', color: 'text-yellow-400', bg: 'bg-yellow-900/10' },
  { key: 'in_progress', label: '进行中', color: 'text-blue-400', bg: 'bg-blue-900/10' },
  { key: 'completed', label: '已完成', color: 'text-green-400', bg: 'bg-green-900/10' },
]

export default function KanbanPanel({ paneId }: Props) {
  const [todos, setTodos] = useState<Todo[]>([])
  const [isWorking, setIsWorking] = useState(false)

  useEffect(() => {
    if (!window.ttmux?.claude?.onUpdate) return
    const handler = (states: Record<number, ClaudeState>) => {
      if (paneId != null && states[paneId]) {
        setTodos(states[paneId].todos || [])
        setIsWorking(states[paneId].isWorking)
      }
    }
    const unsub = window.ttmux.claude.onUpdate(handler)
    return unsub
  }, [paneId])

  // 首次加载
  useEffect(() => {
    if (paneId == null) return
    window.ttmux?.claude?.state(paneId).then((s: any) => {
      if (s?.todos) setTodos(s.todos)
    })
  }, [paneId])

  const grouped: Record<string, Todo[]> = { pending: [], in_progress: [], completed: [] }
  for (const t of todos) {
    const key = t.status === 'in_progress' ? 'in_progress' : t.status === 'completed' ? 'completed' : 'pending'
    grouped[key].push(t)
  }

  const total = todos.length
  const done = grouped.completed.length
  const progress = total > 0 ? Math.round((done / total) * 100) : 0

  return (
    <div className="h-full flex flex-col bg-term-bg">
      {/* 进度标题 */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-border-subtle bg-sidebar-bg">
        <span className="text-xs text-text-muted font-medium uppercase tracking-wider flex items-center gap-2">
          任务进度
          {isWorking && <span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />}
        </span>
        {total > 0 && (
          <span className="text-xs text-text-muted">
            {done}/{total} ({progress}%)
          </span>
        )}
      </div>

      {/* 进度条 */}
      {total > 0 && (
        <div className="px-3 py-1.5 border-b border-border-subtle">
          <div className="h-1.5 bg-surface rounded-full overflow-hidden">
            <div
              className="h-full bg-green-500 rounded-full transition-all duration-500"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      {/* 任务 */}
      {total === 0 ? (
        <div className="flex-1 flex items-center justify-center">
          <div className="text-center text-xs text-text-muted p-4">
            <div className="text-2xl mb-2 opacity-30">📋</div>
            <div>暂无任务</div>
            <div className="text-text-placeholder mt-1">
              Claude 记录的任务会显示在这里
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-2 space-y-3">
          {COLUMNS.map(col => {
            const items = grouped[col.key]
            if (items.length === 0) return null
            return (
              <div key={col.key}>
                <div className={`flex items-center gap-2 px-2 py-1 ${col.color}`}>
                  <span className="text-xs font-medium uppercase tracking-wider">{col.label}</span>
                  <span className="text-xs opacity-60">{items.length}</span>
                </div>
                <div className="space-y-1 mt-1">
                  {items.map((item, idx) => (
                    <TaskCard key={`${col.key}-${idx}`} todo={item} column={col} />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function TaskCard({ todo, column }: { todo: Todo; column: typeof COLUMNS[number] }) {
  return (
    <div className={`px-3 py-2 rounded-md border border-border-subtle/50 ${column.bg} text-xs text-text-secondary`}>
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 flex-shrink-0 ${column.color}`}>
          {column.key === 'completed' ? '✓' : column.key === 'in_progress' ? '◉' : '○'}
        </span>
        <span className="flex-1 leading-relaxed">{todo.content}</span>
      </div>
    </div>
  )
}
