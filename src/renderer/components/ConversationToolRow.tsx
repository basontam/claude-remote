import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationEvent as Event, Reference } from '../../shared/conversation'
import ChatMarkdown, { CopyText, linkedText, type LinkContext } from './ChatMarkdown'
import DiffBlock from './DiffBlock'
import { ansiSegmentClassName, hasAnsiCodes, isPlainAnsiStyle, parseAnsiSegments } from '../utils/ansiRender'
import { deliveryReference } from './fileReference'

// 共享单秒表时钟：多工具并行运行时全局只挂一个 setInterval，避免 N 个计时器并发重绘。
let sharedNow = Date.now()
let sharedTimer: ReturnType<typeof setInterval> | undefined
const sharedListeners = new Set<() => void>()

function subscribeSecondTick(listener: () => void): () => void {
  sharedListeners.add(listener)
  if (!sharedTimer) {
    sharedNow = Date.now()
    sharedTimer = setInterval(() => {
      sharedNow = Date.now()
      for (const fn of sharedListeners) fn()
    }, 1000)
  }
  return () => {
    sharedListeners.delete(listener)
    if (sharedListeners.size === 0 && sharedTimer) {
      clearInterval(sharedTimer)
      sharedTimer = undefined
    }
  }
}

function useSharedSecondTick(active: boolean): number {
  const [, bump] = useState(0)
  useEffect(() => {
    if (!active) return
    return subscribeSecondTick(() => bump(n => n + 1))
  }, [active])
  return sharedNow
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

function ToolIcon({ name, working }: { name?: string; working: boolean }) {
  const cls = 'chat-terminal-icon' + (working ? ' working' : '')
  if (name === 'Read') {
    return (
      <svg className={cls} width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M5 2.5h7l3.5 3.5V17.5h-10.5z" strokeLinejoin="round" />
        <path d="M12 2.5V6h3.5M7.5 10h5M7.5 13h4" strokeLinecap="round" />
      </svg>
    )
  }
  if (name && EDIT_TOOLS.has(name)) {
    return (
      <svg className={cls} width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M13.5 3.5 16.5 6.5 7 16H4v-3z" strokeLinejoin="round" />
      </svg>
    )
  }
  if (name === 'Grep' || name === 'Glob' || name === 'WebSearch' || name === 'ToolSearch') {
    return (
      <svg className={cls} width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <circle cx="9" cy="9" r="5.5" />
        <path d="m13.5 13.5 4 4" strokeLinecap="round" />
      </svg>
    )
  }
  if (name === 'TodoWrite') {
    return (
      <svg className={cls} width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <rect x="3" y="3" width="14" height="14" rx="2" />
        <path d="m6.5 10 2.2 2.2 4.8-4.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg className={cls} width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" aria-hidden="true">
      <rect x="1.5" y="3" width="17" height="14" rx="2" />
      <path className="prompt" d="m5 7 3 3-3 3" />
      <path className="cursor" d="M10 13h4" />
    </svg>
  )
}

function renderToolPreOutput(text: string, ctx: LinkContext) {
  if (!hasAnsiCodes(text)) {
    return <pre>{linkedText(text, ctx)}</pre>
  }
  const segments = parseAnsiSegments(text)
  return (
    <pre className="chat-ansi-pre">
      {segments.map((seg, idx) => {
        const content = linkedText(seg.text, ctx)
        if (isPlainAnsiStyle(seg.style)) {
          return <React.Fragment key={idx}>{content}</React.Fragment>
        }
        const className = ansiSegmentClassName(seg.style) || undefined
        const inlineStyle: React.CSSProperties | undefined =
          seg.style.fgHex || seg.style.bgHex
            ? {
                ...(seg.style.fgHex ? { color: seg.style.fgHex } : {}),
                ...(seg.style.bgHex ? { backgroundColor: seg.style.bgHex } : {}),
              }
            : undefined
        return (
          <span key={idx} className={className} style={inlineStyle}>
            {content}
          </span>
        )
      })}
    </pre>
  )
}

export default function ToolRow({
  event,
  result,
  root,
  open,
  terminal,
  connected,
}: {
  event: Event
  result?: Event
  root: string
  open: (r: Reference) => void
  terminal?: () => void
  connected: boolean
}) {
  const [md, asMarkdown] = useState(false)
  const approval = ['AskUserQuestion', 'ExitPlanMode'].includes(event.name || '')
  const details = useRef<HTMLDetailsElement>(null)
  const working = !result && connected
  const now = useSharedSecondTick(working)

  useEffect(() => {
    if (result?.failed && details.current) details.current.open = true
  }, [result?.id, result?.failed])

  const isEdit = !!event.name && EDIT_TOOLS.has(event.name)
  const diffInfo = useMemo(() => {
    if (!isEdit) return undefined
    const raw =
      result?.patch ||
      (event.before || event.after
        ? [
            ...(event.before ? event.before.split('\n').map(s => '-' + s) : []),
            ...(event.after ? event.after.split('\n').map(s => '+' + s) : []),
          ].join('\n')
        : '')
    if (!raw) return undefined
    const lines = raw.split('\n')
    let added = 0
    let removed = 0
    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++
      else if (line.startsWith('-') && !line.startsWith('---')) removed++
    }
    return { raw, lines, added, removed }
  }, [isEdit, result?.patch, event.before, event.after])

  const todoSummary = useMemo(() => {
    if (event.name !== 'TodoWrite' || !event.todos?.length) return undefined
    const done = event.todos.filter(t => t.status === 'completed').length
    const active = event.todos.find(t => t.status === 'in_progress')?.content
    return { done, total: event.todos.length, active, items: event.todos }
  }, [event.name, event.todos])

  const fileRef = useMemo(
    () => (event.path ? deliveryReference(event.path, event.cwd, root) : null),
    [event.path, event.cwd, root],
  )

  const status = result
    ? result.failed
      ? '失败'
      : '已完成'
    : approval
      ? '等待用户输入'
      : '等待工具结果'
  const duration = (result ? Date.parse(result.time) : connected ? now : NaN) - Date.parse(event.time)
  const ctx = { root, cwd: event.cwd, open }

  return (
    <details ref={details} className="chat-operation">
      <summary>
        <ToolIcon name={event.name} working={working} />
        <code>
          {todoSummary
            ? `任务清单 · ${todoSummary.done}/${todoSummary.total}${todoSummary.active ? ' · ' + todoSummary.active : ''}`
            : event.text}
        </code>
        {diffInfo && (diffInfo.added > 0 || diffInfo.removed > 0) && (
          <span className="chat-diff-stat" aria-label={`新增 ${diffInfo.added} 行，删除 ${diffInfo.removed} 行`}>
            {diffInfo.added > 0 && <em data-diff="add">+{diffInfo.added}</em>}
            {diffInfo.removed > 0 && <em data-diff="del">-{diffInfo.removed}</em>}
          </span>
        )}
        <small data-failed={result?.failed}>
          {status}
          {result?.code != null && result.code !== 0 ? ` (${result.code})` : ''}
          {Number.isFinite(duration) && duration >= 0 ? ' · ' + (duration / 1000).toFixed(1) + ' 秒' : ''}
        </small>
        <span aria-hidden="true" className="chat-chevron">›</span>
      </summary>
      <div className="chat-output">
        <div>
          <CopyText value={event.text} label="复制操作" />
          {fileRef && (
            <button type="button" className="chat-path" onClick={() => open(fileRef)}>
              预览源码
            </button>
          )}
          {result?.text && (
            <>
              <CopyText value={result.text} label="复制输出" />
              {(!diffInfo || result.failed) && (
                <button type="button" onClick={() => asMarkdown(!md)}>
                  {md ? '原文' : '按 Markdown 查看'}
                </button>
              )}
            </>
          )}
          {result?.code != null && <span>退出码 {result.code}</span>}
          {!result && terminal && (
            <button type="button" onClick={terminal}>
              切换到终端模式
            </button>
          )}
        </div>
        {todoSummary && (
          <ul className="chat-todo-list" aria-label="任务进度">
            {todoSummary.items.map((item, i) => (
              <li key={i} data-status={item.status}>
                <span aria-hidden="true">
                  {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : '○'}
                </span>
                <span>{item.content}</span>
              </li>
            ))}
          </ul>
        )}
        {diffInfo && (
          <DiffBlock
            code={diffInfo.raw}
            title={event.path ? event.path.split('/').filter(Boolean).pop() : '变更对比'}
            compact
          />
        )}
        {result?.text &&
          (!diffInfo || result.failed) &&
          (md ? <ChatMarkdown ctx={ctx} value={result.text} /> : renderToolPreOutput(result.text, ctx))}
      </div>
    </details>
  )
}
