import {copyRemoteReference} from './fileReference'
import WorkspaceTree, {type TreeEntry} from './WorkspaceTree'
import RemoteFileDeleteDialog from './RemoteFileDeleteDialog'
import RemoteFolderCreateDialog from './RemoteFolderCreateDialog'
import Icon from './WorkbenchIcon'
import DirectoryNavigation from './DirectoryNavigation'
import React, { useEffect, useRef, useState } from 'react'
import type { PaneInfo } from '../App'
import type { FileDirectory } from '../../shared/remoteWorkspace'
import SmartPreview from './SmartPreview'
import { loadRemotePreviewImageUrl } from './InlineChatImage'
import {remoteFileError} from '../utils/implicitPath'
import {resolveRelativePreviewPath} from '../utils/codeHighlight'

type Entry = { name: string; kind: 'dir' | 'file' | 'unsupported'; size: number }
interface Props {
  initialPath?: string
  downloadReason?:string
  inspectFile?:(path:string,line?:number)=>void
  heading?:string
  initialFile?: string
  line?: number
  fullscreen?: boolean
  copyPath?: string
  pane: PaneInfo
  target: FileDirectory
  projectRoot?: string
  onResetProjectRoot?: () => void
  previewMode: boolean
  onPreview: (open: boolean) => void
}

