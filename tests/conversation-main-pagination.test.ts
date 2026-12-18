import { beforeEach, describe, expect, it, vi } from 'vitest'
import { collectKnownAgentHints, mergeEvents, type ConversationEvent, type TranscriptPage } from '../src/shared/conversation'
import type { RemoteAttach } from '../src/main/remoteAttach'
import { onSessionCwdObserved, readEarlierTranscript, readSubagentTranscript, readTranscript } from '../src/main/conversation'

type Request = Record<string, unknown>
type Reply = TranscriptPage & { sample?: unknown; sampling?: 'start'|'end'|'waiting' }
const transport = vi.hoisted(() => vi.fn<(request: Request) => Promise<Reply>>())
vi.mock('../src/main/transcriptReader', () => ({
  readLivePage: async (_client: unknown, _host: string, _key: string, request: Request) =>
    ({ stdout: JSON.stringify(await transport(request)) }),
  readHistoryPage: async (_client: unknown, _host: string, _key: string, request: Request) =>
    ({ stdout: JSON.stringify(await transport(request)) }),
}))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  return { execFile: Object.assign(vi.fn(), {
    [promisify.custom]: (_file: string, args: string[]) => {
      const request = JSON.parse(Buffer.from(args.at(-1)!.split(' ').at(-1)!, 'base64').toString())
      const input = { on: () => input, end: vi.fn() }
      return Object.assign(transport(request).then(page => ({ stdout: JSON.stringify(page) })), { child: { stdin: input } })
    },
  }) }
})
vi.mock('../src/main/remoteAttach', () => ({ quote: (s: string) => s, sshArgs: () => [], sshExecutable: 'ssh' }))
vi.mock('../src/main/config', () => ({ loadConfig: () => ({ claudeConfigDirs: { host: '/fixture/config' } }) }))

const root = '/opt/claude-code/workspace/fixture'
const sid = '59e4f839-07c9-404d-890d-b718af553170'
const identity = '10:20'
const connect = () => ({ target: { host: 'host', claudeSessionId: sid, root },
  status: { phase: 'connected', identity: '9:$4:2', clientToken: 'live' }, lifetime: new AbortController(),
}) as RemoteAttach
const event = (id: string, fields: Partial<ConversationEvent>): ConversationEvent =>
  ({ id, kind: 'agent', time: '', cwd: root, text: '', ...fields })
const spawn = event('spawn', { agent: { key: 'tool-a', record: 'spawn', phase: 'queued' } })
const launch = event('launch', { agent: { key: 'tool-a', record: 'update', childId: 'child-a', phase: 'running' } })
const notice = event('notice', { agent: { key: '', taskId: 'child-a', record: 'notice', phase: 'completed' } })
const tail = (fields: Partial<Reply> = {}): Reply => ({ identity, offset: 300, reset: true, more: false, before: 200, events: [], ...fields })
const earlier = (fields: Partial<Reply> = {}): Reply => ({ identity, offset: 200, reset: false, more: false, before: 100, events: [], ...fields })
const pending = () => {
  let resolve!: (value: Reply) => void
  const promise = new Promise<Reply>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => transport.mockReset())

