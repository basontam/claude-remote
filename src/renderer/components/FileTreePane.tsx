import WorkspaceTree from './WorkspaceTree'
import React, { useState, useEffect } from 'react'


export interface FileEntry {
  name: string
  path: string
  isDir: boolean
  children?: FileEntry[]
}

interface Props {
  rootPath: string
  onFileSelect?: (path: string) => void          // 单击：选中（用于 preview）
  onFileInsert?: (path: string) => void          // 双击：插入路径到终端
}

export default function FileTreePane({ rootPath, onFileSelect, onFileInsert }: Props) {
  const [currentRoot, setCurrentRoot] = useState<string>('')
  const [rootUnavailable, setRootUnavailable] = useState(false)
  const [version,setVersion]=useState(0)
  const load=React.useCallback(async(path:string)=>{
    const list=await window.ttmux.fs.readDir(path)
    return {entries:list.map((e:FileEntry&{unsupported?:boolean})=>({name:e.name,path:e.path,kind:e.unsupported?'unsupported' as const:e.isDir?'dir' as const:'file' as const}))}
  },[])
  useEffect(() => {
    let current = true
    setCurrentRoot(rootPath)
    setRootUnavailable(false)
    if (!rootPath) {
      void window.ttmux.fs.home().then(root => {
        if (!current) return
        setCurrentRoot(root)
        setRootUnavailable(!root)
      }).catch(() => { if (current) setRootUnavailable(true) })
    }
    return () => { current = false }
  }, [rootPath])

  async function pickDirectory() {
    if (window.ttmux?.fs?.pickDir) {
      const path = await window.ttmux.fs.pickDir()
      if (path) {
        setRootUnavailable(false)
        setCurrentRoot(path)
        setVersion(v=>v+1)
      }
    }
  }

  function goUp() {
    if (!currentRoot) return
    const root = currentRoot.match(/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?|\/)/i)?.[0] || ''
    const path = currentRoot.slice(root.length).replace(/[\\/]+$/, '')
    if (!path) return
    const lastSeparator = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
    setCurrentRoot(root + path.slice(0, lastSeparator < 0 ? 0 : lastSeparator) || '.')
  }

  return (
    <div className="h-full flex flex-col bg-term-bg">
      <div className="flex items-center gap-0.5 px-2 py-1.5 border-b border-border-subtle bg-sidebar-bg">
        <button
          onClick={goUp}
          className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover rounded"
          title="上一级目录"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="19" x2="12" y2="5" />
            <polyline points="5 12 12 5 19 12" />
          </svg>
        </button>
        <button
          onClick={()=>setVersion(v=>v+1)}
          className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover rounded"
          title="刷新目录"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
        </button>
        <button
          onClick={pickDirectory}
          className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover rounded"
          title="选择目录"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
        </button>
        <span className="text-xs text-text-muted truncate flex-1 ml-2" title={currentRoot}>
          {currentRoot}
        </span>
      </div>

      {rootUnavailable && <div role="status" className="px-3 py-2 text-sm text-text-muted">本机目录不可用，请选择目录。</div>}
      {currentRoot&&<WorkspaceTree key={version} root={currentRoot} load={load} open={e=>onFileSelect?.(e.path)}
        enter={e=>{if(e.kind==='dir')setCurrentRoot(e.path);else onFileInsert?.(e.path)}}
        drag={(ev,e)=>{ev.dataTransfer.setData('text/plain',e.path);ev.dataTransfer.setData('application/x-ttmux-path',e.path);ev.dataTransfer.effectAllowed='copyMove'}}/>}

      <div className="px-3 py-1 border-t border-border-subtle text-xs text-text-muted bg-sidebar-bg">
        单击预览 · 双击或拖动文件插入路径
      </div>
    </div>
  )
}
