export interface ReleaseNoteSection {
  heading?: string
  items: string[]
}

const SKIP_SECTION_HEADING = /^(?:下载|安装包|校验|校验码|SHA-?256|SHA-?512|Assets?|Checksums?|Installation|Full Changelog)/i

function cleanInlineMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\((?:https?:\/\/[^)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 将 GitHub Release Markdown 整理为适合弹窗展示的「主要更新内容」分组列表：
 * - 跳过纯版本大标题、下载表格与 SHA 校验段落；
 * - 保留各模块小标题与要点列表，确保弹窗信息紧凑可读。
 */
export function parseReleaseNoteSections(markdown?: string): ReleaseNoteSection[] {
  if (!markdown || !markdown.trim()) return []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const sections: ReleaseNoteSection[] = []
  let current: ReleaseNoteSection = { items: [] }
  let skipping = false
  let inCodeFence = false

  const flush = () => {
    if (current.items.length > 0) sections.push(current)
    current = { items: [] }
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence || !trimmed) continue
    if (/^---+$/.test(trimmed) || /^\|.*\|$/.test(trimmed)) continue

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      const title = cleanInlineMarkdown(headingMatch[2])
      if (level === 1 && /^Claude Remote\b/i.test(title)) {
        skipping = false
        continue
      }
      if (SKIP_SECTION_HEADING.test(title)) {
        flush()
        skipping = true
        continue
      }
      skipping = false
      flush()
      current = { heading: title, items: [] }
      continue
    }

    if (skipping) continue

    const bulletMatch = /^(?:[-*+•]|\d+[.)])\s+(.+)$/.exec(trimmed)
    if (bulletMatch) {
      const text = cleanInlineMarkdown(bulletMatch[1])
      if (text) current.items.push(text)
      continue
    }

    const plain = cleanInlineMarkdown(trimmed)
    if (plain && !/^Full Changelog:/i.test(plain)) {
      current.items.push(plain)
    }
  }
  flush()
  return sections
}

export function formatReleaseDate(iso?: string): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  return new Date(ts).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

/** Older feeds may contain the full release body instead of curated Mac notes. */
export function releaseHighlights(markdown?: string): string[] {
  const highlights = new Set<string>()
  for (const section of parseReleaseNoteSections(markdown)) {
    for (const item of section.items) {
      if (/^(?:https?:\/\/|Full Changelog\b)/i.test(item)) continue
      const sentence = item.match(/^.*?[。！？](?:[”」])?|^.*?[.!?](?=\s|$)/u)?.[0] ?? item
      const chars = Array.from(sentence)
      highlights.add(chars.length > 88 ? chars.slice(0, 87).join('').trimEnd() + '…' : sentence)
      if (highlights.size === 3) return [...highlights]
    }
  }
  return [...highlights]
}
