export interface RemoteQuotaTarget {
  host?: string | null
  paneId?: number | null
  connection?: string
  mode?: 'snapshot' | 'refresh' | 'manual'
}

export interface RemoteQuotaWindow {
  remainingPercent: number
  resetsAt: number | null
  sampledAt: number
  source: '中继' | '会话缓存' | '终端状态行' | '服务器快照'
  historicalOnly?: boolean
}

export interface RemoteQuotaScreenSample {
  paneId: number
  connection: string
  fiveHourPct?: number
  sevenDayPct?: number
  sampledAt: number
}

export interface RemoteQuotaReading {
  status: 'pending' | 'fresh' | 'unavailable'
  host: string
  scope?: string
  revision?: number
  fiveHour: RemoteQuotaWindow | null
  sevenDay: RemoteQuotaWindow | null
  reason: string | null
}

export interface RemoteQuotaAPI {
  read(target: RemoteQuotaTarget): Promise<RemoteQuotaReading>
  onUpdate?(callback:(reading:RemoteQuotaReading)=>void):()=>void
  reportScreen?(sample: RemoteQuotaScreenSample): Promise<void>
}

export const quotaPeriods = [['fiveHour', '5 小时'], ['sevenDay', '7 天']] as const
export const quotaMaxAge = 30 * 60 * 1000

export function quotaIsCurrent(sampledAt:number, resetsAt:number|null|undefined, now:number) {
  return sampledAt > 0 && sampledAt <= now + 5000 && now < sampledAt + quotaMaxAge &&
    (resetsAt == null || now < resetsAt * 1000)
}

export function selectRemoteQuotaWindow(reading:RemoteQuotaReading|undefined|null, period:typeof quotaPeriods[number][0], now:number) {
  const window=reading?.[period]
  if(window?.source!=='中继' && window?.source!=='会话缓存' && window?.source!=='终端状态行' && window?.source!=='服务器快照')return
  const state=window.historicalOnly?'historical':quotaIsCurrent(window.sampledAt,window.resetsAt,now)?'current':
    window.sampledAt<=now && window.resetsAt!=null && window.resetsAt*1000>now?'historical':'expired'
  return {...window,used:100-window.remainingPercent,remaining:window.remainingPercent,
    state} as const
}

export function remoteQuotaDeadline(reading:RemoteQuotaReading|undefined|null, now:number) {
  if (!reading) return Infinity
  return Math.min(...quotaPeriods.flatMap(([period])=>{
    const window=selectRemoteQuotaWindow(reading,period,now)
    if(window?.state==='current')return [Math.min(window.sampledAt+quotaMaxAge,(window.resetsAt??Infinity)*1000)]
    return window?.state==='historical' && !window.historicalOnly?[(window.resetsAt??Infinity)*1000]:[]
  }).filter((time):time is number=>typeof time==='number' && time>now))
}

export const formatQuotaPercent = (value:number) => value.toLocaleString('zh-CN',{maximumFractionDigits:2})+'%'

export function quotaWindowDetails(quota:NonNullable<ReturnType<typeof selectRemoteQuotaWindow>>) {
  const time = (value:number) => new Date(value).toLocaleString('zh-CN',{hour12:false})
  return [quota.source,quota.sampledAt>0 && '采样 '+time(quota.sampledAt),
    quota.resetsAt ? '重置 '+time(quota.resetsAt*1000) : '重置时间未返回'].filter(Boolean).join(' · ')
}

export type LocalQuotaProvider = 'codex' | 'antigravity'
export type LocalQuotaMode = 'snapshot' | 'refresh' | 'manual'
export interface LocalQuotaWindow { group:string; period:string; remaining:number; resetsAt:number|null }
export interface LocalQuotaReading { sampledAt:number|null; windows:LocalQuotaWindow[]; reason:string|null; cached?:boolean }

export function localQuotaText(windows:LocalQuotaWindow[], sampledAt?:number, now=Date.now()) {
  const groups=new Map<string,string[]>()
  for(const {group,period,remaining,resetsAt} of windows){
    const values=groups.get(group)??[]
    const expired=sampledAt!=null && !quotaIsCurrent(sampledAt,resetsAt,now)
    values.push(period+' '+(expired?'已过期':formatQuotaPercent(remaining)))
    groups.set(group,values)
  }
  return [...groups].map(([group,values])=>(group?group+' · ':'')+values.join(' / ')).join('\n')
}
