import type { PaneInfo, SplitNode, Workspace } from '../App'
import type { SessionData } from '../../main/session'
import { binding, directAttachTarget, legacyLaunch } from '../../shared/remoteWorkspace'

export function leafPaneIds(node: SplitNode): number[] {
  return node.type === 'leaf' ? [node.paneId] : [...leafPaneIds(node.first), ...leafPaneIds(node.second)]
}

export function activateRestoredPane(panes: Map<number, PaneInfo>, paneId: number): Map<number, PaneInfo> {
  const pane = panes.get(paneId)
  return pane?.deferredRestore ? new Map(panes).set(paneId, { ...pane, deferredRestore: undefined }) : panes
}

export function serializeWorkspaceSession(workspaces: Workspace[], panes: Map<number, PaneInfo>, activeId: number | null): SessionData {
  return {
    version: 2,
    workspaces: workspaces.map(ws => ({
      uuid: ws.uuid, name: ws.name, topic: ws.topic, cwd: ws.cwd || '', splitLayout: ws.splits,
      activePaneIndex: leafPaneIds(ws.splits).indexOf(ws.activePaneId),
      panes: leafPaneIds(ws.splits).map(id => {
        const pane = panes.get(id)
        if (!pane) throw new Error('工作区布局引用了不存在的终端')
        // 新建提示只随当前运行时绑定传递。
        const remote = pane.remote?.initialControls ? binding(pane.remote) : pane.remote
        return { cwd: pane.cwd, title: pane.title, type: pane.type, url: pane.url,
          state: (ws.id === activeId && id === ws.activePaneId && !pane.deferredRestore) ? 'active' as const : 'idle' as const,
          bufferKey: pane.bufferKey, remote, deferredRestore: pane.deferredRestore ? true : undefined,
          restoreCommand: pane.remote ? undefined : pane.restoreCommand }
      }),
    })),
    activeWorkspaceIndex: workspaces.findIndex(ws => ws.id === activeId),
  }
}

/** 每次启动分配新的运行时 ID，历史缓冲和任务身份只靠持久化字段关联。 */
export function restoreWorkspacePanes(saved: SessionData['workspaces'][number], ws: Workspace, nextId: () => number, wasActiveWorkspace = false): PaneInfo[] {
  const panes: PaneInfo[] = []
  function walk(node: any, depth = 0): SplitNode {
    if (depth < 32 && node?.type === 'split' && node.first && node.second) {
      return { type: 'split', direction: node.direction === 'vertical' ? 'vertical' : 'horizontal',
        ratio: typeof node.ratio === 'number' ? Math.max(.05, Math.min(.95, node.ratio)) : .5,
        first: walk(node.first, depth + 1), second: walk(node.second, depth + 1) }
    }
    const index = panes.length
    const old = saved.panes?.[index]
    const id = nextId()
    const restoreCommand = typeof old?.restoreCommand === 'string' ? old.restoreCommand : undefined
    let remote
    try { if (old?.type !== 'browser') remote = old?.remote ? binding(old.remote) : legacyLaunch(restoreCommand)?.remote ?? directAttachTarget(restoreCommand) } catch { /* invalid legacy binding stays offline */ }
    // 旧快照保留历史记录；本机不自动执行旧版生成的 Claude 恢复命令。
    const startup = old?.remote || remote || /^\s*(?:ssh(?:\.exe)?|claude[\w.-]*)\s/i.test(restoreCommand || '') ? undefined : restoreCommand
    const cwd = !remote && old?.type !== 'browser' && index === (saved.activePaneIndex ?? 0)
      ? old?.cwd || saved.cwd || '' : old?.cwd ?? saved.cwd ?? ''
    panes.push({ id, ptyId: null, cwd, title: old?.title || 'PowerShell',
      type: old?.type === 'browser' ? 'browser' : 'terminal', url: old?.url,
      bufferKey: old?.bufferKey || `${ws.uuid.replace(/[^A-Za-z0-9_.-]/g, '')}-${index}`,
      deferredRestore: remote && (old?.deferredRestore || old?.state === 'idle' || !wasActiveWorkspace || index !== saved.activePaneIndex) ? true : undefined,
      remote, restoreCommand: remote ? undefined : restoreCommand, startupCommand: old?.type === 'browser' ? undefined : startup })
    return { type: 'leaf', paneId: id }
  }
  ws.splits = walk(saved.splitLayout)
  ws.cwd = saved.cwd || ''
  ws.topic = saved.topic || undefined
  ws.activePaneId = panes[saved.activePaneIndex ?? 0]?.id ?? panes[0].id
  return panes
}

/** 将外部启动器传来的路径和话题作为当前工作区的权威元数据。 */
export function applyExternalWorkspaceMetadata(
  workspace: Workspace,
  cwd: string,
  topic?: string,
): Workspace {
  const nextCwd = typeof cwd === 'string' ? cwd.trim() : ''
  const nextTopic = typeof topic === 'string' ? topic.trim() : ''
  const cwdChanged = (workspace.cwd || '') !== nextCwd
  return {
    ...workspace,
    cwd: nextCwd,
    gitBranch: cwdChanged || !nextCwd ? undefined : workspace.gitBranch,
    topic: nextTopic || undefined,
  }
}

/** 分屏增删只给新 pane 分配键，已有任务的键绝不重新编号。 */
export function assignMissingBufferKeys(panes: Map<number, PaneInfo>, ids: number[], newKey: () => string): Map<number, PaneInfo> {
  let result = panes
  for (const id of ids) {
    const pane = result.get(id)
    if (!pane || pane.bufferKey) continue
    if (result === panes) result = new Map(panes)
    result.set(id, { ...pane, bufferKey: newKey() })
  }
  return result
}

export function workspaceLabel(ws:{name:string;topic?:string},project?:string){
  if(!ws.name.startsWith('serversync/'))return ws.name
  return ws.topic?.trim() || project?.split('/').filter(Boolean).at(-1) || ws.name
}