describe('主进程会话前翻', () => {
  it('在原缓存游标补回四条不同工具 ID 的完成通知，重连后不误关第七次续跑', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 0, minute)).toISOString()
    const resume = (i: number) => event(i + ':agent', { time: at(i * 10),
      agent: { key: 'run-' + i, record: 'spawn', childId: 'same', phase: 'running' } })
    const end = (i: number, key: string) => event('agent-notice:' + String(i).repeat(64), { time: at(i * 10 + 5),
      agent: { key, taskId: 'same', record: 'notice', phase: i === 2 ? 'failed' : 'completed' } })
    const cache = [resume(1),resume(2),end(2,'run-2'),resume(3),resume(4),resume(5),end(5,'run-5'),resume(6)]
    const hints = collectKnownAgentHints(cache)
    expect(hints.filter(h => h.active)).toHaveLength(4)
    transport.mockResolvedValueOnce(tail({reset:false, events:[6,4,3,1].map(i => end(i,'foreign-' + i))}))
    const page = await readTranscript(connect(),identity,300,hints)
    expect(page.events.map(e => e.agent?.key)).toEqual(['run-6','run-4','run-3','run-1'])
    const healed = mergeEvents(cache,page)
    expect(collectKnownAgentHints(healed).filter(h => h.active)).toEqual([])
    const reopened = [...healed,resume(7)]
    const older = { ...end(6,'foreign-6'), time: at(75) }
    transport.mockResolvedValueOnce(tail({reset:false,events:[older,end(0,'unknown')]}))
    const replay = await readTranscript(connect(),identity,300,collectKnownAgentHints(reopened))
    expect(replay.events.map(e => e.agent?.key)).toEqual(['run-6'])
    expect(collectKnownAgentHints(mergeEvents(reopened,replay)).filter(h => h.active).map(h => h.key)).toEqual(['run-7'])
  })

  it('接回请求最近一页，前翻补齐结果并且可打开历史子会话', async () => {
    const client = connect()
    transport.mockResolvedValueOnce(tail({ events: [notice, launch] }))
    expect(await readTranscript(client, '', 0)).toMatchObject({ before: 200, offset: 300, events: [] })
    expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({ identity: '', offset: 0, recent: true }))
    await expect(readSubagentTranscript(client, 'tool-a', 'child-a', '', 0)).rejects.toThrow('尚未在当前主会话中确认')

    transport.mockResolvedValueOnce(earlier({ events: [spawn] }))
    const page = await readEarlierTranscript(client, identity, 200)
    expect(transport).toHaveBeenLastCalledWith({ sid, config: '/fixture/config', root, identity, before: 200, historyTurns: 3, turnBoundary: true, compactHistory: true })
    expect(page.events).toEqual([spawn, launch, { ...notice, agent: { ...notice.agent, key: 'tool-a' } }])
    transport.mockResolvedValueOnce(tail({ identity: '11:22', before: undefined }))
    expect(await readSubagentTranscript(client, 'tool-a', 'child-a', '', 0)).toMatchObject({ identity: '11:22' })
    expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({ sid, childId: 'child-a', tool: 'tool-a' }))
  })

  it.each([true, false])('前翻先完成=%s 时，实时快照基线及下一次追尾游标仍然正确', async earlierFirst => {
    const client = connect()
    const sample = { edge: 'start', event: 'user-1', root, directory: 'working', files: { 'file.txt': 'v1' } }
    transport.mockResolvedValueOnce(tail({ events: [event('user-1', { kind: 'user' })], sample }))
    await readTranscript(client, '', 0)
    const oldReply = pending(), liveReply = pending()
    transport.mockReturnValueOnce(oldReply.promise).mockReturnValueOnce(liveReply.promise)
    const old = readEarlierTranscript(client, identity, 200)
    const live = readTranscript(client, identity, 300)
    expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({ identity, offset: 300, pending: true, pendingCwd: root, recent: true }))
    const oldPage = earlier({ events: [spawn, launch], sample: { ...sample, event: 'old-user', files: {} } })
    const livePage = tail({ reset: false, before: undefined, offset: 380, events: [event('finished', { kind: 'end' }), notice],
      sample: { ...sample, edge: 'end', files: { 'file.txt': 'v2' } } })
    if (earlierFirst) {
      oldReply.resolve(oldPage)
      await old
      liveReply.resolve(livePage)
    } else {
      liveReply.resolve(livePage)
      await live
      oldReply.resolve(oldPage)
    }
    const [oldResult, liveResult] = await Promise.all([old, live])
    expect(oldResult).not.toHaveProperty('sample')
    expect(liveResult.events).toContainEqual(expect.objectContaining({ kind: 'net', snapshotMessage: 'user-1',
      changes: [{ path: 'file.txt', state: '修改' }] }))
    expect((earlierFirst ? liveResult : oldResult).events).toContainEqual(expect.objectContaining({ id: notice.id,
      agent: expect.objectContaining({ key: 'tool-a', phase: 'completed' }) }))
    transport.mockResolvedValueOnce(tail({ offset: 380, reset: false, before: undefined }))
    await readTranscript(client, identity, 380)
    expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 380, pending: false }))
  })

  it('无效或其他身份的前翻请求不会启动 SSH，错误响应不会改变子会话归属', async () => {
    const client = connect()
    transport.mockResolvedValueOnce(tail())
    await readTranscript(client, '', 0)
    for (const before of [0, -1, 1.5, 301, Infinity]) await expect(readEarlierTranscript(client, identity, before)).rejects.toThrow()
    await expect(readEarlierTranscript(client, 'stale', 200)).rejects.toThrow()
    expect(transport).toHaveBeenCalledTimes(1)
    for (const invalid of [earlier({ identity: 'replaced' }), earlier({ reset: true }), earlier({ before: 200 }), earlier({ offset: 199 })]) {
      transport.mockResolvedValueOnce({ ...invalid, events: [spawn, launch] })
      await expect(readEarlierTranscript(client, identity, 200)).rejects.toThrow()
    }
    await expect(readSubagentTranscript(client, 'tool-a', 'child-a', '', 0)).rejects.toThrow('尚未在当前主会话中确认')
    expect(transport).toHaveBeenCalledTimes(5)
  })

  it.each(['同指纹重置', '重新接回'])('%s后拒绝在途的旧前翻响应', async change => {
    const client = connect()
    transport.mockResolvedValueOnce(tail())
    await readTranscript(client, '', 0)
    const reply = pending()
    transport.mockReturnValueOnce(reply.promise)
    const old = readEarlierTranscript(client, identity, 200)
    if (change === '同指纹重置') {
      transport.mockResolvedValueOnce(tail({ offset: 90, before: 0 }))
      await readTranscript(client, identity, 300)
    } else client.status = { ...client.status, clientToken: 'replacement' }
    reply.resolve(earlier({ events: [spawn, launch] }))
    await expect(old).rejects.toThrow('会话记录已更换')
    await expect(readSubagentTranscript(client, 'tool-a', 'child-a', '', 0)).rejects.toThrow('尚未在当前主会话中确认')
  })

  it('未绑定同步目录时从会话日志提取最新有效 cwd 通知目录发现', async () => {
    const observed: Array<{ client: RemoteAttach; cwd: string }> = []
    onSessionCwdObserved((c, cwd) => observed.push({ client: c, cwd }))
    try {
      const unbound = {
        target: { host: 'host', claudeSessionId: sid, attachmentRoot: null },
        status: { phase: 'connected', identity: '9:$4:2', clientToken: 'live' },
        lifetime: new AbortController(),
      } as RemoteAttach
      transport.mockResolvedValueOnce(tail({
        events: [
          event('u1', { kind: 'user', cwd: '/workspace/claude/budget_2027', text: 'hi' }),
          event('a1', { kind: 'assistant', cwd: '/workspace/claude/sp&c遗留问题探索', text: 'ok' }),
        ],
      }))
      await readTranscript(unbound, '', 0)
      expect(observed).toEqual([{ client: unbound, cwd: '/workspace/claude/sp&c遗留问题探索' }])
    } finally {
      onSessionCwdObserved(() => {})
    }
  })

  it('冷启动或重连命中缓存游标时补种已知子智能体并触发一次终态对账，不丢弃完成通知', async () => {
    const client = connect()
    transport.mockResolvedValueOnce(tail({ reset: false, before: undefined, offset: 380, events: [notice] }))
    const first = await readTranscript(client, identity, 300, [
      { key: 'tool-a', childId: 'child-a', active: true },
      { key: 'tool-done', childId: 'child-done' },
    ])
    expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({
      identity,
      offset: 300,
      reconcileAgents: [{ key: 'tool-a', childId: 'child-a' }],
    }))
    expect(first.events).toEqual([{ ...notice, agent: { ...notice.agent, key: 'tool-a' } }])

    // 已缓存的已完成子智能体也已补种映射，可直接打开其子会话记录
    transport.mockResolvedValueOnce(tail({ identity: '11:22', before: undefined }))
    expect(await readSubagentTranscript(client, 'tool-done', 'child-done', '', 0)).toMatchObject({ identity: '11:22' })

    // 同一连接后续轮询不再重复对账，除非显式 forceReconcile
    transport.mockResolvedValueOnce(tail({ reset: false, before: undefined, offset: 380, events: [] }))
    await readTranscript(client, identity, 380, [{ key: 'tool-a', childId: 'child-a', active: true }])
    expect(transport.mock.calls.at(-1)?.[0]).not.toHaveProperty('reconcileAgents')

    transport.mockResolvedValueOnce(tail({ reset: false, before: undefined, offset: 380, events: [] }))
    await readTranscript(client, identity, 380, [{ key: 'tool-a', childId: 'child-a', active: true }], true)
    expect(transport.mock.calls.at(-1)?.[0]).toMatchObject({ reconcileAgents: [{ key: 'tool-a', childId: 'child-a' }] })
  })
})

