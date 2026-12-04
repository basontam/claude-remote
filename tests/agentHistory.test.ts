import { describe, expect, it } from 'vitest'
import { linkAgentPage, type AgentHistory } from '../src/main/agentHistory'
import type { AgentPhase, ConversationEvent } from '../src/shared/conversation'

const state = (): AgentHistory => ({ agents: new Map(), agentStops: new Set(), pendingAgentNotices: new Map(), pendingAgentUpdates: new Map() })
const row = (id: string, fields: Partial<ConversationEvent>): ConversationEvent =>
  ({ id, kind: 'agent', time: '', cwd: '', text: '', ...fields })
const spawn = (key: string) => row(key, { agent: { key, record: 'spawn', phase: 'queued' } })
const launch = (key: string, childId: string) => row(key + ':launch', { agent: { key, childId, record: 'update', phase: 'running' } })
const notice = (taskId: string, phase: AgentPhase, key = '') =>
  row(taskId + ':' + phase, { agent: { key, taskId, record: 'notice', phase } })

describe('父会话子任务状态关联', () => {
  it('使用同一父会话的子 ID 解析缺工具 ID 或来自续跑工具的结果', () => {
    const capture = state()
    linkAgentPage(capture, [spawn('first'), launch('first', 'child1'), spawn('second'), launch('second', 'child2')])
    const updates = linkAgentPage(capture, [notice('child1', 'completed'), notice('child2', 'failed', 'continue_tool')])
    expect(updates.map(e => [e.agent?.key, e.agent?.phase])).toEqual([['first', 'completed'], ['second', 'failed']])
    expect(linkAgentPage(capture, [notice('child2', 'stopped', 'first')])).toEqual([])
    expect(linkAgentPage(state(), [notice('child1', 'completed')])).toEqual([])
  })

  it('分页晚关联时补发通知，重复使用的子 ID 需要明确工具归属', () => {
    const capture = state()
    const ended = notice('child1', 'completed')
    expect(linkAgentPage(capture, [ended])).toEqual([])
    const linked = linkAgentPage(capture, [spawn('first'), launch('first', 'child1')])
    expect(linked.map(e => e.id)).toEqual(['first', 'first:launch', ended.id])
    expect(linked.at(-1)).toMatchObject({ id: ended.id, agent: { key: 'first', phase: 'completed' } })
    expect(linkAgentPage(capture, [])).toEqual([])
    linkAgentPage(capture, [spawn('second'), launch('second', 'child1')])
    expect(linkAgentPage(capture, [notice('child1', 'stopped')])).toEqual([])
    expect(linkAgentPage(capture, [notice('child1', 'stopped', 'second')])[0].agent?.key).toBe('second')
  })

  it('只接受有对应 TaskStop 调用并成功返回的停止回执', () => {
    const capture = state()
    linkAgentPage(capture, [spawn('first'), launch('first', 'child1')])
    const stopReq = row('control', { kind: 'start', tool: 'stop_tool', name: 'TaskStop' })
    const stop = row('result', { kind: 'result', tool: 'stop_tool', stoppedAgentTask: 'child1' })
    expect(linkAgentPage(capture, [stop])).toEqual([stop])
    expect(linkAgentPage(capture, [stopReq])[1].agent).toMatchObject({ key: 'first', phase: 'stopped' })
    expect(linkAgentPage(capture, [{ ...stop, failed: true }])).toHaveLength(1)
    expect(linkAgentPage(capture, [stop])[1].agent).toMatchObject({ key: 'first', phase: 'stopped' })
  })

  it('无子 ID 的工具结果只作用于已知 Agent 或 Task', () => {
    const capture = state()
    linkAgentPage(capture, [spawn('first')])
    const task = row('result1', { kind: 'result', tool: 'first', failed: true, agentPhase: 'stopped' })
    const other = row('result2', { kind: 'result', tool: 'other', agentPhase: 'completed' })
    expect(linkAgentPage(capture, [task, other])).toEqual([
      { ...task, id: 'agent-result:result1', kind: 'agent', agent: { key: 'first', record: 'update', phase: 'stopped', result: '' } }, other,
    ])
  })

  it('先到的通知与结果跨两次前翻补到同一 spawn，并保留可打开的子 ID', () => {
    const capture = state()
    const completed = notice('child1', 'completed')
    const toolOnly = notice('', 'running', 'first')
    const raw = row('raw-result', { kind: 'result', tool: 'first', text: '工具回执' })
    expect(linkAgentPage(capture, [completed, toolOnly, raw])).toEqual([raw])
    expect(linkAgentPage(capture, [launch('first', 'child1')])).toEqual([])

    const linked = linkAgentPage(capture, [spawn('first')])
    expect(linked.map(e => [e.id, e.agent?.key])).toEqual([
      ['first', 'first'], ['agent-result:raw-result', 'first'], ['first:launch', 'first'],
      [completed.id, 'first'], [toolOnly.id, 'first'],
    ])
    expect(linked.find(e => e.agent?.childId)?.agent?.childId).toBe('child1')
    expect(capture.agents.get('first')).toBe('child1')
    expect(linkAgentPage(capture, [])).toEqual([])
  })
})
