import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  highlightCodeLines,
  languageIdForPath,
  languageLabelForPath,
  type HighlightToken,
} from '../utils/codeHighlight'
import { CopyText } from './ChatMarkdown'
import Icon from './WorkbenchIcon'
import './FilePreview.css'

interface Props {
  line?: number
  embedded?: boolean
  fullscreen?: boolean
  filePath: string
  initialContent?: string
  initialTooLarge?: boolean
  toolbarStart?: React.ReactNode
  onToggleFullscreen?: () => void
  onClose?: () => void
}

interface SearchMatch {
  lineIndex: number
  start: number
  end: number
}

const MAX_PREVIEW_BYTES = 1024 * 1024 // 1 MiB
const MAX_SEARCH_MATCHES = 5000

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function renderLineTokens(
  tokens: HighlightToken[],
  matches: Array<{ start: number; end: number; active: boolean }> | undefined,
): React.ReactNode {
  if (!tokens.length) return '\u00a0'
  if (!matches || matches.length === 0) {
    return tokens.map((tok, i) =>
      tok.kind === 'plain' ? tok.text : <span key={i} className={`tok-${tok.kind}`}>{tok.text}</span>,
    )
  }
  const nodes: React.ReactNode[] = []
  let offset = 0
  let mIdx = 0
  let key = 0
  for (const tok of tokens) {
    const tokStart = offset
    const tokEnd = offset + tok.text.length
    let cursor = tokStart
    while (mIdx < matches.length && matches[mIdx].end <= tokStart) mIdx++
    let scan = mIdx
    while (scan < matches.length && matches[scan].start < tokEnd) {
      const hit = matches[scan]
      const segStart = Math.max(cursor, hit.start)
      const segEnd = Math.min(tokEnd, hit.end)
      if (segStart > cursor) {
        const before = tok.text.slice(cursor - tokStart, segStart - tokStart)
        nodes.push(
          tok.kind === 'plain' ? (
            <React.Fragment key={key++}>{before}</React.Fragment>
          ) : (
            <span key={key++} className={`tok-${tok.kind}`}>{before}</span>
          ),
        )
      }
      if (segEnd > segStart) {
        const marked = tok.text.slice(segStart - tokStart, segEnd - tokStart)
        const cls = hit.active ? 'ce-hit ce-hit-active' : 'ce-hit'
        nodes.push(
          <mark key={key++} className={tok.kind === 'plain' ? cls : `${cls} tok-${tok.kind}`}>
            {marked}
          </mark>,
        )
      }
      cursor = segEnd
      if (hit.end <= tokEnd) scan++
      else break
    }
    if (cursor < tokEnd) {
      const tail = tok.text.slice(cursor - tokStart)
      nodes.push(
        tok.kind === 'plain' ? (
          <React.Fragment key={key++}>{tail}</React.Fragment>
        ) : (
          <span key={key++} className={`tok-${tok.kind}`}>{tail}</span>
        ),
      )
    }
    offset = tokEnd
  }
  return nodes
}

