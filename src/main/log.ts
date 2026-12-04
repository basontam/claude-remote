// 主进程调试日志开关。
//
// 与渲染端 src/renderer/utils/debug.ts 对应。主进程的日志输出到启动终端
// （打包后一般不可见），保留其排查价值，但允许在生产环境静音。
//
// 默认：开发模式（未打包）开启；打包后关闭。
// 打包后临时开启：设置环境变量 TTMUX_DEBUG=1 再启动。
import { app } from 'electron'
import { appendFileSync, existsSync, mkdirSync, statSync } from 'fs'
import { join } from 'path'

// 启动器可先于桌面窗口关闭日志管道。写失败由流异步报告，只在标准输出上处理断管。
for (const stream of [process.stdout, process.stderr]) {
  stream?.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
  })
}

const enabled = (() => {
  if (process.env.TTMUX_DEBUG === '1') return true
  if (process.env.TTMUX_DEBUG === '0') return false
  try {
    return !app.isPackaged
  } catch {
    return false
  }
})()

export function mlog(tag: string, ...args: unknown[]): void {
  if (!enabled || !process.stdout?.writable) return
  console.log(`[${tag}]`, ...args)
}

/** 警告始终输出 —— 它们代表真实异常，不该被静音 */
export function mwarn(tag: string, ...args: unknown[]): void {
  if (!process.stderr?.writable) return
  console.warn(`[${tag}]`, ...args)
}

/** 白屏现场通常没有启动终端；生产包也保留有上限的错误日志，不记录终端内容。 */
export function logRendererFailure(message: string): void {
  mwarn('Renderer', message)
  try {
    const dir = join(app.getPath('userData'), 'logs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'renderer-errors.log')
    if (!existsSync(file) || statSync(file).size < 1024 * 1024) {
      appendFileSync(file, `${new Date().toISOString()} ${message.slice(0, 4096)}\n`, 'utf8')
    }
  } catch (error) {
    console.warn('[Renderer] 错误日志保存失败:', error)
  }
}

export function isMainDebugEnabled(): boolean {
  return enabled
}
