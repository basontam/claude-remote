import { describe, expect, it, vi } from 'vitest'
import { applyLocalTasks, collectLocalTasks } from '../src/renderer/utils/localTaskSession'
import { restoreWorkspacePanes, serializeWorkspaceSession } from '../src/renderer/utils/workspaceSession'
import type { PaneInfo, Workspace } from '../src/renderer/App'

const sid = '12345678-1234-1234-1234-123456789abc'
const task = { sessionId: sid, cwd: 'D:/任务', restoreCommand: `claude --resume ${sid}` }
const pane: PaneInfo = { id: 1, ptyId: 10, title: '终端', cwd: 'D:/', type: 'terminal' }

describe('运行中任务身份落盘', () => {
  it('旧版 Claude 记录保留身份和目录，重启不在本机执行', async () => {
    const panes = new Map([[1, pane]])
    const updated = applyLocalTasks(panes, await collectLocalTasks(panes, async () => task))
    const ws: Workspace = { id: 1, uuid: 'test', name: '本地', unread: false, activePaneId: 1, splits: { type: 'leaf', paneId: 1 } }
    const snapshot = serializeWorkspaceSession([ws], updated, 1)
    const restored = restoreWorkspacePanes(snapshot.workspaces[0], ws, () => 99)
    expect(restored[0].restoreCommand).toBe(task.restoreCommand)
    expect(restored[0].startupCommand).toBeUndefined()
    expect(restored[0].cwd).toBe(task.cwd)
    expect(panes.get(1)?.restoreCommand).toBeUndefined()
    expect(applyLocalTasks(updated, [{ paneId: 1, ptyId: 10, task }])).toBe(updated)
  })

  it('不扫描 SSH、浏览器或尚未创建 PTY 的 pane', async () => {
    const query = vi.fn(async () => task)
    const panes = new Map([[1, { ...pane, restoreCommand: 'ssh ttmux-test.invalid' }],
      [2, { ...pane, id: 2, type: 'browser' as const }], [3, { ...pane, id: 3, ptyId: null }]])
    expect(await collectLocalTasks(panes, query)).toEqual([])
    expect(query).not.toHaveBeenCalled()
  })

  it('查询中更换 PTY、关闭 pane 或变成 SSH 后丢弃旧结果', () => {
    const updates = [{ paneId: 1, ptyId: 10, task }]
    for (const panes of [new Map<number, PaneInfo>(), new Map([[1, { ...pane, ptyId: 11 }]]),
      new Map([[1, { ...pane, restoreCommand: 'ssh ttmux-test.invalid' }]])]) {
      expect(applyLocalTasks(panes, updates)).toBe(panes)
    }
  })

  it('同一会话保留显式启动选项，另一个会话更新恢复入口', () => {
    const command = `claude --resume ${sid} --model haiku`
    const panes = new Map([[1, { ...pane, restoreCommand: command }]])
    expect(applyLocalTasks(panes, [{ paneId: 1, ptyId: 10, task }]).get(1)?.restoreCommand).toBe(command)
    const codex = { ...task, sessionId: '87654321-1234-1234-1234-123456789abc', restoreCommand: 'codex resume 87654321-1234-1234-1234-123456789abc' }
    expect(applyLocalTasks(panes, [{ paneId: 1, ptyId: 10, task: codex }]).get(1)?.restoreCommand).toBe(codex.restoreCommand)
  })

  it('识别异常向上传递，不能误报退出保存成功', async () => {
    await expect(collectLocalTasks(new Map([[1, pane]]), async () => { throw new Error('查询失败') })).rejects.toThrow('查询失败')
  })
})
