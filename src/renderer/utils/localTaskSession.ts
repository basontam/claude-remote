import type { PaneInfo } from '../App'
import type { LocalTask } from '../../main/localTask'

export interface LocalTaskUpdate { paneId: number; ptyId: number; task: LocalTask }

export async function collectLocalTasks(panes: Map<number, PaneInfo>, query: (ptyId: number) => Promise<LocalTask | null>): Promise<LocalTaskUpdate[]> {
  const results = await Promise.all([...panes.values()].map(async pane => {
    if (pane.type !== 'terminal' || pane.remote || pane.ptyId == null || /^ssh(?:\.exe)?\s/i.test(pane.restoreCommand || '')) return null
    const ptyId = pane.ptyId
    const task = await query(ptyId)
    return task ? { paneId: pane.id, ptyId, task } : null
  }))
  return results.filter((result): result is LocalTaskUpdate => result !== null)
}

/** 查询期间关闭、重建或切到 SSH 的终端不能套用旧进程的结果。 */
export function applyLocalTasks(panes: Map<number, PaneInfo>, updates: LocalTaskUpdate[]): Map<number, PaneInfo> {
  let result = panes
  for (const { paneId, ptyId, task } of updates) {
    const pane = result.get(paneId)
    if (!pane || pane.remote || pane.type !== 'terminal' || pane.ptyId !== ptyId || /^ssh(?:\.exe)?\s/i.test(pane.restoreCommand || '')) continue
    // 显式恢复入口可能含额外选项；同一会话不将它改写成简化命令。
    const command = pane.restoreCommand?.split(/\s+/).includes(task.sessionId) ? pane.restoreCommand : task.restoreCommand
    if (pane.restoreCommand === command && pane.cwd === task.cwd) continue
    if (result === panes) result = new Map(panes)
    result.set(paneId, { ...pane, restoreCommand: command, cwd: task.cwd })
  }
  return result
}
