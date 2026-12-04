import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LifecycleSample } from '../src/main/lifecycleQuota'
import { PublishedQuotas } from '../src/main/publishedQuotas'
import { selectRemoteQuotaWindow, type RemoteQuotaReading, type RemoteQuotaWindow } from '../src/shared/remoteQuota'

const now = Date.UTC(2026, 11, 1, 12)
const firstHost = 'first.invalid'
const secondHost = 'second.invalid'
const binding = 'a'.repeat(64)
const anotherBinding = 'b'.repeat(64)
const base = (host: string): RemoteQuotaReading => ({ host, status: 'pending', fiveHour: null, sevenDay: null, reason: null })
const window = (remainingPercent: number, sampledAt = now - 1000): RemoteQuotaWindow => ({
  remainingPercent, sampledAt, resetsAt: (now + 3600000) / 1000, source: '服务器快照',
})
const sample = (fiveHour: RemoteQuotaWindow | null, sevenDay: RemoteQuotaWindow | null): LifecycleSample => ({
  binding, matched: true, fiveHour, sevenDay,
})

describe('发布额度缓存（离线）', () => {
  let directory: string
  const cacheFile = (host: string) => join(directory, createHash('sha256').update(host).digest('hex') + '.json')

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ttmux-published-quota-test-'))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })

  it('同一绑定的不同宿主分别查询、通知及落盘', async () => {
    const first = sample(window(0), window(82))
    const second = sample(window(100), window(9))
    const fetch = vi.fn(async (host: string) => host === firstHost ? first : second)
    const changed = vi.fn()
    const cache = new PublishedQuotas(fetch, changed, () => directory)

    const firstRead = cache.refresh(firstHost)
    const emptySecond = base(secondHost)
    expect(cache.merge(emptySecond)).toBe(emptySecond)
    const secondRead = cache.refresh(secondHost)
    expect(secondRead).not.toBe(firstRead)
    await Promise.all([firstRead, secondRead])

    expect(fetch.mock.calls).toEqual([[firstHost], [secondHost]])
    expect(changed.mock.calls.map(([host]) => host).sort()).toEqual([firstHost, secondHost])
    expect(cache.merge(base(firstHost))).toMatchObject({ fiveHour: first.fiveHour, sevenDay: first.sevenDay })
    expect(cache.merge(base(secondHost))).toMatchObject({ fiveHour: second.fiveHour, sevenDay: second.sevenDay })
    expect(JSON.parse(await readFile(cacheFile(firstHost), 'utf8'))).toMatchObject({ host: firstHost, fiveHour: first.fiveHour })
    expect(JSON.parse(await readFile(cacheFile(secondHost), 'utf8'))).toMatchObject({ host: secondHost, fiveHour: second.fiveHour })
  })

  it('合并在途读取，限制重复刷新，相同快照再次取到时跳过磁盘替换', async () => {
    const published = sample(window(0), window(80))
    let resolveFirst!: (value: LifecycleSample) => void
    const fetch = vi.fn<(host: string) => Promise<LifecycleSample | undefined>>()
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce(sample({ ...published.fiveHour! }, { ...published.sevenDay! }))
      .mockResolvedValueOnce(sample(window(20, now+64000), published.sevenDay))
    const cache = new PublishedQuotas(fetch, vi.fn(), () => directory)

    const first = cache.refresh(firstHost)
    expect(first).toBeDefined()
    expect(cache.refresh(firstHost)).toBe(first)
    expect(cache.refresh(firstHost, true)).toBe(first)
    resolveFirst(published)
    await first
    expect(fetch).toHaveBeenCalledTimes(1)

    const path = cacheFile(firstHost)
    const sentinel = new Date(now - 600000)
    await utimes(path, sentinel, sentinel)
    const originalStat = await stat(path)
    vi.setSystemTime(now + 4999)
    expect(cache.refresh(firstHost, true)).toBeUndefined()
    vi.setSystemTime(now + 5000)
    await cache.refresh(firstHost, true)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect((await stat(path)).mtimeMs).toBe(originalStat.mtimeMs)

    vi.setSystemTime(now + 64999)
    expect(cache.refresh(firstHost)).toBeUndefined()
    vi.setSystemTime(now + 65000)
    await cache.refresh(firstHost)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect((await stat(path)).mtimeMs).not.toBe(originalStat.mtimeMs)
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ fiveHour: { remainingPercent: 20, sampledAt: now+64000 } })
    expect(await readdir(directory)).toEqual([createHash('sha256').update(firstHost).digest('hex') + '.json'])
  })

  it('重启恢复的快照只有历史资格，当前宿主重新核验后才显示实时值', async () => {
    const saved = sample(window(26), window(93))
    const beforeRestart = new PublishedQuotas(vi.fn().mockResolvedValue(saved), vi.fn(), () => directory)
    await beforeRestart.refresh(firstHost)
    expect(selectRemoteQuotaWindow(beforeRestart.merge(base(firstHost)), 'fiveHour', now)?.state).toBe('current')

    let resolveProbe!: (value: LifecycleSample) => void
    let restored!: () => void
    const loaded = new Promise<void>(resolve => { restored = resolve })
    const fetch = vi.fn<(host: string) => Promise<LifecycleSample | undefined>>()
      .mockImplementation(() => new Promise(resolve => { resolveProbe = resolve }))
    const changed = vi.fn(() => { restored() })
    const restarted = new PublishedQuotas(fetch, changed, () => directory)
    const recheck = restarted.refresh(firstHost)
    try {
      await loaded
      expect(fetch).toHaveBeenCalledExactlyOnceWith(firstHost)
      expect(restarted.merge(base(secondHost))).toEqual(base(secondHost))
      const historical = restarted.merge(base(firstHost))
      expect(historical.fiveHour).toEqual({ ...saved.fiveHour, historicalOnly: true })
      expect(historical.sevenDay).toEqual({ ...saved.sevenDay, historicalOnly: true })
      expect(selectRemoteQuotaWindow(historical, 'fiveHour', now)?.state).toBe('historical')
    } finally {
      resolveProbe(saved)
      await recheck
    }
    const verified = restarted.merge(base(firstHost))
    expect(verified).toMatchObject({ fiveHour: saved.fiveHour, sevenDay: saved.sevenDay, status: 'fresh' })
    expect(selectRemoteQuotaWindow(verified, 'fiveHour', now)?.state).toBe('current')
    expect(selectRemoteQuotaWindow(verified, 'sevenDay', now)?.state).toBe('current')
  })

  it('绑定不符的快照不能覆盖已核验值，也不写入缓存', async () => {
    const saved = sample(window(35), window(63))
    const rejected = { ...sample(window(1), window(2)), binding: anotherBinding, matched: false }
    const fetch = vi.fn<(host: string) => Promise<LifecycleSample | undefined>>()
      .mockResolvedValueOnce(saved).mockResolvedValueOnce(rejected)
    const cache = new PublishedQuotas(fetch, vi.fn(), () => directory)
    await cache.refresh(firstHost)
    const disk = await readFile(cacheFile(firstHost), 'utf8')

    vi.setSystemTime(now + 60000)
    await cache.refresh(firstHost)
    const historical = cache.merge(base(firstHost))
    expect(historical.fiveHour).toEqual({ ...saved.fiveHour, historicalOnly: true })
    expect(historical.sevenDay).toEqual({ ...saved.sevenDay, historicalOnly: true })
    expect(selectRemoteQuotaWindow(historical, 'sevenDay', Date.now())?.state).toBe('historical')
    expect(await readFile(cacheFile(firstHost), 'utf8')).toBe(disk)
  })

  it('无快照时允许本会话回传，已有发布额度时仅保留历史读数', async () => {
    const valid = sample(window(39), window(90))
    const fetch = vi.fn<(host: string) => Promise<LifecycleSample | undefined>>()
      .mockResolvedValueOnce(undefined).mockResolvedValueOnce(valid).mockResolvedValueOnce(undefined)
    const changed = vi.fn()
    const cache = new PublishedQuotas(fetch, changed, () => directory)
    const session: RemoteQuotaReading = { ...base(firstHost), status: 'fresh',
      fiveHour: { ...window(48), source: '中继' } }

    await cache.refresh(firstHost)
    expect(cache.merge(session)).toBe(session)
    expect(changed).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])

    vi.setSystemTime(now + 60000)
    await cache.refresh(firstHost)
    vi.setSystemTime(now + 120000)
    await cache.refresh(firstHost)
    expect(cache.merge(session)).toMatchObject({
      fiveHour: { ...valid.fiveHour, historicalOnly: true }, sevenDay: { ...valid.sevenDay, historicalOnly: true },
    })
  })

  it('局部快照只更新返回的窗口，缺失的旧窗口保留原时间和历史资格', async () => {
    const sevenDay = window(71, now - 9000)
    const first = sample(null, sevenDay)
    const fiveHour = window(0, now + 59000)
    const partial = { ...sample(fiveHour, null), binding: anotherBinding }
    const fetch = vi.fn<(host: string) => Promise<LifecycleSample | undefined>>()
      .mockResolvedValueOnce(first).mockResolvedValueOnce(partial)
    const cache = new PublishedQuotas(fetch, vi.fn(), () => directory)
    await cache.refresh(firstHost)
    expect(cache.merge(base(firstHost))).toMatchObject({ fiveHour: null, sevenDay })

    vi.setSystemTime(now + 60000)
    await cache.refresh(firstHost)
    const value = cache.merge(base(firstHost))
    expect(value.fiveHour).toEqual(fiveHour)
    expect(value.sevenDay).toEqual({ ...sevenDay, historicalOnly: true })
    expect(selectRemoteQuotaWindow(value, 'fiveHour', Date.now())).toMatchObject({ state: 'current', remaining: 0 })
    expect(selectRemoteQuotaWindow(value, 'sevenDay', Date.now())?.state).toBe('historical')
  })

  it('更新鲜的实时中继或终端状态行按窗口覆盖陈旧的服务器快照', async () => {
    const stale = sample(window(91, now - 1800_000), window(78, now - 1800_000))
    const fetch = vi.fn<(host: string) => Promise<LifecycleSample | undefined>>()
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(undefined)
    const cache = new PublishedQuotas(fetch, vi.fn(), () => directory)
    await cache.refresh(firstHost)
    vi.setSystemTime(now + 60_000)
    await cache.refresh(firstHost)

    const live: RemoteQuotaReading = {
      ...base(firstHost),
      status: 'fresh',
      fiveHour: { remainingPercent: 62, sampledAt: now + 59_000, resetsAt: null, source: '终端状态行' },
      sevenDay: { remainingPercent: 55, sampledAt: now + 58_000, resetsAt: (now + 7200_000) / 1000, source: '中继' },
    }
    const merged = cache.merge(live)
    expect(merged.fiveHour).toEqual(live.fiveHour)
    expect(merged.sevenDay).toEqual(live.sevenDay)
    expect(selectRemoteQuotaWindow(merged, 'fiveHour', now + 60_000)).toMatchObject({ state: 'current', used: 38, source: '终端状态行' })
    expect(selectRemoteQuotaWindow(merged, 'sevenDay', now + 60_000)).toMatchObject({ state: 'current', used: 45, source: '中继' })

    // 仅 5h 有实时样本时，7d 仍保留服务器快照
    const partialLive: RemoteQuotaReading = {
      ...base(firstHost),
      status: 'fresh',
      fiveHour: live.fiveHour,
      sevenDay: null,
    }
    const mergedPartial = cache.merge(partialLive)
    expect(mergedPartial.fiveHour).toEqual(live.fiveHour)
    expect(mergedPartial.sevenDay).toEqual({ ...stale.sevenDay, historicalOnly: true })
  })
})
