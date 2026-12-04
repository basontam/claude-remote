import { messageSource } from './AppNotice'
import { paintMeter, createSlosh, meterBand } from './glass'
import React, { useEffect, useState, useRef, useCallback } from 'react'
import { type BallEventLike } from './useBallStateMachine'
import { useRemoteQuota } from './useRemoteQuota'
import { contextPercent, rawContextPercent } from './contextPercent'
import {formatQuotaPercent,quotaIsCurrent,quotaMaxAge,quotaPeriods,type LocalQuotaMode,type LocalQuotaProvider,type LocalQuotaReading} from '../../shared/remoteQuota'
import {remoteQuotaDisplay,remoteQuotaHint} from '../utils/remoteQuotaDisplay'
import {quotaPanelSize} from '../../shared/ballLayout'

interface ClaudeState {
  source?: 'local' | 'remote'
  sessionId?: string | null
  model?: string | null
  isWorking?: boolean
  contextTokens: number
  contextLimit: number
  hookUsedPercentage?: number | null
  currentTool?: string | null
  outputTokens?: number
  todos?: { content: string; status: string }[]
  host?: string
}

interface ApprovalRequest {
  id: number
  tool: string
  toolInput: any
  hookEvent?: string
  timestamp: number
  silent?: boolean
}

interface BallSettings {
  dark?:boolean
  shape?: 'A' | 'B'
  doNotDisturb: boolean
  dndStart?: string
  dndEnd?: string
  clickThrough: boolean
  size: 64 | 96 | 128
  dndActiveNow: boolean
}

interface ServiceQuotaRow {
  period:string
  label:string
  remaining?:number
  status?:string
  details?:string
}

const localProviders=['antigravity','codex'] as const

