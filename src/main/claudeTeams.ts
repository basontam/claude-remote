// Claude Teams 模式 — 一键启动多分屏 + Agent
import { ipcMain, BrowserWindow } from 'electron'

export function setupClaudeTeamsIPC() {
  ipcMain.handle('teams:start', async (event, options: { agents: string[]; cwd: string }) => {
    // 通过渲染进程创建多个分屏。
    // 用 event.sender 反查发起方窗口 —— 这个 handler 本来就是渲染层调用的，
    // 比 getFocusedWindow()（悬浮球聚焦时会误判）更准确。
    const win = BrowserWindow.fromWebContents(event.sender)
      || BrowserWindow.getFocusedWindow()
    if (!win) return { ok: false }

    win.webContents.send('teams:setup', {
      agents: options.agents,
      cwd: options.cwd,
    })

    return { ok: true, count: options.agents.length }
  })
}
