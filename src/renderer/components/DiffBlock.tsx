import React, { useMemo, useState } from 'react'
import { buildSplitRows, parseDiff, type DiffRow } from '../utils/diffRender'
import { CopyText } from './ChatMarkdown'

interface Props {
  code: string
  title?: string
  compact?: boolean
  defaultMode?: 'unified' | 'split'
}

function renderRowContent(row: DiffRow) {
  if (!row.segments?.length) return row.text || '\u200B'
  const cls = row.kind === 'add' ? 'diff-hl-add' : 'diff-hl-del'
  return row.segments.map((seg, i) =>
    seg.changed ? (
      <mark key={i} className={cls}>
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={i}>{seg.text}</React.Fragment>
    ),
  )
}

export default function DiffBlock({ code, title, compact = false, defaultMode = 'unified' }: Props) {
  const [mode, setMode] = useState<'unified' | 'split'>(defaultMode)
  const parsed = useMemo(() => parseDiff(code), [code])
  const splitRows = useMemo(() => (mode === 'split' ? buildSplitRows(parsed.rows) : []), [mode, parsed.rows])

  return (
    <div className={compact ? 'diff-block diff-block-compact' : 'diff-block'}>
      <div className="diff-block-head">
        <div className="diff-block-meta">
          <span className="diff-block-title">{title || 'Diff'}</span>
          {(parsed.added > 0 || parsed.removed > 0) && (
            <span className="chat-diff-stat" aria-label={`新增 ${parsed.added} 行，删除 ${parsed.removed} 行`}>
              {parsed.added > 0 && <em data-diff="add">+{parsed.added}</em>}
              {parsed.removed > 0 && <em data-diff="del">-{parsed.removed}</em>}
            </span>
          )}
        </div>
        <div className="diff-block-actions">
          <div className="chat-code-tabs" role="group" aria-label="Diff 对比模式">
            <button type="button" aria-pressed={mode === 'unified'} onClick={() => setMode('unified')}>
              单栏
            </button>
            <button type="button" aria-pressed={mode === 'split'} onClick={() => setMode('split')}>
              分栏
            </button>
          </div>
          <CopyText value={code} label="复制 Diff" />
        </div>
      </div>

      {mode === 'unified' ? (
        <div className="diff-scroll">
          <table className="diff-table diff-table-unified">
            <tbody>
              {parsed.rows.map((row, idx) => {
                if (row.kind === 'meta' || row.kind === 'hunk') {
                  return (
                    <tr key={idx} className={`diff-row diff-row-${row.kind}`}>
                      <td className="diff-meta-cell" colSpan={parsed.hasLineNumbers ? 4 : 2}>
                        {row.text}
                      </td>
                    </tr>
                  )
                }
                return (
                  <tr key={idx} className={`diff-row diff-row-${row.kind}`}>
                    {parsed.hasLineNumbers && (
                      <>
                        <td className="diff-ln" aria-hidden="true">
                          {row.oldLine ?? ''}
                        </td>
                        <td className="diff-ln" aria-hidden="true">
                          {row.newLine ?? ''}
                        </td>
                      </>
                    )}
                    <td className="diff-sign" aria-hidden="true">
                      {row.prefix}
                    </td>
                    <td className="diff-code">{renderRowContent(row)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="diff-scroll">
          <table className="diff-table diff-table-split">
            <tbody>
              {splitRows.map((entry, idx) => {
                if (entry.kind === 'meta' || entry.kind === 'hunk') {
                  return (
                    <tr key={idx} className={`diff-row diff-row-${entry.kind}`}>
                      <td className="diff-meta-cell" colSpan={6}>
                        {entry.meta?.text}
                      </td>
                    </tr>
                  )
                }
                const l = entry.left
                const r = entry.right
                return (
                  <tr key={idx} className="diff-row">
                    <td className={`diff-ln ${l ? `diff-cell-${l.kind}` : 'diff-cell-empty'}`} aria-hidden="true">
                      {l?.oldLine ?? ''}
                    </td>
                    <td className={`diff-sign ${l ? `diff-cell-${l.kind}` : 'diff-cell-empty'}`} aria-hidden="true">
                      {l?.prefix ?? ''}
                    </td>
                    <td className={`diff-code diff-split-left ${l ? `diff-cell-${l.kind}` : 'diff-cell-empty'}`}>
                      {l ? renderRowContent(l) : '\u200B'}
                    </td>
                    <td className={`diff-ln ${r ? `diff-cell-${r.kind}` : 'diff-cell-empty'}`} aria-hidden="true">
                      {r?.newLine ?? ''}
                    </td>
                    <td className={`diff-sign ${r ? `diff-cell-${r.kind}` : 'diff-cell-empty'}`} aria-hidden="true">
                      {r?.prefix ?? ''}
                    </td>
                    <td className={`diff-code ${r ? `diff-cell-${r.kind}` : 'diff-cell-empty'}`}>
                      {r ? renderRowContent(r) : '\u200B'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