export default function RemoteFilesPane(props:Props){
  return <RemoteDirectory key={JSON.stringify([props.pane.ptyId,props.target.key,props.projectRoot||'',props.initialPath,props.initialFile])} {...props}/>
}
function RemoteDirectory({
  pane,
  target,
  projectRoot,
  onResetProjectRoot,
  previewMode,
  onPreview,
  initialPath = '',
  initialFile,
  inspectFile,
  heading,
  downloadReason,
  line,
  fullscreen,
  copyPath,
}: Props) {
  const online = !!target.root && (!pane.remote || pane.remoteStatus?.phase === 'connected'),
    api = window.ttmux.remote
  const [path, setPath] = useState(initialPath),
    [refresh, reload] = useState(0)
  // 打开文件引用直达预览时，惰性延迟挂载隐藏的文件树，避免抢占首屏预览请求。
  const [treeNeeded, setTreeNeeded] = useState(() => !initialFile || !!downloadReason)
  const [err,setErr]=useState('')
  const [creatingFolder,setCreatingFolder]=useState(false)
  const [deleteEntry,setDeleteEntry]=useState<TreeEntry | null>(null)
  const [failedPreview, setFailedPreview] = useState('')
  const [cache, setCache] = useState<{ name: string; path: string } | null>(null)
  const [progress, setProgress] = useState(''),
    [task, setTask] = useState(false)
  const active = useRef('')
  useEffect(
    () =>
      api.onProgress((req, n, total) => {
        if (active.current === req) setProgress(total ? Math.round((n / total) * 100) + '%' : '0 B')
      }),
    [],
  )
  const cancel = () => {
    const req = active.current
    active.current = ''
    if (req) void api.cancel(req)
    setTask(false)
    setProgress('')
  }
  useEffect(
    () => () => {
      const req = active.current
      active.current = ''
      if (req) void api.cancel(req)
    },
    [],
  )
  const load=React.useCallback(async(dir:string,offset:number,signal:AbortSignal)=>{
    if(!online||pane.ptyId==null)throw Error('远端目录未连接')
    const req=crypto.randomUUID()
    const cancel=()=>{void api.cancel(req)}
    signal.addEventListener('abort',cancel,{once:true})
    try{const page=await api.files(pane.ptyId,target.key,req,'list',dir,offset,projectRoot)
      return {more:page.more,entries:page.entries.map((e:Entry)=>({...e,path:[dir,e.name].filter(Boolean).join('/')}))}
    }catch(e){throw Error(remoteFileError(e))}finally{signal.removeEventListener('abort',cancel)}
  },[online,pane.ptyId,target.key,projectRoot])
  const location=useRef<HTMLElement>(null)
  React.useLayoutEffect(()=>{
    if(location.current)location.current.scrollLeft=location.current.scrollWidth
  },[path,previewMode])
  const effectiveRoot = projectRoot || target.root
  const locatedPath=[initialPath,initialFile].filter(Boolean).join('/')
  const reference=(p:string)=>[effectiveRoot?.replace(/\/$/,''),p].filter(Boolean).join('/').replace(/^\/opt\/claude-code\/workspace(?=\/|$)/,'/workspace')
  async function transfer(name:string, mode:'preview'|'download'|'upload') {
    if(pane.ptyId==null || !online || active.current)return
    const req=active.current=crypto.randomUUID()
    setErr('')
    setFailedPreview('')
    setTask(true)
    setProgress(mode === 'preview' ? '读取中' : mode === 'upload' ? '选择上传文件…' : '下载中')
    try {
      const dest = await api.files(pane.ptyId, target.key, req, mode, name, 0, projectRoot)
      if (active.current !== req) return
      if (!dest) { setProgress(''); return }
      if (mode === 'upload') {
        setProgress('已上传：' + dest)
        reload(n => n + 1)
      } else if (mode === 'preview') {
        setProgress('')
        setCache({ name, path: dest })
        onPreview(true)
      } else setProgress('已下载：' + dest)
    } catch (e) {
      if (active.current === req) {
        setProgress('')
        setErr(remoteFileError(e))
        if (mode === 'upload') reload(n => n + 1)
        if (mode === 'preview') setFailedPreview(name)
      }
    } finally {
      if (mode === 'upload' && active.current !== req) reload(n => n + 1)
      if (active.current === req) {
        active.current = ''
        setTask(false)
      }
    }
  }
  useEffect(()=>{
    if(initialFile && online && !downloadReason)void transfer(locatedPath,'preview')
  },[locatedPath,online,downloadReason])
  useEffect(()=>{
    if(!initialFile || downloadReason || err || failedPreview)setTreeNeeded(true)
  },[initialFile,downloadReason,err,failedPreview])
  const move = (p: string) => {
    cancel()
    setErr('')
    setFailedPreview('')
    if(inspectFile){inspectFile(p);return}
    setPath(p)
    onPreview(false)
  }
  return (
    <div className="remote-file-browser flex flex-col h-full min-h-0 text-xs">
      <div className="remote-location px-3 py-2 border-b border-border-subtle flex items-center gap-2">
        <nav ref={location} style={{scrollbarWidth:'thin'}} aria-label="远端文件位置" className="flex flex-1 items-center gap-1 overflow-x-auto" title={target.host + ':' + (effectiveRoot || '')}>
          <button aria-current={!path&&!locatedPath?'location':undefined} onClick={()=>move('')}>{effectiveRoot?.split('/').filter(Boolean).pop() || target.host}</button>
          {path.split('/').filter(Boolean).map((name,i,items)=><React.Fragment key={i}><span aria-hidden="true">›</span><button aria-current={i===items.length-1?'location':undefined} onClick={()=>move(items.slice(0,i+1).join('/'))}>{name}</button></React.Fragment>)}
        </nav>
        {onResetProjectRoot && projectRoot && <button className="shrink-0 whitespace-nowrap text-accent" onClick={onResetProjectRoot}>返回会话目录</button>}
        {inspectFile && previewMode && cache && <button className="shrink-0 whitespace-nowrap" onClick={()=>{setTreeNeeded(true);onPreview(false)}}>在文件树中定位</button>}
        {target.loginFallback && !projectRoot && <span className="text-text-muted">登录目录</span>}
      </div>
      {heading&&!previewMode&&<h2 className="chat-asset-title" title={heading}>{heading}</h2>}
      {target.error && <div className="p-2 text-red-400" role="alert">{target.error}</div>}
      {!online && !target.error && (
        <div className="p-2 text-text-muted" role="status">
          离线{cache ? ' · 当前显示缓存' : ''}
        </div>
      )}
      {err && (
        <div className="p-2 text-sm text-text-primary break-words" role="alert">
          {err}
        </div>
      )}
      {failedPreview && !initialFile && <button className="self-start px-3 pb-2 text-accent" onClick={()=>void transfer(failedPreview,'download')}>下载此文件…</button>}
      {(task || progress) && (
        <div className="flex justify-between p-2 truncate" role="status">
          {progress}{!task && progress.startsWith('已下载') && pane.ptyId!=null && <button onClick={()=>api.revealDownload(pane.ptyId!)}>在文件夹中显示</button>}
          {task && <button onClick={cancel}>取消</button>}
        </div>
      )}
      {previewMode && cache && (
        <div className="flex flex-1 min-h-0 flex-col">
          {!heading&&<button className="px-3 py-2 self-start text-accent" onClick={() => onPreview(false)}>‹ 返回文件树</button>}
          <div className="flex-1 min-h-0">
            <SmartPreview
              key={cache.path}
              filePath={cache.path}
              copyPath={copyPath || reference(cache.name)}
              embedded={!!heading}
              fullscreen={fullscreen}
              line={cache.name===[initialPath,initialFile].filter(Boolean).join('/')?line:undefined}
              remote
              onOpenRelativePath={href => {
                const resolved = resolveRelativePreviewPath(cache.name, href)
                if (!resolved) return
                if (inspectFile) inspectFile(resolved.path, resolved.line)
                else void transfer(resolved.path, 'preview')
              }}
              resolveImage={online && pane.ptyId != null ? async (src: string) => {
                const resolved = resolveRelativePreviewPath(cache.name, src)
                if (!resolved) return null
                return loadRemotePreviewImageUrl({
                  ptyId: pane.ptyId!,
                  directoryKey: target.key,
                  relPath: resolved.path,
                  projectRoot,
                })
              } : undefined}
              onClose={heading?undefined:() => onPreview(false)}
            />
          </div>
        </div>
      )}
      <div className="flex-col flex-1 min-h-0" style={{display:previewMode && cache ? 'none':'flex'}}>
            <DirectoryNavigation disabled={!online || task} canGoUp={!!path} up={()=>move(path.split('/').slice(0,-1).join('/'))}
              refresh={()=>reload(n=>n+1)}>
              {!inspectFile && !previewMode && <>
                <button type="button" title="新建文件夹" aria-label="新建文件夹" disabled={!online || task || pane.ptyId==null}
                  onClick={()=>setCreatingFolder(true)}><Icon name="folderPlus"/><span>新建文件夹</span></button>
                <button type="button" title={'上传到「'+((path || effectiveRoot)?.split('/').filter(Boolean).pop() || target.host)+'」'} aria-label="上传" disabled={!online || task || pane.ptyId==null}
                  onClick={()=>void transfer(path,'upload')}><Icon name="up"/><span>上传</span></button>
              </>}
            </DirectoryNavigation>
            {downloadReason&&<p className="px-3 py-2 text-text-muted">{downloadReason}</p>}
            {initialFile && (downloadReason||err) && <button onClick={()=>void transfer([initialPath,initialFile].filter(Boolean).join('/'),'download')}>下载此文件…</button>}
            {treeNeeded && <WorkspaceTree key={target.key+':'+refresh} root={inspectFile?'':path} revealPath={inspectFile&&!previewMode?locatedPath:undefined} load={load} disabled={task||!online}
              open={e=>{
                if(inspectFile && cache?.name===e.path)onPreview(true)
                else if(inspectFile)inspectFile(e.path)
                else void transfer(e.path,'preview')
              }}
              navigateFolders={!inspectFile} remove={!inspectFile && !previewMode ? setDeleteEntry : undefined}
              enter={e=>{if(e.kind==='dir')move(e.path)}}
              drag={(ev,e)=>{const full=reference(e.path);ev.dataTransfer.setData('application/x-ttmux-reference',JSON.stringify({host:target.host,path:full}));ev.dataTransfer.setData('text/plain',full)}}
              menu={(ev,e)=>{ev.preventDefault();void copyRemoteReference(target.host,reference(e.path))}}
              download={e=>void transfer(e.path,'download')}/>}
      </div>
      {deleteEntry && online && effectiveRoot && pane.ptyId!=null && <RemoteFileDeleteDialog name={deleteEntry.name}
        parent={[effectiveRoot.replace(/\/$/,''),...deleteEntry.path.split('/').slice(0,-1)].join('/') || '/'}
        close={()=>setDeleteEntry(null)} remove={async ()=>{
          await api.files(pane.ptyId!,target.key,crypto.randomUUID(),'delete-file',deleteEntry.path,0,projectRoot)
          setProgress('')
          setErr('')
          if(cache?.name===deleteEntry.path)setCache(null)
          reload(n=>n+1)
        }}/>}
      {creatingFolder && effectiveRoot && pane.ptyId!=null && <RemoteFolderCreateDialog host={target.host}
        parent={[effectiveRoot.replace(/\/$/,''),path].filter(Boolean).join('/') || '/'} close={()=>setCreatingFolder(false)}
        create={async name=>{
          await api.createFolder(pane.ptyId!,target.key,path,name,projectRoot)
          move([path,name].filter(Boolean).join('/'))
        }}/>}
    </div>
  )
}
