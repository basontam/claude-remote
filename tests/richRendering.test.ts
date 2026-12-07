import { describe, expect, it } from 'vitest'
import { buildSplitRows, computeInlineDiff, parseDiff } from '../src/renderer/utils/diffRender'
import { ansiSegmentClassName, hasAnsiCodes, isPlainAnsiStyle, parseAnsiSegments, stripAnsi } from '../src/renderer/utils/ansiRender'
import { parseCalloutHeader } from '../src/renderer/utils/markdownCallouts'
import { splitDisclosureBlocks } from '../src/renderer/utils/markdownDisclosure'
import { parseDelimitedTable, tryParseStructuredJson } from '../src/renderer/utils/csvRender'
import { readLocalImageUrl } from '../src/renderer/components/InlineChatImage'

describe('diffRender', () => {
  it('parses unified diff hunks with old/new line numbers and inline word diffs', () => {
    const patch = [
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,3 +10,3 @@ export function run() {',
      ' const keep = 1',
      '-const label = "oldValue"',
      '+const label = "newValue"',
      ' return label',
    ].join('\n')

    const parsed = parseDiff(patch)
    expect(parsed.added).toBe(1)
    expect(parsed.removed).toBe(1)
    expect(parsed.hasLineNumbers).toBe(true)

    const delRow = parsed.rows.find(r => r.kind === 'del')!
    const addRow = parsed.rows.find(r => r.kind === 'add')!
    expect(delRow.oldLine).toBe(11)
    expect(addRow.newLine).toBe(11)
    expect(delRow.segments?.some(s => s.changed && s.text.includes('oldValue'))).toBe(true)
    expect(addRow.segments?.some(s => s.changed && s.text.includes('newValue'))).toBe(true)

    const split = buildSplitRows(parsed.rows)
    const pair = split.find(s => s.kind === 'pair' && s.left?.kind === 'del' && s.right?.kind === 'add')
    expect(pair?.left?.oldLine).toBe(11)
    expect(pair?.right?.newLine).toBe(11)
  })

  it('auto-numbers raw +/- patches without explicit @@ headers', () => {
    const parsed = parseDiff('-alpha\n+beta\n+gamma')
    expect(parsed.added).toBe(2)
    expect(parsed.removed).toBe(1)
    expect(parsed.rows[0].oldLine).toBe(1)
    expect(parsed.rows[1].newLine).toBe(1)
    expect(parsed.rows[2].newLine).toBe(2)
  })

  it('computes inline diff cleanly for equal and different strings', () => {
    const same = computeInlineDiff('hello', 'hello')
    expect(same.oldSegments).toEqual([{ text: 'hello', changed: false }])
    const diff = computeInlineDiff('timeout: 3000', 'timeout: 5000')
    expect(diff.oldSegments.find(s => s.changed)?.text).toBe('3000')
    expect(diff.newSegments.find(s => s.changed)?.text).toBe('5000')
  })
})

describe('ansiRender', () => {
  it('parses 16-color, bold, 256-color and 24-bit RGB SGR codes while stripping non-SGR escapes', () => {
    const input = '\x1b[1;32mPASS\x1b[0m \x1b[38;5;208mwarn\x1b[39m \x1b[38;2;16;185;129mrgb\x1b[0m\x1b[?25h'
    expect(hasAnsiCodes(input)).toBe(true)
    expect(stripAnsi(input)).toBe('PASS warn rgb')

    const segs = parseAnsiSegments(input)
    expect(segs[0].text).toBe('PASS')
    expect(segs[0].style.bold).toBe(true)
    expect(segs[0].style.fgPalette).toBe(2)
    expect(ansiSegmentClassName(segs[0].style)).toContain('ansi-bold')
    expect(ansiSegmentClassName(segs[0].style)).toContain('ansi-fg-2')

    const warnSeg = segs.find(s => s.text === 'warn')!
    expect(warnSeg.style.fgHex).toBe('#ff8700')

    const rgbSeg = segs.find(s => s.text === 'rgb')!
    expect(rgbSeg.style.fgHex).toBe('#10b981')
    expect(isPlainAnsiStyle({})).toBe(true)
  })
})

describe('markdownCallouts', () => {
  it('parses all five GitHub Alert types and custom titles', () => {
    expect(parseCalloutHeader('[!NOTE]\nDetails here')).toEqual({
      kind: 'note',
      title: '说明',
      rest: 'Details here',
    })
    expect(parseCalloutHeader('[!warning] 注意事项\n请先确认')).toEqual({
      kind: 'warning',
      title: '注意事项',
      rest: '请先确认',
    })
    expect(parseCalloutHeader('[!CAUTION]\nIrreversible')).toEqual({
      kind: 'caution',
      title: '警示',
      rest: 'Irreversible',
    })
    expect(parseCalloutHeader('普通引用文本')).toBeNull()
  })
})

describe('markdownDisclosure', () => {
  it('extracts safe <details><summary> blocks outside code fences and strips HTML in summary', () => {
    const md = [
      'Intro text',
      '',
      '<details open>',
      '<summary><b>Click</b> to inspect</summary>',
      '',
      '- item 1',
      '- item 2',
      '</details>',
      '',
      '```html',
      '<details><summary>Inside fence</summary></details>',
      '```',
    ].join('\n')

    const segs = splitDisclosureBlocks(md)
    expect(segs.length).toBe(3)
    expect(segs[0]).toEqual({ type: 'markdown', content: 'Intro text\n' })
    expect(segs[1]).toEqual({
      type: 'details',
      summary: 'Click to inspect',
      body: '- item 1\n- item 2',
      defaultOpen: true,
    })
    expect(segs[2].type).toBe('markdown')
    expect(segs[2].type === 'markdown' && segs[2].content).toContain('<details><summary>Inside fence</summary></details>')
  })

  it('keeps unclosed <details> safely as plain markdown', () => {
    const segs = splitDisclosureBlocks('<details>\n<summary>Streaming</summary>\npartial...')
    expect(segs).toHaveLength(1)
    expect(segs[0].type).toBe('markdown')
  })
})

describe('csvRender & JSON structure detection', () => {
  it('parses quoted CSV and TSV tables cleanly', () => {
    const csv = 'name,note,score\n"Alice, A.","says ""hi""",98\nBob,ok,87\n'
    const parsed = parseDelimitedTable(csv, ',')!
    expect(parsed.headers).toEqual(['name', 'note', 'score'])
    expect(parsed.rows).toEqual([
      ['Alice, A.', 'says "hi"', '98'],
      ['Bob', 'ok', '87'],
    ])
    expect(parsed.columnCount).toBe(3)

    const tsv = parseDelimitedTable('k\tv\na\t1\nb\t2', '\t')!
    expect(tsv.rows).toHaveLength(2)
    expect(parseDelimitedTable('only-one-column\nrow2', ',')).toBeNull()
  })

  it('detects structured JSON objects and arrays while rejecting primitives', () => {
    expect(tryParseStructuredJson('{"a":1,"b":[2,3]}')?.summary).toBe('对象 · 2 键')
    expect(tryParseStructuredJson('[1,2,3]')?.summary).toBe('数组 · 3 项')
    expect(tryParseStructuredJson('"just string"')).toBeNull()
    expect(tryParseStructuredJson('{broken')).toBeNull()
  })
})

describe('InlineChatImage readLocalImageUrl (Windows Electron IPC compatibility)', () => {
  it('accepts Uint8Array and ArrayBuffer from fs.readFileBuffer with Windows paths', async () => {
    const prevWindow = (globalThis as any).window
    const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    try {
      ;(globalThis as any).window = {
        ttmux: { fs: { readFileBuffer: async () => sample } },
      }
      const fromUint8 = await readLocalImageUrl('C:\\Users\\demo\\shot.png')
      expect(fromUint8).toEqual({ url: 'data:image/png;base64,iVBORw==', revoke: false })

      ;(globalThis as any).window = {
        ttmux: { fs: { readFileBuffer: async () => sample.buffer.slice(0) } },
      }
      const fromArrayBuffer = await readLocalImageUrl('D:\\assets\\photo.webp')
      expect(fromArrayBuffer).toEqual({ url: 'data:image/webp;base64,iVBORw==', revoke: false })
    } finally {
      ;(globalThis as any).window = prevWindow
    }
  })
})
