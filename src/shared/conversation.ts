export type AgentPhase='running'|'queued'|'completed'|'failed'|'stopped'|'unknown'
export function terminalAgentPhase(phase:AgentPhase){return phase==='completed'||phase==='failed'||phase==='stopped'}

export interface KnownAgentHint {
  key:string
  childId?:string
  active?:boolean
  shell?:boolean
}

export function collectKnownAgentHints(records:ConversationEvent[]):KnownAgentHint[] {
  const map=new Map<string,{key:string;childId?:string;phase:AgentPhase;phaseTime?:number}>()
  const byChild=new Map<string,string|null>()
  for(const event of records){
    const update=event.agent
    if(event.kind!=='agent'||!update)continue
    if(update.key&&update.childId&&update.record!=='notice'){
      const prev=byChild.get(update.childId)
      if(prev===undefined)byChild.set(update.childId,update.key)
      else if(prev!==update.key)byChild.set(update.childId,null)
    }
  }
  for(const event of records){
    const update=event.agent
    if(event.kind!=='agent'||!update)continue
    const linked=update.taskId?byChild.get(update.taskId):undefined
    const key=update.key||(update.record==='notice'&&linked?linked:'')
    if(!key)continue
    let entry=map.get(key)
    if(!entry){
      entry={key,phase:'unknown'}
      map.set(key,entry)
    }
    if(update.childId&&!entry.childId)entry.childId=update.childId
    if(update.record!=='link'){
      const stamp=Date.parse(event.time)
      const terminal=terminalAgentPhase(entry.phase)
      if(!terminal||(terminalAgentPhase(update.phase)&&(entry.phaseTime==null||(Number.isFinite(stamp)&&stamp>=entry.phaseTime)))){
        entry.phase=update.phase
        entry.phaseTime=Number.isFinite(stamp)?stamp:undefined
      }
    }
  }
  const hints:KnownAgentHint[]=[]
  for(const entry of map.values()){
    const active=entry.phase==='running'||entry.phase==='queued'
    hints.push({key:entry.key,...(entry.childId?{childId:entry.childId}:{}),...(active?{active:true}:{})})
  }
  // 同样收集尚未收到完成回执的后台 Bash shell，便于缓存恢复或重连时通过 reconcile 自愈。
  const shellsByTool=new Map<string,{key:string;taskId?:string;running:boolean}>()
  const shellsByTask=new Map<string,{key:string;taskId?:string;running:boolean}>()
  for(const event of records){
    if(event.kind==='start'&&event.name==='Bash'&&event.background&&event.tool){
      const entry={key:event.tool,running:true}
      shellsByTool.set(event.tool,entry)
    }else if(event.kind==='result'){
      if(event.tool){
        const existing=shellsByTool.get(event.tool)
        if(existing){
          if(event.backgroundTaskId){existing.taskId=event.backgroundTaskId;shellsByTask.set(event.backgroundTaskId,existing)}
          if(event.failed)existing.running=false
        }else if(event.backgroundTaskId&&!event.failed){
          const entry={key:event.tool,taskId:event.backgroundTaskId,running:true}
          shellsByTool.set(event.tool,entry)
          shellsByTask.set(event.backgroundTaskId,entry)
        }
      }
      if(event.stoppedShellTask&&!event.failed){
        const stopped=shellsByTask.get(event.stoppedShellTask)
        if(stopped)stopped.running=false
      }
    }else if(event.kind==='shell-notice'&&event.shellNotice){
      const target=(event.shellNotice.taskId?shellsByTask.get(event.shellNotice.taskId):undefined)??(event.shellNotice.key?shellsByTool.get(event.shellNotice.key):undefined)
      if(target&&terminalAgentPhase(event.shellNotice.phase))target.running=false
    }else if(event.kind==='agent'&&event.agent?.record==='notice'){
      const target=(event.agent.taskId?shellsByTask.get(event.agent.taskId):undefined)??(event.agent.key?shellsByTool.get(event.agent.key):undefined)
      if(target&&terminalAgentPhase(event.agent.phase))target.running=false
    }
  }
  for(const shell of shellsByTool.values()){
    if(shell.running){
      hints.push({key:shell.key,...(shell.taskId?{childId:shell.taskId}:{}),active:true,shell:true})
    }
  }
  return hints
}

