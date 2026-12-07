import React, { useMemo, useState } from 'react'
import { highlightCode } from '../utils/codeHighlight'
import { parseDelimitedTable } from '../utils/csvRender'
import { CopyText } from './ChatMarkdown'

interface Props {
  code: string
  lang: string
  variant?: 'chat' | 'doc'
}

export default function CsvTableBlock({ code, lang, variant = 'chat' }: Props) {
  const isTsv = lang.toLowerCase() === 'tsv'
  const parsed = useMemo(() => parseDelimitedTable(code, isTsv ? '\t' : ','), [code, isTsv])
  const [view, setView] = useState<'table' | 'source'>(() => (parsed ? 'table' : 'source'))
  const tokens = useMemo(() => (view === 'source' ? highlightCode(code, lang) : []), [view, code, lang])

  const wrapCls = variant === 'doc' ? 'md-code-block' : 'chat-code'
  const headCls = variant === 'doc' ? 'md-code-head' : 'chat-code-head'

  return (
    <div className={wrapCls}>
      <div className={headCls}>
        <div className="chat-code-meta">
          <span>{isTsv ? 'TSV' : 'CSV'}</span>
          {parsed && (
            <small className="chat-code-badge">
              {parsed.totalRows} 行 · {parsed.columnCount} 列
            </small>
          )}
        </div>
        <div className="chat-code-actions">
          {parsed && (
            <div className="chat-code-tabs" role="group" aria-label="表格视图切换">
              <button type="button" aria-pressed={view === 'table'} onClick={() => setView('table')}>
                表格
              </button>
              <button type="button" aria-pressed={view === 'source'} onClick={() => setView('source')}>
                源码
              </button>
            </div>
          )}
          <CopyText value={code} label="复制代码" />
        </div>
      </div>

      {view === 'table' && parsed ? (
        <div className="chat-csv-scroll">
          <table className="chat-csv-table">
            <thead>
              <tr>
                {parsed.headers.map((h, i) => (
                  <th key={i}>{h || `列 ${i + 1}`}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {parsed.rows.map((r, ri) => (
                <tr key={ri}>
                  {r.map((cell, ci) => (
                    <td key={ci}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {parsed.truncated && (
            <div className="chat-csv-truncated">已展示前 {parsed.rows.length} 行（共 {parsed.totalRows} 行），可切换到源码查看全部。</div>
          )}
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
