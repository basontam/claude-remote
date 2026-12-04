import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, mkdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const paths = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => paths.userData },
  ipcMain: { handle: vi.fn() },
}))

import { saveSession, loadSession } from '../src/main/session'

afterEach(() => {
  vi.restoreAllMocks()
  if (paths.userData) rmSync(paths.userData, { recursive: true, force: true })
})

describe('会话文件写入', () => {
  it('保存并重新读取工作区布局与当前工作区', () => {
    paths.userData = mkdtempSync(join(tmpdir(), 'ttmux-session-test-'))
    const session = {
      version: 1,
      workspaces: [{ uuid: 'local', name: '本地任务', cwd: 'D:\\项目', splitLayout: { type: 'leaf', paneId: 3 } }],
      activeWorkspaceIndex: 0,
    }
    expect(saveSession(session)).toBe(true)
    expect(loadSession()).toEqual(session)
    saveSession({ ...session, activeWorkspaceIndex: 1 })
    expect(loadSession()?.activeWorkspaceIndex).toBe(1)
  })

  it('写入失败时保留上一次完整记录', () => {
    paths.userData = mkdtempSync(join(tmpdir(), 'ttmux-session-test-'))
    saveSession({ version: 1, workspaces: [], activeWorkspaceIndex: 0 })
    const file = join(paths.userData, 'sessions', 'session.json')
    const before = readFileSync(file, 'utf8')
    // 用目录占据临时文件名，模拟替换之前的写入失败。
    mkdirSync(file + '.tmp')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(saveSession({ version: 1, workspaces: [], activeWorkspaceIndex: 2 })).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(console.error).toHaveBeenCalled()
  })
})
