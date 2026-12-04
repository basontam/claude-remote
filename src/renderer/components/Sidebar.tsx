import React, { useState, useRef, useCallback, useEffect } from 'react'
import type { Workspace, Notification, PaneInfo } from '../App'
import UpdateBar from './UpdateBar'
import { leafPaneIds, workspaceLabel } from '../utils/workspaceSession'

import Icon from './WorkbenchIcon'
import SidebarToggle from './SidebarToggle'
import RemoteSessionPopover, { type RemoteSessionCandidate } from './RemoteSessionPopover'

interface Props {
  products: React.ReactNode
  themes: React.ReactNode
  panes: Map<number,PaneInfo>
  workspaces: Workspace[]
  activeId: number | null
  onSelect: (id: number, paneId?: number) => void
  onReconnect: (workspaceId: number, paneId: number) => void
  onCollapse: () => void
  onClose: (id: number) => void
  onRename: (id: number, name: string) => void
  onChangeCwd: (id: number, cwd: string) => void
  onSettings?: () => void
  onFiles: () => void
  onMemory: () => void
  toolsOpen: boolean
  onTools: () => void
  onBall: () => void
  ballVisible: boolean
  onToggleBall: (visible: boolean) => void
  remoteHost: string
  remoteHosts: string[]
  remoteHostsError?: string
  onRefreshRemoteHosts: () => void
  onRemoteHostChange: (host: string) => void
  loadRemoteSessions: (host: string) => Promise<RemoteSessionCandidate[]>
  onNewRemote: (host: string, name?: string) => Promise<void>
  onRestoreRemote: (host: string, session: RemoteSessionCandidate) => Promise<void>
  onLocal: () => void
  notifications: Notification[]
  workspaceActivity?: Record<number, { working: boolean; activeSubagents: number }>
}

const MIN_WIDTH = 160
const MAX_WIDTH = 500
const STORAGE_KEY = 'ttmux.sidebar.width'
const CUSTOM_WIDTH_KEY = STORAGE_KEY + '.custom'

