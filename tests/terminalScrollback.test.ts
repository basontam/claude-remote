import { describe, expect, it, vi } from 'vitest'
import { TerminalScrollback } from '../src/renderer/utils/terminalScrollback'

function signal() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

function mounted() {
  const buffer = new TerminalScrollback()
  const view = {
    serialize: vi.fn(() => '历史和最新输出'),
    ready: vi.fn(() => true),
    pending: vi.fn<() => Promise<void> | undefined>(() => undefined),
  }
  buffer.attach(view)
  const save = vi.fn<(key: string, content: string) => Promise<boolean>>().mockResolvedValue(true)
  const flush = () => buffer.flush('pane-key', save)
  return { buffer, view, save, flush }
}

describe('终端滚动缓冲保存', () => {
  it('还原历史和反复空闲刷新均不序列化，新增输出只保存一次', async () => {
    const { buffer, view, save, flush } = mounted()
    await flush()
    await flush()
    expect(view.serialize).not.toHaveBeenCalled()
    buffer.changed()
    await flush()
    await flush()
    expect(view.serialize).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledExactlyOnceWith('pane-key', '历史和最新输出')
  })

  it.each(['false', 'reject'])('写入回执为 %s 时保留同一版本，重试成功才标为已保存', async mode => {
    const { buffer, view, save, flush } = mounted()
    if (mode === 'false') save.mockResolvedValueOnce(false)
    else save.mockRejectedValueOnce(new Error('IPC 中断'))
    buffer.changed()
    await expect(flush()).rejects.toThrow()
    await flush()
    await flush()
    expect(view.serialize).toHaveBeenCalledTimes(1)
    expect(save.mock.calls).toEqual([['pane-key', '历史和最新输出'], ['pane-key', '历史和最新输出']])
  })

  it('序列化失败不写空，稍后重新捕获该版本', async () => {
    const { buffer, view, save, flush } = mounted()
    view.serialize.mockImplementationOnce(() => { throw new Error('无法捕获') })
    buffer.changed()
    await expect(flush()).rejects.toThrow('无法捕获')
    expect(save).not.toHaveBeenCalled()
    await flush()
    expect(save).toHaveBeenCalledExactlyOnceWith('pane-key', '历史和最新输出')
  })

  it('最终刷新等待已提交的请求，再写入期间产生的更新', async () => {
    const { buffer, view, save, flush } = mounted()
    const old = signal()
    const started = signal()
    save.mockImplementationOnce(async () => { started.release(); await old.promise; return true })
    buffer.changed()
    const periodic = flush()
    await started.promise
    view.serialize.mockReturnValue('退出前输出')
    buffer.changed()
    const final = flush()
    expect(save).toHaveBeenCalledTimes(1)
    old.release()
    await Promise.all([periodic, final])
    await flush()
    expect(save.mock.calls).toEqual([['pane-key', '历史和最新输出'], ['pane-key', '退出前输出']])
  })

  it('定时保存和退出同时提交同一版本时只写一次', async () => {
    const { buffer, view, save, flush } = mounted()
    const commit = signal()
    save.mockImplementationOnce(async () => { await commit.promise; return true })
    buffer.changed()
    const first = flush()
    const final = flush()
    commit.release()
    await Promise.all([first, final])
    expect(view.serialize).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('还原和排队输出未完成时不写空，等待解析后只保存有变化的 pane', async () => {
    const { buffer, view, save, flush } = mounted()
    const replay = signal()
    view.ready.mockReturnValue(false)
    view.pending.mockReturnValue(replay.promise)
    view.serialize.mockReturnValue('')
    const final = flush()
    await Promise.resolve()
    expect(view.serialize).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    view.serialize.mockReturnValue('已还原的历史和新输出')
    view.ready.mockReturnValue(true)
    buffer.changed()
    replay.release()
    await final
    expect(save).toHaveBeenCalledExactlyOnceWith('pane-key', '已还原的历史和新输出')
  })

  it('分屏重挂载保留上一个有效快照及其失败重试', async () => {
    const { buffer, view, save, flush } = mounted()
    buffer.changed()
    buffer.detach(view, true)
    expect(buffer.cachedContent).toBe('历史和最新输出')
    save.mockResolvedValueOnce(false)
    await expect(flush()).rejects.toThrow('终端输出保存失败')
    const replacing = { ...view, ready: () => false, serialize: vi.fn(() => '') }
    buffer.attach(replacing)
    await flush()
    expect(replacing.serialize).not.toHaveBeenCalled()
    expect(save).toHaveBeenLastCalledWith('pane-key', '历史和最新输出')
  })
})

