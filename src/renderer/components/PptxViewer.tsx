import React, { useEffect, useState } from 'react'
import JSZip from 'jszip'

interface Props {
  filePath: string
}

interface Slide {
  number: number
  title: string
  bullets: string[]
  notes: string
  rawText: string
}

export default function PptxViewer({ filePath }: Props) {
  const [slides, setSlides] = useState<Slide[]>([])
  const [currentSlide, setCurrentSlide] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>('')

  useEffect(() => {
    setLoading(true)
    setError('')
    setSlides([])
    setCurrentSlide(0)

    ;(async () => {
      try {
        const buf = await window.ttmux?.fs?.readFileBuffer(filePath)
        if (!buf) throw new Error('无法读取文件')

        const zip = await JSZip.loadAsync(buf)

        // 收集所有 ppt/slides/slideN.xml
        const slideFiles: { num: number; path: string }[] = []
        zip.forEach((relPath, file) => {
          const m = relPath.match(/^ppt\/slides\/slide(\d+)\.xml$/)
          if (m) {
            slideFiles.push({ num: parseInt(m[1], 10), path: relPath })
          }
        })
        slideFiles.sort((a, b) => a.num - b.num)

        const result: Slide[] = []
        for (const sf of slideFiles) {
          const xml = await zip.file(sf.path)!.async('string')
          const slide = parseSlideXml(xml, sf.num)

          // 尝试读取讲者备注
          const notesPath = `ppt/notesSlides/notesSlide${sf.num}.xml`
          const notesFile = zip.file(notesPath)
          if (notesFile) {
            try {
              const notesXml = await notesFile.async('string')
              slide.notes = extractText(notesXml).trim()
            } catch {}
          }

          result.push(slide)
        }

        setSlides(result)
      } catch {
        setError('无法预览演示文稿，请确认文件为可读的 .pptx 格式。')
      } finally {
        setLoading(false)
      }
    })()
  }, [filePath])

  if (loading) return <div className="p-4 text-text-muted text-sm" role="status">正在读取演示文稿…</div>
  if (error) return <div className="p-4 text-text-primary text-sm" role="alert">{error}</div>
  if (slides.length === 0) return <div className="p-4 text-text-muted text-sm">没有可预览的幻灯片</div>

  const slide = slides[currentSlide]

  return (
    <div className="h-full flex bg-term-bg">
      {/* 缩略图列表 */}
      <div className="w-20 border-r border-border-subtle bg-sidebar-bg overflow-y-auto flex-shrink-0">
        {slides.map((s, i) => (
          <button
            key={s.number}
            aria-pressed={i === currentSlide}
            onClick={() => setCurrentSlide(i)}
            className={`w-full text-left p-2 border-b border-border-subtle hover:bg-sidebar-hover ${
              i === currentSlide ? 'bg-sidebar-active border-l-2 border-l-accent' : ''
            }`}
          >
            <div className="text-xs text-text-muted mb-1">第 {i + 1} 页</div>
            <div className="aspect-[16/9] bg-white rounded text-[7px] text-gray-900 p-1.5 overflow-hidden leading-tight">
              <div className="font-semibold mb-0.5 truncate">{s.title || '无标题'}</div>
              {s.bullets.slice(0, 3).map((b, j) => (
                <div key={j} className="truncate">• {b}</div>
              ))}
            </div>
          </button>
        ))}
      </div>

      {/* 当前幻灯片 */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* 工具栏 */}
        <div className="flex items-center flex-wrap gap-1 px-2 py-1.5 border-b border-border-subtle bg-sidebar-bg flex-shrink-0">
          <button
            onClick={() => setCurrentSlide(i => Math.max(0, i - 1))}
            disabled={currentSlide <= 0}
            className="px-2 py-0.5 text-xs text-text-secondary hover:bg-sidebar-hover rounded disabled:opacity-30"
          >上一页</button>
          <span className="text-xs text-text-muted">{currentSlide + 1} / {slides.length}</span>
          <button
            onClick={() => setCurrentSlide(i => Math.min(slides.length - 1, i + 1))}
            disabled={currentSlide >= slides.length - 1}
            className="px-2 py-0.5 text-xs text-text-secondary hover:bg-sidebar-hover rounded disabled:opacity-30"
          >下一页</button>
          <span className="text-xs text-text-muted">文本预览</span>
        </div>

        {/* 幻灯片内容 */}
        <div className="flex-1 overflow-auto p-3">
          <div
            className="bg-white text-gray-900 rounded-lg border border-border-subtle p-4 w-full max-w-4xl mx-auto break-words"
            style={{ aspectRatio: '16/9', fontFamily: '"Segoe UI", "Microsoft YaHei", sans-serif' }}
          >
            {slide.title && (
              <h2 className="text-lg font-bold mb-3 text-gray-900">{slide.title}</h2>
            )}
            {slide.bullets.length > 0 && (
              <ul className="space-y-2 text-sm text-gray-800">
                {slide.bullets.map((b, i) => (
                  <li key={i} className="flex gap-2">
                    <span className="text-blue-600 mt-1">•</span>
                    <span className="flex-1 whitespace-pre-wrap">{b}</span>
                  </li>
                ))}
              </ul>
            )}
            {!slide.title && slide.bullets.length === 0 && slide.rawText && (
              <pre className="whitespace-pre-wrap text-base text-gray-800 font-sans">{slide.rawText}</pre>
            )}
          </div>
        </div>

        {/* 讲者备注 */}
        {slide.notes && (
          <div className="border-t border-border-subtle bg-sidebar-bg px-4 py-2 max-h-32 overflow-y-auto flex-shrink-0">
            <div className="text-xs text-text-muted mb-1">演讲者备注</div>
            <div className="text-xs text-text-muted whitespace-pre-wrap">{slide.notes}</div>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── XML 解析 ──────────────────────────────────────────

function parseSlideXml(xml: string, slideNum: number): Slide {
  // 提取每个 <a:p> 段落的文本
  const paragraphs = extractParagraphs(xml)

  let title = ''
  const bullets: string[] = []
  const allTexts: string[] = []

  // 第一个有内容的段落通常是标题（启发式）
  for (const p of paragraphs) {
    if (!p.trim()) continue
    if (!title) {
      title = p.trim()
    } else {
      bullets.push(p.trim())
    }
    allTexts.push(p.trim())
  }

  return {
    number: slideNum,
    title,
    bullets,
    notes: '',
    rawText: allTexts.join('\n'),
  }
}

function extractParagraphs(xml: string): string[] {
  const result: string[] = []
  // 匹配 <a:p>...</a:p>
  const paraRegex = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
  let m
  while ((m = paraRegex.exec(xml)) !== null) {
    const inner = m[1]
    // 提取所有 <a:t>...</a:t> 拼接
    const text = extractText(inner)
    result.push(text)
  }
  return result
}

function extractText(xml: string): string {
  const out: string[] = []
  const tRegex = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g
  let m
  while ((m = tRegex.exec(xml)) !== null) {
    out.push(decodeXmlEntities(m[1]))
  }
  // 处理换行符 <a:br/>
  return out.join('').replace(/\s+/g, ' ').trim()
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}


