import type {RemoteAttach} from './remoteAttach'
import {quotaIsCurrent,quotaPeriods,type RemoteQuotaReading,type RemoteQuotaWindow} from '../shared/remoteQuota'
import type {ControlQuota} from '../shared/sessionControls'
import type {PublishedQuotas} from './publishedQuotas'

type QuotaClient = Pick<RemoteAttach,'target'|'status'>
const snapshots = new WeakMap<QuotaClient,{reading:RemoteQuotaReading;startedAt:number}>()
const routes = new Map<number,Map<string,{host:string;notify:()=>void}>>()

export function emptyRemoteQuota(host:string,reason:string):RemoteQuotaReading {
  return {status:'unavailable',host,fiveHour:null,sevenDay:null,reason}
}

export function forgetRemoteQuotaRoute(sender:number){routes.delete(sender)}

export function publishedQuotaChanged(host:string){
  for(const group of routes.values())for(const route of group.values())if(route.host===host)route.notify()
}

function bindReading(sender:number,base:()=>RemoteQuotaReading,send:(reading:RemoteQuotaReading)=>void,published?:PublishedQuotas){
  const read=()=>{const value=base();return published?.merge(value)??value}
  const reading=read(),scope=reading.scope!
  const group=routes.get(sender)??new Map()
  group.delete(scope)
  group.set(scope,{host:reading.host,notify:()=>send(read())})
  if(group.size>4)group.delete(group.keys().next().value)
  routes.set(sender,group)
  return reading
}

export function readHostQuota(host:string,sender:number,send:(reading:RemoteQuotaReading)=>void,published:PublishedQuotas){
  const scope=JSON.stringify([host,'lifecycle'])
  return bindReading(sender,()=>({host,scope,status:'pending',revision:0,fiveHour:null,sevenDay:null,reason:null}),send,published)
}

function entry(id:number,client:QuotaClient,token:string){
  const {host,claudeSessionId:sid}=client.target
  const scope=JSON.stringify([host,id,token,sid])
  const known=snapshots.get(client)
  if(known?.reading.scope===scope)return known
  const next:{reading:RemoteQuotaReading;startedAt:number}={reading:{status:'pending',host,scope,revision:0,
    fiveHour:null,sevenDay:null,reason:null},startedAt:0}
  snapshots.set(client,next)
  return next
}

export function readRemoteQuota(id:number,client:QuotaClient,token:string,sender:number,send:(reading:RemoteQuotaReading)=>void,published?:PublishedQuotas) {
  const state=entry(id,client,token)
  return bindReading(sender,()=>state.reading,send,published)
}

export function recordRemoteQuota(id:number,client:QuotaClient,token:string,sample:ControlQuota|undefined,
  source:RemoteQuotaWindow['source'],startedAt=0) {
  if(!client.target.claudeSessionId || client.status.clientToken!==token ||
      (client.status.phase!=='connecting' && client.status.phase!=='connected'))return
  const stored=entry(id,client,token)
  const previous=stored.reading
  const next={...previous}
  if(Number.isFinite(startedAt) && startedAt>stored.startedAt && startedAt<=Date.now()+5000)stored.startedAt=startedAt
  for(const [period] of quotaPeriods){
    const old=previous[period]
    const valid=old && old.sampledAt>=stored.startedAt?old:null
    const window=sample?.[period]
    const at=sample?.sampledAt??0
    let accept=false
    if(window && at>0 && at>=stored.startedAt && at<=Date.now()+5000){
      if(!valid){
        accept=true
      }else if(source==='终端状态行'){
        const sameRounded=Math.round(100-valid.remainingPercent)===Math.round(window.usedPct)
        if(valid.source==='终端状态行'){
          accept=at>valid.sampledAt && (!sameRounded || at-valid.sampledAt>=60000)
        }else if(!quotaIsCurrent(valid.sampledAt,valid.resetsAt,at)){
          accept=at>valid.sampledAt
        }else{
          accept=at>valid.sampledAt && !sameRounded && at-valid.sampledAt>=15000
        }
      }else if(valid.source==='终端状态行'){
        // 允许带精确重置时间的中继/会话缓存覆盖终端状态行（兼容远端与本机轻微时钟偏移）。
        accept=at>=valid.sampledAt-60000
      }else{
        accept=at>valid.sampledAt || (at===valid.sampledAt && source==='中继' && valid.source!=='中继')
      }
    }
    if(accept && window){
      next[period]={remainingPercent:100-window.usedPct,sampledAt:at,resetsAt:window.resetsAt,source}
    }else next[period]=valid
  }
  if(next.fiveHour===previous.fiveHour && next.sevenDay===previous.sevenDay)return
  next.status=next.fiveHour || next.sevenDay?'fresh':'pending'
  next.revision=(previous.revision??0)+1
  stored.reading=next
  if(client.status.phase==='connected')for(const group of routes.values())group.get(next.scope!)?.notify()
}