it('轮末先返回正文，稍后补入文件变化，不将结果带入新轮次',async()=>{
  for(const switched of [false,true]){
    const client=connect()
    const sample={root,directory:'test',files:{},event:'u',edge:'start'}
    transport.mockResolvedValueOnce(tail({events:[event('u',{kind:'user'})],sampling:'start'}))
    await readTranscript(client,'',0)
    transport.mockResolvedValueOnce(tail({reset:false,sample}))
    await readTranscript(client,identity,300)
    transport.mockResolvedValueOnce(tail({reset:false,offset:400,events:[event('e',{kind:'end'})],sampling:'end'}))
    expect((await readTranscript(client,identity,300)).events.map(e=>e.kind)).toEqual(['end'])
    expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({asyncSamples:true,pending:true}))
    transport.mockResolvedValueOnce(tail({reset:false,offset:400,sampling:'waiting'}))
    await readTranscript(client,identity,400)
    transport.mockResolvedValueOnce(tail({reset:false,offset:400,sample:{...sample,edge:'end',event:'e'},
      events:switched?[event('u2',{kind:'user'})]:[]}))
    expect((await readTranscript(client,identity,400)).events.map(e=>e.id)).toEqual(switched?['u2']:['net:u'])
    transport.mockResolvedValueOnce(tail({reset:false,offset:400}))
    expect((await readTranscript(client,identity,400)).events).toEqual([])
    expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({pending:false}))
  }
})
