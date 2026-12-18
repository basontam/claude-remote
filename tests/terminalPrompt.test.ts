import { describe, expect, it, vi } from 'vitest'
import {
  TerminalPromptDisplay,
  buildPromptKeystrokes,
  dispatchPromptAction,
  dispatchPromptKeystrokes,
  parseTerminalPromptLines,
  readTerminalPrompt,
} from '../src/renderer/utils/terminalPrompt'
import { detectAgent } from '../src/renderer/utils/agentDetect'

function mockTerminal(rows: Array<string | { text: string; wrapped?: boolean }>, cols = 80, opts?: { cursorX?: number; cursorY?: number; viewportY?: number; baseY?: number }) {
  const baseY = opts?.baseY ?? 0
  const viewportY = opts?.viewportY ?? baseY
  const padded = rows.map(r => (typeof r === 'string' ? { text: r, wrapped: false } : { text: r.text, wrapped: Boolean(r.wrapped) }))
  return {
    cols,
    rows: padded.length,
    buffer: {
      active: {
        baseY,
        viewportY,
        cursorX: opts?.cursorX ?? 0,
        cursorY: opts?.cursorY ?? Math.max(0, padded.length - 1),
        getLine(idx: number) {
          const item = padded[idx - baseY]
          if (!item) return undefined
          return {
            isWrapped: item.wrapped,
            length: cols,
            translateToString(trimRight?: boolean) {
              return trimRight ? item.text.trimEnd() : item.text
            },
            getCell() {
              return {
                isDim: () => false,
                isInvisible: () => false,
                isInverse: () => false,
                isBold: () => false,
                isItalic: () => false,
                isUnderline: () => false,
                isBlink: () => false,
                isStrikethrough: () => false,
                isOverline: () => false,
                getWidth: () => 1,
                getChars: () => ' ',
                getFgColorMode: () => 0,
                getFgColor: () => 0,
                getBgColorMode: () => 0,
                getBgColor: () => 0,
              }
            },
          }
        },
      },
    },
  } as unknown as Parameters<typeof readTerminalPrompt>[0]
}

