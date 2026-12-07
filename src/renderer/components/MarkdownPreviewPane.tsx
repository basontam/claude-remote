import React, { useEffect, useMemo, useRef, useState } from 'react'
import Markdown, { type Components } from 'react-markdown'
import gfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import 'katex/contrib/mhchem'
import { extractMarkdownHeadings, headingSlug, highlightCode } from '../utils/codeHighlight'
import { preprocessMathMarkdown } from '../utils/mathMarkdown'
import { CalloutCard, extractCalloutFromBlockquote } from '../utils/markdownCallouts'
import { splitDisclosureBlocks } from '../utils/markdownDisclosure'
import { parseDelimitedTable, tryParseStructuredJson } from '../utils/csvRender'
import { CopyText } from './ChatMarkdown'
import CodePreviewPane from './CodePreviewPane'
import MermaidBlock from './MermaidBlock'
import DiffBlock from './DiffBlock'
import CsvTableBlock from './CsvTableBlock'
import JsonTreeBlock from './JsonTreeBlock'
import InlineChatImage, { isPreviewableImagePath, loadLocalCachedImageUrl } from './InlineChatImage'
import Icon from './WorkbenchIcon'
import './FilePreview.css'
import './RichMarkdown.css'

const MAX_PREVIEW_BYTES = 1024 * 1024 // 1 MiB

export type ResolvePreviewImage = (src: string) => Promise<{ url: string; revoke: boolean } | null>

interface Props {
  filePath: string
  copyPath?: string
  line?: number
  embedded?: boolean
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  onOpenRelativePath?: (relativePath: string) => void
  resolveImage?: ResolvePreviewImage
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

function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value)
}

function resolveLocalSiblingPath(baseFilePath: string, href: string): string | null {
  const clean = href.split(/[?#]/)[0].trim()
  if (!clean) return null
  if (isWindowsDrivePath(clean)) return clean
  if (/^[a-z][\w+.-]*:/i.test(clean) || clean.startsWith('//')) return null
  if (clean.startsWith('/')) return clean
  const sep = baseFilePath.includes('\\') && !baseFilePath.includes('/') ? '\\' : '/'
  const parts = baseFilePath.replace(/\\/g, '/').split('/')
  parts.pop()
  for (const seg of clean.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 1) parts.pop()
    } else {
      parts.push(seg)
    }
  }
  const joined = parts.join(sep)
  return joined || null
}

function DocMarkdownContent({
  content,
  components,
}: {
  content: string
  components: Components
}) {
  const segments = useMemo(() => splitDisclosureBlocks(content), [content])
  const urlTransform = (url: string) => {
    const trimmed = url.trim()
    if (/^(?:javascript|vbscript|data|file):/i.test(trimmed)) return ''
    return trimmed
  }
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.type === 'details') {
          return (
            <details key={`doc-det-${idx}`} className="chat-disclosure" open={seg.defaultOpen || undefined}>
              <summary className="chat-disclosure-summary">
                <span className="chat-disclosure-caret" aria-hidden="true">
                  ▸
                </span>
                <span>{seg.summary}</span>
              </summary>
              <div className="chat-disclosure-body">
                <DocMarkdownContent content={seg.body} components={components} />
              </div>
            </details>
          )
        }
        const processed = preprocessMathMarkdown(seg.content)
        return (
          <Markdown
            key={`doc-md-${idx}`}
            skipHtml
            remarkPlugins={[gfm, remarkMath]}
            rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: 'ignore', trust: false }]]}
            urlTransform={urlTransform}
            components={components}
          >
            {processed}
          </Markdown>
        )
      })}
    </>
  )
}

