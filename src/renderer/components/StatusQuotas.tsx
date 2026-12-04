import React from 'react'
import {quotaPeriods} from '../../shared/remoteQuota'
import {useQuotaView} from '../floatingBall/useRemoteQuota'
import {remoteQuotaDisplay} from '../utils/remoteQuotaDisplay'

export default function StatusQuotas({host,pty,connection,connected,showReload=false}:{host:string;pty:number|null;connection?:string;connected:boolean;showReload?:boolean}) {
  const enabled=connected && !!host.trim() && (pty===null || !!connection)
  const {reading,now,read}=useQuotaView(window.ttmux?.remoteQuota,host,pty,enabled,JSON.stringify([host,pty,connection]),connection)
  return <div className="status-quotas" role="group" aria-label="当前远端 Claude 已用额度">
    {quotaPeriods.map(([period,label])=>{
      const {used,text,details}=remoteQuotaDisplay(reading,period,now,connected)
      const name=label+'已用额度'
      return <div key={period} className="status-quota" data-period={period} title={[name,text,details].filter(Boolean).join(' · ')}>
        <span>{period==='sevenDay'?'周额度':label}</span>
        {used!=null?<><div className="status-meter" role="meter" aria-label={name} aria-valuemin={0} aria-valuemax={100}
          aria-valuenow={Math.round(used*100)/100} aria-valuetext={'已用 '+text} data-tone={used>90?'danger':used>70?'warning':'normal'}>
          <b style={{width:used+'%'}}/></div><span className="quota-value">{text}</span></>:
          <span className="quota-missing">{text}</span>}
      </div>
    })}
    {showReload && <button type="button" disabled={!enabled} onClick={()=>void read('manual')}>刷新服务器快照</button>}
  </div>
}
