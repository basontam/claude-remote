import React, {useEffect,useRef,useState} from 'react'
import Icon from './WorkbenchIcon'
import {directoryKey,directions,duration,errorText,kindName,plannedBytes,previewGate,size,when} from './SyncWorkbenchData'
import type {Address,BackgroundEvent,Change,Detail,Direction,NativeListing,Preview,Receipt,Saved,SourceCounts} from './SyncWorkbenchData'

export function Sheet({title,close,children,footer,alert=false,inline=false}:{inline?:boolean;title:string;close:()=>void;children:React.ReactNode;footer?:React.ReactNode;alert?:boolean}){
  const ref=useRef<HTMLDialogElement>(null)
  useEffect(()=>{const d=ref.current;if(!d)return;d.showModal();return ()=>d.close()},[inline])
  if(inline)return <section aria-label={title}><h3>{title}</h3>{children}<footer>{footer}</footer></section>
  return <dialog ref={ref} className="wbsheet" aria-label={title} role={alert?'alertdialog':'dialog'} onCancel={e=>{e.preventDefault();close()}}>
    <header><h2>{title}</h2><button className="ssicon" aria-label="关闭窗口" onClick={close}><Icon name="close"/></button></header>
    <div className="sssheetbody">{children}</div>{footer && <footer>{footer}</footer>}
  </dialog>
}

function Changes({items}:{items:Change[]}) {
  const [limit,more]=useState(100)
  return <div className="ssfiles">{items.slice(0,limit).map(c=><div className="ssfile" key={c.path}>
    <span>{kindName(c.kind)}</span><code>{c.path}{c.isDir?' /':''}</code><small title={String(c.sourceBytes)+' 字节'}>{c.isDir||c.kind==='Delete'?'—':size(c.sourceBytes)}</small>
  </div>)}{items.length>limit && <button onClick={()=>more(limit+100)}>继续显示（剩余 {items.length-limit} 项）</button>}</div>
}

function Inventory({counts}:{counts:SourceCounts}){
  return <div className="ssroute"><small>首包源端文件计数{counts.unreadable?'（仅已枚举部分）':''}</small>
    <span>普通文件 {counts.regularFiles}　Git 元数据 {counts.gitFiles}　排除文件 {counts.excludedFiles}</span>
    {!!counts.unreadable && <details open><summary>有 {counts.unreadable} 处无法完整统计</summary>{counts.warnings.map((s,i)=><p key={i}>{s}</p>)}</details>}
  </div>
}

function PreviewRoute({pair,down}:{pair:Address;down:boolean}){
  const target=down?'本机':'远端'
  return <>
    <b><Icon name={down?'down':'up'}/>{down?'远端 → 本机':'本机 → 远端'}</b>
    <div className="ssroute"><small>读取</small><code>{down?pair.remote:pair.local}</code><small>写入 · {target}</small><code>{down?pair.local:pair.remote}</code></div>
  </>
}

export function NativeListingSheet({listing,direction,pair,inline,close,proceed}:{listing:NativeListing;direction:Direction;pair:Address;inline?:boolean;close:()=>void;proceed:(approved:string[])=>void}){
  const [confirmSensitive,setConfirmSensitive]=useState(false)
  const count=listing.added+listing.updated+listing.deleted
  const sensitive=listing.sensitive.length>0
  if(confirmSensitive)return <Sheet inline={inline} alert title="本次传输敏感文件？" close={()=>setConfirmSensitive(false)} footer={<span className="dialog-action-group">
    <button onClick={()=>setConfirmSensitive(false)}>取消</button><button className="ssprimary" onClick={()=>proceed(listing.sensitive)}>仅本次传输</button></span>}>
    {listing.sensitive.map(path=><p key={path}><code>{path}</code></p>)}</Sheet>
  return <Sheet inline={inline} title={directions[direction]+'预览'} close={close} footer={<span className="dialog-action-group">
    <button onClick={close}>{count?'取消':'关闭'}</button>
    {!!count && <button className="ssprimary" onClick={()=>proceed([])}>{sensitive?'跳过敏感文件并同步':directions[direction]}</button>}
    {sensitive && <button onClick={()=>setConfirmSensitive(true)}>仅本次传输</button>}</span>}>
    <PreviewRoute pair={pair} down={direction==='download'}/>
    <p>{count ? `新增 ${listing.added}　修改 ${listing.updated}　删除 ${listing.deleted}` : '已是最新'}</p>
    {sensitive && <div className="ssnotice"><b>可能含凭据或证书的文件</b>{listing.sensitive.map(path=><p key={path}><code>{path}</code></p>)}</div>}
    {listing.warnings.map((warning,i)=><p key={i}>{warning}</p>)}
    {!!listing.lines.length && <details><summary>变更明细（{listing.lines.length} 项）</summary><pre>{listing.lines.join('\n')}</pre></details>}
  </Sheet>
}

