import { EventEmitter } from 'events'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('events')
  return { ipcMain: new EventEmitter() }
})
import { ipcMain, type WebContents } from 'electron'
import { requestSessionFlush } from '../src/main/sessionFlush'

function windowTarget() {
  return Object.assign(new EventEmitter(), { send: vi.fn() })
}
afterEach(() => { vi.useRealTimers(); ipcMain.removeAllListeners() })

describe('退出前保存确认', () => {
  it('忽略其他窗口和旧请求，只接受本次成功确认', async () => {
    const target = windowTarget()
    const done = vi.fn()
    const pending = requestSessionFlush(target as unknown as WebContents).then(done)
    const id = target.send.mock.calls[0][1]
    ipcMain.emit('session:flushed', { sender: {} }, id, true)
    ipcMain.emit('session:flushed', { sender: target }, 'old', true)
    await Promise.resolve()
    expect(done).not.toHaveBeenCalled()
    ipcMain.emit('session:flushed', { sender: target }, id, true)
    await pending
    expect(done).toHaveBeenCalledOnce()
    expect(ipcMain.listenerCount('session:flushed')).toBe(0)
    expect(target.listenerCount('destroyed')).toBe(0)
  })

  it('保存失败不能确认退出', async () => {
    const target = windowTarget()
    const pending = requestSessionFlush(target as unknown as WebContents)
    ipcMain.emit('session:flushed', { sender: target }, target.send.mock.calls[0][1], false)
    await expect(pending).rejects.toThrow('会话保存失败')
  })

  it('超时会拒绝并清理监听器', async () => {
    vi.useFakeTimers()
    const target = windowTarget()
    const pending = requestSessionFlush(target as unknown as WebContents, 100)
    const assertion = expect(pending).rejects.toThrow('超时')
    await vi.advanceTimersByTimeAsync(100)
    await assertion
    expect(ipcMain.listenerCount('session:flushed')).toBe(0)
  })

  it('窗口提前销毁会拒绝保存确认', async () => {
    const target = windowTarget()
    const pending = requestSessionFlush(target as unknown as WebContents)
    target.emit('destroyed')
    await expect(pending).rejects.toThrow('窗口已关闭')
    expect(ipcMain.listenerCount('session:flushed')).toBe(0)
  })
})