export default function MarkdownPreviewPane({
  filePath,
  copyPath,
  line,
  embedded,
  fullscreen,
  onToggleFullscreen,
  onOpenRelativePath,
  resolveImage,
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
  const resolveImageRef = useRef(resolveImage)
  resolveImageRef.current = resolveImage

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

  const scrollToAnchor = (rawId: string) => {
    const container = scrollRef.current
    if (!container) return
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(rawId) : rawId.replace(/["\\]/g, '\\$&')
    const byId = container.querySelector<HTMLElement>(`#${escaped}`)
    if (byId) {
      byId.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    const targetSlug = headingSlug(rawId)
    const target = Array.from(container.querySelectorAll<HTMLElement>('[data-md-heading-id]')).find(
      el => el.dataset.mdHeadingId === targetSlug,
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
        copyPath={copyPath}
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
    blockquote: ({ children }) => {
      const callout = extractCalloutFromBlockquote(children)
      if (callout) return <CalloutCard callout={callout} />
      return <blockquote>{children}</blockquote>
    },
    input: ({ type, checked }) =>
      type === 'checkbox' ? (
        <input type="checkbox" className="chat-task-checkbox" checked={!!checked} disabled readOnly aria-label="只读任务项" />
      ) : null,
    table: ({ children }) => (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    ),
    a: ({ href, children, ...rest }) => {
      const raw = (href || '').trim()
      if (!raw) return <span>{children}</span>
      if (raw.startsWith('#')) {
        let anchor = raw.slice(1)
        try {
          anchor = decodeURIComponent(anchor)
        } catch {
          /* A literal percent is valid heading text. */
        }
        return (
          <a
            {...rest}
            href={raw}
            onClick={e => {
              e.preventDefault()
              scrollToAnchor(anchor)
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
    img: ({ alt, src }) => {
      const raw = typeof src === 'string' ? src.trim() : ''
      if (!raw) {
        return <span className="md-img-chip">🖼 {alt || '图片'}</span>
      }
      let decoded = raw
      try {
        decoded = decodeURIComponent(raw)
      } catch {}
      const label = alt || decoded.split(/[\\/]/).pop() || '图片'
      if (isPreviewableImagePath(decoded) && (isWindowsDrivePath(decoded) || (!/^[a-z][\w+.-]*:/i.test(decoded) && !decoded.startsWith('//')))) {
        if (resolveImageRef.current) {
          return (
            <InlineChatImage
              alt={alt}
              title={decoded}
              cacheKey={`doc-remote:${filePath}:${decoded}`}
              load={() => resolveImageRef.current!(decoded)}
              onOpenInspector={openRelativeRef.current ? () => openRelativeRef.current?.(decoded) : undefined}
              fallbackText={label}
            />
          )
        }
        const localPath = resolveLocalSiblingPath(filePath, decoded)
        if (localPath) {
          return (
            <InlineChatImage
              alt={alt}
              title={decoded}
              cacheKey={`local:${localPath}`}
              load={() => loadLocalCachedImageUrl(localPath)}
              onOpenInspector={openRelativeRef.current ? () => openRelativeRef.current?.(decoded) : undefined}
              fallbackText={label}
            />
          )
        }
      }
      return (
        <span className="md-img-chip" title={raw}>
          🖼 {label}
        </span>
      )
    },
    pre: ({ children, node }) => {
      const child = node?.children?.[0]
      const cls = child?.type === 'element' ? child.properties.className : null
      const lang = Array.isArray(cls)
        ? String(cls.find(c => String(c).startsWith('language-')) || '').replace(/^language-/, '')
        : ''
      const lower = lang.trim().toLowerCase()
      const code = literalText(children).replace(/\n$/, '')
      if (lower === 'mermaid') {
        return <MermaidBlock code={code} />
      }
      if (lower === 'diff' || lower === 'patch') {
        return <DiffBlock code={code} />
      }
      if ((lower === 'csv' || lower === 'tsv') && parseDelimitedTable(code, lower === 'tsv' ? '\t' : ',')) {
        return <CsvTableBlock code={code} lang={lang} variant="doc" />
      }
      if ((lower === 'json' || lower === 'jsonc') && tryParseStructuredJson(code)) {
        return <JsonTreeBlock code={code} lang={lang} variant="doc" />
      }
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
                tok.kind === 'plain' ? tok.text : (
                  <span key={i} className={`tok-${tok.kind}`}>
                    {tok.text}
                  </span>
                ),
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
          {copyPath && <CopyText value={copyPath} label="复制路径" />}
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
                onClick={() => scrollToAnchor(item.id)}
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
              <DocMarkdownContent content={rawContent} components={components} />
            </article>
          )}
        </div>
      </div>

      <div className="fp-status">
        <div className="fp-status-group">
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
