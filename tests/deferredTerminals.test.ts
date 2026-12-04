import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { Workspace, PaneInfo } from '../src/renderer/App'
import type { SessionData } from '../src/main/session'
import SplitContainer from '../src/renderer/components/SplitContainer'
import { activateRestoredPane, restoreWorkspacePanes, serializeWorkspaceSession } from '../src/renderer/utils/workspaceSession'

// 挂载真实的分屏树，替代会发起 SSH 的终端组件。
vi.mock('../src/renderer/components/TerminalPane', () => ({
  default: ({ pane }: { pane: PaneInfo }) => React.createElement('span', { 'data-terminal': pane.remote?.session || 'local' }),
}))
vi.mock('../src/renderer/components/BrowserPane', () => ({ default: () => null }))

const names = [['one', 'two'], ['three', 'four'], ['local']]
function snapshot(): SessionData {
  return {
    version: 2, activeWorkspaceIndex: 0,
    workspaces: names.map((sessions, i) => ({
      uuid: 'ws-' + i, name: 'workspace ' + i, cwd: '', activePaneIndex: sessions.length - 1,
      splitLayout: sessions.length === 1 ? { type: 'leaf' } : {
        type: 'split', direction: 'horizontal', ratio: .5, first: { type: 'leaf' }, second: { type: 'leaf' },
      },
      panes: sessions.map(session => ({ type: 'terminal', title: session, cwd: '',
        remote: session === 'local' ? undefined : { host: 'fixture', session } })),
    })),
  }
}

function restore(data: SessionData) {
  let id = 0
  const panes = new Map<number, PaneInfo>()
  const workspaces = data.workspaces.map((saved, index) => {
    const ws: Workspace = { id: index, uuid: saved.uuid, name: saved.name, splits: { type: 'leaf', paneId: -1 }, activePaneId: -1, unread: false }
    for (const pane of restoreWorkspacePanes(saved, ws, () => ++id, data.version === 2 && data.activeWorkspaceIndex === index))
      panes.set(pane.id, pane)
    return ws
  })
  return { panes, workspaces }
}

function terminals(workspaces: Workspace[], panes: Map<number, PaneInfo>) {
  const html = workspaces.map(ws => renderToStaticMarkup(React.createElement(SplitContainer, {
    node: ws.splits, panes, activePaneId: ws.activePaneId, visible: false,
    onFocus: () => {}, onNotification: () => {},
  }))).join('')
  return [...html.matchAll(/data-terminal="([^"]+)"/g)].map(match => match[1])
}

it('仅挂载上次选中的一个远端分屏，选中另一条历史只增加该连接', () => {
  const { panes, workspaces } = restore(snapshot())
  expect(terminals(workspaces, panes)).toEqual(['two', 'local'])
  const id = [...panes.values()].find(pane => pane.remote?.session === 'three')!.id
  const activated = activateRestoredPane(panes, id)
  expect(terminals(workspaces, activated)).toEqual(['two', 'three', 'local'])
  expect(activateRestoredPane(activated, id)).toBe(activated)
})

it('本机、旧格式或没有有效选中记录时，跨工作区及同一分屏都只保留远端历史', () => {
  for (const change of [
    (data: SessionData) => { data.activeWorkspaceIndex = 2 },
    (data: SessionData) => { data.version = 1 },
    (data: SessionData) => { data.activeWorkspaceIndex = -1 },
    (data: SessionData) => { delete data.workspaces[0].activePaneIndex },
    (data: SessionData) => { data.workspaces[0].activePaneIndex = 9 },
  ]) {
    const data = snapshot()
    change(data)
    const { panes, workspaces } = restore(data)
    expect(terminals(workspaces, panes)).toEqual(['local'])
    const savedAgain = serializeWorkspaceSession(workspaces, panes, workspaces[0].id)
    const next = restore(savedAgain)
    expect(terminals(next.workspaces, next.panes)).toEqual(['local'])
  }
})
