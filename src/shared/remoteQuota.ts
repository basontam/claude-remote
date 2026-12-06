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

function formatLocalTzTag(): string {
  const offsetMin = -new Date().getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  return `UTC${sign}${h}${m ? ':' + String(m).padStart(2, '0') : ''}`
}

export function formatLocalResetShort(resetsAt: number | null | undefined, now = Date.now()): string {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return ''
  const target = new Date(resetsAt * 1000)
  const cur = new Date(now)
  const hm = target.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const sameDay = target.getFullYear() === cur.getFullYear() && target.getMonth() === cur.getMonth() && target.getDate() === cur.getDate()
  if (sameDay) return `${hm} 重置`
  const tomorrow = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1)
  if (target.getFullYear() === tomorrow.getFullYear() && target.getMonth() === tomorrow.getMonth() && target.getDate() === tomorrow.getDate()) {
    return `明 ${hm}`
  }
  return `${target.getMonth() + 1}/${target.getDate()} ${hm}`
}

export function quotaWindowDetails(quota:NonNullable<ReturnType<typeof selectRemoteQuotaWindow>>, now = Date.now()) {
  const time = (value:number) => new Date(value).toLocaleString('zh-CN',{hour12:false})
  let resetPart = '重置时间未返回'
  if (quota.resetsAt) {
    const diffSec = Math.round(quota.resetsAt - now / 1000)
    let remain = ''
    if (diffSec > 0) {
      if (diffSec < 60) remain = '即将重置'
      else if (diffSec < 3600) remain = `剩余 ${Math.ceil(diffSec / 60)} 分钟`
      else if (diffSec < 86400) {
        const hrs = Math.floor(diffSec / 3600)
        const mins = Math.floor((diffSec % 3600) / 60)
        remain = mins > 0 ? `剩余 ${hrs} 小时 ${mins} 分` : `剩余 ${hrs} 小时`
      } else {
        const days = Math.floor(diffSec / 86400)
        const hrs = Math.floor((diffSec % 86400) / 3600)
        remain = hrs > 0 ? `剩余 ${days} 天 ${hrs} 小时` : `剩余 ${days} 天`
      }
    }
    const tz = formatLocalTzTag()
    resetPart = `重置 ${time(quota.resetsAt*1000)}（${tz}${remain ? '，' + remain : ''}）`
  }
  return [quota.source,quota.sampledAt>0 && '采样 '+time(quota.sampledAt),resetPart].filter(Boolean).join(' · ')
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
