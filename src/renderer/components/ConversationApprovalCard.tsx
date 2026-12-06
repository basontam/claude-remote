import React, { useState } from 'react'
import type { ApprovalAction, RemoteApprovalItem } from '../../shared/sessionControls'

interface Props {
  item: RemoteApprovalItem
  onRespond: (requestId: string, action: ApprovalAction, reason?: string) => Promise<string | undefined>
  onOpenTerminal: () => void
}

function summarizeInput(item: RemoteApprovalItem): { title: string; body?: string; path?: string; diff?: string[] } {
  const input = item.toolInput || {}
  if (item.tool === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : ''
    const desc = typeof input.description === 'string' ? input.description : ''
    return { title: desc || '执行终端命令', body: command || JSON.stringify(input, null, 2) }
  }
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(item.tool)) {
    const filePath = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : ''
    const oldStr = typeof input.old_string === 'string' ? input.old_string : ''
    const newStr = typeof input.new_string === 'string' ? input.new_string : typeof input.content === 'string' ? input.content : ''
    const diff =
      oldStr || newStr
        ? [
            ...(oldStr ? oldStr.split('\n').slice(0, 14).map(l => '-' + l) : []),
            ...(newStr ? newStr.split('\n').slice(0, 14).map(l => '+' + l) : []),
          ]
        : undefined
    return { title: item.tool === 'Write' ? '写入文件' : '修改文件', path: filePath, diff }
  }
  if (item.tool === 'ExitPlanMode') {
    return { title: '计划已就绪，确认是否开始执行？' }
  }
  if (item.tool === 'AskUserQuestion') {
    const questions = Array.isArray(input.questions) ? input.questions : []
    const first = questions[0] && typeof questions[0] === 'object' ? (questions[0] as Record<string, unknown>).question : undefined
    return {
      title: 'Claude 需要你选择交互问卷选项',
      body: typeof first === 'string' ? first : '请在终端模式中完成选项选择。',
    }
  }
  return {
    title: '请求调用工具',
    body: Object.keys(input).length > 0 ? JSON.stringify(input, null, 2).slice(0, 1200) : undefined,
  }
}

export default function ConversationApprovalCard({ item, onRespond, onOpenTerminal }: Props) {
  const [submitting, setSubmitting] = useState<ApprovalAction | null>(null)
  const [showDenyReason, setShowDenyReason] = useState(false)
  const [denyReason, setDenyReason] = useState('')
  const [detailOpen, setDetailOpen] = useState(false)
  const [error, setError] = useState('')

  const summary = summarizeInput(item)
  const isQuestion = item.tool === 'AskUserQuestion'
  const canAlways = Array.isArray(item.permissionSuggestions) && item.permissionSuggestions.length > 0
  const bodyCodeHeavy = Boolean(summary.body && (summary.body.length > 160 || summary.body.split('\n').length > 4 || /^\s*[\[{]/.test(summary.body)))

  async function trigger(action: ApprovalAction, reason?: string, switchToTerminal = true) {
    if (submitting) return
    setSubmitting(action)
    setError('')
    const err = await onRespond(item.id, action, reason)
    if (err) {
      setError(err)
      setSubmitting(null)
    } else if (action === 'fallback' && switchToTerminal) {
      onOpenTerminal()
    }
  }

  return (
    <section className="chat-approval-card" role="region" aria-label="远端工具审批">
      <header className="chat-approval-head">
        <span className="chat-approval-badge">{item.tool}</span>
        {item.cwd && <small title={item.cwd}>{item.cwd.split('/').filter(Boolean).pop() || item.cwd}</small>}
        <button type="button" className="terminal-prompt-link" onClick={onOpenTerminal}>
          查看终端
        </button>
      </header>
      <h3 className="chat-approval-title">{summary.title}</h3>
      {summary.path && <code className="chat-approval-path">{summary.path}</code>}
      {summary.body && (!bodyCodeHeavy || detailOpen) && <pre className="chat-approval-body">{summary.body}</pre>}
      {bodyCodeHeavy && (
        <button type="button" className="terminal-prompt-expand" onClick={() => setDetailOpen(v => !v)}>
          {detailOpen ? '收起原始参数' : '查看原始参数详情'}
        </button>
      )}
      {summary.diff && (
        <pre className="chat-inline-diff chat-approval-diff">
          {summary.diff.map((line, i) => (
            <div key={i} data-change={line[0]}>
              {line}
            </div>
          ))}
        </pre>
      )}
      {!item.exclusive ? (
        <div className="chat-approval-footer">
          <small role="status">其他设备也在使用此会话，请在终端模式中审批。</small>
          <button type="button" onClick={onOpenTerminal}>
            切换到终端模式
          </button>
        </div>
      ) : isQuestion ? (
        <div className="chat-approval-actions">
          <button
            type="button"
            className="primary"
            disabled={!!submitting}
            onClick={() => void trigger('fallback', undefined, false)}
          >
            {submitting === 'fallback' ? '正在加载选项…' : '展开选项回答'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={!!submitting}
            onClick={() => void trigger('fallback', undefined, true)}
          >
            在终端模式回答
          </button>
        </div>
      ) : (
        <>
          {showDenyReason && (
            <div className="chat-approval-reason">
              <input
                type="text"
                placeholder="可选：说明拒绝原因或修改建议…"
                value={denyReason}
                maxLength={500}
                onChange={e => setDenyReason(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                    e.preventDefault()
                    void trigger('deny', denyReason.trim() || undefined)
                  }
                }}
              />
            </div>
          )}
          <div className="chat-approval-actions chat-approval-equal-row">
            <button
              type="button"
              className="danger"
              disabled={!!submitting}
              onClick={() => {
                if (!showDenyReason) {
                  setShowDenyReason(true)
                  return
                }
                void trigger('deny', denyReason.trim() || undefined)
              }}
            >
              {submitting === 'deny' ? '正在拒绝…' : showDenyReason ? '确认拒绝' : '拒绝'}
            </button>
            {canAlways && (
              <button
                type="button"
                disabled={!!submitting}
                onClick={() => void trigger('always_allow')}
              >
                {submitting === 'always_allow' ? '正在提交…' : '本会话允许'}
              </button>
            )}
            <button
              type="button"
              className="primary"
              disabled={!!submitting}
              onClick={() => void trigger('allow')}
            >
              {submitting === 'allow' ? '正在提交…' : item.tool === 'ExitPlanMode' ? '批准执行计划' : '允许'}
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="chat-approval-error" role="status">
          {error}
        </p>
      )}
    </section>
  )
}