export interface ConversationTodo { content:string; status:string }

export interface ConversationEvent {
  id:string; kind:'user'|'assistant'|'thinking'|'start'|'result'|'notice'|'snapshot'|'end'|'net'|'agent'|'native-queue'|'shell-notice'; time:string; cwd:string; text:string
  redacted?:boolean
  compactSummary?:boolean
  thinkingSummary?:boolean
  todos?:ConversationTodo[]
  // 长消息以原始正文统一换行后的 UTF-8 SHA-256 代替确认用正文。
  logOffset?:number; historyText?:string; historyDigest?:string
  history?:'user_message'|'native_queued'|'native_dequeue'|'queued_command'|'end_turn'|'turn_duration'
  nativeQueue?:{operation:'enqueue'|'dequeue'|'queued_command';commandId?:string;deliveryId?:string}
  snapshotMessage?:string; files?:Record<string,string|null>; parent?:string; changes?:FileChange[]
  agent?:{key:string;record?:'spawn'|'link'|'update'|'notice';childId?:string;taskId?:string|null;name?:string;task?:string;
    phase:AgentPhase;activity?:string;result?:string;files?:string[]}
  shellNotice?:{key?:string;taskId?:string;phase:AgentPhase;summary?:string}
  agentPhase?:AgentPhase
  stoppedAgentTask?:string
  stoppedShellTask?:string
  background?:boolean
  description?:string
  backgroundTaskId?:string
  tool?:string; name?:string; path?:string; before?:string; after?:string; code?:number|null; failed?:boolean; patch?:string
  usage?:{input?:number;output?:number;cacheCreate?:number;cacheRead?:number;messageId?:string}
  durationMs?:number
}
export interface FileChange {path:string;state:'新增'|'修改'|'删除'}
export function compareFiles(before:Map<string,string|null>,after:Map<string,string|null>,complete:boolean):FileChange[]{
  const changes:FileChange[]=[]
  for(const path of new Set([...before.keys(),...after.keys()])){
    if(!complete&&(!before.has(path)||!after.has(path)))continue
    const a=before.get(path)??null,b=after.get(path)??null
    if(a!==b)changes.push({path,state:b===null?'删除':a===null?'新增':'修改'})
  }
  return changes.sort((a,b)=>a.path.localeCompare(b.path))
}
export interface TranscriptPage {model?:string;identity:string; offset:number; before?:number; reset:boolean; created?:boolean; complete?:boolean; more:boolean; events:ConversationEvent[]}
export type ConversationHistoryEvent =
  | {type:'native-queued';user:ConversationEvent}
  | {type:'user-message';user:ConversationEvent}
  | {type:'turn-ended';user:ConversationEvent;end:ConversationEvent}

export interface ConversationHistoryUpdate {
  pty:number; pane:number; session?:string; connection?:string
  // baseline 重置确认边界，delta 即使无事件也可以推进字节游标。
  mode:'baseline'|'created'|'delta'; identity:string; previousIdentity:string; fromOffset:number; offset:number
  complete:boolean; more:boolean; events:ConversationHistoryEvent[]
}

export interface Reference {path:string;line?:number;root?:string}
const MANAGED_CLAUDE_ROOT='/opt/claude-code/workspace/claude'
const mapWorkspacePath=(s:string)=>s.replace(/^\/workspace(?=\/|$)/,'/opt/claude-code/workspace')

export function isManagedClaudeWorkspace(root:string):boolean {
  const mapped=mapWorkspacePath(root).replace(/\/+$/,'')
  if (mapped==='/opt/claude-code/workspace' || mapped===MANAGED_CLAUDE_ROOT) return true
  if (!mapped.startsWith(MANAGED_CLAUDE_ROOT+'/')) return false
  const rest=mapped.slice(MANAGED_CLAUDE_ROOT.length+1)
  return !/[\x00-\x1f\\]/.test(rest) && !rest.split('/').some(seg=>!seg||seg==='.'||seg==='..')
}

