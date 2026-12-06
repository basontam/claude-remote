import {formatQuotaPercent,quotaPeriods,quotaWindowDetails,selectRemoteQuotaWindow,type RemoteQuotaReading} from '../../shared/remoteQuota'

export const remoteQuotaHint='可手动刷新服务器快照'

export function remoteQuotaDisplay(reading:RemoteQuotaReading|undefined,period:typeof quotaPeriods[number][0],now:number,connected=true,metric:'used'|'remaining'='used') {
  if(!connected || reading?.status==='unavailable')return {text:'未连接',details:reading?.reason??''}
  const quota=selectRemoteQuotaWindow(reading,period,now)
  if(quota?.state==='current')return {used:quota.used,remaining:quota.remaining,text:formatQuotaPercent(quota[metric]),details:quotaWindowDetails(quota,now)}
  if(quota?.state==='historical')return {text:'上次 '+formatQuotaPercent(quota[metric]),
    details:[quotaWindowDetails(quota,now),quota.historicalOnly && '上次核实的读数',remoteQuotaHint].filter(Boolean).join(' · ')}
  return {text:'等待回传',details:remoteQuotaHint}
}
