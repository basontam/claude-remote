/**
 * 共享 LaTeX 数学公式分隔符预处理（Mac 与鸿蒙双端共用）：
 * - 严格跳过围栏代码块（``` / ~~~）和行内代码（`...`），不破坏任何代码片段。
 * - 将标准 LaTeX 块级 `\[...\]` 转为 `$$...$$`，行内 `\(...\)` 转为 `$...$`，让 remark-math 统一解析。
 * - 保护常见货币金额（如 `$149.70`、`$100 到 $200`）与 shell 变量（`$HOME`），避免误判为行内公式。
 */

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/
const MATH_SIGNAL_RE = /[\\^_{}=<>+\-*/|∫∑∏√∞≤≥≠≈±×÷∂∇α-ωΑ-Ω]/

function isLikelyCurrencyOrProse(inner: string, nextCharAfterClose: string): boolean {
  if (!inner || /^\s|\s$/.test(inner)) return true
  // `$100 and $200` / `$149.70 · $200` -> inner starts with digits followed by whitespace (preserve bare inline math like `$0.27$` / `$0.45$`)
  if (/^\d[\d,.]*\s/.test(inner) && !MATH_SIGNAL_RE.test(inner)) return true
  if (/^\d[\d,.]*\s+[\p{L}\u3400-\u9fff]/u.test(inner) && !inner.includes('\\')) return true
  // Currency list/range glued before another `$` (e.g. `$100-$200`, `$100/$200`, `$100,$200`, `$100$200`, `$100k-$200k`, `$100,$x$`)
  if (/^\d[\d,.]*[,;:]$/.test(inner)) return true
  if (/^\d/.test(nextCharAfterClose) && /^\d[\d,.]*(?:[kKmMbBtT])?(?:[\s\-\u2013\u2014~\/,:;]|$)/.test(inner) && !inner.includes('\\')) return true
  // Contains CJK outside \text{...} / \mathrm{...} / \operatorname{...} and has no strong math syntax
  if (CJK_RE.test(inner)) {
    const strippedText = inner.replace(/\\(?:text|mathrm|textbf|textit|operatorname|mbox)\s*\{[^{}]*\}/g, '')
    if (CJK_RE.test(strippedText) && !MATH_SIGNAL_RE.test(strippedText)) return true
  }
  return false
}

function normalizeTextSegment(segment: string): string {
  let out = ''
  let i = 0
  const n = segment.length

  while (i < n) {
    const ch = segment[i]

    // Preserve escaped characters except unescaped `\[` / `\(`
    if (ch === '\\' && i + 1 < n) {
      const next = segment[i + 1]
      // Escaped backslash `\\` -> emit verbatim so `\\[` is not treated as display math
      if (next === '\\') {
        out += '\\\\'
        i += 2
        continue
      }
      // Display math `\[ ... \]`
      if (next === '[') {
        const close = findClosingLatexDelimiter(segment, i + 2, ']')
        if (close >= 0) {
          const body = segment.slice(i + 2, close).trim()
          if (body.length > 0) {
            const needLeadingNl = out.length > 0 && !out.endsWith('\n')
            const after = segment[close + 2]
            const needTrailingNl = after !== undefined && after !== '\n'
            out += (needLeadingNl ? '\n' : '') + '$$\n' + body + '\n$$' + (needTrailingNl ? '\n' : '')
            i = close + 2
            continue
          }
        }
      }
      // Inline math `\( ... \)`
      if (next === '(') {
        const close = findClosingLatexDelimiter(segment, i + 2, ')')
        if (close >= 0) {
          const body = segment.slice(i + 2, close).trim()
          if (body.length > 0 && !body.includes('\n\n')) {
            // Collapse single line breaks inside inline math so remark-math parses reliably
            const inlineBody = body.replace(/\s*\n\s*/g, ' ').replace(/(^|[^\\])((?:\\\\)*)%/g, '$1$2\\%')
            out += '$' + inlineBody + '$'
            i = close + 2
            continue
          }
        }
      }
      out += ch + next
      i += 2
      continue
    }

    // Display math `$$ ... $$`: pass through intact; normalize standalone single-line `$$...$$` to fenced display form
    if (ch === '$' && segment[i + 1] === '$') {
      const close = findClosingDoubleDollar(segment, i + 2)
      if (close >= 0) {
        const body = segment.slice(i + 2, close).trim()
        if (body.length > 0) {
          const lineStart = out.length === 0 || out.endsWith('\n') || /^\n?[ \t]*$/.test(out.slice(out.lastIndexOf('\n') + 1))
          const after = segment[close + 2]
          const lineEnd = after === undefined || after === '\n' || /^[ \t]*(?:\n|$)/.test(segment.slice(close + 2))
          if (body.includes('\n') || (lineStart && lineEnd)) {
            const needLeadingNl = out.length > 0 && !out.endsWith('\n')
            const needTrailingNl = after !== undefined && after !== '\n'
            out += (needLeadingNl ? '\n' : '') + '$$\n' + body + '\n$$' + (needTrailingNl ? '\n' : '')
          } else {
            out += '$$' + body + '$$'
          }
          i = close + 2
          continue
        }
      }
      out += '$$'
      i += 2
      continue
    }

    // Single `$ ... $`: guard currency pairs like `$100 to $200` and standalone prices like `$149.70`
    if (ch === '$') {
      const nextCh = segment[i + 1] || ''
      if (!nextCh || /\s/.test(nextCh)) {
        out += '$'
        i += 1
        continue
      }
      const close = findClosingSingleDollar(segment, i + 1)
      if (close > i + 1) {
        const inner = segment.slice(i + 1, close)
        const afterClose = segment[close + 1] || ''
        if (isLikelyCurrencyOrProse(inner, afterClose)) {
          // Escape opening `$` so remark-math treats it as a literal dollar sign (currency)
          out += '\\$'
          i += 1
          continue
        }
        // 单行行内公式内不会存在行尾 LaTeX 注释，自动转义裸 `%` 防止 `$5%$` / `$\sigma = 25%$` 截断公式
        const safeInner = inner.replace(/(^|[^\\])((?:\\\\)*)%/g, '$1$2\\%')
        out += '$' + safeInner + '$'
        i = close + 1
        continue
      }
      // Escape standalone currency tokens (e.g. `$200`, `$149.70`) so remark-math cannot pair them with `$` inside inline code later on the line
      if (/^\$\d[\d,]*(?:\.\d+)?(?=\s|[,，。.;；:：)）\]】!！?？、]|$)/.test(segment.slice(i))) {
        out += '\\$'
        i += 1
        continue
      }
      out += '$'
      i += 1
      continue
    }

    out += ch
    i += 1
  }

  return out
}

