import { describe, expect, it } from 'vitest'
import { applyExternalWorkspaceMetadata, assignMissingBufferKeys, restoreWorkspacePanes, serializeWorkspaceSession } from '../src/renderer/utils/workspaceSession'
import type { PaneInfo, Workspace } from '../src/renderer/App'
import { binding, directAttachTarget, newClaudeBinding } from '../src/shared/remoteWorkspace'

const workspace = (): Workspace => ({ id: 7, uuid: 'ws-test', name: '远端任务', unread: false,
  splits: { type: 'split', direction: 'horizontal', ratio: .6,
    first: { type: 'leaf', paneId: 2 }, second: { type: 'leaf', paneId: 5 } }, activePaneId: 5,
  cwd: 'D:/项目', topic: '同步远端 Claude 会话', gitBranch: 'feat/remote-usage-relay' })
const pane = (id: number, command?: string): PaneInfo => ({ id, ptyId: 900 + id, title: '终端', cwd: 'D:/项目',
  type: 'terminal', bufferKey: 'stable-' + id, restoreCommand: command, startupCommand: '不能落盘的临时状态' })

describe('工作区任务恢复', () => {
  it('新建 binding 只接收白名单提示，工作区快照与恢复不带提示', () => {
    const value = {host: 'demo', session: 'ttmux-claude--fixture',
      initialControls: {mode: 'plan', model: 'unexpected-secret', effort: 'max', token: 'secret'}}
    const remote = newClaudeBinding(value)
    expect(remote.initialControls).toEqual({mode: 'plan', effort: 'max'})
    expect(binding(value).initialControls).toBeUndefined()
    const ws = workspace()
    const saved = serializeWorkspaceSession([ws], new Map([[2, {...pane(2), remote}], [5, pane(5)]]), ws.id)
    expect(saved.workspaces[0].panes?.[0].remote?.initialControls).toBeUndefined()
    expect(restoreWorkspacePanes(saved.workspaces[0], workspace(), () => 42)[0].remote?.initialControls).toBeUndefined()
  })

  it('保留配置候选、显式空清单和新建缺省状态', () => {
    const target = {host: 'demo', session: 'ttmux-claude--fixture'}
    const read = (initialControls: unknown) => newClaudeBinding({...target, initialControls}).initialControls
    expect(read({modelOptions: ['opus', '', 'opus', 'haiku*', 'claude-sonnet-4-6', 'sonnet\n', {}],
      modelDefault: true, effort: 'auto', effortDefault: true})).toEqual({
      modelOptions: ['opus', 'claude-sonnet-4-6'], modelDefault: true, effort: 'auto',
    })
    expect(read({modelOptions: [], effortDefault: true})).toEqual({modelOptions: [], effortDefault: true})
    expect(read({modelOptions: Array.from({length: 48}, (_, i) => 'claude-opus-' + (i + 1))})?.modelOptions).toHaveLength(32)
    expect(read({})).toEqual({})
    expect(read(undefined)).toBeUndefined()
  })

  it('只传递带有效范围和期限的原生缓存，型号类型与菜单行保持对齐', () => {
    const target = {host: 'demo', session: 'ttmux-claude--fixture'}
    const scope = 'a'.repeat(64)
    const catalog = {scope, expires:{model: 3000, effort: 3500}, model:['Default','Opus'],
      modelTypes:['Opus 5.5',null], effort:['low','high'], effortModel:'claude-opus-5-5'}
    const read = (value: unknown) => newClaudeBinding({...target, initialControls:{catalog:value}}).initialControls?.catalog
    expect(read(catalog)).toEqual(catalog)
    expect(read({...catalog, scope:'wrong'})).toBeUndefined()
    expect(read({...catalog, expires:{model:3000}, modelTypes:['Opus 5.5']})).toEqual({
      scope, expires:{model:3000}, model:catalog.model,
    })
    expect(read({...catalog, effort:['high\r'], model:['Opus','Opus']})).toBeUndefined()
  })

  it('新建绑定保留独立的原生型号，不要求存在选项缓存', () => {
    const value = {host:'demo',session:'ttmux-claude--fixture',
      initialControls:{model:'fable',observedModel:'claude-sonnet-4-6'}}
    expect(newClaudeBinding(value).initialControls).toEqual(value.initialControls)
    expect(binding(value).initialControls).toBeUndefined()
  })

  it('跨运行时 ID 恢复远端与本地命令、活跃 pane 和稳定缓冲键', () => {
    const ws = workspace()
    const command = "ssh -t ttmux-test.invalid 'tmux attach-session -t serversync-example'"
    const local = 'codex resume aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const saved = serializeWorkspaceSession([ws], new Map([[2, pane(2, command)], [5, pane(5, local)]]), ws.id)
    expect(JSON.stringify(saved)).not.toContain('ptyId')
    expect(JSON.stringify(saved)).not.toContain('startupCommand')
    expect(saved.workspaces[0].activePaneIndex).toBe(1)
    const next = workspace()
    let id = 100
    const restored = restoreWorkspacePanes(saved.workspaces[0], next, () => ++id)
    expect(restored.map(p => p.id)).toEqual([101, 102])
    expect(restored.map(p => p.ptyId)).toEqual([null, null])
    expect(restored.map(p => p.startupCommand)).toEqual([undefined, local])
    expect(restored[0].remote?.session).toBe('serversync-example')
    expect(restored[0].restoreCommand).toBeUndefined()
    expect(restored.map(p => p.bufferKey)).toEqual(['stable-2', 'stable-5'])
    expect(next.activePaneId).toBe(102)
    expect(next.topic).toBe('同步远端 Claude 会话')
  })

  it('只恢复旧 SSH 记录中明确命名的 tmux，不重放原命令或丢弃 SSH 路由选项', () => {
    expect(directAttachTarget("ssh.exe -tt 'demo' 'exec tmux attach -t =预算'")).toMatchObject({host:'demo',session:'预算'})
    const target={host:'demo',session:'sample&notes project'}
    expect(binding(target)).toMatchObject(target)
    expect(directAttachTarget("ssh -t demo tmux a -t '=sample&notes project'")).toMatchObject(target)
    expect(directAttachTarget("ssh -t demo 'exec tmux attach -t ''=sample&notes project'''")).toMatchObject(target)
    expect(directAttachTarget("ssh -t demo tmux a -t sample&notes")).toBeUndefined()
    for (const cmd of ['ssh -t host', 'ssh -t host tmux a', 'ssh -p 2222 -t host tmux a -t demo',
      "ssh -t host 'tmux attach -t demo; echo next'", 'ssh -t host tmux new-session -s demo']) {
      expect(directAttachTarget(cmd)).toBeUndefined()
      const ws = workspace()
      const saved = serializeWorkspaceSession([ws], new Map([[2,pane(2,cmd)],[5,pane(5)]]),ws.id)
      const restored = restoreWorkspacePanes(saved.workspaces[0],ws,() => 42)[0]
      expect(restored.remote).toBeUndefined()
      expect(restored.startupCommand).toBeUndefined()
      expect(restored.restoreCommand).toBe(cmd)
    }
  })

  it('外部启动器切换到无路径会话时清除旧文件夹、分支和话题', () => {
    const next = applyExternalWorkspaceMetadata(workspace(), '', '')
    expect(next.cwd).toBe('')
    expect(next.gitBranch).toBeUndefined()
    expect(next.topic).toBeUndefined()
  })

  it('旧版仅有布局时恢复目录和旧缓冲键，但不猜测或重放任务', () => {
    const ws = workspace()
    const restored = restoreWorkspacePanes({ uuid: ws.uuid, name: ws.name, cwd: ws.cwd!, splitLayout: ws.splits }, ws, () => 50)
    expect(restored.map(p => p.bufferKey)).toEqual(['ws-test-0', 'ws-test-1'])
    expect(restored.every(p => !p.startupCommand && p.cwd === 'D:/项目')).toBe(true)
  })

  it('分屏重排不会重新编号缓冲键，只给新增 pane 分配键', () => {
    const panes = new Map([[2, pane(2)], [5, pane(5)], [8, { ...pane(8), bufferKey: undefined }]])
    const updated = assignMissingBufferKeys(panes, [5, 8, 2], () => 'unique-new')
    expect(updated.get(2)?.bufferKey).toBe('stable-2')
    expect(updated.get(5)?.bufferKey).toBe('stable-5')
    expect(updated.get(8)?.bufferKey).toBe('unique-new')
    expect(panes.get(8)?.bufferKey).toBeUndefined()
    expect(assignMissingBufferKeys(updated, [5, 2, 8], () => 'unused')).toBe(updated)
  })

  it('浏览器恢复 URL 而不执行终端命令', () => {
    const ws = workspace()
    const browser: PaneInfo = { ...pane(2, '不能执行'), type: 'browser', url: 'https://example.com' }
    const saved = serializeWorkspaceSession([ws], new Map([[2, browser], [5, pane(5)]]), ws.id)
    let id = 200
    const restored = restoreWorkspacePanes(saved.workspaces[0], ws, () => ++id)
    expect(restored[0].url).toBe(browser.url)
    expect(restored[0].startupCommand).toBeUndefined()
  })

  it('不存在的 pane 不写入不完整快照', () => {
    expect(() => serializeWorkspaceSession([workspace()], new Map(), 7)).toThrow('不存在的终端')
  })

  it('仅将关闭前当前活跃工作区的活跃 pane 标记为 active，其余均标为 idle 并在重启时延迟恢复', () => {
    const wsActive: Workspace = {
      id: 10,
      uuid: 'ws-active',
      name: '主会话',
      cwd: '/workspace/demo',
      splits: { type: 'leaf', paneId: 101 },
      activePaneId: 101,
    }
    const wsIdle: Workspace = {
      id: 11,
      uuid: 'ws-idle',
      name: '历史会话',
      cwd: '/workspace/other',
      splits: { type: 'leaf', paneId: 102 },
      activePaneId: 102,
    }
    const remotePaneA: PaneInfo = {
      id: 101,
      type: 'terminal',
      title: 'A',
      cwd: '/workspace/demo',
      bufferKey: 'buf-a',
      remote: { host: 'dev-host', session: 'sess-a', directory: '/workspace/demo' },
    }
    const remotePaneB: PaneInfo = {
      id: 102,
      type: 'terminal',
      title: 'B',
      cwd: '/workspace/other',
      bufferKey: 'buf-b',
      remote: { host: 'dev-host', session: 'sess-b', directory: '/workspace/other' },
    }

    const saved = serializeWorkspaceSession([wsActive, wsIdle], new Map([[101, remotePaneA], [102, remotePaneB]]), wsActive.id)
    expect(saved.workspaces[0].panes?.[0].state).toBe('active')
    expect(saved.workspaces[1].panes?.[0].state).toBe('idle')

    let nextId = 300
    const restoredActive = restoreWorkspacePanes(saved.workspaces[0], wsActive, () => ++nextId, true)
    const restoredIdle = restoreWorkspacePanes(saved.workspaces[1], wsIdle, () => ++nextId, false)
    expect(restoredActive[0].deferredRestore).toBeFalsy()
    expect(restoredIdle[0].deferredRestore).toBe(true)
  })
})
