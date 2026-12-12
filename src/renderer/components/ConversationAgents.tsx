import React,{memo,useEffect,useId,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {mergeEvents,terminalAgentPhase,type ConversationEvent,type Reference} from '../../shared/conversation'
import {deliveryReference,referenceKey} from './fileReference'
import {modelTitle} from '../../shared/sessionControls'
import Icon from './WorkbenchIcon'
import ChatMarkdown from './ChatMarkdown'
import ConversationMarkdown from './ConversationMarkdown'
import {pollConversation,type ConversationBinding} from './ConversationPolling'
import ToolRow from './ConversationToolRow'
import FileTypeIcon,{ClaudeMark} from './FileTypeIcon'

type Update=NonNullable<ConversationEvent['agent']>
interface Agent {
  key:string; source:string; cwd:string; name:string; phase:Update['phase']; startedAt?:number; phaseTime?:number; task?:string; childId?:string
  activity:string[]; result:string[]; files:Map<string,string>
}
export function collectAgents(records:ConversationEvent[]){
  const agents=new Map<string,Agent>()
  const byChild=new Map<string,string|null>()
  for(const event of records){
    const update=event.agent
    if(event.kind!=='agent'||!update?.key||!update.childId||update.record==='notice')continue
    const prev=byChild.get(update.childId)
    if(prev===undefined)byChild.set(update.childId,update.key)
    else if(prev!==update.key)byChild.set(update.childId,null)
  }
  for(const event of records){
    const update=event.agent
    if(event.kind!=='agent'||!update)continue
    const linked=update.taskId?byChild.get(update.taskId):undefined
    const key=update.key||(update.record==='notice'&&linked?linked:'')
    if(!key)continue
    let agent=agents.get(key)
    if(!agent){
      const firstTs=Date.parse(event.time)
      agent={key,source:event.id,cwd:event.cwd,name:'子任务',phase:'unknown',startedAt:Number.isFinite(firstTs)?firstTs:undefined,activity:[],result:[],files:new Map()}
      agents.set(agent.key,agent)
    }
    if(update.name)agent.name=update.name
    if(update.task)agent.task=update.task
    if(update.childId && !agent.childId)agent.childId=update.childId
    if(update.record!=='link'){
      const stamp=Date.parse(event.time)
      if(Number.isFinite(stamp) && agent.startedAt==null)agent.startedAt=stamp
      const terminal=terminalAgentPhase(agent.phase)
      // 分页补关联及历史压缩重放时，旧的启动回执不能覆盖已经确认的终态。
      if(!terminal || terminalAgentPhase(update.phase) &&
        (agent.phaseTime==null || Number.isFinite(stamp) && stamp>=agent.phaseTime)){
        agent.phase=update.phase
        agent.phaseTime=Number.isFinite(stamp)?stamp:undefined
      }
    }
    if(update.activity&&agent.activity.at(-1)!==update.activity)agent.activity.push(update.activity)
    if(update.result&&!agent.result.includes(update.result))agent.result.push(update.result)
    for(const file of update.files||[])agent.files.set(file,event.cwd||agent.cwd)
  }
  return agents
}

// 主回合的结束不等于后台任务结束。只有带子会话 ID 的运行回执或 CLI 明示的数量
// 可以跨过空闲提示，单独的历史 spawn 仍由空闲防抖清除。
export function runningAgentSummary(agents:Map<string,Agent>,footerCount=0){
  let count=0,confirmed=0
  let earliest:number|undefined
  for(const agent of agents.values()){
    if(agent.phase!=='running'&&agent.phase!=='queued')continue
    count++
    if(agent.phase==='running'&&agent.childId)confirmed++
    if(agent.startedAt&&(earliest==null||agent.startedAt<earliest))earliest=agent.startedAt
  }
  return {count:Math.max(count,footerCount),confirmed:Math.max(confirmed,footerCount),earliest}
}
const phaseLabels={running:'运行中',queued:'排队中',completed:'已完成',failed:'失败',stopped:'已停止',unknown:'待确认'}
function formatAgentClock(startedAt?:number, now=Date.now()){
  const sec=Math.max(1,Math.floor((now-(startedAt||now))/1000))
  const m=Math.floor(sec/60), s=sec%60
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`
}
function status(agent:Agent,connected:boolean){
  return !connected&&(agent.phase==='running'||agent.phase==='queued')?'待确认':phaseLabels[agent.phase]
}
function AgentIcon({index}:{index:number}){
  const variant=index%5
  return <svg aria-hidden="true" className={'agent-icon agent-icon-'+variant} viewBox="0 0 20 20" fill="currentColor">
    {variant===3?Array.from({length:8},(_,i)=><rect key={i} x="8.8" y="1" width="2.4" height="7" rx="1.2" transform={'rotate('+i*45+' 10 10)'}/>)
      :Array.from({length:variant===1?3:5},(_,i)=><circle key={i} cx="10" cy="6.5" r="5.2" transform={'rotate('+i*(variant===1?120:72)+' 10 10)'} stroke="var(--desk-plane)" strokeWidth=".6" fillOpacity=".77"/>)}
  </svg>
}
interface History {model?:string;identity:string;offset:number;records:ConversationEvent[]}
export function useAgentHistory(agent:Agent|undefined,source:ConversationBinding,active:boolean,epoch:number){
  const key=agent?.key,child=agent?.childId
  const cache=useMemo(()=>new Map<string,History>(),[epoch])
  const [,refresh]=useState(0),[error,setError]=useState('')
  const refreshRef=useRef<()=>void>()
  useEffect(()=>{
    setError('')
    if(!active||!key||!child)return
    const cacheKey=JSON.stringify([key,child])
    const poll=pollConversation(source,()=>{
      const old=cache.get(cacheKey)
      return window.ttmux.remote.subagentTranscript(source.pty,key,child,old?.identity||'',old?.offset||0)
    },page=>{
      const old=cache.get(cacheKey)
      const records=mergeEvents(old?.records||[],page)
      const model=page.model || (!page.reset?old?.model:undefined)
      cache.set(cacheKey,{identity:page.identity,offset:page.offset,records,model})
      if(records!==old?.records || model!==old?.model)refresh(n=>n+1)
      setError('')
    },setError)
    refreshRef.current=poll.refresh
    return ()=>{poll.stop();refreshRef.current=undefined}
  },[key,child,source,active,cache])
  return {page:cache.get(JSON.stringify([key,child])),error,refresh:()=>refreshRef.current?.()}
}
const AgentRow=memo(function AgentRow({id,name,index,label,active,startedAt,selected,choose}:{
  id:string;name:string;index:number;label:string;active?:boolean;startedAt?:number;selected:boolean;choose:(key:string)=>void
}){
  const [now,setNow]=useState(()=>Date.now())
  const mountAt=useRef(Date.now())
  useEffect(()=>{
    if(!active)return
    mountAt.current=startedAt||Date.now()
    setNow(Date.now())
    const timer=setInterval(()=>setNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[active,startedAt])
  const suffix=active?`${label}（${formatAgentClock(startedAt||mountAt.current,now)}）`:label
  return <button type="button" className="agent-row" aria-current={selected?'true':undefined} onClick={()=>choose(id)}>
    <AgentIcon index={index}/><span title={name}>{name}</span><small data-running={active?'true':undefined}>{suffix}</small>
  </button>
})

interface ListProps {
  agents:Map<string,Agent>;selected?:Agent;choose:(key:string)=>void;close:()=>void
  connected:boolean;narrow:boolean;expanded:boolean;setExpanded:(expanded:boolean)=>void
  earlier?:()=>void;loadingEarlier?:boolean
}
export default function ConversationAgents({agents,selected,choose,close,connected,narrow,expanded,setExpanded,earlier,loadingEarlier}:ListProps){
  const historyId=useId()
  const rows=useMemo(()=>[...agents.values()].map((agent,index)=>({agent,index})),[agents])
  const completed=useMemo(()=>rows.filter(({agent})=>agent.phase==='completed'),[rows])
  const renderRow=({agent,index}:typeof rows[number])=><AgentRow key={agent.key} id={agent.key} name={agent.name}
    index={index} label={status(agent,connected)} active={connected&&(agent.phase==='running'||agent.phase==='queued')}
    startedAt={agent.startedAt} selected={agent.key===selected?.key} choose={choose}/>
  return <aside className="chat-agents" aria-label="子智能体" onKeyDown={e=>{
    if(e.key==='Escape'){e.stopPropagation();close()}
  }}>
    <header className="agent-header"><h2>子智能体</h2><button type="button" aria-label="收起子智能体" onClick={close}>收起</button></header>
    <div className="agent-list">
      {rows.filter(({agent})=>agent.phase!=='completed').map(renderRow)}
      {completed.length>0&&<>
        <button type="button" className="agent-history-toggle" aria-label={`已完成 ${completed.length}，${expanded?'已展开':'已收起'}`} aria-expanded={expanded} aria-controls={historyId} onClick={()=>setExpanded(!expanded)}>
          <svg aria-hidden="true" viewBox="0 0 16 16"><path d="m6 4 4 4-4 4"/></svg>
          <span>已完成 <small>{completed.length}</small></span>
        </button>
        <div id={historyId} hidden={!expanded}>{expanded&&completed.map(renderRow)}</div>
      </>}
      {earlier&&<button type="button" className="agent-earlier" disabled={!connected||loadingEarlier} onClick={earlier}>加载更早子任务</button>}
    </div>
  </aside>
}
interface ReaderProps {
  agent:Agent;index:number;connected:boolean;root:string;open:(ref:Reference)=>void;history:ReturnType<typeof useAgentHistory>
  back:()=>void;tasks?:()=>void;notice:string
}
export function AgentReader({agent,index,connected,root,open,history,back,tasks,notice}:ReaderProps){
  const records=history.page?.records
  const results=useMemo(()=>{
    const map=new Map<string,ConversationEvent>()
    for(const event of records||[])if(event.kind==='result'&&event.tool)map.set(event.tool,event)
    return map
  },[records])
  const events=useMemo(()=>{
    const starts=new Set(records?.filter(e=>e.kind==='start').map(e=>e.tool))
    return records?.filter(e=>['user','assistant','start','notice'].includes(e.kind)||(e.kind==='result'&&!starts.has(e.tool)))||[]
  },[records])
  const scroll=useRef<HTMLDivElement>(null),follow=useRef(false)
  useLayoutEffect(()=>{if(follow.current&&scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight},[records,agent.activity.length,agent.result.length])
  const ctx={cwd:agent.cwd,root,open}
  const files=new Map<string,Reference|null>()
  for(const [name,cwd] of agent.files){const ref=deliveryReference(name,cwd,root);files.set(ref?referenceKey(ref):name,ref)}
  for(const e of events){
    if(e.kind!=='start'||!e.path||!['Write','Edit','MultiEdit','NotebookEdit'].includes(e.name||'')||results.get(e.tool||'')?.failed!==false)continue
    const ref=deliveryReference(e.path,e.cwd,root)
    if(ref)files.set(referenceKey(ref),ref)
  }
  const message=!connected?'远端已离线':history.error?'子会话记录暂不可用':!agent.childId||history.page?'暂无子会话记录':'正在读取子会话…'
  return <section className="agent-reader" aria-label="子智能体会话">
    <header className="agent-reader-header"><div className="agent-title"><button className="agent-back" title="返回主会话" aria-label="返回主会话" onClick={back}><Icon name="back"/></button><AgentIcon index={index}/><h1 title={agent.name}>{agent.name}</h1></div>
      <span className="agent-model" aria-label="子智能体模型" title={history.page?.model}>{history.page?.model?modelTitle(history.page.model):history.page||history.error||!agent.childId?'型号未回传':'正在读取型号…'}</span>
      <small>子智能体 · 只读<span>·</span>{status(agent,connected)}{tasks&&<button onClick={tasks}>子智能体</button>}<button type="button" disabled={!connected||!agent.childId} aria-label="刷新子会话记录" title="刷新子会话记录" onClick={history.refresh}>↻</button></small></header>
    {notice&&<p className="chat-notice" role="status">{notice}</p>}
    <div className="agent-thread" ref={scroll} onScroll={e=>{const el=e.currentTarget;follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<32}}>
    {agent.task&&<section className="agent-delegation"><h3>初始委派</h3><ChatMarkdown value={agent.task} ctx={ctx}/></section>}
    {(!events.length||history.error||!connected)&&<p className="agent-hint" title={history.error}>{message}</p>}
    {events.map((event,i)=>{
      if(i===0&&event.kind==='user'&&event.text.trim()===agent.task?.trim())return null
      if(event.kind==='start')return <ToolRow key={event.id} event={event} result={results.get(event.tool||'')} root={root} open={open} connected={connected}/>
      return <section key={event.id} className="agent-message" data-role={event.kind}><h3>{event.kind==='assistant'?<><ClaudeMark/>Claude</>:event.kind==='user'?'委派消息':event.kind==='result'?'工具结果':'会话记录'}</h3>
        <ConversationMarkdown value={event.text} root={root} cwd={event.cwd} open={open}/></section>
    })}
    {agent.activity.length>0&&<section><h3>父会话记录的活动</h3>{agent.activity.map((activity,i)=><p key={i}>{activity}</p>)}</section>}
    {agent.result.length>0&&<section><h3>回传结果</h3>{agent.result.map(result=><ChatMarkdown key={result} value={result} ctx={ctx}/>)}</section>}
    {files.size>0&&<section><h3>交付物</h3>{[...files].map(([key,ref])=>{const label=ref?(ref.root?[ref.root.split('/').pop(),ref.path].filter(Boolean).join('/'):ref.path):key;return ref?<button className="agent-file chat-path" key={key} onClick={()=>open(ref)}><FileTypeIcon name={label}/>{label}</button>:<p key={key}>{key}</p>})}</section>}
  </div></section>
}