export function PreviewSheet({plan,direction,pair,close,execute,inline}:{inline?:boolean;plan:Preview;direction:Direction;pair:Address;close:()=>void;execute:(del:boolean,overwrite:boolean)=>void}){
  const [del,setDel]=useState(false),[overwrite,setOverwrite]=useState(false)
  const gate=previewGate(plan,del,overwrite),down=direction==='download',target=down?'本机':'远端'
  const counts=new Map<string,number>()
  plan.changes.forEach(c=>counts.set(c.kind,(counts.get(c.kind)||0)+1))
  return <Sheet inline={inline} title={directions[direction]+'预览'} close={close} footer={<span className="dialog-action-group"><button onClick={close}>取消</button><button className="ssprimary" disabled={!gate.canExecute} onClick={()=>execute(del,overwrite)}>同步并验证</button></span>}>
    <PreviewRoute pair={pair} down={down}/>
    <p>{['Add','Modify','Delete',...Array.from(counts.keys()).filter(k=>!['Add','Modify','Delete'].includes(k))].map(k=>kindName(k)+' '+(counts.get(k)||0)).join('　')}　·　来源文件 {size(plannedBytes(plan.changes))}</p>
    {!!plan.skippedSymlinks?.length && <p className="subtle">已自动跳过 {plan.skippedSymlinks.length} 个符号链接（不跨端同步）：{plan.skippedSymlinks.slice(0,5).join('、')}{plan.skippedSymlinks.length>5?' 等':''}</p>}
    {plan.bootstrap && plan.sourceCounts && <Inventory counts={plan.sourceCounts}/>}
    <Changes items={plan.changes}/>
    <details><summary>传输方式</summary><p>{plan.bootstrap?'首包传输，清单仅含纳入同步的变更。':'增量传输，完成后重新扫描并核对 Git。'}</p><small>纳入本次计划 {plan.changes.filter(c=>!c.isDir && c.kind!=='Delete').length} 个待写文件。{plan.bootstrap && !plan.sourceCounts && '此版引擎未回报源端计数。'}</small></details>
    {gate.blocked?<p role="alert" className="ssnotice">传输已停止 · {gate.blocked}</p>:<>
      {!!plan.needsOverwrite?.length && <div className="ssnotice"><b>目标端存在独立改动</b><ul>{plan.needsOverwrite.map(path=><li key={path}><code>{path}</code></li>)}</ul>
        <label><input type="checkbox" checked={overwrite} onChange={e=>setOverwrite(e.target.checked)}/>采用{down?'远端':'本机'}版本覆盖上述冲突文件</label></div>}
      {!!gate.deletes && <label className="ssnotice"><input type="checkbox" checked={del} onChange={e=>setDel(e.target.checked)}/>同意删除{target}清单中列出的 {gate.deletes} 项</label>}
    </>}
  </Sheet>
}

export function RecordSheet({row,detail,close,inline}:{inline?:boolean;row:Receipt;detail?:Detail;close:()=>void}){
  return <Sheet inline={inline} title={(row.direction?directions[row.direction]:'同步')+'记录'} close={close} footer={<button onClick={close}>关闭</button>}>
    <strong>{row.title || row.workspace || row.host}</strong><p>{when(row.at)}　{row.result}</p>
    <div className="ssroute"><small>工作区 · SSH</small><span>{[row.workspace,row.host].filter(Boolean).join(' · ')}</span>
      {row.session && <><small>Session ID</small><code>{row.session}</code></>}
      {row.local && <><small>本机</small><code>{row.local}</code></>}{row.remote && <><small>远端</small><code>{row.remote}</code></>}</div>
    {row.file && <p>路径　<code>{row.file}</code></p>}{row.sourceCounts && <Inventory counts={row.sourceCounts}/>}
    <p>{row.message}</p><div className="ssmetrics">
      {row.bootstrap!==undefined && <span>{row.bootstrap?'首包':'增量'}传输</span>}{row.duration!==undefined && <span>用时 {duration(row.duration)}</span>}
      {row.transferred!==undefined && <span>引擎核对文件 {row.transferred} 个</span>}
      {row.verifiedBytes!==undefined && <span title={row.verifiedBytes+' 字节'}>已核对来源文件 {size(row.verifiedBytes)}</span>}
      {row.direction && !row.backgroundKind && <span title={row.transferredBytes===undefined?'':row.transferredBytes+' 字节'}>实际传输 {row.transferredBytes===undefined?'未回报':size(row.transferredBytes)}</span>}
      {row.reportedBytes!==undefined && row.transferredBytes===undefined && <span>最近字节回报 {size(row.reportedBytes)}</span>}</div>
    {!!row.reusedBytes && <p className="subtle">复用归档 {size(row.reusedBytes)} / {size(row.archiveBytes||row.reusedBytes)}</p>}
    {row.warnings?.map(warning=><p key={warning}>{warning}</p>)}
    {row.byteBasis && <p className="subtle">{row.byteBasis==='archive'?'按实际压缩包字节计量，包含包内的 Git 元数据。':'按已传输并复核的普通文件字节计量。'}独立 Git bundle 与协议开销未计量。</p>}
    {row.backgroundKind==='git' && <p>Git 引用交接完成，独立 Git bundle 字节未计量。</p>}
    {row.stage && <p>{row.result==='失败'?'失败阶段':'阶段'}　{row.stage}</p>}{row.gitHead && <p>已核对 Git HEAD　<code>{row.gitHead}</code></p>}
    {detail?.nativeLines && <details><summary>预览清单 · {detail.nativeLines.length} 项</summary><pre>{detail.nativeLines.join('\n')}</pre></details>}
    {detail?.changes && <details open><summary>计划清单 · {detail.changes.length} 项 · 来源文件 {size(plannedBytes(detail.changes))}</summary><Changes items={detail.changes}/></details>}
    {!!detail?.conflicts?.length && <details open><summary>冲突路径</summary>{detail.conflicts.map(p=><p key={p}><code>{p}</code></p>)}</details>}
    {!!detail?.events.length && <details open><summary>事件日志</summary>{detail.events.map((e,i)=><div className="sslog" key={i}><time>{new Date(e.at).toLocaleTimeString()}</time><span>{e.text}</span></div>)}</details>}
  </Sheet>
}

