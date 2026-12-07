// 安全提取 Markdown 顶层 <details><summary>...</summary>...</details> 折叠块
// 全程保持 react-markdown 的 skipHtml 开启，仅白名单解析 <details>/<summary>，彻底规避任意 HTML 注入。

export type MarkdownSegment =
  | { type: 'markdown'; content: string }
  | { type: 'details'; summary: string; body: string; defaultOpen: boolean }

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/
const DETAILS_OPEN_RE = /^ {0,3}<details(?:\s+([^>]*))?>[ \t]*$/i
const DETAILS_CLOSE_RE = /^ {0,3}<\/details>[ \t]*$/i
const SUMMARY_INLINE_RE = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/i

function stripTags(input: string): string {
  return input.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
}

export function splitDisclosureBlocks(markdown: string): MarkdownSegment[] {
  if (!markdown || !/<details[\s>]/i.test(markdown)) {
    return [{ type: 'markdown', content: markdown }]
  }

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const segments: MarkdownSegment[] = []
  let plainLines: string[] = []
  let fenceChar = ''
  let fenceLen = 0

  const flushPlain = () => {
    if (!plainLines.length) return
    const text = plainLines.join('\n')
    if (text.trim()) segments.push({ type: 'markdown', content: text })
    plainLines = []
  }

  const updateFence = (line: string) => {
    const m = FENCE_RE.exec(line)
    if (!m) return
    const token = m[1]
    if (!fenceChar) {
      fenceChar = token[0]
      fenceLen = token.length
    } else if (token[0] === fenceChar && token.length >= fenceLen && line.trim() === token) {
      fenceChar = ''
      fenceLen = 0
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (fenceChar) {
      plainLines.push(line)
      updateFence(line)
      continue
    }

    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      plainLines.push(line)
      fenceChar = fenceMatch[1][0]
      fenceLen = fenceMatch[1].length
      continue
    }

    const openMatch = DETAILS_OPEN_RE.exec(line)
    if (!openMatch) {
      plainLines.push(line)
      continue
    }

    // 扫描匹配的 </details>（跳过内部代码块与嵌套 details）
    let depth = 1
    let innerFenceChar = ''
    let innerFenceLen = 0
    let closeIdx = -1
    for (let j = i + 1; j < lines.length; j++) {
      const innerLine = lines[j]
      if (innerFenceChar) {
        const fm = FENCE_RE.exec(innerLine)
        if (fm && fm[1][0] === innerFenceChar && fm[1].length >= innerFenceLen && innerLine.trim() === fm[1]) {
          innerFenceChar = ''
          innerFenceLen = 0
        }
        continue
      }
      const fm = FENCE_RE.exec(innerLine)
      if (fm) {
        innerFenceChar = fm[1][0]
        innerFenceLen = fm[1].length
        continue
      }
      if (DETAILS_OPEN_RE.test(innerLine)) {
        depth++
      } else if (DETAILS_CLOSE_RE.test(innerLine)) {
        depth--
        if (depth === 0) {
          closeIdx = j
          break
        }
      }
    }

    // 未闭合（如流式输出中）则原样回退为普通文本
    if (closeIdx < 0) {
      plainLines.push(line)
      continue
    }

    flushPlain()
    const attrs = openMatch[1] || ''
    const defaultOpen = /\bopen\b/i.test(attrs)
    const innerRaw = lines.slice(i + 1, closeIdx).join('\n')
    let summary = '详细信息'
    let body = innerRaw

    const sumMatch = SUMMARY_INLINE_RE.exec(innerRaw)
    if (sumMatch && innerRaw.slice(0, sumMatch.index).trim() === '') {
      const cleaned = stripTags(sumMatch[1])
      if (cleaned) summary = cleaned
      body = innerRaw.slice(sumMatch.index + sumMatch[0].length).replace(/^\n+/, '')
    }

    segments.push({
      type: 'details',
      summary,
      body: body.trimEnd(),
      defaultOpen,
    })
    i = closeIdx
  }

  flushPlain()
  return segments.length ? segments : [{ type: 'markdown', content: markdown }]
}
