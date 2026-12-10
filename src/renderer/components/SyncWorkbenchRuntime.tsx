import React,{useEffect,useRef,useState} from 'react'
import {duration,errorText} from './SyncWorkbenchData'
import {Sheet} from './SyncWorkbenchRecords'

type Report={at:number; stage:string; text:string}
type Job={id:string;status:string;stage?:string;started?:number;finished?:number;last?:number;events?:Report[];error?:string;result?:Version}
type Version={from_version:string;to_version:string;status:string;protected?:boolean;busy?:boolean;guardMessage?:string}
const stages=[
  {key:'preflight',title:'检查运行环境'},{key:'build',title:'构建与验证镜像'},
  {key:'backup',title:'准备回滚副本'},{key:'recreate',title:'重建容器'},{key:'verify',title:'验证新环境'}
]
const phaseKey=(stage?:string)=>({check:'preflight',prepare:'backup',rebuild:'recreate',replace:'recreate',switch:'recreate',validate:'verify'}[stage||''] || stage)
const stageName=(stage?:string)=>stages.find(s=>s.key===phaseKey(stage))?.title || (stage==='rollback'?'回滚':stage) || '等待阶段回报'

function StageProgress({job}:{job:Job}){
  const [now,setNow]=useState(Date.now)
  useEffect(()=>{
    if(job.status!=='running')return
    const timer=setInterval(()=>setNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[job.status])
  const events=job.events||[],current=phaseKey(job.stage),done=new Set<string>()
  events.slice(0,-1).forEach(e=>{const key=phaseKey(e.stage);if(key && key!==current)done.add(key)})
  if(job.status==='updated')stages.forEach(s=>done.add(s.key))
  const count=stages.filter(s=>done.has(s.key)).length
  const end=job.finished?job.finished*1000:now
  let since=job.stage==='preflight'?job.started:undefined
  events.forEach((e,i)=>{if(phaseKey(e.stage)===current && (!i || phaseKey(events[i-1].stage)!==current))since=e.at})
  const title=({running:stageName(job.stage),updated:'升级成功',failed:'升级失败',current:'已是最新版本'}[job.status] || job.status)
  const last=job.last || events.at(-1)?.at
  return <><div className="ssjob"><header><h3>{title}</h3><small>已完成 {count} / {stages.length} 个阶段</small></header>
    <div className="ssstages" role="progressbar" aria-label="远端升级阶段" aria-valuemin={0} aria-valuemax={stages.length} aria-valuenow={count}>
      {stages.map(s=><div key={s.key} className={done.has(s.key)?'done':current===s.key?'current':''}><i/>{s.title}</div>)}</div>
    <p>{job.error || events.at(-1)?.text || '等候远端阶段记录'}</p><div className="ssmetrics">
      <span>总用时 <b>{job.started?duration(end-job.started*1000):'—'}</b></span>
      <span>{job.finished?'末':'本'}阶段用时 <b>{since?duration(end-since*1000):'—'}</b></span>
      <span>最近远端回报 <b>{last?new Date(last*1000).toLocaleTimeString():'—'}</b></span></div>
    {job.status==='running' && last && now-last*1000>=8000 && <small>已 {duration(now-last*1000)} 未收到新输出</small>}
  </div><details><summary>运行日志</summary>{events.map((e,i)=><div key={i} className="sslog"><time>{new Date(e.at*1000).toLocaleTimeString()}</time><span>{stageName(e.stage)} · {e.text}</span></div>)}</details></>
}

export function Runtime({host,id,remember,visible,back,versionRequest}:{host:string;versionRequest?:{host:string};id?:string;remember:(id:string)=>void;visible:boolean;back:()=>void}){
  const [version,setVersion]=useState<Version|null>(null),[job,setJob]=useState<Job|null>(null)
  const [confirm,setConfirm]=useState(false),[pending,setPending]=useState(false),[checking,setChecking]=useState(false)
  const [issue,setIssue]=useState(''),[connection,setConnection]=useState(''),[checkedAt,setCheckedAt]=useState('')
  const [exported,setExported]=useState('')
  async function exportGuard(kind?:'guide'){
    setExported('')
    try {
      const path=await window.ttmux.workbench.exportGuard(kind)
      if(path)setExported('已导出到 '+path)
    }catch(e){setExported('导出失败 · '+errorText(e))}
  }
  const current=job?.id===id?job:null
  const ongoing=!!id && (!current || current.status==='running')
  useEffect(()=>{
    if(!host || !id || pending)return
    let active=true,timer:ReturnType<typeof setTimeout>
    async function poll(){
      try {
        const next:Job=await window.ttmux.workbench.request({host,op:'status',id})
        if(!active)return
        setJob(next);setConnection('')
        if(next.status!=='running')return
      }catch(e){if(!active)return;setConnection('升级结果待核实，正在重新连接原任务。'+errorText(e))}
      timer=setTimeout(poll,2500)
    }
    void poll()
    return ()=>{active=false;clearTimeout(timer)}
  },[host,id,pending])
  async function check(){
    setChecking(true);setIssue('')
    try {setVersion(await window.ttmux.workbench.request({host,op:'check'}));setCheckedAt(new Date().toLocaleTimeString())}
    catch(e){setVersion(null);setIssue(errorText(e))}
    finally{setChecking(false)}
  }
  const lastVersionRequest=useRef<typeof versionRequest>()
  useEffect(()=>{
    if(visible && versionRequest?.host===host && lastVersionRequest.current!==versionRequest){
      lastVersionRequest.current=versionRequest
      void check()
    }
  },[visible,versionRequest,host])
  async function start(){
    if(!version||pending||ongoing)return
    const task=crypto.randomUUID()
    setPending(true);setConfirm(false);setIssue('');setConnection('');setJob(null);remember(task)
    try{setJob(await window.ttmux.workbench.request({host,op:'start',id:task,version:version.to_version}))}
    catch(e){setIssue('启动回执未确认。'+errorText(e))}
    finally{setPending(false)}
  }
  if(!visible)return id?<button className="ssreturn" onClick={back}>远端升级 · {connection?'等待重连':!current?'核实进度':current.status==='running'?stageName(current.stage):current.status==='failed'?'失败':current.status==='updated'?'已完成':'已是最新版本'}　查看任务 ›</button>:null
  const versions=version || current?.result
  return <section className="sscard" data-settings-target="runtime"><header><h2>远端 Claude Code</h2><button disabled={!host||pending||checking} onClick={check}>{checking?'检查中…':'检查版本'}</button></header>
    {versions && <div className="ssversions"><div><small>上次确认版本</small><b>{versions.from_version}</b></div>→<div><small>发布版本</small><b>{versions.to_version}</b></div></div>}
    {current && <StageProgress job={current}/>}
    {ongoing && <p>{connection || (pending?'正在提交远端升级请求':current?'升级中，可离开此页面':'正在读取原任务进度')}</p>}
    {issue && <p role="alert">{issue}</p>}
    <details><summary>配置重建保护器</summary>
      <p>远端管理员可使用同一份协议 2 保护器首次安装或替换旧版。请一并导出部署说明，按说明校验文件、配置 SSH 用户授权，再回到这里检查版本。</p>
      <button onClick={()=>void exportGuard()}>导出保护器…</button>{' '}
      <button onClick={()=>void exportGuard('guide')}>导出部署说明…</button>
      {exported && <p role="status">{exported}</p>}
    </details>
    {version && <>{version.busy && <p>远端仍有活跃进程，请等待任务结束。</p>}{version.guardMessage && <p>{version.guardMessage}</p>}
      {version.protected && <p>已确认协议 2 重建保护。</p>}
      {!ongoing && <button disabled={checking||pending||version.busy||!version.protected||version.status==='current'||(current?.status==='updated' && current.result?.to_version===version.to_version)} onClick={()=>setConfirm(true)}>{version.status==='current'?'已是最新版本':'升级 Claude Code'}</button>}{checkedAt && <small className="sschecked">最近检查　{checkedAt}</small>}</>}
    {confirm && version && <Sheet title="升级远端 Claude Code？" close={()=>setConfirm(false)} footer={<span className="dialog-action-group"><button onClick={()=>setConfirm(false)}>取消</button><button className="ssprimary" onClick={start}>确认升级</button></span>}>
      <b>{host}　{version.from_version} → {version.to_version}</b><p>将检查活动任务、备份持久化目录并重建远端容器。重建期间 Claude 终端可能短暂中断。</p></Sheet>}
  </section>
}
