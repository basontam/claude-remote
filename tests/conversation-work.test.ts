import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ConversationEvent as Event } from '../src/shared/conversation'
import ConversationTurn from '../src/renderer/components/ConversationTurn'
import { needsMonitorRefresh, newestCachedTimeline } from '../src/renderer/components/useConversationHistory'
import { deliveryMessage } from '../src/renderer/components/fileReference'
import {
  blocksContainEvent,
  collectBackgroundShells,
  computeTurnStats,
  formatTurnStats,
  formatWorkDuration,
  groupConversationRecords,
  isTurnCompleted,
  mergeContinuationTurns,
  parseLiveStatusText,
  partitionTurnBlocks,
  summarizeWorkProcess,
  type TurnBlock,
} from '../src/renderer/utils/conversationWork'

const ev = (id: string, kind: Event['kind'], extra: Partial<Event> = {}): Event => ({
  id,
  kind,
  time: '2026-12-03T14:00:00.000Z',
  cwd: '/workspace/claude/demo',
  text: '',
  ...extra,
})

describe('会话工作过程自动折叠与摘要逻辑', () => {
  it('按轮次追踪结束标记和结束时间，并精准判定完成状态', () => {
    const records: Event[] = [
      ev('u1', 'user', { text: '先检查代码', time: '2026-12-03T14:00:00.000Z' }),
      ev('t1', 'start', { tool: 'tool-1', name: 'Read', path: 'a.ts', time: '2026-12-03T14:00:01.000Z' }),
      ev('r1', 'result', { tool: 'tool-1', time: '2026-12-03T14:00:02.000Z' }),
      ev('a1', 'assistant', { text: '第一轮完成', time: '2026-12-03T14:00:03.000Z' }),
      ev('e1', 'end', { history: 'end_turn', time: '2026-12-03T14:00:04.000Z' }),
      ev('u2', 'user', { text: '再改一下', time: '2026-12-03T14:01:00.000Z' }),
      ev('t2', 'start', { tool: 'tool-2', name: 'Edit', path: 'a.ts', time: '2026-12-03T14:01:01.000Z' }),
      ev('r2', 'result', { tool: 'tool-2', time: '2026-12-03T14:01:05.000Z' }),
      ev('a2', 'assistant', { text: '第二轮完成', time: '2026-12-03T14:01:08.000Z' }),
      ev('e2', 'end', { history: 'turn_duration', time: '2026-12-03T14:01:10.000Z' }),
    ]
    const grouped = groupConversationRecords(records)
    expect(grouped.turns).toHaveLength(2)
    expect(grouped.endedTurns.has('u1')).toBe(true)
    expect(grouped.endedTurns.has('u2')).toBe(true)
    expect(grouped.endTimes.get('u2')).toBe('2026-12-03T14:01:10.000Z')

    // 历史轮次始终完成
    expect(isTurnCompleted({
      turn: grouped.turns[0], turnIndex: 0, totalTurns: 2,
      ended: false, results: grouped.results, hasLiveActivity: true,
    })).toBe(true)

    // 最新轮次必须无活跃流式/子智能体、已收到 end 且所有工具已返回
    expect(isTurnCompleted({
      turn: grouped.turns[1], turnIndex: 1, totalTurns: 2,
      ended: true, results: grouped.results, hasLiveActivity: false,
    })).toBe(true)
    expect(isTurnCompleted({
      turn: grouped.turns[1], turnIndex: 1, totalTurns: 2,
      ended: true, results: grouped.results, hasLiveActivity: true,
    })).toBe(false)
    expect(isTurnCompleted({
      turn: grouped.turns[1], turnIndex: 1, totalTurns: 2,
      ended: false, results: grouped.results, hasLiveActivity: false,
    })).toBe(false)

    // 存在尚未返回结果的 tool 时不判定完成
    const missingResult = new Map(grouped.results)
    missingResult.delete('tool-2')
    expect(isTurnCompleted({
      turn: grouped.turns[1], turnIndex: 1, totalTurns: 2,
      ended: true, results: missingResult, hasLiveActivity: false,
    })).toBe(false)
  })

  it('将思考、工具调用与中间过渡说明归入 process，最终答复保留在外层', () => {
    const blocks: TurnBlock[] = [
      { type: 'event', event: ev('u1', 'user', { text: '修复问题' }) },
      { type: 'event', event: ev('th1', 'thinking', { text: '先看下源码', time: '2026-12-03T14:00:01.000Z' }) },
      {
        type: 'tool-group',
        key: 'group:t1',
        items: [
          ev('t1', 'start', { tool: 'c1', name: 'Read', path: 'a.ts', time: '2026-12-03T14:00:02.000Z' }),
          ev('t2', 'start', { tool: 'c2', name: 'Grep', text: 'foo', time: '2026-12-03T14:00:03.000Z' }),
        ],
      },
      { type: 'event', event: ev('mid', 'assistant', { text: '我先修改一下核心文件…', time: '2026-12-03T14:00:05.000Z' }) },
      { type: 'event', event: ev('t3', 'start', { tool: 'c3', name: 'Edit', path: 'a.ts', time: '2026-12-03T14:00:06.000Z' }) },
      { type: 'event', event: ev('t4', 'start', { tool: 'c4', name: 'Bash', text: 'npm test', time: '2026-12-03T14:00:07.000Z' }) },
      { type: 'event', event: ev('final', 'assistant', { text: '已完成全部修复并验证通过。', time: '2026-12-03T14:00:15.000Z' }) },
    ]
    const results = new Map<string, Event>([
      ['c1', ev('r1', 'result', { tool: 'c1', time: '2026-12-03T14:00:02.500Z' })],
      ['c2', ev('r2', 'result', { tool: 'c2', time: '2026-12-03T14:00:04.000Z' })],
      ['c3', ev('r3', 'result', { tool: 'c3', time: '2026-12-03T14:00:06.800Z' })],
      ['c4', ev('r4', 'result', { tool: 'c4', time: '2026-12-03T14:00:14.000Z', failed: false })],
    ])
    const part = partitionTurnBlocks(blocks, results)
    expect(part.collapsible).toBe(true)
    expect(part.leading).toHaveLength(1)
    expect(part.process).toHaveLength(5)
    expect(part.final).toHaveLength(1)
    expect(blocksContainEvent(part.process, 'mid')).toBe(true)
    expect(blocksContainEvent(part.process, 't2')).toBe(true)
    expect(blocksContainEvent(part.process, 'final')).toBe(false)

    const summary = summarizeWorkProcess(part.process, results, '2026-12-03T14:00:16.000Z')
    expect(summary).toMatchObject({
      thinkingCount: 1,
      narrationCount: 1,
      reads: 1,
      searches: 1,
      edits: 1,
      commands: 1,
      totalTools: 4,
      failedCount: 0,
      durationLabel: '15 秒',
    })
    expect(summary.headline).toContain('思考 1 次')
    expect(summary.headline).toContain('执行 4 步工具')
  })

  it('纯问答不生成折叠块；无最终答复且有工具失败时保持展开', () => {
    const qa: TurnBlock[] = [
      { type: 'event', event: ev('u1', 'user', { text: '你好' }) },
      { type: 'event', event: ev('a1', 'assistant', { text: '你好！' }) },
    ]
    expect(partitionTurnBlocks(qa, new Map()).collapsible).toBe(false)

    const failedOnly: TurnBlock[] = [
      { type: 'event', event: ev('u2', 'user', { text: '运行测试' }) },
      { type: 'event', event: ev('th1', 'thinking', { text: '准备跑测试' }) },
      { type: 'event', event: ev('t1', 'start', { tool: 'c1', name: 'Bash', text: 'npm test' }) },
    ]
    const failResults = new Map<string, Event>([
      ['c1', ev('r1', 'result', { tool: 'c1', failed: true })],
    ])
    expect(partitionTurnBlocks(failedOnly, failResults).collapsible).toBe(false)
  })

  it('格式化耗时可读区间', () => {
    expect(formatWorkDuration(300)).toBe('')
    expect(formatWorkDuration(3400)).toBe('3.4 秒')
    expect(formatWorkDuration(42300)).toBe('42 秒')
    expect(formatWorkDuration(135000)).toBe('2 分 15 秒')
    expect(formatWorkDuration(120000)).toBe('2 分钟')
  })
})

