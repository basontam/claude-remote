import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react'
import type {BrowserRequest, BrowserTarget} from './BrowserActions'
import Icon from './WorkbenchIcon'
import {isClaudeSignIn} from '../../shared/claudeAuth'

type HtmlTarget = Extract<BrowserTarget, {kind:'html'}>
interface BrowserTab {
  id: number
  src: string
  url: string
  title: string
  loading?: boolean
  back?: boolean
  forward?: boolean
  html?: HtmlTarget
  error?: string
}
interface Props {
  url: string
  requests?: readonly BrowserRequest[]
  onConsumed?: (through:number)=>void
}

const HOMEPAGE = 'about:blank'
const ZOOM_KEY = 'ttmux.browser.zoom'
const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0]
const toolButton='h-7 min-w-7 px-1 flex items-center justify-center text-text-muted hover:text-text-primary disabled:opacity-30 rounded hover:bg-sidebar-hover'

function webUrl(value:string) {
  try {
    const u=new URL(value)
    return u.protocol==='http:' || u.protocol==='https:' ? u.href : undefined
  } catch { return undefined }
}
function page(id:number,url=HOMEPAGE,html?:HtmlTarget):BrowserTab {
  return {id, src:url, url, title:html?.title || '新标签页', html}
}
function release(id:string){ void window.ttmux?.browser?.releasePreview(id).catch(()=>{}) }

function TabGuest({tab,active,zoom,guests,update}:{
  tab:BrowserTab;active:boolean;zoom:number;guests:Map<number,Electron.WebviewTag>;update:(id:number,patch:Partial<BrowserTab>)=>void
}) {
  const ref=useRef<HTMLWebViewElement>(null)
  const {id,html}=tab
  const isolated=!!html
  useLayoutEffect(()=>{
    const guest=ref.current as Electron.WebviewTag
    guests.set(id,guest)
    const sync=()=>{
      try {
        const url=guest.getURL(),title=guest.getTitle()
        update(id,{loading:guest.isLoading(),...(!isolated && {back:guest.canGoBack(),forward:guest.canGoForward(),...(url && {url}),...(title && {title})})})
      } catch { /* A guest is unavailable until its first dom-ready. */ }
    }
    const ready=()=>{guest.setZoomFactor(zoom);sync()}
    const start=()=>update(id,{loading:true,error:undefined})
    const fail=(e:Electron.DidFailLoadEvent)=>{if(e.isMainFrame && e.errorCode!==-3)update(id,{error:e.errorDescription || '页面加载失败',loading:false})}
    const response=(e:Electron.DidFrameNavigateEvent)=>{
      if(isolated && e.isMainFrame && e.httpResponseCode>=400)update(id,{error:e.httpResponseCode===410?'预览已失效，请从原会话重新打开':`无法读取交付物（${e.httpResponseCode}）`})
    }
    guest.addEventListener('did-frame-navigate',response)
    guest.addEventListener('dom-ready',ready)
    guest.addEventListener('did-start-loading',start)
    guest.addEventListener('did-stop-loading',sync)
    guest.addEventListener('did-navigate',sync)
    guest.addEventListener('did-navigate-in-page',sync)
    guest.addEventListener('page-title-updated',sync)
    guest.addEventListener('did-fail-load',fail)
    try { guest.setZoomFactor(zoom) } catch { /* dom-ready applies it for new guests. */ }
    return ()=>{
      guests.delete(id)
      guest.removeEventListener('did-frame-navigate',response)
      guest.removeEventListener('dom-ready',ready)
      guest.removeEventListener('did-start-loading',start)
      guest.removeEventListener('did-stop-loading',sync)
      guest.removeEventListener('did-navigate',sync)
      guest.removeEventListener('did-navigate-in-page',sync)
      guest.removeEventListener('page-title-updated',sync)
      guest.removeEventListener('did-fail-load',fail)
    }
  },[id,isolated,guests,update,zoom])
  return <webview ref={ref} partition={html?.preview.partition || 'persist:ttmux-browser'}
    webpreferences={isolated?'sandbox=yes,contextIsolation=yes,javascript=no,nodeIntegration=no':undefined}
    // @ts-expect-error Electron uses attribute presence; React 18 drops unknown boolean attributes.
    allowpopups={isolated?undefined:'true'} src={tab.src}
    style={{position:'absolute',inset:0,width:'100%',height:'100%',display:active?'flex':'none'}}/>
}

