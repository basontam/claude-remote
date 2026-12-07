import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// vi.mock 会被提升到 import 之前，工厂里引用的变量必须用 vi.hoisted 声明
const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())

vi.mock('electron', () => ({
  app: { on: vi.fn() },
  ipcMain: {
    handle: (channel: string, fn: (...args: any[]) => any) => { handlers.set(channel, fn) },
    removeHandler: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
}))
const clearPendingApprovals = vi.hoisted(() => vi.fn())
vi.mock('../src/main/floatingBall', () => ({
  clearPendingApprovals,
  pushBallEvent: vi.fn(),
  getFloatingBallWindow: () => null,
}))

import { bindManagedContext, receiveVerifiedContext, reconcileRemoteIdle, setupClaudeMonitorIPC, REMOTE_STALE_MS, REMOTE_BIND_GRACE_MS } from '../src/main/claudeMonitor'
import type { RemoteAttach } from '../src/main/remoteAttach'

const statusJson = JSON.stringify({
  v: 1, kind: 'status', sid: 'sess-123', host: 'srv01', cwd: '/home/u/proj', ts: 1,
  model: 'claude-opus-5',
  ctx: { used_pct: 42.5, size: 1000000, input: 2, cache_create: 13046, cache_read: 26351, out_total: 4521 },
  cost: 0.12, limits: { five_hour: { used_pct: 12, resets_at: 1 } },
})

describe('claudeMonitor remote ingest', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    handlers.clear()
    clearPendingApprovals.mockClear()
    setupClaudeMonitorIPC()
  })
  afterEach(async () => {
    for (const id of [7, 8, 9, 10, 11, 12, 13, 14]) {
      await handlers.get('claude:unbind')?.({}, id)
    }
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('ingest creates a remote monitor visible through claude:state', async () => {
    await handlers.get('claude:ingest')!({}, 7, statusJson)
    const st = await handlers.get('claude:state')!({}, 7)
    expect(st.source).toBe('remote')
    expect(st.sessionId).toBe('sess-123')
    expect(st.host).toBe('srv01')
    expect(st.hookUsedPercentage).toBe(42.5)
    expect(st.contextTokens).toBe(39399)
    expect(st.rateLimits.fiveHour.usedPct).toBe(12)
  })

  it('ignores garbage without creating a monitor', async () => {
    await handlers.get('claude:ingest')!({}, 8, 'garbage')
    expect(await handlers.get('claude:state')!({}, 8)).toBeNull()
  })

  it('records a usage snapshot on status', async () => {
    await handlers.get('claude:ingest')!({}, 9, statusJson)
    const hist = await handlers.get('claude:usageHistory')!({}, 9)
    expect(hist.length).toBe(1)
    expect(hist[0].contextTokens).toBe(39399)
    expect(hist[0].costUsd).toBe(0.12)
  })

  it('claude:bind keeps a live remote monitor within the grace window, replaces it afterwards', async () => {
    await handlers.get('claude:ingest')!({}, 10, statusJson)
    const kept = await handlers.get('claude:bind')!({}, 10, 'C:\\proj\\nonexistent-dir-for-test')
    expect(kept.source).toBe('remote')
    expect(kept.sessionId).toBe('sess-123')
    vi.advanceTimersByTime(REMOTE_BIND_GRACE_MS + 1000)
    const replaced = await handlers.get('claude:bind')!({}, 10, 'C:\\proj\\nonexistent-dir-for-test')
    expect(replaced.source).not.toBe('remote')
    expect(replaced.sessionId).toBeNull()
  })

  it('stale remote monitors are dropped by the poll loop', async () => {
    await handlers.get('claude:ingest')!({}, 11, statusJson)
    vi.advanceTimersByTime(REMOTE_STALE_MS + 2000)
    expect(await handlers.get('claude:state')!({}, 11)).toBeNull()
  })

  it('fresh remote monitors survive the poll loop', async () => {
    await handlers.get('claude:ingest')!({}, 12, statusJson)
    vi.advanceTimersByTime(5000)
    expect((await handlers.get('claude:state')!({}, 12)).sessionId).toBe('sess-123')
  })

  it('a remote session going busy does not clear pending local approvals', async () => {
    await handlers.get('claude:ingest')!({}, 13, JSON.stringify({ v: 1, kind: 'prompt', sid: 'sess-9', host: 'h', cwd: '', ts: 0 }))
    vi.advanceTimersByTime(2000)
    expect(clearPendingApprovals).not.toHaveBeenCalled()
  })

  it('records a snapshot for any usage-bearing payload, not only status', async () => {
    await handlers.get('claude:ingest')!({}, 14, JSON.stringify({ ...JSON.parse(statusJson), kind: 'stop' }))
    const hist = await handlers.get('claude:usageHistory')!({}, 14)
    expect(hist.length).toBe(1)
  })

  it('setActivePane stores the id; non-numbers are ignored', async () => {
    await handlers.get('claude:setActivePane')!({}, 7)
    expect(await handlers.get('claude:getActivePane')!({})).toBe(7)
    await handlers.get('claude:setActivePane')!({}, 'x' as any)
    expect(await handlers.get('claude:getActivePane')!({})).toBe(7)
    await handlers.get('claude:setActivePane')!({}, 12)
    expect(await handlers.get('claude:getActivePane')!({})).toBe(12)
  })

  it('按采样时间接纳归零、缺失和下一次非零；同一旧 hook 不重复计数', () => {
    const send = (data:unknown) => handlers.get('claude:ingest')!({},7,JSON.stringify(data))
    const state = () => handlers.get('claude:state')!({},7)
    const base = {...JSON.parse(statusJson),kind:'pre_tool',tool:'Bash',sample_ts:10,ts:11}
    send(base)
    send({...base,ts:13,sample_ts:12,status_ctx:{used_pct:0,input:0,cache_read:0,cache_create:0}})
    send(base)
    expect(state()).toMatchObject({hookUsedPercentage:0,contextTokens:0,toolUseCount:2})
    send({...base,ts:14})
    expect(state().hookUsedPercentage).toBe(0)
    send({...base,sample_ts:15,ts:16,ctx:{}})
    expect(state().remoteContext.percent).toBeNull()
    send({...base,ts:19,sample_ts:18,ctx:{used_pct:36}})
    expect(state().hookUsedPercentage).toBe(36)
  })

  it('接回后只读状态可创建 monitor；拒绝旧连接和晚到的 OSC，断开后清空', () => {
    const lifetime = new AbortController()
    const sample = {id:908,token:'a'.repeat(32),identity:'42:$1:90',host:'qa',sid:'s',
      generation:'42:900',percent:0,sampledAt:40000,source:'screen' as const}
    const client = {target:{host:sample.host,claudeSessionId:sample.sid},lifetime,
      status:{phase:'connected',identity:sample.identity,clientToken:sample.token}}
    bindManagedContext(8,sample.id,client as RemoteAttach)
    const state = () => handlers.get('claude:state')!({},8)
    try {
      receiveVerifiedContext({...sample,source:'status',percent:100,sampledAt:30000})
      expect(state().hookUsedPercentage).toBe(100)
      receiveVerifiedContext(sample)
      expect(state().hookUsedPercentage).toBe(0)
      expect(handlers.get('claude:state')!({},908)).toBeNull()
      const frame={v:1,sid:'s',host:'container',connection:sample.token,kind:'stop',ts:60,sample_ts:30,ctx:{used_pct:100}}
      handlers.get('claude:ingest')!({},8,JSON.stringify(frame))
      receiveVerifiedContext({...sample,token:'b'.repeat(32),percent:99,sampledAt:65000})
      receiveVerifiedContext({...sample,percent:100,sampledAt:35000})
      expect(state().hookUsedPercentage).toBe(0)
      receiveVerifiedContext({...sample,percent:null,sampledAt:70000})
      expect(state().remoteContext.percent).toBeNull()
      handlers.get('claude:ingest')!({},8,JSON.stringify({...frame,sample_ts:71,ts:72,ctx:{used_pct:24}}))
      expect(state().hookUsedPercentage).toBe(24)
      client.status.phase='paused'
      vi.advanceTimersByTime(1000)
      expect(state()).toBeNull()
      receiveVerifiedContext(sample)
      expect(state()).toBeNull()
    } finally { lifetime.abort() }
  })

  it('OSC Stop 丢失时，权威空闲观测可立即清除残留 working 状态，且不误清晚于观测的新回合', () => {
    const lifetime = new AbortController()
    const token = 'c'.repeat(32)
    const client = {
      target: { host: 'srv01', claudeSessionId: 'sess-idle' },
      lifetime,
      status: { phase: 'connected', identity: '10:$1:1', clientToken: token },
    }
    bindManagedContext(9, 909, client as RemoteAttach)
    const state = () => handlers.get('claude:state')!({}, 9)
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'))
      handlers.get('claude:ingest')!({}, 9, JSON.stringify({
        v: 1, kind: 'pre_tool', tool: 'Bash', sid: 'sess-idle', host: 'srv01', cwd: '/w', ts: 10, connection: token,
      }))
      expect(state()).toMatchObject({ isWorking: true, currentTool: 'Bash' })
      // 观测发起时间早于工作事件 -> 不清除
      reconcileRemoteIdle(client as RemoteAttach, Date.now() - 500)
      expect(state().isWorking).toBe(true)

      // 期间收到纯 status 心跳不应阻断空闲收敛
      vi.setSystemTime(new Date('2026-01-01T00:00:03.000Z'))
      const idleObservedAt = Date.now()
      vi.setSystemTime(new Date('2026-01-01T00:00:04.000Z'))
      handlers.get('claude:ingest')!({}, 9, JSON.stringify({
        v: 1, kind: 'status', sid: 'sess-idle', host: 'srv01', cwd: '/w', ts: 12, sample_ts: 12, connection: token,
        ctx: { used_pct: 20, size: 200000, input: 100, cache_create: 0, cache_read: 0, out_total: 10 },
      }))
      reconcileRemoteIdle(client as RemoteAttach, idleObservedAt)
      expect(state()).toMatchObject({ isWorking: false, currentTool: null })
      expect(state().remoteControl?.phase).toBe('idle')
      expect(state().remoteControl?.activityKind).toBe('stop')
    } finally { lifetime.abort() }
  })
})
