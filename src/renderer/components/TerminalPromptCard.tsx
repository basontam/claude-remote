import React, { useEffect, useRef, useState } from 'react'
import {
  buildPromptKeystrokes,
  dispatchPromptKeystrokes,
  type PromptAction,
  type TerminalInteractivePrompt,
  type TerminalPromptOption,
} from '../utils/terminalPrompt'

interface Props {
  prompt: TerminalInteractivePrompt
  pty: number
  shared?: boolean
  onOpenTerminal: () => void
}

function customPlaceholder(option: TerminalPromptOption): string {
  const lower = option.label.toLowerCase()
  if (lower.includes('change') || lower.includes('differently')) return '输入修改建议或说明（回车提交）…'
  if (lower.includes('type something') || lower.startsWith('other')) return '输入自定义回答（回车提交）…'
  return `${option.label}（回车提交）…`
}

export default function TerminalPromptCard({ prompt, pty, shared, onOpenTerminal }: Props) {
  const [customTexts, setCustomTexts] = useState<Record<number, string>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [contextExpanded, setContextExpanded] = useState(false)
  const busyTimer = useRef<ReturnType<typeof setTimeout>>()
  const submitting = useRef(false)
  const prevId = useRef(prompt.id)
  const prevSig = useRef(prompt.signature)

  // 切换到新问题/新审批时重置输入草稿与展开状态；同一多选题内勾选变化只清掉发送态。
  useEffect(() => {
    if (prevId.current !== prompt.id) {
      prevId.current = prompt.id
      setCustomTexts({})
      setContextExpanded(false)
    }
    if (prevSig.current !== prompt.signature) {
      prevSig.current = prompt.signature
      clearTimeout(busyTimer.current)
      submitting.current = false
      setBusyKey(null)
      setError('')
    }
  }, [prompt.id, prompt.signature])

  useEffect(() => () => clearTimeout(busyTimer.current), [])

  async function sendAction(key: string, action: PromptAction) {
    if (submitting.current) return
    const steps = buildPromptKeystrokes(prompt, action)
    if (!steps.length) return
    submitting.current = true
    setBusyKey(key)
    setError('')
    try {
      await dispatchPromptKeystrokes(steps, data => window.ttmux.pty.write(pty, data))
      // 终端状态刷新后会在 useEffect 中立刻清零；兜底 900ms 释放防卡死。
      clearTimeout(busyTimer.current)
      busyTimer.current = setTimeout(() => {
        submitting.current = false
        setBusyKey(null)
      }, 900)
    } catch {
      submitting.current = false
      setBusyKey(null)
      setError('发送到远端终端失败，请重试或切换到终端模式处理')
    }
  }

  const displayOptions = prompt.options.filter(o => !o.isSubmit)
  const submitOption = prompt.options.find(o => o.isSubmit)
  const collapsedContext = prompt.contextLines.length > 4 && !contextExpanded
  const visibleContext = collapsedContext ? prompt.contextLines.slice(0, 4) : prompt.contextLines
  const activeTabIdx = prompt.tabs ? prompt.tabs.findIndex(t => t.active) : -1

  return (
    <section
      className="terminal-prompt-card"
      data-kind={prompt.kind}
      role="region"
      aria-label={`终端交互询问：${prompt.title}`}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        if (e.key === 'Escape' && prompt.canCancel) {
          e.preventDefault()
          e.stopPropagation()
          void sendAction('cancel', { type: 'cancel' })
        }
      }}
    >
      <header className="terminal-prompt-head">
        <span className="terminal-prompt-badge" data-kind={prompt.kind}>{prompt.badge}</span>
        {prompt.tabs && prompt.tabs.length > 0 && (
          <nav className="terminal-prompt-tabs" aria-label="问题进度">
            {prompt.tabs.map((tab, i) => (
              <span
                key={`${tab.label}-${i}`}
                className="terminal-prompt-tab"
                data-done={tab.done || undefined}
                data-active={tab.active || undefined}
              >
                {tab.done ? '✓' : tab.active ? '●' : '○'} {tab.label}
              </span>
            ))}
            {activeTabIdx >= 0 && (
              <small className="terminal-prompt-progress">{activeTabIdx + 1}/{prompt.tabs.length}</small>
            )}
          </nav>
        )}
        <div className="terminal-prompt-head-actions">
          <button type="button" className="terminal-prompt-link" onClick={onOpenTerminal}>查看终端</button>
          {prompt.canCancel && (
            <button
              type="button"
              className="terminal-prompt-esc"
              disabled={busyKey !== null}
              title="取消当前询问 (Esc)"
              onClick={() => void sendAction('cancel', { type: 'cancel' })}
            >
              Esc
            </button>
          )}
        </div>
      </header>

      <h3 className="terminal-prompt-title">{prompt.title}</h3>

      {visibleContext.length > 0 && (
        <div className="terminal-prompt-context-wrap">
          <pre className="terminal-prompt-context">{visibleContext.join('\n')}</pre>
          {prompt.contextLines.length > 4 && (
            <button
              type="button"
              className="terminal-prompt-expand"
              onClick={() => setContextExpanded(v => !v)}
            >
              {contextExpanded ? '收起详情' : `展开全部 ${prompt.contextLines.length} 行`}
            </button>
          )}
        </div>
      )}

      <div className="terminal-prompt-options" role={prompt.multiSelect ? 'group' : 'radiogroup'} aria-label="可选项">
        {displayOptions.map(option => {
          if (option.freeText) {
            const value = customTexts[option.index] ?? ''
            const canPlainSelect = /^no\b/i.test(option.label.trim())
            return (
              <div
                key={option.index}
                className="terminal-prompt-free-row"
                data-selected={option.selected || undefined}
              >
                {option.number !== undefined && <span className="terminal-prompt-num">{option.number}</span>}
                <input
                  type="text"
                  className="terminal-prompt-free-input"
                  value={value}
                  disabled={busyKey !== null}
                  placeholder={customPlaceholder(option)}
                  aria-label={option.label}
                  onChange={e => setCustomTexts(prev => ({ ...prev, [option.index]: e.target.value }))}
                  onKeyDown={e => {
                    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      if (value.trim()) {
                        void sendAction(`text-${option.index}`, { type: 'text', index: option.index, text: value })
                      } else if (canPlainSelect) {
                        void sendAction(`opt-${option.index}`, { type: 'select', index: option.index })
                      }
                    }
                  }}
                />
                {canPlainSelect && !value.trim() ? (
                  <button
                    type="button"
                    className="terminal-prompt-free-submit secondary"
                    disabled={busyKey !== null}
                    onClick={() => void sendAction(`opt-${option.index}`, { type: 'select', index: option.index })}
                  >
                    {busyKey === `opt-${option.index}` ? '提交中…' : '拒绝'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="terminal-prompt-free-submit"
                    disabled={busyKey !== null || !value.trim()}
                    onClick={() => void sendAction(`text-${option.index}`, { type: 'text', index: option.index, text: value })}
                  >
                    {busyKey === `text-${option.index}` ? '发送中…' : '发送'}
                  </button>
                )}
              </div>
            )
          }

          const isPending = busyKey === `opt-${option.index}`
          return (
            <button
              key={option.index}
              type="button"
              className="terminal-prompt-option"
              data-selected={option.selected || undefined}
              data-checked={option.checked || undefined}
              disabled={busyKey !== null}
              onClick={() =>
                void sendAction(
                  `opt-${option.index}`,
                  prompt.multiSelect ? { type: 'toggle', index: option.index } : { type: 'select', index: option.index },
                )
              }
            >
              {prompt.multiSelect ? (
                <span className="terminal-prompt-check" aria-hidden="true">{option.checked ? '☑' : '☐'}</span>
              ) : (
                option.number !== undefined && <span className="terminal-prompt-num">{option.number}</span>
              )}
              <span className="terminal-prompt-option-body">
                <strong>{option.label}</strong>
                {option.description && <small>{option.description}</small>}
              </span>
              {isPending && <span className="terminal-prompt-pending">发送中…</span>}
            </button>
          )
        })}
      </div>

      {(prompt.multiSelect || shared || error) && (
        <footer className="terminal-prompt-footer">
          {prompt.multiSelect && (
            <div className="terminal-prompt-footer-actions">
              <button
                type="button"
                className="primary"
                disabled={busyKey !== null}
                onClick={() => void sendAction('submit', { type: 'submit' })}
              >
                {busyKey === 'submit' ? '正在提交…' : submitOption?.label || '确认提交'}
              </button>
              {prompt.canCancel && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void sendAction('cancel', { type: 'cancel' })}
                >
                  取消
                </button>
              )}
            </div>
          )}
          {shared && <small className="terminal-prompt-shared">其他设备也在连接此会话，操作将同步到远端终端</small>}
          {error && <small className="terminal-prompt-error" role="alert">{error}</small>}
        </footer>
      )}
    </section>
  )
}
