import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react'
import { createPortal } from 'react-dom'
import SessionDirectorySync from './SessionDirectorySync'
import './SyncWorkbench.css'
import type {SettingsDestination} from './SettingsPanel'
import { DirectoryPairFields } from './DirectoryPairFields'
import Icon from './WorkbenchIcon'
import SidebarToggle from './SidebarToggle'
import UpdateBar from './UpdateBar'
import {syncStorageKey as storage} from '../utils/sessionPair'
import {activate,blank,directions,errorText,hasSessionConversation,knownAddresses,normalizedDirectoryPair,mergeLegacy,pairKey,previewGate,readDetail,readHistory,saveReceipt,sessionPreviewLine,size,when} from './SyncWorkbenchData'
import type {Address,Bookmark,Detail,Direction,EventLine,Pair,NativeListing,Preview,Receipt,Saved,RemoteSessionCandidate as Session} from './SyncWorkbenchData'
import {HistoryPage,NativeListingSheet,PreviewSheet,RecordSheet,Sheet} from './SyncWorkbenchRecords'
import {diagnosisKey,type ConnectionCheck,type Diagnosis} from './SyncWorkbenchData'
import {Background} from './SyncWorkbenchBackground'
import {Runtime} from './SyncWorkbenchRuntime'

type Progress={phase?:string;message?:string;completedBytes?:number;totalBytes?:number;completedItems?:number;totalItems?:number;overallFraction?:number}
type Trace={key:string;started:number;stage:string;events:EventLine[];message?:string;firstByte?:{at:number;bytes:number};rate?:number;reportedBytes?:number;cancelRequested?:boolean}
const labels={sync:'会话与同步',background:'后台同步',history:'同步历史',runtime:'远端环境'} as const
type Page=keyof typeof labels
const icons={sync:'sync',background:'pulse',history:'clock',runtime:'server'} as const
const phases:Record<string,string>={Probing:'探测目录',Packing:'打包',Transferring:'传输',Extracting:'解包',Restoring:'恢复',Verifying:'校验',Committing:'写入基线'}
const request=(args:Record<string,unknown>)=>window.ttmux.workbench.request(args)
const stamp=()=>new Date().toISOString()

type TransferScope = { address:Address; title:string; workspace?:string; toolbar?:boolean }

