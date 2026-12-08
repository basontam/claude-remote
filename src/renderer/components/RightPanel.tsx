import React, { useState, useRef, useCallback, useEffect } from 'react'
import FileTreePane from './FileTreePane'
import GitPanel from './GitPanel'
import SmartPreview from './SmartPreview'
import RemoteFilesPane from './RemoteFilesPane'
import type { PaneInfo } from '../App'
import { terminalReady, type FileDirectory } from '../../shared/remoteWorkspace'
import VaultPane from './VaultPane'
import KanbanPanel from './KanbanPanel'
import ContextLedger from './ContextLedger'
import ProjectHandoff from './ProjectHandoff'
import {handoffKey} from '../utils/projectHandoff'
import MemoryPanel from './MemoryPanel'
import PromptLibrary from './PromptLibrary'

export type RightPaneType = 'files' | 'git' | 'preview' | 'vault' | 'kanban' | 'usage' | 'memory' | 'prompts' | null

export interface WorkspaceOpenRequest {
  seq: number
  path: string
  scope: 'remote' | 'local'
}

interface Props {
  pane?:PaneInfo
  directory?: FileDirectory
  filesFocus: number
  localRoot?: string
  workspaceOpen?: WorkspaceOpenRequest | null
  onClearWorkspaceOpen?: () => void
  visible: boolean
  type: RightPaneType
  cwd: string
  fileCwd: string
  selectedFile: string
  activePaneId: number | null
  filePreviewError?: string
  onSelectFile: (path: string) => void
  onChangeType: (type: RightPaneType) => void
  onClearSelectedFile?: () => void
  onFileInsert?: (path: string) => void
  onResumeSession?: (session: any) => void
  onPromptInject?: (text: string) => void
}

const MIN_WIDTH = 200
const MAX_WIDTH = 800
const STORAGE_KEY = 'ttmux.rightPanel.width'

