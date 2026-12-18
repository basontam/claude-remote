import React, { useState } from 'react'
import type { BoxBand } from '../utils/boxDiagram'

function columnItems(lines: string[]) {
  const items: { kind: 'title' | 'formula' | 'bullet' | 'text'; text: string }[] = []
  let continuation = false
  for (const line of lines) {
    const text = line.trim()
    const bullet = /^[•●▪-]\s+(.+)/.exec(text)
    if (bullet) {
      items.push({ kind: 'bullet', text: bullet[1] })
      continuation = true
      continue
    }
    if (text && continuation && /^\s{2}/.test(line) && !/^(?:例如?|示例)[:：]/.test(text)) {
      const last = items[items.length - 1]
      const space = /[a-z\d]$/i.test(last.text) && /^[a-z\d]/i.test(text)
      last.text += (space ? ' ' : '') + text
      continue
    }
    continuation = false
    if (!text) continue
    const kind = /^[①-⑳]/.test(text) ? 'title'
      : /^[A-Za-z](?:_\w+)?\s*=\s*[^=]+$/.test(text) ? 'formula' : 'text'
    items.push({ kind, text })
  }
  return items
}

function Formula({ text }: { text: string }) {
  const variable = (name: string) => {
    const [letter, subscript] = name.split('_')
    return <i>{letter}{subscript && <sub>{subscript}</sub>}</i>
  }
  return <div className="box-formula">
    {text.split(/(\b[A-Za-z](?:_[a-zA-Z0-9]+)?(?:\/[A-Za-z])?\b)/).map((part, i) => {
      if (!(i % 2)) return part
      const [top, bottom] = part.split('/')
      return bottom ? <span className="box-fraction" key={i} aria-label={part}>
        {variable(top)}{variable(bottom)}
      </span> : <React.Fragment key={i}>{variable(top)}</React.Fragment>
    })}
  </div>
}

function BoxColumn({ lines }: { lines: string[] }) {
  return <div className="box-column">
    {columnItems(lines).map(({ kind, text }, i) => {
      if (kind === 'formula') return <Formula key={i} text={text} />
      if (kind === 'title') return <div key={i} className="box-title">
        <span>{text[0]}</span><strong>{text.slice(1).trimStart()}</strong>
      </div>
      return <div key={i} className={'box-' + kind}>{text}</div>
    })}
  </div>
}

export default function BoxDiagram({ bands, source, copy }: {
  bands: BoxBand[]
  source: string
  copy: React.ReactNode
}) {
  const [raw, setRaw] = useState(false)
  return <div className="chat-code chat-box">
    <div className="chat-code-head">
      <div className="chat-code-tabs" role="group" aria-label="框图显示方式">
        <button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>排版</button>
        <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>原文</button>
      </div>
      {copy}
    </div>
    {raw ? <pre><code>{source}</code></pre> :
      <div className="box-content">
        {bands.map((band, i) => band.kind === 'table' ?
          <div className="chat-table box-table" key={i}>
            <table>
              <thead><tr>{band.rows[0].map((cell, j) => <th key={j} scope="col">{cell}</th>)}</tr></thead>
              <tbody>{band.rows.slice(1).map((row, r) =>
                <tr key={r}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
            </table>
          </div> :
          <div className="box-columns" key={i}>
            {band.columns.map((lines, j) => <BoxColumn key={j} lines={lines} />)}
          </div>)}
      </div>}
  </div>
}
