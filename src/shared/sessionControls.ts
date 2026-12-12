// Claude Code chat:queueSubmit，先按顺序入列，再用一次 chat:sendNow 提交。
export const QUEUE_SUBMIT_KEYS='\x18\r'
export type ControlField = 'model' | 'effort'
export type ControlPhase = 'unknown' | 'idle' | 'busy' | 'approval' | 'draft' | 'menu'
export interface ControlUsage {
  model: string
  effort: string
  percent: number | null
  capacity: number | null
  tokens: number | null
  sampledAt: number | null
  statusSampledAt?:number|null
}
export interface QuotaWindow { usedPct:number; resetsAt:number|null }
export interface ControlQuota { sampledAt:number; fiveHour?:QuotaWindow; sevenDay?:QuotaWindow }
export function quotaSample(ts:number|undefined,limits?:{
  five_hour?:{used_pct:number|null;resets_at:number|null}
  seven_day?:{used_pct:number|null;resets_at:number|null}
}):ControlQuota|undefined {
  if (ts==null || !Number.isFinite(ts) || ts<=0) return
  const window=(value:NonNullable<typeof limits>['five_hour'])=>value && value.used_pct!=null &&
    Number.isFinite(value.used_pct) && value.used_pct>=0 && value.used_pct<=100?
    {usedPct:value.used_pct,resetsAt:value.resets_at}:undefined
  return {sampledAt:ts*1000,fiveHour:window(limits?.five_hour),sevenDay:window(limits?.seven_day)}
}
export function currentQuota(sample:ControlQuota|undefined,period:'fiveHour'|'sevenDay',now:number) {
  const value=sample?.[period]
  if (!sample || !value || sample.sampledAt>now+5000 || now-sample.sampledAt>=30*60*1000 ||
      (value.resetsAt!=null && value.resetsAt*1000<=now)) return
  return {used:value.usedPct,tone:value.usedPct>90?'danger':value.usedPct>70?'warning':'normal'}
}
export interface ControlView {
  generation?:string
  nativeContext?:NativeContext
  quotas?:ControlQuota
  phase: ControlPhase
  openMenuField?: ControlField
  nativeInput?: 'idle' | 'busy'
  sendNow?: boolean
  extendedKeys?: boolean
  exclusive: boolean
  canControl?: boolean
  attachedClients?: number
  peerIdleSeconds?: number
  catalogScope?: string
  canCycle?: boolean
  model?: string
  modelSince?: number
  effort?: string
  effortSampledAt?: number
  effortConfig?: EffortConfig
  mode?: string
  modeSampledAt?: number
  availableModes?: string[]
  pendingApprovalCount?: number
  usage?: ControlUsage
}
const effortConfigSources = {
  environment:'远端启动环境', argument:'远端启动参数', managed:'远端配置（受管设置）',
  settings:'远端配置（启动设置）', local:'远端配置（项目本地设置）',
  project:'远端配置（项目设置）', user:'远端配置（用户设置）', default:'远端配置（默认）',
}
export interface EffortConfig {level:string;source:keyof typeof effortConfigSources;model:string}

export interface ControlTarget { id:number; token:string; identity:string; sid:string }
export interface NativeContext {source:'screen'|'status';percent:number|null;sampledAt:number}
export interface VerifiedSessionContext extends ControlTarget,NativeContext {host:string;generation:string}
export function latestSessionContext(target:ControlTarget,host:string,view:ControlView,prior?:VerifiedSessionContext) {
  if (!view.generation) return
  const same=prior && prior.id===target.id && prior.host===host && prior.token===target.token &&
    prior.identity===target.identity && prior.sid===target.sid && prior.generation===view.generation &&
    prior.sampledAt>=(view.modelSince??0)
  const reading=view.nativeContext
  if (same && (!reading || reading.sampledAt<prior.sampledAt ||
      (reading.sampledAt===prior.sampledAt && (prior.source==='screen'||reading.source==='status')))) return prior
  if (reading) return {...target,host,generation:view.generation,...reading}
}
export type ApprovalAction = 'allow' | 'always_allow' | 'deny' | 'fallback'
export interface RemoteApprovalItem {
  id: string
  sid: string
  tool: string
  toolInput: Record<string, unknown>
  permissionSuggestions?: unknown[]
  cwd?: string
  ts: number
  exclusive: boolean
}

export type ControlRequest =
  | {op:'read'}
  | {op:'screen-context'; generation:string; percent:number; sampledAt:number}
  | {op:'catalog'; field:ControlField; model?:string}
  | {op:'btw'; query:string}
  | {op:'interrupt'}
  | {op:'approval-read'}
  | {op:'approval-respond'; requestId:string; action:ApprovalAction; reason?:string}
  | {op:'select'; field:ControlField; label:string; scope:string; choices?:string[]; modelTypes?:ModelTypes}
  | {op:'cycle'; expectedMode:string; confirmed:true}
  | {op:'set-mode'; targetMode:string; expectedMode?:string; confirmedHighRisk?:boolean}
  | {op:'open'; field:ControlField}
  | {op:'cancel'|'apply'; field:ControlField; revision:string; index?:number}
  | {op:'detach-peers'; force?:boolean}
