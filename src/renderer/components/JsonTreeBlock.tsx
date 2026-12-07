import React, { useMemo, useState } from 'react'
import { highlightCode } from '../utils/codeHighlight'
import { tryParseStructuredJson } from '../utils/csvRender'
import { CopyText } from './ChatMarkdown'

interface NodeProps {
  name?: string
  value: unknown
  depth: number
  expandSignal: { seq: number; open: boolean }
}

function JsonNode({ name, value, depth, expandSignal }: NodeProps) {
  const isArr = Array.isArray(value)
  const isObj = value !== null && typeof value === 'object'
  const [open, setOpen] = useState(() => depth < 2)
  const [lastSeq, setLastSeq] = useState(expandSignal.seq)

  if (expandSignal.seq !== lastSeq) {
    setLastSeq(expandSignal.seq)
    setOpen(expandSignal.open)
  }

  if (!isObj) {
    let cls = 'jt-null'
    let display = 'null'
    if (typeof value === 'string') {
      cls = 'jt-str'
      display = JSON.stringify(value)
    } else if (typeof value === 'number') {
      cls = 'jt-num'
      display = String(value)
    } else if (typeof value === 'boolean') {
      cls = 'jt-bool'
      display = String(value)
    }
    return (
      <div className="jt-leaf">
        {name !== undefined && (
          <>
            <span className="jt-key">{name}</span>
            <span className="jt-colon">: </span>
          </>
        )}
        <span className={cls}>{display}</span>
      </div>
    )
  }

  const entries: Array<[string, unknown]> = isArr
    ? (value as unknown[]).map((item, idx) => [String(idx), item])
    : Object.entries(value as Record<string, unknown>)

  const openBrace = isArr ? '[' : '{'
  const closeBrace = isArr ? ']' : '}'
  const countLabel = isArr ? `${entries.length} 项` : `${entries.length} 键`

  if (entries.length === 0) {
    return (
      <div className="jt-leaf">
        {name !== undefined && (
          <>
            <span className="jt-key">{name}</span>
            <span className="jt-colon">: </span>
          </>
        )}
        <span className="jt-punct">{openBrace}{closeBrace}</span>
      </div>
    )
  }

  return (
    <div className="jt-branch">
      <button type="button" className="jt-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span className="jt-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        {name !== undefined && (
          <>
            <span className="jt-key">{name}</span>
            <span className="jt-colon">: </span>
          </>
        )}
        <span className="jt-punct">{openBrace}</span>
        {!open && (
          <>
            <span className="jt-summary">{countLabel}</span>
            <span className="jt-punct">{closeBrace}</span>
          </>
        )}
      </button>
      {open && (
        <div className="jt-children">
          {entries.map(([k, v]) => (
            <JsonNode key={k} name={isArr ? `[${k}]` : k} value={v} depth={depth + 1} expandSignal={expandSignal} />
          ))}
          <div className="jt-close-brace">{closeBrace}</div>
        </div>
      )}
    </div>
  )
}

interface Props {
  code: string
  lang: string
  variant?: 'chat' | 'doc'
}

export default function JsonTreeBlock({ code, lang, variant = 'chat' }: Props) {
  const parsed = useMemo(() => tryParseStructuredJson(code), [code])
  const [view, setView] = useState<'source' | 'tree'>('source')
  const [expandSignal, setExpandSignal] = useState({ seq: 0, open: true })
  const tokens = useMemo(() => (view === 'source' ? highlightCode(code, lang) : []), [view, code, lang])

  const wrapCls = variant === 'doc' ? 'md-code-block' : 'chat-code'
  const headCls = variant === 'doc' ? 'md-code-head' : 'chat-code-head'

  return (
    <div className={wrapCls}>
      <div className={headCls}>
        <div className="chat-code-meta">
          <span>{lang || 'json'}</span>
          {parsed && <small className="chat-code-badge">{parsed.summary}</small>}
        </div>
        <div className="chat-code-actions">
          {parsed && view === 'tree' && (
            <div className="chat-mermaid-zoom">
              <button type="button" onClick={() => setExpandSignal(s => ({ seq: s.seq + 1, open: true }))}>
                展开
              </button>
              <button type="button" onClick={() => setExpandSignal(s => ({ seq: s.seq + 1, open: false }))}>
                折叠
              </button>
            </div>
          )}
          {parsed && (
            <div className="chat-code-tabs" role="group" aria-label="JSON 视图切换">
              <button type="button" aria-pressed={view === 'source'} onClick={() => setView('source')}>
                源码
              </button>
              <button type="button" aria-pressed={view === 'tree'} onClick={() => setView('tree')}>
                树形
              </button>
            </div>
          )}
          <CopyText value={code} label="复制代码" />
        </div>
      </div>

      {view === 'tree' && parsed ? (
        <div className="chat-json-tree">
          <JsonNode value={parsed.value} depth={0} expandSignal={expandSignal} />
        </div>
      ) : (
        <pre>
          <code>
            {tokens.map((tok, i) =>
              tok.kind === 'plain' ? tok.text : (
                <span key={i} className={`tok-${tok.kind}`}>
                  {tok.text}
                </span>
              ),
            )}
          </code>
        </pre>
      )}
    </div>
  )
}