export default function SyncWorkbench({toolbarSlot,toolbarSession,onResume,onResumeFailure,navigation,sidebarOpen,onSidebar,saved,save,visible,products,themes,sidebarRail,onSettings}:{toolbarSlot:HTMLElement|null;toolbarSession?:{host:string;session:string;title?:string};products:React.ReactNode;themes:React.ReactNode;sidebarRail:React.ReactNode;onSettings:()=>void;sidebarOpen:boolean;onSidebar:()=>void;navigation?:{target:SettingsDestination};onResume:()=>void;onResumeFailure:()=>void;saved:Saved;save:React.Dispatch<React.SetStateAction<Saved>>;visible:boolean}){
  const [initialized,initialize]=useState(false)
  const [page,setPage]=useState<Page>('sync'),[hostInput,setHostInput]=useState(saved.host)
  const [sessions,setSessions]=useState<Session[]>([]),[loading,setLoading]=useState(false),[refreshCount,refresh]=useState(0)
  const loadedSessions=useRef<{host:string;refreshCount:number}>()
  const [picking,pick]=useState(false),[search,find]=useState(''),[editor,edit]=useState<Pair|null>(null)
  const [workspaces,chooseWorkspace]=useState(false),[alias,nameWorkspace]=useState<string|null>(null)
  const [fullPath,showPath]=useState<{name:string;path:string}|null>(null)
  const [plan,setPlan]=useState<Preview|NativeListing|null>(null),[direction,setDirection]=useState<Direction>('download')
  const [transferScope,setTransferScope]=useState<TransferScope>()
  const [busy,setBusy]=useState(''),[progress,setProgress]=useState<Progress|null>(null),[notice,setNotice]=useState({page:'sync' as Page,text:''})
  const [failure,fail]=useState(''),[diskError,setDiskError]=useState('')
  const inFlightChecks=useRef(new Set<string>())
  const [checking,setChecking]=useState<string[]>([])
  const [history,setHistory]=useState<Receipt[]>([]),[historySearch,setHistorySearch]=useState('')
  const [receipt,showReceipt]=useState<{row:Receipt;detail?:Detail}|null>(null)
  const content=useRef<HTMLDivElement>(null)
  const consumedNavigation=useRef<typeof navigation>()
  const [versionRequest,requestVersion]=useState<{host:string}>()
  const trace=useRef<Trace|null>(null),importMarker=useRef<'names'|'history'|null>(null)
  const status=notice.page===page?notice.text:''
  function setStatus(text:string){setNotice({page,text})}
  const memoryDetails=useRef(new Map<string,Detail>())
  const host=saved.host,session=saved.selected[host]||'',key=pairKey(host,session),pair=saved.pairs[key]||blank
  const address:Address={host,session,...pair},selected=sessions.find(s=>s.id===session)
  const scope=diagnosisKey(host,pair.remote),previousCheck=saved.diagnoses?.[scope]
  const diagnosis=previousCheck?.result,isChecking=checking.includes(scope)
  const bookmark=saved.workspaces.find(w=>w.id===saved.activeWorkspaceId && w.host===host && w.session===session && w.local===pair.local && w.remote===pair.remote)
  const title=selected?.titleText || selected?.displayName || session
  const ready=!!host && !!selected && !!pair.local && !!pair.remote
  const rows=useMemo(()=>[...history,...saved.history].sort((a,b)=>b.at.localeCompare(a.at)),[history,saved.history])
  const recent=rows.find(r=>r.direction && r.host===host && r.session===session && r.local===pair.local && r.remote===pair.remote)
  useEffect(()=>{
    let active=true
    const imported=!!localStorage.getItem(storage+'.imported')
    if(localStorage.getItem(storage+'.workspaceNames')){initialize(true);return}
    void window.ttmux.workbench.legacy().then(old=>{
      if(!active)return
      if(old)save(s=>mergeLegacy(s,old,imported))
      importMarker.current=(!old || Array.isArray(old.workspaces))?'names':'history'
    }).catch(e=>{if(active)setDiskError('旧版工作区读取失败 · '+errorText(e))}).finally(()=>{if(active)initialize(true)})
    return ()=>{active=false}
  },[])
  useEffect(()=>{
    if(!initialized)return
    try{
      localStorage.setItem(storage,JSON.stringify(saved))
      if(importMarker.current){
        localStorage.setItem(storage+'.imported','1')
        if(importMarker.current==='names')localStorage.setItem(storage+'.workspaceNames','1')
        importMarker.current=null
      }
    }catch(e){setDiskError('工作区保存失败 · '+errorText(e))}
  },[saved,initialized])
  useEffect(()=>{
    let active=true
    void readHistory().then(records=>{if(active)setHistory(existing=>Array.from(new Map([...records,...existing].map(row=>[row.id,row])).values()))})
      .catch(e=>{if(active)setDiskError('同步历史读取失败 · '+errorText(e))})
    return ()=>{active=false}
  },[])
  useEffect(()=>{setHostInput(host)},[host])
  useEffect(()=>{
    if(!initialized || !host || !visible || page!=='sync')return
    if(loadedSessions.current?.host===host && loadedSessions.current.refreshCount===refreshCount)return
    let active=true
    loadedSessions.current=undefined
    setSessions([])
    setLoading(true)
    void request({op:'sessions',host}).then((raw:Session[])=>{
      if(!active)return
      const list=raw.filter(hasSessionConversation)
      loadedSessions.current={host,refreshCount}
      setSessions(list)
      save(s=>{
        if(s.host!==host || s.activeWorkspaceId || s.selected[host] || !list.length)return s
        return {...s,selected:{...s.selected,[host]:list[0].id}}
      })
      if(!list.length)setStatus('此主机没有可恢复的会话')
    }).catch(e=>{if(active){setSessions([]);setStatus('读取会话失败 · '+errorText(e))}})
      .finally(()=>{if(active)setLoading(false)})
    return ()=>{active=false}
  },[initialized,host,refreshCount,visible,page])
  useEffect(()=>window.ttmux.workbench.progress((id,data:Progress)=>{
    const t=trace.current
    if(!t || t.key!==id)return
    const stage=data.phase?(phases[data.phase]||data.phase):data.totalItems?'处理变更清单':data.message
    if(stage && stage!==t.stage){t.stage=stage;t.events.push({at:stamp(),text:stage})}
    if(data.phase==='Transferring' && data.completedBytes!==undefined && (data.totalBytes || data.completedBytes)){
      const now=Date.now()
      if(!t.firstByte || data.completedBytes<(t.reportedBytes??0))t.firstByte={at:now,bytes:data.completedBytes}
      const seconds=(now-t.firstByte.at)/1000
      t.rate=seconds>0?(data.completedBytes-t.firstByte.bytes)/seconds:undefined
      t.reportedBytes=data.completedBytes
    }
    t.message=data.message;setProgress(data)
  }),[])

  function record(row:Receipt,detail:Detail){
    const id=crypto.randomUUID(),entry={...row,id}
    memoryDetails.current.set(id,detail)
    setHistory(all=>[entry,...all])
    void saveReceipt(entry,detail).then(()=>memoryDetails.current.delete(id)).catch(e=>setDiskError('历史仅在本次窗口可用，写入失败 · '+errorText(e)))
  }
  const loadDetail=useCallback(async(row:Receipt)=>row.id ? memoryDetails.current.get(row.id)||await readDetail(row.id) : undefined,[])
  async function openRecord(row:Receipt){
    if(row.backgroundKind){showReceipt({row});return}
    try{showReceipt({row,detail:await loadDetail(row)})}
    catch(e){setDiskError('历史详情读取失败 · '+errorText(e))}
  }
  function reset(){
    if(!transferScope?.toolbar){setPlan(null);fail('');setStatus('');setProgress(null)}
    edit(null);pick(false);showPath(null)
  }
  function switchTo(a:Address,id?:string){
    if(host!==a.host)setSessions([])
    reset();save(s=>activate(s,a,id));chooseWorkspace(false);nameWorkspace(null)
  }
  function saveAlias(){
    const name=alias?.trim()
    if(!name || !host)return
    const id=saved.workspaces.find(w=>w.host===host && w.name===name)?.id||crypto.randomUUID()
    const w:Bookmark={id,name,...address}
    save(s=>({...s,activeWorkspaceId:id,workspaces:[...s.workspaces.filter(b=>b.id!==id),w]}))
    nameWorkspace(null);chooseWorkspace(false);setStatus('已保存工作区「'+name+'」')
  }
  async function run(stage:string,fn:(t:Trace)=>Promise<void>){
    if(trace.current)return
    const t:Trace={key:crypto.randomUUID(),started:Date.now(),stage,events:[{at:stamp(),text:stage}]}
    trace.current=t;setBusy(stage);setProgress(null);setStatus('')
    try{await fn(t)}catch(e){setStatus(errorText(e))}
    finally{trace.current=null;setBusy('');setProgress(null)}
  }
  function writeSync(scope:TransferScope,t:Trace,d:Direction,result:Receipt['result'],message:string,preview?:Preview,extra:Partial<Receipt>={},nativeLines?:string[]){
    const at=stamp()
    record({...scope.address,at,title:scope.title,workspace:scope.workspace,direction:d,result,message,stage:t.stage,
      duration:Date.now()-t.started,sourceCounts:preview?.sourceCounts,bootstrap:preview?.bootstrap,reportedBytes:t.reportedBytes,...extra},
      {nativeLines,changes:preview?.changes,conflicts:preview?.needsOverwrite,events:[...t.events,{at,text:message}]})
  }
  function syncError(scope:TransferScope,t:Trace,e:unknown,d:Direction,p?:Preview){
    const msg=errorText(e)
    if(t.message && t.message!==t.stage)t.events.push({at:stamp(),text:t.message})
    writeSync(scope,t,d,/取消|cancelled|canceled/i.test(msg)?'已取消':'失败',msg,p)
    fail(msg);setStatus(msg)
  }
  function inspect(d:Direction,scope:TransferScope={address,title,workspace:bookmark?.name}){
    if(trace.current)return
    setTransferScope(scope);setPlan(null);setDirection(d);fail('')
    void run('扫描预览',async t=>{
      try{
        const preview:Preview|NativeListing=await request({...scope.address,op:'preview',previewMode:'native',direction:d,key:t.key})
        if('listing' in preview){setPlan(preview);return}
        const {blocked}=previewGate(preview,false,false)
        if(blocked)writeSync(scope,t,d,'已阻止',blocked,preview)
        setPlan(preview)
      }catch(e){syncError(scope,t,e,d)}
    })
  }
  function execute(confirmDelete:boolean,confirmOverwrite:boolean,approvedPaths:string[]=[]){
    const scope=transferScope
    if(trace.current || !scope || !plan)return
    if(!('listing' in plan) && !previewGate(plan,confirmDelete,confirmOverwrite).canExecute)return
    const selected=plan;setPlan(null)
    void run('执行同步',async t=>{
      let preview:Preview|undefined
      try{
        if('listing' in selected){
          const r=await request({...scope.address,op:'execute',direction,previewMode:'native',approvedPaths,key:t.key})
          const message=r.items ? directions[direction]+'完成 · '+r.items+' 项' : '已是最新'
          writeSync(scope,t,direction,'成功',message,undefined,{warnings:r.warnings},selected.lines)
          setStatus([message,...r.warnings].join(' · '))
          return
        }
        preview=selected
        const r=await request({...scope.address,op:'execute',direction,token:preview.token,key:t.key,confirmDelete,confirmOverwrite})
        const message='同步并验证成功 · '+r.transferred+' 个文件 · 0 项差异'
        const warnings:string[]=r.warnings??[]
        writeSync(scope,t,direction,'成功',message,preview,{gitHead:r.gitHead,transferred:r.transferred,verifiedBytes:r.bytes,
          transferredBytes:r.transferredBytes,byteBasis:r.byteBasis,archiveBytes:r.archiveBytes,reusedBytes:r.reusedBytes,warnings})
        setStatus(warnings.length?message+' · '+warnings.join(' · '):message)
      }catch(e){syncError(scope,t,e,direction,preview)}
    })
  }
  async function cancel(){
    const t=trace.current
    if(!t || t.cancelRequested)return
    t.cancelRequested=true;setStatus('正在取消…')
    try{await window.ttmux.workbench.cancel(t.key)}catch(e){t.cancelRequested=false;setStatus(errorText(e))}
  }
  async function inspectConnection(a:Address){
    const target=diagnosisKey(a.host,a.remote)
    if(inFlightChecks.current.has(target))return
    inFlightChecks.current.add(target)
    setChecking([...inFlightChecks.current])
    let check:ConnectionCheck
    try{
      const result:Diagnosis=await request({...a,op:'diagnose'})
      check={at:stamp(),result}
    }catch(e){check={at:stamp(),error:errorText(e)}}
    save(s=>({...s,diagnoses:{...s.diagnoses,[target]:check}}))
    inFlightChecks.current.delete(target)
    setChecking([...inFlightChecks.current])
  }
  function checkConnection(value=hostInput){
    const next=value.trim()
    if(!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,254}$/.test(next)){setStatus('请输入有效的 SSH 主机或别名');return}
    const sid=saved.selected[next]||'',a={host:next,session:sid,...(saved.pairs[pairKey(next,sid)]||blank)}
    if(host!==next)switchTo(a)
    void inspectConnection(a)
  }
  useEffect(()=>{
    if(initialized && visible && page==='runtime' && host)void inspectConnection(address)
  },[initialized,visible,page,scope])
  useEffect(()=>{
    if(!navigation || !initialized || consumedNavigation.current===navigation)return
    const target=navigation.target
    const destination=target==='hosts'||target==='directories'?'sync':target==='background'?'background':'runtime'
    if(page!==destination){setPage(destination);return}
    consumedNavigation.current=navigation
    if(target==='hosts')chooseWorkspace(true)
    if(target==='version' && host)requestVersion({host})
    const section=content.current?.querySelector<HTMLElement>('[data-settings-target="'+
      (target==='version'||target==='upgrade'?'runtime':target)+'"]')
    section?.scrollIntoView({block:'nearest'})
    if(target==='diagnostics' && !host)section?.querySelector('input')?.focus()
  },[navigation,initialized,page])
  function openHistory(q=''){setHistorySearch(q);setPage('history')}
  function endpoint(name:string,path:string,icon:'device'|'server'){
    return <div className="endpoint"><small title={name}><Icon name={icon}/>{name}</small><strong title={path}>{path.split(/[\\/]/).filter(Boolean).at(-1)||'尚未选择'}</strong>{path?<button className="sspath" aria-label={'查看完整路径 · '+name} title={path} onClick={()=>showPath({name,path})}><code>{path}</code></button>:<code>等待绑定目录</code>}</div>
  }
  const hostField=<input autoComplete="off" placeholder="SSH 配置中的主机别名" value={hostInput} onChange={e=>setHostInput(e.target.value)} required/>
  const displayName=bookmark?.name||host||'选择工作区'
  const submitting=!!busy || !initialized
  const transfer=busy==='执行同步'||busy==='扫描预览'
  const moving=progress?.phase==='Transferring' && !!progress.totalBytes
  const syncProgress=moving?(progress.completedBytes||0)/progress.totalBytes!:progress?.overallFraction ?? (progress?.totalItems?(progress.completedItems||0)/progress.totalItems:undefined)
  const fraction=syncProgress===undefined || !Number.isFinite(syncProgress)?undefined:Math.max(0,Math.min(1,syncProgress))
  const rate=trace.current?.rate
  const commonStatus=<>{transfer && <small>{direction==='download'?'远端 → 本机':'本机 → 远端'}　·　{transferScope?.title || title}</small>}
    {busy && <progress aria-label={busy} max={1} value={fraction}/>}
    <p role="status">{status || (busy && (progress?.message||busy+'…'))}</p>
    {moving && <div className="ssmetrics"><code>{size(progress.completedBytes||0)} / {size(progress.totalBytes!)}{rate && rate>0?'　·　'+size(rate)+'/s　·　约 '+Math.ceil((progress.totalBytes!-(progress.completedBytes||0))/rate)+' 秒':''}</code><b>{Math.round((fraction || 0)*100)}%</b></div>}
    {!!progress?.totalItems && <small>已处理 {progress.completedItems||0} / {progress.totalItems} 项</small>}
    {transfer && <details open><summary>同步细节</summary>{trace.current?.events.slice(-4).map((e,i)=><div key={i} className="sslog"><time>{new Date(e.at).toLocaleTimeString()}</time><span>{e.text}</span></div>)}</details>}</>
  const toolbarKey=toolbarSession && pairKey(toolbarSession.host,toolbarSession.session)
  const toolbarAddress=toolbarSession && {...(toolbarKey && saved.pairs[toolbarKey] || blank),host:toolbarSession.host,session:toolbarSession.session}
  const target=transferScope?.address
  const sameSession=!!(target && toolbarAddress && target.host===toolbarAddress.host && target.session===toolbarAddress.session)
  const toolbarActive=sameSession && transfer
  const toolbarPlan=sameSession && target?.local===toolbarAddress?.local && target?.remote===toolbarAddress?.remote && transferScope?.toolbar && plan
  const toolbarRecent=toolbarAddress && rows.find(r=>r.direction && r.host===toolbarAddress.host && r.session===toolbarAddress.session && r.local===toolbarAddress.local && r.remote===toolbarAddress.remote)
  const previewView=plan && target && ('listing' in plan
    ? <NativeListingSheet listing={plan} direction={direction} pair={target} inline={transferScope?.toolbar} close={()=>setPlan(null)} proceed={approved=>execute(false,false,approved)}/>
    : <PreviewSheet key={plan.token} inline={transferScope?.toolbar} plan={plan} direction={direction}
    pair={target} close={()=>setPlan(null)} execute={execute}/>)
  return <div className="wb" ref={content}>{sidebarOpen ? <aside><div className="workbench-product-row">{products}</div><div className="wbnav-scroll"><div className="workspace-heading"><small>工作区</small><SidebarToggle expanded onClick={onSidebar}/></div><button className="ssworkspace" aria-label="切换工作区" disabled={submitting} onClick={()=>chooseWorkspace(true)}>
    <Icon name="server"/><b>{displayName}</b><Icon name="chev"/></button><small className="sshost">{bookmark?host:'SSH'}</small><small>同步</small>
    {(Object.keys(labels) as Page[]).map(p=><button key={p} aria-current={page===p?'page':undefined} onClick={()=>p==='history'?openHistory():setPage(p)}><Icon name={icons[p]}/>{labels[p]}</button>)}</div>{/Mac/.test(navigator.platform) && <UpdateBar/>}<div className="workbench-settings-row"><button onClick={onSettings}><Icon name="sliders"/>设置与更新</button>{themes}</div></aside>:sidebarRail}
    <div className="wbbody"><div className="ssbar"><span className="ss-crumb">工作区　/　<button disabled={submitting} onClick={()=>chooseWorkspace(true)}>{displayName}</button></span>
      <small>{isChecking?'正在检查连接…':previousCheck?'上次检查 · '+(diagnosis?(diagnosis.ssh?'SSH 已连接':'SSH 连接失败'):'检查未完成')+' · '+when(previousCheck.at):saved.checks[host]?'上次连接检查　'+when(saved.checks[host]):''}</small></div>
      <main className={'sswrap ss-'+page}><h1>{labels[page]}</h1>
      {diskError && <p role="alert" className="ssnotice">{diskError}</p>}
      {!host && page!=='runtime' && <form className="sscard ssform" onSubmit={e=>{e.preventDefault();checkConnection()}}><label>SSH 主机{hostField}</label><button disabled={submitting||!hostInput.trim()}>检查连接</button></form>}
      {page==='sync' && <><section className="sscard"><header><h2>Claude 会话</h2><button className="textcmd" disabled={submitting||loading||!host} onClick={()=>refresh(n=>n+1)}>刷新会话</button></header>
        <div className="ssrow"><button className="pickerbtn" role="combobox" aria-label="选择 Claude 会话" aria-expanded={picking} disabled={submitting||loading||!sessions.length} onClick={()=>{find('');pick(true)}}>
          <Icon name="chat"/><b>{title || '请选择会话'}</b><small>{selected ? sessionPreviewLine(selected) : ''}</small><Icon name="chev"/></button>
          <button disabled={submitting||!selected} onClick={()=>void run('恢复会话',async()=>{try{await request({...address,op:'resume'});setStatus('已恢复会话');onResume()}catch(e){onResumeFailure();throw e}})}><Icon name="term"/>在会话终端中恢复</button></div>
        <div className="ssid"><small>Session ID</small><code>{session||'—'}</code>{session && <button className="ssicon" aria-label="复制完整 Session ID" onClick={()=>void window.ttmux.copyText(session).catch(e=>setStatus(errorText(e)))}><Icon name="copy"/></button>}</div>
      </section><section className="sscard" data-settings-target="directories"><header><h2>同步目录</h2><button className="textcmd" disabled={submitting||!selected} onClick={()=>{setStatus('');edit({...pair})}}>编辑目录</button></header>
        <div className="pathgrid">{endpoint('本机',pair.local,'device')}<span className="ssdirection" aria-hidden="true"><Icon name="sync"/></span>{endpoint('远端 · '+(host||'—'),pair.remote,'server')}</div>
        <footer><small>{ready?'已记住此会话的目录':'绑定两端目录后即可传输'}</small><button disabled={submitting||!ready} onClick={()=>inspect('upload')}><Icon name="up"/>上传</button><button disabled={submitting||!ready} onClick={()=>inspect('download')}><Icon name="down"/>下载</button></footer></section>
        <section className="sscard"><header><h2>{transfer?<><Icon name={direction==='download'?'down':'up'}/>{trace.current?.stage==='传输'?'正在'+directions[direction]:trace.current?.stage}</>:'传输活动'}</h2>
          {transfer && <button className="textcmd" disabled={trace.current?.cancelRequested} onClick={cancel}>取消操作</button>}{recent && !busy && <button className="textcmd" onClick={()=>void openRecord(recent)}>详情 ›</button>}</header>
          {busy || status?commonStatus:recent?<><b>{recent.result}　{directions[recent.direction!]}</b><p>{recent.message}</p></>:<><p>等待传输</p><small>选择上传或下载后，可先核对目标和变更清单。</small></>}
        </section><div className="sshistorylink"><small>此工作区的同步记录</small><button className="textcmd" onClick={()=>openHistory(bookmark?.name||session||host)}>查看同步历史 ›</button></div></>}
      <Background saved={saved} visible={page==='background'} record={record}/>
      {page==='history' && <HistoryPage rows={rows} saved={saved} initialSearch={historySearch} open={openRecord}/>}
      <Runtime key={host} versionRequest={versionRequest} host={host} id={saved.jobs[host]} remember={id=>save(s=>({...s,jobs:{...s.jobs,[host]:id}}))} visible={page==='runtime'} back={()=>setPage('runtime')}/>
      {page==='runtime' && <section className="sscard" data-settings-target="diagnostics"><header><h2>连接诊断</h2></header>
        <form className="ssform" onSubmit={e=>{e.preventDefault();checkConnection()}}><label>SSH 主机{hostField}</label><button disabled={submitting||!hostInput.trim()||(host===hostInput.trim()&&isChecking)}>检查连接</button></form>
        {previousCheck && <small>上次检查 · {when(previousCheck.at)}</small>}
        <dl className="ssdiag"><dt>SSH</dt><dd>{diagnosis?(diagnosis.ssh?'已连接':'连接失败'):'待检查'}</dd><dt>远端目录</dt><dd>{pair.remote||'尚未绑定'}　{diagnosis && pair.remote?(!diagnosis.ssh?'未检查':diagnosis.directory?'可访问':'无法访问'):''}</dd>
          <dt>Claude</dt><dd>{diagnosis?(diagnosis.ssh?(diagnosis.claude?'检查通过':'检查未通过'):'未检查'):'待检查'}</dd></dl>
        {previousCheck?.error && <p role="alert">连接检查未完成 · {previousCheck.error}</p>}
        {diagnosis?.detail && <p>{diagnosis.detail}</p>}</section>}
      {page!=='sync' && (busy||status) && <section className="sscard">{commonStatus}{transfer && <button disabled={trace.current?.cancelRequested} onClick={cancel}>取消操作</button>}</section>}
    </main></div>
    {fullPath && <Sheet title="完整目录路径" close={()=>showPath(null)} footer={<button onClick={()=>showPath(null)}>关闭</button>}>
      <small>{fullPath.name}</small><p><code>{fullPath.path}</code></p></Sheet>}
    {!transferScope?.toolbar && previewView}
    {toolbarSlot && toolbarKey && toolbarAddress && createPortal(<SessionDirectorySync key={toolbarKey} address={toolbarAddress}
      busy={submitting} activeLabel={toolbarActive?(busy==='扫描预览'?'扫描中':directions[direction]+'中'):''}
      fraction={toolbarActive?fraction:undefined} progressView={toolbarActive?commonStatus:null}
      preview={toolbarPlan ? previewView : null} latest={toolbarRecent} loadDetail={loadDetail}
      inspect={d=>inspect(d,{address:toolbarAddress,title:toolbarSession?.title || toolbarAddress.session,toolbar:true})}
      cancel={cancel} cancelling={!!trace.current?.cancelRequested}
      bind={paths=>save(s=>({...s,pairs:{...s.pairs,[toolbarKey]:paths}}))}/>,toolbarSlot)}
    {receipt && <RecordSheet {...receipt} close={()=>showReceipt(null)}/>}
    {picking && <Sheet title="选择 Claude 会话" close={()=>pick(false)} footer={<button className="textcmd" disabled={loading} onClick={()=>refresh(n=>n+1)}><Icon name="reload"/>刷新会话</button>}><input autoFocus placeholder="搜索会话名称、目录或 Session ID" aria-label="搜索会话" value={search} onChange={e=>find(e.target.value)}/>
      <div className="sheetlist">{sessions.filter(s=>[s.displayName,s.titleText,s.summary,s.excerpt,s.id,s.workingDirectory,saved.pairs[pairKey(host,s.id)]?.remote].join(' ').toLowerCase().includes(search.toLowerCase())).map(s=><button key={s.id} aria-pressed={s.id===session}
        onClick={()=>switchTo({host,session:s.id,...saved.pairs[pairKey(host,s.id)]||blank},s.id===session?bookmark?.id:undefined)}><span className="sspicktitle"><b>{s.titleText||s.displayName}</b><small>{s.activityText}</small></span><small>{sessionPreviewLine(s)}</small><code>{saved.pairs[pairKey(host,s.id)]?.remote || s.workingDirectory}</code><code>{s.id}</code></button>)}</div></Sheet>}
    {editor && <Sheet title="编辑同步目录" close={()=>{if(!busy)edit(null)}} footer={<span className="dialog-action-group"><button disabled={!!busy} onClick={()=>edit(null)}>取消</button><button className="ssprimary" disabled={!!busy || !editor.local.trim() || !editor.remote.trim()} onClick={()=>{
      let paths:Pair
      try { paths=normalizedDirectoryPair(editor) } catch(e) { setStatus(errorText(e)); return }
      const a={host,session,...paths}
      save(s=>({...activate(s,a,bookmark?.id),workspaces:s.workspaces.map(w=>w.id===bookmark?.id?{...w,...a}:w)}));edit(null);setStatus('')
    }}>保存目录</button></span>}>
      <DirectoryPairFields key={host} host={host} value={editor} disabled={!!busy}
        onChange={(field,path)=>edit(current=>current && {...current,[field]:path})}/>
      {status && <p role="alert">{status}</p>}</Sheet>}
    {failure && !transferScope?.toolbar && <Sheet alert title="同步未完成" close={()=>fail('')} footer={<span className="dialog-action-group"><button onClick={()=>fail('')}>关闭</button><button onClick={()=>{fail('');inspect(direction)}}>重新预览</button></span>}>
      <p>{failure}</p>{/占用|共享冲突|another process/i.test(failure) && <p>请关闭正在编辑或预览上述文件的应用，再重新预览。</p>}</Sheet>}
    {workspaces && <Sheet title="切换工作区" close={()=>chooseWorkspace(false)} footer={<><button onClick={()=>{chooseWorkspace(false);setPage('runtime');setHostInput('')}}>连接其他主机</button>
      <button disabled={!host} onClick={()=>{chooseWorkspace(false);nameWorkspace(bookmark?.name||'')}}>保存当前工作区…</button></>}>
      <div className="sheetlist">{saved.workspaces.map(w=><button key={w.id} aria-pressed={w.id===bookmark?.id} onClick={()=>switchTo(w,w.id)}><b>{w.name}</b><small>{w.host} · {w.session}</small><code>{w.local}　⇄　{w.remote}</code></button>)}
        {knownAddresses(saved).filter(a=>!saved.workspaces.some(w=>w.host===a.host && w.session===a.session && w.local===a.local && w.remote===a.remote)).map(a=><button key={pairKey(a.host,a.session)} onClick={()=>switchTo(a)}><b>{a.host}</b><small>{a.session}</small><code>{a.local}　⇄　{a.remote}</code></button>)}
        {Object.keys(saved.selected).filter(h=>!saved.workspaces.some(w=>w.host===h)&&!knownAddresses(saved).some(a=>a.host===h)).map(h=><button key={h} onClick={()=>switchTo({host:h,session:saved.selected[h],...blank})}>{h}</button>)}
        {!saved.workspaces.length && !Object.keys(saved.selected).length && <p>尚无已保存的工作区</p>}</div></Sheet>}
    {alias!==null && <Sheet title="保存当前工作区" close={()=>nameWorkspace(null)} footer={<span className="dialog-action-group"><button onClick={()=>nameWorkspace(null)}>取消</button><button className="ssprimary" disabled={!alias.trim()} onClick={saveAlias}>保存工作区</button></span>}>
      <label>工作区别名<input autoFocus value={alias} onChange={e=>nameWorkspace(e.target.value)}/></label><p>{host}　{title}</p><code>{pair.local}　⇄　{pair.remote}</code>
      {saved.workspaces.some(w=>w.host===host && w.name===alias.trim()) && <p>保存将更新此主机下的同名工作区。</p>}</Sheet>}
  </div>
}