export default function CodePreviewPane({
  filePath,
  embedded,
  fullscreen,
  line: targetLine,
  initialContent,
  initialTooLarge,
  toolbarStart,
  onToggleFullscreen,
  onClose,
}: Props) {
  const [rawContent, setRawContent] = useState<string>(() => initialContent ?? '')
  const [searchQuery, setSearchQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [matchCursor, setMatchCursor] = useState(0)
  const [wordWrap, setWordWrap] = useState(false)
  const [activeLine, setActiveLine] = useState<number>(() => targetLine || 1)
  const [jumpOpen, setJumpOpen] = useState(false)
  const [jumpValue, setJumpValue] = useState('')
  const [error, setError] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [tooLarge, setTooLarge] = useState<boolean>(() => !!initialTooLarge)

  const rootRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const jumpInputRef = useRef<HTMLInputElement>(null)
  const rowRefs = useRef(new Map<number, HTMLDivElement>())
  const shortcutModifier = document.documentElement.dataset.platform === 'mac' ? '⌘' : 'Ctrl+'

  // The macOS Edit menu can consume ⌘F before the renderer receives keydown.
  useEffect(() => window.ttmux?.menu?.on('menu:find', () => {
    const editor = rootRef.current
    const owner = editor?.closest('.chat-asset') ?? editor
    if (!owner?.contains(document.activeElement)) return
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }), [])

  useEffect(() => {
    if (targetLine && targetLine > 0) setActiveLine(targetLine)
  }, [targetLine, filePath])

  useEffect(() => {
    if (initialContent !== undefined) {
      setRawContent(initialContent)
      setTooLarge(!!initialTooLarge)
      setError('')
      setLoading(false)
      return
    }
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
          setError('此文件不是可预览的文本，请使用支持此格式的应用打开。')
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
  }, [filePath, initialContent, initialTooLarge])

  const langId = useMemo(() => languageIdForPath(filePath), [filePath])
  const langLabel = useMemo(() => languageLabelForPath(filePath), [filePath])
  const fileName = filePath ? filePath.split(/[\\/]/).pop() || filePath : ''
  const lineEnding = useMemo(() => (rawContent.includes('\r\n') ? 'CRLF' : 'LF'), [rawContent])
  const byteSize = useMemo(() => new Blob([rawContent]).size, [rawContent])
  const lines = useMemo(() => rawContent.replace(/\r\n?/g, '\n').split('\n'), [rawContent])
  const tokenLines = useMemo(() => highlightCodeLines(rawContent, langId), [rawContent, langId])

  const searchMatches = useMemo<SearchMatch[]>(() => {
    const q = searchQuery
    if (!q) return []
    const needle = caseSensitive ? q : q.toLowerCase()
    const hits: SearchMatch[] = []
    for (let i = 0; i < lines.length && hits.length < MAX_SEARCH_MATCHES; i++) {
      const hay = caseSensitive ? lines[i] : lines[i].toLowerCase()
      let from = 0
      while (hits.length < MAX_SEARCH_MATCHES) {
        const idx = hay.indexOf(needle, from)
        if (idx === -1) break
        hits.push({ lineIndex: i, start: idx, end: idx + needle.length })
        from = idx + Math.max(1, needle.length)
      }
    }
    return hits
  }, [lines, searchQuery, caseSensitive])

  useEffect(() => {
    setMatchCursor(0)
  }, [searchQuery, caseSensitive, filePath])

  const safeMatchIndex = searchMatches.length > 0 ? matchCursor % searchMatches.length : -1
  const activeMatch = safeMatchIndex >= 0 ? searchMatches[safeMatchIndex] : undefined

  const matchesByLine = useMemo(() => {
    const map = new Map<number, Array<{ start: number; end: number; active: boolean }>>()
    for (let i = 0; i < searchMatches.length; i++) {
      const m = searchMatches[i]
      let bucket = map.get(m.lineIndex)
      if (!bucket) {
        bucket = []
        map.set(m.lineIndex, bucket)
      }
      bucket.push({ start: m.start, end: m.end, active: i === safeMatchIndex })
    }
    return map
  }, [searchMatches, safeMatchIndex])

  const scrollToLine = useCallback((lineNumber: number) => {
    const clamped = Math.max(1, Math.min(lines.length, lineNumber))
    setActiveLine(clamped)
    requestAnimationFrame(() => {
      const row = rowRefs.current.get(clamped)
      row?.scrollIntoView({ block: 'center' })
    })
  }, [lines.length])

  useEffect(() => {
    if (!loading && !error && targetLine && targetLine > 0) {
      scrollToLine(targetLine)
    }
  }, [targetLine, loading, error, lines.length, scrollToLine])

  useEffect(() => {
    if (activeMatch) {
      scrollToLine(activeMatch.lineIndex + 1)
    }
  }, [activeMatch?.lineIndex, activeMatch?.start, scrollToLine])

  const stepMatch = (delta: number) => {
    if (!searchMatches.length) return
    setMatchCursor(prev => (prev + delta + searchMatches.length) % searchMatches.length)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      e.stopPropagation()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
      e.preventDefault()
      e.stopPropagation()
      setJumpValue(String(activeLine))
      setJumpOpen(true)
      requestAnimationFrame(() => {
        jumpInputRef.current?.focus()
        jumpInputRef.current?.select()
      })
    }
  }

  const gutterWidth = Math.max(46, (String(Math.max(1, lines.length)).length + 1) * 9 + 18)

  if (!filePath) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-sm bg-term-bg">
        <div className="text-center">
          <div>从文件树选择要预览的文件</div>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="fp-shell code-editor-view"
      data-fullscreen={fullscreen ? 'true' : undefined}
      role="region"
      aria-label={`只读代码编辑器：${fileName}`}
    >
      {/* 编辑器顶栏 */}
      <div className="fp-toolbar">
        <div className="fp-toolbar-group">
          {!embedded && (
            <span className="fp-filename" title={filePath}>
              {fileName}
            </span>
          )}
          {toolbarStart}
          <span className="fp-badge fp-badge-lang">{langLabel}</span>
          <span className="fp-badge fp-badge-ro" title="只读查看模式，不支持修改文件">
            <Icon name="lock" />
            只读
          </span>
        </div>

        <div className="fp-toolbar-group">
          <div className="fp-search">
            <input
              ref={searchInputRef}
              type="text"
              aria-label="在代码中搜索"
              placeholder={`搜索 (${shortcutModifier}F)`}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  stepMatch(e.shiftKey ? -1 : 1)
                } else if (e.key === 'Escape' && searchQuery) {
                  e.preventDefault()
                  e.stopPropagation()
                  setSearchQuery('')
                }
              }}
            />
            {searchQuery && (
              <span className="fp-search-count" aria-live="polite">
                {searchMatches.length > 0 ? `${safeMatchIndex + 1}/${searchMatches.length}` : '0'}
              </span>
            )}
            <button
              type="button"
              className="fp-btn fp-search-btn"
              aria-pressed={caseSensitive}
              onClick={() => setCaseSensitive(v => !v)}
              title="区分大小写"
              aria-label="区分大小写"
            >
              Aa
            </button>
            <button
              type="button"
              className="fp-btn fp-search-btn"
              disabled={!searchMatches.length}
              onClick={() => stepMatch(-1)}
              title="上一个匹配 (Shift+Enter)"
              aria-label="上一个匹配"
            >
              ↑
            </button>
            <button
              type="button"
              className="fp-btn fp-search-btn"
              disabled={!searchMatches.length}
              onClick={() => stepMatch(1)}
              title="下一个匹配 (Enter)"
              aria-label="下一个匹配"
            >
              ↓
            </button>
          </div>

          <button
            type="button"
            className="fp-btn"
            aria-pressed={wordWrap}
            onClick={() => setWordWrap(v => !v)}
            title={wordWrap ? '切换为不换行' : '切换为自动换行'}
          >
            换行
          </button>

          {!loading && !error && rawContent && <CopyText value={rawContent} label="复制" />}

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
            <button
              type="button"
              className="fp-btn"
              onClick={onClose}
              title="关闭文件预览"
              aria-label="关闭文件预览"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {tooLarge && <div className="fp-banner">文件超过 1 MB，仅显示开头部分（只读）。</div>}

      {/* 只读代码主体 */}
      <div
        ref={viewportRef}
        className="ce-viewport"
        data-wrap={wordWrap ? 'true' : undefined}
        style={{ '--ce-gutter-w': `${gutterWidth}px` } as React.CSSProperties}
      >
        {loading && <div className="md-empty" role="status">正在读取文件…</div>}
        {error && <div className="md-empty" role="alert">{error}</div>}
        {!loading && !error && (
          <div className="ce-lines" role="presentation">
            {lines.map((_, idx) => {
              const lineNum = idx + 1
              const lineHits = matchesByLine.get(idx)
              const isTarget = lineNum === targetLine
              const isActive = lineNum === activeLine
              return (
                <div
                  key={idx}
                  ref={node => {
                    if (node) rowRefs.current.set(lineNum, node)
                    else rowRefs.current.delete(lineNum)
                  }}
                  className="ce-row"
                  data-source-line={isTarget ? targetLine : undefined}
                  data-target={isTarget ? 'true' : undefined}
                  data-active={isActive ? 'true' : undefined}
                  data-match={lineHits ? 'true' : undefined}
                  onClick={() => setActiveLine(lineNum)}
                >
                  <span className="ce-gutter" aria-hidden="true">
                    {lineNum}
                  </span>
                  <span className="ce-code">
                    {renderLineTokens(tokenLines[idx] || [], lineHits)}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 底部 IDE 状态栏 */}
      <div className="fp-status">
        <div className="fp-status-group">
          <span>只读</span>
          <span>{langLabel}</span>
          <span>{lines.length} 行</span>
          <span>{formatBytes(byteSize)}</span>
          {searchMatches.length > 0 && <span>{searchMatches.length} 处匹配</span>}
        </div>
        <div className="fp-status-group">
          {jumpOpen ? (
            <form
              className="fp-jump-form"
              onSubmit={e => {
                e.preventDefault()
                const parsed = Number.parseInt(jumpValue, 10)
                if (Number.isFinite(parsed) && parsed >= 1) scrollToLine(parsed)
                setJumpOpen(false)
              }}
            >
              <span>跳转行</span>
              <input
                ref={jumpInputRef}
                type="number"
                min={1}
                max={lines.length}
                aria-label="跳转到行号"
                value={jumpValue}
                onChange={e => setJumpValue(e.target.value)}
                onBlur={() => setJumpOpen(false)}
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setJumpOpen(false)
                  }
                }}
              />
            </form>
          ) : (
            <button
              type="button"
              className="fp-status-btn"
              title={`点击或按 ${shortcutModifier}G 跳转到指定行`}
              onClick={() => {
                setJumpValue(String(activeLine))
                setJumpOpen(true)
                requestAnimationFrame(() => {
                  jumpInputRef.current?.focus()
                  jumpInputRef.current?.select()
                })
              }}
            >
              第 {activeLine} 行
            </button>
          )}
          <span>{wordWrap ? '自动换行' : '不换行'}</span>
          <span>UTF-8 · {lineEnding}</span>
        </div>
      </div>
    </div>
  )
}
