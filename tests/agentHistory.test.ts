import { describe, expect, it } from 'vitest'
import { linkAgentPage, seedKnownShell, type AgentHistory } from '../src/main/agentHistory'
import { collectKnownAgentHints, type AgentPhase, type ConversationEvent } from '../src/shared/conversation'

const state = (): AgentHistory => ({ agents: new Map(), agentStops: new Set(), pendingAgentNotices: new Map(), pendingAgentUpdates: new Map() })
const row = (id: string, fields: Partial<ConversationEvent>): ConversationEvent =>
  ({ id, kind: 'agent', time: '', cwd: '', text: '', ...fields })
const spawn = (key: string) => row(key, { agent: { key, record: 'spawn', phase: 'queued' } })
const launch = (key: string, childId: string) => row(key + ':launch', { agent: { key, childId, record: 'update', phase: 'running' } })
const notice = (taskId: string, phase: AgentPhase, key = '') =>
  row(taskId + ':' + phase, { agent: { key, taskId, record: 'notice', phase } })

describe('父会话子任务状态关联', () => {
  const timestamp = (minute: number) => new Date(Date.UTC(2026, 11, 14, 0, minute)).toISOString()
  const resume = (key: string, minute: number) => row(key + ':agent', { time: timestamp(minute),
    agent: { key, childId: 'same', record: 'spawn', phase: 'running' } })
  const finished = (minute: number, key = '') => ({ ...notice('same', 'completed', key), id: 'done-' + minute, time: timestamp(minute) })

  it('按时间分别归属先到的多条完成通知，保留最新一次未结束的后台运行', () => {
    const capture = state()
    expect(linkAgentPage(capture, [finished(8), finished(2), finished(5, 'foreign')])).toEqual([])
    expect(linkAgentPage(capture, [resume('live', 10)])).toHaveLength(1)
    const page = linkAgentPage(capture, [resume('a', 1), resume('b', 4), resume('c', 7)])
    expect(page.filter(e => e.agent?.record === 'notice').map(e => e.agent?.key)).toEqual(['c', 'a', 'b'])
    expect(linkAgentPage(capture, [{ ...finished(8), time: timestamp(11) }])[0].agent?.key).toBe('c')
    expect(linkAgentPage(capture, [finished(12, 'a')])[0].agent?.key).toBe('a')
    expect(linkAgentPage(capture, [finished(13, 'other')])[0].agent?.key).toBe('live')
  })

  it('相同启动时间、缺时间、早于运行或子任务冲突时不猜测归属', () => {
    const capture = state()
    linkAgentPage(capture, [resume('a', 4), resume('b', 4), spawn('c'), launch('c', 'different')])
    expect(linkAgentPage(capture, [finished(5), finished(6, 'c'), finished(2), notice('same', 'failed')])).toEqual([])
    expect(linkAgentPage(capture, [finished(7, 'b')])[0].agent?.key).toBe('b')
  })

  it('使用同一父会话的子 ID 解析缺工具 ID 或来自续跑工具的结果', () => {
    const capture = state()
    linkAgentPage(capture, [spawn('first'), launch('first', 'child1'), spawn('second'), launch('second', 'child2')])
    const updates = linkAgentPage(capture, [notice('child1', 'completed'), notice('child2', 'failed', 'continue_tool')])
    expect(updates.map(e => [e.agent?.key, e.agent?.phase])).toEqual([['first', 'completed'], ['second', 'failed']])
    expect(linkAgentPage(capture, [notice('child2', 'stopped', 'first')])).toEqual([])
    expect(linkAgentPage(state(), [notice('child1', 'completed')])).toEqual([])
  })

  it('旧完成通知不能结束复用子会话 ID 的续跑', () => {
    const capture = state()
    const old = { ...notice('child','completed','old'), time:'2026-12-11T14:05:47Z' }
    const resumed = { ...spawn('new'), time:'2026-12-11T14:53:41Z' }
    expect(linkAgentPage(capture,[old])).toEqual([])
    expect(linkAgentPage(capture,[resumed,launch('new','child')])).toHaveLength(2)
    expect(linkAgentPage(capture,[old])).toEqual([])
    const done = { ...notice('child','completed','new'), time:'2026-12-11T15:14:39Z' }
    expect(linkAgentPage(capture,[done])).toEqual([done])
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

  it('后台 Bash 终端完成通知透传为 shell-notice 不被吞掉，且不污染子智能体列表；SendMessage 恢复的子智能体正常关联完成', () => {
    const capture = state()
    const bashStart = row('b1', { kind: 'start', tool: 'toolu_bash_bg', name: 'Bash', background: true, text: 'pytest' })
    const bashRes = row('b2', { kind: 'result', tool: 'toolu_bash_bg', backgroundTaskId: 'bg_shell_99' })
    const shellDone = row('b3', {
      agent: { key: 'toolu_bash_bg', taskId: 'bg_shell_99', record: 'notice', phase: 'completed', activity: 'Background command "pytest" completed (exit code 0)' },
    })
    const out = linkAgentPage(capture, [bashStart, bashRes, shellDone])
    expect(out.filter(e => e.kind === 'agent')).toEqual([])
    expect(out.find(e => e.kind === 'shell-notice')).toMatchObject({
      kind: 'shell-notice',
      shellNotice: { key: 'toolu_bash_bg', taskId: 'bg_shell_99', phase: 'completed' },
    })

    // SendMessage 恢复既有子智能体（同时有 start(SendMessage)、agent(spawn) 与 result）：
    // 必须保留原始 result 供 isTurnCompleted 配对，且不影响子智能体 running -> completed 状态流转
    const smStart = row('sm0', { kind: 'start', tool: 'toolu_resume_1', name: 'SendMessage', text: 'SendMessage' })
    const resumed = row('r1:agent', { agent: { key: 'toolu_resume_1', childId: 'agent_c1', record: 'spawn', phase: 'running', name: 'Resuming agent c1' } })
    const smResult = row('r1', { kind: 'result', tool: 'toolu_resume_1', text: '{"success":true}' })
    const resumedDone = notice('agent_c1', 'completed', 'toolu_resume_1')
    const out2 = linkAgentPage(capture, [smStart, resumed, smResult, resumedDone])
    expect(out2.find(e => e.kind === 'result' && e.tool === 'toolu_resume_1')).toBeDefined()
    expect(out2.filter(e => e.kind === 'agent').map(e => [e.agent?.key, e.agent?.phase])).toEqual([
      ['toolu_resume_1', 'running'],
      ['toolu_resume_1', 'completed'],
    ])

    // 跨分页/重连时未见过 start(SendMessage)，仅靠 `:agent` 派生 spawn 也保留原始 result
    const crossPage = state()
    const resumed2 = row('r2:agent', { agent: { key: 'toolu_resume_2', childId: 'agent_c2', record: 'spawn', phase: 'running', name: 'Resuming agent c2' } })
    const smResult2 = row('r2', { kind: 'result', tool: 'toolu_resume_2', text: '{"success":true}' })
    const outCross = linkAgentPage(crossPage, [resumed2, smResult2])
    expect(outCross.find(e => e.kind === 'result' && e.tool === 'toolu_resume_2')).toBeDefined()
    expect(outCross.filter(e => e.kind === 'agent').map(e => [e.agent?.key, e.agent?.phase])).toEqual([
      ['toolu_resume_2', 'running'],
    ])

    // 缓存恢复场景：仅有未完成的后台 Bash 记录时，collectKnownAgentHints 产出 shell 提示，
    // 主进程 seedKnownShell 后收到补扫完成通知即可转为 shell-notice 自愈
    const cachedRecords = [bashStart, bashRes]
    expect(collectKnownAgentHints(cachedRecords)).toEqual([
      { key: 'toolu_bash_bg', childId: 'bg_shell_99', active: true, shell: true },
    ])
    const freshCapture = state()
    seedKnownShell(freshCapture, 'toolu_bash_bg', 'bg_shell_99')
    const reconciled = linkAgentPage(freshCapture, [shellDone])
    expect(reconciled).toMatchObject([
      { kind: 'shell-notice', shellNotice: { key: 'toolu_bash_bg', taskId: 'bg_shell_99', phase: 'completed' } },
    ])
    expect(collectKnownAgentHints([...cachedRecords, ...reconciled])).toEqual([])
  })
})
