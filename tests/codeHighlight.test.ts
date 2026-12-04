import { describe, expect, it } from 'vitest'
import {
  extractMarkdownHeadings,
  headingSlug,
  highlightCode,
  highlightCodeLines,
  isMarkdownPath,
  languageIdForPath,
  languageLabelForPath,
  resolveRelativePreviewPath,
} from '../src/renderer/utils/codeHighlight'

describe('轻量词法代码语法高亮', () => {
  it('对 TS / Python / JSON / Diff 产出结构化 Token 且 100% 还原原文', () => {
    const samples: Array<[string, string, string]> = [
      ['ts', 'export const answer = 42 // comment\nconst s = "<script>"', 'keyword'],
      ['py', 'def hello(name):\n    # note\n    return "hi"', 'keyword'],
      ['json', '{"enabled": true, "count": 3}', 'key'],
      ['diff', '@@ -1,2 +1,2 @@\n-old line\n+new line\n context', 'diff-add'],
      ['md', '# Title\n- item with **bold** and `code`\n> quote', 'keyword'],
      ['toml', '[package]\nname = "demo"\nport = 8080', 'key'],
      ['css', '@media screen { .box { color: #fff; padding: 8px; } }', 'keyword'],
    ]
    for (const [lang, code, expectedKind] of samples) {
      const tokens = highlightCode(code, lang)
      expect(tokens.map(t => t.text).join('')).toBe(code)
      expect(tokens.some(t => t.kind === expectedKind)).toBe(true)
    }
  })

  it('未知语言、超过 24 KiB 或超过 600 行时自动降级为纯文本', () => {
    expect(highlightCode('plain text', 'unknown-lang')).toEqual([{ kind: 'plain', text: 'plain text' }])
    const huge = 'const x = 1;\n'.repeat(2500)
    expect(highlightCode(huge, 'ts')).toEqual([{ kind: 'plain', text: huge }])
    const manyLines = 'a\n'.repeat(650)
    expect(highlightCode(manyLines, 'ts')).toEqual([{ kind: 'plain', text: manyLines }])
  })

  it('highlightCodeLines 将跨行注释与多行字符串精准拆分到每一行且支持大文件只读编辑器', () => {
    const src = '/* line 1\n * line 2\n */\nexport const ok = true\n'
    const rows = highlightCodeLines(src, 'ts')
    expect(rows.length).toBe(5)
    expect(rows[0]).toEqual([{ kind: 'comment', text: '/* line 1' }])
    expect(rows[1]).toEqual([{ kind: 'comment', text: ' * line 2' }])
    expect(rows[2]).toEqual([{ kind: 'comment', text: ' */' }])
    expect(rows[3].some(t => t.kind === 'keyword' && t.text === 'export')).toBe(true)
    expect(rows[4]).toEqual([])
    // 超过聊天默认 600 行但在编辑器 5000 行阈值内的文件依然高亮
    const editorSized = 'export const n = 1\n'.repeat(800)
    const bigRows = highlightCodeLines(editorSized, 'ts')
    expect(bigRows.length).toBe(801)
    expect(bigRows[0].some(t => t.kind === 'keyword')).toBe(true)
  })

  it('文件语言识别、Markdown 判定、目录提取与相对链接安全解析', () => {
    expect(isMarkdownPath('/workspace/docs/README.md')).toBe(true)
    expect(isMarkdownPath('notes.mdx')).toBe(true)
    expect(isMarkdownPath('src/app.tsx')).toBe(false)
    expect(languageIdForPath('/workspace/Dockerfile')).toBe('dockerfile')
    expect(languageLabelForPath('/workspace/Dockerfile')).toBe('Dockerfile')
    expect(languageLabelForPath('src/app.tsx')).toBe('TSX')
    expect(languageLabelForPath('.env.production')).toBe('Env')

    const md = [
      '# 概览',
      '```python',
      '# 代码块里的注释不应进入目录',
      '```',
      '## 快速开始',
      '### 快速开始',
      '## [配置说明](config.md)',
    ].join('\n')
    const headings = extractMarkdownHeadings(md)
    expect(headings).toEqual([
      { level: 1, text: '概览', id: headingSlug('概览') },
      { level: 2, text: '快速开始', id: headingSlug('快速开始') },
      { level: 3, text: '快速开始', id: `${headingSlug('快速开始')}-1` },
      { level: 2, text: '配置说明', id: headingSlug('配置说明') },
    ])

    expect(resolveRelativePreviewPath('docs/guide/intro.md', './setup.md')).toEqual({ path: 'docs/guide/setup.md', line: undefined })
    expect(resolveRelativePreviewPath('docs/guide/intro.md', '../src/app.ts:42#top')).toEqual({ path: 'docs/src/app.ts', line: 42 })
    expect(resolveRelativePreviewPath('docs/intro.md', '../../etc/passwd')).toBeUndefined()
    expect(resolveRelativePreviewPath('docs/intro.md', '/etc/passwd')).toBeUndefined()
    expect(resolveRelativePreviewPath('docs/intro.md', 'javascript:alert(1)')).toBeUndefined()
  })
})
