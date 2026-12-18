import { app, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { SessionCatalog, catalogKey, lkgCatalogKey, validChoices, validModelTypes } from './sessionCatalog'
import { canUsePersistentControlWorker, runPersistentControl } from './sessionControlWorker'
import { deflateSync } from 'node:zlib'
import { promisify } from 'node:util'
import helper from '../../resources/remote/session-controls.py?raw'
import { loadConfig } from './config'
import { quote, sshArgs, sshExecutable, type RemoteAttach } from './remoteAttach'
import { isValidConnectionToken } from './sessionProtocol'
import { parseRelayPayload } from './usageRelay'
import { controlUsage, knownPermissionMode, latestSessionContext, quotaSample, type ApprovalAction, type ControlField, type ControlQuota, type ControlReply, type ControlRequest, type ControlTarget, type ControlView, type RemoteApprovalItem, type VerifiedSessionContext } from '../shared/sessionControls'

const contextListeners=new Set<(reading:VerifiedSessionContext)=>void>()
const idleListeners=new Set<(client:RemoteAttach,observedAt:number)=>void>()
const nativeSendNow=new WeakMap<RemoteAttach,{token:string;identity:string;sid:string;generation:string;expires:number}>()
const activeControls=new WeakSet<RemoteAttach>()
const priorTokensCache = new Map<string, string[]>()
let priorTokensLoaded = false

function priorTokensPath(): string | undefined {
  try {
    const dir = app?.getPath?.('userData')
    return dir ? join(dir, 'prior-tokens-v1.json') : undefined
  } catch {
    return undefined
  }
}

function loadPriorTokensStore(): void {
  if (priorTokensLoaded) return
  priorTokensLoaded = true
  const file = priorTokensPath()
  if (!file || !existsSync(file)) return
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (Array.isArray(v)) {
          const valid = v.filter((t): t is string => typeof t === 'string' && t.length >= 16).slice(0, 12)
          if (valid.length) priorTokensCache.set(k, valid)
        }
      }
    }
  } catch { /* ignore malformed cache */ }
}

function savePriorTokensStore(): void {
  const file = priorTokensPath()
  if (!file) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    const obj: Record<string, string[]> = {}
    for (const [k, v] of priorTokensCache) {
      if (v.length) obj[k] = v.slice(0, 12)
    }
    writeFileSync(file, JSON.stringify(obj), 'utf8')
  } catch { /* best-effort */ }
}

export function rememberAndGetPriorTokens(host: string, sid: string, currentToken: string): string[] {
  if (!host || !sid || !currentToken) return []
  loadPriorTokensStore()
  const key = `${host}|${sid.toLowerCase()}`
  const existing = priorTokensCache.get(key) ?? []
  const priors = existing.filter(t => t !== currentToken)
  if (existing[0] !== currentToken) {
    const next = [currentToken, ...priors].slice(0, 12)
    priorTokensCache.set(key, next)
    while (priorTokensCache.size > 120) {
      const oldest = priorTokensCache.keys().next().value
      if (oldest) priorTokensCache.delete(oldest)
      else break
    }
    savePriorTokensStore()
  }
  return priors
}
export function onVerifiedSessionContext(listener:(reading:VerifiedSessionContext)=>void) {
  contextListeners.add(listener)
  return ()=>{contextListeners.delete(listener)}
}
export function onControlIdleObserved(listener:(client:RemoteAttach,observedAt:number)=>void) {
  idleListeners.add(listener)
  return ()=>{idleListeners.delete(listener)}
}

const compressedHelper=deflateSync(helper).toString('base64')
// 第一行是控制器，余下是请求。SSH 命令保持短小，避免触及 Windows 的 32 KiB 进程命令行限制。
const bootstrap="import sys,base64,zlib;exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())))"
function runControlOneShot(client:RemoteAttach,payload:string) {
  const call=promisify(execFile)(sshExecutable,[...sshArgs(client.target.host,false),'python3 -I -B -c '+quote(bootstrap)+' -'],
    {timeout:10000,windowsHide:true,maxBuffer:65536,signal:client.lifetime.signal})
  call.child.stdin?.on('error',()=>{})
  call.child.stdin?.end(compressedHelper+'\n'+payload)
  return call
}

