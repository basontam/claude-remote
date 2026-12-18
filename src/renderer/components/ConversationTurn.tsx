import {memo,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {compareFiles,resolveReference,type ConversationEvent as Event,type Reference} from '../../shared/conversation'
import {CopyText,linkedText} from './ChatMarkdown'
import {loadRemotePreviewImageUrl} from './InlineChatImage'
import ConversationCommandDivider from './ConversationCommandDivider'
import ConversationMarkdown from './ConversationMarkdown'
import ConversationThinking from './ConversationThinking'
import ConversationToolGroup,{isExplorationTool} from './ConversationToolGroup'
import ToolRow from './ConversationToolRow'
import ConversationWorkSummary from './ConversationWorkSummary'
import FileTypeIcon,{ClaudeMark} from './FileTypeIcon'
import {deliveryReference,referenceKey,type deliveryMessage,type DeliveryReference} from './fileReference'
import {blocksContainEvent,formatTurnStats,isMonitorBlock,partitionTurnBlocks,summarizeWorkProcess,type TurnBlock,type TurnStats} from '../utils/conversationWork'
import {formatCompactSummaryDivider,formatLocalCommandDivider,parseLocalCommandEvent} from '../utils/localCommand'
import {parseUserAttachments,type UserAttachment} from '../utils/userAttachments'

const macThumbCache = new Map<string, string>()

function UserAttachmentThumb({item,ptyId,directoryKey,root,connected,onOpen}:{
  item:UserAttachment;ptyId?:number;directoryKey?:string;root:string;connected:boolean;onOpen:()=>void
}){
  const cacheKey = `${directoryKey || ''}:${item.path}`
  const [src,setSrc] = useState<string>(() => macThumbCache.get(cacheKey) || '')
  useEffect(()=>{
    if(!item.photo || src || !connected || !ptyId || !directoryKey || !item.ref) return
    const relPath = item.ref.path
    const reqRoot = item.ref.root || root
    let alive = true
    let revokeUrl: string | null = null
    void loadRemotePreviewImageUrl({ptyId,directoryKey,relPath,projectRoot:reqRoot}).then(res=>{
      if(!alive || !res?.url){
        if(res?.revoke && res.url)URL.revokeObjectURL(res.url)
        return
      }
      if(!res.revoke){
        macThumbCache.set(cacheKey,res.url)
        if(macThumbCache.size > 160){const first=macThumbCache.keys().next().value;if(first)macThumbCache.delete(first)}
      }else{
        revokeUrl=res.url
      }
      setSrc(res.url)
    }).catch(()=>{})
    return ()=>{alive=false;if(revokeUrl)URL.revokeObjectURL(revokeUrl)}
  },[item.photo,item.path,item.ref,src,connected,ptyId,directoryKey,root,cacheKey])
  if(item.photo){
    return <button type="button" className="user-attach-card" title={item.name} onClick={onOpen}>
      {src ? <img className="user-attach-thumb" src={src} alt={item.displayName}/> : <span className="user-attach-thumb"><FileTypeIcon name={item.name}/></span>}
      <span className="user-attach-label">{item.displayName}</span>
    </button>
  }
  return <button type="button" className="user-attach-file" title={item.name} onClick={onOpen}>
    <FileTypeIcon name={item.name}/>
    <span className="user-attach-label">{item.displayName}</span>
  </button>
}

function UserMessageContent({event,root,ptyId,directoryKey,connected,open}:{
  event:Event;root:string;ptyId?:number;directoryKey?:string;connected:boolean;open:(ref:DeliveryReference,source:string)=>void
}){
  const parsed = useMemo(()=>parseUserAttachments(event.text,event.cwd,root),[event.text,event.cwd,root])
  if(!parsed.files.length) return <>{linkedText(event.text)}</>
  return <>
    {parsed.body && <div className="user-msg-body">{linkedText(parsed.body)}</div>}
    <div className={parsed.body ? 'user-attachments' : 'user-attachments only'}>
      {parsed.files.map((item,idx)=><UserAttachmentThumb key={`${item.path}:${idx}`} item={item} ptyId={ptyId} directoryKey={directoryKey} root={root} connected={connected} onOpen={()=>{if(item.ref)open(item.ref,event.id)}}/>)}
    </div>
  </>
}

export interface WorkExpandSignal { seq: number; open: boolean }

interface Props {
  turn:Event[];next?:Event;a?:Event;b?:Event;live?:Event;results:Map<string,Event>
  root:string;sessionCwd:string;connected:boolean;ptyId?:number;directoryKey?:string;activeMatch?:string;messageFor:(event:Event)=>ReturnType<typeof deliveryMessage>
  open:(ref:DeliveryReference,source:string)=>void;openTerminal:()=>void;nodes:Map<string,HTMLElement>
  canLink?:(ref:Reference)=>boolean;linkVersion?:number
  completed?:boolean;liveHandledByBar?:boolean;endTime?:string;finalPhaseStartId?:string;turnStats?:TurnStats;autoCollapse?:boolean;globalExpandSignal?:WorkExpandSignal
  onBeforeAutoCollapse?:()=>void;onAfterAutoCollapse?:()=>void
}

function checkpointFiles(snapshot:Event,cwd:string,root:string){
  const files=new Map<string,string|null>()
  for(const [raw,digest] of Object.entries(snapshot.files||{})){
    if(!raw.startsWith('/')&&resolveReference('./',cwd,root)?.path!=='')continue
    const ref=resolveReference(raw+'/.',cwd,root)
    if(ref?.path)files.set(ref.path,digest)
  }
  return files
}

function groupTurnBlocks(turn:Event[],activeMatch?:string):TurnBlock[]{
  const blocks:TurnBlock[]=[]
  let pendingGroup:Event[]=[]
  const flush=()=>{
    if(pendingGroup.length>=2){
      blocks.push({type:'tool-group',key:'group:'+pendingGroup[0].id,items:pendingGroup})
    }else if(pendingGroup.length===1){
      blocks.push({type:'event',event:pendingGroup[0]})
    }
    pendingGroup=[]
  }
  for(let i=0;i<turn.length;i++){
    const e=turn[i]
    const parsed=parseLocalCommandEvent(e)
    if(parsed?.kind==='caveat')continue
    if(parsed?.kind==='command'){
      flush()
      const next=turn[i+1]?parseLocalCommandEvent(turn[i+1]):null
      const output=next&&(next.kind==='stdout'||next.kind==='stderr')?next:undefined
      const afterOutIdx=i+(output?2:1)
      const afterOut=turn[afterOutIdx]?parseLocalCommandEvent(turn[afterOutIdx]):null
      const compact=afterOut?.kind==='compact'?afterOut:undefined
      const baseDivider=formatLocalCommandDivider(parsed,output)
      const divider=compact
        ?{...(baseDivider??formatCompactSummaryDivider(compact,true)),...(compact.summary?{detail:compact.summary}:{})}
        :baseDivider
      const events=[e,...(output?[turn[i+1]]:[]),...(compact?[turn[afterOutIdx]]:[])]
      if(output)i++
      if(compact)i++
      if(divider)blocks.push({type:'command-divider',key:'cmd:'+e.id,events,divider})
      continue
    }
    if(parsed?.kind==='compact'){
      flush()
      blocks.push({type:'command-divider',key:'cmd:'+e.id,events:[e],divider:formatCompactSummaryDivider(parsed)})
      continue
    }
    if(parsed&&(parsed.kind==='stdout'||parsed.kind==='stderr')){
      flush()
      const divider=formatLocalCommandDivider(undefined,parsed)
      if(divider)blocks.push({type:'command-divider',key:'cmd:'+e.id,events:[e],divider})
      continue
    }
    // 搜索命中具体某条工具行时不折叠，确保定位跳转可见
    if(isExplorationTool(e)&&e.id!==activeMatch){
      pendingGroup.push(e)
    }else{
      flush()
      // 防止 .jsonl 重试或流式重发产生两条完全相同的相邻正文气泡
      const prevBlock=blocks.at(-1)
      if(e.kind==='assistant'&&prevBlock?.type==='event'&&prevBlock.event.kind==='assistant'&&
        prevBlock.event.thinkingSummary===e.thinkingSummary&&prevBlock.event.text.trim()&&prevBlock.event.text.trim()===e.text.trim()){
        continue
      }
      blocks.push({type:'event',event:e})
    }
  }
  flush()
  return blocks
}

function InlineWorkCluster({
  clusterKey,
  blocks,
  results,
  defaultOpen,
  renderBlock,
}: {
  clusterKey: string
  blocks: TurnBlock[]
  results: Map<string, Event>
  defaultOpen: boolean
  renderBlock: (block: TurnBlock, suppressAuthor?: boolean) => React.ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => {
    if (defaultOpen) setOpen(true)
  }, [defaultOpen])
  const summary = useMemo(() => summarizeWorkProcess(blocks, results), [blocks, results])
  const runningCount = useMemo(() => {
    let n = 0
    for (const block of blocks) {
      if (block.type === 'tool-group') {
        for (const item of block.items) {
          if (item.kind === 'start' && (!item.tool || !results.has(item.tool))) n++
        }
      } else if (block.type === 'event' && block.event.kind === 'start') {
        if (!block.event.tool || !results.has(block.event.tool)) n++
      }
    }
    return n
  }, [blocks, results])
  const bgShellLabels = useMemo(() => {
    const labels: string[] = []
    for (const block of blocks) {
      if (block.type === 'event' && block.event.kind === 'start' && block.event.background) {
        labels.push((block.event.description || block.event.text || '后台终端').replace(/\s+/g, ' ').trim())
      }
    }
    return labels
  }, [blocks])
  const label = bgShellLabels.length > 0 && summary.totalTools === bgShellLabels.length
    ? `后台终端 · ${bgShellLabels[0].slice(0, 48)}${bgShellLabels[0].length > 48 ? '…' : ''}`
    : summary.headline
  return (
    <div
      key={clusterKey}
      className="chat-inline-work"
      data-open={open ? 'true' : 'false'}
      data-running={runningCount > 0 ? 'true' : undefined}
      data-failed={summary.failedCount > 0 ? 'true' : undefined}
    >
      <button
        type="button"
        className="chat-inline-work-toggle"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <span className="chat-inline-work-dot" aria-hidden="true">{runningCount > 0 ? '●' : summary.failedCount > 0 ? '✕' : '·'}</span>
        <span className="chat-inline-work-label">{label}</span>
        {summary.durationLabel && runningCount === 0 && (
          <span className="chat-inline-work-meta">{summary.durationLabel}</span>
        )}
        {summary.failedCount > 0 && (
          <span className="chat-inline-work-failed">{summary.failedCount} 项失败</span>
        )}
        <span className="chat-inline-work-chevron" aria-hidden="true">{open ? '⌄' : '›'}</span>
      </button>
      {open && (
        <div className="chat-inline-work-body">
          {blocks.map(block => renderBlock(block, true))}
        </div>
      )}
    </div>
  )
}

export default memo(function ConversationTurn({
  turn,next,a,b,live,results,root,connected,ptyId,directoryKey,activeMatch,messageFor,open,openTerminal,nodes,canLink,linkVersion,
  completed=false,liveHandledByBar=false,endTime,finalPhaseStartId,turnStats,autoCollapse=true,globalExpandSignal,onBeforeAutoCollapse,onAfterAutoCollapse,
}:Props){
  const assets=new Map<string,{ref:DeliveryReference;source:string;badge?:string}>()
  const editTools=new Set(['Write','Edit','MultiEdit','NotebookEdit'])
  for(const e of turn){
    const isRead=e.kind==='start'&&e.name==='Read'&&results.get(e.tool||'')?.failed===false
    const isEdit=e.kind==='start'&&editTools.has(e.name||'')&&results.has(e.tool||'')&&!results.get(e.tool!)?.failed
    const toolRef=(isRead||isEdit)&&e.path?deliveryReference(e.path,e.cwd,root):null
    for(const ref of toolRef?[toolRef]:e.kind==='assistant'?messageFor(e).refs:[]){
      if(!toolRef && canLink && !canLink(ref))continue
      const key=referenceKey(ref)
      const prev=assets.get(key)
      if(!toolRef){
        assets.set(key,{ref,source:e.id})
      }else if(!prev){
        assets.set(key,{ref,source:e.id,badge:isEdit?'工具修改':'工具读取'})
      }else if(isEdit && prev.badge==='工具读取'){
        assets.set(key,{...prev,badge:'工具修改'})
      }
    }
  }
  const prompt=turn[0]
  const adjacent=next?.kind==='user'&&next.parent&&turn.at(-1)?.id.split(':')[0]===next.parent
  let native
  if(a&&b&&adjacent&&prompt.kind==='user'&&root){
    const before=checkpointFiles(a,prompt.cwd,root),after=checkpointFiles(b,next.cwd,root)
    if([...before.keys()].some(p=>after.has(p)))native=compareFiles(before,after,false)
  }
  const observed=live?.cwd===root?live.changes:undefined
  const verified=observed??native
  const finalReply=turn.filter(e=>e.kind==='assistant').at(-1)
  const first=turn.find(e=>e.kind==='assistant'||e.kind==='thinking'||e.kind==='start'||e.kind==='monitor')
  const reply=turn.filter(e=>e.kind==='assistant').map(e=>e.text).join('\n\n')
  const blocks=useMemo(()=>groupTurnBlocks(turn,activeMatch),[turn,activeMatch])
  const partition=useMemo(()=>partitionTurnBlocks(blocks,results,finalPhaseStartId),[blocks,results,finalPhaseStartId])
  const workSummary=useMemo(
    ()=>partition.collapsible?summarizeWorkProcess(partition.process,results,endTime):undefined,
    [partition.collapsible,partition.process,results,endTime],
  )
  const matchInProcess=useMemo(
    ()=>partition.collapsible&&blocksContainEvent(partition.process,activeMatch),
    [partition.collapsible,partition.process,activeMatch],
  )

  // 历史已完成轮次挂起时即保持收起；
  // 若运行期间已由底部统一实时胶囊接管（liveHandledByBar），结束时按方案 B 立刻平滑收进「工作过程」，
  // 避免先闪开几十条工具行再收起；否则沿用 650ms 平滑收起并锚定滚动位置。
  const [settledCompleted,setSettledCompleted]=useState(()=>completed)
  const [override,setOverride]=useState<'auto'|'open'|'closed'>('auto')
  const lastSignalSeq=useRef(globalExpandSignal?.seq??0)
  const pendingScrollRestore=useRef(false)
  const wasLiveHandledRef=useRef(liveHandledByBar && !completed)
  if(liveHandledByBar && !completed)wasLiveHandledRef.current=true

  useEffect(()=>{
    if(!globalExpandSignal || globalExpandSignal.seq===lastSignalSeq.current)return
    lastSignalSeq.current=globalExpandSignal.seq
    setOverride(globalExpandSignal.open?'open':'closed')
  },[globalExpandSignal])

  useEffect(()=>{
    if(!completed){
      setSettledCompleted(false)
      return
    }
    if(settledCompleted)return
    if(wasLiveHandledRef.current){
      wasLiveHandledRef.current=false
      if(autoCollapse && override==='auto'){
        onBeforeAutoCollapse?.()
        pendingScrollRestore.current=true
      }
      setSettledCompleted(true)
      return
    }
    const timer=setTimeout(()=>{
      if(autoCollapse && override==='auto'){
        onBeforeAutoCollapse?.()
        pendingScrollRestore.current=true
      }
      setSettledCompleted(true)
    },650)
    return ()=>clearTimeout(timer)
  },[completed,settledCompleted,autoCollapse,override,onBeforeAutoCollapse])

  useLayoutEffect(()=>{
    if(!pendingScrollRestore.current)return
    pendingScrollRestore.current=false
    onAfterAutoCollapse?.()
  },[settledCompleted,onAfterAutoCollapse])

  if(!blocks.length)return null
  const commandOnlyTurn=blocks.every(b=>b.type==='command-divider')

  const workOpen=matchInProcess
    ?true
    :override==='open'
      ?true
      :override==='closed'
        ?false
        :!autoCollapse
          ?true
          :!settledCompleted&&!partition.process.every(isMonitorBlock)

  const renderBlock=(block:TurnBlock,suppressAuthor=false)=>{
    if(block.type==='command-divider'){
      const matched=block.events.some(ev=>ev.id===activeMatch)
      return <article key={block.key} data-chat-event={block.events[0].id} ref={el=>{for(const ev of block.events){if(el)nodes.set(ev.id,el);else nodes.delete(ev.id)}}} className="chat-message command-divider" data-match={matched?'true':undefined}>
        <ConversationCommandDivider divider={block.divider}/>
      </article>
    }
    if(block.type==='tool-group'){
      const showAuthor=!suppressAuthor&&block.items[0]===first
      return <article key={block.key} ref={el=>{for(const item of block.items){if(el)nodes.set(item.id,el);else nodes.delete(item.id)}}} className="chat-message start">
        {showAuthor&&<div className="chat-author"><ClaudeMark/>Claude{block.items[0].time&&<time>{new Date(block.items[0].time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false})}</time>}</div>}
        <ConversationToolGroup items={block.items} results={results} root={root} connected={connected} open={(r,src)=>void open(r,src)} terminal={openTerminal}/>
      </article>
    }
    const e=block.event
    return <article key={e.id} data-chat-event={e.id} ref={el=>{if(el)nodes.set(e.id,el);else nodes.delete(e.id)}} className={'chat-message '+e.kind} data-match={activeMatch===e.id?'true':undefined}>
      {!suppressAuthor&&e===first&&<div className="chat-author"><ClaudeMark/>Claude{e.time&&<time>{new Date(e.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false})}</time>}</div>}
      {e.kind==='monitor'?<><strong>{e.description||'后台监控'}</strong><div>{e.text}</div></>:
       e.kind==='thinking'?<ConversationThinking text={e.text} redacted={e.redacted}/>:
       e.kind==='start'?<ToolRow event={e} result={results.get(e.tool||'')} root={root} connected={connected} open={r=>void open(r,e.id)} terminal={openTerminal}/>:
       e.kind==='assistant'?<ConversationMarkdown value={messageFor(e).markdown} root={root} cwd={messageFor(e).cwd} source={e.id} references={messageFor(e).refs} open={open} canLink={canLink} linkVersion={linkVersion} ptyId={ptyId} directoryKey={directoryKey} connected={connected}/>:
       e.kind==='user'?<UserMessageContent event={e} root={root} ptyId={ptyId} directoryKey={directoryKey} connected={connected} open={open}/>:e.text}</article>
  }

  const activeLiveInline=!completed && liveHandledByBar
  const firstClaudeIdx=useMemo(()=>blocks.findIndex(
    b=>b.type==='tool-group'||isMonitorBlock(b)||(b.type==='event'&&(b.event.kind==='assistant'||b.event.kind==='thinking'||b.event.kind==='start')),
  ),[blocks])

  const liveSegments=useMemo(()=>{
    if(!activeLiveInline || firstClaudeIdx<0)return []
    const out:Array<{kind:'direct';block:TurnBlock}|{kind:'work';key:string;blocks:TurnBlock[]}>=[]
    let bucket:TurnBlock[]=[]
    const flush=()=>{
      if(!bucket.length)return
      const firstBlock=bucket[0]
      const key=firstBlock.type==='event'?firstBlock.event.id:firstBlock.key
      out.push({kind:'work',key:'inline:'+key,blocks:bucket})
      bucket=[]
    }
    for(const block of blocks.slice(firstClaudeIdx)){
      const isProcess=block.type==='tool-group'||isMonitorBlock(block)||(block.type==='event'&&(
        block.event.kind==='thinking'||block.event.kind==='start'||block.event.thinkingSummary))
      if(isProcess){
        bucket.push(block)
      }else{
        flush()
        out.push({kind:'direct',block})
      }
    }
    flush()
    return out
  },[activeLiveInline,blocks,firstClaudeIdx])

  return <section className="chat-turn" data-command-turn={commandOnlyTurn?'true':undefined} data-live-turn={activeLiveInline?'true':undefined}>
    {activeLiveInline ? <>
      {(firstClaudeIdx>=0?blocks.slice(0,firstClaudeIdx):blocks).map(block=>renderBlock(block,false))}
      {first&&<div className="chat-author"><ClaudeMark/>Claude{first.time&&<time>{new Date(first.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false})}</time>}</div>}
      {liveSegments.map(seg=>{
        if(seg.kind==='direct')return renderBlock(seg.block,true)
        const forceOpen=override==='open'||blocksContainEvent(seg.blocks,activeMatch)
        return <InlineWorkCluster
          key={seg.key}
          clusterKey={seg.key}
          blocks={seg.blocks}
          results={results}
          defaultOpen={forceOpen}
          renderBlock={renderBlock}
        />
      })}
    </> : partition.collapsible && workSummary ? <>
      {partition.leading.map(block=>renderBlock(block,false))}
      {first&&<div className="chat-author"><ClaudeMark/>Claude{first.time&&<time>{new Date(first.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false})}</time>}</div>}
      <ConversationWorkSummary
        summary={workSummary}
        open={workOpen}
        completed={completed}
        onToggle={()=>setOverride(workOpen?'closed':'open')}
      >
        {workOpen&&partition.process.map(block=>renderBlock(block,true))}
      </ConversationWorkSummary>
      {partition.final.map(block=>renderBlock(block,true))}
    </> : blocks.map(block=>renderBlock(block,false))}
    {completed&&(()=>{
      const statsText=turnStats?formatTurnStats(turnStats):''
      if(!reply&&!statsText)return null
      return <footer className="chat-turn-stats" aria-label="本轮任务统计">
        {reply&&<CopyText value={reply} label="复制回复" iconOnly/>}
        {statsText&&<span>{statsText}</span>}
      </footer>
    })()}
    {completed&&assets.size>0&&<details className="chat-deliveries"><summary>本轮引用的文件与目录 · {assets.size}</summary>{Array.from(assets.entries(),([key,{ref,source,badge}])=>{
      const fullPath=ref.spelling||(ref.root?[ref.root.split('/').pop(),ref.path].filter(Boolean).join('/'):ref.path)||'项目目录'
      const baseName=ref.path.split('/').filter(Boolean).pop()||ref.root?.split('/').filter(Boolean).pop()||'项目目录'
      const extensionlessFile=/^(?:makefile|dockerfile|cmakelists\.txt|jenkinsfile|license|readme|changelog|procfile|gemfile|rakefile|vagrantfile|\.[a-z0-9._-]+)$/i.test(baseName)
      const isDir=Boolean(ref.spelling?.endsWith('/'))||!ref.path||(!baseName.includes('.')&&!extensionlessFile)
      const label=isDir?fullPath.replace(/\/+$/,''):(baseName+(ref.line?`:${ref.line}`:''))
      return <button key={key} className="chat-path" title={fullPath} onClick={()=>void open(ref,source)}><FileTypeIcon name={baseName} kind={isDir?'dir':'file'}/>{label}{badge&&<span>{badge}</span>}</button>
    })}</details>}
    {completed&&verified&&<details className="chat-changes"><summary>{observed?'项目文件净变化':'相邻轮初备份的净变化'} · {verified.length}</summary>
      <p>{observed?'已按 SHA-256 核对项目内常规文件，跳过 .git、链接和跨设备目录。':'仅比较两次 Claude 轮初备份均有记录的项目路径。'} 同期可能有其他写入，无法逐项确定写入者。</p>
      {verified.map(c=>{const name=c.path.split('/').filter(Boolean).pop()||c.path;return <div key={c.path} className="chat-change-file"><span>{c.state}　</span>{c.state==='删除'?<code title={c.path}>{name}</code>:<button className="chat-path" title={c.path} onClick={()=>void open({path:c.path},assets.get(c.path)?.source||prompt.id)}>{name}</button>}{finalReply&&assets.get(c.path)?.source===finalReply.id&&<span>　· 最后回复已引用</span>}</div>})}</details>}
  </section>
},(before,after)=>{
  // messageFor 由本轮事件、工具结果、root 和 sessionCwd 决定。其他轮次追加时函数会变，输入未变则复用。
  return before.root===after.root&&before.connected===after.connected&&before.ptyId===after.ptyId&&before.directoryKey===after.directoryKey&&before.activeMatch===after.activeMatch&&
    before.next===after.next&&before.a===after.a&&before.b===after.b&&before.live===after.live&&
    before.completed===after.completed&&before.liveHandledByBar===after.liveHandledByBar&&before.endTime===after.endTime&&before.finalPhaseStartId===after.finalPhaseStartId&&before.autoCollapse===after.autoCollapse&&
    before.turnStats?.finishedAt===after.turnStats?.finishedAt&&before.turnStats?.totalTokens===after.turnStats?.totalTokens&&
    before.globalExpandSignal===after.globalExpandSignal&&
    before.onBeforeAutoCollapse===after.onBeforeAutoCollapse&&before.onAfterAutoCollapse===after.onAfterAutoCollapse&&
    before.sessionCwd===after.sessionCwd&&before.open===after.open&&before.openTerminal===after.openTerminal&&
    before.canLink===after.canLink&&before.linkVersion===after.linkVersion&&
    before.nodes===after.nodes&&before.turn.length===after.turn.length&&
    before.turn.every((event,i)=>event===after.turn[i]&&(!event.tool||before.results.get(event.tool)===after.results.get(event.tool)))
})