export default function FloatingBallApp() {
  const [states, setStates] = useState<Record<number, ClaudeState>>({})
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([])
  const [showPopup, setShowPopup] = useState(false)
  const [customInput, setCustomInput] = useState('')
  // B1：非审批事件（error / done）
  const [dock,setDock]=useState<{edge:string,open:boolean}|null>(null)
  const [layout,setLayout] = useState<{x?:number;y?:number;size?:number;along?:number;macFree?:boolean;panelLeft?:boolean;region?:{x:number;y:number;width:number;height:number}}>({})
  useEffect(() => {
    const fb = (window as any).floatingBall
    fb.onDock((edge:string|null,open:boolean) => setDock(edge ? {edge,open} : null))
    fb.onLayout(setLayout)
  }, [])
  const [reading,setReading] = useState<BallEventLike[]>([])
  const [index,setIndex] = useState(0)
  const viewed = reading[index]
  function openDetail(rows:BallEventLike[], i:number) {
    if (!rows[i]) return
    setReading(rows); setIndex(i); setShowSessions(false); setShowPopup(false)
  }
  const [ballEvents, setBallEvents] = useState<BallEventLike[]>([])
  // B1：多审批时用户当前查看的是第几条
  const [approvalIndex, setApprovalIndex] = useState(0)
  // B4：设置
  const [settings, setSettings] = useState<BallSettings>({
    doNotDisturb: false, clickThrough: false, size: 64, dndActiveNow: false,
  })
  const ballSize = layout.size ?? settings.size
  useEffect(()=>{document.documentElement.style.colorScheme=settings.dark?'dark':'light'},[settings.dark])
  useEffect(() => {
    if (!settings.doNotDisturb || !settings.dndStart || !settings.dndEnd) return
    let timer: ReturnType<typeof setTimeout>
    let active = true
    const check = () => { timer = setTimeout(async () => {
      const next = await (window as any).floatingBall.getSettings()
      if (active) { setSettings(next); check() }
    }, 60000-Date.now()%60000) }
    check()
    return () => { active = false; clearTimeout(timer) }
  },[settings.doNotDisturb,settings.dndStart,settings.dndEnd])
  // B5：hover 迷你会话面板
  const [showSessions, setShowSessions] = useState(false)
  // 主窗口当前活跃的 pane；悬浮球优先显示它的会话
  const [activePaneId, setActivePaneId] = useState<number | null>(null)
  const cloud=useRemoteQuota(showSessions && !viewed && !(showPopup && pendingApprovals.length))
  const [material,setMaterial]=useState<'glass'|'solid'|'contrast'>('glass')
  useEffect(()=>{
    const contrast=matchMedia('(forced-colors: active), (prefers-contrast: more)')
    const transparency=matchMedia('(prefers-reduced-transparency: reduce)')
    const update=()=>setMaterial(contrast.matches?'contrast':transparency.matches?'solid':'glass')
    update()
    contrast.addEventListener('change',update)
    transparency.addEventListener('change',update)
    return ()=>{contrast.removeEventListener('change',update);transparency.removeEventListener('change',update)}
  },[])
  const hoverTimerRef = useRef<number | null>(null)

  const canvas = useRef<HTMLCanvasElement>(null)
  const delta = useRef({x:0,y:0})
  const wakeWater = useRef(() => {})
  const ballWrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const fb = (window as any).floatingBall
    fb?.onStateUpdate((s: Record<number, ClaudeState>) => setStates(s))
    fb?.onMoved((dx:number,dy:number)=>{delta.current.x+=dx;delta.current.y+=dy || 0;wakeWater.current()})
    fb?.onApprovalNew((approval: ApprovalRequest) => {
      setPendingApprovals(prev => [...prev, approval])
    })
    fb?.onApprovalCount((count: number, ids: number[]) => {
      setPendingApprovals(prev => prev.filter(approval => ids.includes(approval.id)))
      if (count === 0) setShowPopup(false)
    })
    // 未读角标跟随主进程；已打开的详情序列保留读过的页。
    let disposed = false
    let received = false
    const stopEvents = fb?.onBallEvents((rows: BallEventLike[]) => {
      received = true
      setBallEvents(rows)
      setReading(current => current.length ? [...current, ...rows.filter(row => !current.some(page => page.id === row.id))] : current)
    })
    void fb?.getEvents().then((rows: BallEventLike[]) => {
      if (!disposed && !received) setBallEvents(rows)
    }).catch(console.error)
    let lastDetail = 0
    const stopDetails = fb?.onDetail(async (event: BallEventLike) => {
      const request = ++lastDetail
      const rows: BallEventLike[] = await fb.getEvents()
      if (disposed || request !== lastDetail) return
      if (!rows.some(row => row.id === event.id)) rows.push(event)
      rows.sort((a,b) => a.id-b.id)
      openDetail(rows, rows.findIndex(row => row.id === event.id))
    })
    // B4：设置
    fb?.getSettings?.().then((s: BallSettings) => { if (s) setSettings(s) }).catch(() => {})
    fb?.onSettings?.((s: BallSettings) => { if (s) setSettings(s) })
    let paneChanged = false
    fb?.onActivePane?.((id: number) => { paneChanged = true; setActivePaneId(id) })
    fb?.getActivePane?.().then((id: number | null) => { if (!paneChanged) setActivePaneId(id) }).catch(() => {})
    return () => { disposed = true; stopEvents?.(); stopDetails?.() }
  }, [])

  // 多审批时索引越界保护（其他会话被外部清空的情况）
  useEffect(() => {
    if (approvalIndex >= pendingApprovals.length) setApprovalIndex(0)
  }, [pendingApprovals.length, approvalIndex])

  const activeSessions = Object.values(states).filter(s => s.sessionId)
  const currentSession = activePaneId == null ? undefined : states[activePaneId]
  const context = currentSession?.sessionId ? currentSession : null
  const used = rawContextPercent(context)
  const shown = contextPercent(context)
  const contextLabel = shown == null ? '当前会话上下文待回传' : '当前会话上下文已用 '+shown+'%'
  const localTime = (time:number) => new Date(time).toLocaleString('zh-CN',{hour12:false})
  const [quotas,setQuotas]=useState<Partial<Record<LocalQuotaProvider,LocalQuotaReading>>>({})
  const [localNow,setLocalNow]=useState(Date.now)
  const [refreshing,setRefreshing]=useState(false)
  const refreshBusy=useRef(false)
  const refreshSerial=useRef(0)
  const dragStart=useRef<{x:number;y:number}|null>(null)
  const dragged=useRef(false)
  const receiveLocal=useCallback((provider:LocalQuotaProvider,value:LocalQuotaReading)=>{
    setQuotas(prev=>({...prev,[provider]:value}))
    setLocalNow(Date.now())
  },[])
  const readLocal=useCallback(async(provider:LocalQuotaProvider,mode:LocalQuotaMode,serial:number)=>{
    const fb = (window as any).floatingBall
    const value=await (fb.quota(provider,mode) as Promise<LocalQuotaReading>).catch(()=>null)
    if(serial!==refreshSerial.current)return
    receiveLocal(provider,value && Array.isArray(value.windows)?value:{sampledAt:null,windows:[],reason:'额度读取失败'})
  },[receiveLocal])
  useEffect(()=>{
    const off=(window as any).floatingBall.onQuotaUpdated?.(receiveLocal)
    const serial=refreshSerial.current
    for(const provider of localProviders)void readLocal(provider,'snapshot',serial)
    return ()=>off?.()
  },[readLocal,receiveLocal])
  const refreshQuotas=useCallback(async(manual=false)=>{
    if(refreshBusy.current)return
    refreshBusy.current=true
    setRefreshing(true)
    const serial=++refreshSerial.current
    const mode=manual?'manual':'refresh'
    try{
      await Promise.all(localProviders.map(provider=>readLocal(provider,mode,serial)))
    }finally{
      refreshBusy.current=false
      if(serial===refreshSerial.current)setRefreshing(false)
    }
  },[readLocal])
  const refreshOnOpen=useRef(refreshQuotas)
  refreshOnOpen.current=refreshQuotas
  useEffect(()=>{
    if(showSessions)void refreshOnOpen.current()
  },[showSessions])
  useEffect(()=>{
    const deadlines=Object.values(quotas).flatMap(value=>{
      if(!value.sampledAt)return []
      return [value.sampledAt+quotaMaxAge,...value.windows.map(w=>(w.resetsAt??0)*1000)]
    })
    const next=Math.min(...deadlines.filter(at=>at>localNow))
    if(!Number.isFinite(next))return
    const timer=setTimeout(()=>setLocalNow(Date.now()),Math.max(1,next-Date.now()+1))
    return ()=>clearTimeout(timer)
  },[quotas,localNow])
  useEffect(()=>()=>{if(hoverTimerRef.current)clearTimeout(hoverTimerRef.current);++refreshSerial.current},[])
  const shape = settings.shape || (localStorage.getItem('ball-shape') === 'B' ? 'B' : 'A')
  useEffect(() => {
    const channel = new BroadcastChannel('ttmux-ball-sources')
    channel.onmessage = e => {
      if (e.data !== 'open') return
      void (window as any).floatingBall.showSources()
      setReading([]); setShowPopup(false); setShowSessions(true)
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.quota-rows')?.focus({preventScroll:true}))
    }
    return () => channel.close()
  }, [])
  useEffect(()=>{
    const surface = canvas.current
    if (!surface || dock) return
    let frame = 0, last = 0
    const water = createSlosh(), reduce = matchMedia('(prefers-reduced-motion: reduce)')
    const draw = () => paintMeter(surface, !!settings.dark, 0, reduce.matches ? {angle:0,ripple:0} : water, used, material, shown)
    const tick = (now:number) => {
      frame = 0
      const dt = Math.min(.08, (now-last)/1000)
      water.advance(dt, delta.current.x/ballSize, delta.current.y/ballSize)
      delta.current = {x:0,y:0}; last = now
      draw()
      if (water.moving && !document.hidden && !reduce.matches) frame = requestAnimationFrame(tick)
    }
    wakeWater.current = () => {
      if (document.hidden || reduce.matches || material !== 'glass' || shape !== 'A' || used == null || used === 0 || used === 100) {
        delta.current = {x:0,y:0}
        return
      }
      if (!frame) { last = performance.now()-1000/120; frame = requestAnimationFrame(tick) }
    }
    delta.current = {x:0,y:0}
    draw()
    reduce.addEventListener('change',draw)
    return () => { cancelAnimationFrame(frame); wakeWater.current = () => {}; reduce.removeEventListener('change',draw) }
  },[used,shown,material,ballSize,settings.dark,shape,!!dock])
  const panelKind: 'approval' | 'sessions' | 'event' | null =
    showPopup && pendingApprovals.length > 0 ? 'approval'
    : viewed ? 'event'
    : showSessions ? 'sessions'
    : null
  const quotaRowCount=quotaPeriods.length+(quotas.antigravity?.windows.length||1)+(quotas.codex?.windows.length||1)
  const quotaPanelHeight=Math.min(quotaPanelSize.maxHeight,175+quotaRowCount*28+Math.min(activeSessions.length,4)*48)

  // ─── 拖动保护 ───
  //
  // 根因（"球拖不动/一拖就弹回"的修复）：
  // 鼠标移入球 300ms 后 hover 逻辑会展开会话面板 → resize(true) → setBounds。
  // 而按住球拖动期间任何程序性 setBounds 都会被 Windows 视为窗口被外部改写，
  // 直接终止系统的拖动会话 —— 拖到一半窗口突然扩大/移位，拖动被打断。
  // 因此按住（含拖动）期间冻结一切窗口尺寸变更，松开后再补跑。
  const [pointerDown, setPointerDown] = useState(false)
  // ref 镜像（同步写）：handleMouseEnter 的 setTimeout 闭包里要读最新值，
  // 不能依赖 useEffect 镜像（绘制后才生效，闭包里会读到旧值）
  const pointerDownRef = useRef(false)
  const setPointerDownState = (v: boolean) => {
    pointerDownRef.current = v
    setPointerDown(v)
  }

  const endDrag = () => {
    if (!dragStart.current) return
    dragStart.current = null
    setPointerDownState(false)
    ;(window as any).floatingBall.drag('end')
  }

  // drag 区域的 pointerup 可能被系统拖动接管而不派发到元素，
  // 用 window 级监听兜底，保证按住状态一定会被清除
  useEffect(() => {
    const up = endDrag
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [])

  useEffect(() => {
    const fb = (window as any).floatingBall
    if (!fb?.resize) return
    // 按住/拖动期间冻结窗口尺寸（见上方"拖动保护"注释）。
    // pointerDown 进入依赖：松开后 effect 自动重跑，补上此刻应有的面板状态。
    if (pointerDown) return
    if (!panelKind) { fb.resize(false); return }

    const sizes = {
      approval: { w: 270, h: pendingApprovals.length > 1 ? 200 : 165 },
      sessions: { w: quotaPanelSize.width, h: quotaPanelHeight },
      event: { w: 294, h: 185 },
    }
    fb.resize(true, sizes[panelKind])
  }, [panelKind, pendingApprovals.length, quotaPanelHeight, settings.size, pointerDown])

  const detailRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (panelKind !== 'event' || !viewed || (dock && !dock.open)) return
    detailRef.current?.focus({preventScroll:true})
    void (window as any).floatingBall.resolveEvent(viewed.id).catch(console.error)
  }, [viewed?.id, panelKind, dock?.open])

  // ─── 弹窗自动隐藏（10秒无操作）───
  useEffect(() => {
    if (!showPopup || pendingApprovals.length === 0) return
    const timer = setTimeout(() => setShowPopup(false), 10000)
    return () => clearTimeout(timer)
  }, [showPopup, pendingApprovals])

  const handleClick = () => { if (dock) { setReading([]); setShowSessions(v => !v) } else (window as any).floatingBall?.focusMain() }
  const handleBadgeClick = (e:React.MouseEvent) => {
    e.stopPropagation()
    openDetail(ballEvents,0)
  }

  // B4：右键菜单
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    ;(window as any).floatingBall?.showMenu?.()
  }

  // B5：hover 300ms 后展开迷你会话面板
  const handleMouseEnter = () => {
    if(hoverTimerRef.current)window.clearTimeout(hoverTimerRef.current)
    if(pointerDownRef.current || showPopup || viewed)return
    if(showSessions){void refreshQuotas();return}
    if(dock){void (window as any).floatingBall.dockHover(true);return}
    hoverTimerRef.current=window.setTimeout(()=>{if(!pointerDownRef.current)setShowSessions(true)},150)
  }

  const handleMouseLeave = () => {
    if(hoverTimerRef.current)window.clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current=window.setTimeout(()=>{
      setShowSessions(false)
      if(dock && !pointerDownRef.current && !viewed && !showPopup)void (window as any).floatingBall.dockHover(false)
    },180)
  }

  // B1：审批操作统一走当前查看的那一条（支持多会话切换）
  const currentApproval = pendingApprovals[approvalIndex] || pendingApprovals[0]

  const consumeApproval = useCallback((id: number) => {
    setPendingApprovals(prev => {
      const next = prev.filter(a => a.id !== id)
      if (next.length === 0) setShowPopup(false)
      return next
    })
    setApprovalIndex(0)
  }, [])

  const respond = useCallback((response: string) => {
    const cur = pendingApprovals[approvalIndex] || pendingApprovals[0]
    if (!cur) return
    ;(window as any).floatingBall?.respondApproval(cur.id, response)
    consumeApproval(cur.id)
  }, [pendingApprovals, approvalIndex, consumeApproval])

  const handleApprove = useCallback(() => respond('allow'), [respond])
  const handleAlwaysAllow = useCallback(() => respond('always_allow'), [respond])
  const handleDeny = useCallback(() => { respond('deny'); setCustomInput('') }, [respond])

  const handleCustomSend = useCallback(() => {
    if (!customInput.trim()) return
    respond(customInput.trim())
    setCustomInput('')
  }, [customInput, respond])

  // 保留原有的复杂审批降级路径（hook 回退到终端原生 UI）
  const handleDismissToMain = useCallback(() => {
    const cur = pendingApprovals[approvalIndex] || pendingApprovals[0]
    if (!cur) return
    ;(window as any).floatingBall?.dismissToMain(cur.id)
    consumeApproval(cur.id)
  }, [pendingApprovals, approvalIndex, consumeApproval])

  const badgeCount = ballEvents.length
  const PANEL_BG='var(--panel)'
  const TEXT_MAIN='var(--ink)'
  const TEXT_DIM='var(--muted)'
  const direct=cloud.reading
  const remoteRows:ServiceQuotaRow[]=quotaPeriods.map(([period,label])=>{
    const {remaining,text,details}=remoteQuotaDisplay(direct,period,cloud.now,true,'remaining')
    return {period,label,remaining,status:text,details}
  })
  const quotaGroups=[{name:'远端 Claude',provider:'claude',host:direct?.host,rows:remoteRows,
    reason:direct?.status!=='unavailable' && remoteRows.some(row=>row.remaining==null)?remoteQuotaHint:null},
    ...localProviders.map(provider=>{
      const quota=quotas[provider], at=quota?.sampledAt
      const rows:ServiceQuotaRow[]=quota?.windows.map(w=>({period:w.period,
        label:[w.group,w.period].filter(Boolean).join(' · '),
        remaining:at && quotaIsCurrent(at,w.resetsAt,localNow)?w.remaining:undefined,
        status:'已过期',details:[quota?.cached && '缓存 · 账号待复核',at && '采样 '+localTime(at),
          w.resetsAt?'重置 '+localTime(w.resetsAt*1000):'重置时间未返回'].filter(Boolean).join(' · '),
      }))??[]
      return {provider,name:provider==='codex'?'ChatGPT / Codex':'Antigravity',host:quota?.cached && rows.length?'缓存 · 账号待复核':undefined,rows,
        reason:rows.length?null:quota?.reason||(refreshing?'读取中…':'暂无额度缓存')}
    })]
  const quotaRows=<section aria-label="三项服务额度" tabIndex={-1} className="quota-rows">
    <div className="quota-title"><strong className="quota-heading">服务剩余额度</strong>
      <button className="quota-refresh" disabled={refreshing} onClick={()=>{void cloud.read('manual');void refreshQuotas(true)}}>{refreshing?'刷新中…':'刷新额度'}</button></div>
    {quotaGroups.map(({name,provider,host,rows,reason})=><div className="quota-group" key={provider} data-provider={provider}>
      <div className="quota-line"><b>{name}</b>{host && <small className="quota-host" title={host}>{host}</small>}</div>
      {rows.map(({label,period,remaining,status,details},index)=><div className="quota-entry" key={period+index}
        data-period={period} title={details}>
        <div className="quota-line"><span>{label}</span><span className={remaining==null?'quota-status':'quota-remaining'} data-exhausted={remaining===0}>
          {remaining==null?status:'剩余 '+formatQuotaPercent(remaining)}
        </span></div>
        {remaining!=null && <div className="quota-track" role="meter" aria-label={name+' '+label+' 剩余额度'}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} aria-valuetext={'剩余 '+formatQuotaPercent(remaining)}
          data-tone={meterBand(100-remaining)}><i style={{width:remaining+'%'}}/></div>}
      </div>)}
      {reason && <small className="quota-status">{reason}</small>}
    </div>)}
  </section>
  const vertical = dock?.edge === 'left' || dock?.edge === 'right'
  const length = Math.round(ballSize*.7+48)
  const anchorStyle: React.CSSProperties = dock ? {
    [dock.edge]:0, [vertical ? 'top' : 'left']:layout.along || 0,
    width: vertical ? (dock.open ? 24 : 4) : length, height: vertical ? length : (dock.open ? 24 : 4),
  } : {left:layout.x || 0, top:layout.y || 0, width:ballSize, height:ballSize}
  const regionStyle: React.CSSProperties = dock ? {inset:2, [dock.edge]:26} : layout.region ? {
    left:layout.region.x, top:layout.region.y, width:layout.region.width, height:layout.region.height,
  } : {visibility:'hidden'}
  function closePanel() {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    setReading([]); setShowPopup(false); setShowSessions(false)
    if (dock) requestAnimationFrame(() => void (window as any).floatingBall.dockHover(false))
  }
  return (
    <div className="ball-root" style={{visibility: (dock ? layout.along == null : layout.x == null) ? 'hidden' : undefined}}
      data-mac-free={layout.macFree} data-dark={!!settings.dark} data-material={material} onMouseEnter={handleMouseEnter} onMouseLeave={handleMouseLeave}
      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); closePanel() } }}>
      <div className="ball-region" style={regionStyle} data-left={layout.panelLeft}>
      {panelKind === 'sessions' && (
        <div
          style={{
            width: '100%', maxHeight:'98%',overflowY:'auto',scrollbarWidth:'thin',boxSizing:'border-box', background: PANEL_BG,
            borderRadius: 14, padding: '8px 10px',
            boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
            ['WebkitAppRegion' as any]: 'no-drag',
          }}
        >
          <div style={{ color: TEXT_DIM, fontSize: 10, marginBottom: 6 }}>
            {quotaRows}
            {pendingApprovals.length > 0 && <button onClick={() => setShowPopup(true)}>待处理请求（{pendingApprovals.length}）</button>}
            <button style={{color:TEXT_DIM,background:'transparent',border:0,padding:'5px 0 0',cursor:'pointer',fontSize:11}} onClick={()=>{const next=shape==='A'?'B':'A';void (window as any).floatingBall.setSetting('ballShape',next);localStorage.setItem('ball-shape',next)}}>切换{shape==='A'?'环形':'水位'}</button>
          </div>
          {Object.entries(states)
            .filter(([, s]) => s.sessionId)
            .slice(0, 4)
            .map(([paneId, s]) => {
              const pct = contextPercent(s)
              const rawPct = rawContextPercent(s)
              const busy = !!(s.isWorking || s.currentTool)
              const todos = s.todos || []
              const doneCount = todos.filter(t => t.status === 'completed').length
              return (
                <div
                  key={paneId}
                  onClick={() => (window as any).floatingBall?.focusPane?.(Number(paneId))}
                  style={{
                    display: 'flex', flexDirection: 'column', gap: 3,
                    padding: '5px 6px', borderRadius: 8, cursor: 'pointer',
                    background: 'rgba(255,255,255,0.04)', marginBottom: 4,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{
                      width: 6, height: 6, borderRadius: 3, flexShrink: 0,
                      background: busy ? '#d97756' : 'rgba(255,255,255,0.25)',
                    }} />
                    <span style={{ color: TEXT_MAIN, fontSize: 10, fontFamily: 'monospace', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {s.model || `pane ${paneId}`}{s.host ? ` @${s.host}` : ''}
                    </span>
                    {Number(paneId) === activePaneId && (
                      <span style={{ color: TEXT_DIM, fontSize: 9, flexShrink: 0 }}>当前</span>
                    )}
                    <span style={{ color: TEXT_DIM, fontSize: 10 }}>{pct == null ? '上下文待回传' : '上下文已用 '+pct+'%'}</span>
                  </div>
                  {/* 迷你水位条 */}
                  <div style={{ height: 3, borderRadius: 2, background: 'rgba(255,255,255,0.1)', overflow: 'hidden' }}>
                    <div style={{
                      width: `${rawPct ?? 0}%`, height: '100%',
                      background: meterBand(rawPct)==='red' ? '#ef4444' : meterBand(rawPct)==='orange' ? '#eab308' : '#10b981',
                    }} />
                  </div>
                  <span style={{ color: TEXT_DIM, fontSize: 9, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.currentTool
                      ? `⚙ ${s.currentTool}`
                      : todos.length > 0
                        ? `${doneCount}/${todos.length} todos`
                        : '空闲'}
                  </span>
                </div>
              )
            })}
        </div>
      )}

      {panelKind === 'event' && viewed && <section className="ball-card message-reader" ref={detailRef} tabIndex={-1} aria-label="通知详情"
        onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault(); openDetail(reading,index+(e.key === 'ArrowLeft' ? -1 : 1))
        } }}>
        <header>Claude Remote 通知<button className="notice-close" aria-label="关闭详情" onClick={closePanel}>×</button></header>
        <small>{messageSource(viewed)} · {new Date(viewed.timestamp).toLocaleTimeString('zh-CN')}</small>
        <h3>{viewed.title}</h3><p>{viewed.detail}</p>
        {viewed.approvalId && pendingApprovals.some(a => a.id === viewed.approvalId) &&
          <button onClick={() => {setApprovalIndex(pendingApprovals.findIndex(a => a.id === viewed.approvalId));setShowPopup(true)}}>处理请求</button>}
        {reading.length > 1 && <footer><span>{index+1} / {reading.length}</span><div>
          <button disabled={!index} aria-label="上一条" onClick={()=>openDetail(reading,index-1)}>‹</button>
          <button disabled={index+1 >= reading.length} aria-label="下一条" onClick={()=>openDetail(reading,index+1)}>›</button>
        </div></footer>}
      </section>}

      {/* ── 审批面板（球左侧）── */}
      {panelKind === 'approval' && currentApproval && (
        <div style={{
          width: '100%', maxHeight:'100%', overflow:'auto',
          background: PANEL_BG,
          borderRadius: 16,
          padding: '10px 12px',
          boxShadow: '0 4px 16px rgba(0,0,0,0.7)',
          ['WebkitAppRegion' as any]: 'no-drag',
        }}>
          {/* B1：多个审批时的会话切换条 —— 不用回主窗就能逐个处理 */}
          {pendingApprovals.length > 1 && (
            <div style={{ display: 'flex', gap: 4, marginBottom: 8, flexWrap: 'wrap' }}>
              {pendingApprovals.map((a, i) => (
                <button
                  key={a.id}
                  onClick={() => setApprovalIndex(i)}
                  style={{
                    padding: '2px 7px', borderRadius: 10, border: 'none', cursor: 'pointer',
                    background: i === approvalIndex ? TEXT_MAIN : 'var(--soft)',
                    color: i === approvalIndex ? PANEL_BG : TEXT_MAIN,
                    fontSize: 9, fontWeight: 600,
                  }}
                  title={a.tool}
                >
                  {i + 1}
                </button>
              ))}
              <span style={{ color: TEXT_DIM, fontSize: 9, alignSelf: 'center', marginLeft: 2 }}>
                {approvalIndex + 1}/{pendingApprovals.length}
              </span>
            </div>
          )}

          {/* 工具名 + 命令摘要 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}>
            <span style={{ color: '#d4915c', fontSize: 11, fontFamily: 'monospace', fontWeight: 500 }}>
              {currentApproval.tool}
            </span>
            {getToolSummary(currentApproval) && (
              <span style={{ color: TEXT_DIM, fontSize: 11, fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {getToolSummary(currentApproval)}
              </span>
            )}
          </div>

          {isComplexApproval(currentApproval) ? (
            /* 复杂审批：提示回到终端处理 */
            <>
              <div style={{ color: TEXT_DIM, fontSize: 11, marginBottom: 8, lineHeight: 1.4 }}>
                需要在终端中确认
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button onClick={handleDismissToMain} style={{
                  padding: '5px 12px', borderRadius: 20, border: 'none', cursor: 'pointer',
                  background: TEXT_MAIN, color: PANEL_BG,
                  fontSize: 11, fontWeight: 500,
                }}>回到 App</button>
              </div>
            </>
          ) : (
            /* 简单审批：Deny / Always / Allow + 自定义输入 */
            <>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button onClick={handleDeny} style={{
                  padding: '5px 10px', borderRadius: 20, border: 'none', cursor: 'pointer',
                  background: 'rgba(255,255,255,0.1)', color: TEXT_MAIN,
                  fontSize: 11, fontWeight: 500,
                }}>Deny</button>
                <button onClick={handleAlwaysAllow} style={{
                  padding: '5px 10px', borderRadius: 20, border: 'none', cursor: 'pointer',
                  background: 'rgba(255,255,255,0.2)', color: TEXT_MAIN,
                  fontSize: 11, fontWeight: 500,
                }}>Always</button>
                <button onClick={handleApprove} style={{
                  padding: '5px 10px', borderRadius: 20, border: 'none', cursor: 'pointer',
                  background: TEXT_MAIN, color: PANEL_BG,
                  fontSize: 11, fontWeight: 500,
                }}>Allow</button>
              </div>
              <div style={{ display: 'flex', gap: 4, marginTop: 8 }}>
                <input
                  value={customInput}
                  onChange={e => setCustomInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) handleCustomSend() }}
                  placeholder="Type something..."
                  style={{
                    flex: 1, padding: '4px 8px', borderRadius: 12,
                    background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)',
                    color: TEXT_MAIN, fontSize: 11, outline: 'none',
                  }}
                />
                <button onClick={handleCustomSend} style={{
                  padding: '4px 8px', borderRadius: 12, border: 'none', cursor: 'pointer',
                  background: 'rgba(255,255,255,0.15)', color: TEXT_DIM,
                  fontSize: 11, fontWeight: 500,
                }}>Send</button>
              </div>
            </>
          )}
        </div>
      )}

      </div>
      <div ref={ballWrapRef} className="ball-anchor" style={anchorStyle} data-open={dock?.open} data-edge={dock?.edge}
        onContextMenu={handleContextMenu}>
        <button className="ball-control" aria-label={dock ? '边缘上下文条' : '上下文悬浮球'} data-open={dock?.open}
          title={contextLabel+(currentSession?.host ? ' · '+currentSession.host : '')}
          onFocus={e => { if (e.currentTarget.matches(':focus-visible')) handleMouseEnter() }}
          onClick={() => {if(!dragged.current)handleClick();dragged.current=false}}
        onPointerDown={e=>{
          if(e.button!==0)return
          dragStart.current={x:e.screenX,y:e.screenY};dragged.current=false
          e.currentTarget.setPointerCapture(e.pointerId)
          setPointerDownState(true);(window as any).floatingBall.drag('start',{x:e.screenX,y:e.screenY})
        }}
        onPointerMove={e=>{
          const start=dragStart.current
          if (start && !(e.buttons & 1)) { endDrag(); return }
          if(start && Math.hypot(e.screenX-start.x,e.screenY-start.y)>3){dragged.current=true;setShowSessions(false);setShowPopup(false);setReading([]);(window as any).floatingBall.drag('move',{x:e.screenX,y:e.screenY})}
        }}
        onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
      >
        {dock ? <span className="edge-track" aria-label={contextLabel} data-tone={meterBand(used)} data-pending={used == null} style={{
          '--fill': (used ?? 0)/100,
        } as React.CSSProperties}>{used != null && <i />}</span> :
          <canvas ref={canvas} data-px={ballSize} data-kind={shape} data-tone={meterBand(used)} width={ballSize} height={ballSize}
            style={{width:ballSize,height:ballSize}} aria-label={contextLabel}/>}
        </button>
        {/* B4：免打扰时的小月亮标记 */}
        {settings.dndActiveNow && !dock && (
          <div style={{
            position: 'absolute', bottom: 1, left: 1, zIndex: 10,
            fontSize: 9, lineHeight: 1, opacity: 0.75,
            ['WebkitAppRegion' as any]: 'no-drag',
          }} title="免打扰中：只显示角标，不弹审批卡">🌙</div>
        )}

        {badgeCount > 0 && (!dock || dock.open) && <button className="ball-badge" data-ball-action
          aria-label={badgeCount+' 条未读通知，查看详情'} onClick={handleBadgeClick}>
          {badgeCount > 99 ? '99+' : badgeCount}
        </button>}
      </div>
    </div>
  )
}

