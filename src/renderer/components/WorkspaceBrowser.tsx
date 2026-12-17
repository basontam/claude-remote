import React, {forwardRef,useCallback,useImperativeHandle,useLayoutEffect,useMemo,useRef,useState} from 'react'
import type {SplitNode, PaneInfo} from '../App'
import BrowserPane from './BrowserPane'
import SplitContainer, {type SplitContainerProps} from './SplitContainer'
import type {BrowserRequest,OpenBrowser} from './BrowserActions'
import {isClaudeSignIn} from '../../shared/claudeAuth'

export function collectLeafPaneIds(node:SplitNode):number[] {
  return node.type==='leaf'?[node.paneId]:[...collectLeafPaneIds(node.first),...collectLeafPaneIds(node.second)]
}

export type WorkspaceBrowserHandle = {open: OpenBrowser}
const WorkspaceBrowser = forwardRef<WorkspaceBrowserHandle,SplitContainerProps>(function WorkspaceBrowser(props,ref){
  const leaves=useMemo(()=>collectLeafPaneIds(props.node),[props.node])
  const existing=leaves.find(id=>props.panes.get(id)?.type==='browser')
  const [dock,setDock]=useState<'unmounted'|'visible'|'hidden'>('unmounted')
  const [requests,setRequests]=useState<BrowserRequest[]>([])
  const seq=useRef(0), pending=useRef(new Map<number,BrowserRequest>()), origin=useRef<HTMLElement|null>(null)
  const current=useRef<{leaves:number[];panes:Map<number,PaneInfo>;visible?:boolean}>({leaves,panes:props.panes,visible:props.visible})
  useLayoutEffect(()=>{current.current={leaves,panes:props.panes,visible:props.visible}},[leaves,props.panes,props.visible])
  const mounted=useRef(false)
  useLayoutEffect(()=>{
    mounted.current=true
    return ()=>{
      mounted.current=false
      for(const {target} of pending.current.values())if(target?.kind==='html')void window.ttmux.browser.releasePreview(target.preview.id)
      pending.current.clear()
    }
  },[])
  const hide=useCallback(()=>{setDock('hidden');if(origin.current?.isConnected)origin.current.focus({preventScroll:true})},[])
  const open=useCallback<OpenBrowser>((source,target)=>{
    if(!mounted.current || !current.current.leaves.includes(source) || !current.current.panes.has(source))return false
    if(target?.kind==='web'){
      try{
        const u=new URL(target.url)
        if(!['http:','https:'].includes(u.protocol))return false
        if(isClaudeSignIn(u)){
          void window.ttmux.url.openExternal(u.href)
          return true
        }
        target={kind:'web',url:u.href}
      }catch{return false}
    }
    const legacy=current.current.leaves.some(id=>current.current.panes.get(id)?.type==='browser')
    if(!legacy){
      if(current.current.visible && document.activeElement instanceof HTMLElement && !document.activeElement.closest('.workspace-browser-dock'))origin.current=document.activeElement
      setDock('visible')
    }
    if(target?.kind==='html'){
      const show=target.showSource
      target={...target,showSource:()=>{if(!current.current.leaves.includes(source)||!current.current.visible)return;if(!legacy)hide();show()}}
    }
    const request={seq:++seq.current,target}
    pending.current.set(request.seq,request)
    setRequests(prev=>[...prev,request])
    return true
  },[hide])
  useImperativeHandle(ref,()=>({open}),[open])
  const consume=useCallback((through:number)=>{
    for(const key of pending.current.keys())if(key<=through)pending.current.delete(key)
    setRequests(prev=>prev.filter(item=>item.seq>through))
  },[])
  return <div className="workspace-browser-layout">
    <div className="workspace-session-tree"><SplitContainer {...props} onOpenBrowser={open} browserPaneId={existing} browserRequests={requests} onBrowserConsumed={consume}/></div>
    {existing===undefined && dock!=='unmounted' && <aside className="workspace-browser-dock" aria-label="内置浏览器" hidden={dock==='hidden'}>
      <header><strong>内置浏览器</strong><button type="button" onClick={hide}>返回会话</button></header>
      <div className="relative flex-1 min-h-0"><BrowserPane url="about:blank" requests={requests} onConsumed={consume}/></div>
    </aside>}
  </div>
})
export default WorkspaceBrowser