export default function RightPanel({ pane,directory,filesFocus,localRoot,workspaceOpen,onClearWorkspaceOpen,visible, type, cwd, fileCwd, selectedFile, activePaneId, filePreviewError, onSelectFile, onChangeType, onClearSelectedFile, onFileInsert, onResumeSession, onPromptInject }: Props) {
  const hasRemote = !!(directory || pane?.remote)
  const [local,setLocal]=useState(() => workspaceOpen ? (workspaceOpen.scope === 'local' || !hasRemote) : false)
  const lastFilesFocusRef = useRef(filesFocus)
  useEffect(() => {
    if (workspaceOpen) {
      setLocal(workspaceOpen.scope === 'local' || !hasRemote)
    }
  }, [workspaceOpen?.seq, workspaceOpen?.scope, hasRemote])
  useEffect(() => {
    if (filesFocus !== lastFilesFocusRef.current) {
      lastFilesFocusRef.current = filesFocus
      if (!workspaceOpen) setLocal(false)
    }
  }, [filesFocus, workspaceOpen])
  const filesTab=type==='files'||type==='preview'
  const [width, setWidth] = useState<number>(() => {
    const saved = localStorage.getItem(STORAGE_KEY)
    return saved ? Number(saved) : 360
  })
  const [resizing, setResizing] = useState(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(0)

  // 持久化宽度
  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, String(width))
  }, [width])

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setResizing(true)
    startXRef.current = e.clientX
    startWidthRef.current = width
  }, [width])

  useEffect(() => {
    if (!resizing) return

    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - startXRef.current
      const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidthRef.current - dx))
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

  if (!visible || !type) return null

  return (
    <div className="terminal-drawer" role="complementary" aria-label="项目面板">
      <div
        className="bg-sidebar-bg flex flex-col border-l border-border-subtle"
        style={{ width: `${width}px`, minWidth: `${MIN_WIDTH}px` }}
      >
        <header className="drawer-title"><strong>{{files:'文件',git:'Git 变更',kanban:'项目看板',usage:'用量与上下文',memory:pane?.remote?'项目交接':'项目记忆',prompts:'提示词库',vault:'历史会话',preview:'文件预览'}[type]}</strong>
          <button aria-label="关闭项目面板" onClick={()=>onChangeType(null)}>×</button></header>
        {/* 内容 */}
        {hasRemote && filesTab && <div className="flex gap-1 px-3 py-1 text-sm border-b border-border-subtle">
          <button aria-pressed={!local} className={`px-2 py-1 rounded hover:bg-surface-hover ${!local?'bg-surface-hover text-text-primary':'text-text-muted'}`} onClick={()=>{onClearWorkspaceOpen?.();setLocal(false);onChangeType('files')}}>服务器</button>
          <button aria-pressed={local} className={`px-2 py-1 rounded hover:bg-surface-hover ${local?'bg-surface-hover text-text-primary':'text-text-muted'}`} onClick={()=>{onClearWorkspaceOpen?.();setLocal(true);onChangeType('files')}}>本地</button>
        </div>}
        {filesTab && (!hasRemote||local) && filePreviewError && <div role="alert" className="px-3 py-2 text-xs break-words">HTML 预览不可用 · {filePreviewError}</div>}
        <div className="flex-1 overflow-hidden">
          {hasRemote && filesTab && !local && pane && (directory
            ? <RemoteFilesPane
                pane={pane}
                target={directory}
                projectRoot={workspaceOpen?.scope === 'remote' ? workspaceOpen.path : undefined}
                onResetProjectRoot={workspaceOpen?.scope === 'remote' ? onClearWorkspaceOpen : undefined}
                previewMode={type==='preview'}
                onPreview={v=>onChangeType(v?'preview':'files')}
              />
            : <div role="status" className="p-3 text-xs text-text-muted">{pane.remoteStatus?.phase==='connected'?'正在定位远端工作目录…':'等待接回远端会话'}</div>)}
          {filesTab && (!hasRemote||local) && <div className="h-full" hidden={type!=='files'}><FileTreePane rootPath={workspaceOpen?.scope === 'local' ? workspaceOpen.path : (hasRemote?localRoot||'':fileCwd)} onFileSelect={onSelectFile} onFileInsert={onFileInsert} /></div>}
          {type === 'git' && <GitPanel cwd={cwd} />}
          {type === 'kanban' && <KanbanPanel paneId={activePaneId} />}
          {type === 'usage' && <ContextLedger paneId={activePaneId} />}
          {type==='memory' && <div className="relative flex h-full flex-col overflow-y-auto">
            {pane?.remote && <div className="project-handoff shrink-0">
              <p className="px-3 pt-3 text-xs text-text-muted break-all">{pane.remote.host}{(pane.remote.attachmentRoot || directory?.root) && ' · '+(pane.remote.attachmentRoot || directory?.root)}</p>
              <ProjectHandoff key={handoffKey(pane.remote)} remote={pane.remote} paneId={pane.id} connected={terminalReady(pane)}/>
            </div>}
            <div className="min-h-[12rem] flex-1"><MemoryPanel cwd={cwd}/></div>
          </div>}
          {type === 'prompts' && <PromptLibrary onInject={onPromptInject} />}
          {type === 'vault' && <VaultPane cwd={cwd} onResumeSession={onResumeSession} />}
          {type === 'preview' && (!hasRemote||local) && <SmartPreview filePath={selectedFile} onClose={() => { onClearSelectedFile?.(); onChangeType('files') }} />}
        </div>
      </div>

      {/* 拖拽手柄（在右边缘） */}
      <div
        className={`w-1 cursor-col-resize hover:bg-accent/50 transition-colors flex-shrink-0 ${resizing ? 'bg-accent' : 'bg-surface'}`}
        onMouseDown={onMouseDown}
        title="拖动调整面板宽度"
      />
    </div>
  )
}
