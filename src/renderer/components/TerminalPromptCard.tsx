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

const RECOMMENDED_RE = /推荐|recommended|^yes\b|^是$|允许|同意|批准|确认|继续|proceed|approve|allow/i
const NEGATIVE_RE = /拒绝|取消|否|^no\b|deny|cancel|reject/i

function isRecommendedOption(
  option: TerminalPromptOption,
  all: TerminalPromptOption[],
  idx: number,
  multiSelect: boolean,
): boolean {
  if (option.isSubmit) return true
  if (RECOMMENDED_RE.test(option.label)) return true
  if (multiSelect) return false
  const anyExplicit = all.some(o => o.isSubmit || RECOMMENDED_RE.test(o.label))
  if (!anyExplicit && all.length <= 3 && idx === 0 && !NEGATIVE_RE.test(option.label)) return true
  return false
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
  const choiceOptions = displayOptions.filter(o => !o.freeText)
  const freeTextOptions = displayOptions.filter(o => o.freeText)
  const horizontalChoices =
    !prompt.multiSelect &&
    choiceOptions.length >= 2 &&
    choiceOptions.length <= 3 &&
    choiceOptions.every(o => !o.description && o.label.trim().length <= 22)
  // 当为二选一确认且可取消时，排成「取消 / 否 / 是」三等宽一行，与鸿蒙端规范一致
  const yesOpt = horizontalChoices && choiceOptions.length === 2
    ? choiceOptions.find((o, i) => isRecommendedOption(o, choiceOptions, i, false))
    : undefined
  const noOpt = yesOpt ? choiceOptions.find(o => o.index !== yesOpt.index) : undefined
  const triConfirmRow = Boolean(prompt.canCancel && yesOpt && noOpt && freeTextOptions.length === 0)
  const isCodeLikeContext = prompt.contextLines.length > 2 || prompt.contextLines.some(l => /[{}\[\]`]|^\s*["']?\w+["']?\s*:/.test(l))
  const collapsedContext = isCodeLikeContext && !contextExpanded
  const visibleContext = collapsedContext ? [] : prompt.contextLines
  const activeTabIdx = prompt.tabs ? prompt.tabs.findIndex(t => t.active) : -1
  const hasMultiTabs = Boolean(prompt.tabs && prompt.tabs.length > 1)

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

      {prompt.contextLines.length > 0 && (
        <div className="terminal-prompt-context-wrap">
          {visibleContext.length > 0 && (
            <pre className="terminal-prompt-context">{visibleContext.join('\n')}</pre>
          )}
          {isCodeLikeContext && (
            <button
              type="button"
              className="terminal-prompt-expand"
              onClick={() => setContextExpanded(v => !v)}
            >
              {contextExpanded ? '收起原始详情' : `查看详情（${prompt.contextLines.length} 行）`}
            </button>
          )}
        </div>
      )}

      {triConfirmRow && yesOpt && noOpt ? (
        <div className="terminal-prompt-options terminal-prompt-tri-row" data-layout="horizontal" role="radiogroup" aria-label="确认操作">
          <button
            type="button"
            className="terminal-prompt-option"
            disabled={busyKey !== null}
            onClick={() => void sendAction('cancel', { type: 'cancel' })}
          >
            <span className="terminal-prompt-option-body"><strong>取消</strong></span>
          </button>
          <button
            type="button"
            className="terminal-prompt-option"
            data-selected={noOpt.selected || undefined}
            disabled={busyKey !== null}
            onClick={() => void sendAction(`opt-${noOpt.index}`, { type: 'select', index: noOpt.index })}
          >
            <span className="terminal-prompt-option-body"><strong>{noOpt.label}</strong></span>
          </button>
          <button
            type="button"
            className="terminal-prompt-option"
            data-selected={yesOpt.selected || undefined}
            data-recommended="true"
            disabled={busyKey !== null}
            onClick={() => void sendAction(`opt-${yesOpt.index}`, { type: 'select', index: yesOpt.index })}
          >
            <span className="terminal-prompt-option-body"><strong>{yesOpt.label}</strong></span>
          </button>
        </div>
      ) : (
      <div
        className="terminal-prompt-options"
        data-layout={horizontalChoices ? 'horizontal' : 'vertical'}
        role={prompt.multiSelect ? 'group' : 'radiogroup'}
        aria-label="可选项"
      >
        {choiceOptions.map((option, idx) => {
          const isPending = busyKey === `opt-${option.index}`
          const recommended = isRecommendedOption(option, choiceOptions, idx, prompt.multiSelect)
          return (
            <button
              key={option.index}
              type="button"
              className="terminal-prompt-option"
              data-selected={option.selected || undefined}
              data-checked={option.checked || undefined}
              data-recommended={recommended || undefined}
              disabled={busyKey !== null}
              onClick={() =>
                void sendAction(
                  `opt-${option.index}`,
                  prompt.multiSelect ? { type: 'toggle', index: option.index } : { type: 'select', index: option.index },
                )
              }
            >
              {!horizontalChoices && (
                <span
                  className="terminal-prompt-dot"
                  data-checked={(prompt.multiSelect ? option.checked : option.selected) || undefined}
                  aria-hidden="true"
                />
              )}
              <span className="terminal-prompt-option-body">
                <strong>
                  {option.label}
                  {recommended && !horizontalChoices && !/推荐|recommended/i.test(option.label) && (
                    <em className="terminal-prompt-rec-tag">推荐</em>
                  )}
                </strong>
                {option.description && <small>{option.description}</small>}
              </span>
              {isPending && <span className="terminal-prompt-pending">发送中…</span>}
            </button>
          )
        })}
      </div>
      )}

      {freeTextOptions.length > 0 && (
        <div className="terminal-prompt-free-list">
          {freeTextOptions.map(option => {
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
          })}
        </div>
      )}

      {(prompt.multiSelect || hasMultiTabs || shared || error) && (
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
          {hasMultiTabs && prompt.tabs && (
            <div className="terminal-prompt-pager" role="navigation" aria-label="切换问题">
              <button
                type="button"
                className="terminal-prompt-pager-btn"
                aria-label="上一题"
                title="上一题"
                disabled={busyKey !== null || activeTabIdx <= 0}
                onClick={() => void sendAction('prevTab', { type: 'prevTab' })}
              >
                <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12.5 5 7.5 10l5 5"/></svg>
              </button>
              <span className="terminal-prompt-pager-index">{Math.max(1, activeTabIdx + 1)} / {prompt.tabs.length}</span>
              <button
                type="button"
                className="terminal-prompt-pager-btn"
                aria-label="下一题"
                title="下一题"
                disabled={busyKey !== null || activeTabIdx < 0 || activeTabIdx >= prompt.tabs.length - 1}
                onClick={() => void sendAction('nextTab', { type: 'nextTab' })}
              >
                <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7.5 5 12.5 10l-5 5"/></svg>
              </button>
            </div>
          )}
          {shared && <small className="terminal-prompt-shared">其他设备也在连接此会话，操作将同步到远端终端</small>}
          {error && <small className="terminal-prompt-error" role="alert">{error}</small>}
        </footer>
      )}
    </section>
  )
}
