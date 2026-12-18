import { execFile } from 'child_process'
import { promisify } from 'util'
import source from '../../resources/remote/conversation.py?raw'
import { quote, sshArgs, sshExecutable, type RemoteAttach } from './remoteAttach'
import { loadConfig } from './config'
import { projectPath } from '../shared/remoteWorkspace'
import {compareFiles,terminalAgentPhase,type AgentPhase,type ConversationEvent,type KnownAgentHint,type TranscriptPage} from '../shared/conversation'
import {readHistoryPage,readLivePage} from './transcriptReader'
import {linkAgentPage,seedKnownShell,type AgentHistory} from './agentHistory'

const VALID_AGENT_ID = /^[A-Za-z0-9_-]{1,96}$/

function sanitizeKnownAgents(input: unknown): KnownAgentHint[] {
  if (!Array.isArray(input)) return []
  const out: KnownAgentHint[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const key = (item as KnownAgentHint).key
    if (typeof key !== 'string' || !VALID_AGENT_ID.test(key) || seen.has(key)) continue
    seen.add(key)
    const rawChild = (item as KnownAgentHint).childId
    const childId = typeof rawChild === 'string' && VALID_AGENT_ID.test(rawChild) ? rawChild : undefined
    const startedAt = (item as KnownAgentHint).startedAt
    const noticeId = (item as KnownAgentHint).noticeId
    const active = (item as KnownAgentHint).active === true
    const shell = (item as KnownAgentHint).shell === true
    out.push({ key, ...(childId ? { childId } : {}), ...(Number.isSafeInteger(startedAt) ? { startedAt } : {}),
      ...(typeof noticeId === 'string' && /^agent-notice:[0-9a-f]{64}$/.test(noticeId) ? { noticeId } : {}),
      ...(active ? { active: true } : {}), ...(shell ? { shell: true } : {}) })
    if (out.length >= 64) break
  }
  return out
}

type Sample={edge:'start'|'end';event:string;root:string;directory:string;files:Record<string,string>}
type Capture=AgentHistory & {key:string;offset:number;pending?:Sample;awaitingEnd?:boolean;completed:Map<string,ConversationEvent>;agentPhases:Map<string,{phase:AgentPhase;time?:number}>;reconciledAgents:Set<string>;knownSpawns:Set<string>;lastCwd?:string}
let activeSubagentsListener:((client:RemoteAttach,count:number)=>void)|undefined
export function onActiveSubagentsChanged(fn:(client:RemoteAttach,count:number)=>void){activeSubagentsListener=fn}
let sessionCwdListener:((client:RemoteAttach,cwd:string)=>void)|undefined
export function onSessionCwdObserved(fn:(client:RemoteAttach,cwd:string)=>void){sessionCwdListener=fn}
let turnEndedListener:((client:RemoteAttach,observedAt:number)=>void)|undefined
export function onRemoteTurnEnded(fn:(client:RemoteAttach,observedAt:number)=>void){turnEndedListener=fn}

function trailingTurnEnded(events: readonly ConversationEvent[]): boolean {
  let ended = false
  for (const ev of events) {
    if (ev.kind === 'end' && (ev.history === 'end_turn' || ev.history === 'turn_duration')) {
      ended = true
    } else if (ev.kind === 'user' || ev.kind === 'start' || ev.kind === 'thinking' || (ev.kind === 'assistant' && ev.text.trim().length > 0)) {
      ended = false
    }
  }
  return ended
}

