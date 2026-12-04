import React, { useEffect, useState } from 'react'
import * as mammoth from 'mammoth'

interface Props {
  textOnly?:boolean
  filePath: string
}

export default function WordViewer({ filePath,textOnly }: Props) {
  const [html, setHtml] = useState<string>('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>('')

  useEffect(() => {
    setLoading(true)
    setError('')
    setHtml('')
    setWarnings([])

    ;(async () => {
      try {
        const buf = await window.ttmux?.fs?.readFileBuffer(filePath)
        if (!buf) throw new Error('无法读取文件')

        // mammoth 接受 ArrayBuffer
        const rawBuf = buf as unknown as ArrayBuffer
        const arrayBuffer = rawBuf

        const result = textOnly ? await mammoth.extractRawText({arrayBuffer}) : await mammoth.convertToHtml({ arrayBuffer: arrayBuffer as any })
        setHtml(result.value)
        setWarnings(result.messages.filter(m => m.type === 'warning').map(m => m.message).slice(0, 5))
      } catch {
        setError('无法预览文档，请确认文件为可读的 .docx 格式。')
      } finally {
        setLoading(false)
      }
    })()
  }, [filePath,textOnly])

  if (loading) return <div className="p-4 text-text-muted text-sm" role="status">正在读取文档…</div>
  if (error) return <div className="p-4 text-text-primary text-sm" role="alert">{error}</div>

  if (!html.trim()) return <div className="p-4 text-text-muted text-sm">{textOnly ? '远端文档没有可提取的正文' : '文档为空'}</div>
  if (textOnly) return <div className="h-full flex flex-col bg-term-bg">
    <p className="px-3 py-2 text-xs text-text-muted border-b border-border-subtle">远端 Word 文档仅预览正文。</p>
    <pre className="p-3 whitespace-pre-wrap break-words overflow-auto flex-1 text-sm">{html}</pre>
  </div>
  return (
    <div className="h-full flex flex-col bg-term-bg">
      {warnings.length > 0 && (
        <div className="bg-surface text-text-muted text-xs px-3 py-1.5 border-b border-border-subtle">
          有 {warnings.length} 项格式提示，部分内容可能与原文档不同。
        </div>
      )}
      <div
        className="flex-1 overflow-auto px-4 py-5 text-sm text-text-primary docx-content"
      >
        <div
          className="docx-rendered"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
      <style>{`
        .docx-rendered { font-family: 'Segoe UI', 'Microsoft YaHei', sans-serif; line-height: 1.7; }
        .docx-rendered h1, .docx-rendered h2, .docx-rendered h3, .docx-rendered h4, .docx-rendered h5, .docx-rendered h6 {
          color: var(--desk-ink); margin-top: 1.4em; margin-bottom: 0.5em; font-weight: 600;
        }
        .docx-rendered h1 { font-size: 1.8em; border-bottom: 1px solid var(--desk-line); padding-bottom: 0.3em; }
        .docx-rendered h2 { font-size: 1.5em; }
        .docx-rendered h3 { font-size: 1.25em; }
        .docx-rendered p { margin: 0.6em 0; }
        .docx-rendered a { color: var(--desk-link); text-decoration: underline; }
        .docx-rendered table { border-collapse: collapse; margin: 1em 0; max-width: 100%; }
        .docx-rendered table td, .docx-rendered table th {
          border: 1px solid var(--desk-line); padding: 0.5em 0.8em;
        }
        .docx-rendered table th { background: var(--desk-field); color: var(--desk-ink); }
        .docx-rendered img { max-width: 100%; }
        .docx-rendered ul, .docx-rendered ol { padding-left: 1.5em; margin: 0.6em 0; }
        .docx-rendered code { background: var(--desk-field); padding: 0.15em 0.4em; border-radius: 3px; font-family: 'Cascadia Code', monospace; font-size: 0.9em; }
        .docx-rendered blockquote { border-left: 3px solid var(--desk-line); padding-left: 1em; color: var(--desk-muted); margin: 1em 0; }
        .docx-rendered strong { color: var(--desk-ink); }
      `}</style>
    </div>
  )
}


