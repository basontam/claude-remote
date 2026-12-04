import React,{useCallback,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react'
import { ProjectFilesVisible } from '../utils/projectFilesVisible'
import {resolveReference,type ConversationEvent as Event,type ConversationHistoryUpdate,type Reference} from '../../shared/conversation'
import {terminalReady,type FileDirectory} from '../../shared/remoteWorkspace'
import type {PaneInfo} from '../App'
import {createPortal} from 'react-dom'
import ConversationAgents,{AgentReader,collectAgents,useAgentHistory} from './ConversationAgents'
import ConversationMarkdown from './ConversationMarkdown'
import ConversationSelection from './ConversationSelection'
import ConversationThinking from './ConversationThinking'
import ConversationTurn,{type WorkExpandSignal} from './ConversationTurn'
import {closeStreamingMarkdown} from '../utils/streamingMarkdown'
import {groupConversationRecords,isTurnCompleted} from '../utils/conversationWork'
import {formatCompactSummaryDivider,formatLocalCommandDivider,parseLocalCommandEvent} from '../utils/localCommand'
import type {ConversationOutbox} from './ConversationOutbox'
import type {ConversationBinding} from './ConversationPolling'
import {useConversationHistory} from './useConversationHistory'
import {captureBookmark,pendingConversationMessage,restoreBookmark,type ConversationBookmark} from './ConversationTimeline'
import {savedSessionPair} from '../utils/sessionPair'
import RemoteFilesPane from './RemoteFilesPane'
import {deliveryMessage,findDelivery,projectQueryPath,type DeliveryChoice,type DeliveryReference} from './fileReference'
import {remoteFileError} from '../utils/implicitPath'
import Icon from './WorkbenchIcon'
import {ClaudeMark} from './FileTypeIcon'
import {reconcileTerminalPreview,type TerminalPreview} from '../utils/terminalPreview'
import './ConversationPane.css'

type Opened={ref:Reference;source:string;kind:'file'|'dir';token:string;directoryKey:string;downloadReason?:string}
const WHEEL_IDLE_MS=240
const noOutbox=()=>undefined
const noOutboxSubscription=()=>()=>{}
function useConversation(pane:PaneInfo,visible:boolean,onHistoryEvents?:(update:ConversationHistoryUpdate)=>void){
  const [directory,setDirectory]=useState<FileDirectory|null>(null)
  const connected=terminalReady(pane), id=pane.ptyId!
  const paneId=pane.id,session=pane.remote?.claudeSessionId,connection=pane.remoteStatus?.clientToken
  const source=useMemo<ConversationBinding>(()=>({pty:id,pane:paneId,session,connection}),[id,paneId,session,connection])
  // 重接时按远端会话保留游标，日志文件身份由后端核对。
  const history=useConversationHistory(source,JSON.stringify([pane.remote?.host,session,pane.remote?.root]),connected&&visible,onHistoryEvents)
  const refreshDirectory=useRef<()=>void>()
  const refresh=useCallback(()=>{history.refreshHistory();refreshDirectory.current?.()},[history.refreshHistory])

  // 目录只随已核验的目录事件、前台恢复或显式刷新重新定位。
  useEffect(()=>setDirectory(null),[id,connected,pane.remote?.root,pane.remote?.attachmentRoot,connection])
  useEffect(()=>{
    if(!connected||!visible)return
    let closed=false,reading=false,pending=false
    async function get(){
      if(closed||document.hidden)return
      if(reading){pending=true;return}
      reading=true
      try{
        const view=await window.ttmux.remote.directory(id)
        if(!closed)setDirectory(view)
      }catch{if(!closed)setDirectory(null)}
      finally{
        reading=false
        if(pending){pending=false;void get()}
      }
    }
    const refresh=()=>void get()
    const remove=window.ttmux.remote.onDirectoryChanged(pty=>{if(pty===id)refresh()})
    refreshDirectory.current=refresh
    document.addEventListener('visibilitychange',refresh)
    window.addEventListener('focus',refresh)
    refresh()
    return ()=>{
      closed=true
      refreshDirectory.current=undefined
      remove()
      document.removeEventListener('visibilitychange',refresh)
      window.removeEventListener('focus',refresh)
    }
  },[id,connected,visible,pane.remote?.root,pane.remote?.attachmentRoot,connection])
  const status=connected?history.status:pane.remoteStatus?.phase==='paused'||pane.remoteStatus?.phase==='waiting'
    ?'远端连接已断开':'正在恢复远端会话…'
  return {...history,status,directory,setDirectory,connected,source,refresh}
}
function findMatches(turns:Event[][],results:Map<string,Event>,query:string){
  const q=query.trim().toLowerCase()
  if(!q)return []
  return turns.flatMap(turn=>{
    const hits:string[]=[]
    for(let i=0;i<turn.length;i++){
      const e=turn[i]
      const parsed=parseLocalCommandEvent(e)
      if(parsed?.kind==='caveat')continue
      if(parsed?.kind==='command'){
        const next=turn[i+1]?parseLocalCommandEvent(turn[i+1]):null
        const output=next&&(next.kind==='stdout'||next.kind==='stderr')?next:undefined
        const afterOut=turn[i+(output?2:1)]?parseLocalCommandEvent(turn[i+(output?2:1)]):null
        const compact=afterOut?.kind==='compact'?afterOut:undefined
        const divider=formatLocalCommandDivider(parsed,output)
        if(divider&&[e.text,output?turn[i+1].text:'',divider.label,divider.detail].filter(Boolean).join('\n').toLowerCase().includes(q))hits.push(e.id)
        if(output)i++
        if(compact)i++
        continue
      }
      if(parsed?.kind==='compact'){
        const divider=formatCompactSummaryDivider(parsed)
        if(divider.label.toLowerCase().includes(q))hits.push(e.id)
        continue
      }
      if(parsed&&(parsed.kind==='stdout'||parsed.kind==='stderr')){
        const divider=formatLocalCommandDivider(undefined,parsed)
        if(divider&&[e.text,divider.label,divider.detail].filter(Boolean).join('\n').toLowerCase().includes(q))hits.push(e.id)
        continue
      }
      if([e.text,e.path,e.before,e.after,results.get(e.tool||'')?.text,
        results.get(e.tool||'')?.patch].filter(Boolean).join('\n').toLowerCase().includes(q))hits.push(e.id)
    }
    return hits
  })
}

function AssetPreview({opened,pane,directory,back,close,inspect,fullscreen,setFullscreen}:{inspect:(r:Reference)=>void;opened:Opened;pane:PaneInfo;directory:FileDirectory;back:()=>void;close:()=>void;fullscreen:boolean;setFullscreen:React.Dispatch<React.SetStateAction<boolean>>}){
  const [preview,setPreview]=useState(false),[status,setStatus]=useState(''),[busy,setBusy]=useState(false)
  const effectiveRoot=opened.ref.root
  const previewDirectory=effectiveRoot?{...directory,root:effectiveRoot}:directory
  const segments=opened.ref.path?opened.ref.path.split('/'):[],file=opened.kind==='file'?segments.pop():undefined
  const heading=file||segments.at(-1)||previewDirectory.root?.split('/').pop()||directory.host
  const verify=async()=>{
    setBusy(true);setStatus('正在校验…')
    try{
      const pair=savedSessionPair(pane.remote!.host,pane.remote!.claudeSessionId)
      if(!pair){setStatus('未建立同步');return}
      const info=await window.ttmux.remote.verifyFile(pane.ptyId!,directory.key,opened.ref.path,pair,effectiveRoot)
      let state=info.state
      if(info.relative){
        try{const sessions=await window.ttmux.workbench.request({op:'background',host:directory.host})
          const normalize=(s:string)=>s.replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase()
          if(sessions.some((s:any)=>s.host===directory.host&&normalize(s.local)===normalize(pair.local)&&s.remote.replace(/\/+$/,'')===pair.remote.replace(/\/+$/,'')&&s.conflictPaths?.some((p:string)=>p===''||info.relative===p||info.relative?.startsWith(p+'/'))))state='有同步冲突'
        }catch{state+=' · 后台冲突状态未知'}
      }
      setStatus(state+(info.at?' · '+new Date(info.at).toLocaleTimeString():'')) 
    }catch(e){setStatus('校验失败 · '+(e as Error).message)}finally{setBusy(false)}
  }
  useEffect(()=>{
    if(!file || !preview || opened.downloadReason || pane.remoteStatus?.phase!=='connected')return
    const timer=setTimeout(()=>void verify(),250)
    return ()=>clearTimeout(timer)
  },[opened.token,preview,opened.downloadReason,pane.remoteStatus?.phase])
  useEffect(()=>{
    if(!fullscreen)return
    const onKeyDown=(e:KeyboardEvent)=>{
      if(e.key==='Escape'&&!e.defaultPrevented){
        e.preventDefault()
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown',onKeyDown)
    return ()=>window.removeEventListener('keydown',onKeyDown)
  },[fullscreen])
  return <aside className="chat-asset" data-fullscreen={fullscreen?'true':undefined} aria-label="远端交付物">
    <header onDoubleClick={()=>setFullscreen(v=>!v)}>
      <span className="chat-asset-header-meta">
        <span>{directory.host}{effectiveRoot?` · 跨项目只读 (${effectiveRoot.split('/').pop()})`:''}{fullscreen&&heading?` · ${heading}`:''} · {file&&preview?'只读预览':'文件位置'}</span>
      </span>
      <div className="chat-asset-header-actions">
        <button type="button" className="chat-asset-fs-btn" aria-pressed={fullscreen} aria-label={fullscreen?'退出全屏预览':'全屏预览'} title={fullscreen?'退出全屏 (Esc)':'全屏预览'} onClick={()=>setFullscreen(v=>!v)}>
          <Icon name={fullscreen?'compress':'focus'}/><span>{fullscreen?'退出全屏':'全屏'}</span>
        </button>
        <button type="button" className="chat-asset-close-btn" aria-label="关闭预览" title="关闭预览" onClick={()=>{setFullscreen(false);close()}}>×</button>
      </div>
    </header>
    <div className="chat-asset-body"><RemoteFilesPane pane={pane} target={previewDirectory} projectRoot={effectiveRoot} fullscreen={fullscreen} inspectFile={(path,line)=>inspect({...(effectiveRoot?{root:effectiveRoot}:{}),path,...(line?{line}:{})})}
      heading={heading}
      initialPath={segments.join('/')} initialFile={file} downloadReason={opened.downloadReason} line={opened.ref.line} previewMode={preview} onPreview={setPreview}/></div>
    <footer>{file&&(preview||opened.downloadReason)&&<div className="chat-verify"><span>只读 ·</span><span role="status">{status||'尚未校验'}</span><button disabled={busy||pane.remoteStatus?.phase!=='connected'} onClick={verify}>校验两端文件</button></div>}
      <div className="chat-asset-actions"><button onClick={()=>{setFullscreen(false);back()}}>返回引用处</button><button onClick={()=>void window.ttmux.copyText([previewDirectory.root,opened.ref.path].filter(Boolean).join('/'))}><Icon name="copy"/>复制路径</button></div></footer></aside>
}
function recommendConflictPlan(instances: NonNullable<PaneInfo['remoteStatus']>['blockInstances']) {
  if (!instances?.length) return null
  const busy = instances.filter(i => i.status === 'busy')
  const mapped = instances.filter(i => i.target != null && !i.switched)
  const ts = (i: (typeof instances)[number]) => (typeof i.updatedAt === 'number' && Number.isFinite(i.updatedAt) ? i.updatedAt : 0)
  if (busy.length === 1) {
    const primary = busy[0]
    return {
      keepPid: primary.pid,
      terminatePids: instances.filter(i => i.pid !== primary.pid).map(i => i.pid),
      label: `保留运行中的主进程（PID ${primary.pid}），优雅结束其余进程并接回`,
    }
  }
  const maxTs = Math.max(...instances.map(ts))
  if (mapped.length === 1 && ts(mapped[0]) >= maxTs && busy.length === 0) {
    const primary = mapped[0]
    return {
      keepPid: primary.pid,
      terminatePids: instances.filter(i => i.pid !== primary.pid).map(i => i.pid),
      label: `保留受管主进程（PID ${primary.pid}），优雅结束其余冗余进程并接回`,
    }
  }
  if (busy.length === 0) {
    return {
      keepPid: 0,
      terminatePids: instances.map(i => i.pid),
      label: '优雅结束闲置冲突进程并从最新会话记录干净接回',
    }
  }
  const sorted = [...busy].sort((a, b) => (ts(b) - ts(a)) || ((b.target ? 1 : 0) - (a.target ? 1 : 0)))
  const keep = sorted[0]
  return {
    keepPid: keep.pid,
    terminatePids: instances.filter(i => i.pid !== keep.pid).map(i => i.pid),
    label: `保留最新活跃进程（PID ${keep.pid}），优雅结束其余冲突进程并接回`,
  }
}

function SessionRecoveryCard({pane,terminal}:{pane:PaneInfo;terminal:()=>void}){
  const [busy,setBusy]=useState<'continue'|'reclaim'|'resolve'|null>(null)
  const [confirmedPid,setConfirmedPid]=useState<number|null>(null)
  const [confirmResolve,setConfirmResolve]=useState(false)
  const [error,setError]=useState('')
  const status=pane.remoteStatus
  const remote=pane.remote
  const sid=remote?.claudeSessionId
  const ptyId=pane.ptyId
  const instances=status?.blockInstances
  useEffect(()=>{setConfirmedPid(null);setConfirmResolve(false);setError('');setBusy(null)},[ptyId,sid,status?.phase,status?.blockKind,status?.reason,status?.blockPids?.join(','),instances?.map(i=>i.pid).join(',')])
  if(!remote||!sid||ptyId==null||status?.phase!=='paused'||(!status.blockKind&&!status.missingTmux))return null
  const pair=savedSessionPair(remote.host,sid)??savedSessionPair(remote.host,sid.toLowerCase())
  const candidates=[pair?.remote,remote.attachmentRoot,remote.root]
  const hostDirectory=candidates.find(p=>typeof p==='string'&&(p==='/opt/claude-code/workspace'||p.startsWith('/opt/claude-code/workspace/')))
    ||candidates.find(p=>typeof p==='string'&&(p==='/workspace'||p.startsWith('/workspace/')))
    ||'/opt/claude-code/workspace'
  const pids=status.blockPids?.length?status.blockPids:[]
  const kind=status.blockKind
  const canReclaim=kind==='unmapped'&&pids.length===1&&pids[0]>1&&!!window.ttmux.remote.reclaim
  const canResolveConflict=kind==='conflict'&&pids.length>=2&&!!window.ttmux.remote.resolveConflict
  const conflictPlan=canResolveConflict?recommendConflictPlan(instances):null
  const confirming=canReclaim&&confirmedPid===pids[0]
  const badge=kind==='unmapped'?'未映射进程':kind==='conflict'?'进程冲突':kind==='uncertain'?'身份待核验':'会话已停止'
  const title=kind==='unmapped'?'远端已有该会话进程，但未映射到可接回终端'
    :kind==='conflict'?'远端存在多个同会话冲突进程'
    :kind==='uncertain'?'远端存在未识别身份的 Claude 进程'
    :'远端终端已停止，可安全恢复历史会话'
  const runContinue=async()=>{
    setBusy('continue');setError('');setConfirmedPid(null);setConfirmResolve(false)
    try{await window.ttmux.remote.continueSession(ptyId,hostDirectory)}
    catch(e){setError((e as Error)?.message||'恢复请求失败')}
    finally{setBusy(null)}
  }
  const runReclaim=async()=>{
    if(!confirming||confirmedPid===null||!window.ttmux.remote.reclaim)return
    setBusy('reclaim');setError('')
    try{
      const res=await window.ttmux.remote.reclaim(ptyId,confirmedPid,hostDirectory)
      if(!res?.ok&&res?.error)setError(res.error)
      else setConfirmedPid(null)
    }catch(e){setError((e as Error)?.message||'接管请求失败')}
    finally{setBusy(null)}
  }
  const prepareResolve=async()=>{
    if(!canResolveConflict||!window.ttmux.remote.resolveConflict)return
    if(conflictPlan){setConfirmResolve(true);return}
    setBusy('resolve');setError('')
    try{
      const res=await window.ttmux.remote.resolveConflict(ptyId,-1,[],hostDirectory)
      if(!res?.ok&&res?.error)setError(res.error)
      else setConfirmResolve(true)
    }catch(e){setError((e as Error)?.message||'核对冲突进程失败')}
    finally{setBusy(null)}
  }
  const runResolve=async()=>{
    if(!conflictPlan||!window.ttmux.remote.resolveConflict)return
    setBusy('resolve');setError('')
    try{
      const res=await window.ttmux.remote.resolveConflict(ptyId,conflictPlan.keepPid,conflictPlan.terminatePids,hostDirectory)
      if(!res?.ok&&res?.error)setError(res.error)
      else setConfirmResolve(false)
    }catch(e){setError((e as Error)?.message||'清理冲突进程失败')}
    finally{setBusy(null)}
  }
  return <section className="chat-recovery-card" data-kind={kind||'absent'} role="alert" aria-label="远端会话恢复引导">
    <div className="chat-recovery-head">
      <span className="chat-recovery-badge">{badge}</span>
      <strong>{title}</strong>
      {pids.length>0&&<small>PID {pids.join(', ')}</small>}
    </div>
    {status.reason&&<p className="chat-recovery-desc">{status.reason}</p>}
    {kind==='unmapped'&&<p className="chat-recovery-hint">如该进程属于其他已关闭终端残留的空闲进程，可先点击「重新检测并连接」尝试自动回收；若仍被拦截，可在确认无正在写入任务后点击「优雅结束残留进程并接管」。</p>}
    {kind==='conflict'&&<p className="chat-recovery-hint">通常由其他命令行终端执行 /resume 产生残留进程导致。可点击「清理冲突进程并接回」核对各进程状态，保留主进程并优雅清理闲置冗余进程。</p>}
    {!!instances?.length&&kind==='conflict'&&<ul className="chat-recovery-list">
      {instances.map(inst=>{
        const tags=[
          inst.status==='busy'?'运行中':inst.status==='idle'?'空闲':'状态未知',
          inst.canonical?'受管主终端':inst.switched?'切换残留':inst.target?'已映射终端':'未映射',
          inst.attachedClients===0||inst.detachedTmux||inst.orphan?'无终端附着':inst.quietClients?'连接静默':undefined,
        ].filter(Boolean).join(' · ')
        return <li key={inst.pid}><code>PID {inst.pid}</code> — {tags}</li>
      })}
    </ul>}
    {confirming&&<div className="chat-recovery-confirm">
      <p>确认向远端残留进程{pids.length?`（PID ${pids.join(', ')}）`:''}发送优雅退出信号（SIGTERM）并重新接回？请先确认其他终端没有正在执行写入的任务。</p>
      <div className="chat-recovery-actions">
        <button type="button" className="danger" disabled={busy!==null} onClick={()=>void runReclaim()}>{busy==='reclaim'?'正在结束并接管…':'确认结束并接管'}</button>
        <button type="button" disabled={busy!==null} onClick={()=>setConfirmedPid(null)}>取消</button>
      </div>
    </div>}
    {confirmResolve&&conflictPlan&&<div className="chat-recovery-confirm">
      <p>确认{conflictPlan.label}（将向 PID {conflictPlan.terminatePids.join(', ')} 发送优雅退出信号 SIGTERM）？</p>
      <div className="chat-recovery-actions">
        <button type="button" className="danger" disabled={busy!==null} onClick={()=>void runResolve()}>{busy==='resolve'?'正在清理并接回…':'确认清理并接回'}</button>
        <button type="button" disabled={busy!==null} onClick={()=>setConfirmResolve(false)}>取消</button>
      </div>
    </div>}
    {!confirming&&!confirmResolve&&<div className="chat-recovery-actions">
      <button type="button" className="primary" disabled={busy!==null} onClick={()=>void runContinue()}>{busy==='continue'?'正在连接…':kind?'重新检测并连接':'继续恢复会话'}</button>
      {canReclaim&&<button type="button" className="danger" disabled={busy!==null} onClick={()=>setConfirmedPid(pids[0])}>优雅结束残留进程并接管</button>}
      {canResolveConflict&&<button type="button" className="danger" disabled={busy!==null} onClick={()=>void prepareResolve()}>{busy==='resolve'?'正在核对进程…':'清理冲突进程并接回'}</button>}
      <button type="button" className="ghost" onClick={terminal}>切换到终端模式</button>
    </div>}
    {error&&<p className="chat-approval-error">{error}</p>}
  </section>
}

export default function ConversationPane({pane,terminal,visible,heading,inspector,onHistoryEvents,outbox,livePreview,hasDockedPrompt=false}:{outbox?:ConversationOutbox;onHistoryEvents?:(update:ConversationHistoryUpdate)=>void;heading:string;inspector:HTMLDivElement|null;visible:boolean;pane:PaneInfo;terminal:()=>void;livePreview?:TerminalPreview;hasDockedPrompt?:boolean}){
  const {timeline,status,activity,olderError,loadingOlder,earlier,directory,setDirectory,connected,source,refresh}=useConversation(pane,visible,onHistoryEvents)
  const {records,epoch,liveCount,before}=timeline
  const official=useRef<{epoch?:number;round?:symbol;last?:Event;after?:Event}>({})
  const round=livePreview?.round
  const prior=official.current
  const after=prior.epoch===epoch?(prior.round===round?prior.after:prior.last):undefined
  useLayoutEffect(()=>{official.current={epoch,round,after,last:records.at(-1)}},[epoch,round,after,records])
  const liveParts=useMemo(()=>livePreview?reconcileTerminalPreview(livePreview,records,after):undefined,[livePreview,records,after])
  // 仅当终端因窗口 resize 产生真正空帧（livePreview.parts 为空且活跃）时保留上一帧过渡，
  // 若是被 reconcileTerminalPreview 消费归零则绝不复活，且每次返回前再次对当前 records 去重。
  const heldLive=useRef<{epoch?:number;round?:symbol;parts:NonNullable<typeof liveParts>}>({parts:[]})
  const effectiveLiveParts=useMemo(()=>{
    if(liveParts===undefined)return undefined
    if(liveParts.length>0)return liveParts
    if(
      livePreview?.active &&
      livePreview.parts.length===0 &&
      heldLive.current.epoch===epoch &&
      heldLive.current.round===round &&
      heldLive.current.parts.length>0
    ){
      return reconcileTerminalPreview({...livePreview,parts:heldLive.current.parts},records,after)
    }
    return liveParts
  },[liveParts,livePreview,records,after,epoch,round])
  useLayoutEffect(()=>{
    if(liveParts===undefined||!livePreview?.active){
      heldLive.current={epoch,round:undefined,parts:[]}
      return
    }
    if(liveParts.length>0){
      heldLive.current={epoch,round,parts:liveParts}
      return
    }
    if(livePreview.parts.length>0||heldLive.current.epoch!==epoch||heldLive.current.round!==round){
      heldLive.current={epoch,round,parts:[]}
    }
  },[liveParts,livePreview?.active,livePreview?.parts.length,epoch,round])
  const showLive=connected&&visible&&activity?.kind!=='approval'&&effectiveLiveParts!==undefined
  const liveThinking=showLive&&livePreview?.thinking?livePreview.thinking:undefined
  const liveStatus=showLive?livePreview?.status:undefined
  const liveBody=showLive&&(!!effectiveLiveParts.length||!!liveThinking)
  const liveBusyFallback=showLive&&!!livePreview?.active&&!liveStatus&&!activity
  const pendingItems=useSyncExternalStore(outbox?.subscribe??noOutboxSubscription,outbox?.get??noOutbox)?.items
  const head=pendingItems?.find(item=>item.cursor)??pendingItems?.[0]
  const pending=pendingConversationMessage(head,timeline,source.session)
  const hasEarlier=typeof before==='number'&&before>0
  const reader=useRef<HTMLDivElement>(null)
  const root=directory?.root || pane.remote?.attachmentRoot || pane.remote?.root || '', sessionCwd=directory?.cwd || root
  const messageFor=useMemo(()=>{
    const cache=new WeakMap<Event,ReturnType<typeof deliveryMessage>>()
    return (event:Event)=>{
      let message=cache.get(event)
      if(!message){message=deliveryMessage(event.text,event.cwd || sessionCwd,root);cache.set(event,message)}
      return message
    }
  },[root,sessionCwd])
  const {turns,results,snapshots,net,endedTurns,endTimes}=useMemo(()=>groupConversationRecords(records),[records])
  const [autoCollapse,setAutoCollapse]=useState(true)
  const [allWorkExpanded,setAllWorkExpanded]=useState(false)
  const [globalExpandSignal,setGlobalExpandSignal]=useState<WorkExpandSignal>()
  useEffect(()=>{
    let alive=true
    window.ttmux?.config?.load?.().then((cfg:any)=>{
      if(alive&&cfg&&typeof cfg.autoCollapseWorkDetails==='boolean')setAutoCollapse(cfg.autoCollapseWorkDetails)
    }).catch(()=>{})
    const onConfigUpdated=(ev:globalThis.Event)=>{
      const detail=(ev as CustomEvent<{autoCollapseWorkDetails?:boolean}>).detail
      if(detail&&typeof detail.autoCollapseWorkDetails==='boolean')setAutoCollapse(detail.autoCollapseWorkDetails)
    }
    window.addEventListener('ttmux:config-updated',onConfigUpdated)
    return ()=>{alive=false;window.removeEventListener('ttmux:config-updated',onConfigUpdated)}
  },[])
  useEffect(()=>{setAllWorkExpanded(!autoCollapse);setGlobalExpandSignal(undefined)},[epoch,autoCollapse])
  const agents=useMemo(()=>collectAgents(records),[records])
  const activeSubagentCount=useMemo(()=>{
    let count=0
    for(const agent of agents.values())if(agent.phase==='running'||agent.phase==='queued')count++
    return count
  },[agents])
  useEffect(()=>{
    window.dispatchEvent(new CustomEvent('ttmux:pane-subagents',{detail:{paneId:pane.id,count:connected?activeSubagentCount:0}}))
  },[pane.id,connected,activeSubagentCount])
  useEffect(()=>()=>{
    window.dispatchEvent(new CustomEvent('ttmux:pane-subagents',{detail:{paneId:pane.id,count:0}}))
  },[pane.id])
  const [selected,select]=useState<string|null>(null),[narrow,setNarrow]=useState(false),[drawer,setDrawer]=useState(false)
  const [agentHistoryExpanded,setAgentHistoryExpanded]=useState(false)
  const projectFilesVisible=useContext(ProjectFilesVisible)
  const currentAgent=selected?agents.get(selected):undefined
  const [fileChoices,setFileChoices]=useState<{items:(DeliveryChoice&{label:string})[];source:string;line?:number;key:string}|null>(null)
  const [searchOpen,setSearchOpen]=useState(false)
  const [query,search]=useState(''),[hit,setHit]=useState<string>(),[opened,setOpened]=useState<Opened|null>(null),[notice,setNotice]=useState('')
  const [unread,setUnread]=useState(0),[searchingEarlier,setSearchingEarlier]=useState(false)
  const scroller=useRef<HTMLDivElement>(null),follow=useRef(true),request=useRef('')
  const observed=useRef({epoch,liveCount}),lastScroll=useRef(0),searchRun=useRef(0)
  const upwardWheel=useRef({at:-Infinity,paged:false})
  const anchor=useRef<ConversationBookmark>()
  const manualReveal=useRef(false)
  useLayoutEffect(()=>{
    const el=scroller.current, page=el?.closest<HTMLElement>('.terminal-page')
    if(!el||!page)return
    const measure=()=>{page.style.setProperty('--chat-scrollbar',(el.offsetWidth-el.clientWidth)+'px');setNarrow(page.clientWidth<=700)}
    const observer=new ResizeObserver(measure);observer.observe(el);observer.observe(page);measure()
    return ()=>{observer.disconnect();page.style.removeProperty('--chat-scrollbar')}
  },[])
  const parentScroll=useRef<{bookmark:ConversationBookmark;following:boolean}|null>(null)
  const nodes=useRef(new Map<string,HTMLElement>())
  const bottom=useCallback(()=>{
    const el=scroller.current
    if(!el)return
    el.scrollTop=el.scrollHeight
    lastScroll.current=el.scrollTop
    follow.current=true
    setUnread(0)
  },[])
  useLayoutEffect(()=>{
    const prior=observed.current
    observed.current={epoch,liveCount}
    const el=scroller.current
    if(prior.epoch!==epoch){
      follow.current=true;anchor.current=undefined;parentScroll.current=null
      setUnread(0)
    }
    if(!el||!visible||currentAgent){
      if(liveCount>prior.liveCount&&prior.epoch===epoch&&!follow.current)setUnread(v=>v+liveCount-prior.liveCount)
      return
    }
    if(parentScroll.current){
      const saved=parentScroll.current
      parentScroll.current=null
      follow.current=saved.following
      if(!follow.current)restoreBookmark(el,saved.bookmark,nodes.current)
    }
    if(anchor.current){
      restoreBookmark(el,anchor.current,nodes.current)
      if(manualReveal.current){
        manualReveal.current=false
        const nudge=Math.min(200,Math.round(el.clientHeight*0.35))
        if(nudge>0&&el.scrollTop>0)el.scrollTop=Math.max(0,el.scrollTop-nudge)
      }
      anchor.current=undefined
    }
    if(follow.current)bottom()
    else if(liveCount>prior.liveCount&&prior.epoch===epoch)setUnread(v=>v+liveCount-prior.liveCount)
    lastScroll.current=el.scrollTop
  },[records,epoch,liveCount,visible,currentAgent,bottom,pending?.id,activity,livePreview])
  useEffect(()=>{
    setNotice('');setOpened(null);setFileChoices(null)
    return ()=>{if(request.current)void window.ttmux.remote.cancel(request.current);request.current=''}
  },[pane.ptyId,pane.remoteStatus?.clientToken,connected,pane.remote?.attachmentRoot])
  useEffect(()=>{
    const showPanel=(event:globalThis.Event)=>{
      if((event as CustomEvent<{paneId:number}>).detail?.paneId!==pane.id)return
      const token=request.current
      request.current=''
      if(token)void window.ttmux.remote.cancel(token)
      setNotice('')
      setOpened(null);setFileChoices(null)
    }
    window.addEventListener('ttmux:project-panel',showPanel)
    return ()=>window.removeEventListener('ttmux:project-panel',showPanel)
  },[pane.id])
  const requestEarlier=useCallback((reveal=false)=>earlier(()=>{
    const el=scroller.current
    if(el&&!parentScroll.current){
      follow.current=false
      manualReveal.current=reveal
      anchor.current=captureBookmark(el)
    }
  }),[earlier])
  // 尾页可能只有子任务与检查点。找到第一段正文即停止补读，不按容器高度循环取页。
  useEffect(()=>{
    if(visible&&connected&&hasEarlier&&turns.length===0)void earlier()
  },[visible,connected,hasEarlier,before,turns.length,epoch,earlier])
  useEffect(()=>{upwardWheel.current={at:-Infinity,paged:false}},[visible,epoch])
  const pageAtStart=()=>{
    if(!visible||!connected||!hasEarlier||loadingOlder||searchingEarlier)return
    const wheel=upwardWheel.current
    if(performance.now()-wheel.at<WHEEL_IDLE_MS){
      if(wheel.paged)return
      wheel.paged=true
    }
    void requestEarlier()
  }
  const onWheel=(event:React.WheelEvent<HTMLDivElement>)=>{
    if(event.ctrlKey||event.shiftKey||!event.deltaY||Math.abs(event.deltaX)>=Math.abs(event.deltaY))return
    const wheel=upwardWheel.current
    if(event.deltaY>0){wheel.at=-Infinity;return}
    const now=performance.now()
    if(now-wheel.at>=WHEEL_IDLE_MS)wheel.paged=false
    wheel.at=now
    // 没有滚动空间或已到顶时，浏览器不会再派发 scroll。
    if(event.currentTarget.scrollTop<=1)pageAtStart()
  }
  const onScroll=(event:React.UIEvent<HTMLDivElement>)=>{
    const el=event.currentTarget,top=el.scrollTop
    const approachingStart=top<lastScroll.current&&top<=48&&el.scrollHeight>el.clientHeight
    lastScroll.current=top
    follow.current=el.scrollHeight-top-el.clientHeight<36
    if(follow.current)setUnread(0)
    if(approachingStart)pageAtStart()
  }
  const matches=useMemo(()=>findMatches(turns,results,query),[query,turns,results])
  // 历史前插只改变列表下标，选中的搜索命中仍按原事件定位。
  const activeMatch=hit&&matches.includes(hit)?hit:matches[0]
  const hitIndex=activeMatch?matches.indexOf(activeMatch):-1
  const jump=useCallback((id:string)=>{
    const el=scroller.current,node=nodes.current.get(id)
    if(!el||!node)return
    follow.current=false
    node.scrollIntoView({block:'center'})
    lastScroll.current=el.scrollTop
  },[])
  useLayoutEffect(()=>{if(activeMatch&&hit!==activeMatch)setHit(activeMatch)},[activeMatch,hit])
  useEffect(()=>{if(activeMatch)jump(activeMatch)},[activeMatch,query,jump])
  useEffect(()=>{
    searchRun.current++
    setSearchingEarlier(false)
    return ()=>{searchRun.current++}
  },[visible,epoch])
  function changeQuery(value:string){
    searchRun.current++
    setSearchingEarlier(false)
    search(value);setHit(undefined)
  }
  const searchOlder=async()=>{
    if(!query.trim()||loadingOlder||searchingEarlier)return
    const run=++searchRun.current
    const known=new Set(matches)
    setSearchingEarlier(true)
    try{
      let more=hasEarlier
      while(more&&run===searchRun.current){
        const next=await requestEarlier()
        if(!next||run!==searchRun.current)return
        const older=groupConversationRecords(next.records)
        const match=findMatches(older.turns,older.results,query).find(id=>!known.has(id))
        if(match){setHit(match);return}
        more=!!next.before
      }
    }finally{if(run===searchRun.current)setSearchingEarlier(false)}
  }
  const directoryHost=directory?.host,directoryConnection=directory?.connection
  const open=useCallback(async(ref:DeliveryReference,source:string,lookup=true)=>{
    setFileChoices(null)
    if(!connected){setNotice('远端目录未连接');return}
    if(request.current)void window.ttmux.remote.cancel(request.current)
    const token=request.current=crypto.randomUUID()
    setNotice('正在定位远端文件…')
    if(lookup)setOpened(null)
    try{
      for(let attempt=0;attempt<2;attempt++){
        const target=await window.ttmux.remote.directory(pane.ptyId!)
        if(request.current!==token)return
        if(!target?.root)throw Error(target?.error||'尚未取得远端目录')
        if(!root || directoryHost!==target.host || directoryConnection!==target.connection ||
           resolveReference('./',root,target.root)?.path!==''){
          setDirectory(target)
          throw Error('远端目录已变化，请重新选择文件')
        }
        try{
          const fetch=(op:'inspect'|'find',path:string,projectRoot?:string)=>{
            if(request.current!==token)throw Error('已取消定位')
            return window.ttmux.remote.files(pane.ptyId!,target.key,token,op,path,0,projectRoot)
          }
          const located=await findDelivery(ref,(path,projectRoot)=>fetch('inspect',path,projectRoot),lookup&&pane.remote?(name,projectRoot)=>{
            if(target.loginFallback)throw Error('尚未定位到会话项目目录，请等待远端目录就绪后重试')
            return fetch('find',projectQueryPath(projectRoot||target.root!,ref.path,name),projectRoot)
          }:undefined)
          if(request.current!==token)return
          if('choices' in located){
            const items=located.choiceItems
              ?located.choiceItems.map((item,idx)=>({...item,label:located.choices[idx]||item.path}))
              :located.choices.map(path=>({path,label:path}))
            setFileChoices({items,source,line:ref.line,key:target.key})
            setNotice(located.complete?'项目内有多个匹配路径，请选择要打开的文件':'项目查询未完成，请从已找到的路径中选择')
            return
          }
          const {root:locatedRoot,path,info:{kind,downloadReason}}=located
          if(kind!=='file'&&kind!=='dir')throw Error('暂不支持预览此类型')
          setDirectory(target)
          window.dispatchEvent(new CustomEvent('ttmux:conversation-reveal',{detail:{paneId:pane.id}}))
          setOpened({kind,ref:{...(locatedRoot?{root:locatedRoot}:{}),path,line:ref.line},source,token,directoryKey:target.key,downloadReason});setNotice('')
          break
        }catch(e){
          // 首条目录帧可能恰好在定位与读取之间到达。重新核对同一会话和项目后再读一次。
          if(attempt || !(e instanceof Error) || !e.message.includes('远端目录已切换或尚未接回'))throw e
        }
      }
    }catch(e){
      const label=ref.root?[ref.root.split('/').pop(),ref.path].filter(Boolean).join('/'):ref.path
      if(request.current===token)setNotice('无法打开远端路径 '+label+' · '+remoteFileError(e))
    }
    finally{if(request.current===token)request.current=''}
  },[connected,pane.id,pane.ptyId,pane.remote,root,directoryHost,directoryConnection,setDirectory])
  const terminalAction=useRef(terminal)
  useLayoutEffect(()=>{terminalAction.current=terminal},[terminal])
  const openTerminal=useCallback(()=>terminalAction.current(),[])
  const beforeAutoCollapse=useCallback(()=>{
    const el=scroller.current
    if(!el||follow.current)return
    anchor.current=captureBookmark(el)
  },[])
  const afterAutoCollapse=useCallback(()=>{
    const el=scroller.current
    if(!el)return
    if(follow.current){
      bottom()
    }else if(anchor.current){
      restoreBookmark(el,anchor.current,nodes.current)
      anchor.current=undefined
      lastScroll.current=el.scrollTop
    }
  },[bottom])
  const hasLiveActivity=showLive||!!activity||activeSubagentCount>0
  const toggleAllWorkDetails=useCallback(()=>{
    setAllWorkExpanded(prev=>{
      const nextOpen=!prev
      setGlobalExpandSignal(cur=>({seq:(cur?.seq??0)+1,open:nextOpen}))
      return nextOpen
    })
  },[])
  const hasWorkTurns=useMemo(
    ()=>turns.some(t=>t.some(e=>e.kind==='thinking'||e.kind==='start')),
    [turns],
  )
  // 子会话切换、未读状态和预览操作无需重新构建主会话历史。
  const renderedTurns=useMemo(()=>turns.map((turn,index)=>{
    const prompt=turn[0],next=turns[index+1]?.[0]
    const completed=isTurnCompleted({
      turn,
      turnIndex:index,
      totalTurns:turns.length,
      ended:endedTurns.has(prompt.id),
      results,
      hasLiveActivity,
    })
    return <ConversationTurn key={prompt.id} turn={turn} next={next} root={root} connected={connected}
      a={snapshots.get(prompt.id.split(':')[0])} b={next&&snapshots.get(next.id.split(':')[0])} live={net.get(prompt.id)}
      activeMatch={activeMatch&&turn.some(e=>e.id===activeMatch)?activeMatch:undefined}
      completed={completed} endTime={endTimes.get(prompt.id)} autoCollapse={autoCollapse}
      globalExpandSignal={globalExpandSignal}
      onBeforeAutoCollapse={beforeAutoCollapse} onAfterAutoCollapse={afterAutoCollapse}
      results={results} messageFor={messageFor} open={open} openTerminal={openTerminal} nodes={nodes.current}/>
  }),[turns,results,snapshots,net,endedTurns,endTimes,hasLiveActivity,autoCollapse,globalExpandSignal,beforeAutoCollapse,afterAutoCollapse,root,messageFor,connected,activeMatch,open,openTerminal])
  const preview=opened&&directory?.key===opened.directoryKey?opened:null
  const [assetFullscreen,setAssetFullscreen]=useState(false)
  useEffect(()=>{if(!preview||!visible)setAssetFullscreen(false)},[!!preview,visible])
  function closeAsset() {
    if(request.current)void window.ttmux.remote.cancel(request.current)
    request.current=''
    setNotice('')
    setAssetFullscreen(false)
    setOpened(null)
  }
  const filesVisible=projectFilesVisible||!!preview
  const hasAgents=agents.size>0
  const hasAgentRail=hasAgents||hasEarlier
  const useAgentDrawer=narrow||!hasAgents
  const drawerVisible=useAgentDrawer&&drawer&&!filesVisible
  const railVisible=hasAgentRail&&!filesVisible&&(!useAgentDrawer||drawerVisible)
  const agentSource=currentAgent?.source
  const openAgent=useCallback((ref:Reference)=>{if(agentSource)void open(ref,agentSource)},[open,agentSource])
  const history=useAgentHistory(currentAgent,source,connected&&visible&&!drawerVisible&&!(narrow&&preview),epoch)
  const choose=useCallback((key:string|null)=>{
    if(request.current){void window.ttmux.remote.cancel(request.current);request.current='';setNotice('')}
    if(key&&!parentScroll.current&&scroller.current)parentScroll.current={bookmark:captureBookmark(scroller.current),following:follow.current}
    select(key);setDrawer(false)
  },[])
  const rail=hasAgentRail&&<ConversationAgents agents={agents} selected={currentAgent} choose={choose} close={()=>setDrawer(false)}
    narrow={useAgentDrawer} connected={connected} expanded={agentHistoryExpanded} setExpanded={setAgentHistoryExpanded}
    earlier={hasEarlier?()=>void requestEarlier():undefined} loadingEarlier={loadingOlder||searchingEarlier}/>
  return <div className="claude-conversation" ref={reader}><section className="chat-thread" hidden={!!currentAgent}>
    <header className="chat-thread-bar">
      <div className="chat-thread-meta">
        <div className="chat-tag"><i data-online={connected}/><span>{connected?'远端 Claude Code':pane.remoteStatus?.phase==='paused'||pane.remoteStatus?.phase==='waiting'?'远端 Claude 离线':'正在连接远端 Claude'}</span><span aria-hidden="true">·</span><span className="chat-tag-project">{root.split('/').filter(Boolean).pop()||pane.remote?.host}</span></div>
      </div>
      <div className="chat-search">
        {useAgentDrawer&&!filesVisible&&hasAgentRail&&<button type="button" className="chat-agent-toggle" aria-expanded={drawer} aria-pressed={drawer} title="查看子智能体" onClick={()=>setDrawer(!drawer)}><svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6.5" cy="6" r="2.2"/><circle cx="14" cy="14" r="2.2"/><path d="M6.5 8.2V11a3 3 0 0 0 3 3h2.3"/></svg><span>子智能体</span>{(activeSubagentCount>0||agents.size>0)&&<em className="chat-agent-badge" data-active={activeSubagentCount>0?'true':undefined}>{activeSubagentCount>0?activeSubagentCount:agents.size}</em>}</button>}
        {hasWorkTurns&&<button type="button" className="chat-tool-icon" aria-pressed={allWorkExpanded} aria-label={allWorkExpanded?'收起全部工作细节':'展开全部工作细节'} title={allWorkExpanded?'收起全部工作细节':'展开全部工作细节'} onClick={toggleAllWorkDetails}><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{allWorkExpanded?<><path d="m6 8 4-3.5L14 8"/><path d="m6 15.5 4-3.5 4 3.5"/></>:<><path d="m6 7 4 3.5L14 7"/><path d="m6 13.5 4 3.5 4-3.5"/></>}</svg></button>}
        <button type="button" className="chat-tool-icon" disabled={!connected} aria-label="刷新会话记录" title="刷新会话记录" onClick={refresh}><svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2"/><path d="M16.5 3.8v3.6h-3.6"/></svg></button>
        <button type="button" className="chat-tool-icon" aria-pressed={searchOpen} aria-label="查找会话内容" title="查找会话内容" onClick={()=>{setSearchOpen(!searchOpen);changeQuery('')}}><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4.2 4.2"/></svg></button>
      </div>
    </header>
    {searchOpen&&<div className="chat-find-bar" role="search" aria-label="查找会话内容">
      <svg className="chat-find-icon" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4.2 4.2"/></svg>
      <input autoFocus type="search" aria-label="搜索当前对话" placeholder="搜索消息、命令或文件" value={query} onChange={e=>changeQuery(e.target.value)} onKeyDown={e=>{
        if(e.key==='Escape'){e.preventDefault();setSearchOpen(false);changeQuery('')}
        else if(e.key==='Enter'&&matches.length){e.preventDefault();setHit(matches[(hitIndex+(e.shiftKey?matches.length-1:1))%matches.length])}
      }}/>
      {query&&<small className="chat-find-count" aria-live="polite">{matches.length?hitIndex+1:0} / {matches.length}{!matches.length&&!hasEarlier?' · 无匹配':''}</small>}
      {query&&<div className="chat-find-nav"><button type="button" disabled={!matches.length} aria-label="上一个结果" title="上一个结果 (Shift+Enter)" onClick={()=>setHit(matches[(hitIndex+matches.length-1)%matches.length])}>↑</button><button type="button" disabled={!matches.length} aria-label="下一个结果" title="下一个结果 (Enter)" onClick={()=>setHit(matches[(hitIndex+1)%matches.length])}>↓</button></div>}
      {query&&hasEarlier&&<button type="button" className="chat-search-earlier" disabled={!connected||loadingOlder||searchingEarlier} onClick={()=>void searchOlder()}>{searchingEarlier?'正在搜索更早记录…':'搜索更早记录'}</button>}
      <button type="button" className="chat-find-close" aria-label="关闭查找" title="关闭查找 (Esc)" onClick={()=>{setSearchOpen(false);changeQuery('')}}>×</button>
    </div>}
    {(status||notice)&&<div role="status" className="chat-notice">{notice||status}
      {connected&&fileChoices?.key===directory?.key&&fileChoices?.items.map(item=><button key={(item.root||'')+'\0'+item.path} className="chat-path" onClick={()=>void open({...(item.root?{root:item.root}:{}),path:item.path,line:fileChoices.line},fileChoices.source,false)}>{item.label}</button>)}
      <button onClick={terminal}>切换到终端模式</button></div>}
    <div className="chat-scroll" ref={scroller} onScroll={onScroll} onWheel={onWheel}>
    <div className="chat-inner"><h1 className="chat-heading">{heading}</h1>
    {!connected&&<SessionRecoveryCard pane={pane} terminal={terminal}/>}
    {hasEarlier&&<div className="chat-history-prev"><button type="button" disabled={!connected||loadingOlder||searchingEarlier} onClick={()=>void requestEarlier(true)}>{loadingOlder?'正在加载更早记录…':'加载更早记录'}</button></div>}
    {olderError&&<p className="chat-empty" role="status">加载更早记录失败 · {olderError}</p>}
    {!turns.length&&!pending&&!activity&&!status&&!liveBody&&!liveStatus&&!liveBusyFallback&&<p className="chat-empty">{hasEarlier&&!olderError?'正在查找最近的对话正文…':timeline.identity?'暂无可显示的对话正文':'等待远端会话记录…'}</p>}
    {renderedTurns}
    {pending&&<section className="chat-turn"><article className="chat-message user" data-pending-message={pending.id}>{pending.text}</article></section>}
    {(liveBody||liveStatus||liveBusyFallback)&&<section className="chat-turn chat-live-preview" aria-label="终端模式预览">
      {liveBody&&<div className="chat-author"><ClaudeMark/>Claude <span>实时输出</span></div>}
      {liveThinking&&<ConversationThinking text={liveThinking} streaming/>}
      {liveBody&&effectiveLiveParts!.map((part,i)=>part.kind==='assistant'?
        <article key={i} className="chat-message assistant chat-md" data-preview-kind="assistant">
          <ConversationMarkdown value={closeStreamingMarkdown(part.text)} root={root} cwd={sessionCwd} source={'live:'+i} open={open}/>
        </article>:
        <div key={i} className="chat-operation" data-preview-kind="tool">{part.name?'调用工具 · '+part.name:'工具阶段'}</div>)}
      {(liveStatus||liveBusyFallback)&&<div role="status" className="chat-notice chat-activity" data-preview-kind="status">{liveStatus||'Claude 正在思考 / 处理中…'}</div>}
    </section>}
    {connected&&activity&&!liveStatus&&!(activity.kind==='approval'&&hasDockedPrompt)&&<div role="status" className="chat-notice chat-activity">
      {activity.kind==='approval'?'Claude 正在等待工具授权':activity.kind==='pre_tool'?(activity.tool?'Claude 正在调用 '+activity.tool:'Claude 已请求运行工具'):activity.kind==='post_tool'?(activity.tool?'Claude 已收到 '+activity.tool+' 的结果':'Claude 已收到工具结果'):'Claude 已收到用户消息'}
      {activity.kind==='approval'&&<> <button onClick={terminal}>查看授权请求</button></>}
    </div>}
    </div></div>{unread>0&&<button className="chat-new" onClick={bottom}>查看新记录 ↓</button>}
    </section>{currentAgent&&<AgentReader key={currentAgent.key} agent={currentAgent} index={[...agents.keys()].indexOf(currentAgent.key)} connected={connected}
      root={root} history={history} notice={notice} open={openAgent} back={()=>choose(null)} tasks={narrow&&!filesVisible?()=>setDrawer(true):undefined}/>}
    <ConversationSelection reader={reader} pane={pane} visible={visible&&!drawerVisible&&!(narrow&&preview)} readOnly={!!currentAgent} terminal={terminal}/>
    {useAgentDrawer&&railVisible&&rail}{!useAgentDrawer&&railVisible&&inspector&&createPortal(rail,inspector)}{preview&&directory&&inspector&&createPortal(<AssetPreview key={preview.token} opened={preview} directory={directory} pane={pane} fullscreen={assetFullscreen&&visible} setFullscreen={setAssetFullscreen} inspect={r=>void open(r,preview.source,false)} close={closeAsset} back={()=>{if(preview.source!==currentAgent?.source)jump(preview.source);closeAsset()}}/>,inspector)}</div>
}
