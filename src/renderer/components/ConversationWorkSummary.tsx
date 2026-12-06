import React from 'react'
import type { WorkProcessSummary } from '../utils/conversationWork'
import ClaudeOrbitSpinner from './ClaudeOrbitSpinner'

interface Props {
  summary: WorkProcessSummary
  open: boolean
  completed: boolean
  onToggle: () => void
  children: React.ReactNode
}

export default function ConversationWorkSummary({ summary, open, completed, onToggle, children }: Props) {
  const statusLabel = !completed ? '执行过程' : '工作过程'
  return (
    <div
      className="chat-work-summary"
      data-open={open ? 'true' : 'false'}
      data-completed={completed ? 'true' : 'false'}
      data-failed={summary.failedCount > 0 ? 'true' : undefined}
    >
      <button
        type="button"
        className="chat-work-summary-trigger"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span aria-hidden="true" className="chat-work-chevron">›</span>
        {!completed ? (
          <ClaudeOrbitSpinner size={15} />
        ) : (
          <span className="chat-work-dot" aria-hidden="true" />
        )}
        <span className="chat-work-label">{statusLabel}</span>
        <span className="chat-work-metrics">{summary.headline}</span>
        {summary.failedCount > 0 && (
          <span className="chat-work-failed">{summary.failedCount} 项失败</span>
        )}
        <span className="chat-work-right">
          {summary.durationLabel && <span className="chat-work-duration">{summary.durationLabel}</span>}
          <span className="chat-work-action">{open ? '收起' : '展开'}</span>
        </span>
      </button>
      {open && <div className="chat-work-body">{children}</div>}
    </div>
  )
}
