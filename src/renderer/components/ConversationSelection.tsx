import React,{useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react'
import {terminalReady} from '../../shared/remoteWorkspace'
import type {PaneInfo} from '../App'
import './ConversationSelection.css'

type Draft={quote:string; question:string; pending?:boolean; reason?:string}
// 只在窗口内存中保留未发送的侧问，分屏重挂载时按远端会话取回。
const drafts=new Map<string,Draft>()
const listeners=new Set<()=>void>()
function subscribe(listener:()=>void){listeners.add(listener);return ()=>{listeners.delete(listener)}}
function save(key:string,draft?:Draft){
  if(draft)drafts.set(key,draft)
  else drafts.delete(key)
  for(const listener of listeners)listener()
}

type Pick={text:string; x:number; top:number; bottom:number}
type Props={pane:PaneInfo; reader:React.RefObject<HTMLDivElement>; visible:boolean; readOnly:boolean; terminal:()=>void}
export default function ConversationSelection({pane,reader,visible,readOnly,terminal}:Props){
  const sid=pane.remote?.claudeSessionId
  const key=JSON.stringify([pane.remote?.host,sid])
  const draft=useSyncExternalStore(subscribe,()=>drafts.get(key))
  const [pick,setPick]=useState<Pick|null>(null),[open,setOpen]=useState(false)
  const menu=useRef<HTMLDivElement>(null),generation=useRef(0)
  const connected=terminalReady(pane)&&!!sid
  const blocked=readOnly?'当前子会话只读':!connected?(pane.remoteStatus?.reason||'等待远端会话连接'):''
  const editing=open&&!!draft&&visible&&!readOnly
  useLayoutEffect(()=>()=>{generation.current++},[key,pane.ptyId,pane.remoteStatus?.clientToken,pane.remoteStatus?.identity,connected,visible,readOnly,editing])

  useEffect(()=>{
    const root=reader.current
    setPick(null)
    if(!root||!visible||editing)return
    function measure(){
      const selection=window.getSelection()
      if(!root||!selection?.rangeCount||selection.isCollapsed){setPick(null);return}
      const area=root.querySelector(readOnly?'.agent-thread':'.chat-scroll')
      const range=selection.getRangeAt(0)
      const inMessage=(node:Node)=>{
        const el=node instanceof Element?node:node.parentElement
        return area?.contains(node)&&!!el?.closest('.chat-message,.agent-message,.agent-delegation')
      }
      if(!area||!inMessage(range.startContainer)||!inMessage(range.endContainer)){setPick(null);return}
      const text=selection.toString(), bounds=root.getBoundingClientRect(), scroll=area.getBoundingClientRect()
      const rect=range.getBoundingClientRect(), top=Math.max(rect.top,scroll.top), bottom=Math.min(rect.bottom,scroll.bottom)
      if(!text.trim()||bottom<=top||rect.right<=scroll.left||rect.left>=scroll.right){setPick(null);return}
      setPick({text,x:(Math.max(rect.left,scroll.left)+Math.min(rect.right,scroll.right))/2-bounds.left,top:top-bounds.top,bottom:bottom-bounds.top})
    }
    function escape(e:KeyboardEvent){
      if(e.key==='Escape'&&root?.contains(window.getSelection()?.anchorNode??null))window.getSelection()?.removeAllRanges()
    }
    document.addEventListener('selectionchange',measure)
    root.addEventListener('scroll',measure,true)
    document.addEventListener('keydown',escape)
    const observer=new ResizeObserver(measure)
    observer.observe(root)
    return ()=>{
      observer.disconnect()
      document.removeEventListener('selectionchange',measure)
      root.removeEventListener('scroll',measure,true)
      document.removeEventListener('keydown',escape)
    }
  },[key,reader,readOnly,visible,editing])

  useLayoutEffect(()=>{
    const el=menu.current,root=reader.current
    if(!el||!root||!pick)return
    const {offsetWidth:w,offsetHeight:h}=el
    el.style.left=Math.max(4,Math.min(pick.x-w/2,root.clientWidth-w-4))+'px'
    el.style.top=(pick.top>=h+6?pick.top-h-6:Math.max(0,Math.min(pick.bottom+6,root.clientHeight-h)))+'px'
  },[pick,reader])

  function clearPick(){window.getSelection()?.removeAllRanges();setPick(null)}
  function add(text:string){
    if(blocked)return
    clearPick()
    window.dispatchEvent(new CustomEvent('ttmux:draft',{detail:{paneId:pane.id,sid:pane.remote?.claudeSessionId,text,quote:true}}))
  }
  function ask(text:string){
    if(readOnly||!sid||drafts.get(key)?.pending)return
    save(key,{quote:text,question:drafts.get(key)?.question||''})
    clearPick()
    setOpen(true)
  }
  async function submit(){
    const current=drafts.get(key)
    if(blocked||!editing||!current?.question.trim()||current.pending)return
    const pending={...current,pending:true,reason:''}
    save(key,pending)
    const started=generation.current
    try{
      const query='关于以下选文：\n'+current.quote+'\n\n问题：'+current.question.trim()
      const reply=await window.ttmuxSessionControls!(
        {id:pane.ptyId!,sid:pane.remote!.claudeSessionId!,token:pane.remoteStatus!.clientToken!,identity:pane.remoteStatus!.identity!},
        {op:'btw',query})
      if(reply.receipt!=='btw')throw Error(reply.reason||'未收到原生侧聊回执')
      save(key)
      if(generation.current===started){setOpen(false);terminal()}
    }catch(error){
      save(key,{...current,reason:error instanceof Error?error.message:String(error)})
    }
  }
  if(!visible||!sid)return null
  return <>
    {pick&&!editing&&<div className="chat-selection" role="group" aria-label="选文操作" ref={menu} onMouseDown={e=>e.preventDefault()}>
      <button type="button" disabled={!!blocked} title={blocked||undefined} onClick={()=>add(pick.text)}>添加到对话</button>
      <button type="button" disabled={readOnly||draft?.pending} title={readOnly?blocked:undefined} onClick={()=>ask(pick.text)}>在侧边聊天中提问</button>
    </div>}
    {editing&&<form className="chat-side-question" role="dialog" aria-label="在侧边聊天中提问" onSubmit={e=>{e.preventDefault();void submit()}}
      onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();setOpen(false)}}}>
      <header><strong>在侧边聊天中提问</strong><button type="button" aria-label="收起侧问" onClick={()=>setOpen(false)}>收起</button></header>
      <blockquote>{draft.quote}</blockquote>
      <textarea autoFocus rows={3} aria-label="侧问问题" placeholder="针对这段选文提问…" value={draft.question} disabled={draft.pending}
        onChange={e=>save(key,{...draft,question:e.target.value,reason:''})}/>
      {(blocked||draft.reason)&&<div className="chat-side-status" role="status"><span>{blocked||draft.reason}</span>
        <button type="button" onClick={terminal}>切换到终端模式</button></div>}
      <footer><span className="dialog-action-group"><button type="button" disabled={draft.pending} onClick={()=>{save(key);setOpen(false)}}>放弃草稿</button>
        <button type="submit" disabled={!!blocked||draft.pending||!draft.question.trim()}>{draft.pending?'等待回执…':'发送侧问'}</button></span></footer>
    </form>}
    {draft&&!editing&&!readOnly&&<button className="chat-side-resume" type="button" onClick={()=>setOpen(true)}>继续侧问</button>}
  </>
}
