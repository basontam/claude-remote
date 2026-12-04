import React,{useEffect,useRef,useState} from 'react'
import {directoryKey,errorText,modes,knownAddresses} from './SyncWorkbenchData'
import type {Detail,Mode,Receipt,Saved,Watcher} from './SyncWorkbenchData'

type Props={saved:Saved; visible:boolean; record:(row:Receipt,detail:Detail)=>void}
const problem=(w:Watcher)=>w.lastError || (w.conflicts?'有 '+w.conflicts+' 项待处理冲突':'')
const stampKey='ttmux.workbench.background.last'
function loadStamps():Record<string,string>{
  try{return JSON.parse(localStorage.getItem(stampKey)||'{}')}catch{return {}}
}
export function Background({saved,visible,record}:Props){
  const [watchers,setWatchers]=useState<Watcher[]|null>(null),[error,setError]=useState(''),[pending,setPending]=useState('')
  const [revision,refresh]=useState(0),[modeError,setModeError]=useState('')
  const latest=useRef({saved,record});latest.current={saved,record}
  const [stamps]=useState(loadStamps)
  const generation=useRef(0)
  function log(w:Watcher,message:string,result:Receipt['result'],stage:string){
    const {saved:s,record:add}=latest.current
    const matches=s.workspaces.filter(b=>directoryKey(b)===directoryKey(w))
    const bindings=knownAddresses(s).filter(b=>directoryKey(b)===directoryKey(w))
    const at=new Date().toISOString()
    add({at,host:w.host,local:w.local,remote:w.remote,result,stage,message,
      workspace:matches.length===1?matches[0].name:undefined,session:bindings.length===1?bindings[0].session:undefined},
      {events:[{at,text:message}],conflicts:w.conflictPaths})
  }
  useEffect(()=>{
    if(!saved.host && !visible)return
    let active=true,timer:ReturnType<typeof setTimeout>
    const token=++generation.current
    async function read(){
      try{
        const list:Watcher[]=await window.ttmux.workbench.request({op:'background',host:saved.host||'localhost'})
        if(!active || generation.current!==token)return
        setWatchers(list);setError('')
        let changed=false
        for(const w of list){
          const id=directoryKey(w),note=problem(w)
          const state=w.gitStatus==='外部同步任务'?JSON.stringify([w.mode,w.paused,w.status,note,w.conflictPaths]):w.lastError||''
          const previous=stamps[id]
          if(previous===state)continue
          stamps[id]=state;changed=true
          if(state && (w.lastError || w.gitStatus==='外部同步任务'))log(w,[w.mode && modes[w.mode],w.paused?'已暂停':w.status,note,w.gitStatus].filter(Boolean).join(' · '),w.lastError?'失败':w.conflicts?'待处理':'已变更','后台同步')
        }
        if(changed)localStorage.setItem(stampKey,JSON.stringify(stamps))
      }catch(e){if(active && generation.current===token)setError(errorText(e))}
      if(active && generation.current===token)timer=setTimeout(read,visible?5000:15000)
    }
    void read()
    return ()=>{active=false;clearTimeout(timer)}
  },[saved.host,visible,revision])
  async function change(w:Watcher,mode:Mode){
    if(pending)return
    generation.current++;setPending(directoryKey(w));setModeError('')
    try{
      await window.ttmux.workbench.request({op:'set-mode',host:w.host,local:w.local,remote:w.remote,mode})
      log(w,'已设置为'+modes[mode],'已变更','切换后台模式')
    }catch(e){setModeError(errorText(e));log(w,errorText(e),'失败','切换至'+modes[mode])}
    finally{setPending('');refresh(n=>n+1)}
  }
  if(!visible)return null
  const pairs=new Map<string,Watcher>()
  for(const p of [...knownAddresses(saved),...saved.workspaces]){
    if(p.local && p.remote)pairs.set(directoryKey(p),{host:p.host,local:p.local,remote:p.remote,paused:false,status:'尚未建立后台作业',conflicts:0})
  }
  watchers?.forEach(w=>pairs.set(directoryKey(w),w))
  return <section className="sscard"><header><h2>已绑定的目录</h2><button className="textcmd" onClick={()=>refresh(n=>n+1)}>刷新状态</button></header>
    {(error||modeError) && <p role="alert">{error||modeError}</p>}
    {Array.from(pairs,([id,w])=><div className="sswatch" key={id}><div><b>{saved.workspaces.filter(b=>directoryKey(b)===id).map(b=>b.name).join('、')||w.local.split(/[\\/]/).filter(Boolean).at(-1)}</b>
      <code>{w.local}</code><code>{w.host} · {w.remote}</code></div>
      <label>模式<select aria-label={w.local+' 后台模式'} value={w.mode||(w.paused?'paused':'')} disabled={!!pending || !watchers || !!error || w.gitStatus==='外部同步任务'} onChange={e=>void change(w,e.target.value as Mode)}>
        <option value="" disabled>未回报</option>{(Object.keys(modes) as Mode[]).map(m=><option key={m} value={m}>{modes[m]}</option>)}</select></label>
      <div className="sswatchstate"><span>文件　{w.status || '待回报'}{w.paused?' · 已暂停':''}</span><span>Git　{w.gitStatus||'尚未核实'}</span>
        {problem(w) && <b>{problem(w)}</b>}{!!w.conflictPaths?.length && <details><summary>冲突清单（{w.conflictPaths.length}）</summary>{w.conflictPaths.map(p=><code key={p}>{p}</code>)}</details>}
        {(w.paused||problem(w)) && <button disabled={!!pending || !watchers || !!error || w.gitStatus==='外部同步任务'} onClick={()=>void change(w,w.mode && w.mode!=='paused'?w.mode:'download')}>恢复{w.mode==='realtime'?'双向实时':'自动下载'}</button>}</div>
    </div>)}
    {!pairs.size && <p>{watchers?'暂无后台同步目录':'正在读取后台目录…'}</p>}
    <small>自动下载从远端取回更新。双向实时允许两端的改动互相传播。</small>
  </section>
}
