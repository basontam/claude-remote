import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchLifecycleQuota, parseLifecycleQuota } from '../src/main/lifecycleQuota'

const { execute } = vi.hoisted(() => ({
  execute: vi.fn<(file: string, args: string[], options: Record<string, unknown>,
    done: (error: Error | null, output: string) => void) => void>(),
}))
vi.mock('node:child_process', () => ({ execFile: execute }))

const binding = 'a'.repeat(64)
const container = 'b'.repeat(64)
const observed = '2026-12-01T00:10:42.123456+08:00'
const fiveReset = '2026-11-30T22:30:00+08:00'
const weekReset = '2026-12-06T08:00:00Z'

const status = () => ({
  schema_version: 1, state: 'ready', auth_ready: true, container_id: container,
  binding_sha256: binding, observed_at: '2026-12-01T00:12:00+08:00',
})

const quota = () => ({
  schema_version: 1, runtime_binding_sha256: binding, published_at: '2026-12-01T00:11:00+08:00',
  entry: {
    provider: 'claude', source: 'claude_cli_usage', billing_mode: 'subscription', status: 'available', observed_at: observed,
    windows: [
      { duration_minutes: 300, kind: 'five_hour', resets_at: fiveReset, status: 'available', used_percent: 0 },
      { duration_minutes: 10080, kind: 'seven_day', resets_at: weekReset, status: 'available', used_percent: 100 },
    ],
  },
})

describe('纯解析生命周期额度', () => {
  it('只返回额度字段，保留已过重置点的历史窗并使用 entry 的观察时间', () => {
    const snapshot = quota()
    const value = parseLifecycleQuota({ ...snapshot, untrusted: { text: '不进入结果' } },
      status(), { ...status(), observed_at: '2026-12-01T00:13:00+08:00' })
    expect(value).toEqual({
      binding, matched: true,
      fiveHour: { remainingPercent: 100, resetsAt: Date.parse(fiveReset) / 1000, sampledAt: Date.parse(observed), source: '服务器快照' },
      sevenDay: { remainingPercent: 0, resetsAt: Date.parse(weekReset) / 1000, sampledAt: Date.parse(observed), source: '服务器快照' },
    })
  })

  it('容器或绑定改变、状态未就绪或读不到均只保留历史资格', () => {
    const ready = status()
    for (const [before, after] of [
      [ready, { ...ready, container_id: 'c'.repeat(64) }],
      [ready, { ...ready, binding_sha256: 'd'.repeat(64) }],
      [{ ...ready, binding_sha256: 'd'.repeat(64) }, { ...ready, binding_sha256: 'd'.repeat(64) }],
      [{ ...ready, auth_ready: false }, ready],
      [ready, { ...ready, state: 'starting' }],
      [ready, { ...ready, observed_at: '2026-02-30T00:00:00Z' }],
      [ready, { ...ready, container_id: 'short' }],
      [ready, { ...ready, schema_version: 2 }],
      [null, ready],
      [ready, []],
    ]) {
      expect(parseLifecycleQuota(quota(), before, after)).toMatchObject({ binding, matched: false, fiveHour: { remainingPercent: 100 } })
    }
  })

  it('要求订阅来源和有效时间，只保留类型、范围与周期正确的窗口', () => {
    const snapshot = quota()
    for (const value of [
      { ...snapshot, runtime_binding_sha256: 'short' },
      { ...snapshot, published_at: '2026-02-29T00:00:00Z' },
      { ...snapshot, entry: { ...snapshot.entry, observed_at: '2026-12-01T00:10:42' } },
      { ...snapshot, entry: { ...snapshot.entry, source: 'other' } },
      { ...snapshot, entry: { ...snapshot.entry, provider: 'other' } },
      { ...snapshot, entry: { ...snapshot.entry, billing_mode: 'api' } },
      { ...snapshot, entry: { ...snapshot.entry, status: 'unavailable' } },
      { ...snapshot, entry: { ...snapshot.entry, windows: Array(17).fill(null) } },
    ]) expect(parseLifecycleQuota(value, status(), status())).toBeUndefined()

    const [five, week] = snapshot.entry.windows
    for (const bad of [
      { ...five, duration_minutes: 10080 },
      { ...five, used_percent: '0' },
      { ...five, used_percent: Number.POSITIVE_INFINITY },
      { ...five, used_percent: 100.01 },
      { ...five, resets_at: null },
      { ...five, status: 'unavailable' },
    ]) {
      const value = { ...snapshot, entry: { ...snapshot.entry, windows: [bad, week] } }
      expect(parseLifecycleQuota(value, status(), status())).toMatchObject({ fiveHour: null, sevenDay: { remainingPercent: 0 } })
    }
    const duplicate = { ...snapshot, entry: { ...snapshot.entry, windows: [five, { ...five, used_percent: 20 }] } }
    expect(parseLifecycleQuota(duplicate, status(), status())).toBeUndefined()
  })
})

describe('生命周期额度 SSH 调用（离线替身）', () => {
  beforeEach(() => { execute.mockReset() })

  it('每次只启动一个 SSH，固定命令按 status、quota、status 的顺序只读', async () => {
    execute.mockImplementation((_file, _args, _options, done) =>
      done(null, JSON.stringify({ quota: quota(), before: status(), after: status() })))
    await expect(fetchLifecycleQuota('reader@host.invalid')).resolves.toMatchObject({ binding, matched: true })
    expect(execute).toHaveBeenCalledTimes(1)
    const [, args, options] = execute.mock.calls[0]!
    expect(args.slice(-3, -1)).toEqual(['--', 'reader@host.invalid'])
    expect(args).toEqual(expect.arrayContaining(['-n', '-T', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no']))
    expect(options).toMatchObject({ timeout: 12000, maxBuffer: 32768, encoding: 'utf8', windowsHide: true })
    const command = args.at(-1)!
    expect(command).toMatch(/^python3 -IB -c /)
    expect(command).toContain('/opt/claude-code/runtime/lifecycle/')
    expect(command).toContain('os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK')
    expect(command).toContain('stat.S_ISREG(info.st_mode)')
    expect(command).toContain('file.read(limit + 1)')
    expect(command).toContain('signal.alarm(8)')
    expect(command).toMatch(/before = status\(\)\s+raw = read\("quota-status\.json", 32768\)\s+after = status\(\)/)
    expect(command).not.toMatch(/\b(?:sudo|docker|subprocess)\b/)
    expect(command).not.toContain('reader@host.invalid')
    await fetchLifecycleQuota('another.invalid')
    expect(execute.mock.calls[1]?.[1].at(-1)).toBe(command)
  })

  it('拒绝选项、空白和控制符主机，传输错误或超长回包无样本', async () => {
    for (const target of ['', '-F', 'host.invalid\n', 'host.invalid; echo', 'x'.repeat(256)])
      await expect(fetchLifecycleQuota(target)).resolves.toBeUndefined()
    expect(execute).not.toHaveBeenCalled()
    execute.mockImplementationOnce((_file, _args, _opts, done) => done(Error('超时'), ''))
      .mockImplementationOnce((_file, _args, _opts, done) => done(null, '不可解析'))
      .mockImplementationOnce((_file, _args, _opts, done) =>
        done(null, JSON.stringify({ quota: quota(), before: status(), after: status() }) + ' '.repeat(32768)))
      .mockImplementationOnce(() => { throw Error('进程未启动') })
    for (let i = 0; i < 4; i++) await expect(fetchLifecycleQuota('host.invalid')).resolves.toBeUndefined()
    expect(execute).toHaveBeenCalledTimes(4)
  })
})