export default function BrowserPane({url:initialUrl,requests,onConsumed}:Props){
  const [tabs,setTabs]=useState(()=>[page(1,webUrl(initialUrl) || HOMEPAGE)])
  const tabList=useRef(tabs),nextId=useRef(2),lastSeq=useRef(-1)
  const [activeTabId,setActiveTabId]=useState(1),selected=useRef(1)
  const [inputUrl,setInputUrl]=useState(tabs[0].url)
  const address=useRef<HTMLInputElement>(null)
  const [zoom,setZoom]=useState(()=>Number(localStorage.getItem(ZOOM_KEY)) || 1)
  const guests=useRef(new Map<number,Electron.WebviewTag>()).current
  const active=tabs.find(t=>t.id===activeTabId) || tabs[0]

  const replaceTabs=useCallback((next:BrowserTab[])=>{tabList.current=next;setTabs(next)},[])
  const select=useCallback((tab:BrowserTab)=>{
    selected.current=tab.id;setActiveTabId(tab.id);setInputUrl(tab.html?.title || tab.url)
    address.current?.setCustomValidity('')
  },[])
  const update=useCallback((id:number,patch:Partial<BrowserTab>)=>{
    const prev=tabList.current.find(t=>t.id===id)
    if(!prev)return
    replaceTabs(tabList.current.map(t=>t.id===id?{...t,...patch}:t))
    if(selected.current===id && !prev.html && patch.url && patch.url!==prev.url)setInputUrl(patch.url)
  },[replaceTabs])
  const openTarget=useCallback((target?:BrowserTarget)=>{
    const html=target?.kind==='html'?target:undefined
    const url=target?.kind==='web'?webUrl(target.url):html?.preview.url || HOMEPAGE
    if(!url)return
    const found=target && tabList.current.find(t=>html?t.html?.identity===html.identity:!t.html && webUrl(t.url)===url)
    if(found){
      if(html && found.html){
        if(found.error && found.html.preview.id!==html.preview.id){
          const renewed=page(nextId.current++,url,html)
          replaceTabs(tabList.current.map(t=>t.id===found.id?renewed:t));select(renewed);release(found.html.preview.id);return
        }
        if(found.html.preview.id!==html.preview.id)release(html.preview.id)
        update(found.id,{html:{...found.html,showSource:html.showSource}})
      }
      select(found);return
    }
    const tab=page(nextId.current++,url,html)
    const first=tabList.current[0]
    const reuseEmpty=target && tabList.current.length===1 && !first.html && first.url===HOMEPAGE && first.src===HOMEPAGE
    replaceTabs(reuseEmpty?[tab]:[...tabList.current,tab]);select(tab)
  },[replaceTabs,select,update])

  useLayoutEffect(()=>{
    let through:number|undefined
    for(const request of requests || []){
      if(request.seq<=lastSeq.current)continue
      if(request.target)openTarget(request.target)
      else address.current?.focus({preventScroll:true})
      lastSeq.current=through=request.seq
    }
    if(through!==undefined)onConsumed?.(through)
  },[requests,onConsumed,openTarget])

  const mounted=useRef(false)
  useLayoutEffect(()=>{
    mounted.current=true
    return ()=>{
      mounted.current=false
      // StrictMode replays mount effects synchronously; revoke only after a real unmount.
      queueMicrotask(()=>{if(!mounted.current)for(const t of tabList.current)if(t.html)release(t.html.preview.id)})
    }
  },[])
  useEffect(()=>window.ttmux?.browser?.onOpenTab(({guestId,url})=>{
    if(!Number.isInteger(guestId) || !webUrl(url))return
    for(const t of tabList.current){
      if(t.html)continue
      try { if(guests.get(t.id)?.getWebContentsId()!==guestId)continue } catch { continue }
      openTarget({kind:'web',url});return
    }
  }),[guests,openTarget])
  useEffect(()=>{localStorage.setItem(ZOOM_KEY,String(zoom))},[zoom])
  const closeTab=(id:number)=>{
    const old=tabList.current.find(t=>t.id===id)
    if(!old)return
    const remaining=tabList.current.filter(t=>t.id!==id)
    if(!remaining.length)remaining.push(page(nextId.current++))
    replaceTabs(remaining)
    if(id===selected.current)select(remaining[remaining.length-1])
    if(old.html)release(old.html.preview.id)
  }
  const navigate=(value:string)=>{
    if(active.html)return
    const text=value.trim()
    if(!text)return
    const url=webUrl(text) || (text===HOMEPAGE ? HOMEPAGE
      : /^[\w.-]+:\d+(?:\/|$)/.test(text) ? webUrl(`http://${text}`)
      : /^[a-z][a-z\d+.-]*:|^(?:[~/]|\\)/i.test(text) ? undefined
      : text.includes('.') && !/\s/.test(text) ? webUrl(`https://${text}`)
      : `https://www.bing.com/search?q=${encodeURIComponent(text)}`)
    if(!url){address.current?.setCustomValidity('请输入 HTTP(S) 网页地址；本地 HTML 请从文件面板打开。');address.current?.reportValidity();return}
    if(isClaudeSignIn(new URL(url))){
      setInputUrl(active.url)
      void window.ttmux.url.openExternal(url)
      return
    }
    if(active.src===url){try{void guests.get(active.id)?.loadURL(url).catch(()=>{})}catch{}}
    update(active.id,{src:url,url,error:undefined});setInputUrl(url)
  }
  return <div className="absolute inset-0 flex flex-col bg-term-bg">
    <div className="h-9 flex items-center bg-sidebar-bg border-b border-border-subtle overflow-x-auto flex-shrink-0">
      {tabs.map(tab=><div key={tab.id} className={'group flex items-center gap-1 px-2 h-full border-r border-border-subtle max-w-[200px] min-w-[100px] '+(tab.id===active.id?'bg-term-bg text-text-primary':'text-text-muted hover:bg-sidebar-hover')}>
        <button className="flex flex-1 min-w-0 items-center gap-1" type="button" aria-pressed={active.id===tab.id} onClick={()=>select(tab)} title={tab.title}>
          <span className={tab.loading?'animate-spin':''}><Icon name={tab.loading?'reload':tab.html?'lock':'orb'}/></span><span className="text-xs truncate">{tab.title}</span>
        </button>
        <button type="button" onClick={()=>closeTab(tab.id)} aria-label={'关闭标签：'+tab.title} className="text-xs text-text-muted hover:text-text-primary opacity-0 group-hover:opacity-100 focus:opacity-100">×</button>
      </div>)}
      <button onClick={()=>openTarget()} className={toolButton} type="button" title="新标签页" aria-label="新标签页"><Icon name="plus"/></button>
    </div>
    <div className="h-9 flex items-center gap-1 px-2 bg-sidebar-bg border-b border-border-subtle flex-shrink-0">
      {!active.html && <>
        <button type="button" className={toolButton} onClick={()=>guests.get(active.id)?.goBack()} disabled={!active.back} title="后退" aria-label="后退"><Icon name="back"/></button>
        <button type="button" className={toolButton} onClick={()=>guests.get(active.id)?.goForward()} disabled={!active.forward} title="前进" aria-label="前进"><span className="rotate-180"><Icon name="back"/></span></button>
      </>}
      <button type="button" className={toolButton} onClick={()=>{try{guests.get(active.id)?.reload()}catch{}}} title="刷新页面" aria-label="刷新页面"><Icon name="reload"/></button>
      <input ref={address} type="text" value={inputUrl} readOnly={!!active.html}
        onChange={e=>{e.currentTarget.setCustomValidity('');setInputUrl(e.target.value)}} onKeyDown={e=>{if(e.key==='Enter')navigate(inputUrl)}} onFocus={e=>e.currentTarget.select()}
        className="min-w-0 flex-1 bg-surface text-sm text-text-primary px-2 py-1 rounded outline-none focus:ring-1 focus:ring-accent" placeholder="搜索或输入网址…" aria-label={active.html?'静态 HTML 预览':'网址'}/>
      {active.html && <button className={toolButton+' text-xs whitespace-nowrap'} type="button" onClick={active.html.showSource}>查看源码</button>}
      <div className="flex items-center text-xs bg-surface/50 rounded">
        <button type="button" className={toolButton} onClick={()=>setZoom(ZOOM_LEVELS.filter(z=>z<zoom).at(-1) ?? ZOOM_LEVELS[0])} title="缩小" aria-label="缩小">−</button>
        <button type="button" onClick={()=>setZoom(1)} title="重置缩放" aria-label="重置缩放">{Math.round(zoom*100)}%</button>
        <button type="button" className={toolButton} onClick={()=>setZoom(ZOOM_LEVELS.find(z=>z>zoom) ?? ZOOM_LEVELS[ZOOM_LEVELS.length-1])} title="放大" aria-label="放大">+</button>
      </div>
      {!active.html && <button type="button" className={toolButton} onClick={()=>{try{guests.get(active.id)?.openDevTools()}catch{}}} title="开发者工具" aria-label="开发者工具"><Icon name="sliders"/></button>}
    </div>
    <div className="flex-1 min-h-0 relative bg-white">
      {tabs.map(tab=><TabGuest key={tab.id} tab={tab} active={tab.id===active.id && !tab.error} zoom={zoom} guests={guests} update={update}/>)}
      {active.error && <div role="status" className="absolute inset-0 grid place-content-center p-4 text-sm bg-term-bg text-text-muted">{active.html?'无法加载 HTML 预览':'无法加载网页'}：{active.error}</div>}
    </div>
  </div>
}