export function managedSiblingProjectRoot(raw:string):string|null {
  if(!raw||/[\x00-\x1f\\]/.test(raw)||/^(?:[a-z][\w+.-]*:|\/\/|~)/i.test(raw))return null
  const clean=raw.replace(/\/{2,}/g,'/')
  let mapped:string
  if(clean.startsWith('/'))mapped=mapWorkspacePath(clean)
  else if(/^(?:\.\/)?claude\/[^/]+(?:\/|$)/.test(clean))mapped='/opt/claude-code/workspace/'+clean.replace(/^\.\//,'')
  else return null
  if(!mapped.startsWith(MANAGED_CLAUDE_ROOT+'/'))return null
  const project=mapped.slice(MANAGED_CLAUDE_ROOT.length+1).split('/')[0]
  if(!project||project==='.'||project==='..')return null
  return MANAGED_CLAUDE_ROOT+'/'+project
}

export function resolveReference(raw:string,cwd:string,root:string):Reference|null {
  const mapped=mapWorkspacePath
  root=mapped(root).replace(/\/+$/,'')
  if(!root.startsWith('/')||/[\x00-\x1f\\]/.test(raw)||/^(?:[a-z][\w+.-]*:|\/\/|~)/i.test(raw))return null
  const match=/^(.*?)(?:(?::|#L)([1-9]\d*)(?::\d+)?)?$/.exec(raw)
  if(!match || !match[1])return null
  const name=match[1], base=mapped(cwd)
  if(!name.startsWith('/') && !(base===root||base.startsWith(root+'/')))return null
  const absolute=name.startsWith('/')?mapped(name):base+'/'+name
  if(absolute!==root && !absolute.startsWith(root+'/'))return null
  const parts:string[]=[]
  for(const part of absolute.slice(root.length).split('/')){
    if(!part||part==='.')continue
    if(part==='..'){if(!parts.length)return null;parts.pop()}else parts.push(part)
  }
  return {path:parts.join('/'),...(match[2]?{line:Number(match[2])}:{})}
}

// 仅在受管工作区会话内，允许解析同级兄弟项目（/workspace/claude/<sibling>/...）的只读引用；
// 仍通过 resolveReference 严格禁止 `..` 逃逸、URL 协议和非受管目录越界。
export function resolveSiblingReference(raw:string,root:string):Reference|null {
  if(!root||!isManagedClaudeWorkspace(root))return null
  const currentRoot=mapWorkspacePath(root).replace(/\/+$/,'')
  const siblingRoot=managedSiblingProjectRoot(raw)
  if(!siblingRoot||siblingRoot===currentRoot)return null
  const clean=raw.replace(/\/{2,}/g,'/').replace(/(?:\/\.)+(?=\/|$)/g,'')
  const target=clean.startsWith('/')?clean:'/workspace/'+clean.replace(/^\.\//,'')
  const ref=resolveReference(target,siblingRoot,siblingRoot)
  if(!ref)return null
  return {...ref,root:siblingRoot}
}
export const referencePattern=()=>/(?:\/|\.{1,2}\/)?[\p{L}\p{N}_.@&+-]+(?:\/[\p{L}\p{N}_.@&+-]+)*(?:\/|(?:\.[\p{L}\p{N}]{1,12})(?:(?::|#L)\d+(?::\d+)?)?)/gu
export function mergeEvents(prev:ConversationEvent[],page:TranscriptPage){
  if(!page.events.length)return page.reset?[]:prev
  const seen=new Set((page.reset?[]:prev).map(e=>e.id))
  const added=page.events.filter(e=>!seen.has(e.id)&&!!seen.add(e.id))
  return page.reset?added:added.length?[...prev,...added]:prev
}
