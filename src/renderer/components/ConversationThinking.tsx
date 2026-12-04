import React, { useMemo } from 'react'

interface Props {
  text: string
  redacted?: boolean
  streaming?: boolean
}

export default function ConversationThinking({ text, redacted = false, streaming = false }: Props) {
  const summary = useMemo(() => {
    if (redacted && !text) return '已加密的思考过程'
    const lines = text
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
    const snippet = streaming ? lines[lines.length - 1] : lines[0]
    if (!snippet) return streaming ? '正在思考…' : '思考过程'
    return snippet.length > 76 ? snippet.slice(0, 76) + '…' : snippet
  }, [text, redacted, streaming])

  if (redacted && !text) {
    return (
      <div className="chat-thinking chat-thinking-redacted" aria-label="思考过程">
        <span className="chat-thinking-dot" aria-hidden="true" />
        <span>已加密的思考过程</span>
      </div>
    )
  }

  return (
    <details className="chat-thinking" data-streaming={streaming || undefined}>
      <summary>
        <span className={'chat-thinking-dot' + (streaming ? ' pulsing' : '')} aria-hidden="true" />
        <span className="chat-thinking-label">{streaming ? '思考中' : '思考过程'}</span>
        <span className="chat-thinking-preview">{summary}</span>
        <span aria-hidden="true" className="chat-chevron">›</span>
      </summary>
      <pre className="chat-thinking-body">{text}</pre>
    </details>
  )
}
