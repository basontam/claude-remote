import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import ChatMarkdown from '../src/renderer/components/ChatMarkdown'

describe('会话表格对齐', () => {
  it('表头与数据单元格共用 GFM 列对齐，不再错列', () => {
    const md = '| 时点 | 误差 A | 误差 B |\n| :-- | --: | :-: |\n| 一季度 | -15.3% | -27.4% |'
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { value: md, ctx: { root: '', cwd: '', open: () => {} } }))
    expect(html.match(/<th style="text-align:right"/g)?.length).toBe(1)
    expect(html.match(/<td style="text-align:right"/g)?.length).toBe(1)
    expect(html.match(/text-align:center/g)?.length).toBe(2)
    expect(html.match(/text-align:left/g)?.length).toBe(2)
  })
})
