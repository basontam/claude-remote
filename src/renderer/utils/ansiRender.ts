// ANSI SGR 转义序列解析器：支持 16 色 / 高亮色 / 256 色 / 24 位 RGB、粗体、弱化、斜体、下划线、删除线

export interface AnsiStyle {
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  fgPalette?: number // 0-15（使用 CSS 主题变量自适应明暗背景）
  bgPalette?: number // 0-15
  fgHex?: string     // 256 色扩展或 24 位 RGB
  bgHex?: string
}

export interface AnsiSegment {
  text: string
  style: AnsiStyle
}

// 匹配所有常见 ANSI 转义序列：CSI（含 SGR）、OSC（含超链接/标题）以及单个 ESC 控制码
const ANSI_TOKEN_RE = /\x1b(?:\[([0-9;?]*)([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

export function hasAnsiCodes(input: string): boolean {
  return input.includes('\x1b')
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_TOKEN_RE, '')
}

function color256ToHex(index: number): string | null {
  if (index < 16 || index > 255) return null
  if (index <= 231) {
    const n = index - 16
    const b = n % 6
    const g = Math.floor(n / 6) % 6
    const r = Math.floor(n / 36)
    const levels = [0, 95, 135, 175, 215, 255]
    return `#${levels[r].toString(16).padStart(2, '0')}${levels[g].toString(16).padStart(2, '0')}${levels[b].toString(16).padStart(2, '0')}`
  }
  const gray = 8 + (index - 232) * 10
  const h = gray.toString(16).padStart(2, '0')
  return `#${h}${h}${h}`
}

function clampByte(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.min(255, Math.round(n))) : 0
}

function sameStyle(a: AnsiStyle, b: AnsiStyle): boolean {
  return (
    !!a.bold === !!b.bold &&
    !!a.dim === !!b.dim &&
    !!a.italic === !!b.italic &&
    !!a.underline === !!b.underline &&
    !!a.strike === !!b.strike &&
    a.fgPalette === b.fgPalette &&
    a.bgPalette === b.bgPalette &&
    a.fgHex === b.fgHex &&
    a.bgHex === b.bgHex
  )
}

function applySgr(state: AnsiStyle, paramText: string): AnsiStyle {
  const next: AnsiStyle = { ...state }
  const rawCodes = paramText === '' ? [0] : paramText.split(';').map(s => (s === '' ? 0 : parseInt(s, 10)))

  for (let i = 0; i < rawCodes.length; i++) {
    const code = rawCodes[i]
    if (!Number.isFinite(code) || code === 0) {
      return {}
    }
    if (code === 1) {
      next.bold = true
    } else if (code === 2) {
      next.dim = true
    } else if (code === 3) {
      next.italic = true
    } else if (code === 4) {
      next.underline = true
    } else if (code === 9) {
      next.strike = true
    } else if (code === 22) {
      delete next.bold
      delete next.dim
    } else if (code === 23) {
      delete next.italic
    } else if (code === 24) {
      delete next.underline
    } else if (code === 29) {
      delete next.strike
    } else if (code >= 30 && code <= 37) {
      next.fgPalette = code - 30
      delete next.fgHex
    } else if (code === 39) {
      delete next.fgPalette
      delete next.fgHex
    } else if (code >= 40 && code <= 47) {
      next.bgPalette = code - 40
      delete next.bgHex
    } else if (code === 49) {
      delete next.bgPalette
      delete next.bgHex
    } else if (code >= 90 && code <= 97) {
      next.fgPalette = code - 90 + 8
      delete next.fgHex
    } else if (code >= 100 && code <= 107) {
      next.bgPalette = code - 100 + 8
      delete next.bgHex
    } else if (code === 38 || code === 48) {
      const isFg = code === 38
      const mode = rawCodes[i + 1]
      if (mode === 5 && i + 2 < rawCodes.length) {
        const idx = rawCodes[i + 2]
        i += 2
        if (idx >= 0 && idx < 16) {
          if (isFg) {
            next.fgPalette = idx
            delete next.fgHex
          } else {
            next.bgPalette = idx
            delete next.bgHex
          }
        } else {
          const hex = color256ToHex(idx)
          if (hex) {
            if (isFg) {
              next.fgHex = hex
              delete next.fgPalette
            } else {
              next.bgHex = hex
              delete next.bgPalette
            }
          }
        }
      } else if (mode === 2 && i + 4 < rawCodes.length) {
        const r = clampByte(rawCodes[i + 2])
        const g = clampByte(rawCodes[i + 3])
        const b = clampByte(rawCodes[i + 4])
        i += 4
        const hex = `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
        if (isFg) {
          next.fgHex = hex
          delete next.fgPalette
        } else {
          next.bgHex = hex
          delete next.bgPalette
        }
      }
    }
  }
  return next
}

export function isPlainAnsiStyle(style: AnsiStyle): boolean {
  return (
    !style.bold &&
    !style.dim &&
    !style.italic &&
    !style.underline &&
    !style.strike &&
    style.fgPalette === undefined &&
    style.bgPalette === undefined &&
    !style.fgHex &&
    !style.bgHex
  )
}

export function parseAnsiSegments(input: string): AnsiSegment[] {
  if (!input) return []
  const normalized = input.replace(/\r\n/g, '\n')
  const segments: AnsiSegment[] = []
  let style: AnsiStyle = {}
  let cursor = 0

  const push = (text: string) => {
    if (!text) return
    const prev = segments[segments.length - 1]
    if (prev && sameStyle(prev.style, style)) {
      prev.text += text
    } else {
      segments.push({ text, style: { ...style } })
    }
  }

  ANSI_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ANSI_TOKEN_RE.exec(normalized)) !== null) {
    if (match.index > cursor) {
      push(normalized.slice(cursor, match.index))
    }
    const params = match[1]
    const cmd = match[2]
    if (cmd === 'm' && params !== undefined && !params.includes('?')) {
      style = applySgr(style, params)
    }
    cursor = match.index + match[0].length
  }

  if (cursor < normalized.length) {
    push(normalized.slice(cursor))
  }
  return segments
}

export function ansiSegmentClassName(style: AnsiStyle): string {
  const cls: string[] = []
  if (style.bold) cls.push('ansi-bold')
  if (style.dim) cls.push('ansi-dim')
  if (style.italic) cls.push('ansi-italic')
  if (style.underline) cls.push('ansi-underline')
  if (style.strike) cls.push('ansi-strike')
  if (style.fgPalette !== undefined) cls.push(`ansi-fg-${style.fgPalette}`)
  if (style.bgPalette !== undefined) cls.push(`ansi-bg-${style.bgPalette}`)
  return cls.join(' ')
}
