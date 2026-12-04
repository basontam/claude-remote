import React, { useEffect, useMemo, useRef } from 'react'
import type { ConversationEvent as Event, Reference } from '../../shared/conversation'
import ToolRow from './ConversationToolRow'

export const EXPLORATION_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'ToolSearch',
  'LSP',
  'WebSearch',
  'WebFetch',
])

export function isExplorationTool(event: Event): boolean {
  return event.kind === 'start' && !!event.name && EXPLORATION_TOOLS.has(event.name)
}

interface Props {
  items: Event[]
  results: Map<string, Event>
  root: string
  connected: boolean
  open: (r: Reference, source: string) => void
  terminal?: () => void
}

export default function ConversationToolGroup({ items, results, root, connected, open, terminal }: Props) {
  const details = useRef<HTMLDetailsElement>(null)
  const stats = useMemo(() => {
    let reads = 0
    let searches = 0
    let others = 0
    let pending = 0
    let failed = 0
    let minStart = Infinity
    let maxEnd = -Infinity
    let activeText = ''

    for (const item of items) {
      if (item.name === 'Read') reads++
      else if (item.name === 'Grep' || item.name === 'Glob' || item.name === 'WebSearch' || item.name === 'ToolSearch') searches++
      else others++

      const startTs = Date.parse(item.time)
      if (Number.isFinite(startTs)) minStart = Math.min(minStart, startTs)

      const res = results.get(item.tool || '')
      if (!res) {
        pending++
        activeText = item.text || item.name || ''
      } else {
        if (res.failed) failed++
        const endTs = Date.parse(res.time)
        if (Number.isFinite(endTs)) maxEnd = Math.max(maxEnd, endTs)
      }
    }

    const parts: string[] = []
    if (reads) parts.push(`读取 ${reads} 个文件`)
    if (searches) parts.push(`搜索 ${searches} 次`)
    if (others) parts.push(`${others} 项查询`)

    const durationMs = pending === 0 && Number.isFinite(minStart) && Number.isFinite(maxEnd) && maxEnd >= minStart
      ? maxEnd - minStart
      : NaN

    return {
      label: parts.join(' · ') || `${items.length} 项只读查询`,
      pending,
      failed,
      durationMs,
      activeText,
    }
  }, [items, results])

  useEffect(() => {
    if (stats.failed > 0 && details.current) {
      details.current.open = true
    }
  }, [stats.failed])

  const statusText = stats.failed > 0
    ? `${stats.failed} 项失败`
    : stats.pending > 0
      ? connected
        ? `进行中 (${items.length - stats.pending}/${items.length})`
        : '等待工具结果'
      : '已完成'

  return (
    <details ref={details} className="chat-operation chat-tool-group" data-failed={stats.failed > 0 || undefined}>
      <summary>
        <svg className={'chat-terminal-icon' + (stats.pending > 0 && connected ? ' working' : '')} width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <circle cx="9" cy="9" r="5.5" />
          <path d="m13.5 13.5 4 4" strokeLinecap="round" />
        </svg>
        <span className="chat-group-title">
          已探索 · {stats.label}
          {stats.pending > 0 && stats.activeText ? ` · ${stats.activeText}` : ''}
        </span>
        <small data-failed={stats.failed > 0 || undefined}>
          {statusText}
          {Number.isFinite(stats.durationMs) ? ` · ${(stats.durationMs / 1000).toFixed(1)} 秒` : ''}
        </small>
        <span aria-hidden="true" className="chat-chevron">›</span>
      </summary>
      <div className="chat-tool-group-body">
        {items.map(item => (
          <ToolRow
            key={item.id}
            event={item}
            result={results.get(item.tool || '')}
            root={root}
            connected={connected}
            open={ref => open(ref, item.id)}
            terminal={terminal}
          />
        ))}
      </div>
    </details>
  )
}