describe('终端交互询问解析器 (terminalPrompt)', () => {
  it('同题半帧保留卡片；恢复后原位更新，换题与硬重置取消旧状态', () => {
    vi.useFakeTimers()
    try {
      const lines = ['← ☐ Format  ☐ Theme  ✔ Submit →', 'Which format?', '❯ 1. Slides', '  2. Type something.', 'Enter to select · Esc to cancel']
      const full = readTerminalPrompt(mockTerminal(lines))!
      const partial = readTerminalPrompt(mockTerminal(lines.slice(0, 2)))
      expect(full.kind).toBe('question')
      expect(partial).toBeUndefined()
      const change = vi.fn()
      const display = new TerminalPromptDisplay(change)
      display.sample(full, 'menu')
      vi.advanceTimersByTime(120)
      for (let i = 0; i < 3; i++) {
        display.sample(partial, 'unknown')
        expect(change).toHaveBeenLastCalledWith(full, false)
        vi.advanceTimersByTime(250)
        display.sample(full, 'menu')
        expect(change).toHaveBeenLastCalledWith(full, true)
      }
      expect(change.mock.calls.every(([prompt]) => prompt?.id === full.id)).toBe(true)
      const other = parseTerminalPromptLines(lines.map(l => l.replace('Which format?', 'Which theme?')))!
      display.sample(other, 'menu')
      expect(change).toHaveBeenLastCalledWith(full, false)
      vi.advanceTimersByTime(120)
      expect(change).toHaveBeenLastCalledWith(other, true)
      display.sample(undefined, 'idle')
      vi.advanceTimersByTime(500)
      expect(change).toHaveBeenLastCalledWith(undefined, false)
      display.sample(full, 'menu')
      display.reset()
      vi.runAllTimers()
      expect(change).toHaveBeenLastCalledWith(undefined, false)
    } finally { vi.useRealTimers() }
  })

  it('自由输入回显、跨页重画按预期继续；换题、半帧和断线立即停止后续按键', async () => {
    const names = ['Format', 'Style', 'Content', 'Length', 'Submit']
    const title = (page: number) => `Which ${names[page]} should we use for this example?`
    const parse = (page = 0, selected = 0, echo = '') => {
      const plain = names.map((s,i)=>`${i===4?'✔':'☐'} ${s}`).join('  ')
      const styledTab = names.map((s,i)=>`${i===4?'✔':'☐'} ${page===i?`\x1b[7m${s}\x1b[27m`:s}`).join('  ')
      const lines = [`← ${plain} →`, `│ ${title(page)}`, '',
        ...['First choice','Second choice',echo || 'Type something.'].map((s,i)=>`${i===selected?'❯':' '} ${i+1}. ${s}`), '',
        'Enter to select · Esc to cancel']
      return parseTerminalPromptLines(lines,[`← ${styledTab} →`,...lines.slice(1)])!
    }
    const start = parse(), written: string[] = []
    let live = start, active = true
    const read = () => active ? live : undefined
    const write = async (data: string) => { written.push(data); return true }

    await dispatchPromptAction(start,{type:'text',index:2,text:'Example answer'},()=>active,read,async data=>{
      if(data==='\x1b[B')live=parse(0,written.filter(k=>k==='\x1b[B').length+1)
      else if(data==='Example answer')live=parse(0,2,'Example answer')
      return write(data)
    })
    expect(written).toEqual(['\x1b[B','\x1b[B','Example answer','\r'])

    written.length=0;live=start
    const pages=[1,2,3].map(page=>parse(page))
    let page=0
    await dispatchPromptAction(start,{type:'gotoTab',index:3},()=>active,read,async data=>{
      live=pages[page++];return write(data)
    })
    expect(written).toEqual(['\x1b[C','\x1b[C','\x1b[C'])
    expect(page).toBe(3)

    for(const failure of ['half-frame','other-question','disconnect'] as const) {
      written.length=0;active=true;live=start
      await expect(dispatchPromptAction(start,{type:'select',index:1},()=>active,read,async data=>{
        if(failure==='other-question')live=parse(1)
        await write(data)
        if(failure==='half-frame')live=undefined
        if(failure==='disconnect')active=false
        return true
      })).rejects.toThrow()
      expect(written).toEqual(['\x1b[B'])
    }
  }, 10000)

  it('识别 Bash 工具授权确认与自由说明选项', () => {
    const prompt = parseTerminalPromptLines([
      '────────────────────────────────────────────────────────────────',
      ' Bash command',
      '',
      '   npm run test',
      '   Run unit test suite',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      "   2. Yes, and don't ask again for: npm run test",
      '   3. No, and tell Claude what to do differently',
      '',
      ' Esc to cancel · Tab to amend · ctrl+e to explain',
    ])
    expect(prompt).toBeDefined()
    expect(prompt!.kind).toBe('approval')
    expect(prompt!.badge).toBe('Bash')
    expect(prompt!.title).toBe('Do you want to proceed?')
    expect(prompt!.contextLines).toEqual(['Bash command', 'npm run test', 'Run unit test suite'])
    expect(prompt!.selectedIndex).toBe(0)
    expect(prompt!.canCancel).toBe(true)
    expect(prompt!.options).toHaveLength(3)
    expect(prompt!.options[0].freeText).toBe(false)
    expect(prompt!.options[2].freeText).toBe(true)
  })

  it('识别 ExitPlanMode 计划确认弹层', () => {
    const prompt = parseTerminalPromptLines([
      '────────────────────────────────────────────────────────────────',
      ' Ready to code?',
      ' Would you like to proceed?',
      '',
      ' ❯ 1. Yes, clear context and auto-accept edits (shift+tab)',
      '   2. Yes, auto-accept edits',
      '   3. Yes, manually approve edits',
      '   4. Type here to tell Claude what to change',
      '',
      ' ctrl-g to edit in Vim · Esc to cancel',
    ])
    expect(prompt).toBeDefined()
    expect(prompt!.kind).toBe('plan')
    expect(prompt!.badge).toBe('计划确认')
    expect(prompt!.options).toHaveLength(4)
    expect(prompt!.options[3].freeText).toBe(true)
  })

  it.each([
    ['❯ 1. Submit answers', 'Enter to select · Esc to cancel'],
    ['❯ Submit answers', 'Enter to confirm · Esc to cancel'],
    ['  1. Submit answers', 'Enter to submit · Esc to cancel'],
    ['', 'Enter to submit · Esc to cancel'],
    ['', 'Enter to\nsubmit · Esc to cancel'],
    ['', 'Press Enter to submit'],
    ['❯ 1. Submit answers\n  2. Cancel', 'Enter to submit · Esc to cancel'],
  ])('AskUserQuestion 复核页保留明确的提交操作 %s %s', (actions, hint) => {
    const prompt = parseTerminalPromptLines([
      'Review your answers', '  • Format? → PDF', '', ...actions.split('\n'), ...hint.split('\n'),
    ])
    expect(prompt?.kind).toBe('question')
    expect(prompt?.isSubmitTab).toBe(true)
    expect(prompt?.contextLines).toContain('• Format? → PDF')
    expect(buildPromptKeystrokes(prompt!, { type: 'submit' }).map(s => s.data)).toEqual(['\r'])
  })

  it('复核页光标在取消时先导航，只有同一问卷选中提交后才发回车', async () => {
    const page = (cancel: boolean) => parseTerminalPromptLines([
      'Review your answers', '  • Format? → PDF', '',
      cancel ? '  1. Submit answers' : '❯ 1. Submit answers',
      cancel ? '❯ 2. Cancel' : '  2. Cancel', 'Enter to select · Esc to cancel',
    ])!
    const keys: string[] = []
    await dispatchPromptAction(page(true), { type: 'submit' }, () => true, () => page(!keys.length),
      async key => { keys.push(key); return true })
    expect(keys).toEqual(['\x1b[A', '\r'])
    await expect(dispatchPromptAction(page(true), { type: 'submit' }, () => true, () => page(false),
      async key => { keys.push(key); return true })).rejects.toThrow('stale prompt')
    expect(keys).toHaveLength(2)
  })

  it('非问卷、重绘残帧和没有明确提交动作的页面不能当成提交页', () => {
    expect(parseTerminalPromptLines(['Normal text', 'Enter to submit · Esc to cancel'])).toBeUndefined()
    expect(parseTerminalPromptLines(['Review your answers', '❯ 1. Cancel', 'Enter to select · Esc to cancel'])).toBeUndefined()
    expect(parseTerminalPromptLines(['Review your answers', '❯ 1. [ ] Submit', 'Enter to select · Esc to cancel'])).toBeUndefined()
    expect(parseTerminalPromptLines(['Review your answers', 'Enter to select · Esc to cancel'])).toBeUndefined()
  })

  it('识别 AskUserQuestion 单选问题、多题进度页签、选项说明和自定义输入', () => {
    const prompt = parseTerminalPromptLines([
      '────────────────────────────────────────────────────────────────',
      ' ← ☐ Auth  ☐ Storage  ✔ Submit →',
      '',
      ' Which authentication method should we use?',
      '',
      ' ❯ 1. JWT (Recommended)',
      '      Stateless tokens with refresh rotation',
      '   2. Session cookies',
      '      Server-side session store',
      '   3. Type something.',
      '',
      ' Enter to select · ↑/↓ to navigate · Esc to cancel',
    ])
    expect(prompt).toBeDefined()
    expect(prompt!.kind).toBe('question')
    expect(prompt!.badge).toBe('请选择')
    expect(prompt!.multiSelect).toBe(false)
    expect(prompt!.tabs).toEqual([
      { label: 'Auth', done: false, active: true },
      { label: 'Storage', done: false, active: false },
      { label: 'Submit', done: true, active: false, isSubmit: true },
    ])
    expect(prompt!.title).toBe('Which authentication method should we use?')
    expect(prompt!.options).toHaveLength(3)
    expect(prompt!.options[0]).toMatchObject({
      index: 0,
      number: 1,
      label: 'JWT (Recommended)',
      description: 'Stateless tokens with refresh rotation',
      selected: true,
      freeText: false,
    })
    expect(prompt!.options[1].description).toBe('Server-side session store')
    expect(prompt!.options[2].freeText).toBe(true)
  })

  it('识别 AskUserQuestion 多选复选框并在勾选切换时保持 id 稳定、signature 变化', () => {
    const before = parseTerminalPromptLines([
      '────────────────────────────────────────────────────────────────',
      ' ← ☐ Features  ✔ Submit →',
      ' Which features should we enable?',
      ' ❯ 1. [ ] Dark mode',
      '      Support light and dark themes',
      '   2. [ ] Auto-save',
      '   3. [ ] Type something.',
      '   4. Next',
      '',
      ' Space to toggle · Enter to select · ↑/↓ to navigate · Esc to cancel',
    ])
    const after = parseTerminalPromptLines([
      '────────────────────────────────────────────────────────────────',
      ' ← ☐ Features  ✔ Submit →',
      ' Which features should we enable?',
      '   1. [ ] Dark mode',
      '      Support light and dark themes',
      ' ❯ 2. [x] Auto-save',
      '   3. [ ] Type something.',
      '   4. Next',
      '',
      ' Space to toggle · Enter to select · ↑/↓ to navigate · Esc to cancel',
    ])
    expect(before).toBeDefined()
    expect(after).toBeDefined()
    expect(before!.kind).toBe('question')
    expect(before!.multiSelect).toBe(true)
    expect(before!.options[3].isSubmit).toBe(true)
    expect(before!.options[1].checked).toBe(false)
    expect(after!.options[1].checked).toBe(true)
    expect(after!.selectedIndex).toBe(1)
    expect(after!.id).toBe(before!.id)
    expect(after!.signature).not.toBe(before!.signature)
  })

  it('支持带框线与 [Y/n] 终端确认提示', () => {
    const boxed = parseTerminalPromptLines([
      '╭──────────────────────────────────────────────╮',
      '│ Do you trust the files in this folder?       │',
      '│ ❯ 1. Yes, proceed                            │',
      '│   2. No, exit                                │',
      '│ Enter to confirm · Esc to cancel             │',
      '╰──────────────────────────────────────────────╯',
    ])
    expect(boxed).toBeDefined()
    expect(boxed!.title).toBe('Do you trust the files in this folder?')
    expect(boxed!.options).toHaveLength(2)

    const yn = parseTerminalPromptLines([
      'Target file config.json already exists.',
      'Overwrite existing config.json? [Y/n]',
    ])
    expect(yn).toBeDefined()
    expect(yn!.kind).toBe('confirm')
    expect(yn!.confirmDefault).toBe('yes')
    expect(yn!.options).toHaveLength(2)
  })

  it('严格防误触发：排除普通聊天输出、运行中状态、内部 /model 和 /effort 菜单', () => {
    // 1. 正常空闲聊天屏（正文含 1. / 2. 列表）
    const idleTerm = mockTerminal([
      '● 建议按以下两步排查：',
      '  1. 检查配置文件',
      '  2. 重新运行测试',
      '────────────────────────────────────────────────────────────────────────────────',
      '❯',
      '────────────────────────────────────────────────────────────────────────────────',
      '⏵⏵ bypass permissions on · ? for shortcuts',
    ], 80, { cursorX: 2, cursorY: 4 })
    expect(readTerminalPrompt(idleTerm)).toBeUndefined()

    // 2. 运行中状态（esc to interrupt）
    expect(parseTerminalPromptLines([
      ' ❯ 1. Option A',
      '   2. Option B',
      ' esc to interrupt',
    ])).toBeUndefined()

    // 3. 内部 /model 选择菜单
    expect(parseTerminalPromptLines([
      ' Select model',
      ' ❯ 1. Default (recommended)',
      '   2. Sonnet 4.5',
      '   3. Opus 4.1',
      ' Enter to confirm · Esc to cancel',
    ])).toBeUndefined()

    // 4. 内部 /effort 菜单
    expect(parseTerminalPromptLines([
      ' Reasoning effort',
      ' ❯ 1. Medium',
      '   2. High',
      ' ←/→ to adjust effort · Enter to confirm · Esc to cancel',
    ])).toBeUndefined()
  })

  it('在底层终端曾向上回滚 (viewportY !== baseY) 时仍能读取活跃屏并合并软换行', () => {
    const term = mockTerminal([
      '────────────────────────────────────────────────────────────',
      ' Which strategy should we use?',
      ' ❯ 1. Keep backward compatibility',
      { text: '      Preserves existing API contract ', wrapped: false },
      { text: 'for older clients', wrapped: true },
      '   2. Type something.',
      ' Enter to select · Esc to cancel',
    ], 60, { baseY: 20, viewportY: 5 })
    const prompt = readTerminalPrompt(term)
    expect(prompt).toBeDefined()
    expect(prompt!.options[0].description).toBe('Preserves existing API contract for older clients')
  })

  it('生成正确的单选、多选、自定义输入与取消按键序列并顺序派发', async () => {
    const prompt = parseTerminalPromptLines([
      ' Which features should we enable?',
      ' ❯ 1. [ ] Dark mode',
      '   2. [ ] Auto-save',
      '   3. [ ] Type something.',
      '   4. Submit',
      ' Space to toggle · Enter to select · Esc to cancel',
    ])!

    expect(buildPromptKeystrokes(prompt, { type: 'select', index: 0 }).map(s => s.data)).toEqual(['\r'])
    expect(buildPromptKeystrokes(prompt, { type: 'toggle', index: 1 }).map(s => s.data)).toEqual(['\x1b[B', ' '])
    expect(buildPromptKeystrokes(prompt, { type: 'text', index: 2, text: '  使用 Redis\n缓存 ' }).map(s => s.data)).toEqual([
      '\x1b[B',
      '\x1b[B',
      '使用 Redis 缓存',
      '\r',
    ])
    expect(buildPromptKeystrokes(prompt, { type: 'submit' }).map(s => s.data)).toEqual(['\x1b[B', '\x1b[B', '\x1b[B', '\r'])
    expect(buildPromptKeystrokes(prompt, { type: 'cancel' }).map(s => s.data)).toEqual(['\x1b'])
    expect(buildPromptKeystrokes(prompt, { type: 'prevTab' }).map(s => s.data)).toEqual(['\x1b[D'])
    expect(buildPromptKeystrokes(prompt, { type: 'nextTab' }).map(s => s.data)).toEqual(['\x1b[C'])

    const written: string[] = []
    await dispatchPromptKeystrokes(
      [{ data: '\x1b[B', delayMs: 0 }, { data: '\r', delayMs: 1 }],
      chunk => { written.push(chunk) },
    )
    expect(written).toEqual(['\x1b[B', '\r'])
  })

  it('识别新版 AskUserQuestion：跨越选项内部分割线、合并左竖线折叠题干并过滤上文用户提问', () => {
    const prompt = parseTerminalPromptLines([
      '❯ 我想要动画演示那种风格，而不是照搬幻灯片',
      '────────────────────────────────────────────────────────────────────────────────',
      '←  ☐ 背景  ☐ 形式  ☐ 故事线  ☐ 第六部分  ✔ Submit  →',
      '',
      '│ 动画演示最有辨识度的是深色背景，上面是发光线条和白色公式。这',
      '│ 次网页要不要用深色舞台？',
      '',
      '❯ 1. 深色舞台 (Recommended)',
      '     近黑底配亮色线条和白色公式，最接近目标观感。',
      '  2. 浅色背景',
      '     保留动效语言，但用浅色纸面底，与文档风格一致。',
      '  3. Type something.',
      '────────────────────────────────────────────────────────────────────────────────',
      '  4. Chat about this',
      '',
      'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      '────────────────────────────────────────────────────────────────── 示例会话 ─',
    ])
    expect(prompt).toBeDefined()
    expect(prompt!.kind).toBe('question')
    expect(prompt!.badge).toBe('请选择')
    expect(prompt!.title).toBe('动画演示最有辨识度的是深色背景，上面是发光线条和白色公式。这次网页要不要用深色舞台？')
    expect(prompt!.contextLines).toEqual([])
    expect(prompt!.tabs).toEqual([
      { label: '背景', done: false, active: true },
      { label: '形式', done: false, active: false },
      { label: '故事线', done: false, active: false },
      { label: '第六部分', done: false, active: false },
      { label: 'Submit', done: true, active: false, isSubmit: true },
    ])
    expect(prompt!.options).toHaveLength(4)
    expect(prompt!.options[0]).toMatchObject({
      index: 0,
      number: 1,
      label: '深色舞台 (Recommended)',
      description: '近黑底配亮色线条和白色公式，最接近目标观感。',
      selected: true,
      freeText: false,
    })
    expect(prompt!.options[2]).toMatchObject({ index: 2, number: 3, label: 'Type something.', freeText: true })
    expect(prompt!.options[3]).toMatchObject({ index: 3, number: 4, label: 'Chat about this', freeText: false })
    expect(prompt!.selectedIndex).toBe(0)
    expect(prompt!.canCancel).toBe(true)
    expect(prompt!.hint).toBe('Enter to select · Tab/Arrow keys to navigate · Esc to cancel')
    expect(buildPromptKeystrokes(prompt!, { type: 'select', index: 3 }).map(s => s.data)).toEqual([
      '\x1b[B',
      '\x1b[B',
      '\x1b[B',
      '\r',
    ])
  })

  it('识别带折叠行数提示 (↑ 61 more lines) 与后台代理提示的审批弹窗', () => {
    const prompt = parseTerminalPromptLines([
      ' │ Claude Code can\'t be sure it read this command the way the shell will.',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
      ' ↑ 61 more lines',
      ' Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents',
      '────────────────────────────────────────────────────────────────── 示例会话 ─',
    ])
    expect(prompt).toBeDefined()
    expect(prompt!.kind).toBe('approval')
    expect(prompt!.title).toBe('Do you want to proceed?')
    expect(prompt!.options).toHaveLength(2)
    expect(prompt!.options[0].label).toBe('Yes')
    expect(prompt!.options[1].label).toBe('No')
    expect(prompt!.canCancel).toBe(true)
  })

  it('detectAgent 剥离 ANSI 且不会因路径含 /workspace/claude 与 waiting 而误报等待输入', () => {
    expect(detectAgent('\x1b[34m/workspace/claude/sp&c\x1b[0m still waiting for subagents', 9901)).toBeNull()
    expect(detectAgent('Claude Code is waiting for your input', 9902)).toBe('Claude Code')
  })

  it('通过 ANSI 高亮精准识别当前活跃页签与提交确认页，支持自由输入聚焦与多行折叠描述', () => {
    const plainTabLine = ' ← ☐ 框架  ☐ 部署  ✔ Submit →'
    const styledTab1 = ' ← ☐ 框架  \x1b[7m☐ 部署\x1b[27m  ✔ Submit →'
    const q2 = parseTerminalPromptLines(
      [
        '────────────────────────────────────────────────────────────────',
        plainTabLine,
        '',
        ' 请选择目标部署方式？',
        '',
        '   1. 容器部署',
        '      第一行详细说明',
        '      第二行详细说明',
        '      第三行详细说明',
        '      第四行详细说明',
        '      第五行详细说明',
        '      第六行详细说明',
        '   2. 二进制部署',
        ' ❯ 3. ',
        '',
        ' Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      ],
      [
        '────────────────────────────────────────────────────────────────',
        styledTab1,
        '',
        ' 请选择目标部署方式？',
        '',
        '   1. 容器部署',
        '      第一行详细说明',
        '      第二行详细说明',
        '      第三行详细说明',
        '      第四行详细说明',
        '      第五行详细说明',
        '      第六行详细说明',
        '   2. 二进制部署',
        ' ❯ 3. ',
        '',
        ' Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      ],
    )
    expect(q2).toBeDefined()
    expect(q2!.activeTabIndex).toBe(1)
    expect(q2!.tabs?.map(t => t.active)).toEqual([false, true, false])
    expect(q2!.tabs?.[2].isSubmit).toBe(true)
    expect(q2!.options).toHaveLength(3)
    expect(q2!.options[0].description).toContain('第六行详细说明')
    expect(q2!.options[2].freeText).toBe(true)
    expect(q2!.selectedIndex).toBe(2)

    // 光标在 Type something 自由输入行时，切页前必须先移离自由输入行，避免左右箭头被输入框吃掉
    expect(buildPromptKeystrokes(q2!, { type: 'prevTab' }).map(s => s.data)).toEqual(['\x1b[A', '\x1b[D'])
    expect(buildPromptKeystrokes(q2!, { type: 'nextTab' }).map(s => s.data)).toEqual(['\x1b[A', '\x1b[C'])
    expect(buildPromptKeystrokes(q2!, { type: 'gotoTab', index: 0 }).map(s => s.data)).toEqual(['\x1b[A', '\x1b[D'])
    expect(buildPromptKeystrokes(q2!, { type: 'skip' }).map(s => s.data)).toEqual(['\x1b[A', '\x1b[C'])

    // 切到最后一个 Submit / Review your answers 页签
    const styledSubmit = ' ← ✔ 框架  ✔ 部署  \x1b[7m✔ Submit\x1b[27m →'
    const submitPage = parseTerminalPromptLines(
      [
        '────────────────────────────────────────────────────────────────',
        ' ← ✔ 框架  ✔ 部署  ✔ Submit →',
        '',
        ' Review your answers',
        '   • 框架 → React',
        '   • 部署 → 容器部署',
        '',
        ' ❯ 1. Submit answers',
        '   2. Cancel',
        '',
        ' Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      ],
      [
        '────────────────────────────────────────────────────────────────',
        styledSubmit,
        '',
        ' Review your answers',
        '   • 框架 → React',
        '   • 部署 → 容器部署',
        '',
        ' ❯ 1. Submit answers',
        '   2. Cancel',
        '',
        ' Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
      ],
    )
    expect(submitPage).toBeDefined()
    expect(submitPage!.activeTabIndex).toBe(2)
    expect(submitPage!.isSubmitTab).toBe(true)
    expect(submitPage!.options[0].isSubmit).toBe(true)
    expect(buildPromptKeystrokes(submitPage!, { type: 'submit' }).map(s => s.data)).toEqual(['\r'])
  })

  it('readTerminalPrompt 能从 xterm 反显单元格提取活跃页签', () => {
    const tabRow = ' ← ☐ Auth  ☐ Storage  ✔ Submit →'
    const highlightStart = tabRow.indexOf('☐ Storage')
    const highlightEnd = highlightStart + '☐ Storage'.length
    const rows = [
      '────────────────────────────────────────────────────────────────',
      tabRow,
      '',
      ' Which storage engine?',
      ' ❯ 1. SQLite',
      '   2. PostgreSQL',
      ' Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
    ]
    const term = {
      cols: 80,
      rows: rows.length,
      buffer: {
        active: {
          baseY: 0,
          viewportY: 0,
          cursorX: 0,
          cursorY: rows.length - 1,
          getLine(idx: number) {
            const text = rows[idx]
            if (text == null) return undefined
            return {
              isWrapped: false,
              length: text.length,
              translateToString: (trimRight?: boolean) => (trimRight ? text.trimEnd() : text),
              getCell(col: number) {
                const ch = text[col] ?? ''
                const inv = idx === 1 && col >= highlightStart && col < highlightEnd
                return {
                  isDim: () => false,
                  isInvisible: () => false,
                  isInverse: () => inv,
                  isBold: () => false,
                  isItalic: () => false,
                  isUnderline: () => false,
                  isBlink: () => false,
                  isStrikethrough: () => false,
                  isOverline: () => false,
                  getWidth: () => (ch ? 1 : 0),
                  getChars: () => ch,
                  getFgColorMode: () => 0,
                  getFgColor: () => 0,
                  getBgColorMode: () => 0,
                  getBgColor: () => 0,
                }
              },
            }
          },
        },
      },
    } as unknown as Parameters<typeof readTerminalPrompt>[0]
    const parsed = readTerminalPrompt(term)
    expect(parsed).toBeDefined()
    expect(parsed!.activeTabIndex).toBe(1)
    expect(parsed!.tabs?.map(t => t.active)).toEqual([false, true, false])
  })
})