function runControl(client:RemoteAttach,args:Record<string,unknown>) {
  // 含 send-now 在内的所有控制请求优先复用单向出向常驻 SSH Worker，消除每次插队的二次 SSH 握手。
  if (canUsePersistentControlWorker()) {
    return runPersistentControl(client, args)
  }
  return runControlOneShot(client, JSON.stringify(args))
}

export async function submitNativeSendNow(client:RemoteAttach,target:ControlTarget,text:string,report?:(reason:string,stage?:string)=>void,queueOnly=false):Promise<'written'|'unavailable'|'uncertain'> {
  const unavailable=(reason:string)=>{report?.(reason);return 'unavailable' as const}
  if(typeof text!=='string' || !text.trim())return unavailable('没有可立即送出的正文。')
  if(/^[!/]/.test(text.trimStart()))return unavailable('斜杠命令或 Shell 输入请使用普通排队。')
  if(text!==text.trim() || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(text))
    return unavailable('立即送出无法核对首尾空白或控制字符，请使用普通排队。')
  if(activeControls.has(client))return unavailable('远端正在处理其他终端操作。')
  const proof=nativeSendNow.get(client)
  if(!proof || proof.token!==target.token || proof.identity!==target.identity || proof.sid!==target.sid ||
    Date.now()>=proof.expires)return unavailable('独占连接或立即送出回执已失效，请重新核对或使用普通排队。')
  nativeSendNow.delete(client)
  let entered=false
  let stage='transport'
  const result=await client.runNativeMessage(target,async()=>{
    entered=true
    let requestObj:Record<string,unknown>
    let payload:string
    try{
      const priors = rememberAndGetPriorTokens(client.target.host, target.sid, target.token)
      requestObj={op:'send-now',text,...(queueOnly?{queueOnly:true}:{}),sid:target.sid,identity:target.identity,token:target.token,
        ...(priors.length ? { priorTokens: priors } : {}),
        session:client.connectedSession,generation:proof.generation,
        config:loadConfig().claudeConfigDirs?.[client.target.host] || '/opt/claude-code/home/.claude'}
      payload=JSON.stringify(requestObj)
    }catch{return unavailable('无法读取远端会话配置。')}
    // 与远端控制器的标准输入帧上限一致，包含 JSON 转义及会话元数据。
    if(Buffer.byteLength(payload)>128*1024)return unavailable('消息超过立即送出的传输上限，请使用普通排队。')
    try{
      const rawOut = canUsePersistentControlWorker()
        ? (await runPersistentControl(client, requestObj)).stdout
        : (await runControlOneShot(client, payload)).stdout
      const response=JSON.parse(rawOut)
      if(['paste','screen','interaction','echo','recheck','submit'].includes(response.stage))stage=response.stage
      if(response.submission==='written' || response.submission==='uncertain')return response.submission
      return typeof response.reason==='string'?unavailable(response.reason.slice(0,160)):'uncertain'
    }catch{return 'uncertain'}
  })
  if(!entered)return unavailable('终端连接已变化，或已有发送正在进行。')
  if(result==='uncertain')report?.('正文可能已经贴入或提交，请先在终端模式中核对，避免重复发送。',stage)
  return result
}

const sessionCatalogs=new Map<string,Promise<SessionCatalog>>()
export function getSessionCatalog():Promise<SessionCatalog> {
  const directory=app.getPath('userData')
  let catalog=sessionCatalogs.get(directory)
  if (!catalog) {
    catalog=Promise.resolve(new SessionCatalog(join(directory,'session-options-v1.json')))
    sessionCatalogs.set(directory,catalog)
  }
  return catalog
}