describe('ConversationTurn 折叠渲染行为', () => {
  const turn: Event[] = [
    ev('u1', 'user', { text: '帮我梳理需求' }),
    ev('th1', 'thinking', { text: '内部思考细节XYZ', time: '2026-12-03T14:00:01.000Z' }),
    ev('mid1', 'assistant', { text: '中间过渡说明ABC', time: '2026-12-03T14:00:02.000Z' }),
    ev('t1', 'start', { tool: 'c1', name: 'Bash', text: 'ls -la', time: '2026-12-03T14:00:03.000Z' }),
    ev('fin1', 'assistant', { text: '这是最终结论内容', time: '2026-12-03T14:00:10.000Z' }),
  ]
  const results = new Map<string, Event>([
    ['c1', ev('r1', 'result', { tool: 'c1', text: 'ok', time: '2026-12-03T14:00:08.000Z' })],
  ])
  const baseProps = {
    turn,
    results,
    root: '/opt/claude-code/workspace/claude/demo',
    connected: true,
    messageFor: (e: Event) => deliveryMessage(e.text, e.cwd, '/opt/claude-code/workspace/claude/demo'),
    open: vi.fn(),
    openTerminal: vi.fn(),
    nodes: new Map<string, HTMLElement>(),
  }

  it('只重读可能把监控回调当成用户的旧缓存', () => {
    const raw = ev('m', 'user', {text:'<task-notification><event>进度</event></task-notification>'})
    expect(needsMonitorRefresh({records:[raw]})).toBe(true)
    expect(needsMonitorRefresh({records:[raw],monitorEvents:true})).toBe(false)
    expect(needsMonitorRefresh({records:[{...raw,history:'user_message'}]})).toBe(false)
    expect(needsMonitorRefresh({records:[ev('a','assistant',{text:raw.text})]})).toBe(false)
  })

  it('监控回调留在同一轮执行过程中，搜索可展开，晚到回调不隐藏最终答复', () => {
    const user = ev('u', 'user', {text:'开始检查'})
    const monitor = ev('m', 'monitor', {description:'检查进度', text:'核对完成\n差异 0'})
    const reply = ev('a', 'assistant', {text:'最终答复'})
    const late = {...monitor, id:'late', text:'文件写入完成'}
    const grouped = groupConversationRecords([user, monitor, reply, ev('e','end'), late])
    expect(grouped.turns).toEqual([[user, monitor, reply, late]])
    const render = (extra:Partial<React.ComponentProps<typeof ConversationTurn>>) =>
      renderToStaticMarkup(createElement(ConversationTurn, {
        ...baseProps, turn:grouped.turns[0], completed:true, autoCollapse:true, ...extra,
      }))
    const closed = render({})
    expect(closed).toContain('data-open="false"')
    expect(closed).toContain('最终答复')
    expect(closed).not.toContain('核对完成')
    expect(closed).not.toContain('文件写入完成')
    expect(closed.match(/chat-message user/g)).toHaveLength(1)
    const open = render({activeMatch:'late'})
    expect(open).toContain('检查进度')
    expect(open).toContain('核对完成\n差异 0')
    expect(open).toContain('文件写入完成')
    expect(open).toContain('最终答复')
    for (const liveHandledByBar of [true,false]) {
      const live = render({turn:[user,monitor],completed:false,liveHandledByBar})
      expect(live).toContain('data-open="false"')
      expect(live).not.toContain('核对完成')
    }
  })

  it('已完成轮次默认折叠过程细节并保留最终结论', () => {
    const html = renderToStaticMarkup(createElement(ConversationTurn, {
      ...baseProps,
      completed: true,
      endTime: '2026-12-03T14:00:12.000Z',
      autoCollapse: true,
    }))
    expect(html).toContain('chat-work-summary')
    expect(html).toContain('data-open="false"')
    expect(html).toContain('工作过程')
    expect(html).toContain('这是最终结论内容')
    expect(html).not.toContain('中间过渡说明ABC')
    expect(html).not.toContain('内部思考细节XYZ')
  })

  it('运行中由底部统一胶囊接管时直出中间正文、隐藏重复执行过程框和提前页脚；完成后按方案 B 一并折叠', () => {
    const liveHandled = renderToStaticMarkup(createElement(ConversationTurn, {
      ...baseProps,
      completed: false,
      liveHandledByBar: true,
      autoCollapse: true,
    }))
    expect(liveHandled).toContain('中间过渡说明ABC')
    expect(liveHandled).toContain('这是最终结论内容')
    expect(liveHandled).not.toContain('chat-work-summary')
    expect(liveHandled).not.toContain('执行过程')
    expect(liveHandled).not.toContain('chat-turn-stats')
    expect(liveHandled).not.toContain('chat-deliveries')

    const parsed = parseLiveStatusText('· Germinating... (14m 57s · ↓ 46.6k tokens · thought for 1s)')
    expect(parsed).toEqual({
      label: 'Germinating...',
      tokens: '↓ 46.6k',
      thought: 'thought for 1s',
    })
    expect(parseLiveStatusText('✳ Working… (8m 2s · ↓ 25.9k tokens)')).toEqual({
      label: 'Working…',
      tokens: '↓ 25.9k',
    })
  })

  it('运行中轮次、搜索命中折叠内部、以及关闭自动折叠时均保持展开', () => {
    const running = renderToStaticMarkup(createElement(ConversationTurn, {
      ...baseProps,
      completed: false,
      autoCollapse: true,
    }))
    expect(running).toContain('data-open="true"')
    expect(running).toContain('执行过程')
    expect(running).toContain('中间过渡说明ABC')

    const matched = renderToStaticMarkup(createElement(ConversationTurn, {
      ...baseProps,
      completed: true,
      activeMatch: 'mid1',
      autoCollapse: true,
    }))
    expect(matched).toContain('data-open="true"')
    expect(matched).toContain('中间过渡说明ABC')

    const disabledAuto = renderToStaticMarkup(createElement(ConversationTurn, {
      ...baseProps,
      completed: true,
      autoCollapse: false,
    }))
    expect(disabledAuto).toContain('data-open="true"')
    expect(disabledAuto).toContain('中间过渡说明ABC')
  })

  it('统计完成轮次的结束时间、精确用时和去重后的 token 消耗', () => {
    const records: Event[] = [
      ev('u1', 'user', { text: '开始', time: '2026-12-03T14:00:00.000Z' }),
      ev('a1', 'assistant', {
        text: '先查一下',
        time: '2026-12-03T14:00:05.000Z',
        usage: { input: 100, output: 50, cacheRead: 1000, cacheCreate: 50, messageId: 'm1' },
      }),
      ev('t1', 'start', {
        tool: 'c1',
        name: 'Bash',
        text: 'ls',
        time: '2026-12-03T14:00:06.000Z',
        usage: { input: 100, output: 50, cacheRead: 1000, cacheCreate: 50, messageId: 'm1' },
      }),
      ev('r1', 'result', { tool: 'c1', time: '2026-12-03T14:00:12.000Z' }),
      ev('a2', 'assistant', {
        text: '完成',
        time: '2026-12-03T14:00:42.000Z',
        usage: { input: 300, output: 200, cacheRead: 73000, cacheCreate: 0, messageId: 'm2' },
      }),
      ev('e1', 'end', { history: 'turn_duration', time: '2026-12-03T14:00:42.500Z', durationMs: 42000 }),
    ]
    const grouped = groupConversationRecords(records)
    const stats = computeTurnStats(
      grouped.turns[0],
      grouped.results,
      grouped.endTimes.get('u1'),
      grouped.endDurations.get('u1'),
    )
    expect(stats).toEqual({
      finishedAt: Date.parse('2026-12-03T14:00:42.500Z'),
      durationMs: 42000,
      totalTokens: 74700,
    })
    const formatted = formatTurnStats(stats!, Date.parse('2026-12-03T14:01:00.000Z'))
    expect(formatted).toMatch(/\d{2}:\d{2}/)
    expect(formatted).not.toContain('完成')
    expect(formatted).not.toContain('用时')
    expect(formatted).toContain('消耗 74.7k tokens')
  })

  it('自动压缩后及 end_turn 后的子智能体续跑必须开启新轮次，避免被旧结束态污染', () => {
    const records: Event[] = [
      ev('u1', 'user', { text: '修复章节并构建', time: '2026-12-05T15:50:00.000Z' }),
      ev('cmp1', 'user', { text: 'Summary: compacted', compactSummary: true, time: '2026-12-05T15:52:00.000Z' }),
      ev('t1', 'start', { tool: 'c1', name: 'Bash', text: 'node qa.cjs', time: '2026-12-05T15:55:00.000Z' }),
      ev('r1', 'result', { tool: 'c1', time: '2026-12-05T15:56:00.000Z' }),
      ev('a1', 'assistant', { text: '等待子智能体复核结果。', time: '2026-12-05T15:59:46.000Z' }),
      ev('e1', 'end', { history: 'end_turn', time: '2026-12-05T15:59:47.000Z' }),
      ev('th2', 'thinking', { text: '收到子智能体复核结果，开始最终构建', time: '2026-12-05T16:03:06.000Z' }),
      ev('t2', 'start', { tool: 'c2', name: 'Bash', text: 'python3 build.py', time: '2026-12-05T16:03:11.000Z' }),
    ]
    const grouped = groupConversationRecords(records)
    // u1 -> cmp1 -> (t1..a1 ended) -> (th2, t2 active continuation)
    expect(grouped.turns).toHaveLength(4)
    expect(grouped.endedTurns.has('t1')).toBe(true)
    expect(grouped.endedTurns.has('th2')).toBe(false)
    expect(isTurnCompleted({
      turn: grouped.turns[3],
      turnIndex: 3,
      totalTurns: 4,
      ended: grouped.endedTurns.has(grouped.turns[3][0].id),
      results: grouped.results,
      hasLiveActivity: true,
    })).toBe(false)
  })

  it('取消或未切换的 /effort 与 /model 不会生成空轮次，也不遮挡上一轮结束统计', () => {
    const records: Event[] = [
      ev('u1', 'user', { text: '检查配置', time: '2026-12-05T10:00:00.000Z' }),
      ev('a1', 'assistant', { text: '已核对完成。', time: '2026-12-05T10:00:08.000Z' }),
      ev('e1', 'end', { history: 'end_turn', time: '2026-12-05T10:00:09.000Z' }),
      ev('c1', 'user', { text: '<command-name>/effort</command-name><command-args></command-args>', time: '2026-12-05T10:01:00.000Z' }),
      ev('o1', 'user', { text: '<local-command-stdout>Cancelled</local-command-stdout>', time: '2026-12-05T10:01:00.000Z' }),
      ev('c2', 'user', { text: '<command-name>/model</command-name><command-args></command-args>', time: '2026-12-05T10:02:00.000Z' }),
      ev('o2', 'user', { text: '<local-command-stdout>Kept model as claude-opus-4-6</local-command-stdout>', time: '2026-12-05T10:02:00.000Z' }),
    ]
    const grouped = groupConversationRecords(records)
    expect(grouped.turns).toHaveLength(1)
    expect(grouped.turns[0][0].id).toBe('u1')
    expect(grouped.endedTurns.has('u1')).toBe(true)
  })

  it('无最终答复但中途存在 grep 等非零工具的多步调试轮次仍应可折叠，并以末尾失败工具分段保护排查', () => {
    // 场景 1：中途 grep 返回非零退出码后继续执行工具与思考（如自动压缩切轮或被新消息接续），整段过程应可自动折叠并在摘要标红
    const midFailedTurn: TurnBlock[] = [
      { type: 'event', event: ev('u1', 'user', { text: '检查最后几页重叠问题' }) },
      { type: 'event', event: ev('t1', 'start', { tool: 'c1', name: 'Bash', text: 'grep -n beat ch7.html' }) },
      { type: 'event', event: ev('a1', 'assistant', { text: '正在逐帧看第 6、7 章截图…' }) },
      { type: 'event', event: ev('t2', 'start', { tool: 'c2', name: 'Bash', text: 'cat ch7.html' }) },
      { type: 'event', event: ev('th1', 'thinking', { text: '接下来我会写一个复现脚本…' }) },
    ]
    const midFailResults = new Map<string, Event>([
      ['c1', ev('r1', 'result', { tool: 'c1', failed: true, code: 1 })],
      ['c2', ev('r2', 'result', { tool: 'c2', failed: false, code: 0 })],
    ])
    const midPart = partitionTurnBlocks(midFailedTurn, midFailResults)
    expect(midPart.collapsible).toBe(true)
    expect(midPart.process).toHaveLength(4)
    expect(midPart.final).toHaveLength(0)
    expect(summarizeWorkProcess(midPart.process, midFailResults).failedCount).toBe(1)

    // 场景 2：多步过程以失败工具收尾时，折叠前置中间步骤、仅保留末尾失败工具在外层便于定位
    const endFailedTurn: TurnBlock[] = [
      { type: 'event', event: ev('u2', 'user', { text: '运行完整构建' }) },
      { type: 'event', event: ev('th2', 'thinking', { text: '先检查配置' }) },
      { type: 'event', event: ev('t3', 'start', { tool: 'c3', name: 'Read', path: 'package.json' }) },
      { type: 'event', event: ev('t4', 'start', { tool: 'c4', name: 'Bash', text: 'npm run build' }) },
    ]
    const endFailResults = new Map<string, Event>([
      ['c3', ev('r3', 'result', { tool: 'c3', failed: false })],
      ['c4', ev('r4', 'result', { tool: 'c4', failed: true, code: 1 })],
    ])
    const endPart = partitionTurnBlocks(endFailedTurn, endFailResults)
    expect(endPart.collapsible).toBe(true)
    expect(endPart.process).toHaveLength(2)
    expect(endPart.final).toHaveLength(1)
    expect(blocksContainEvent(endPart.final, 't4')).toBe(true)

    // 场景 3：最终答复后若带空白 assistant，仍应正确识别最终答复并折叠前置工作过程
    const trailingEmptyTurn: TurnBlock[] = [
      { type: 'event', event: ev('u3', 'user', { text: '排查问题' }) },
      { type: 'event', event: ev('t5', 'start', { tool: 'c5', name: 'Bash', text: 'grep foo bar' }) },
      { type: 'event', event: ev('fin', 'assistant', { text: '已定位并修复完毕。' }) },
      { type: 'event', event: ev('empty', 'assistant', { text: '   \n' }) },
    ]
    const trailPart = partitionTurnBlocks(trailingEmptyTurn, new Map([['c5', ev('r5', 'result', { tool: 'c5', failed: true })]]))
    expect(trailPart.collapsible).toBe(true)
    expect(blocksContainEvent(trailPart.process, 't5')).toBe(true)
    expect(blocksContainEvent(trailPart.final, 'fin')).toBe(true)
  })

  it('后台子代理或后台 shell 未结束时不提前判为完成，展示层合并续写并穿插可折叠工作状态，同时过滤相邻重复正文', () => {
    const records: Event[] = [
      ev('u1', 'user', { text: '修复对齐并跑回归', time: '2026-12-08T13:00:00.000Z' }),
      ev('a1', 'assistant', { text: '已修改第 1 页，先启动后台回归测试。', time: '2026-12-08T13:01:00.000Z' }),
      ev('a1-dup', 'assistant', { text: '已修改第 1 页，先启动后台回归测试。', time: '2026-12-08T13:01:00.500Z' }),
      ev('t1', 'start', { tool: 'bash1', name: 'Bash', text: 'pytest regression', background: true, description: 'Run regression suite', time: '2026-12-08T13:01:05.000Z' }),
      ev('r1', 'result', { tool: 'bash1', backgroundTaskId: 'b12345', time: '2026-12-08T13:01:06.000Z' }),
      ev('e1', 'end', { history: 'end_turn', time: '2026-12-08T13:01:07.000Z' }),
      ev('a2', 'assistant', { text: '回归测试通过，正在收尾。', time: '2026-12-08T13:05:00.000Z' }),
    ]
    const grouped = groupConversationRecords(records)
    const display = mergeContinuationTurns(grouped)
    expect(display).toHaveLength(1)
    expect(display[0].ended).toBe(false)

    // 后台 shell 追踪
    const runningShells = collectBackgroundShells(records)
    expect(runningShells).toHaveLength(1)
    expect(runningShells[0]).toMatchObject({ key: 'bash1', taskId: 'b12345', label: 'Run regression suite', phase: 'running' })

    // 即使 ended=true，只要仍有运行中的后台 shell 或子代理，isTurnCompleted 必须为 false
    expect(isTurnCompleted({
      turn: display[0].turn,
      turnIndex: 0,
      totalTurns: 1,
      ended: true,
      results: grouped.results,
      hasLiveActivity: false,
      activeBackgroundShellCount: 1,
    })).toBe(false)
    expect(isTurnCompleted({
      turn: display[0].turn,
      turnIndex: 0,
      totalTurns: 1,
      ended: true,
      results: grouped.results,
      hasLiveActivity: false,
      activeSubagentCount: 1,
    })).toBe(false)

    // 任务进行中（liveHandledByBar=true）渲染：正文全部可见、相邻重复只渲染一次、中间穿插可折叠状态胶囊
    const html = renderToStaticMarkup(createElement(ConversationTurn, {
      turn: display[0].turn,
      results: grouped.results,
      root: '/workspace/claude/demo',
      connected: true,
      completed: false,
      liveHandledByBar: true,
      messageFor: (e: Event) => deliveryMessage(e.text, e.cwd, '/workspace/claude/demo'),
      open: vi.fn(),
      openTerminal: vi.fn(),
      nodes: new Map(),
    }))
    expect(html.split('已修改第 1 页，先启动后台回归测试。').length - 1).toBe(1)
    expect(html).toContain('回归测试通过，正在收尾。')
    expect(html).toContain('chat-inline-work')
    expect(html).toContain('后台终端')

    // 收到结束通知后，后台 shell 退出运行态
    const finishedShells = collectBackgroundShells([
      ...records,
      ev('n1', 'agent', { agent: { key: 'bash1', record: 'notice', taskId: 'b12345', phase: 'completed' } }),
    ])
    expect(finishedShells[0].phase).toBe('completed')

    // 多段续写最终完成后，之前等待子代理期间的中间播报全部收进「工作过程」，外层只保留最终总结
    const finalRecords: Event[] = [
      ev('u2', 'user', { text: '重做这一部分并三路复核', time: '2026-12-08T14:00:00.000Z' }),
      ev('t_sm', 'start', { tool: 'sm1', name: 'SendMessage', text: 'review', time: '2026-12-08T14:01:00.000Z' }),
      ev('r_sm', 'result', { tool: 'sm1', time: '2026-12-08T14:01:01.000Z' }),
      ev('mid1', 'assistant', { text: 'v4 已构建完成，正在请两位复核人做最后确认。', time: '2026-12-08T14:01:05.000Z' }),
      ev('end1', 'end', { history: 'end_turn', time: '2026-12-08T14:01:06.000Z' }),
      ev('mid2', 'assistant', { text: '数据勾稽复核确认 v4 通过。还在等版式复核人的确认。', time: '2026-12-08T14:03:00.000Z' }),
      ev('end2', 'end', { history: 'end_turn', time: '2026-12-08T14:03:01.000Z' }),
      ev('final1', 'assistant', { text: '这部分已重做完成，三路复核都已通过。', time: '2026-12-08T14:05:00.000Z' }),
      ev('end3', 'end', { history: 'end_turn', time: '2026-12-08T14:05:01.000Z' }),
    ]
    const finalGrouped = groupConversationRecords(finalRecords)
    const finalDisplay = mergeContinuationTurns(finalGrouped)
    expect(finalDisplay).toHaveLength(1)
    expect(finalDisplay[0].ended).toBe(true)
    expect(finalDisplay[0].finalPhaseStartId).toBe('final1')
    const finalPart = partitionTurnBlocks(
      finalDisplay[0].turn.map(event => ({ type: 'event' as const, event })),
      finalGrouped.results,
      finalDisplay[0].finalPhaseStartId,
    )
    expect(finalPart.collapsible).toBe(true)
    expect(blocksContainEvent(finalPart.process, 'mid1')).toBe(true)
    expect(blocksContainEvent(finalPart.process, 'mid2')).toBe(true)
    expect(blocksContainEvent(finalPart.final, 'final1')).toBe(true)
    expect(blocksContainEvent(finalPart.final, 'mid2')).toBe(false)
  })
})

it('恢复使用同一绑定最新的有效游标，允许新日志替换长日志',()=>{
  const small={key:'key',identity:'log',offset:32,records:[ev('u1','user')],savedAt:1}
  const large={...small,offset:8000000,savedAt:2}
  expect(newestCachedTimeline('key',small,large)).toBe(large)
  const rotated={...small,identity:'new',savedAt:3}
  expect(newestCachedTimeline('key',rotated,large)).toBe(rotated)
  expect(newestCachedTimeline('key',small,{...large,key:'other'})).toBe(small)
  expect(newestCachedTimeline('key',small,{...large,offset:-1})).toBe(small)
  expect(newestCachedTimeline('key',small,{...large,records:[null as unknown as Event]})).toBe(small)
  expect(newestCachedTimeline('other',small,large)).toBeUndefined()
})