function findClosingLatexDelimiter(src: string, start: number, closeChar: ')' | ']'): number {
  let i = start
  while (i < src.length - 1) {
    if (src[i] === '\\') {
      if (src[i + 1] === '\\') {
        i += 2
        continue
      }
      if (src[i + 1] === closeChar) return i
      i += 2
      continue
    }
    i += 1
  }
  return -1
}

function findClosingDoubleDollar(src: string, start: number): number {
  let i = start
  while (i < src.length - 1) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    if (src[i] === '$' && src[i + 1] === '$') return i
    i += 1
  }
  return -1
}

function findClosingSingleDollar(src: string, start: number): number {
  let i = start
  while (i < src.length) {
    const c = src[i]
    if (c === '\n') return -1
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === '$') {
      if (src[i + 1] === '$') return -1
      return i
    }
    i += 1
  }
  return -1
}

/**
 * 跳过代码块与行内代码，对正文部分规范化 LaTeX 数学分隔符。
 */
export function preprocessMathMarkdown(markdown: string): string {
  if (!markdown || (!markdown.includes('$') && !markdown.includes('\\(') && !markdown.includes('\\['))) {
    return markdown
  }

  const lines = markdown.split('\n')
  const outLines: string[] = []
  let fenceChar = ''
  let fenceLen = 0
  let textBuf: string[] = []

  const flushText = () => {
    if (!textBuf.length) return
    const chunk = textBuf.join('\n')
    textBuf = []
    outLines.push(processInlineCodeSafe(chunk))
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    if (!fenceChar) {
      const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
      if (m) {
        flushText()
        fenceChar = m[1][0]
        fenceLen = m[1].length
        outLines.push(line)
        continue
      }
      textBuf.push(line)
    } else {
      outLines.push(line)
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`)
      if (closeRe.test(line)) {
        fenceChar = ''
        fenceLen = 0
      }
    }
  }
  flushText()
  return outLines.join('\n')
}

function processInlineCodeSafe(chunk: string): string {
  if (!chunk.includes('`')) return normalizeTextSegment(chunk)
  let out = ''
  let i = 0
  let textStart = 0
  const n = chunk.length

  while (i < n) {
    if (chunk[i] === '\\' && chunk[i + 1] === '`') {
      i += 2
      continue
    }
    if (chunk[i] === '`') {
      let tickEnd = i
      while (tickEnd < n && chunk[tickEnd] === '`') tickEnd++
      const tickCount = tickEnd - i
      const closeIdx = findClosingTicks(chunk, tickEnd, tickCount)
      if (closeIdx >= 0) {
        if (i > textStart) out += normalizeTextSegment(chunk.slice(textStart, i))
        out += chunk.slice(i, closeIdx + tickCount)
        i = closeIdx + tickCount
        textStart = i
        continue
      }
      i = tickEnd
      continue
    }
    i += 1
  }
  if (textStart < n) out += normalizeTextSegment(chunk.slice(textStart))
  return out
}

function findClosingTicks(src: string, start: number, count: number): number {
  let i = start
  const n = src.length
  while (i < n) {
    if (src[i] === '`') {
      let end = i
      while (end < n && src[end] === '`') end++
      if (end - i === count) return i
      i = end
      continue
    }
    i += 1
  }
  return -1
}
