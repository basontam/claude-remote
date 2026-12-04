import { ipcMain, type WebContents } from 'electron'
import { randomUUID } from 'crypto'

/** 只接受目标窗口对本次请求的确认；超时或保存失败不能当作保存成功。 */
export function requestSessionFlush(target: WebContents, timeoutMs = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const id = randomUUID()
    const finish = (error?: Error) => {
      clearTimeout(timer)
      ipcMain.removeListener('session:flushed', receive)
      target.removeListener('destroyed', destroyed)
      error ? reject(error) : resolve()
    }
    const receive = (event: Electron.IpcMainEvent, requestId: string, success: boolean) => {
      if (event.sender !== target || requestId !== id) return
      finish(success === true ? undefined : new Error('会话保存失败'))
    }
    const destroyed = () => finish(new Error('保存完成前窗口已关闭'))
    const timer = setTimeout(() => finish(new Error('等待会话保存超时')), timeoutMs)
    ipcMain.on('session:flushed', receive)
    target.once('destroyed', destroyed)
    try { target.send('session:flush', id) } catch (error) { finish(error as Error) }
  })
}
