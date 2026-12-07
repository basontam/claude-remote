import React from 'react'

export type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'

export interface CalloutMeta {
  kind: CalloutKind
  defaultTitle: string
}

const CALLOUT_MAP: Record<string, CalloutMeta> = {
  NOTE: { kind: 'note', defaultTitle: '说明' },
  TIP: { kind: 'tip', defaultTitle: '建议' },
  IMPORTANT: { kind: 'important', defaultTitle: '重要' },
  WARNING: { kind: 'warning', defaultTitle: '警告' },
  CAUTION: { kind: 'caution', defaultTitle: '警示' },
}

const MARKER_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/i

export function parseCalloutHeader(text: string): { kind: CalloutKind; title: string; rest: string } | null {
  const m = MARKER_RE.exec(text)
  if (!m) return null
  const meta = CALLOUT_MAP[m[1].toUpperCase()]
  if (!meta) return null
  const customTitle = (m[2] || '').trim()
  const rest = text.slice(m[0].length)
  return { kind: meta.kind, title: customTitle || meta.defaultTitle, rest }
}

export interface ExtractedCallout {
  kind: CalloutKind
  title: string
  body: React.ReactNode[]
}

// 从 react-markdown 的 blockquote children 中提取 GitHub Alerts（> [!NOTE] 等）
export function extractCalloutFromBlockquote(children: React.ReactNode): ExtractedCallout | null {
  const list = React.Children.toArray(children)
  const firstIdx = list.findIndex(item => !(typeof item === 'string' && !item.trim()))
  if (firstIdx < 0) return null
  const first = list[firstIdx]
  if (!React.isValidElement<{ children?: React.ReactNode; node?: { tagName?: string } }>(first)) return null
  if (first.type !== 'p' && first.props.node?.tagName !== 'p') return null

  const pChildren = React.Children.toArray(first.props.children)
  if (!pChildren.length || typeof pChildren[0] !== 'string') return null

  const parsed = parseCalloutHeader(pChildren[0])
  if (!parsed) return null

  const nextPChildren: React.ReactNode[] = []
  if (parsed.rest) {
    nextPChildren.push(parsed.rest)
  }
  let startRest = 1
  // 若标记后紧跟 <br /> 且 rest 为空，去掉多余的开头换行
  if (!parsed.rest && pChildren[1] && React.isValidElement(pChildren[1]) && pChildren[1].type === 'br') {
    startRest = 2
  }
  for (let i = startRest; i < pChildren.length; i++) {
    nextPChildren.push(pChildren[i])
  }

  const body: React.ReactNode[] = []
  const hasVisibleContent = nextPChildren.some(node => typeof node !== 'string' || node.trim().length > 0)
  if (hasVisibleContent) {
    body.push(React.cloneElement(first, { key: first.key ?? 'callout-lead' }, nextPChildren))
  }
  for (let i = firstIdx + 1; i < list.length; i++) {
    body.push(list[i])
  }

  return { kind: parsed.kind, title: parsed.title, body }
}

export function CalloutIcon({ kind }: { kind: CalloutKind }) {
  switch (kind) {
    case 'note':
      return (
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <circle cx="10" cy="10" r="7.5" />
          <path d="M10 9v4.5M10 6.5h.01" strokeLinecap="round" />
        </svg>
      )
    case 'tip':
      return (
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <path d="M7.5 14.5h5M8.2 17h3.6M10 2.8a5 5 0 0 0-3.2 8.8c.7.6 1.2 1.3 1.2 2.2v.2h4v-.2c0-.9.5-1.6 1.2-2.2A5 5 0 0 0 10 2.8Z" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'important':
      return (
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <path d="M4 4.5h12v9.5H8.5L5 17v-3H4z" strokeLinejoin="round" />
          <path d="M10 7.2v3.2M10 12.2h.01" strokeLinecap="round" />
        </svg>
      )
    case 'warning':
      return (
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <path d="M10 3.2 17.5 16.2H2.5L10 3.2Z" strokeLinejoin="round" />
          <path d="M10 8v3.6M10 13.8h.01" strokeLinecap="round" />
        </svg>
      )
    case 'caution':
      return (
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <polygon points="7,2.8 13,2.8 17.2,7 17.2,13 13,17.2 7,17.2 2.8,13 2.8,7" strokeLinejoin="round" />
          <path d="M10 6.8v4.2M10 13.4h.01" strokeLinecap="round" />
        </svg>
      )
  }
}

export function CalloutCard({
  callout,
  renderBody,
}: {
  callout: ExtractedCallout
  renderBody?: (nodes: React.ReactNode[]) => React.ReactNode
}) {
  return (
    <aside className={`chat-callout chat-callout-${callout.kind}`} data-callout={callout.kind}>
      <div className="chat-callout-title">
        <CalloutIcon kind={callout.kind} />
        <span>{callout.title}</span>
      </div>
      {callout.body.length > 0 && (
        <div className="chat-callout-body">{renderBody ? renderBody(callout.body) : callout.body}</div>
      )}
    </aside>
  )
}
