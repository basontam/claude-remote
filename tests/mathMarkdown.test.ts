import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import ChatMarkdown,{linkedText} from '../src/renderer/components/ChatMarkdown'
import { preprocessMathMarkdown } from '../src/renderer/utils/mathMarkdown'
import { parseUserAttachments } from '../src/renderer/utils/userAttachments'

describe('LaTeX 数学公式预处理与 Mac 端 KaTeX 渲染', () => {
  it('将行内 \\(...\\) 与块级 \\[...\\] 规范化为 remark-math 语法并保护代码与货币金额', () => {
    const src = [
      '取的是 \\(x = 10^{8.6}\\)，旁白写的是 \\(10^9\\) 时约 500 倍。',
      '\\[',
      '\\zeta(s) = \\sum_{n=1}^{\\infty} \\frac{1}{n^s}',
      '\\]',
      '成本从 $100 涨到 $200（当前 $149.70），环境变量 `$HOME` 与 `\\(not_math\\)` 保持原样。',
      '```tex',
      '\\[E = mc^2\\]',
      '```',
    ].join('\n')

    const out = preprocessMathMarkdown(src)
    expect(out).toContain('$x = 10^{8.6}$')
    expect(out).toContain('$10^9$')
    expect(out).toContain('$$\n\\zeta(s) = \\sum_{n=1}^{\\infty} \\frac{1}{n^s}\n$$')
    expect(out).toContain('\\$100 涨到 \\$200（当前 \\$149.70）')
    expect(out).toContain('`$HOME`')
    expect(out).toContain('`\\(not_math\\)`')
    expect(out).toContain('```tex\n\\[E = mc^2\\]\n```')
  })

  it('在 ChatMarkdown 中通过 KaTeX 渲染行内与块级公式，且不误渲染货币和代码', () => {
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        value: '临界线 $\\operatorname{Re}(s) = \\frac{1}{2}$ 与 \\(10^9\\)：\n\n$$\\xi(s) = \\frac{1}{2}s(s-1)\\pi^{-s/2}\\Gamma\\left(\\frac{s}{2}\\right)\\zeta(s)$$\n\n花费 $100 到 $200，代码 `$a+b$`。',
        ctx: { cwd: '/workspace/claude/demo', root: '/workspace/claude/demo', open: () => {} },
      }),
    )
    expect(html).toContain('class="katex"')
    expect(html).toContain('class="katex-display"')
    expect(html).toContain('$100')
    expect(html).toContain('$200')
    expect(html).toContain('<code>$a+b$</code>')
  })

  it('正确渲染纯数字行内公式（如 $0.27$、$0.45$、$12$），同时继续保护紧凑货币区间', () => {
    const src = '风险因子从 $0.27$ 到 $0.45$，持续 $12$ 个月；预算区间 $100-$200 或 $100/$200，单价 $149.70。'
    const out = preprocessMathMarkdown(src)
    expect(out).toContain('$0.27$')
    expect(out).toContain('$0.45$')
    expect(out).toContain('$12$')
    expect(out).toContain('\\$100-\\$200')
    expect(out).toContain('\\$100/\\$200')
    expect(out).toContain('\\$149.70')

    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        value: src,
        ctx: { cwd: '/workspace/claude/demo', root: '/workspace/claude/demo', open: () => {} },
      }),
    )
    expect(html).toContain('class="katex"')
    expect(html).not.toContain('$0.27$')
    expect(html).not.toContain('$0.45$')
    expect(html).toContain('$100-$200')
    expect(html).toContain('$149.70')
  })

  it('表格中的百分比、千分位数值和带未转义 % 的行内公式（如 $5\\%$、$5%$、$1{,}120$、$-5{,}396$、$\\sigma = 25%$）均正常渲染', () => {
    const md = '| 指标 | 阈值 | 区间 |\n|---|---|---|\n| 方案A | $0$ / $5\\%$ / $0.75%$ | $1{,}120$ 至 $-5{,}396$（$\\sigma = 25%$） |'
    const out = preprocessMathMarkdown(md)
    expect(out).toContain('$5\\%$')
    expect(out).toContain('$0.75\\%$')
    expect(out).toContain('$\\sigma = 25\\%$')
    expect(out).toContain('$1{,}120$')
    expect(out).toContain('$-5{,}396$')

    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        value: md,
        ctx: { cwd: '/workspace/claude/demo', root: '/workspace/claude/demo', open: () => {} },
      }),
    )
    expect(html).toContain('class="katex"')
    expect(html).not.toContain('$1{,}120$')
    expect(html).not.toContain('$-5{,}396$')
    expect(html).not.toContain('$5%$')
    expect(html).not.toContain('$0.75%$')
  })

  it('rehype-katex 渲染出的分数与上下标布局类名与 katex.min.css 完全一致（防止 0.16/0.19 错配导致公式重叠）', () => {
    const md = '波动方程 $\\nabla^2 \\mathbf{E} = \\mu_0 \\varepsilon_0 \\frac{\\partial^2 \\mathbf{E}}{\\partial t^2}$。'
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        value: md,
        ctx: { cwd: '/workspace/claude/demo', root: '/workspace/claude/demo', open: () => {} },
      }),
    )
    const css = readFileSync(resolve('node_modules/katex/dist/katex.min.css'), 'utf8')
    expect(html).toContain('class="sizing reset-size6 size3 mtight"')
    expect(html).toContain('class="base"')
    expect(html).toContain('class="strut"')
    expect(css).toContain('.katex .sizing.reset-size6.size3')
    expect(css).toContain('.katex .base')
    expect(css).toContain('.katex .strut')
    expect(css).toContain('.katex .mfrac .frac-line')
  })

  it('支持 mhchem 化学式 \\ce 与物理单位 \\pu 渲染且不报未知宏红字错误', () => {
    const md = '化学式示例（mhchem）：$\\ce{2H2 + O2 -> 2H2O}$，单位 $\\pu{123 kJ/mol}$。'
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        value: md,
        ctx: { cwd: '/workspace/claude/demo', root: '/workspace/claude/demo', open: () => {} },
      }),
    )
    expect(html).toContain('class="katex"')
    expect(html).not.toContain('#cc0000')
    expect(html).not.toContain('katex-error')
    const visibleHtml = html.replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, '')
    expect(visibleHtml).not.toContain('\\ce')
    expect(visibleHtml).not.toContain('\\pu')
    expect(visibleHtml).toContain('kJ')
    expect(visibleHtml).toContain('mol')
  })
})