export default function Sidebar({ products, themes, panes, workspaces, activeId, onCollapse, onSelect, onReconnect, onClose, onRename, onChangeCwd, onSettings, onFiles, onMemory, toolsOpen, onTools, onBall, ballVisible, onToggleBall, remoteHost, remoteHosts, remoteHostsError, onRefreshRemoteHosts, onRemoteHostChange, loadRemoteSessions, onNewRemote, onRestoreRemote, onLocal, notifications, workspaceActivity }: Props) {
  const [renaming, setRenaming] = useState<{row: string; id: number} | null>(null)
  const [renameValue, setRenameValue] = useState('')

  // 可调宽度
  const [width, setWidth] = useState<number | undefined>(() => {
    const saved = Number(localStorage.getItem(STORAGE_KEY))
    const custom = localStorage.getItem(CUSTOM_WIDTH_KEY) === 'true'
    // 旧版会自动写入 201，按默认宽度处理。其余有效值来自手动调整。
    return saved >= MIN_WIDTH && saved <= MAX_WIDTH && (custom || saved !== 201) ? saved : undefined
  })
  const [resizing, setResizing] = useState(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(0)

  useEffect(() => {
    if (width === undefined) return
    localStorage.setItem(STORAGE_KEY, String(width))
    localStorage.setItem(CUSTOM_WIDTH_KEY, 'true')
  }, [width])

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setResizing(true)
    startXRef.current = e.clientX
    startWidthRef.current = e.currentTarget.parentElement!.getBoundingClientRect().width
  }, [])

  useEffect(() => {
    if (!resizing) return
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - startXRef.current
      const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidthRef.current + dx))
      setWidth(newWidth)
    }
    const onUp = () => setResizing(false)
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    return () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
  }, [resizing])

  function startRename(ws: Workspace, row: string) {
    setRenaming({id: ws.id, row})
    setRenameValue(ws.name)
  }

  function commitRename() {
    if (renaming && renameValue.trim()) {
      onRename(renaming.id, renameValue.trim())
    }
    setRenaming(null)
  }

  async function pickDir(id: number) {
    if (window.ttmux?.fs?.pickDir) {
      const path = await window.ttmux.fs.pickDir()
      if (path) onChangeCwd(id, path)
    }
  }

  const [menu, setMenu] = useState<string | null>(null)
  const [popoverHost, setPopoverHost] = useState<string | null>(null)
  const remoteAdd = useRef<HTMLButtonElement>(null)
  const hosts = Array.from(new Set([...(remoteHost ? [remoteHost] : []), ...remoteHosts]))
  const sessions = workspaces.map(ws=>({
    ws, leaves:leafPaneIds(ws.splits).map(id=>panes.get(id)).filter((p): p is PaneInfo=>!!p)
  }))
  return <aside className="terminal-nav" style={{width}}>
    <div className="workbench-product-row">{products}<SidebarToggle expanded onClick={onCollapse}/></div>
    <div className="nav-scroll">
      <h2 className="workspace-heading">工作区</h2>
      <div className="workspace-host-row">
        <Icon name="device"/><b>本机</b>
        <button type="button" className="session-add" onClick={onLocal} aria-label="打开本机终端" title="打开本机终端"><Icon name="plusCircle"/></button>
        <small>本地终端</small>
      </div>
      {[true,false].map(remote=>{
        const group = sessions.map(({ws,leaves}) => ({
          ws, leaves: leaves.filter(p => remote ? p.remote?.host === remoteHost : !p.remote)
        })).filter(s => s.leaves.length)
        if(!remote && !group.length)return null
        return <section key={String(remote)} aria-label={remote?'远端工作区':'本地会话'}>
          {remote ? <div className="workspace-host-row">
            <Icon name="server"/><b>远端工作区</b>
            <button ref={remoteAdd} type="button" className="session-add" aria-haspopup="dialog" aria-expanded={popoverHost !== null}
              aria-label="新建或恢复远端会话" title="新建或恢复远端会话"
              onClick={()=>setPopoverHost(remoteHost)}><Icon name="plusCircle"/></button>
            <label className="workspace-host-picker" title={remoteHost || '选择 SSH 主机'}>
              <span aria-hidden="true">{remoteHost || '选择主机'}</span><Icon name="chev"/>
              <select aria-label="切换远端工作区" value={remoteHost} onChange={e=>onRemoteHostChange(e.target.value)}
                onPointerDown={onRefreshRemoteHosts} onKeyDown={e=>{if([' ', 'Enter', 'ArrowDown', 'ArrowUp'].includes(e.key))onRefreshRemoteHosts()}}>
                {!remoteHost && <option value="" disabled>{hosts.length ? '选择主机' : '未发现 SSH 主机'}</option>}
                {hosts.map(host=><option key={host} value={host}>{host}</option>)}
              </select>
            </label>
            {popoverHost !== null && <RemoteSessionPopover host={popoverHost} anchor={remoteAdd}
              loadSessions={loadRemoteSessions} onCreate={onNewRemote} onRestore={onRestoreRemote}
              onCancel={()=>setPopoverHost(null)}/>}
          </div> : <h2>本地会话</h2>}
        {remote && remoteHostsError && <p className="remote-host-error" role="alert">{remoteHostsError}</p>}
        {group.map(({ws,leaves})=>{
          const pane = leaves.find(p => p.id === ws.activePaneId) ?? leaves[0]
          const row = JSON.stringify([remote ? remoteHost : null, ws.id])
          return <div key={ws.id} className="session-entry">
          <div className="session-row" data-active={ws.id===activeId && pane.id===ws.activePaneId} onContextMenu={e=>{e.preventDefault();setMenu(row)}}>
            {renaming?.row===row?<input aria-label="会话名称" autoFocus value={renameValue} onChange={e=>setRenameValue(e.target.value)} onBlur={commitRename} onKeyDown={e=>{if(e.key==='Enter')commitRename();if(e.key==='Escape')setRenaming(null)}}/>:
            <button className="nav-session" onClick={()=>{
              const phase = pane.remoteStatus?.phase
              if (remote && (pane.deferredRestore || (!pane.remoteStatus?.missingTmux && (phase==='paused' || phase==='waiting')))) onReconnect(ws.id,pane.id)
              else onSelect(ws.id,pane.id)
            }} onDoubleClick={()=>startRename(ws,row)} title={[ws.name,ws.topic,ws.cwd,ws.lastSession?.title,ws.notification].filter(Boolean).join('\n')}>
              <Icon name="term"/><span>{workspaceLabel(ws,pane.remote?.root)}</span>{(()=>{
                const act = workspaceActivity?.[ws.id]
                const running = Boolean(act && (act.working || act.activeSubagents > 0))
                if (running) {
                  const tip = act!.activeSubagents > 0 ? `${act!.activeSubagents} 个子智能体运行中` : 'Claude 正在执行'
                  return <i className="running-dot" title={tip} aria-label={tip}/>
                }
                const hasUnread = ws.unread || notifications.some(n => n.workspaceId === ws.id && !n.read && (ws.id !== activeId || n.type === 'attention' || n.type === 'error'))
                return hasUnread ? <i className="unread-dot" title="有未读更新"/> : null
              })()}
            </button>}
            <button className="session-more" aria-label={'管理 '+ws.name} onClick={()=>setMenu(menu===row?null:row)}>···</button>
            {remote && leaves.map(p=>{
              if (p.deferredRestore) return <button key={p.id} className="session-pending" aria-label={'恢复 '+ws.name}
                onClick={()=>onReconnect(ws.id,p.id)}>待恢复</button>
              const restore = p.remoteStatus?.phase === 'paused' && p.remoteStatus.missingTmux && p.remote?.claudeSessionId
              const action = restore ? '继续历史会话' : '重新连接'
              return <button key={p.id} className="session-retry" aria-label={action+' '+p.remote!.host+':'+p.remote!.session}
                aria-description={p.remoteStatus?.reason} data-phase={p.remoteStatus?.phase} title={restore ? action+' · '+p.remoteStatus?.reason : p.remoteStatus?.reason || action}
                style={restore ? {width:'auto',paddingInline:4,whiteSpace:'nowrap'} : undefined}
                onClick={()=>onReconnect(ws.id,p.id)}>{restore ? '继续' : <Icon name="reload"/>}</button>
            })}
          </div>
          {menu===row && <div className="session-menu" onKeyDown={e=>{if(e.key==='Escape')setMenu(null)}}><button onClick={()=>{setMenu(null);startRename(ws,row)}}>重命名</button>
            <button onClick={()=>{setMenu(null);void pickDir(ws.id)}}>选择本地目录…</button><button onClick={()=>{setMenu(null);onClose(ws.id)}}>关闭会话</button></div>}
        </div>})}</section>
      })}
      <h2>项目工具</h2>
      <button className="nav-tool" onClick={onFiles}><Icon name="folder"/>文件</button>
      <button className="nav-tool" onClick={onMemory}><Icon name="book"/>项目记忆</button>
      <button className="nav-tool" aria-pressed={toolsOpen} onClick={onTools}><Icon name="grid"/>工具</button>
      <div className="nav-tool-row">
        <button className="nav-tool" onClick={onBall}><Icon name="orb"/>悬浮球</button>
        <button
          type="button"
          role="switch"
          className="nav-switch"
          aria-label="显示悬浮球"
          aria-checked={ballVisible}
          title={ballVisible ? '隐藏悬浮球' : '显示悬浮球'}
          onClick={() => onToggleBall(!ballVisible)}
        />
      </div>
    </div><div className="nav-foot"><UpdateBar/><div className="workbench-settings-row"><button className="nav-tool" onClick={onSettings}><Icon name="sliders"/>设置与更新</button>{themes}</div></div>
    <div className="nav-handle" onMouseDown={onMouseDown} title="调整侧边栏宽度"/>
  </aside>
}
