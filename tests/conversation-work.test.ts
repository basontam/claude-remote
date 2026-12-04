import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ConversationEvent as Event } from '../src/shared/conversation'
import ConversationTurn from '../src/renderer/components/ConversationTurn'
import { deliveryMessage } from '../src/renderer/components/fileReference'
import {
  blocksContainEvent,
  formatWorkDuration,
  groupConversationRecords,
  isTurnCompleted,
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
})
