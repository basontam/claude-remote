import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import Icon from './WorkbenchIcon'
import {FileEntryLabel} from './FileTypeIcon'
import './WorkspaceTree.css'

export interface TreeEntry{name:string;path:string;kind:'file'|'dir'|'unsupported'}
type Page={entries:TreeEntry[];more?:boolean}
interface Actions{
  load:(path:string,offset:number,signal:AbortSignal)=>Promise<Page>
  open:(file:TreeEntry)=>void; enter?:(file:TreeEntry)=>void
  drag?:(event:React.DragEvent,file:TreeEntry)=>void; menu?:(event:React.MouseEvent,file:TreeEntry)=>void
  navigateFolders?:boolean; remove?:(file:TreeEntry)=>void
  download?:(file:TreeEntry)=>void; disabled?:boolean
}
type BranchActions=Actions&{revealPath?:string;revealRow:React.RefObject<HTMLButtonElement>}
const compare=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'})
function Branch({path,level,actions,selected,select}:{path:string;level:number;actions:BranchActions;selected:string;select:(s:string)=>void}){
  const [expanded,setExpanded]=useState(new Set<string>()),[entries,setEntries]=useState<TreeEntry[]>([])
  const [offset,page]=useState(0),[more,setMore]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState(''),[retry,setRetry]=useState(0)
  const [loadedOffset,setLoadedOffset]=useState(-1)
  useEffect(()=>{
    const controller=new AbortController()
    setLoading(true);setError('')
    actions.load(path,offset,controller.signal).then(p=>{
      if(controller.signal.aborted)return
      setEntries(old=>(offset?[...new Map([...old,...p.entries].map(e=>[e.path,e])).values()]:p.entries).sort((a,b)=>Number(b.kind==='dir')-Number(a.kind==='dir')||compare.compare(a.name,b.name)))
      setMore(!!p.more);setLoadedOffset(offset)
    }).catch(e=>{if(!controller.signal.aborted)setError(e.message)}).finally(()=>{if(!controller.signal.aborted)setLoading(false)})
    return ()=>controller.abort()
  },[actions.load,path,offset,retry])
  const {revealPath,revealRow,disabled}=actions
  const searching=!!revealPath && (!path || revealPath.startsWith(path+'/'))
  const next=searching?entries.find(e=>e.path===revealPath || (e.kind==='dir'&&revealPath?.startsWith(e.path+'/'))):undefined
  useLayoutEffect(()=>{
    if(!revealPath||disabled||loading||error||loadedOffset!==offset)return
    // 目录内容加载后再滚动一次，使选中行及其首批子项一起可见。
    if(path===revealPath){revealRow.current?.scrollIntoView({block:'center',inline:'nearest'});return}
    if(!searching)return
    if(!next){if(more)page(offset+200);return}
    if(next.kind==='unsupported')return
    if(next.kind==='dir'&&!expanded.has(next.path))setExpanded(old=>new Set(old).add(next.path))
    if(next.path===revealPath){
      select(next.path)
      revealRow.current?.scrollIntoView({block:'center',inline:'nearest'})
    }
  },[revealPath,revealRow,disabled,loading,error,loadedOffset,offset,path,searching,more,next,expanded,select])
  function toggle(p:string){setExpanded(set=>{const next=new Set(set);if(next.has(p))next.delete(p);else next.add(p);return next})}
  return <div role={level===1?'tree':'group'} aria-label={level===1?'文件树':undefined}>
    {entries.map(e=>{
      const dir=e.kind==='dir',isOpen=expanded.has(e.path)
      return <div key={e.path}><div className="file-list-row" data-selected={selected===e.path} style={{paddingLeft:5+(level-1)*15}}>
        <button ref={e.path===revealPath?revealRow:undefined} role="treeitem" className="file-list-item" aria-label={e.name} aria-level={level} aria-expanded={dir&&!actions.navigateFolders?isOpen:undefined} aria-selected={selected===e.path}
          disabled={actions.disabled||e.kind==='unsupported'} title={e.path} draggable={!dir&&!!actions.drag}
          onDragStart={event=>actions.drag?.(event,e)} onContextMenu={event=>actions.menu?.(event,e)}
          onClick={()=>{select(e.path);if(!dir)actions.open(e);else if(actions.navigateFolders)actions.enter?.(e);else toggle(e.path)}}
          onDoubleClick={actions.navigateFolders?undefined:()=>actions.enter?.(e)}
          onKeyDown={ev=>{
            if(ev.key==='ArrowRight'&&dir&&!isOpen){ev.preventDefault();if(actions.navigateFolders)actions.enter?.(e);else toggle(e.path);return}
            if(ev.key==='ArrowLeft'&&dir&&isOpen){ev.preventDefault();toggle(e.path);return}
            const items=Array.from(ev.currentTarget.closest('[role=tree]')!.querySelectorAll<HTMLButtonElement>('[role=treeitem]:not(:disabled)'))
            const index=items.indexOf(ev.currentTarget)
            let next:HTMLButtonElement|undefined
            if(ev.key==='ArrowDown'||(ev.key==='ArrowRight'&&isOpen))next=items[index+1]
            else if(ev.key==='ArrowUp')next=items[index-1]
            else if(ev.key==='Home')next=items[0]
            else if(ev.key==='End')next=items.at(-1)
            else if(ev.key==='ArrowLeft')next=items.slice(0,index).reverse().find(item=>Number(item.getAttribute('aria-level'))<level)
            if(next){ev.preventDefault();next.focus()}
          }}>
          <FileEntryLabel name={e.name} kind={e.kind}/>
          {dir && <svg aria-hidden="true" className="file-chevron" data-open={isOpen} viewBox="0 0 16 16"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg>}
        </button>{actions.download&&e.kind==='file'&&<button className="file-download" aria-label={'下载 '+e.name} disabled={actions.disabled} onClick={()=>actions.download!(e)}>下载到…</button>}
        {actions.remove && e.kind==='file' && <button type="button" className="file-remove" aria-label={'删除 '+e.name} title={'删除 '+e.name}
          disabled={actions.disabled} onClick={()=>actions.remove!(e)}><Icon name="trash"/></button>}</div>
        {dir&&isOpen&&<Branch path={e.path} level={level+1} actions={actions} selected={selected} select={select}/>}
      </div>})}
    {loading&&<small className="file-list-note">正在读取…</small>}
    {error&&<small role="alert" className="file-list-note">{error} <button onClick={()=>setRetry(n=>n+1)}>重试</button></small>}
    {!loading&&!error&&!entries.length&&<small className="file-list-note">空目录</small>}
    {searching&&!disabled&&!loading&&!error&&!more&&!next&&<small role="status" className="file-list-note">目录内容已变化，未找到引用的条目</small>}
    {more&&!loading&&!error&&<button className="file-list-note" onClick={()=>page(n=>n+200)}>显示更多文件</button>}
  </div>
}
export default function WorkspaceTree({root,revealPath,...actions}:Actions&{root:string;revealPath?:string}){
  const [selected,select]=useState(''),[tracking,track]=useState(revealPath)
  const revealRow=useRef<HTMLButtonElement>(null)
  useLayoutEffect(()=>track(revealPath),[root,revealPath])
  const takeOver=()=>track(undefined)
  return <div className="workspace-file-tree" onPointerDownCapture={takeOver} onKeyDownCapture={takeOver}
    onClickCapture={takeOver} onWheelCapture={takeOver}>
    <Branch key={root} path={root} level={1} actions={{...actions,revealPath:tracking===revealPath?tracking:undefined,revealRow}} selected={selected} select={select}/>
  </div>
}
