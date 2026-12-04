import React, { useEffect, useRef, useState } from 'react'
// 使用 legacy build 兼容性更好
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
// Vite 用 ?url 加载 worker 为 URL 字符串
// @ts-ignore
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.mjs?url'

// 设置 worker
;(pdfjsLib as any).GlobalWorkerOptions.workerSrc = pdfWorkerUrl

interface Props {
  filePath: string
}

export default function PdfViewer({ filePath }: Props) {
  const [numPages, setNumPages] = useState(0)
  const [currentPage, setCurrentPage] = useState(1)
  const [scale, setScale] = useState(1.0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>('')
  const containerRef = useRef<HTMLDivElement>(null)
  const pdfDocRef = useRef<any>(null)

  // 加载 PDF
  useEffect(() => {
    setLoading(true)
    setError('')
    setNumPages(0)
    setCurrentPage(1)

    let cancelled = false
    ;(async () => {
      try {
        const buf = await window.ttmux?.fs?.readFileBuffer(filePath)
        if (cancelled) return
        if (!buf) throw new Error('无法读取文件')

        const loadingTask = (pdfjsLib as any).getDocument({
          data: buf,
          // 禁用一些 worker 特性避免环境问题
          isEvalSupported: false,
          useSystemFonts: true,
        })
        const pdf = await loadingTask.promise
        if (cancelled) return
        pdfDocRef.current = pdf
        setNumPages(pdf.numPages)
        setLoading(false)
      } catch {
        if (!cancelled) {
          setError('无法预览 PDF，请确认文件可读、未加密，或用 PDF 阅读器打开。')
          setLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
      pdfDocRef.current?.destroy?.()
      pdfDocRef.current = null
    }
  }, [filePath])

  // 渲染当前页
  useEffect(() => {
    if (!pdfDocRef.current || !containerRef.current) return
    if (numPages === 0) return

    let cancelled = false
    let renderTask: any = null

    ;(async () => {
      const container = containerRef.current
      if (!container) return

      try {
        const page = await pdfDocRef.current.getPage(currentPage)
        if (cancelled) return

        const dpr = window.devicePixelRatio || 1
        const viewport = page.getViewport({ scale: scale * dpr })
        const cssViewport = page.getViewport({ scale })

        // 清空容器并创建 canvas
        container.innerHTML = ''
        const canvas = document.createElement('canvas')
        canvas.width = viewport.width
        canvas.height = viewport.height
        canvas.style.width = `${cssViewport.width}px`
        canvas.style.height = `${cssViewport.height}px`
        canvas.className = 'shadow-2xl mx-auto block'
        container.appendChild(canvas)

        const ctx = canvas.getContext('2d')
        if (!ctx) return

        renderTask = page.render({
          canvasContext: ctx,
          viewport,
        })
        await renderTask.promise
      } catch (e: any) {
        // 渲染中断是正常的（用户翻页时）
        if (!cancelled && e?.name !== 'RenderingCancelledException') {
          console.error('[PDF] render error', e)
          setError('无法显示此页，请用 PDF 阅读器打开查看。')
        }
      }
    })()

    return () => {
      cancelled = true
      try { renderTask?.cancel?.() } catch {}
    }
  }, [currentPage, scale, numPages])

  if (loading) return <div className="p-4 text-text-muted text-sm" role="status">正在读取 PDF…</div>
  if (error) return <div className="p-4 text-text-primary text-sm" role="alert">{error}</div>

  return (
    <div className="h-full flex flex-col bg-sidebar-bg">
      {/* 工具栏 */}
      <div className="flex items-center flex-wrap gap-1 px-2 py-1.5 border-b border-border-subtle bg-sidebar-bg flex-shrink-0">
        <button
          onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
          disabled={currentPage <= 1}
          className="px-2 py-0.5 text-xs text-text-secondary hover:bg-sidebar-hover rounded disabled:opacity-30"
        >上一页</button>
        <input
          type="number"
          aria-label="页码"
          min={1}
          max={numPages}
          value={currentPage}
          onChange={e => {
            const v = parseInt(e.target.value, 10)
            if (v >= 1 && v <= numPages) setCurrentPage(v)
          }}
          className="w-14 bg-surface text-xs text-text-primary px-2 py-0.5 rounded text-center outline-none focus:ring-1 focus:ring-accent"
        />
        <span className="text-xs text-text-muted">/ {numPages}</span>
        <button
          onClick={() => setCurrentPage(p => Math.min(numPages, p + 1))}
          disabled={currentPage >= numPages}
          className="px-2 py-0.5 text-xs text-text-secondary hover:bg-sidebar-hover rounded disabled:opacity-30"
        >下一页</button>

        <div className="flex-1" />

        <button
          aria-label="缩小"
          onClick={() => setScale(s => Math.max(0.4, s - 0.2))}
          className="px-2 py-0.5 text-xs text-text-secondary hover:bg-sidebar-hover rounded"
        >−</button>
        <span className="text-xs text-text-muted w-10 text-center">{Math.round(scale * 100)}%</span>
        <button
          aria-label="放大"
          onClick={() => setScale(s => Math.min(3.0, s + 0.2))}
          className="px-2 py-0.5 text-xs text-text-secondary hover:bg-sidebar-hover rounded"
        >+</button>
        <button
          onClick={() => setScale(1.0)}
          className="px-2 py-0.5 text-xs text-text-muted hover:text-text-primary"
        >原始大小</button>
      </div>

      {/* 渲染区 */}
      <div ref={containerRef} className="flex-1 overflow-auto p-4 bg-term-bg" />
    </div>
  )
}


