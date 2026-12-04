import React, { useState, useRef, useEffect, useCallback } from 'react'
import type { Workspace } from '../App'

interface Props {
  workspaces: Workspace[]
  activeId: number | null
  onSelect: (id: number) => void
  onClose: () => void
}

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

export default function WorkspaceSwitcher({ workspaces, activeId, onSelect, onClose }: Props) {
  const [query, setQuery] = useState('')
  const [selectedIdx, setSelectedIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const filtered = workspaces.filter(ws => {
    if (!query) return true
    const q = query.toLowerCase()
    return ws.name.toLowerCase().includes(q) ||
      (ws.cwd || '').toLowerCase().includes(q) ||
      (ws.gitBranch || '').toLowerCase().includes(q)
  })

  // Reset selection when filter changes
  useEffect(() => {
    setSelectedIdx(0)
  }, [query])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onClose()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIdx(i => Math.min(i + 1, filtered.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIdx(i => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (filtered[selectedIdx]) {
        onSelect(filtered[selectedIdx].id)
      }
    }
  }, [filtered, selectedIdx, onClose, onSelect])

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] bg-black/30" onClick={onClose}>
      <div
        className="bg-sidebar-bg border border-border-subtle rounded-xl shadow-2xl w-96 overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="p-3 border-b border-border-subtle">
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Switch workspace... (type to filter)"
            className="w-full px-3 py-2 bg-term-bg text-text-primary text-sm rounded-lg border border-border-subtle focus:border-accent focus:outline-none"
          />
        </div>
        <div className="max-h-64 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="p-4 text-center text-xs text-text-muted">No matching workspaces</div>
          ) : (
            filtered.map((ws, idx) => (
              <div
                key={ws.id}
                onClick={() => onSelect(ws.id)}
                className={`px-4 py-2.5 cursor-pointer transition-colors ${
                  idx === selectedIdx ? 'bg-accent/10' : 'hover:bg-sidebar-hover'
                } ${ws.id === activeId ? 'border-l-2 border-accent-green' : ''}`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-text-primary truncate">{ws.name}</span>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {ws.gitBranch && (
                      <span className="text-[10px] px-1.5 py-0.5 bg-green-500/10 text-green-600 rounded">
                        ⎇ {ws.gitBranch}
                      </span>
                    )}
                    {ws.lastSession && (
                      <span className="text-[10px] text-text-placeholder">
                        {ws.lastSession.messageCount} msgs
                      </span>
                    )}
                  </div>
                </div>
                {ws.cwd && (
                  <div className="text-xs text-text-muted mt-0.5 truncate">
                    {ws.cwd}
                  </div>
                )}
                {ws.lastSession && (
                  <div className="text-xs text-text-placeholder mt-0.5 truncate flex items-center gap-2">
                    <span className="truncate">{ws.lastSession.title}</span>
                    <span className="flex-shrink-0">{formatRelativeTime(ws.lastSession.updatedAt)}</span>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
        <div className="p-2 border-t border-border-subtle text-center text-[10px] text-text-placeholder">
          ↑↓ navigate · Enter select · Esc close
        </div>
      </div>
    </div>
  )
}