export async function forceDetachPeers(client: RemoteAttach): Promise<{ detached: number; reason?: string }> {
  const token = client.status.clientToken
  const identity = client.status.identity
  const sid = client.target.claudeSessionId
  const session = client.connectedSession
  if (client.status.phase !== 'connected' || !token || !identity || !sid || !session || !isValidConnectionToken(token)) {
    return { detached: 0, reason: '远端会话尚未就绪' }
  }
  try {
    const priors = rememberAndGetPriorTokens(client.target.host, sid, token)
    const args: Record<string, unknown> = {
      op: 'detach-peers',
      force: true,
      sid,
      identity,
      token,
      session,
      ...(priors.length ? { priorTokens: priors } : {}),
      config: loadConfig().claudeConfigDirs?.[client.target.host] || '/opt/claude-code/home/.claude',
    }
    const { stdout } = await runControl(client, args)
    const data = JSON.parse(stdout)
    if (typeof data?.reason === 'string') return { detached: 0, reason: data.reason }
    return { detached: typeof data?.detached === 'number' ? data.detached : 0 }
  } catch {
    return { detached: 0, reason: '断开其他客户端请求未完成' }
  }
}

export function setupSessionControlsIPC(
  clientFor:(id:number)=>RemoteAttach|undefined,
  check:(e:IpcMainInvokeEvent)=>void,
  onQuota?:(id:number,client:RemoteAttach,token:string,quota:ControlQuota|undefined,startedAt:number)=>void,
  onApprovals?:{
    sync:(target:ControlTarget,items:RemoteApprovalItem[],respond:(requestId:string,action:ApprovalAction,reason?:string)=>Promise<void>)=>void
    resolved:(target:ControlTarget,requestId:string)=>void
  },
) {
  // 应用就绪后提前读盘，IPC 与创建会话共用同一份内存目录。
  void app.whenReady?.().then(getSessionCatalog)
  const scopes=new WeakMap<RemoteAttach,{token:string;scope:string;model?:string}>()
  const confirmations=new WeakMap<RemoteAttach,{token:string;sid:string;identity:string;proof:{generation:string;model:string;at:number}}>()
  const running = activeControls
  const contexts=new WeakMap<RemoteAttach,VerifiedSessionContext>()
  const generations=new WeakMap<RemoteAttach,{token:string;generation:string;since:number}>()
  const menus = new WeakMap<RemoteAttach,{token:string;field:string;revision:string;priorReceipt?:string;choices?:string[];modelTypes?:(string|null)[];checkedModelType?:string|null;navIndices?:number[];totalNav?:number}>()
  const extendedKeysChecked = new WeakMap<RemoteAttach,{token:string;enabled:boolean}>()
  ipcMain.handle('remote:session-controls', async (e, target:ControlTarget, request:ControlRequest) => {
    check(e)
    const client = target && clientFor(target.id)
    const current = () => client && clientFor(target.id)===client && client.status.phase==='connected' &&
      client.status.clientToken===target.token && client.status.identity===target.identity &&
      client.target.claudeSessionId===target.sid && !!client.connectedSession
    if (!client || !current() || !isValidConnectionToken(target.token) ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(target.sid))
      return {reason:'远端会话连接已更换'}
    if(request.op==='screen-context'){
      const live=generations.get(client)
      if(!live || live.token!==target.token || request.generation!==live.generation ||
        !Number.isInteger(request.percent) || request.percent<0 || request.percent>100 ||
        !Number.isFinite(request.sampledAt) || request.sampledAt<live.since || request.sampledAt>Date.now()+1000)return {}
      const reading=latestSessionContext(target,client.target.host,{phase:'unknown',exclusive:false,generation:live.generation,
        modelSince:live.since,nativeContext:{source:'screen',percent:request.percent,sampledAt:request.sampledAt}},contexts.get(client))
      if(reading && contexts.get(client)!==reading){
        contexts.set(client,reading)
        for(const listener of contextListeners)listener(reading)
      }
      return {}
    }
    const store=await getSessionCatalog()
    const seen=scopes.get(client)
    const prior=seen?.token===target.token?seen:undefined
    const saved=confirmations.get(client)
    const confirmation=saved?.token===target.token && saved.sid===target.sid && saved.identity===target.identity?saved.proof:undefined
    const keyFor=(scope:string|undefined,field:ControlField,model?:string)=>catalogKey(client.target.host,scope,field,model)
    const lkgKeyFor=(field:ControlField,model?:string)=>lkgCatalogKey(client.target.host,field,model)
    const saveCatalogPair=(scope:string|undefined,field:ControlField,model:string|undefined,choices:unknown,modelTypes?:unknown)=>{
      const exactKey=keyFor(scope,field,model)
      if(exactKey) void store.save(exactKey,choices,modelTypes)
      const fallbackKey=lkgKeyFor(field,model)
      if(fallbackKey) void store.save(fallbackKey,choices,modelTypes)
    }
    const buildReadReply=async(raw:any, observedAt:number):Promise<ControlReply>=>{
      const sample = parseRelayPayload(JSON.stringify({...raw.sample,v:1,kind:'status',sid:target.sid}))
      if (sample && raw.sample?.sid!==target.sid) delete sample.effort
      const hook = raw.hook
      const view:ControlView = {...raw.view,exclusive:raw.exclusive===true,canControl:raw.exclusive===true || raw.view?.canControl===true}
      if (typeof raw.view?.attachedClients === 'number' && Number.isInteger(raw.view.attachedClients) && raw.view.attachedClients > 1) {
        view.attachedClients = raw.view.attachedClients
      } else {
        delete view.attachedClients
      }
      if (typeof raw.view?.peerIdleSeconds === 'number' && Number.isFinite(raw.view.peerIdleSeconds) && raw.view.peerIdleSeconds >= 0) {
        view.peerIdleSeconds = Math.floor(raw.view.peerIdleSeconds)
      } else {
        delete view.peerIdleSeconds
      }
      if (view.openMenuField !== 'model' && view.openMenuField !== 'effort') delete view.openMenuField
      const extState = extendedKeysChecked.get(client)
      if (raw.view?.extendedKeys === true) {
        extendedKeysChecked.set(client, { token: target.token, enabled: true })
        view.extendedKeys = true
      } else if (extState?.token === target.token && extState.enabled) {
        view.extendedKeys = true
      }
      const prevGeneration = generations.get(client)
      if(view.generation)generations.set(client,{token:target.token,generation:view.generation,since:view.modelSince??0})
      if (['prompt','pre_tool','post_tool','approval'].includes(hook?.kind)) {
        if (hook.kind === 'approval' || !(view.phase === 'menu' || (view.phase === 'idle' && view.nativeInput === 'idle'))) {
          view.phase=hook.kind==='approval'?'approval':'busy'
        }
      }
      if (view.nativeInput!==view.phase) delete view.nativeInput
      if (view.phase==='idle' && view.nativeInput==='idle' && current()) {
        for (const listener of idleListeners) listener(client, observedAt)
      }
      if (view.nativeInput!=='busy') delete view.sendNow
      else {
        view.sendNow=view.sendNow===true && view.exclusive && !!view.generation && !running.has(client) && !client.nativeMessagePending
        if(view.sendNow && view.generation && current())
          nativeSendNow.set(client,{token:target.token,identity:target.identity,sid:target.sid,generation:view.generation,expires:Date.now()+2500})
      }
      if (sample && (sample.model || sample.ctx || sample.effort))
        view.usage=controlUsage(sample.model,sample.effort,sample.ctx_ts??sample.sample_ts,sample.ctx,sample.sample_ts??null)
      const previous=contexts.get(client)
      const reading=latestSessionContext(target,client.target.host,view,previous)
      if (reading) {
        const observed=!!view.nativeContext
        view.nativeContext={source:reading.source,percent:reading.percent,sampledAt:reading.sampledAt}
        contexts.set(client,reading)
        if (observed) for (const listener of contextListeners) listener(reading)
      } else contexts.delete(client)
      const quotaFrom=Date.now()
      const startedAt=raw.quotaStartedAt
      if (typeof startedAt==='number' && startedAt>0 && startedAt<=quotaFrom+5000) {
        const candidate=raw.sample?.sid===target.sid?quotaSample(sample?.sample_ts,sample?.limits):undefined
        view.quotas=candidate && candidate.sampledAt>=startedAt && candidate.sampledAt<=quotaFrom+5000?candidate:undefined
        onQuota?.(target.id,client,target.token,view.quotas,startedAt)
      } else view.quotas=undefined
      delete view.modeSampledAt
      if (!knownPermissionMode(view.mode)) {
        delete view.mode
        view.canCycle=false
        const now=Date.now(), at=typeof hook?.ts==='number'?hook.ts*1000:0
        if(view.generation && hook?.sid===target.sid && knownPermissionMode(hook.mode) &&
          at>=Math.max(now-60000,view.modelSince??0) && at<=now+1000){
          view.mode=hook.mode
          view.modeSampledAt=at
        }
      }
      const scope=view.catalogScope
      if (!scope || !/^[a-f0-9]{64}$/.test(scope)) {
        scopes.delete(client)
        delete view.catalogScope
        return {view}
      }
      const preservedModel =
        view.phase === 'menu' && prior && prior.scope === scope &&
        prevGeneration?.token === target.token && prevGeneration.generation === view.generation
          ? prior.model
          : undefined
      const model = view.model ?? preservedModel
      if (model && !view.model) view.model = model
      const verified={token:target.token,scope,model}
      scopes.set(client,verified)
      const [models,efforts,lkgModels,lkgEfforts]=await Promise.all([
        store.get(keyFor(scope,'model')),
        store.get(keyFor(scope,'effort',model)),
        store.preview(lkgKeyFor('model')),
        store.preview(lkgKeyFor('effort',model)),
      ])
      const lkgCatalogs=(!models && lkgModels) || (!efforts && lkgEfforts)
        ? { ...( !models && lkgModels ? {model:lkgModels.choices} : {}), ...(!efforts && lkgEfforts ? {effort:lkgEfforts.choices} : {}) }
        : undefined
      const lkgCatalogExpires=lkgCatalogs
        ? { ...( !models && lkgModels ? {model:lkgModels.expiresAt} : {}), ...(!efforts && lkgEfforts ? {effort:lkgEfforts.expiresAt} : {}) }
        : undefined
      return current() && scopes.get(client)===verified?{view,catalogs:{model:models?.choices,effort:efforts?.choices},modelTypes:models?.modelTypes,
        catalogExpires:{model:models?.expiresAt,effort:efforts?.expiresAt},
        ...(lkgCatalogs?{lkgCatalogs,lkgCatalogExpires,lkgModelTypes:!models?lkgModels?.modelTypes:undefined}:{})}:{reason:'终端已断开或切换'}
    }
    if (request.op==='catalog') {
      if (!['model','effort'].includes(request.field)) return {reason:'未知会话选项'}
      const lookupModel=prior?.model || (typeof request.model==='string'?request.model:undefined)
      const [entry,lkg]=await Promise.all([
        store.get(keyFor(prior?.scope,request.field,prior?.model)),
        store.preview(lkgKeyFor(request.field,lookupModel)),
      ])
      return current() && scopes.get(client)===seen
        ? {choices:entry?.choices,modelTypes:entry?.modelTypes,scope:prior?.scope,model:prior?.model,
            catalogExpires:{[request.field]:entry?.expiresAt},
            catalogSource:entry?'exact':lkg?'lkg':undefined,
            ...(!entry && lkg ? {lkgChoices:lkg.choices,lkgModelTypes:lkg.modelTypes,lkgCatalogExpires:{[request.field]:lkg.expiresAt}} : {})}
        : {reason:'终端已断开或切换'}
    }
    let offered:string[]|undefined
    let modelTypes:(string|null)[]|undefined
    if (request.op==='select') {
      if (!['model','effort'].includes(request.field) || !prior || request.scope!==prior.scope)
        return {reason:'会话环境已变化，请刷新选项'}
      const entry=await store.get(keyFor(prior.scope,request.field,prior.model))
      offered=entry?.choices
      modelTypes=entry?.modelTypes
      if (!offered || !offered.includes(request.label) || !current() || scopes.get(client)!==seen) return {reason:'选项已过期，请刷新选项'}
      if ((request.choices && (!validChoices(request.choices) || JSON.stringify(request.choices)!==JSON.stringify(offered))) ||
          request.modelTypes && JSON.stringify(request.modelTypes)!==JSON.stringify(modelTypes))
        return {reason:'选项已更新，请重新选择',choices:offered,modelTypes,scope:prior.scope,model:prior.model}
    }
    const write = request.op!=='read' && request.op!=='approval-read'
    nativeSendNow.delete(client)
    if (request.op==='cycle' && (request.confirmed!==true || !['manual','auto','acceptEdits','plan','bypassPermissions'].includes(request.expectedMode)))
      return {reason:'请重新确认远端当前模式'}
    if (request.op==='set-mode') {
      if (!knownPermissionMode(request.targetMode)) return {reason:'未知的目标运行模式'}
      if (request.targetMode==='bypassPermissions' && request.confirmedHighRisk!==true)
        return {reason:'切换至完全访问模式需要先确认高风险提示'}
      if (request.expectedMode!==undefined && !knownPermissionMode(request.expectedMode))
        return {reason:'远端当前模式格式无效'}
    }
    if (request.op==='btw' && (typeof request.query!=='string' || !request.query.trim() || Buffer.byteLength(request.query)>16384 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(request.query)))
      return {reason:'请缩短问题或移除不可显示的控制字符后再发送'}
    if (request.op==='approval-respond') {
      if (typeof request.requestId!=='string' || !/^[a-f0-9]{32}$/.test(request.requestId))
        return {reason:'无效的审批请求标识'}
      if (!['allow','always_allow','deny','fallback'].includes(request.action))
        return {reason:'未知的审批动作'}
      if (request.reason!==undefined && (typeof request.reason!=='string' || request.reason.length>500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(request.reason)))
        return {reason:'审批说明过长或包含非法控制字符'}
    }
    if (write && request.op!=='cycle' && request.op!=='set-mode' && request.op!=='btw' && request.op!=='interrupt' && request.op!=='approval-respond' && request.op!=='detach-peers' && (!['open','apply','cancel','select'].includes(request.op) || !['model','effort'].includes(request.field)))
      return {reason:'未知会话操作'}
    if (write && (running.has(client) || client.nativeMessagePending)) return {reason:'远端还有待确认操作'}
    const menu = menus.get(client)
    if (request.op==='apply' || request.op==='cancel') {
      if (!menu || menu.token!==target.token || menu.field!==request.field || menu.revision!==request.revision)
        return {reason:'原生菜单已过期'}
    }
    if (write) { running.add(client); menus.delete(client) }
    try {
      const wantsSnapshot = request.op==='select' || request.op==='apply' || request.op==='cycle' || request.op==='set-mode' || request.op==='detach-peers'
      const wantsExtendedKeys = request.op==='read' && extendedKeysChecked.get(client)?.token!==target.token
      const priors = rememberAndGetPriorTokens(client.target.host, target.sid, target.token)
      const args = {op:request.op, ...(request.op==='btw'?{query:request.query.trim().replace(/\s+/gu,' ')}:{}), ...('field' in request?{field:request.field}:{}),
        ...(request.op==='select'?{scope:request.scope,model:prior?.model,label:request.label,choices:offered,modelTypes}:{}),
        ...(request.op==='cycle'?{expectedMode:request.expectedMode,confirmed:true}:{}),
        ...(request.op==='set-mode'?{targetMode:request.targetMode,expectedMode:request.expectedMode,confirmedHighRisk:request.confirmedHighRisk===true}:{}),
        ...(request.op==='approval-respond'?{requestId:request.requestId,action:request.action,...(request.reason?{reason:request.reason}:{})}:{}),
        ...(request.op==='apply'||request.op==='cancel'?{index:request.index,revision:request.revision,priorReceipt:menu?.priorReceipt,
          ...(request.op==='apply' && menu?.choices?.length?{totalChoices:menu.choices.length}:{}),
          ...(request.op==='apply' && request.field==='model' && typeof request.index==='number' && typeof menu?.navIndices?.[request.index]==='number'?{targetNav:menu.navIndices[request.index]}:{}),
          ...(request.op==='apply' && request.field==='model' && typeof menu?.totalNav==='number'?{totalNav:menu.totalNav}:{}),
          ...(request.op==='apply' && typeof request.index==='number' && menu?.choices?.[request.index]!==undefined?{expectedLabel:menu.choices[request.index]}:{}),
          ...(request.op==='apply' && request.field==='model' && typeof request.index==='number' && menu?.modelTypes && request.index<menu.modelTypes.length?{expectedModelType:menu.modelTypes[request.index]}:{}),
          ...(request.op==='apply' && request.field==='model' && typeof menu?.checkedModelType==='string'?{checkedModelType:menu.checkedModelType}:{}),
        }:{}),
        ...(request.op==='detach-peers' && request.force===true ? {force:true} : {}),
        ...(wantsSnapshot?{includeSnapshot:true}:{}),
        ...(wantsExtendedKeys?{enableExtendedKeys:true}:{}),
        ...(priors.length ? { priorTokens: priors } : {}),
        sid:target.sid, identity:target.identity, token:target.token, session:client.connectedSession, confirmation,
        config:loadConfig().claudeConfigDirs?.[client.target.host] || '/opt/claude-code/home/.claude'}
      const requestStartedAt = Date.now()
      const {stdout}=await runControl(client,args)
      if (!current()) return {reason:'终端已断开或切换'}
      const data = JSON.parse(stdout)
      if (wantsExtendedKeys && !data?.reason) {
        extendedKeysChecked.set(client, { token: target.token, enabled: data?.view?.extendedKeys === true })
      }
      if (request.op==='approval-read') {
        if (data.reason) return {reason:String(data.reason).slice(0,160)}
        const items:RemoteApprovalItem[] = Array.isArray(data.approvals) ? data.approvals : []
        onApprovals?.sync(target, items, async (requestId, action, reason) => {
          if (!current()) throw Error('终端已断开或切换')
          if (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId)) throw Error('无效的审批请求标识')
          if (!['allow', 'always_allow', 'deny', 'fallback'].includes(action)) throw Error('未知的审批动作')
          if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(reason))) {
            throw Error('审批说明过长或包含非法控制字符')
          }
          if (running.has(client) || client.nativeMessagePending) throw Error('远端还有待确认操作')
          running.add(client)
          try {
            const reply = JSON.parse((await runControl(client, {
              op: 'approval-respond',
              requestId,
              action,
              ...(reason ? { reason } : {}),
              sid: target.sid,
              identity: target.identity,
              token: target.token,
              session: client.connectedSession,
              config: loadConfig().claudeConfigDirs?.[client.target.host] || '/opt/claude-code/home/.claude',
            })).stdout)
            if (reply.reason) throw Error(String(reply.reason))
          } finally {
            running.delete(client)
          }
        })
        return {approvals:items, exclusive:data.exclusive===true}
      }
      if (request.op==='approval-respond') {
        if (data.reason) return {reason:String(data.reason).slice(0,160)}
        onApprovals?.resolved(target, request.requestId)
        return {receipt:data.receipt}
      }
      const availableModes = Array.isArray(data.availableModes) ? data.availableModes.filter(knownPermissionMode) : undefined
      if (request.op==='select' && validChoices(data.choices) && data.scope===request.scope) {
        saveCatalogPair(data.scope,request.field,data.model,data.choices,data.modelTypes)
        return {choices:data.choices,modelTypes:validModelTypes(data.modelTypes,data.choices)?data.modelTypes:undefined,
          scope:data.scope,model:data.model,reason:'远端选项已更新，请重新选择'}
      }
      if (data.reason) return {
        reason:String(data.reason).slice(0,160),
        ...(knownPermissionMode(data.mode)?{mode:data.mode}:{}),
        ...(availableModes?.length?{availableModes}:{}),
        ...(data.landedOnHighRisk===true?{landedOnHighRisk:true}:{}),
      }
      if ((request.op==='apply' || request.op==='select') && request.field==='model' && data.receipt && data.confirmation) {
        confirmations.set(client,{token:target.token,sid:target.sid,identity:target.identity,proof:data.confirmation})
        scopes.delete(client)
      }
      if (request.op==='read' && confirmations.get(client)!==saved) return {reason:'模型已切换，等待读取新状态'}
      if (request.op==='open' && data.menu) {
        const menuModel = data.model ?? (prior && prior.scope === data.scope ? prior.model : undefined)
        saveCatalogPair(data.scope,request.field,menuModel,data.menu.choices,data.menu.modelTypes)
        if (keyFor(data.scope,'model'))
          scopes.set(client,{token:target.token,scope:data.scope,model:menuModel})
        else scopes.delete(client)
        const checkedIdx = typeof data.menu.checked === 'number' ? data.menu.checked : null
        const checkedModelType = request.field === 'model' && checkedIdx != null && Array.isArray(data.menu.modelTypes)
          ? data.menu.modelTypes[checkedIdx] ?? null
          : null
        const navIndices = request.field === 'model' && Array.isArray(data.navIndices) &&
          data.navIndices.length === data.menu.choices?.length &&
          data.navIndices.every((n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 24)
          ? data.navIndices as number[]
          : undefined
        const totalNav = request.field === 'model' && Number.isInteger(data.totalNav) && data.totalNav > 0 && data.totalNav <= 24
          ? data.totalNav as number
          : undefined
        menus.set(client,{token:target.token,field:request.field,revision:data.menu.revision,priorReceipt:data.priorReceipt,
          choices:Array.isArray(data.menu.choices)?data.menu.choices:undefined,
          modelTypes:Array.isArray(data.menu.modelTypes)?data.menu.modelTypes:undefined,
          checkedModelType,navIndices,totalNav})
        return {menu:data.menu,scope:data.scope,model:menuModel}
      }
      if (request.op!=='read') {
        const inline = data.snapshot && typeof data.snapshot==='object' && data.snapshot.view ? await buildReadReply(data.snapshot, requestStartedAt) : undefined
        const snapshotFields = inline && !inline.reason ? inline : {}
        return {...snapshotFields, receipt:data.receipt, mode:knownPermissionMode(data.mode)?data.mode:snapshotFields.view?.mode,
          scope:data.scope ?? snapshotFields.view?.catalogScope, model:data.model ?? snapshotFields.view?.model,
          ...(availableModes?.length?{availableModes}:{})}
      }
      return await buildReadReply(data, requestStartedAt)
    } catch {
      return {reason:'未收到当前连接的远端响应，请在终端模式中核对'}
    } finally {
      if (write) running.delete(client)
    }
  })
}
