import React, { useState, useEffect, useRef } from 'react'

interface Props {
  onSearch: (query: string, direction: 'next' | 'prev') => void
  onClose: () => void
}

export default function SearchBar({ onSearch, onClose }: Props) {
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  return (
    <div className="absolute top-2 right-2 bg-sidebar-bg border border-border-subtle rounded-md shadow-lg flex items-center px-2 py-1 gap-1 z-10">
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose()
          else if (e.key === 'Enter') onSearch(query, e.shiftKey ? 'prev' : 'next')
        }}
        placeholder="Find..."
        className="bg-transparent text-sm text-text-primary outline-none w-48 px-2"
      />
      <button
        onClick={() => onSearch(query, 'prev')}
        className="text-text-muted hover:text-text-primary px-1"
        title="Previous (Shift+Enter)"
      >↑</button>
      <button
        onClick={() => onSearch(query, 'next')}
        className="text-text-muted hover:text-text-primary px-1"
        title="Next (Enter)"
      >↓</button>
      <button
        onClick={onClose}
        className="text-text-muted hover:text-text-primary px-1"
      >✕</button>
    </div>
  )
}
