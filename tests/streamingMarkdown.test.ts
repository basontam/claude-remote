import { describe, expect, it } from 'vitest'
import { closeStreamingMarkdown } from '../src/renderer/utils/streamingMarkdown'
import { detectCompletionQuery } from '../src/renderer/components/ComposerCompletion'

describe('流式 Markdown 围栏补全', () => {
  it('自动闭合未完成的代码块围栏，已闭合的保持原样', () => {
    const partial = '说明如下：\n```ts\nconst x = 1'
    expect(closeStreamingMarkdown(partial)).toBe('说明如下：\n```ts\nconst x = 1\n```')

    const closed = '```ts\nconst x = 1\n```'
    expect(closeStreamingMarkdown(closed)).toBe(closed)

    const tilde = '~~~~py\ndef foo():\n    pass\n'
    expect(closeStreamingMarkdown(tilde)).toBe('~~~~py\ndef foo():\n    pass\n~~~~')

    const crlfClosed = '```ts\r\nconst x = 1\r\n```'
    expect(closeStreamingMarkdown(crlfClosed)).toBe(crlfClosed)
  })

  it('补全尾行未闭合的行内反引号，不误判反引号内嵌的普通行', () => {
    expect(closeStreamingMarkdown('正在查看 `src/main/index.ts')).toBe('正在查看 `src/main/index.ts`')
    expect(closeStreamingMarkdown('已完成 `src/main/index.ts` 检查')).toBe('已完成 `src/main/index.ts` 检查')
    expect(closeStreamingMarkdown('行内 ```code``` 已闭合')).toBe('行内 ```code``` 已闭合')
  })
})

describe('斜杠命令与 @ 技能/文件补全检测', () => {
  it('识别首行斜杠命令与尾部的 @ 技能/远端文件查询', () => {
    expect(detectCompletionQuery('/')).toEqual({ mode: 'slash', query: '', start: 0 })
    expect(detectCompletionQuery('/bt')).toEqual({ mode: 'slash', query: 'bt', start: 0 })
    expect(detectCompletionQuery('/btw 这个问题是什么')).toBeNull()
    expect(detectCompletionQuery('请查看 @src/main/index.ts')).toEqual({
      mode: 'at',
      query: 'src/main/index.ts',
      start: 4,
    })
    expect(detectCompletionQuery('普通输入文本')).toBeNull()
  })
})
