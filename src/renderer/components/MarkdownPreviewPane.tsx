import React, { useEffect, useMemo, useRef, useState } from 'react'
import Markdown, { type Components } from 'react-markdown'
import gfm from 'remark-gfm'
import { extractMarkdownHeadings, headingSlug, highlightCode } from '../utils/codeHighlight'
import { CopyText } from './ChatMarkdown'
import CodePreviewPane from './CodePreviewPane'
import Icon from './WorkbenchIcon'
import './FilePreview.css'

const MAX_PREVIEW_BYTES = 1024 * 1024 // 1 MiB

interface Props {
  filePath: string
  line?: number
  embedded?: boolean
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  onOpenRelativePath?: (relativePath: string) => void
  onClose?: () => void
}

function literalText(child: React.ReactNode): string {
  if (typeof child === 'string') return child
  if (typeof child === 'number') return String(child)
  if (Array.isArray(child)) return child.map(literalText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(child)) {
    return literalText(child.props.children)
  }
  return ''
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export default function MarkdownPreviewPane({
  filePath,
  line,
  embedded,
  fullscreen,
  onToggleFullscreen,
  onOpenRelativePath,
  onClose,
}: Props) {
  // 带行号跳转（如 README.md:42）时默认以只读源码模式定位到该行；否则默认以 Markdown 渲染模式查看。
  const [mode, setMode] = useState<'preview' | 'source'>(() => (line ? 'source' : 'preview'))
  const [rawContent, setRawContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [tooLarge, setTooLarge] = useState(false)
  const [showToc, setShowToc] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const openRelativeRef = useRef(onOpenRelativePath)
  openRelativeRef.current = onOpenRelativePath

  useEffect(() => {
    setMode(line ? 'source' : 'preview')
  }, [filePath, line])

  useEffect(() => {
    if (!filePath) {
      setRawContent('')
      setError('')
      setTooLarge(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    setTooLarge(false)
    ;(async () => {
      try {
        if (!window.ttmux?.fs?.readFile) {
          if (!cancelled) setError('文件系统暂不可用')
          return
        }
        const content = await window.ttmux.fs.readFile(filePath)
        if (cancelled) return
        if (typeof content === 'string' && content.startsWith('Error reading file:')) {
          setError('无法读取文件，请检查文件是否存在及读取权限。')
          setRawContent('')
        } else if (content.includes('\u0000')) {
          setError('此文件不是可预览的文本。')
          setRawContent('')
        } else if (content.length > MAX_PREVIEW_BYTES) {
          setTooLarge(true)
          setRawContent(content.slice(0, MAX_PREVIEW_BYTES))
        } else {
          setRawContent(content)
        }
      } catch {
        if (!cancelled) {
          setError('无法读取文件，请检查文件是否存在及读取权限。')
          setRawContent('')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [filePath])

  const headings = useMemo(() => extractMarkdownHeadings(rawContent), [rawContent])
  const stats = useMemo(() => {
    const normalized = rawContent.replace(/\r\n?/g, '\n')
    const lineCount = normalized ? normalized.split('\n').length : 0
    const charCount = normalized.replace(/\s+/g, '').length
    return { lineCount, charCount, bytes: new Blob([rawContent]).size }
  }, [rawContent])

  // 全屏模式下且存在多级标题时默认展开目录，侧栏窄视图默认折叠，用户仍可手动切换。
  useEffect(() => {
    if (fullscreen && headings.length >= 2) setShowToc(true)
    else if (!fullscreen) setShowToc(false)
  }, [fullscreen, headings.length])

  const scrollToHeading = (id: string) => {
    const container = scrollRef.current
    if (!container) return
    const target = Array.from(container.querySelectorAll<HTMLElement>('[data-md-heading-id]')).find(
      el => el.dataset.mdHeadingId === id,
    )
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const fileName = filePath ? filePath.split(/[\\/]/).pop() || filePath : ''
  const modeToggle = (
    <div className="fp-segmented" role="group" aria-label="Markdown 查看模式">
      <button type="button" aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>
        渲染预览
      </button>
      <button type="button" aria-pressed={mode === 'source'} onClick={() => setMode('source')}>
        源码视图
      </button>
    </div>
  )

  if (mode === 'source') {
    return (
      <CodePreviewPane
        key={filePath}
        filePath={filePath}
        line={line}
        embedded={embedded}
        fullscreen={fullscreen}
        initialContent={loading || error ? undefined : rawContent}
        initialTooLarge={tooLarge}
        toolbarStart={modeToggle}
        onToggleFullscreen={onToggleFullscreen}
        onClose={onClose}
      />
    )
  }

  // 每次渲染按文档顺序为标题分配与目录一致的唯一 ID，保证点击目录或 #锚点 精准定位。
  const slugCounts = new Map<string, number>()
  const nextHeadingId = (children: React.ReactNode) => {
    const base = headingSlug(literalText(children))
    const seen = slugCounts.get(base) || 0
    slugCounts.set(base, seen + 1)
    return seen === 0 ? base : `${base}-${seen}`
  }

  const components: Components = {
    h1: ({ children }) => {
      const id = nextHeadingId(children)
      return <h1 data-md-heading-id={id}>{children}</h1>
    },
    h2: ({ children }) => {
      const id = nextHeadingId(children)
      return <h2 data-md-heading-id={id}>{children}</h2>
    },
    h3: ({ children }) => {
      const id = nextHeadingId(children)
      return <h3 data-md-heading-id={id}>{children}</h3>
    },
    h4: ({ children }) => {
      const id = nextHeadingId(children)
      return <h4 data-md-heading-id={id}>{children}</h4>
    },
    h5: ({ children }) => {
      const id = nextHeadingId(children)
      return <h5 data-md-heading-id={id}>{children}</h5>
    },
    h6: ({ children }) => {
      const id = nextHeadingId(children)
      return <h6 data-md-heading-id={id}>{children}</h6>
    },
    input: ({ type, checked }) =>
      type === 'checkbox' ? <input type="checkbox" checked={!!checked} disabled readOnly aria-label="只读任务项" /> : null,
    table: ({ children }) => (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    ),
    a: ({ href, children }) => {
      const raw = (href || '').trim()
      if (!raw) return <span>{children}</span>
      if (raw.startsWith('#')) {
        let anchor = raw.slice(1)
        try { anchor = decodeURIComponent(anchor) } catch { /* A literal percent is valid heading text. */ }
        const targetId = headingSlug(anchor)
        return (
          <a
            href={raw}
            onClick={e => {
              e.preventDefault()
              scrollToHeading(targetId)
            }}
          >
            {children}
          </a>
        )
      }
      if (/^https?:\/\//i.test(raw)) {
        return (
          <a
            href={raw}
            title={raw}
            onClick={e => {
              e.preventDefault()
              void window.ttmux?.url?.openExternal?.(raw)
            }}
          >
            {children}
          </a>
        )
      }
      if (openRelativeRef.current && !/^[a-z][\w+.-]*:/i.test(raw) && !raw.startsWith('//')) {
        return (
          <a
            href={raw}
            title={raw}
            onClick={e => {
              e.preventDefault()
              try {
                openRelativeRef.current?.(decodeURIComponent(raw))
              } catch {
                openRelativeRef.current?.(raw)
              }
            }}
          >
            {children}
          </a>
        )
      }
      return <span title={raw}>{children}</span>
    },
    img: ({ alt, src }) => (
      <span className="md-img-chip" title={typeof src === 'string' ? src : undefined}>
        🖼 {alt || (typeof src === 'string' ? src.split('/').pop() : '图片')}
      </span>
    ),
    pre: ({ children, node }) => {
      const child = node?.children?.[0]
      const cls = child?.type === 'element' ? child.properties.className : null
      const lang = Array.isArray(cls)
        ? String(cls.find(c => String(c).startsWith('language-')) || '').replace(/^language-/, '')
        : ''
      const code = literalText(children).replace(/\n$/, '')
      const tokens = highlightCode(code, lang, { maxBytes: 128 * 1024, maxLines: 2000 })
      return (
        <div className="md-code-block">
          <div className="md-code-head">
            <span>{lang || '纯文本'}</span>
            <CopyText value={code} label="复制代码" />
          </div>
          <pre>
            <code>
              {tokens.map((tok, i) =>
                tok.kind === 'plain' ? tok.text : <span key={i} className={`tok-${tok.kind}`}>{tok.text}</span>,
              )}
            </code>
          </pre>
        </div>
      )
    },
  }

  return (
    <div className="fp-shell md-preview-view" data-fullscreen={fullscreen ? 'true' : undefined}>
      <div className="fp-toolbar">
        <div className="fp-toolbar-group">
          {!embedded && (
            <span className="fp-filename" title={filePath}>
              {fileName}
            </span>
          )}
          {modeToggle}
          <span className="fp-badge fp-badge-lang">Markdown</span>
          <span className="fp-badge fp-badge-ro" title="只读预览，不支持编辑">
            <Icon name="lock" />
            只读
          </span>
        </div>
        <div className="fp-toolbar-group">
          {headings.length > 0 && (
            <button
              type="button"
              className="fp-btn"
              aria-pressed={showToc}
              onClick={() => setShowToc(v => !v)}
              title={showToc ? '隐藏目录大纲' : '显示目录大纲'}
            >
              目录 ({headings.length})
            </button>
          )}
          {rawContent && <CopyText value={rawContent} label="复制原文" />}
          {onToggleFullscreen && (
            <button
              type="button"
              className="fp-btn"
              aria-pressed={!!fullscreen}
              onClick={onToggleFullscreen}
              title={fullscreen ? '退出全屏 (Esc)' : '全屏预览'}
              aria-label={fullscreen ? '退出全屏' : '全屏预览'}
            >
              <Icon name={fullscreen ? 'compress' : 'focus'} />
              {fullscreen ? '退出全屏' : '全屏'}
            </button>
          )}
          {onClose && (
            <button type="button" className="fp-btn" onClick={onClose} title="关闭文件预览" aria-label="关闭文件预览">
              ✕
            </button>
          )}
        </div>
      </div>

      {tooLarge && <div className="fp-banner">文档超过 1 MB，仅渲染开头部分（只读）。</div>}

      <div className="md-body-wrap">
        {!loading && !error && showToc && headings.length > 0 && (
          <nav className="md-toc" aria-label="文档目录">
            <div className="md-toc-title">目录</div>
            {headings.map(item => (
              <button
                key={item.id}
                type="button"
                className="md-toc-item"
                data-level={item.level}
                title={item.text}
                onClick={() => scrollToHeading(item.id)}
              >
                {item.text}
              </button>
            ))}
          </nav>
        )}

        <div className="md-scroll" ref={scrollRef}>
          {loading && <div className="md-empty" role="status">正在读取 Markdown 文档…</div>}
          {error && <div className="md-empty" role="alert">{error}</div>}
          {!loading && !error && !rawContent.trim() && <div className="md-empty">文档为空</div>}
          {!loading && !error && rawContent.trim() && (
            <article className="md-article">
              <Markdown
                skipHtml
                remarkPlugins={[gfm]}
                urlTransform={url => {
                  const trimmed = url.trim()
                  if (/^(?:javascript|vbscript|data|file):/i.test(trimmed)) return ''
                  return trimmed
                }}
                components={components}
              >
                {rawContent}
              </Markdown>
            </article>
          )}
        </div>
      </div>

      <div className="fp-status">
        <div className="fp-status-group">
          <span>只读</span>
          <span>Markdown</span>
          <span>{stats.lineCount} 行</span>
          <span>{stats.charCount} 字</span>
          <span>{formatBytes(stats.bytes)}</span>
        </div>
        <div className="fp-status-group">
          <span>UTF-8</span>
        </div>
      </div>
    </div>
  )
}