function latestObservedCwd(events:ConversationEvent[]):string|undefined {
  for(let i=events.length-1;i>=0;i--){
    const cwd=events[i]?.cwd
    if(projectPath(cwd) && !/^\/[A-Z]:\//i.test(cwd))return cwd
  }
  return undefined
}

function trackActiveSubagents(client:RemoteAttach, state:Capture, events:ConversationEvent[]) {
  for (const event of events) {
    const update=event.agent
    if (event.kind!=='agent' || !update?.key || update.record==='link') continue
    const prev=state.agentPhases.get(update.key)
    const stamp=Date.parse(event.time)
    const terminal=prev ? terminalAgentPhase(prev.phase) : false
    if (!terminal || (terminalAgentPhase(update.phase) && (prev?.time==null || (Number.isFinite(stamp) && stamp>=prev.time)))) {
      state.agentPhases.set(update.key,{phase:update.phase,time:Number.isFinite(stamp)?stamp:undefined})
    }
  }
  let active=0
  for (const item of state.agentPhases.values()) {
    if (item.phase==='running' || item.phase==='queued') active++
  }
  activeSubagentsListener?.(client, active)
}
const captures=new WeakMap<RemoteAttach,Capture>()
const activeReads=new WeakMap<RemoteAttach,{key:string;promise:Promise<TranscriptPage>}>()

function readPage(client:RemoteAttach,host:string,req:Record<string,unknown>) {
  const request=Buffer.from(JSON.stringify(req)).toString('base64')
  const reading=promisify(execFile)(sshExecutable,[...sshArgs(host,false),'python3 -I -B - '+quote(request)],
    {timeout:30000,windowsHide:true,maxBuffer:16*1024*1024,signal:client.lifetime.signal})
  reading.child.stdin?.on('error',()=>{}).end(source)
  return reading
}

function transcriptBinding(client:RemoteAttach|undefined) {
  if(!client?.target.claudeSessionId || client.status.phase!=='connected')throw Error('远端会话未连接')
  const {host,claudeSessionId:sid,root}=client.target
  const {identity,clientToken}=client.status
  const config=loadConfig().claudeConfigDirs?.[host] || '/opt/claude-code/home/.claude'
  const key=JSON.stringify([host,sid,config,root,identity])+'|'
  const current=()=>client.status.phase==='connected' && !client.lifetime.signal.aborted &&
    client.status.identity===identity && client.status.clientToken===clientToken &&
    client.target.host===host && client.target.root===root && client.target.claudeSessionId===sid
  return {client,host,sid,config,root,key,current}
}

export async function readSubagentTranscript(client:RemoteAttach|undefined,tool:string,childId:string,identity:string,offset:number):Promise<TranscriptPage> {
  const {client:remote,host,sid,config,root,key,current}=transcriptBinding(client)
  if (typeof childId!=='string' || !/^[\w-]{1,96}$/.test(childId) || typeof identity!=='string' ||
      identity.length>80 || !Number.isSafeInteger(offset) || offset<0) throw Error('无效的子智能体记录')
  const state=captures.get(remote)
  const belongs=()=>current() && state?.key.startsWith(key) && captures.get(remote)===state && state.agents.get(tool)===childId
  if (!belongs()) throw Error('尚未在当前主会话中确认此子智能体')
  try{
    const {stdout}=await readHistoryPage(remote,host,key+remote.status.clientToken+':child:'+childId,{sid,config,root,identity,offset,childId,tool})
    if (belongs()) return JSON.parse(stdout) as TranscriptPage
  }catch{throw Error('子智能体会话记录暂不可读')}
  throw Error('远端会话已切换')
}

export async function readEarlierTranscript(client:RemoteAttach|undefined,identity:string,before:number):Promise<TranscriptPage>{
  const {client:remote,host,sid,config,root,key,current}=transcriptBinding(client)
  if(typeof identity!=='string'||!identity||identity.length>80||!Number.isSafeInteger(before)||before<=0)
    throw Error('无效的历史会话游标')
  const state=captures.get(remote)
  if(!state||state.key!==key+identity||before>state.offset)throw Error('会话记录已更换，请刷新后重试')
  let page:TranscriptPage
  const req={sid,config,root,identity,before,historyTurns:3,turnBoundary:true,compactHistory:true}
  try{
    const {stdout}=await readHistoryPage(remote,host,key+remote.status.clientToken+':history',req)
    const {sample:_,...history}=JSON.parse(stdout) as TranscriptPage & {sample?:Sample}
    page=history
  }catch(error){throw Error(String((error as {stderr?:string}).stderr || (error as Error).message || '早期会话记录读取失败').trim().slice(-250))}
  if(!current()||captures.get(remote)!==state||page.identity!==identity||page.reset)
    throw Error('会话记录已更换，请刷新后重试')
  if(typeof page.before!=='number'||!Number.isSafeInteger(page.before)||page.before<0||page.before>=before||page.offset!==before)
    throw Error('早期会话记录返回了无效游标')
  // 前翻只补全子任务归属，实时游标和快照基线继续由追尾维护。
  page.events=linkAgentPage(state,page.events)
  trackActiveSubagents(remote,state,page.events)
  return page
}

export async function peekTranscript(client:RemoteAttach|undefined,identity:string,offset:number):Promise<TranscriptPage>{
  if(!client?.target.claudeSessionId)throw Error('缺少远端会话标识')
  if(typeof identity!=='string'||identity.length>80||!Number.isSafeInteger(offset)||offset<0)throw Error('无效的会话游标')
  const {host,claudeSessionId:sid,root}=client.target
  const config=loadConfig().claudeConfigDirs?.[host] || '/opt/claude-code/home/.claude'
  const {stdout}=await readPage(client,host,{sid,config,root,identity,offset,recent:true,recentTurns:3,turnBoundary:true,fastForward:true,skipSnapshots:true})
  const {sample:_,...page}=JSON.parse(stdout) as TranscriptPage & {sample?:Sample}
  return page
}

export async function readTranscript(client:RemoteAttach|undefined,identity:string,offset:number,knownAgents?:KnownAgentHint[],forceReconcile=false):Promise<TranscriptPage>{
  const {client:remote,host,sid,config,root,key,current}=transcriptBinding(client)
  if(typeof identity!=='string'||identity.length>80||!Number.isSafeInteger(offset)||offset<0)throw Error('无效的会话游标')
  const validKnown=sanitizeKnownAgents(knownAgents)
  const connection=remote.status.clientToken
  const requestKey=JSON.stringify([key,connection,identity,offset,forceReconcile?1:0,validKnown.filter(a=>a.active).map(a=>a.key)])
  const active=activeReads.get(remote)
  if(active?.key===requestKey)return active.promise
  const promise=readTail()
  const reading={key:requestKey,promise}
  activeReads.set(remote,reading)
  try{return await promise}
  finally{if(activeReads.get(remote)===reading)activeReads.delete(remote)}

  async function readTail():Promise<TranscriptPage>{
    const prior=captures.get(remote)
    const samePrior=prior?.key===key+identity
    const pending=samePrior&&prior.offset===offset?prior.pending:undefined
    const pendingAgentSet=new Set<string>(samePrior?[...prior.agents].filter(([,id])=>!id).map(([tool])=>tool).slice(-32):[])
    if(identity&&offset>0){
      for(const known of validKnown){
        if(!known.shell&&!known.childId&&pendingAgentSet.size<32)pendingAgentSet.add(known.key)
      }
    }
    const pendingAgents=[...pendingAgentSet]
    const reconcileTargets=identity&&offset>0
      ?validKnown.filter(a=>a.active&&(forceReconcile||!samePrior||(!prior.reconciledAgents.has(a.key)&&!prior.knownSpawns.has(a.key))))
      :[]
    const reconcileAgents=reconcileTargets.map(a=>a.childId?{key:a.key,childId:a.childId}:{key:a.key})
    try{
      const requestStartedAt = Date.now()
      const {stdout}=await readLivePage(remote,host,key+connection,{sid,config,root,identity,offset,watch:true,asyncSamples:true,recent:true,recentTurns:3,turnBoundary:true,fastForward:true,pending:!!pending,pendingCwd:pending?.root,pendingAgents,...(reconcileAgents.length?{reconcileAgents}:{})})
      const {sample,sampling,...page}=JSON.parse(stdout) as TranscriptPage & {sample?:Sample;sampling?:'start'|'end'|'waiting'}
      if(!current())throw Error('会话目录或连接已切换')
      const captureKey=key+page.identity
      const latest=captures.get(remote)
      const same=latest?.key===captureKey&&!page.reset
      const state:Capture=same?latest:{key:captureKey,offset:0,completed:new Map(),agents:new Map(),pendingAgentNotices:new Map(),pendingAgentUpdates:new Map(),agentStops:new Set(),agentPhases:new Map(),reconciledAgents:new Set(),knownSpawns:new Set()}
      if(!page.reset&&offset>0&&validKnown.length>0){
        // 重连或冷启动命中本地缓存时，先按已知子任务与后台终端补种主进程映射，避免后到的完成通知被丢弃。
        for(const known of validKnown){
          if(known.shell){
            seedKnownShell(state,known.key,known.childId)
            continue
          }
          if(!state.agents.has(known.key))state.agents.set(known.key,known.childId??'')
          else if(known.childId&&state.agents.get(known.key)==='')state.agents.set(known.key,known.childId)
          if(known.startedAt!==undefined){
            const starts=state.agentStartedAt??=new Map<string,number>()
            if(!starts.has(known.key))starts.set(known.key,known.startedAt)
          }
          if(known.noticeId){
            const owners=state.noticeOwners??=new Map<string,string>()
            if(!owners.has(known.noticeId))owners.set(known.noticeId,known.key)
          }
          if(known.active&&!state.agentPhases.has(known.key))state.agentPhases.set(known.key,{phase:'running'})
        }
      }
      for(const ev of page.events){
        if(ev.agent?.record==='spawn'&&ev.agent.key)state.knownSpawns.add(ev.agent.key)
      }
      for(const target of reconcileTargets)state.reconciledAgents.add(target.key)
      page.events=linkAgentPage(state,page.events)
      trackActiveSubagents(remote,state,page.events)
      if(!page.more && trailingTurnEnded(page.events))turnEndedListener?.(remote,requestStartedAt)
      const observedCwd=latestObservedCwd(page.events)
      if(observedCwd)state.lastCwd=observedCwd
      if(state.lastCwd)sessionCwdListener?.(remote,state.lastCwd)
      const start=!page.reset&&same&&state.offset===offset?pending:undefined
      const hasUser=page.events.some(e=>(e.kind==='user'&&e.history!=='queued_command')||e.kind==='notice')
      if(sample?.edge==='end'&&start&&!hasUser&&start.root===sample.root&&start.directory===sample.directory){
        const change:ConversationEvent={kind:'net',id:'net:'+start.event,snapshotMessage:start.event,text:'',cwd:sample.root,time:'',
          changes:compareFiles(new Map(Object.entries(start.files)),new Map(Object.entries(sample.files)),true)}
        state.completed.set(start.event,change)
        page.events.push(change)
      }
      for(const e of page.events.filter(e=>e.kind==='user')){
        const known=state.completed.get(e.id)
        if(known)page.events.push(known)
      }
      // 核对可能晚于轮末正文。只保留原始基线到对应的异步结果，失败后不能传给下一轮。
      const waitingEnd=sampling==='end'||(state.awaitingEnd&&sampling==='waiting')
      const ended=page.events.some(e=>e.kind==='end')
      if(sample?.edge==='start'&&!state.awaitingEnd&&!ended&&(!hasUser||page.events.some(e=>e.id===sample.event)))state.pending=sample
      else if(hasUser||(!waitingEnd&&(ended||state.awaitingEnd)))state.pending=undefined
      else state.pending=start
      state.awaitingEnd=!!waitingEnd&&!!state.pending
      state.offset=page.offset
      captures.set(remote,state)
      return page
    }catch(error){throw Error(String((error as {stderr?:string}).stderr || '会话记录读取失败').trim().slice(-250))}
  }
}