export type ModelTypes = (string|null)[]
export interface NativeMenu {choices:string[]; modelTypes?:ModelTypes; selected:number; checked:number|null; revision:string}
export interface ControlReply { catalogExpires?:Partial<Record<ControlField,number>>; catalogs?:Partial<Record<ControlField,string[]>>; choices?:string[]; modelTypes?:ModelTypes; lkgChoices?:string[]; lkgModelTypes?:ModelTypes; lkgCatalogs?:Partial<Record<ControlField,string[]>>; lkgCatalogExpires?:Partial<Record<ControlField,number>>; catalogSource?:'exact'|'lkg'; scope?:string; model?:string; view?:ControlView; menu?:NativeMenu; receipt?:string; mode?:string; availableModes?:string[]; landedOnHighRisk?:boolean; approvals?:RemoteApprovalItem[]; exclusive?:boolean; reason?:string }
declare global {
  interface Window {
    ttmuxSessionControls?: (target:ControlTarget, request:ControlRequest)=>Promise<ControlReply>
  }
}
export function modelTitle(value:string) {
  const match=/^claude-(sonnet|opus|haiku|fable)-(\d+)-(\d+)((?:-|\[).*)?$/i.exec(value)
  if(!match) return /^(?:opus|sonnet|haiku|fable)\b/i.test(value)?'Claude '+value:value
  return 'Claude '+match[1][0].toUpperCase()+match[1].slice(1).toLowerCase()+' '+match[2]+'.'+match[3]+(match[4]||'')
}

export function composerModelTitle(value:string) {
  const display=/^Claude ((?:(?:Sonnet|Opus|Haiku|Fable)(?: \d+(?:\.\d+)*)?|\d+(?:\.\d+)* (?:Sonnet|Opus|Haiku|Fable))(?:\s*(?:\[1m\]|\(1m context\)))?)$/i.exec(value)
  if (display) return display[1]
  const id=value.replace(/^(?:(?:us|eu|apac|global|jp|au|ca)\.)?anthropic\.|^(?:openrouter\/)?anthropic\/|^(?:projects\/[\w.-]+\/locations\/[\w.-]+\/)?publishers\/anthropic\/models\//i,'')
  const current=/^claude-(?<family>sonnet|opus|haiku|fable)-(?<major>\d{1,2})(?:[-.](?<minor>\d{1,2}))?(?<suffix>(?:[-@]\d{8})?(?:-v\d+(?::\d+)?)?(?:\[1m\])?)$/i
  const legacy=/^claude-(?<major>\d{1,2})(?:[-.](?<minor>\d{1,2}))?-(?<family>sonnet|opus|haiku|fable)(?<suffix>(?:[-@]\d{8})?(?:-v\d+(?::\d+)?)?(?:\[1m\])?)$/i
  const parts=(current.exec(id) || legacy.exec(id))?.groups
  if (!parts) return value
  const {family,major,minor,suffix}=parts
  return family[0].toUpperCase()+family.slice(1).toLowerCase()+' '+major+(minor?'.'+minor:'')+suffix
}

export function modelName(value:string) {
  return value.trim().toLowerCase().replace(/^claude[ -]/,'').replace(/[. -]+/g,' ')
}

export function modelOptionIndex(choices:string[],types:ModelTypes|undefined,current:string|undefined) {
  if (!current) return -1
  const name=modelName(current)
  const alias=choices.findIndex(label=>modelName(label)===name)
  if (alias>=0 || !types) return alias
  const matches=types.map(type=>!!type && modelName(type)===name)
  const index=matches.indexOf(true)
  return index===matches.lastIndexOf(true)?index:-1
}

export function composerModel(view:ControlView|undefined, relay:ControlUsage|undefined, now:number) {
  if (view?.model) return view.model
  const ts=relay?.statusSampledAt===undefined?relay?.sampledAt:relay.statusSampledAt
  if (view?.modelSince && ts && ts>=view.modelSince && ts<=now+5000 && now-ts<60000) return relay?.model
}

export function composerEffort(view:ControlView|undefined, model:string|undefined,
  relay:ControlUsage|undefined, footer:{model?:string;effort?:string;at:number}|undefined, now:number, effortSince=0, nativeSelection?:{effort:string;at:number}) {
  if (!view?.generation) return
  const since=Math.max(view.modelSince??0,effortSince)
  const matchesModel=(name:string|undefined)=>!!name && !!model && modelName(name)===modelName(model)
  const selected=nativeSelection && nativeSelection.at>=since && nativeSelection.at<=now+5000 &&
    Object.hasOwn(effortLabels,nativeSelection.effort)?nativeSelection:undefined
  let latest=selected?.at??0
  let effort=selected?.effort
  const observe=(value:string|undefined,at:number)=>{
    if (at<since || at<latest || at>now+5000) return
    const level=value && Object.hasOwn(effortLabels,value)?value:undefined
    // 缺字段的状态样本不能撤销原生读数，同毫秒也优先使用原生读数。
    if(selected && (at===selected.at || !level))return
    latest=at
    effort=level
  }
  if(!view.modelSince)return effort
  // 样本时间属于强度和模型，不能用上下文用量的时间代替。
  for(const sample of [view.usage,relay])
    if (sample && matchesModel(sample.model)) observe(sample.effort,sample.statusSampledAt===undefined?sample.sampledAt??0:sample.statusSampledAt??0)
  if (view.effort && matchesModel(view.model)) observe(view.effort,view.effortSampledAt??0)
  if (footer?.effort && (footer.model?matchesModel(footer.model):matchesModel(view.model)))
    observe(footer.effort,footer.at)
  return effort
}

export function composerEffortDisplay(effort:string|undefined, view:ControlView|undefined, model:string|undefined) {
  if (effort && Object.hasOwn(effortLabels,effort)) return {label:effortLabels[effort],title:'当前会话实测'}
  const config=view?.effortConfig
  if (view?.generation && config && model && typeof config.model==='string' && modelName(config.model)===modelName(model) &&
      Object.hasOwn(effortConfigSources,config.source) && (config.level==='auto' || Object.hasOwn(effortLabels,config.level)))
    return {label:config.level==='auto'?'默认':effortLabels[config.level],title:effortConfigSources[config.source]+'，待会话确认'}
  return {label:'待确认',title:'尚未取得当前会话的推理强度'}
}

export function composerContext(view:ControlView|undefined, relay:ControlUsage|undefined, now:number) {
  if (!view) return
  const since=view.modelSince??0
  const samples=[view.usage,relay].filter((s):s is ControlUsage & {sampledAt:number}=>
    !!s?.sampledAt && s.sampledAt>=since && s.sampledAt<=now+5000)
  samples.sort((a,b)=>b.sampledAt-a.sampledAt)
  const sample=samples[0]
  const reading=view.nativeContext
  if (reading && reading.sampledAt>=since && (!sample || sample.sampledAt<=reading.sampledAt)) {
    if (!sample || reading.percent===null || sample.percent!==reading.percent || now-sample.sampledAt>=60000)
      return {percent:reading.percent,tokens:null,capacity:null,sampledAt:reading.sampledAt,screen:reading.source==='screen'}
  }
  const detail=sample ?? (view.usage?.sampledAt===null?view.usage:undefined)
  if (detail) return {...detail,screen:false}
}

export const modeLabels:Record<string,string> = {
  default:'手动审批', manual:'手动审批', auto:'自动', acceptEdits:'自动接受编辑',
  plan:'计划', bypassPermissions:'完全访问', dontAsk:'拒绝需询问的操作',
}
export const selectablePermissionModes = ['manual', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const
export function normalizePermissionMode(value:string|undefined):string|undefined {
  if (!value) return
  return value === 'default' ? 'manual' : value
}
export function samePermissionMode(a:string|undefined, b:string|undefined):boolean {
  return !!a && !!b && normalizePermissionMode(a) === normalizePermissionMode(b)
}
export function knownPermissionMode(value:unknown):value is string {
  return typeof value==='string' && Object.hasOwn(modeLabels,value)
}
export interface ObservedPermissionMode { mode:string; at:number }
export function latestPermissionMode(now:number,...values:(ObservedPermissionMode|undefined)[]) {
  let latest:ObservedPermissionMode|undefined
  for(const value of values)
    if(value && knownPermissionMode(value.mode) && value.at>0 && value.at<=now+5000 && (!latest || value.at>=latest.at))latest=value
  return latest
}
export const effortLabels:Record<string,string> = {low:'低',medium:'中',high:'高',xhigh:'极高',max:'最高'}
export function controlUsage(model:string|undefined, effort:string|undefined, ts:number|undefined,
  ctx?:{used_pct:number|null;size:number|null;input:number|null;cache_read:number|null;cache_create:number|null},
  statusTs?:number|null):ControlUsage {
  const parts = [ctx?.input,ctx?.cache_read,ctx?.cache_create]
  return {model:model || '', effort:effort && Object.hasOwn(effortLabels,effort)?effort:'',
    percent:ctx?.used_pct ?? null, capacity:ctx?.size || null,
    tokens:parts.every((n):n is number=>n!=null && Number.isSafeInteger(n))?parts.reduce((a,b)=>a+b,0):null,
    sampledAt:ts && Number.isFinite(ts)?ts*1000:null,
    ...(statusTs!==undefined && statusTs!==ts?{statusSampledAt:statusTs && Number.isFinite(statusTs)?statusTs*1000:null}:{})}
}
