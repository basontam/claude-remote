import { describe, expect, it, vi } from 'vitest'
import { ControlOutbox } from '../src/shared/controlIntents'
import { samePermissionMode } from '../src/shared/sessionControls'

describe('ControlOutbox 意图队列与合并防抖', () => {
  it('同字段 150ms 内快速连点按 Last-Write-Wins 合并，跨字段按 mode -> model -> effort 顺序执行', () => {
    let clock = 1000
    const outbox = new ControlOutbox(150, () => clock)
    const key = '1|sid-1|id-1|tok-1'

    // 乱序连续操作：先强度、再连点三次模型、再工作模式
    outbox.enqueue(key, { field: 'effort', value: 'high' })
    clock += 20
    outbox.enqueue(key, { field: 'model', value: 'Sonnet' })
    clock += 20
    outbox.enqueue(key, { field: 'model', value: 'Haiku' })
    clock += 20
    outbox.enqueue(key, { field: 'model', value: 'Opus', displayValue: 'claude-opus-4-6' })
    clock += 20
    outbox.enqueue(key, { field: 'mode', value: 'plan' })

    expect(outbox.hasPending(key)).toBe(true)
    expect(outbox.get().intents.model?.value).toBe('Opus')
    expect(outbox.nextReady(key, true)).toBeUndefined()
    expect(outbox.nextDebounceDelay(key)).toBeGreaterThan(0)

    // 推进到全部防抖到期
    clock += 200
    outbox.promoteReady(key)

    // 第 1 个必须是 mode
    const first = outbox.nextReady(key, true)
    expect(first?.field).toBe('mode')
    expect(first?.value).toBe('plan')
    expect(outbox.begin(first!.id)?.status).toBe('syncing')
    // 同步中不可并发领取下一条
    expect(outbox.nextReady(key, true)).toBeUndefined()
    outbox.complete(first!.id)

    // 第 2 个必须是 model（合并后的最终值 Opus）
    const second = outbox.nextReady(key, true)
    expect(second?.field).toBe('model')
    expect(second?.value).toBe('Opus')
    outbox.begin(second!.id)
    outbox.complete(second!.id)

    // 第 3 个才是 effort
    const third = outbox.nextReady(key, true)
    expect(third?.field).toBe('effort')
    expect(third?.value).toBe('high')
    outbox.begin(third!.id)
    outbox.complete(third!.id)

    expect(outbox.hasPending(key)).toBe(false)
    expect(outbox.nextReady(key, true)).toBeUndefined()
  })

  it('高危 bypassPermissions 缺少 confirmedHighRisk 时拒绝入队', () => {
    const outbox = new ControlOutbox(0)
    const key = '1|sid|id|tok'
    expect(outbox.enqueue(key, { field: 'mode', value: 'bypassPermissions' })).toBeUndefined()
    expect(outbox.hasPending(key)).toBe(false)

    const accepted = outbox.enqueue(key, {
      field: 'mode',
      value: 'bypassPermissions',
      confirmedHighRisk: true,
    })
    expect(accepted?.value).toBe('bypassPermissions')
    expect(accepted?.confirmedHighRisk).toBe(true)
    expect(outbox.hasPending(key)).toBe(true)
  })

  it('同步中途用户再次修改同字段时，旧回执或旧失败不覆盖新意图', () => {
    let clock = 5000
    const outbox = new ControlOutbox(0, () => clock)
    const key = '1|sid|id|tok'

    const first = outbox.enqueue(key, { field: 'model', value: 'Opus' })!
    outbox.begin(first.id)

    // 旧请求尚未回来，用户改选 Sonnet
    clock += 50
    const second = outbox.enqueue(key, { field: 'model', value: 'Sonnet' })!
    expect(outbox.get().intents.model?.value).toBe('Sonnet')

    // 旧请求失败不应把 Sonnet 标为失败
    outbox.fail(first.id, '旧请求超时')
    expect(outbox.get().intents.model?.id).toBe(second.id)
    expect(outbox.get().intents.model?.status).toBe('queued')
    expect(outbox.failedIntents(key)).toEqual([])

    // 紧接着应自动排空新意图 Sonnet
    const next = outbox.nextReady(key, true)
    expect(next?.id).toBe(second.id)
    outbox.begin(next!.id)
    outbox.complete(next!.id)
    expect(outbox.hasPending(key)).toBe(false)
  })

  it('忙碌态阻断排空但不丢弃意图；失败后支持重试与撤销；切连接立即作废', () => {
    const outbox = new ControlOutbox(0)
    const keyA = '1|sid|id|tok-a'
    const keyB = '1|sid|id|tok-b'
    const listener = vi.fn()
    const unsubscribe = outbox.subscribe(listener)

    const item = outbox.enqueue(keyA, { field: 'mode', value: 'acceptEdits' })!
    // 忙碌态 canRun=false，等待队列保留
    expect(outbox.nextReady(keyA, false)).toBeUndefined()
    expect(outbox.hasPending(keyA)).toBe(true)

    // 空闲后开始执行并模拟失败 + 误落高危标记
    expect(outbox.nextReady(keyA, true)?.id).toBe(item.id)
    outbox.begin(item.id)
    outbox.fail(item.id, '切换中断', true)
    expect(outbox.hasPending(keyA)).toBe(false)
    expect(outbox.failedIntents(keyA)).toHaveLength(1)
    expect(outbox.failedIntents(keyA)[0].landedOnHighRisk).toBe(true)

    // 重试恢复入队
    expect(outbox.retry('mode')).toBe(true)
    expect(outbox.failedIntents(keyA)).toEqual([])
    expect(outbox.hasPending(keyA)).toBe(true)

    // 撤销移除该字段意图
    outbox.dismiss('mode')
    expect(outbox.hasPending(keyA)).toBe(false)

    // 切换连接立即作废所有旧连接意图
    outbox.enqueue(keyA, { field: 'effort', value: 'low' })
    outbox.reset(keyB)
    expect(outbox.hasPending(keyA)).toBe(false)
    expect(outbox.hasPending(keyB)).toBe(false)
    expect(listener).toHaveBeenCalled()
    unsubscribe()
  })

  it('default 与 manual 视为等价权限模式', () => {
    expect(samePermissionMode('default', 'manual')).toBe(true)
    expect(samePermissionMode('manual', 'default')).toBe(true)
    expect(samePermissionMode('plan', 'plan')).toBe(true)
    expect(samePermissionMode('plan', 'auto')).toBe(false)
    expect(samePermissionMode(undefined, 'manual')).toBe(false)
  })
})