describe('用户消息附件解析：图片按序号命名、文件保留原名', () => {
  it('区分图片与普通文件并按图片出现顺序编号为 图片1 / 图片2', () => {
    const msg = '请对比这两张截图和报告 "/workspace/claude/demo/.tmp/IMG_9012.jpg" "/workspace/claude/demo/.tmp/财务报告.pdf" "/workspace/claude/demo/.tmp/shot_2.png"'
    const parsed = parseUserAttachments(msg, '/workspace/claude/demo', '/workspace/claude/demo')
    expect(parsed.body).toBe('请对比这两张截图和报告')
    expect(parsed.files).toHaveLength(3)
    expect(parsed.files[0]).toMatchObject({ photo: true, photoIndex: 1, displayName: '图片1', name: 'IMG_9012.jpg' })
    expect(parsed.files[1]).toMatchObject({ photo: false, photoIndex: 0, displayName: '财务报告.pdf', name: '财务报告.pdf' })
    expect(parsed.files[2]).toMatchObject({ photo: true, photoIndex: 2, displayName: '图片2', name: 'shot_2.png' })
  })
})

describe('会话 Markdown 网页链接渲染与协议安全过滤', () => {
  it('用户消息内仅链接网址，不改变文件名和换行，也不要求打开外部窗口', () => {
    const text = '草稿 ./report.html\n网址：https://example.com/result。'
    const html = renderToStaticMarkup(createElement('div', null, linkedText(text)))
    expect(html).toContain('草稿 ./report.html\n网址：<a')
    expect(html).toContain('href="https://example.com/result"')
    expect(html).toContain('</a>。')
    expect(html).not.toContain('target="_blank"')
  })

  it('将 Markdown 链接、紧邻中文的裸网址和行内代码网址渲染为可点击网页链接，并屏蔽危险协议', () => {
    const md = [
      '请参考 [官方文档](https://docs.example.com/guide?tab=1) 或直接访问https://example.com/path_(v2)。',
      '接口地址：`https://api.example.com/v1/status`，危险链接 [点我](javascript:alert(1))。',
    ].join('\n\n')
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        value: md,
        ctx: { cwd: '/workspace/claude/demo', root: '/workspace/claude/demo', open: () => {} },
      }),
    )
    expect(html).toContain('class="chat-web-link"')
    expect(html).toContain('href="https://docs.example.com/guide?tab=1"')
    expect(html).toContain('href="https://example.com/path_(v2)"')
    expect(html).toContain('href="https://api.example.com/v1/status"')
    expect(html).not.toContain('javascript:')
  })
})