// ─── B6：面板配色常量（原先散落写死 '#000'，集中管理便于后续接主题）───


type BallGlow = 'idle' | 'working' | 'approval' | 'alert' | 'celebrate'

function getToolSummary(approval: ApprovalRequest): string {
  const input = approval.toolInput
  if (typeof input === 'string') return input.slice(0, 80)
  if (!input || typeof input !== 'object') return ''
  // Bash: show command
  if (input.command) return input.command.slice(0, 80)
  // Write/Edit/Read: show file path
  if (input.file_path) return input.file_path
  // Grep: show pattern
  if (input.pattern) return `/${input.pattern}/`
  // fallback: first string value
  const firstVal = Object.values(input).find(v => typeof v === 'string' && v.length > 0)
  return typeof firstVal === 'string' ? firstVal.slice(0, 80) : ''
}

// 复杂审批判断：PermissionRequest 类型可以用 Allow/Deny 处理；
// 其他类型（如 Notification、多选确认等）需要回到主界面操作。
// 三层检测，无需穷举工具名：
//   1. hookEvent 不是 PermissionRequest（如 Notification）
//   2. 工具名是 AskUserQuestion（已知交互式工具）
//   3. 结构检测：toolInput 含 question 或 options 字段 → 交互式，非权限请求
function isComplexApproval(approval: ApprovalRequest): boolean {
  if (approval.hookEvent !== 'PermissionRequest') return true
  if (approval.tool === 'AskUserQuestion') return true
  const input = approval.toolInput
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    if ('question' in input || 'options' in input) return true
  }
  return false
}

function getWaterColor(status: 'normal' | 'warning' | 'critical'): string {
  switch (status) {
    case 'warning': return '#eab308'
    case 'critical': return '#ef4444'
    default: return '#10b981'
  }
}

function getGlowColor(status: BallGlow): string {
  switch (status) {
    case 'working': return '#d97756'    // 螃蟹原色
    case 'approval': return '#c4583a'   // 加深螃蟹色
    case 'alert': return '#ef4444'      // B2：错误 —— 红
    case 'celebrate': return '#10b981'  // B2：完成 —— 绿
    default: return '#e8825a'
  }
}
