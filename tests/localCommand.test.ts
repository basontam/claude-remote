import { describe, expect, it } from 'vitest'
import { formatCompactSummaryDivider, formatLocalCommandDivider, parseLocalCommandEvent, parseLocalCommandText } from '../src/renderer/utils/localCommand'
import type { ConversationEvent } from '../src/shared/conversation'

describe('本地斜杠命令 Codex 风格分割线解析', () => {
  it('解析 /effort 命令与输出并合并为单行中文状态提示', () => {
    const cmd = parseLocalCommandText(
      '<command-name>/effort</command-name>\n    <command-message>effort</command-message>\n    <command-args></command-args>',
    )
    const out = parseLocalCommandText(
      '<local-command-stdout>Set effort level to high (this session only): Comprehensive implementation with extensive testing and documentation</local-command-stdout>',
    )
    expect(cmd).toEqual({ kind: 'command', command: '/effort', args: '' })
    expect(out).toEqual({
      kind: 'stdout',
      output: 'Set effort level to high (this session only): Comprehensive implementation with extensive testing and documentation',
    })
    const divider = formatLocalCommandDivider(
      cmd?.kind === 'command' ? cmd : undefined,
      out?.kind === 'stdout' ? out : undefined,
    )
    expect(divider?.label).toBe('推理强度已切换为 高（仅此会话）')
    expect(divider?.detail).toBeUndefined()
    expect(divider?.rawTitle).toContain('Set effort level to high')
  })

  it('解析 /model 切换（含 ANSI 转义与模型别名）为简洁分割线', () => {
    const cmd = parseLocalCommandText('<command-name>/model</command-name><command-args>opus</command-args>')
    const out = parseLocalCommandText(
      '<local-command-stdout>Set model to \x1b[1mclaude-opus-4-6 (Opus 4.6)\x1b[22m for this session only</local-command-stdout>',
    )
    const divider = formatLocalCommandDivider(
      cmd?.kind === 'command' ? cmd : undefined,
      out?.kind === 'stdout' ? out : undefined,
    )
    expect(divider?.label).toBe('模型已切换为 Opus 4.6（仅此会话）')

    const defOut = parseLocalCommandText('<local-command-stdout>Set model to Default (recommended)</local-command-stdout>')
    expect(
      formatLocalCommandDivider(undefined, defOut?.kind === 'stdout' ? defOut : undefined)?.label,
    ).toBe('模型已切换为 默认模型')
  })

  it('识别 /compact、/clear、/fast 以及多行展开输出与 stderr', () => {
    const compactCmd = parseLocalCommandText('<command-name>/compact</command-name>')
    const compactOut = parseLocalCommandText('<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>')
    expect(
      formatLocalCommandDivider(
        compactCmd?.kind === 'command' ? compactCmd : undefined,
        compactOut?.kind === 'stdout' ? compactOut : undefined,
      )?.label,
    ).toBe('已压缩上下文')

    const costCmd = parseLocalCommandText('<command-name>/cost</command-name>')
    const costOut = parseLocalCommandText('<local-command-stdout>Total cost: $0.14\nTotal duration: 1m 20s</local-command-stdout>')
    const costDivider = formatLocalCommandDivider(
      costCmd?.kind === 'command' ? costCmd : undefined,
      costOut?.kind === 'stdout' ? costOut : undefined,
    )
    expect(costDivider?.label).toBe('/cost · Total cost: $0.14')
    expect(costDivider?.detail).toContain('Total duration: 1m 20s')

    const errOut = parseLocalCommandText('<local-command-stderr>Unknown command: /oops</local-command-stderr>')
    const errDivider = formatLocalCommandDivider(undefined, errOut?.kind === 'stderr' ? errOut : undefined)
    expect(errDivider).toMatchObject({ label: 'Unknown command: /oops', isError: true })
  })

  it('隐藏 local-command-caveat 与空输出，不误伤普通对话里的标签引用', () => {
    expect(parseLocalCommandText('<local-command-caveat>Caveat: local commands...</local-command-caveat>')).toEqual({
      kind: 'caveat',
    })
    const emptyOut = parseLocalCommandText('<local-command-stdout>   </local-command-stdout>')
    expect(formatLocalCommandDivider(undefined, emptyOut?.kind === 'stdout' ? emptyOut : undefined)).toBeNull()
    expect(parseLocalCommandText('为什么代码里出现了 <command-name>/effort</command-name> 标签？')).toBeNull()
    expect(parseLocalCommandText('普通用户提问内容')).toBeNull()
  })

  it('识别 Claude 自动压缩续接摘要（含 isCompactSummary 标记与文本兜底）并剥离 system-reminder 噪声', () => {
    const raw = [
      'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
      '',
      '<system-reminder>',
      '<tools-used-before-summary>Agent, Bash, Edit, Read</tools-used-before-summary>',
      '</system-reminder>',
      'Summary:',
      '## 1. Primary Request and Intent',
      '继续完善方案与测试。',
    ].join('\n')
    const parsed = parseLocalCommandText(raw)
    expect(parsed).toEqual({
      kind: 'compact',
      summary: '## 1. Primary Request and Intent\n继续完善方案与测试。',
    })
    const divider = formatCompactSummaryDivider(parsed?.kind === 'compact' ? parsed : { kind: 'compact', summary: '' })
    expect(divider.label).toBe('已自动压缩上下文')
    expect(divider.detail).toBe('## 1. Primary Request and Intent\n继续完善方案与测试。')

    const flaggedEvent: ConversationEvent = {
      id: 'compact:0',
      kind: 'user',
      time: '',
      cwd: '/',
      text: 'Summary:\n压缩后的历史要点',
      compactSummary: true,
    }
    expect(parseLocalCommandEvent(flaggedEvent)).toEqual({
      kind: 'compact',
      summary: '压缩后的历史要点',
    })
  })
})
