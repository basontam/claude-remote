import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import ChatMarkdown from '../src/renderer/components/ChatMarkdown'
import { parseBoxDiagram } from '../src/renderer/utils/boxDiagram'

const diagram = [
  '┌─────────────────────────┐',
  '│ ① 公式  │',
  '│   X_i = X × (A_i/A + B_i/B)    │',
  '├────────────┬────────────┤',
  '│ ② 中文栏    │ ③ English      │',
  '│ • 这是换     │ • First point │',
  '│   行文本       │    │',
  '├────────────┴────────────┤',
  '│ ④ 比较 │',
  '│ 项目 │ 甲 │ 乙 │',
  '│ 单位 │ 2 │ 12 │',
  '│ 说明 │  │ 中文 │',
  '└─────────────────────────┘',
].join('\n')

function render(value: string) {
  return renderToStaticMarkup(React.createElement(ChatMarkdown, {
    value, ctx: { cwd: '', root: '', open: () => {} },
  }))
}

describe('character box diagrams in chat', () => {
  it('reads column boundaries independently of glyph widths and preserves empty cells', () => {
    const bands = parseBoxDiagram(diagram.replaceAll('\n', '\r\n'))
    expect(bands?.map(band => band.kind)).toEqual(['columns', 'columns', 'columns', 'table'])
    expect(bands?.at(-1)).toEqual({
      kind: 'table', rows: [['项目', '甲', '乙'], ['单位', '2', '12'], ['说明', '', '中文']],
    })
  })

  it.each(['', 'text', 'plaintext'])('renders a fenced %s diagram with original source controls', lang => {
    const html = render('```' + lang + '\n' + diagram + '\n```')
    expect(html).toContain('复制原文')
    expect(html).toContain('这是换行文本')
    expect(html).toContain('<sub>i</sub>')
    expect(html.match(/class="box-fraction"/g)).toHaveLength(2)
    expect(html).toContain('<td>中文</td>')
    expect(html).not.toContain('┌')
  })

  it('renders a standalone diagram between paragraphs and keeps HTML inert', () => {
    const html = render('开头\n\n' + diagram.replace('中文栏', '<img src=x>') + '\n\n结尾')
    expect(html).toContain('开头')
    expect(html).toContain('结尾')
    expect(html).toContain('&lt;img src=x&gt;')
    expect(html).not.toContain('<img ')
  })

  it('preserves normal table rows even on narrow screens', () => {
    const grid = '┌──┬──┐\n│甲│乙│\n├──┼──┤\n│蓝│绿│\n└──┴──┘'
    expect(parseBoxDiagram(grid)).toEqual([{ kind: 'table', rows: [['甲', '乙'], ['蓝', '绿']] }])
  })

  it('does not reinterpret unfinished output, code, unrelated text or flowcharts', () => {
    expect(parseBoxDiagram(diagram.slice(0, -1))).toBeNull()
    expect(parseBoxDiagram(diagram.replace('│ 单位 │', '│ 单位 '))).toBeNull()
    expect(parseBoxDiagram('┌──┐\n│A│\n└──┘\n ↓\n┌──┐\n│B│\n└──┘')).toBeNull()
    expect(parseBoxDiagram(diagram + '\n其他说明')).toBeNull()
    expect(render('```python\n' + diagram + '\n```')).not.toContain('chat-box')
    expect(render('| A | B |\n|---|---|\n| 1 | 2 |')).toContain('chat-table')
  })
})
