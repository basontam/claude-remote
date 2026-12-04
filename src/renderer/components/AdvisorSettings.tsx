import React, {useEffect, useState} from 'react'
import type {AdvisorView} from '../../shared/advisor'

export default function AdvisorSettings({host}:{host:string}) {
  const [view,setView]=useState<AdvisorView>()
  const [enabled,setEnabled]=useState(false)
  const [model,setModel]=useState('')
  const [busy,setBusy]=useState(false)
  const [status,setStatus]=useState('')
  function show(result:AdvisorView) {
    setView(result)
    setEnabled(!!result.model)
    setModel(result.model || result.choices?.find(m=>m==='opus') || result.choices?.[0] || '')
  }
  useEffect(()=>{
    if(!host)return
    let current=true
    setBusy(true)
    setStatus('正在读取远端用户配置…')
    window.ttmuxAdvisor({host,op:'read'}).then(result=>{
      if(current){show(result);setStatus(result.reason)}
    }).catch(()=>{if(current)setStatus('读取失败，请重新读取远端设置')})
      .finally(()=>{if(current)setBusy(false)})
    return ()=>{current=false}
  },[host])
  const desired=enabled?model:null
  const choices=view?.choices || []
  const editable=!!(view?.snapshot || view?.supported) && !busy
  async function loadOptions(enable=false) {
    if(!host || busy)return
    setBusy(true)
    setStatus('正在读取远端可选模型…')
    try {
      const result=await window.ttmuxAdvisor({host,op:'options'})
      show(result)
      if(enable && result.supported && result.choices?.length)setEnabled(true)
      setStatus(result.reason)
    } catch {
      setStatus('读取可选模型失败，请重试')
    } finally {setBusy(false)}
  }
  async function apply() {
    if(!editable || !view?.revision)return
    setBusy(true)
    setStatus('正在校验选择并回读远端设置…')
    try {
      const result=await window.ttmuxAdvisor({host,op:'save',model:desired,revision:view.revision})
      show(result)
      setStatus(result.supported?'已保存并回读远端用户默认值':result.reason)
    } catch {
      setView(undefined)
      setStatus('保存结果未确认，请重新读取远端设置')
    } finally {setBusy(false)}
  }
  return <section aria-label="远端 Claude Advisor">
    <h3>远端 Claude Advisor</h3>
    <div className="settings-group">
      <div className="settings-line"><div>启用 Advisor <small>{host?host+' · 共用此配置的 Claude 会话默认值':'请选择远端 SSH 主机'}</small></div>
        <button type="button" className="settings-switch" role="switch" aria-label="启用远端 Advisor" aria-checked={enabled}
          disabled={!editable || (!view?.snapshot && !enabled && !choices.length)}
          onClick={()=>{if(view?.snapshot && !enabled)void loadOptions(true);else setEnabled(v=>!v)}}/></div>
      <div className="settings-line"><label htmlFor="advisor-model">顾问模型</label>
        <select id="advisor-model" value={model} disabled={!view?.supported || busy || !enabled} onChange={e=>setModel(e.target.value)}>
          {!model && <option value="">{view?.snapshot?'尚未选择':'暂无可选模型'}</option>}
          {model && !choices.includes(model) && <option value={model}>{model}（已保存）</option>}
          {choices.map(key=><option key={key} value={key}>{key}</option>)}
        </select></div>
      <div className="settings-line flex-wrap py-2"><div className="min-w-0 flex-1 break-words"><small>{view?.scope}</small>
        {view?.native && <small>CLI {view.version} 读回 · {view.native}</small>}</div>
        <div className="settings-control flex flex-wrap gap-2"><button type="button" disabled={!host || busy} onClick={()=>void loadOptions()}>{view?.snapshot?'读取可选模型':'重新读取'}</button>
          <button type="button" disabled={!editable || desired===view?.model || (enabled && !choices.includes(model))}
            onClick={()=>void apply()}>应用到远端</button></div></div>
    </div>
    {view?.supported && !choices.length && <p>远端原生菜单只允许关闭，请核对模型白名单。</p>}
    {view?.supported && view.model && ['opus','sonnet','fable'].includes(view.model) && !choices.includes(view.model) &&
      <p>已保存的模型不在远端当前允许的顾问模型列表中。</p>}
    <p role="status">{status}</p>
    {host && <p className="text-xs text-text-muted">项目或启动参数可覆盖用户默认值。实际调用取决于主模型和账号权限，并消耗顾问模型的用量。</p>}
  </section>
}
