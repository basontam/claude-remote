import React,{useState} from 'react'
import type {ActivityTarget,TokenActivity} from '../../shared/tokenActivity'
import './TokenActivityPanel.css'

const dayMs=86400000
const modes=['每天','每周','累计总量'] as const
const fields=[['input','输入'],['output','输出'],['cacheRead','缓存读取'],['cacheWrite','缓存写入']] as const
const format=(n:number)=>n.toLocaleString('zh-CN')
const iso=(n:number)=>new Date(n).toISOString().slice(0,10)
let lastActivity:{key:string;data:TokenActivity}|undefined

export default function TokenActivityPanel({host,sid}:ActivityTarget){
  const [mode,setMode]=useState<typeof modes[number]>('每天')
  const key=JSON.stringify([host,sid])
  const [result,setResult]=useState<{key:string;data?:TokenActivity;error?:string;loading?:boolean}>(()=>lastActivity?.key===key?lastActivity:{key})
  const {data,error,loading}=result.key===key?result:{}
  async function readActivity(){
    if(!host || loading)return
    setResult({key,data,loading:true})
    try{
      const stats=await window.ttmux.tokenActivity({host,sid})
      lastActivity={key,data:stats}
      setResult(lastActivity)
    }catch(e){
      setResult({key,data,error:String(e instanceof Error?e.message:e).replace(/^.*?Error: /,'')})
    }
  }
  const session=data?.session
  return <section className="token-activity">
    <header><h3>Token 活动</h3><div className="activity-modes" aria-label="统计周期">
      {modes.map(label=><button key={label} aria-pressed={mode===label} onClick={()=>setMode(label)}>{label}</button>)}
    </div></header>
    {data && <ActivityChart data={data} mode={mode}/>}
    <div className="activity-summary"><span role="status">{!host?'选择 SSH 主机后可查看活动':
      error || (loading?'正在读取远端用量记录…':data?host+' · 远端会话日志'+(data.partial?' · 读取不完整':''):'按需读取远端会话日志')}</span>
      {host&&<button disabled={loading} onClick={()=>void readActivity()}>{data?'刷新统计':'读取统计'}</button>}</div>
    <header><h3>当前会话用量</h3>{session&&<strong>{format(fields.reduce((n,[key])=>n+session[key],0))} Token</strong>}</header>
    {session?<><dl className="token-breakdown">{fields.map(([key,label])=><div key={key}><dt>{label}</dt><dd>{format(session[key])}</dd></div>)}</dl>
      <p>已统计 {format(session.requests)} 次模型请求，包含此会话的子智能体。</p></>:
      <p>{!sid?'选择远端 Claude 会话后可查看消耗。':loading?'正在统计…':error?'会话用量暂不可用。':data?'尚无可核验的用量记录。':'读取统计后显示此会话的用量。'}</p>}
  </section>
}

function ActivityChart({data,mode}:{data:TokenActivity;mode:typeof modes[number]}){
  const end=Date.parse(data.through+'T00:00:00Z')
  const start=end-364*dayMs
  const first=start-new Date(start).getUTCDay()*dayMs
  const weeks=Math.floor((end-first)/(7*dayMs))+1
  const days=Array.from({length:weeks*7},(_,i)=>{
    const t=first+i*dayMs, date=iso(t)
    const value=data.days[date]
    return {date,inYear:t>=start && t<=end,value:Number.isFinite(value) && value>=0?value:null}
  })
  const rows=Array.from({length:weeks},(_,w)=>{
    const slice=days.slice(w*7,w*7+7).filter(d=>d.inYear)
    const known=slice.flatMap(d=>d.value==null?[]:[d.value])
    return {first:slice[0].date,last:slice[slice.length-1].date,days:slice.length,known:known.length,total:known.reduce((n,v)=>n+v,0)}
  })
  let sum=0
  const values=rows.map(row=>row.known?(mode==='累计总量'?(sum+=row.total):row.total):null)
  const max=Math.max(1,...values.map(value=>value??0))
  const active=days.flatMap(d=>d.inYear && d.value!=null && d.value>0?[d.value]:[]).sort((a,b)=>a-b)
  const level=(n:number)=>n===0?0:1+[.25,.5,.75].filter(q=>n>active[Math.floor((active.length-1)*q)]).length
  const columns=Array.from({length:weeks},(_,w)=>{
    const firstDay=days.slice(w*7,w*7+7).find(d=>d.inYear&&d.date.endsWith('-01'))
    return firstDay?Number(firstDay.date.slice(5,7))+'月':''
  })
  const total=rows.reduce((n,row)=>n+row.total,0)
  const knownDays=rows.reduce((n,row)=>n+row.known,0)
  return <div className="activity-plot" style={{'--weeks':weeks} as React.CSSProperties}>
    <div className={mode==='每天'?'activity-calendar':'activity-bars'} role="img"
      aria-label={mode+' Token 活动 · '+(knownDays?'已读日志 '+format(total)+' Token · '+knownDays+' 天有记录':'未取得逐日记录')}>
      {mode==='每天'?days.map(d=><i key={d.date} data-empty={!d.inYear} data-unknown={d.inYear && d.value==null}
        data-level={d.inYear && d.value!=null?level(d.value):undefined}
        title={d.inYear?d.date+' · '+(d.value==null?'未取得记录':'已读 '+format(d.value)+' Token'):undefined}/>):
        values.map((value,i)=>{
          const row=rows[i]
          const coverage=row.known+' / '+row.days+' 天有记录'
          const description=value==null?'未取得记录':(mode==='累计总量'?'截至本周累计 ':'本周已读 ')+format(value)+' Token'
          return <div key={i} data-unknown={value==null} data-partial={row.known<row.days}
            title={row.first+' 至 '+row.last+' · '+coverage+' · '+description}>
            {value!=null && <i style={{height:(value?Math.max(2,100*value/max):0)+'%'}}/>}
          </div>
        })}
    </div>
    <div className="activity-months" aria-hidden="true">{columns.map((v,i)=><span key={i}>{v}</span>)}</div>
    <p className="activity-coverage">{iso(start)} 至 {data.through} · {knownDays} / 365 天有记录{knownDays<365?' · 空白日期未取得记录':''}</p>
  </div>
}
