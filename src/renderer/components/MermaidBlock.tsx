import React, { useEffect, useId, useState } from 'react'
import { createPortal } from 'react-dom'
import { highlightCode } from '../utils/codeHighlight'
import { CopyText } from './ChatMarkdown'

type MermaidModule = typeof import('mermaid')['default']

let mermaidLoader: Promise<MermaidModule> | null = null
let renderQueue: Promise<unknown> = Promise.resolve()
let lastTheme: 'dark' | 'light' | null = null

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').then(mod => mod.default)
  }
  return mermaidLoader
}

function getCurrentTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function enqueueMermaidRender(id: string, code: string, theme: 'dark' | 'light'): Promise<string> {
  const job = renderQueue.then(async () => {
    const mermaid = await loadMermaid()
    if (lastTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: theme === 'dark' ? 'dark' : 'default',
        fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif',
        flowchart: { htmlLabels: true, curve: 'basis' },
      })
      lastTheme = theme
    }
    const result = await mermaid.render(id, code)
    return result.svg
  })
  // 保持队列不断链，单个图表语法错误不影响后续图表渲染
  renderQueue = job.catch(() => undefined)
  return job
}

export default function MermaidBlock({ code }: { code: string }) {
  const rawId = useId()
  const safeId = `mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [theme, setTheme] = useState<'dark' | 'light'>(() => getCurrentTheme())
  const [view, setView] = useState<'diagram' | 'source'>('diagram')
  const [svg, setSvg] = useState('')
  const [error, setError] = useState('')
  const [zoom, setZoom] = useState(1)
  const [lightbox, setLightbox] = useState(false)

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      setTheme(getCurrentTheme())
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let alive = true
    const trimmed = code.trim()
    if (!trimmed) {
      setSvg('')
      setError('')
      return
    }
    setError('')
    const renderId = `${safeId}-${Date.now().toString(36)}`
    void enqueueMermaidRender(renderId, trimmed, theme)
      .then(rendered => {
        if (!alive) return
        setSvg(rendered)
        setError('')
      })
      .catch((err: unknown) => {
        if (!alive) return
        setSvg('')
        setError(err instanceof Error ? err.message : 'Mermaid 语法暂未完整或存在错误')
        // 清理 Mermaid 在渲染失败时可能残留在 body 的临时错误容器
        if (typeof document !== 'undefined') {
          document.getElementById(`d${renderId}`)?.remove()
          document.getElementById(renderId)?.remove()
        }
      })
    return () => {
      alive = false
    }
  }, [code, theme, safeId])

  useEffect(() => {
    if (!lightbox) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightbox])

  const tokens = view === 'source' || error ? highlightCode(code, 'mermaid') : []
  const zoomOut = () => setZoom(z => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))
  const zoomIn = () => setZoom(z => Math.min(2.2, Math.round((z + 0.15) * 100) / 100))

  return (
    <div className="chat-mermaid">
      <div className="chat-code-head chat-mermaid-head">
        <span>Mermaid 图表</span>
        <div className="chat-code-actions">
          <div className="chat-code-tabs" role="group" aria-label="Mermaid 视图模式">
            <button type="button" aria-pressed={view === 'diagram'} onClick={() => setView('diagram')}>
              图表
            </button>
            <button type="button" aria-pressed={view === 'source'} onClick={() => setView('source')}>
              源码
            </button>
          </div>
          {view === 'diagram' && svg && !error && (
            <div className="chat-mermaid-zoom" role="group" aria-label="缩放图表">
              <button type="button" onClick={zoomOut} title="缩小" aria-label="缩小图表">
                −
              </button>
              <button type="button" onClick={() => setZoom(1)} title="重置缩放">
                {Math.round(zoom * 100)}%
              </button>
              <button type="button" onClick={zoomIn} title="放大" aria-label="放大图表">
                +
              </button>
              <button type="button" onClick={() => setLightbox(true)} title="全屏查看">
                放大
              </button>
            </div>
          )}
          {svg && !error && <CopyText value={svg} label="复制 SVG" />}
          <CopyText value={code} label="复制源码" />
        </div>
      </div>

      {view === 'source' || error ? (
        <>
          {error && <div className="chat-mermaid-error">图表渲染回退为源码视图：{error}</div>}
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
        </>
      ) : svg ? (
        <div className="chat-mermaid-canvas">
          <div
            className="chat-mermaid-svg"
            style={zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: 'top center' } : undefined}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      ) : (
        <div className="chat-mermaid-loading">正在渲染图表…</div>
      )}

      {lightbox &&
        svg &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="chat-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label="Mermaid 全屏预览"
            onClick={() => setLightbox(false)}
          >
            <div className="chat-lightbox-inner chat-lightbox-mermaid" onClick={e => e.stopPropagation()}>
              <div className="chat-lightbox-bar">
                <span>Mermaid 图表全屏预览</span>
                <div className="chat-lightbox-actions">
                  <button type="button" onClick={zoomOut}>
                    −
                  </button>
                  <button type="button" onClick={() => setZoom(1)}>
                    {Math.round(zoom * 100)}%
                  </button>
                  <button type="button" onClick={zoomIn}>
                    +
                  </button>
                  <CopyText value={svg} label="复制 SVG" />
                  <button type="button" className="chat-lightbox-close" onClick={() => setLightbox(false)} aria-label="关闭">
                    ✕
                  </button>
                </div>
              </div>
              <div className="chat-lightbox-body">
                <div
                  className="chat-mermaid-svg"
                  style={zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: 'top center' } : undefined}
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