const backgroundLabels:Record<string,string>={Add:'新增',Modify:'修改',Delete:'删除',git:'Git 引用交接',
  'conflict-open':'发现冲突','conflict-changed':'冲突内容变化','conflict-cleared':'冲突已解除'}

export function HistoryPage({rows,saved,initialSearch,open}:{rows:Receipt[];saved:Saved;initialSearch:string;open:(row:Receipt)=>void}){
  const [journal,setJournal]=useState<BackgroundEvent[]>([]),[issue,setIssue]=useState('')
  useEffect(()=>{
    let active=true,after=0,timer:ReturnType<typeof setTimeout>
    async function read(){
      try{
        const fetched:BackgroundEvent[]=[]
        let cursor=after
        for(;;){
          const next:BackgroundEvent[]=await window.ttmux.workbench.request({host:'localhost',op:'background-history',after:String(cursor)})
          if(!active)return
          if(!next.length)break
          fetched.push(...next);cursor=next[next.length-1].seq
          if(next.length<256)break
        }
        after=cursor
        if(fetched.length)setJournal(all=>[...all,...fetched])
        setIssue('')
      }catch(e){if(active)setIssue('后台历史读取失败 · '+errorText(e))}
      if(active)timer=setTimeout(read,5000)
    }
    void read()
    return ()=>{active=false;clearTimeout(timer)}
  },[])
  const combined=React.useMemo(()=>{
    const names=new Map(saved.workspaces.map(w=>[directoryKey(w),w.name]))
    const events=journal.map((e):Receipt=>({id:'sqlite-'+e.seq,at:e.at,host:e.host,local:e.local,remote:e.remote,
      workspace:names.get(directoryKey(e)),title:'后台同步',file:e.path,backgroundKind:e.kind,direction:e.direction,
      verifiedBytes:e.sourceBytes??undefined,message:(backgroundLabels[e.kind]||e.kind)+' · '+e.path+(e.isDir?' /':''),
      result:e.kind==='conflict-cleared'?'已变更':e.kind.startsWith('conflict-')?'待处理':'成功'}))
    return [...events.reverse(),...rows].sort((a,b)=>b.at.localeCompare(a.at))
  },[rows,journal,saved.workspaces])
  const [search,find]=useState(initialSearch),[direction,setDirection]=useState(''),[result,setResult]=useState(''),[limit,more]=useState(100)
  const needle=search.toLowerCase().trim()
  const list=combined.filter(r=>(!direction || direction===r.direction) && (!result || result===r.result) &&
    (!needle || [r.workspace,r.title,r.host,r.session,r.local,r.remote,r.message].some(x=>x?.toLowerCase().includes(needle))))
  return <section className="sscard"><header><h2>所有会话</h2><small>{list.length} 条记录</small></header>
    {issue && <p role="alert">{issue}</p>}<div className="ssfilters"><input aria-label="筛选同步历史" placeholder="搜索工作区、会话或目录" value={search} onChange={e=>find(e.target.value)}/>
      <select aria-label="方向筛选" value={direction} onChange={e=>setDirection(e.target.value)}><option value="">所有方向</option><option value="upload">上传</option><option value="download">下载</option><option value="compare">双端比对</option></select>
      <select aria-label="结果筛选" value={result} onChange={e=>setResult(e.target.value)}><option value="">所有结果</option>{['成功','失败','已取消','已阻止','待处理','已变更'].map(r=><option key={r}>{r}</option>)}</select></div>
    {list.slice(0,limit).map((r,i)=><div className="sshistory" key={r.id||i}><time>{when(r.at)}</time><span><b>{r.title || r.workspace || r.host}</b>　{r.direction && directions[r.direction]}<small>{r.message}</small></span><b>{r.result}</b><button className="textcmd" onClick={()=>open(r)}>详情 ›</button></div>)}
    {list.length>limit && <button onClick={()=>more(limit+100)}>更多记录</button>}{!list.length && <p>{combined.length?'没有匹配的同步记录':'暂无同步历史'}</p>}
  </section>
}
