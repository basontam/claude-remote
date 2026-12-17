import React, { useLayoutEffect, useRef, useState } from 'react'
import type { ControlTarget } from '../../shared/sessionControls'
import type { PromptAction, TerminalInteractivePrompt, TerminalPromptOption } from '../utils/terminalPrompt'

export interface TerminalPromptView {
  prompt: TerminalInteractivePrompt
  confirmed: boolean
  target: ControlTarget
  readCurrent: () => TerminalInteractivePrompt | undefined
  sendSteps: (action: PromptAction) => Promise<void>
}

interface Props extends TerminalPromptView {
  shared?: boolean
  onOpenTerminal: () => void
}

function customPlaceholder(option: TerminalPromptOption): string {
  const lower = option.label.toLowerCase()
  if (lower.includes('change') || lower.includes('differently')) return '输入修改建议或说明（回车发送）…'
  if (lower.includes('type something') || lower.startsWith('other')) return '输入自定义回答（回车发送）…'
  return `${option.label}（回车发送）…`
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

export default function TerminalPromptCard({ prompt, confirmed, sendSteps, shared, onOpenTerminal }: Props) {
  const [customTexts, setCustomTexts] = useState<Record<number, string>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [contextExpanded, setContextExpanded] = useState(false)
  const busyTimer = useRef<ReturnType<typeof setTimeout>>()
  const submitting = useRef(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; clearTimeout(busyTimer.current) }
  }, [])
  const blocked = !confirmed || busyKey !== null

  async function sendAction(key: string, action: PromptAction) {
    if (submitting.current || !confirmed) return
    submitting.current = true
    setBusyKey(key)
    setError('')
    try {
      await sendSteps(action)
      if (!mounted.current) return
      clearTimeout(busyTimer.current)
      busyTimer.current = setTimeout(() => {
        submitting.current = false
        setBusyKey(null)
      }, 900)
    } catch {
      if (!mounted.current) return
      submitting.current = false
      setBusyKey(null)
      setError('发送到远端终端失败，请重试或切换到终端模式处理')
    }
  }

  const submitOption = prompt.options.find(o => o.isSubmit)
  const review = Boolean(prompt.isSubmitTab && submitOption && !prompt.multiSelect)
  const displayOptions = prompt.options.filter(o => !o.isSubmit &&
    !(review && prompt.canCancel && /^(?:cancel|取消)$/i.test(o.label)))
  const choiceOptions = displayOptions.filter(o => !o.freeText)
  const freeTextOptions = displayOptions.filter(o => o.freeText)
  const isQuestionKind = prompt.kind === 'question'
  const activeTabIdx = prompt.activeTabIndex ?? (prompt.tabs ? prompt.tabs.findIndex(t => t.active) : -1)
  const hasMultiTabs = Boolean(prompt.tabs && prompt.tabs.length > 1)
  const showActions = isQuestionKind || prompt.multiSelect || hasMultiTabs || Boolean(submitOption)
  const isLastPage = !hasMultiTabs || Boolean(prompt.isSubmitTab) || (activeTabIdx >= 0 && activeTabIdx >= (prompt.tabs?.length ?? 1) - 1)
  const horizontalChoices =
    !isQuestionKind &&
    !prompt.multiSelect &&
    !hasMultiTabs &&
    choiceOptions.length >= 2 &&
    choiceOptions.length <= 3 &&
    choiceOptions.every(o => !o.description && o.label.trim().length <= 22)
  const yesOpt = horizontalChoices && choiceOptions.length === 2
    ? choiceOptions.find((o, i) => isRecommendedOption(o, choiceOptions, i, false))
    : undefined
  const noOpt = yesOpt ? choiceOptions.find(o => o.index !== yesOpt.index) : undefined
  const triConfirmRow = Boolean(prompt.canCancel && yesOpt && noOpt && freeTextOptions.length === 0)
  const isCodeLikeContext = !prompt.isSubmitTab && (prompt.contextLines.length > 2 || prompt.contextLines.some(l => /[{}\[\]`]|^\s*["']?\w+["']?\s*:/.test(l)))
  const collapsedContext = isCodeLikeContext && !contextExpanded
  const visibleContext = collapsedContext ? [] : prompt.contextLines
  const activeFreeText = freeTextOptions.find(o => (customTexts[o.index] ?? '').trim().length > 0)

  const handlePrimaryAction = () => {
    if (activeFreeText) {
      const value = customTexts[activeFreeText.index] ?? ''
      void sendAction(`text-${activeFreeText.index}`, { type: 'text', index: activeFreeText.index, text: value })
      return
    }
    if (submitOption) {
      void sendAction('submit', { type: 'submit', index: submitOption.index })
      return
    }
    if (prompt.multiSelect || prompt.isSubmitTab) {
      void sendAction('submit', { type: 'submit' })
      return
    }
    if (!isLastPage) {
      void sendAction('nextTab', { type: 'nextTab' })
      return
    }
    void sendAction('submit', { type: 'select', index: Math.max(0, prompt.selectedIndex) })
  }

  return (
    <section
      className="terminal-prompt-card"
      data-kind={prompt.kind}
      aria-busy={!confirmed || undefined}
      data-codex={isQuestionKind ? 'true' : undefined}
      role="region"
      aria-label={`终端交互询问：${prompt.title}`}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        const inInput = (e.target as HTMLElement | null)?.tagName === 'INPUT'
        if (e.key === 'Escape' && prompt.canCancel) {
          e.preventDefault()
          e.stopPropagation()
          void sendAction('cancel', { type: 'cancel' })
        } else if (!inInput && hasMultiTabs && e.key === 'ArrowLeft' && activeTabIdx > 0) {
          e.preventDefault()
          void sendAction('prevTab', { type: 'prevTab' })
        } else if (!inInput && hasMultiTabs && e.key === 'ArrowRight' && activeTabIdx >= 0 && activeTabIdx < (prompt.tabs?.length ?? 0) - 1) {
          e.preventDefault()
          void sendAction('nextTab', { type: 'nextTab' })
        }
      }}
    >
      <header className="terminal-prompt-head">
        {hasMultiTabs && prompt.tabs ? (
          <nav className="terminal-prompt-tabs" aria-label="问题页签">
            {prompt.tabs.map((tab, i) => (
              <button
                key={`${tab.label}-${i}`}
                type="button"
                className="terminal-prompt-tab"
                data-done={tab.done || undefined}
                data-active={tab.active || undefined}
                disabled={blocked || tab.active}
                onClick={() => void sendAction(`tab-${i}`, { type: 'gotoTab', index: i })}
              >
                <span className="terminal-prompt-tab-mark" aria-hidden="true">{tab.done ? '✓' : tab.active ? '●' : '○'}</span>
                <span>{tab.label}</span>
              </button>
            ))}
          </nav>
        ) : (
          <span className="terminal-prompt-badge" data-kind={prompt.kind}>{prompt.badge}</span>
        )}
        <div className="terminal-prompt-head-actions">
          {hasMultiTabs && prompt.tabs && (
            <div className="terminal-prompt-stepper" role="navigation" aria-label="切换问题">
              <button
                type="button"
                className="terminal-prompt-stepper-btn"
                aria-label="上一题"
                title="上一题 (←)"
                disabled={blocked || activeTabIdx <= 0}
                onClick={() => void sendAction('prevTab', { type: 'prevTab' })}
              >
                <svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12.5 5 7.5 10l5 5"/></svg>
              </button>
              <span className="terminal-prompt-stepper-count">{Math.max(1, activeTabIdx + 1)} / {prompt.tabs.length}</span>
              <button
                type="button"
                className="terminal-prompt-stepper-btn"
                aria-label="下一题"
                title="下一题 (→)"
                disabled={blocked || activeTabIdx < 0 || activeTabIdx >= prompt.tabs.length - 1}
                onClick={() => void sendAction('nextTab', { type: 'nextTab' })}
              >
                <svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7.5 5 12.5 10l-5 5"/></svg>
              </button>
            </div>
          )}
          <button type="button" className="terminal-prompt-link" onClick={onOpenTerminal}>查看终端</button>
          {prompt.canCancel && !isQuestionKind && (
            <button
              type="button"
              className="terminal-prompt-esc"
              disabled={blocked}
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
            prompt.isSubmitTab ? (
              <div className="terminal-prompt-review">{visibleContext.join('\n')}</div>
            ) : (
              <pre className="terminal-prompt-context">{visibleContext.join('\n')}</pre>
            )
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
            disabled={blocked}
            onClick={() => void sendAction('cancel', { type: 'cancel' })}
          >
            <span className="terminal-prompt-option-body"><strong>取消</strong></span>
          </button>
          <button
            type="button"
            className="terminal-prompt-option"
            data-selected={noOpt.selected || undefined}
            disabled={blocked}
            onClick={() => void sendAction(`opt-${noOpt.index}`, { type: 'select', index: noOpt.index })}
          >
            <span className="terminal-prompt-option-body"><strong>{noOpt.label}</strong></span>
          </button>
          <button
            type="button"
            className="terminal-prompt-option"
            data-selected={yesOpt.selected || undefined}
            data-recommended="true"
            disabled={blocked}
            onClick={() => void sendAction(`opt-${yesOpt.index}`, { type: 'select', index: yesOpt.index })}
          >
            <span className="terminal-prompt-option-body"><strong>{yesOpt.label}</strong></span>
          </button>
        </div>
      ) : choiceOptions.length > 0 && (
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
                disabled={blocked}
                onClick={() =>
                  void sendAction(
                    `opt-${option.index}`,
                    prompt.multiSelect ? { type: 'toggle', index: option.index } : { type: 'select', index: option.index },
                  )
                }
              >
                {!horizontalChoices && (
                  prompt.multiSelect ? (
                    <span className="terminal-prompt-checkbox" data-checked={option.checked || undefined} aria-hidden="true">
                      {option.checked ? '✓' : ''}
                    </span>
                  ) : (
                    <span className="terminal-prompt-num" aria-hidden="true">{option.number ?? idx + 1}</span>
                  )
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
                {isPending ? (
                  <span className="terminal-prompt-pending">发送中…</span>
                ) : !horizontalChoices && !prompt.multiSelect && (
                  <span className="terminal-prompt-arrow" aria-hidden="true">›</span>
                )}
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
                  readOnly={busyKey !== null}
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
                    disabled={blocked}
                    onClick={() => void sendAction(`opt-${option.index}`, { type: 'select', index: option.index })}
                  >
                    {busyKey === `opt-${option.index}` ? '提交中…' : '拒绝'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="terminal-prompt-free-submit"
                    disabled={blocked || !value.trim()}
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

      {(showActions || shared || error) && (
        <footer className="terminal-prompt-footer">
          <div className="terminal-prompt-footer-left">
            {shared && <small className="terminal-prompt-shared">多端共享会话，操作将同步到远端</small>}
            {error && <small className="terminal-prompt-error" role="alert">{error}</small>}
          </div>
          {showActions && (
            <div className="terminal-prompt-footer-actions">
              {(prompt.canCancel || hasMultiTabs) && (
                <button
                  type="button"
                  disabled={blocked}
                  onClick={() => void sendAction('skip', hasMultiTabs && !isLastPage ? { type: 'skip' } : { type: 'cancel' })}
                >
                  {isQuestionKind && (!prompt.isSubmitTab || !isLastPage) ? '跳过' : '取消'}
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={blocked}
                onClick={handlePrimaryAction}
              >
                {busyKey === 'submit' || busyKey === 'nextTab'
                  ? '处理中…'
                  : review ? '提交答案' : isLastPage
                    ? (submitOption?.label && !/^next$/i.test(submitOption.label) ? submitOption.label : '提交')
                    : '下一步'}
              </button>
            </div>
          )}
        </footer>
      )}
    </section>
  )
}
