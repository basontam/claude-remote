import React,{useCallback,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react'
import { ProjectFilesVisible } from '../utils/projectFilesVisible'
import {BrowserActions} from './BrowserActions'
import {resolveReference,type ConversationEvent as Event,type ConversationHistoryUpdate,type Reference} from '../../shared/conversation'
import {terminalReady,type FileDirectory} from '../../shared/remoteWorkspace'
import type {PaneInfo} from '../App'
import {createPortal} from 'react-dom'
import ConversationAgents,{AgentReader,collectAgents,useAgentHistory} from './ConversationAgents'
import ConversationMarkdown from './ConversationMarkdown'
import {CopyText,linkedText} from './ChatMarkdown'
import ConversationSelection from './ConversationSelection'
import ConversationThinking from './ConversationThinking'
import ConversationTurn,{type WorkExpandSignal} from './ConversationTurn'
import {closeStreamingMarkdown} from '../utils/streamingMarkdown'
import {collectBackgroundShells,computeTurnStats,formatTurnStats,groupConversationRecords,isTurnCompleted,mergeContinuationTurns,parseLiveStatusText,summarizeWorkProcess,type BackgroundShellItem,type TurnBlock} from '../utils/conversationWork'
import {formatCompactSummaryDivider,formatLocalCommandDivider,parseLocalCommandEvent} from '../utils/localCommand'
import type {ConversationOutbox} from './ConversationOutbox'
import type {ConversationBinding} from './ConversationPolling'
import {useConversationHistory} from './useConversationHistory'
import {captureBookmark,optimisticConversationMessages,pendingConversationMessage,restoreBookmark,terminalOptimisticPrompt,type ConversationBookmark} from './ConversationTimeline'
import {savedSessionPair} from '../utils/sessionPair'
import RemoteFilesPane from './RemoteFilesPane'
import {deliveryMessage,deliveryReference,findDelivery,projectQueryPath,type DeliveryChoice,type DeliveryReference} from './fileReference'
import {remoteFileError} from '../utils/implicitPath'
import Icon from './WorkbenchIcon'
import {ClaudeMark} from './FileTypeIcon'
import ClaudeOrbitSpinner from './ClaudeOrbitSpinner'
import {filterDuplicateLiveAssistantParts,isTransientFocusPhrase,normalizeLiveFocusPhrase,reconcileTerminalPreview,splitLiveAssistantParts,type TerminalPreview} from '../utils/terminalPreview'
import type {TerminalRuntimeState} from '../utils/sessionFooter'
import type {NotchSessionStatus,NotchWorkPhase} from '../../shared/notchStatus'
import './ConversationPane.css'

type Opened={ref:Reference;source:string;kind:'file'|'dir';token:string;directoryKey:string;downloadReason?:string}
const WHEEL_IDLE_MS=240
const noOutbox=()=>undefined
const noOutboxSubscription=()=>()=>{}

function ElapsedClock({since,prefix='运行中 '}:{since?:number;prefix?:string}){
  const mountAt=useRef(since && since > 0 ? since : Date.now())
  const [now,setNow]=useState(()=>Date.now())
  useEffect(()=>{
    mountAt.current=since && since > 0 ? since : Date.now()
    setNow(Date.now())
    const timer=setInterval(()=>setNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[since])
  const sec=Math.max(1,Math.floor((now-mountAt.current)/1000))
  const m=Math.floor(sec/60), s=sec%60
  return <span className="chat-live-timer" aria-live="off">（{prefix}{String(m).padStart(2,'0')}:{String(s).padStart(2,'0')}）</span>
}

interface LiveStepItem {
  id: string
  name: string
  tag: string
  color: string
  summary: string
  detail?: string
  running: boolean
  failed: boolean
  startedAt: number
  durationMs: number
}

interface LiveAgentItem {
  key: string
  name: string
  activity?: string
  startedAt?: number
  phase: string
}

function liveToolBadge(name?: string): { tag: string; color: string } {
  const n = (name || '').trim()
  if (n === 'Bash') return { tag: '终端', color: '#4B83E8' }
  if (n === 'Read') return { tag: '读取', color: '#39966E' }
  if (n === 'Edit' || n === 'MultiEdit' || n === 'NotebookEdit') return { tag: '编辑', color: '#D4843E' }
  if (n === 'Write') return { tag: '写入', color: '#D4843E' }
  if (n === 'Grep' || n === 'Glob' || n === 'ToolSearch') return { tag: '检索', color: '#8465E0' }
  if (n === 'Agent' || n === 'Task' || n === 'TaskStop' || n === 'SendMessage') return { tag: '子智能体', color: '#D97757' }
  if (n === 'WebFetch' || n === 'WebSearch') return { tag: '联网', color: '#2F95C7' }
  if (n === 'thinking') return { tag: '思考', color: '#8E8E93' }
  return { tag: n || '处理中', color: '#D97757' }
}

function formatClockMMSS(startMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`
}

function formatStepDur(ms: number): string {
  if (!Number.isFinite(ms) || ms < 100) return ''
  if (ms < 1000) return '<1s'
  const sec = Math.round(ms / 1000)
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`
}

function describeNotchTool(name?: string, rawSummary?: string): { shortTitle: string; detail: string } {
  const n = (name || '').trim()
  const lower = n.toLowerCase()
  const summary = (rawSummary || '').replace(/\s+/g, ' ').trim()
  const baseName = summary ? (summary.split('/').filter(Boolean).pop() || summary) : ''
  if (lower === 'read') return { shortTitle: '读文件', detail: baseName ? `读取 ${baseName}` : '读取文件' }
  if (lower === 'write') return { shortTitle: '写文件', detail: baseName ? `写入 ${baseName}` : '写入文件' }
  if (lower === 'edit' || lower === 'multiedit' || lower === 'notebookedit') return { shortTitle: '编辑中', detail: baseName ? `编辑 ${baseName}` : '编辑文件' }
  if (lower === 'grep' || lower === 'glob' || lower === 'toolsearch') return { shortTitle: '搜索中', detail: summary ? `搜索 · ${summary}` : '搜索文件内容' }
  if (lower === 'websearch' || lower === 'webfetch') return { shortTitle: '联网中', detail: summary ? `检索网页 · ${summary}` : '检索网页内容' }
  if (lower === 'bash') {
    const words = summary.split(/\s+/).filter(Boolean)
    const first = (words[0] || '').toLowerCase()
    const head2 = words.slice(0, 2).join(' ').toLowerCase()
    const head3 = words.slice(0, 3).join(' ').toLowerCase()
    const isTest = ['pytest', 'jest', 'vitest'].includes(first)
      || ['npm test', 'swift test', 'cargo test', 'go test'].includes(head2)
      || ['npm run test', 'python -m pytest', 'python3 -m pytest'].includes(head3)
      || (first === 'xcodebuild' && words.includes('test'))
    if (isTest) return { shortTitle: '跑测试', detail: summary ? `运行测试 · ${summary}` : '运行测试' }
    const isBuild = first === 'xcodebuild'
      || ['swift build', 'cargo build', 'npm run build'].includes(head2)
      || head3 === 'npm run build'
    if (isBuild) return { shortTitle: '构建中', detail: summary ? `构建项目 · ${summary}` : '构建项目' }
    return { shortTitle: '执行中', detail: summary ? `终端 · ${summary}` : '执行终端命令' }
  }
  return { shortTitle: '执行中', detail: summary && summary !== n ? `${n ? n + ' · ' : ''}${summary}` : (n ? `调用 ${n}` : '正在执行工具') }
}

function LiveWorkBar({
  steps,
  activeAgents,
  activeShells,
  backgroundShellCount,
  backgroundShellLabel,
  summaryHeadline,
  failedCount,
  liveTokens,
  thinkingCount,
  activeToolName,
  activeSummary,
  activeKey,
  activeStartedAt,
  activeSubagentCount,
  subagentStartedAt,
  subagentLabel,
  onOpenTerminal,
  onSelectAgent,
  isApproval,
}: {
  steps: LiveStepItem[]
  activeAgents: LiveAgentItem[]
  activeShells: BackgroundShellItem[]
  backgroundShellCount: number
  backgroundShellLabel?: string
  summaryHeadline?: string
  failedCount: number
  liveTokens?: string
  thinkingCount: number
  activeToolName?: string
  activeSummary: string
  activeKey: string
  activeStartedAt?: number
  activeSubagentCount: number
  subagentStartedAt?: number
  subagentLabel?: string
  onOpenTerminal: () => void
  onSelectAgent?: (key: string) => void
  isApproval?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [openStepId, setOpenStepId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const lastKeyRef = useRef(activeKey)
  const cmdBaseRef = useRef<number>(
    activeStartedAt && activeStartedAt > 0 && activeStartedAt <= Date.now() + 5000
      ? Math.min(activeStartedAt, Date.now())
      : Date.now(),
  )

  useEffect(() => {
    if (activeKey !== lastKeyRef.current) {
      lastKeyRef.current = activeKey
      const now = Date.now()
      cmdBaseRef.current =
        activeStartedAt && activeStartedAt > 0 && activeStartedAt <= now + 5000 && now - activeStartedAt < 12 * 3600 * 1000
          ? Math.min(activeStartedAt, now)
          : now
      setNowMs(now)
    }
  }, [activeKey, activeStartedAt])

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const badge = liveToolBadge(activeToolName)
  const canExpand = steps.length > 0 || activeAgents.length > 0 || activeSubagentCount > 0 || activeShells.length > 0 || backgroundShellCount > 0
  const isMono = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Glob'].includes(activeToolName || '')
  const showSubagentPill = activeSubagentCount > 0 && activeToolName !== 'Agent'
  const showShellPill = backgroundShellCount > 0
  const compactMetrics = summaryHeadline && (steps.length > 0 || thinkingCount > 0) ? summaryHeadline : undefined

  return (
    <div className="chat-live-work-wrap" role="status" aria-label="Claude 实时工作状态" data-failed={failedCount > 0 ? 'true' : undefined}>
      <div
        className="chat-live-work-bar"
        data-expandable={canExpand ? 'true' : undefined}
        onClick={() => { if (canExpand) setExpanded(v => !v) }}
      >
        <ClaudeOrbitSpinner size={18} />
        <span className="chat-live-work-badge" style={{ color: badge.color }}>{badge.tag}</span>
        <span className={isMono ? 'chat-live-work-text mono' : 'chat-live-work-text'} title={activeSummary}>{activeSummary}</span>
        {showSubagentPill && (
          <span className="chat-live-work-agent-pill" title={subagentLabel ? `子智能体：${subagentLabel}` : `${activeSubagentCount} 个子智能体运行中`}>
            {activeSubagentCount > 1 ? `${activeSubagentCount} 子智能体` : '子智能体'}
          </span>
        )}
        {showShellPill && (
          <span className="chat-live-work-shell-pill" title={backgroundShellLabel ? `后台终端：${backgroundShellLabel}` : `${backgroundShellCount} 个后台终端运行中`}>
            {backgroundShellCount > 1 ? `${backgroundShellCount} 后台终端` : '后台终端'}
          </span>
        )}
        {compactMetrics ? (
          <span className="chat-live-work-metrics" title={compactMetrics}>{compactMetrics}</span>
        ) : (
          steps.length > 1 && <span className="chat-live-work-count">{steps.length}步</span>
        )}
        {failedCount > 0 && (
          <span className="chat-live-work-failed">{failedCount} 项失败</span>
        )}
        {liveTokens && (
          <span className="chat-live-work-tokens">{liveTokens}</span>
        )}
        {!isApproval && (
          <span className="chat-live-work-clock" aria-live="off">{formatClockMMSS(cmdBaseRef.current, nowMs)}</span>
        )}
        {isApproval && (
          <button type="button" className="chat-live-work-btn" onClick={e => { e.stopPropagation(); onOpenTerminal() }}>
            查看授权请求
          </button>
        )}
        {canExpand && (
          <span className="chat-live-work-chevron" data-open={expanded ? 'true' : undefined} aria-hidden="true">›</span>
        )}
      </div>
      {expanded && canExpand && (
        <div className="chat-live-steps">
          {activeAgents.length > 0 ? (
            activeAgents.map(agent => (
              <button
                key={'agent:' + agent.key}
                type="button"
                className="chat-live-step chat-live-step-agent"
                data-running="true"
                onClick={() => onSelectAgent?.(agent.key)}
                title="点击查看该子智能体详情"
              >
                <span className="chat-live-step-dot" aria-hidden="true">●</span>
                <span className="chat-live-step-badge" style={{ color: '#D97757' }}>子智能体</span>
                <span className="chat-live-step-text">
                  {agent.name}
                  {agent.activity ? ` · ${agent.activity}` : agent.phase === 'queued' ? ' · 排队中' : ' · 运行中'}
                </span>
                <span className="chat-live-step-time">{formatClockMMSS(agent.startedAt || subagentStartedAt || cmdBaseRef.current, nowMs)}</span>
                {onSelectAgent && <span className="chat-live-step-open" aria-hidden="true">查看 ›</span>}
              </button>
            ))
          ) : activeSubagentCount > 0 ? (
            <div className="chat-live-step" data-running="true">
              <span className="chat-live-step-dot" aria-hidden="true">●</span>
              <span className="chat-live-step-badge" style={{ color: '#D97757' }}>子智能体</span>
              <span className="chat-live-step-text">
                {activeSubagentCount > 1 ? `${activeSubagentCount} 个子智能体` : '子智能体'}
                {subagentLabel ? ` · ${subagentLabel}` : ' 运行中'}
              </span>
              <span className="chat-live-step-time">{formatClockMMSS(subagentStartedAt || cmdBaseRef.current, nowMs)}</span>
            </div>
          ) : null}
          {activeShells.length > 0 ? (
            activeShells.map(shell => (
              <button
                key={'shell:' + shell.key}
                type="button"
                className="chat-live-step chat-live-step-agent"
                data-running="true"
                onClick={onOpenTerminal}
                title={shell.command || shell.label}
              >
                <span className="chat-live-step-dot" aria-hidden="true">●</span>
                <span className="chat-live-step-badge" style={{ color: '#4B83E8' }}>后台终端</span>
                <span className="chat-live-step-text">{shell.label} · 运行中</span>
                <span className="chat-live-step-time">{formatClockMMSS(shell.startedAt || cmdBaseRef.current, nowMs)}</span>
                <span className="chat-live-step-open" aria-hidden="true">终端查看 ›</span>
              </button>
            ))
          ) : backgroundShellCount > 0 ? (
            <button
              type="button"
              className="chat-live-step chat-live-step-agent"
              data-running="true"
              onClick={onOpenTerminal}
              title="前往终端模式查看后台运行中的 Shell"
            >
              <span className="chat-live-step-dot" aria-hidden="true">●</span>
              <span className="chat-live-step-badge" style={{ color: '#4B83E8' }}>后台终端</span>
              <span className="chat-live-step-text">
                {backgroundShellCount > 1 ? `${backgroundShellCount} 个后台终端` : '后台终端'}
                {backgroundShellLabel ? ` · ${backgroundShellLabel}` : ' 运行中'}
              </span>
              <span className="chat-live-step-time">{formatClockMMSS(cmdBaseRef.current, nowMs)}</span>
              <span className="chat-live-step-open" aria-hidden="true">终端查看 ›</span>
            </button>
          ) : null}
          {steps.map(step => {
            const hasDetail = Boolean(step.detail)
            const detailOpen = hasDetail && openStepId === step.id
            return (
              <div key={step.id} className="chat-live-step-group">
                <div
                  className="chat-live-step"
                  data-running={step.running ? 'true' : undefined}
                  data-failed={step.failed ? 'true' : undefined}
                  data-clickable={hasDetail ? 'true' : undefined}
                  onClick={() => { if (hasDetail) setOpenStepId(cur => cur === step.id ? null : step.id) }}
                >
                  <span className="chat-live-step-dot" aria-hidden="true">
                    {step.running ? '●' : step.failed ? '✕' : '✓'}
                  </span>
                  <span className="chat-live-step-badge" style={{ color: step.running ? step.color : undefined }}>{step.tag}</span>
                  <span className="chat-live-step-text" title={step.summary}>{step.summary}</span>
                  <span className="chat-live-step-time">
                    {step.running ? formatClockMMSS(step.startedAt || cmdBaseRef.current, nowMs) : formatStepDur(step.durationMs)}
                  </span>
                </div>
                {detailOpen && (
                  <pre className="chat-live-step-detail" data-failed={step.failed ? 'true' : undefined}>{step.detail}</pre>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
function useConversation(pane:PaneInfo,visible:boolean,syncActive:boolean,onHistoryEvents?:(update:ConversationHistoryUpdate)=>void){
  const [directory,setDirectory]=useState<FileDirectory|null>(null)
  const connected=terminalReady(pane), id=pane.ptyId!
  const paneId=pane.id,session=pane.remote?.claudeSessionId,connection=pane.remoteStatus?.clientToken
  const source=useMemo<ConversationBinding>(()=>({pty:id,pane:paneId,session,connection}),[id,paneId,session,connection])
  // 重接时按远端会话保留游标，日志文件身份由后端核对；在终端模式期间保持活跃标签页后台追尾，切回零滞后。
  const history=useConversationHistory(source,JSON.stringify([pane.remote?.host,session,pane.remote?.root]),connected&&syncActive,onHistoryEvents)
  const refreshDirectory=useRef<()=>void>()
  const refresh=useCallback(()=>{history.refreshHistory();refreshDirectory.current?.()},[history.refreshHistory])

  // 目录只随已核验的目录事件、前台恢复或显式刷新重新定位。
  useEffect(()=>setDirectory(null),[id,connected,pane.remote?.root,pane.remote?.attachmentRoot,connection])
  useEffect(()=>{
    if(!connected||!visible)return
    let closed=false,reading=false,pending=false
    async function get(){
      if(closed||document.hidden)return
      if(reading){pending=true;return}
      reading=true
      try{
        const view=await window.ttmux.remote.directory(id)
        if(!closed)setDirectory(view)
      }catch{if(!closed)setDirectory(null)}
      finally{
        reading=false
        if(pending){pending=false;void get()}
      }
    }
    const refresh=()=>void get()
    const remove=window.ttmux.remote.onDirectoryChanged(pty=>{if(pty===id)refresh()})
    refreshDirectory.current=refresh
    document.addEventListener('visibilitychange',refresh)
    window.addEventListener('focus',refresh)
    refresh()
    return ()=>{
      closed=true
      refreshDirectory.current=undefined
      remove()
      document.removeEventListener('visibilitychange',refresh)
      window.removeEventListener('focus',refresh)
    }
  },[id,connected,visible,pane.remote?.root,pane.remote?.attachmentRoot,connection])
  useEffect(()=>{
    const onRefresh:EventListener=e=>{
      if((e as CustomEvent<{paneId?:number}>).detail?.paneId===paneId)refresh()
    }
    window.addEventListener('ttmux:refresh-pane',onRefresh)
    return ()=>window.removeEventListener('ttmux:refresh-pane',onRefresh)
  },[paneId,refresh])
  const creating=Boolean(pane.remoteStatus?.creating||pane.freshLaunch)
  const status=connected?history.status:pane.remoteStatus?.phase==='paused'||pane.remoteStatus?.phase==='waiting'
    ?'远端连接已断开':creating?'正在新建远端会话…':'正在恢复远端会话…'
  return {...history,status,directory,setDirectory,connected,source,refresh}
}
function findMatches(turns:Event[][],results:Map<string,Event>,query:string){
  const q=query.trim().toLowerCase()
  if(!q)return []
  return turns.flatMap(turn=>{
    const hits:string[]=[]
    for(let i=0;i<turn.length;i++){
      const e=turn[i]
      const parsed=parseLocalCommandEvent(e)
      if(parsed?.kind==='caveat')continue
      if(parsed?.kind==='command'){
        const next=turn[i+1]?parseLocalCommandEvent(turn[i+1]):null
        const output=next&&(next.kind==='stdout'||next.kind==='stderr')?next:undefined
        const afterOut=turn[i+(output?2:1)]?parseLocalCommandEvent(turn[i+(output?2:1)]):null
        const compact=afterOut?.kind==='compact'?afterOut:undefined
        const divider=formatLocalCommandDivider(parsed,output)
        if(divider&&[e.text,output?turn[i+1].text:'',divider.label,divider.detail].filter(Boolean).join('\n').toLowerCase().includes(q))hits.push(e.id)
        if(output)i++
        if(compact)i++
        continue
      }
      if(parsed?.kind==='compact'){
        const divider=formatCompactSummaryDivider(parsed)
        if(divider.label.toLowerCase().includes(q))hits.push(e.id)
        continue
      }
      if(parsed&&(parsed.kind==='stdout'||parsed.kind==='stderr')){
        const divider=formatLocalCommandDivider(undefined,parsed)
        if(divider&&[e.text,divider.label,divider.detail].filter(Boolean).join('\n').toLowerCase().includes(q))hits.push(e.id)
        continue
      }
      if([e.text,e.path,e.before,e.after,results.get(e.tool||'')?.text,
        results.get(e.tool||'')?.patch].filter(Boolean).join('\n').toLowerCase().includes(q))hits.push(e.id)
    }
    return hits
  })
}

const ASSET_WIDTH_RATIO_KEY = 'claude-remote:asset-width-ratio'

function AssetPreview({opened,pane,directory,close,inspect,fullscreen,setFullscreen}:{inspect:(r:Reference)=>void;opened:Opened;pane:PaneInfo;directory:FileDirectory;back:()=>void;close:()=>void;fullscreen:boolean;setFullscreen:React.Dispatch<React.SetStateAction<boolean>>}){
  const [preview,setPreview]=useState(false)
  const [dragging,setDragging]=useState(false)
  const asideRef=useRef<HTMLElement>(null)
  const effectiveRoot=opened.ref.root
  const previewDirectory=effectiveRoot?{...directory,root:effectiveRoot}:directory
  const segments=opened.ref.path?opened.ref.path.split('/'):[],file=opened.kind==='file'?segments.pop():undefined
  const heading=file||segments.at(-1)||previewDirectory.root?.split('/').pop()||directory.host
  const fullPath=[previewDirectory.root,opened.ref.path].filter(Boolean).join('/')
  const isTextPreview=!!file && preview && !opened.downloadReason && !/\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif|mp4|webm|mov|mkv|avi|mp3|wav|ogg|flac|m4a|aac|pdf|docx?|xlsx?|xls|pptx?|zip|tar|gz|7z|rar|dmg|exe|msi|apk|hap|ipa)$/i.test(file)

  useEffect(()=>{
    const page=asideRef.current?.closest('.terminal-page') as HTMLElement | null
    if(!page)return
    if(fullscreen){
      page.style.removeProperty('--asset-custom-width')
      return
    }
    try{
      const saved=Number(localStorage.getItem(ASSET_WIDTH_RATIO_KEY))
      if(Number.isFinite(saved)&&saved>=0.28&&saved<=0.82){
        page.style.setProperty('--asset-custom-width',`clamp(360px, ${(saved*100).toFixed(2)}cqi, calc(100cqi - 320px))`)
      }
    }catch{}
    return ()=>{
      page.style.removeProperty('--asset-custom-width')
    }
  },[fullscreen])

  const startResize=(e:React.PointerEvent<HTMLDivElement>)=>{
    if(fullscreen)return
    const page=asideRef.current?.closest('.terminal-page') as HTMLElement | null
    if(!page)return
    e.preventDefault()
    setDragging(true)
    const rect=page.getBoundingClientRect()
    let latestRatio=0.54
    const onMove=(ev:PointerEvent)=>{
      const rawWidth=rect.right-ev.clientX
      const maxWidth=Math.max(360,Math.min(rect.width*0.82,rect.width-320))
      const clamped=Math.max(360,Math.min(maxWidth,rawWidth))
      latestRatio=clamped/Math.max(1,rect.width)
      page.style.setProperty('--asset-custom-width',`${Math.round(clamped)}px`)
    }
    const onUp=()=>{
      setDragging(false)
      window.removeEventListener('pointermove',onMove)
      window.removeEventListener('pointerup',onUp)
      window.removeEventListener('pointercancel',onUp)
      const pct=`clamp(360px, ${(latestRatio*100).toFixed(2)}cqi, calc(100cqi - 320px))`
      page.style.setProperty('--asset-custom-width',pct)
      try{localStorage.setItem(ASSET_WIDTH_RATIO_KEY,String(latestRatio))}catch{}
    }
    window.addEventListener('pointermove',onMove)
    window.addEventListener('pointerup',onUp)
    window.addEventListener('pointercancel',onUp)
  }

  const resetWidth=()=>{
    const page=asideRef.current?.closest('.terminal-page') as HTMLElement | null
    page?.style.removeProperty('--asset-custom-width')
    try{localStorage.removeItem(ASSET_WIDTH_RATIO_KEY)}catch{}
  }

  useEffect(()=>{
    if(!fullscreen)return
    const onKeyDown=(e:KeyboardEvent)=>{
      if(e.key==='Escape'&&!e.defaultPrevented){
        e.preventDefault()
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown',onKeyDown)
    return ()=>window.removeEventListener('keydown',onKeyDown)
  },[fullscreen])

  return <aside ref={asideRef} className="chat-asset" data-fullscreen={fullscreen?'true':undefined} data-resizing={dragging?'true':undefined} aria-label="文件预览">
    {!fullscreen&&<div className="chat-asset-resizer" role="separator" aria-orientation="vertical" aria-label="调整预览宽度" title="拖动调整预览宽度（双击重置）" onPointerDown={startResize} onDoubleClick={resetWidth}/>}
    <header onDoubleClick={()=>setFullscreen(v=>!v)}>
      <span className="chat-asset-header-meta" title={fullPath}>
        <span className="chat-asset-header-title">{heading}</span>
      </span>
      <div className="chat-asset-header-actions">
        {!isTextPreview&&fullPath&&<CopyText value={fullPath} label="复制路径"/>}
        <button type="button" className="chat-asset-fs-btn" aria-pressed={fullscreen} aria-label={fullscreen?'退出全屏预览':'全屏预览'} title={fullscreen?'退出全屏 (Esc)':'全屏预览'} onClick={()=>setFullscreen(v=>!v)}>
          <Icon name={fullscreen?'compress':'focus'}/><span>{fullscreen?'退出全屏':'全屏'}</span>
        </button>
        <button type="button" className="chat-asset-close-btn" aria-label="关闭预览" title="关闭预览" onClick={()=>{setFullscreen(false);close()}}>×</button>
      </div>
    </header>
    <div className="chat-asset-body"><RemoteFilesPane pane={pane} target={previewDirectory} projectRoot={effectiveRoot} fullscreen={fullscreen} copyPath={fullPath} inspectFile={(path,line)=>inspect({...(effectiveRoot?{root:effectiveRoot}:{}),path,...(line?{line}:{})})}
      heading={heading}
      initialPath={segments.join('/')} initialFile={file} downloadReason={opened.downloadReason} line={opened.ref.line} previewMode={preview} onPreview={setPreview}/></div>
  </aside>
}
function recommendConflictPlan(instances: NonNullable<PaneInfo['remoteStatus']>['blockInstances']) {
  if (!instances?.length) return null
  const busy = instances.filter(i => i.status === 'busy')
  const mapped = instances.filter(i => i.target != null && !i.switched)
  const ts = (i: (typeof instances)[number]) => (typeof i.updatedAt === 'number' && Number.isFinite(i.updatedAt) ? i.updatedAt : 0)
  if (busy.length === 1) {
    const primary = busy[0]
    return {
      keepPid: primary.pid,
      terminatePids: instances.filter(i => i.pid !== primary.pid).map(i => i.pid),
      label: `保留运行中的主进程（PID ${primary.pid}），优雅结束其余进程并接回`,
    }
  }
  const maxTs = Math.max(...instances.map(ts))
  if (mapped.length === 1 && ts(mapped[0]) >= maxTs && busy.length === 0) {
    const primary = mapped[0]
    return {
      keepPid: primary.pid,
      terminatePids: instances.filter(i => i.pid !== primary.pid).map(i => i.pid),
      label: `保留受管主进程（PID ${primary.pid}），优雅结束其余冗余进程并接回`,
    }
  }
  if (busy.length === 0) {
    return {
      keepPid: 0,
      terminatePids: instances.map(i => i.pid),
      label: '优雅结束闲置冲突进程并从最新会话记录干净接回',
    }
  }
  const sorted = [...busy].sort((a, b) => (ts(b) - ts(a)) || ((b.target ? 1 : 0) - (a.target ? 1 : 0)))
  const keep = sorted[0]
  return {
    keepPid: keep.pid,
    terminatePids: instances.filter(i => i.pid !== keep.pid).map(i => i.pid),
    label: `保留最新活跃进程（PID ${keep.pid}），优雅结束其余冲突进程并接回`,
  }
}

function SessionRecoveryCard({pane,terminal}:{pane:PaneInfo;terminal:()=>void}){
  const [busy,setBusy]=useState<'continue'|'reclaim'|'resolve'|null>(null)
  const [confirmedPid,setConfirmedPid]=useState<number|null>(null)
  const [confirmResolve,setConfirmResolve]=useState(false)
  const [error,setError]=useState('')
  const status=pane.remoteStatus
  const remote=pane.remote
  const sid=remote?.claudeSessionId
  const ptyId=pane.ptyId
  const instances=status?.blockInstances
  useEffect(()=>{setConfirmedPid(null);setConfirmResolve(false);setError('');setBusy(null)},[ptyId,sid,status?.phase,status?.blockKind,status?.reason,status?.blockPids?.join(','),instances?.map(i=>i.pid).join(',')])
  if(!remote||!sid||ptyId==null||status?.phase!=='paused'||(!status.blockKind&&!status.missingTmux))return null
  const pair=savedSessionPair(remote.host,sid)??savedSessionPair(remote.host,sid.toLowerCase())
  const candidates=[pair?.remote,remote.attachmentRoot,remote.root]
  const hostDirectory=candidates.find(p=>typeof p==='string'&&(p==='/opt/claude-code/workspace'||p.startsWith('/opt/claude-code/workspace/')))
    ||candidates.find(p=>typeof p==='string'&&(p==='/workspace'||p.startsWith('/workspace/')))
    ||'/opt/claude-code/workspace'
  const pids=status.blockPids?.length?status.blockPids:[]
  const kind=status.blockKind
  const canReclaim=kind==='unmapped'&&pids.length===1&&pids[0]>1&&!!window.ttmux.remote.reclaim
  const busyExternal=kind==='unmapped'&&instances?.length===1&&instances[0].status==='busy'
  const canResolveConflict=kind==='conflict'&&pids.length>=2&&!!window.ttmux.remote.resolveConflict
  const conflictPlan=canResolveConflict?recommendConflictPlan(instances):null
  const confirming=canReclaim&&confirmedPid===pids[0]
  const badge=kind==='unmapped'?'未映射进程':kind==='conflict'?'进程冲突':kind==='uncertain'?'身份待核验':'会话已停止'
  const title=kind==='unmapped'?'远端已有该会话进程，但未映射到可接回终端'
    :kind==='conflict'?'远端存在多个同会话冲突进程'
    :kind==='uncertain'?'远端存在未识别身份的 Claude 进程'
    :'远端终端已停止，可安全恢复历史会话'
  const runContinue=async()=>{
    setBusy('continue');setError('');setConfirmedPid(null);setConfirmResolve(false)
    try{await window.ttmux.remote.continueSession(ptyId,hostDirectory)}
    catch(e){setError((e as Error)?.message||'恢复请求失败')}
    finally{setBusy(null)}
  }
  const runReclaim=async()=>{
    if(!confirming||confirmedPid===null||!window.ttmux.remote.reclaim)return
    setBusy('reclaim');setError('')
    try{
      const res=await window.ttmux.remote.reclaim(ptyId,confirmedPid,hostDirectory)
      if(!res?.ok&&res?.error)setError(res.error)
      else setConfirmedPid(null)
    }catch(e){setError((e as Error)?.message||'接管请求失败')}
    finally{setBusy(null)}
  }
  const prepareResolve=async()=>{
    if(!canResolveConflict||!window.ttmux.remote.resolveConflict)return
    if(conflictPlan){setConfirmResolve(true);return}
    setBusy('resolve');setError('')
    try{
      const res=await window.ttmux.remote.resolveConflict(ptyId,-1,[],hostDirectory)
      if(!res?.ok&&res?.error)setError(res.error)
      else setConfirmResolve(true)
    }catch(e){setError((e as Error)?.message||'核对冲突进程失败')}
    finally{setBusy(null)}
  }
  const runResolve=async()=>{
    if(!conflictPlan||!window.ttmux.remote.resolveConflict)return
    setBusy('resolve');setError('')
    try{
      const res=await window.ttmux.remote.resolveConflict(ptyId,conflictPlan.keepPid,conflictPlan.terminatePids,hostDirectory)
      if(!res?.ok&&res?.error)setError(res.error)
      else setConfirmResolve(false)
    }catch(e){setError((e as Error)?.message||'清理冲突进程失败')}
    finally{setBusy(null)}
  }
  return <section className="chat-recovery-card" data-kind={kind||'absent'} role="alert" aria-label="远端会话恢复引导">
    <div className="chat-recovery-head">
      <span className="chat-recovery-badge">{badge}</span>
      <strong>{title}</strong>
      {pids.length>0&&<small>PID {pids.join(', ')}</small>}
    </div>
    {status.reason&&<p className="chat-recovery-desc">{status.reason}</p>}
    {busyExternal&&<p className="chat-spectator-banner"><ClaudeOrbitSpinner size={15}/><span>外部客户端正在运行，已自动进入只读旁观模式；实时同步最新进度，对端空闲后将自动接管。</span></p>}
    {kind==='unmapped'&&!busyExternal&&<p className="chat-recovery-hint">如该进程属于其他已关闭终端残留的空闲进程，可先点击「重新检测并连接」尝试自动回收；若仍被拦截，可在确认无正在写入任务后点击「优雅结束残留进程并接管」。</p>}
    {kind==='conflict'&&<p className="chat-recovery-hint">通常由其他命令行终端执行 /resume 产生残留进程导致。可点击「清理冲突进程并接回」核对各进程状态，保留主进程并优雅清理闲置冗余进程。</p>}
    {!!instances?.length&&kind==='conflict'&&<ul className="chat-recovery-list">
      {instances.map(inst=>{
        const tags=[
          inst.status==='busy'?'运行中':inst.status==='idle'?'空闲':'状态未知',
          inst.canonical?'受管主终端':inst.switched?'切换残留':inst.target?'已映射终端':'未映射',
          inst.attachedClients===0||inst.detachedTmux||inst.orphan?'无终端附着':inst.quietClients?'连接静默':undefined,
        ].filter(Boolean).join(' · ')
        return <li key={inst.pid}><code>PID {inst.pid}</code> — {tags}</li>
      })}
    </ul>}
    {confirming&&<div className="chat-recovery-confirm">
      <p>确认向远端残留进程{pids.length?`（PID ${pids.join(', ')}）`:''}发送优雅退出信号（SIGTERM）并重新接回？请先确认其他终端没有正在执行写入的任务。</p>
      <div className="chat-recovery-actions"><span className="dialog-action-group">
        <button type="button" disabled={busy!==null} onClick={()=>setConfirmedPid(null)}>取消</button>
        <button type="button" className="danger" disabled={busy!==null} onClick={()=>void runReclaim()}>{busy==='reclaim'?'正在结束并接管…':'确认结束并接管'}</button></span>
      </div>
    </div>}
    {confirmResolve&&conflictPlan&&<div className="chat-recovery-confirm">
      <p>确认{conflictPlan.label}（将向 PID {conflictPlan.terminatePids.join(', ')} 发送优雅退出信号 SIGTERM）？</p>
      <div className="chat-recovery-actions"><span className="dialog-action-group">
        <button type="button" disabled={busy!==null} onClick={()=>setConfirmResolve(false)}>取消</button>
        <button type="button" className="danger" disabled={busy!==null} onClick={()=>void runResolve()}>{busy==='resolve'?'正在清理并接回…':'确认清理并接回'}</button></span>
      </div>
    </div>}
    {!confirming&&!confirmResolve&&<div className="chat-recovery-actions">
      <button type="button" className="primary" disabled={busy!==null} onClick={()=>void runContinue()}>{busy==='continue'?'正在连接…':kind?'重新检测并连接':'继续恢复会话'}</button>
      {canReclaim&&<button type="button" className="danger" disabled={busy!==null} onClick={()=>setConfirmedPid(pids[0])}>优雅结束残留进程并接管</button>}
      {canResolveConflict&&<button type="button" className="danger" disabled={busy!==null} onClick={()=>void prepareResolve()}>{busy==='resolve'?'正在核对进程…':'清理冲突进程并接回'}</button>}
      <button type="button" className="ghost" onClick={terminal}>切换到终端模式</button>
    </div>}
    {error&&<p className="chat-approval-error">{error}</p>}
  </section>
}

export default function ConversationPane({pane,terminal,visible,syncActive,heading,inspector,onHistoryEvents,outbox,livePreview,terminalRuntime,hasDockedPrompt=false,terminalBusy=false,approvalTool,hasQuestionPrompt=false,questionTitle}:{outbox?:ConversationOutbox;onHistoryEvents?:(update:ConversationHistoryUpdate)=>void;heading:string;inspector:HTMLDivElement|null;visible:boolean;syncActive?:boolean;pane:PaneInfo;terminal:()=>void;livePreview?:TerminalPreview;terminalRuntime?:TerminalRuntimeState;hasDockedPrompt?:boolean;terminalBusy?:boolean;approvalTool?:string;hasQuestionPrompt?:boolean;questionTitle?:string}){
  const {timeline,status,activity,olderError,loadingOlder,earlier,directory,setDirectory,connected,source,refresh,applyPeekPage}=useConversation(pane,visible,syncActive??visible,onHistoryEvents)
  const {records,epoch,liveCount,before}=timeline
  const official=useRef<{epoch?:number;round?:symbol;last?:Event;after?:Event}>({})
  const round=livePreview?.round
  const prior=official.current
  const after=prior.epoch===epoch?(prior.round===round?prior.after:prior.last):undefined
  useLayoutEffect(()=>{official.current={epoch,round,after,last:records.at(-1)}},[epoch,round,after,records])
  const liveParts=useMemo(()=>livePreview?reconcileTerminalPreview(livePreview,records,after):undefined,[livePreview,records,after])
  // 仅当终端因窗口 resize 产生真正空帧（livePreview.parts 为空且活跃）时保留上一帧过渡，
  // 若是被 reconcileTerminalPreview 消费归零则绝不复活，且每次返回前再次对当前 records 去重。
  const heldLive=useRef<{epoch?:number;round?:symbol;parts:NonNullable<typeof liveParts>}>({parts:[]})
  const effectiveLiveParts=useMemo(()=>{
    if(liveParts===undefined)return undefined
    if(liveParts.length>0)return liveParts
    if(
      livePreview?.active &&
      livePreview.parts.length===0 &&
      heldLive.current.epoch===epoch &&
      heldLive.current.round===round &&
      heldLive.current.parts.length>0
    ){
      return reconcileTerminalPreview({...livePreview,parts:heldLive.current.parts},records,after)
    }
    return liveParts
  },[liveParts,livePreview,records,after,epoch,round])
  useLayoutEffect(()=>{
    if(liveParts===undefined||!livePreview?.active){
      heldLive.current={epoch,round:undefined,parts:[]}
      return
    }
    if(liveParts.length>0){
      heldLive.current={epoch,round,parts:liveParts}
      return
    }
    if(livePreview.parts.length>0||heldLive.current.epoch!==epoch||heldLive.current.round!==round){
      heldLive.current={epoch,round,parts:[]}
    }
  },[liveParts,livePreview?.active,livePreview?.parts.length,epoch,round])
  const pendingItems=useSyncExternalStore(outbox?.subscribe??noOutboxSubscription,outbox?.get??noOutbox)?.items
  const head=pendingItems?.find(item=>item.cursor)??pendingItems?.[0]
  const pending=pendingConversationMessage(head,timeline,source.session)
  const optimisticMessages=useMemo(
    ()=>optimisticConversationMessages(pendingItems,timeline,source.session),
    [pendingItems,timeline,source.session],
  )
  const terminalPromptBubble=useMemo(
    ()=>connected?terminalOptimisticPrompt(livePreview,records,after,optimisticMessages,Boolean(activity||terminalBusy)):undefined,
    [connected,livePreview,records,after,optimisticMessages,activity,terminalBusy],
  )
  const optimisticKey=optimisticMessages.map(m=>`${m.id}:${m.state}`).join('|')+(terminalPromptBubble?'|tp:'+terminalPromptBubble.slice(0,40):'')
  const hasEarlier=typeof before==='number'&&before>0
  const reader=useRef<HTMLDivElement>(null)
  const root=directory?.root || pane.remote?.attachmentRoot || pane.remote?.root || '', sessionCwd=directory?.cwd || root
  const groupedRecords=useMemo(()=>groupConversationRecords(records),[records])
  const {results,snapshots,net}=groupedRecords
  const displayTurns=useMemo(()=>mergeContinuationTurns(groupedRecords),[groupedRecords])
  const turns=useMemo(()=>displayTurns.map(d=>d.turn),[displayTurns])
  const hasNewPendingUser=optimisticMessages.length>0||Boolean(terminalPromptBubble)
  const lastDisplayTurn=displayTurns.at(-1)
  const showLive=connected&&visible&&activity?.kind!=='approval'&&effectiveLiveParts!==undefined
  const liveAssistantParts=useMemo(
    ()=>showLive?filterDuplicateLiveAssistantParts(effectiveLiveParts,hasNewPendingUser?undefined:lastDisplayTurn?.turn):[],
    [showLive,effectiveLiveParts,hasNewPendingUser,lastDisplayTurn],
  )
  const {prose:liveProseParts,focus:previewFocusPhrase}=useMemo(
    ()=>splitLiveAssistantParts(liveAssistantParts),
    [liveAssistantParts],
  )
  const turnFocusPhrase=useMemo(()=>{
    if(!connected||hasNewPendingUser||!lastDisplayTurn||lastDisplayTurn.ended)return undefined
    for(let i=lastDisplayTurn.turn.length-1;i>=0;i--){
      const ev=lastDisplayTurn.turn[i]
      if(ev.kind==='assistant'&&ev.thinkingSummary&&isTransientFocusPhrase(ev.text))return normalizeLiveFocusPhrase(ev.text)
      if(ev.kind==='assistant'&&!ev.thinkingSummary&&ev.text.trim())break
    }
    return undefined
  },[connected,hasNewPendingUser,lastDisplayTurn])
  const rawLiveFocus=previewFocusPhrase||turnFocusPhrase
  const liveThinking=showLive&&livePreview?.thinking&&(livePreview.active||liveProseParts.length>0||!!rawLiveFocus)?livePreview.thinking:undefined
  const liveStatus=showLive?livePreview?.status:undefined
  const parsedLiveStatus=useMemo(()=>parseLiveStatusText(liveStatus),[liveStatus])
  const liveBody=showLive&&(liveProseParts.length>0||!!liveThinking)
  const liveBusyFallback=showLive&&!!livePreview?.active&&!liveStatus&&!activity
  const hasLivePreviewWork=showLive&&(liveBody||!!rawLiveFocus||!!liveStatus||!!livePreview?.active)
  const backgroundShells=useMemo(()=>collectBackgroundShells(records),[records])
  const activeBackgroundShells=useMemo(()=>backgroundShells.filter(s=>s.phase==='running'),[backgroundShells])
  const turnToolRefsByEvent=useMemo(()=>{
    const map=new WeakMap<Event,Reference[]>()
    if(!root)return map
    const fileTools=new Set(['Read','Write','Edit','MultiEdit','NotebookEdit'])
    for(const turn of turns){
      const refs:Reference[]=[]
      const seen=new Set<string>()
      for(const ev of turn){
        if(ev.kind==='start'&&ev.path&&fileTools.has(ev.name||'')&&results.get(ev.tool||'')?.failed!==true){
          const ref=deliveryReference(ev.path,ev.cwd||sessionCwd,root)
          if(ref?.path){
            const k=(ref.root||'')+'\0'+ref.path
            if(!seen.has(k)){seen.add(k);refs.push(ref)}
          }
        }
      }
      if(refs.length){
        for(const ev of turn){
          if(ev.kind==='assistant')map.set(ev,refs)
        }
      }
    }
    return map
  },[turns,results,root,sessionCwd])
  const messageFor=useMemo(()=>{
    const cache=new WeakMap<Event,ReturnType<typeof deliveryMessage>>()
    return (event:Event)=>{
      let message=cache.get(event)
      if(!message){message=deliveryMessage(event.text,event.cwd || sessionCwd,root,turnToolRefsByEvent.get(event));cache.set(event,message)}
      return message
    }
  },[root,sessionCwd,turnToolRefsByEvent])
  const [autoCollapse,setAutoCollapse]=useState(true)
  const [allWorkExpanded,setAllWorkExpanded]=useState(false)
  const [globalExpandSignal,setGlobalExpandSignal]=useState<WorkExpandSignal>()
  useEffect(()=>{
    let alive=true
    window.ttmux?.config?.load?.().then((cfg:any)=>{
      if(alive&&cfg&&typeof cfg.autoCollapseWorkDetails==='boolean')setAutoCollapse(cfg.autoCollapseWorkDetails)
    }).catch(()=>{})
    const onConfigUpdated=(ev:globalThis.Event)=>{
      const detail=(ev as CustomEvent<{autoCollapseWorkDetails?:boolean}>).detail
      if(detail&&typeof detail.autoCollapseWorkDetails==='boolean')setAutoCollapse(detail.autoCollapseWorkDetails)
    }
    window.addEventListener('ttmux:config-updated',onConfigUpdated)
    return ()=>{alive=false;window.removeEventListener('ttmux:config-updated',onConfigUpdated)}
  },[])
  useEffect(()=>{setAllWorkExpanded(!autoCollapse);setGlobalExpandSignal(undefined)},[epoch,autoCollapse])
  const agents=useMemo(()=>collectAgents(records),[records])
  const activeSubagentInfo=useMemo(()=>{
    let count=0
    let earliest:number|undefined
    for(const agent of agents.values()){
      if(agent.phase==='running'||agent.phase==='queued'){
        count++
        if(agent.startedAt && (earliest==null || agent.startedAt<earliest))earliest=agent.startedAt
      }
    }
    return {count,earliest}
  },[agents])
  const activeSubagentCount=activeSubagentInfo.count
  useEffect(()=>{
    window.dispatchEvent(new CustomEvent('ttmux:pane-subagents',{detail:{paneId:pane.id,count:connected?activeSubagentCount:0}}))
  },[pane.id,connected,activeSubagentCount])
  useEffect(()=>()=>{
    window.dispatchEvent(new CustomEvent('ttmux:pane-subagents',{detail:{paneId:pane.id,count:0}}))
  },[pane.id])
  const [selected,select]=useState<string|null>(null),[narrow,setNarrow]=useState(false),[drawer,setDrawer]=useState(false)
  const [agentHistoryExpanded,setAgentHistoryExpanded]=useState(false)
  const projectFilesVisible=useContext(ProjectFilesVisible)
  const openBrowser=useContext(BrowserActions)
  const currentAgent=selected?agents.get(selected):undefined
  const [fileChoices,setFileChoices]=useState<{items:(DeliveryChoice&{label:string})[];source:string;line?:number;key:string}|null>(null)
  const [searchOpen,setSearchOpen]=useState(false)
  const [query,search]=useState(''),[hit,setHit]=useState<string>(),[opened,setOpened]=useState<Opened|null>(null),[notice,setNotice]=useState('')
  const [unread,setUnread]=useState(0),[atBottom,setAtBottom]=useState(true),[searchingEarlier,setSearchingEarlier]=useState(false)
  const scroller=useRef<HTMLDivElement>(null),innerRef=useRef<HTMLDivElement>(null),follow=useRef(true),request=useRef('')
  const prevOptimisticIdsRef=useRef<Set<number>>(new Set())
  const suppressAutoLoadUntil=useRef(0)
  const observed=useRef({epoch,liveCount}),lastScroll=useRef(0),searchRun=useRef(0)
  const upwardWheel=useRef({at:-Infinity,paged:false})
  const anchor=useRef<ConversationBookmark>()
  const manualReveal=useRef(false)
  useLayoutEffect(()=>{
    const el=scroller.current, page=el?.closest<HTMLElement>('.terminal-page')
    if(!el||!page)return
    const measure=()=>{page.style.setProperty('--chat-scrollbar',(el.offsetWidth-el.clientWidth)+'px');setNarrow(page.clientWidth<=700)}
    const observer=new ResizeObserver(measure);observer.observe(el);observer.observe(page);measure()
    return ()=>{observer.disconnect();page.style.removeProperty('--chat-scrollbar')}
  },[])
  const parentScroll=useRef<{bookmark:ConversationBookmark;following:boolean}|null>(null)
  const nodes=useRef(new Map<string,HTMLElement>())
  const bottom=useCallback(()=>{
    const el=scroller.current
    if(!el)return
    el.scrollTop=el.scrollHeight
    lastScroll.current=el.scrollTop
    follow.current=true
    setAtBottom(true)
    setUnread(0)
  },[])
  const scrollToEarliestLoaded=useCallback(()=>{
    const el=scroller.current
    if(!el)return
    suppressAutoLoadUntil.current=Date.now()+900
    follow.current=false
    setAtBottom(false)
    el.scrollTo({top:0,behavior:'smooth'})
    lastScroll.current=0
  },[])
  const forceScrollToLatest=useCallback(()=>{
    select(null)
    anchor.current=undefined
    parentScroll.current=null
    follow.current=true
    bottom()
    requestAnimationFrame(()=>bottom())
  },[bottom])
  useEffect(()=>{
    const onScrollLatest=(event:globalThis.Event)=>{
      if((event as CustomEvent<{paneId?:number}>).detail?.paneId!==pane.id)return
      forceScrollToLatest()
    }
    window.addEventListener('ttmux:conversation-scroll-bottom',onScrollLatest)
    return ()=>window.removeEventListener('ttmux:conversation-scroll-bottom',onScrollLatest)
  },[pane.id,forceScrollToLatest])
  useLayoutEffect(()=>{
    const el=scroller.current, inner=innerRef.current
    if(!el||!inner)return
    const snap=()=>{
      if(follow.current && visible && !currentAgent){
        el.scrollTop=el.scrollHeight
        lastScroll.current=el.scrollTop
      }
    }
    const ro=new ResizeObserver(snap)
    ro.observe(inner)
    ro.observe(el)
    return ()=>ro.disconnect()
  },[visible,currentAgent])
  useLayoutEffect(()=>{
    const prior=observed.current
    observed.current={epoch,liveCount}
    const el=scroller.current
    if(prior.epoch!==epoch){
      follow.current=true;anchor.current=undefined;parentScroll.current=null
      prevOptimisticIdsRef.current=new Set()
      setUnread(0)
    }
    // 用户新发出消息时，无论此前停留在历史会话哪一处，都立即跳回最新对话流。
    let hasBrandNewSend=false
    const nextIds=new Set<number>()
    for(const item of optimisticMessages){
      nextIds.add(item.id)
      if(!prevOptimisticIdsRef.current.has(item.id))hasBrandNewSend=true
    }
    prevOptimisticIdsRef.current=nextIds
    if(hasBrandNewSend){
      follow.current=true
      anchor.current=undefined
      parentScroll.current=null
      setUnread(0)
      if(currentAgent)select(null)
    }
    if(!el||!visible||currentAgent){
      if(liveCount>prior.liveCount&&prior.epoch===epoch&&!follow.current)setUnread(v=>v+liveCount-prior.liveCount)
      return
    }
    if(parentScroll.current){
      const saved=parentScroll.current
      parentScroll.current=null
      follow.current=saved.following
      if(!follow.current)restoreBookmark(el,saved.bookmark,nodes.current)
    }
    if(anchor.current){
      restoreBookmark(el,anchor.current,nodes.current)
      if(manualReveal.current){
        manualReveal.current=false
        const nudge=Math.min(200,Math.round(el.clientHeight*0.35))
        if(nudge>0&&el.scrollTop>0)el.scrollTop=Math.max(0,el.scrollTop-nudge)
      }
      anchor.current=undefined
    }
    if(follow.current)bottom()
    else if(liveCount>prior.liveCount&&prior.epoch===epoch)setUnread(v=>v+liveCount-prior.liveCount)
    lastScroll.current=el.scrollTop
  },[records,epoch,liveCount,visible,currentAgent,bottom,pending?.id,optimisticKey,optimisticMessages,activity,livePreview,terminalRuntime,terminalBusy,hasDockedPrompt])
  const fileScope=useRef<symbol|null>(null)
  useLayoutEffect(()=>{
    fileScope.current=Symbol()
    if(request.current){
      void window.ttmux.remote.cancel(request.current)
      request.current=''
      setNotice(connected?'远端目录已变化，请重新选择文件':'远端目录未连接')
    }
    return ()=>{fileScope.current=null}
  },[pane.ptyId,pane.remote?.claudeSessionId,pane.remoteStatus?.clientToken,connected,root,directory?.key])
  useEffect(()=>{
    setNotice('');setOpened(null);setFileChoices(null)
    return ()=>{if(request.current)void window.ttmux.remote.cancel(request.current);request.current=''}
  },[pane.ptyId,pane.remoteStatus?.clientToken,connected,pane.remote?.attachmentRoot])
  useEffect(()=>{
    const showPanel=(event:globalThis.Event)=>{
      if((event as CustomEvent<{paneId:number}>).detail?.paneId!==pane.id)return
      const token=request.current
      request.current=''
      if(token)void window.ttmux.remote.cancel(token)
      setNotice('')
      setOpened(null);setFileChoices(null)
    }
    window.addEventListener('ttmux:project-panel',showPanel)
    return ()=>window.removeEventListener('ttmux:project-panel',showPanel)
  },[pane.id])
  const requestEarlier=useCallback((reveal=false)=>earlier(()=>{
    const el=scroller.current
    if(el&&!parentScroll.current){
      follow.current=false
      manualReveal.current=reveal
      anchor.current=captureBookmark(el)
    }
  }),[earlier])
  // 尾页可能只有子任务与检查点。找到第一段正文即停止补读，不按容器高度循环取页。
  useEffect(()=>{
    if(visible&&connected&&hasEarlier&&turns.length===0)void earlier()
  },[visible,connected,hasEarlier,before,turns.length,epoch,earlier])
  useEffect(()=>{upwardWheel.current={at:-Infinity,paged:false}},[visible,epoch])
  const pageAtStart=()=>{
    if(!visible||!connected||!hasEarlier||loadingOlder||searchingEarlier)return
    if(Date.now()<suppressAutoLoadUntil.current)return
    const wheel=upwardWheel.current
    if(performance.now()-wheel.at<WHEEL_IDLE_MS){
      if(wheel.paged)return
      wheel.paged=true
    }
    void requestEarlier()
  }
  const onWheel=(event:React.WheelEvent<HTMLDivElement>)=>{
    if(event.ctrlKey||event.shiftKey||!event.deltaY||Math.abs(event.deltaX)>=Math.abs(event.deltaY))return
    const wheel=upwardWheel.current
    if(event.deltaY>0){wheel.at=-Infinity;return}
    const now=performance.now()
    if(now-wheel.at>=WHEEL_IDLE_MS)wheel.paged=false
    wheel.at=now
    // 没有滚动空间或已到顶时，浏览器不会再派发 scroll。
    if(event.currentTarget.scrollTop<=1)pageAtStart()
  }
  const onScroll=(event:React.UIEvent<HTMLDivElement>)=>{
    const el=event.currentTarget,top=el.scrollTop
    const approachingStart=top<lastScroll.current&&top<=48&&el.scrollHeight>el.clientHeight
    lastScroll.current=top
    const nearEnd=el.scrollHeight-top-el.clientHeight<36
    follow.current=nearEnd
    setAtBottom(nearEnd)
    if(nearEnd)setUnread(0)
    if(approachingStart)pageAtStart()
  }
  const matches=useMemo(()=>findMatches(turns,results,query),[query,turns,results])
  // 历史前插只改变列表下标，选中的搜索命中仍按原事件定位。
  const activeMatch=hit&&matches.includes(hit)?hit:matches[0]
  const hitIndex=activeMatch?matches.indexOf(activeMatch):-1
  const jump=useCallback((id:string)=>{
    const el=scroller.current,node=nodes.current.get(id)
    if(!el||!node)return
    follow.current=false
    node.scrollIntoView({block:'center'})
    lastScroll.current=el.scrollTop
  },[])
  useLayoutEffect(()=>{if(activeMatch&&hit!==activeMatch)setHit(activeMatch)},[activeMatch,hit])
  useEffect(()=>{if(activeMatch)jump(activeMatch)},[activeMatch,query,jump])
  useEffect(()=>{
    searchRun.current++
    setSearchingEarlier(false)
    return ()=>{searchRun.current++}
  },[visible,epoch])
  function changeQuery(value:string){
    searchRun.current++
    setSearchingEarlier(false)
    search(value);setHit(undefined)
  }
  const searchOlder=async()=>{
    if(!query.trim()||loadingOlder||searchingEarlier)return
    const run=++searchRun.current
    const known=new Set(matches)
    setSearchingEarlier(true)
    try{
      let more=hasEarlier
      while(more&&run===searchRun.current){
        const next=await requestEarlier()
        if(!next||run!==searchRun.current)return
        const older=groupConversationRecords(next.records)
        const match=findMatches(older.turns,older.results,query).find(id=>!known.has(id))
        if(match){setHit(match);return}
        more=!!next.before
      }
    }finally{if(run===searchRun.current)setSearchingEarlier(false)}
  }
  const directoryHost=directory?.host,directoryConnection=directory?.connection
  const open=useCallback(async function openFile(ref:DeliveryReference,source:string,lookup=true,sourceKey?:string){
    const scope=fileScope.current
    if(!scope)return
    setFileChoices(null)
    if(!connected){setNotice('远端目录未连接');return}
    if(request.current)void window.ttmux.remote.cancel(request.current)
    const token=request.current=crypto.randomUUID()
    const current=()=>request.current===token && fileScope.current===scope
    setNotice('正在定位远端文件…')
    if(lookup)setOpened(null)
    try{
      for(let attempt=0;attempt<2;attempt++){
        const target=await window.ttmux.remote.directory(pane.ptyId!)
        if(!current())return
        if(!target?.root)throw Error(target?.error||'尚未取得远端目录')
        if(!root || directoryHost!==target.host || directoryConnection!==target.connection || target.key!==(sourceKey??directory?.key) ||
           resolveReference('./',root,target.root)?.path!==''){
          setDirectory(target)
          throw Error('远端目录已变化，请重新选择文件')
        }
        try{
          const fetch=(op:'inspect'|'find',path:string,projectRoot?:string)=>{
            if(!current())throw Error('已取消定位')
            return window.ttmux.remote.files(pane.ptyId!,target.key,token,op,path,0,projectRoot)
          }
          const located=await findDelivery(ref,(path,projectRoot)=>fetch('inspect',path,projectRoot),lookup&&pane.remote?(name,projectRoot)=>{
            if(target.loginFallback)throw Error('尚未定位到会话项目目录，请等待远端目录就绪后重试')
            return fetch('find',projectQueryPath(projectRoot||target.root!,ref.path,name),projectRoot)
          }:undefined)
          if(!current())return
          if('choices' in located){
            const items=located.choiceItems
              ?located.choiceItems.map((item,idx)=>({...item,label:located.choices[idx]||item.path}))
              :located.choices.map(path=>({path,label:path}))
            setFileChoices({items,source,line:ref.line,key:target.key})
            setNotice(located.complete?'项目内有多个匹配路径，请选择要打开的文件':'项目查询未完成，请从已找到的路径中选择')
            return
          }
          const {root:locatedRoot,path,info:{kind,downloadReason}}=located
          if(kind!=='file'&&kind!=='dir')throw Error('暂不支持预览此类型')
          const resolved:Reference={...(locatedRoot?{root:locatedRoot}:{}),path,line:ref.line}
          let notice=''
          if(kind==='file'&&!ref.line&&!sourceKey&&!downloadReason&&/\.html?$/i.test(path)&&openBrowser){
            try{
              const preview=await window.ttmux.browser.previewRemote(pane.ptyId!,target.key,path,locatedRoot)
              let accepted=false
              try{
                if(!current())return
                accepted=openBrowser({kind:'html',preview,title:path.split('/').at(-1)!,
                  identity:JSON.stringify([pane.id,pane.ptyId,pane.remote?.claudeSessionId,pane.remoteStatus?.clientToken,target.key,locatedRoot||target.root,path]),
                  showSource:()=>{
                    if(fileScope.current===scope)void openFile(resolved,source,false,target.key)
                    else if(fileScope.current)setNotice('文件所属会话或目录已变化，请重新选择文件')
                  },
                })
                if(accepted){setDirectory(target);setOpened(null);setNotice('');return}
              }finally{if(!accepted)void window.ttmux.browser.releasePreview(preview.id)}
              notice='内置浏览器不可用，已切换到文件预览'
            }catch(error){
              if(!current())return
              notice='无法预览 HTML 页面 · '+remoteFileError(error)
            }
          }
          setDirectory(target)
          window.dispatchEvent(new CustomEvent('ttmux:conversation-reveal',{detail:{paneId:pane.id}}))
          setOpened({kind,ref:resolved,source,token,directoryKey:target.key,downloadReason});setNotice(notice)
          break
        }catch(e){
          // 首条目录帧可能恰好在定位与读取之间到达。重新核对同一会话和项目后再读一次。
          if(attempt || !(e instanceof Error) || !e.message.includes('远端目录已切换或尚未接回'))throw e
        }
      }
    }catch(e){
      const label=ref.root?[ref.root.split('/').pop(),ref.path].filter(Boolean).join('/'):ref.path
      if(current())setNotice('无法打开远端路径 '+label+' · '+remoteFileError(e))
    }
    finally{if(request.current===token)request.current=''}
  },[connected,pane.id,pane.ptyId,pane.remote,pane.remoteStatus?.clientToken,root,directoryHost,directoryConnection,directory?.key,setDirectory,openBrowser])
  const terminalAction=useRef(terminal)
  useLayoutEffect(()=>{terminalAction.current=terminal},[terminal])
  const openTerminal=useCallback(()=>terminalAction.current(),[])
  const beforeAutoCollapse=useCallback(()=>{
    const el=scroller.current
    if(!el||follow.current)return
    anchor.current=captureBookmark(el)
  },[])
  const afterAutoCollapse=useCallback(()=>{
    const el=scroller.current
    if(!el)return
    if(follow.current){
      bottom()
    }else if(anchor.current){
      restoreBookmark(el,anchor.current,nodes.current)
      anchor.current=undefined
      lastScroll.current=el.scrollTop
    }
  },[bottom])
  // 终端权威实时态：直接来自 xterm 底部缓冲，绝不被陈旧 .jsonl 缓存中的历史计数反向劫持。
  const terminalRuntimeStatus=useMemo(
    ()=>parseLiveStatusText(terminalRuntime?.statusText),
    [terminalRuntime?.statusText],
  )
  const terminalAuthoritativeIdle=Boolean(
    connected &&
    terminalRuntime &&
    (terminalRuntime.phase==='idle'||terminalRuntime.phase==='draft') &&
    !terminalRuntime.screenBusy &&
    !terminalRuntime.backgroundRunning &&
    !(terminalRuntime.backgroundShellCount && terminalRuntime.backgroundShellCount>0),
  )
  const terminalAuthoritativeBusy=Boolean(
    connected &&
    terminalRuntime &&
    (terminalRuntime.screenBusy||terminalRuntime.phase==='busy'||terminalRuntime.backgroundRunning||(terminalRuntime.backgroundShellCount??0)>0),
  )
  const terminalAuthoritativeApproval=Boolean(connected && terminalRuntime?.phase==='approval')
  const terminalAuthoritativeQuestion=Boolean(connected && hasQuestionPrompt && !terminalRuntime?.backgroundOverlay && terminalRuntime?.phase==='menu')
  const [terminalSettledIdle,setTerminalSettledIdle]=useState(false)
  useEffect(()=>{
    if(!terminalAuthoritativeIdle || optimisticMessages.length>0){
      setTerminalSettledIdle(false)
      return
    }
    const timer=setTimeout(()=>setTerminalSettledIdle(true),850)
    return ()=>clearTimeout(timer)
  },[terminalAuthoritativeIdle,optimisticMessages.length])
  // 终端已稳定确认完全空闲（无活跃任务、无子代理提示、无后台 shell 运行提示）时，
  // 归零所有陈旧后台计数，确保工作胶囊立刻收起、本轮正确进入完成折叠态。
  const effectiveActiveBackgroundShells=terminalSettledIdle?[]:activeBackgroundShells
  const activeBackgroundShellCount=terminalSettledIdle?0:Math.max(effectiveActiveBackgroundShells.length, terminalRuntime?.backgroundShellCount??0)
  const effectiveActiveSubagentCount=terminalSettledIdle?0:activeSubagentCount
  const backgroundShellLabel=effectiveActiveBackgroundShells[0]?.label || (terminalSettledIdle?undefined:terminalRuntime?.backgroundShellLabel)
  const prevTerminalBusyRef=useRef(false)
  useEffect(()=>{
    if(terminalAuthoritativeBusy){
      prevTerminalBusyRef.current=true
      return
    }
    if(terminalAuthoritativeIdle && prevTerminalBusyRef.current){
      prevTerminalBusyRef.current=false
      window.dispatchEvent(new CustomEvent('ttmux:conversation-wake',{detail:{paneId:pane.id}}))
    }
  },[terminalAuthoritativeBusy,terminalAuthoritativeIdle,pane.id])
  const hasLiveActivity=terminalAuthoritativeBusy||(!terminalSettledIdle&&(hasLivePreviewWork||!!activity||effectiveActiveSubagentCount>0||activeBackgroundShellCount>0||(connected&&terminalBusy)))
  // Antigravity 风格原位聚焦状态：在单行胶囊内平滑更新短语，并在终端重绘间隙短暂保活，彻底消除上下跳动。
  const [stickyLiveFocus,setStickyLiveFocus]=useState<string|undefined>(undefined)
  const focusClearTimerRef=useRef<ReturnType<typeof setTimeout>>()
  const prevLiveProseCountRef=useRef(0)
  const prevFocusEpochRef=useRef(epoch)
  useEffect(()=>{
    const clearTimer=()=>{
      if(focusClearTimerRef.current){clearTimeout(focusClearTimerRef.current);focusClearTimerRef.current=undefined}
    }
    const epochChanged=epoch!==prevFocusEpochRef.current
    prevFocusEpochRef.current=epoch
    const proseIncreased=!epochChanged&&liveProseParts.length>prevLiveProseCountRef.current
    prevLiveProseCountRef.current=liveProseParts.length
    if(epochChanged||!connected||terminalSettledIdle||!hasLiveActivity||hasNewPendingUser){
      clearTimer()
      setStickyLiveFocus(rawLiveFocus&&connected&&!terminalSettledIdle&&hasLiveActivity&&!hasNewPendingUser?rawLiveFocus:undefined)
      return
    }
    if(rawLiveFocus){
      clearTimer()
      setStickyLiveFocus(rawLiveFocus)
      return
    }
    if(proseIncreased){
      clearTimer()
      setStickyLiveFocus(undefined)
      return
    }
    if(stickyLiveFocus && !focusClearTimerRef.current){
      focusClearTimerRef.current=setTimeout(()=>{
        focusClearTimerRef.current=undefined
        setStickyLiveFocus(undefined)
      },1400)
    }
    return clearTimer
  },[epoch,connected,terminalSettledIdle,hasLiveActivity,hasNewPendingUser,rawLiveFocus,liveProseParts.length,stickyLiveFocus])
  const activeLiveFocus=connected&&!terminalSettledIdle&&hasLiveActivity&&!hasNewPendingUser?(rawLiveFocus||stickyLiveFocus):undefined
  // 外部忙碌冲突时的只读旁观模式：持续只读拉取进度，并在对端空闲后自动接管
  const isBusyExternalSpectator=Boolean(
    !connected &&
    visible &&
    pane.ptyId!=null &&
    pane.remote?.claudeSessionId &&
    pane.remoteStatus?.phase==='paused' &&
    pane.remoteStatus?.blockKind==='unmapped' &&
    pane.remoteStatus?.blockInstances?.length===1 &&
    pane.remoteStatus.blockInstances[0].status==='busy',
  )
  const timelineRef=useRef(timeline)
  useLayoutEffect(()=>{timelineRef.current=timeline},[timeline])
  useEffect(()=>{
    if(!isBusyExternalSpectator || pane.ptyId==null)return
    let stopped=false
    const ptyId=pane.ptyId
    const hostDir=pane.remote?.attachmentRoot || pane.remote?.root || '/opt/claude-code/workspace'
    const tickSpectator=async()=>{
      if(stopped)return
      try{
        if(window.ttmux.remote.peekTranscript){
          const cur=timelineRef.current
          const page=await window.ttmux.remote.peekTranscript(ptyId,cur.identity,cur.offset)
          if(!stopped && page)applyPeekPage(page)
        }
        if(window.ttmux.remote.inspectSession){
          const report=await window.ttmux.remote.inspectSession(ptyId)
          if(!stopped && report){
            const readyToTakeOver=
              report.state==='active' ||
              report.state==='absent' ||
              (report.state==='unmapped' && report.instances.length===1 && report.instances[0].status==='idle')
            if(readyToTakeOver){
              await window.ttmux.remote.continueSession(ptyId,hostDir)
            }
          }
        }
      }catch{/* best-effort spectator poll */}
    }
    void tickSpectator()
    const timer=setInterval(()=>void tickSpectator(),3000)
    return ()=>{stopped=true;clearInterval(timer)}
  },[isBusyExternalSpectator,pane.ptyId,pane.remote?.attachmentRoot,pane.remote?.root,applyPeekPage])
  const fileExistsCache=useRef(new Map<string,boolean>())
  const fileExistsPending=useRef(new Set<string>())
  const [fileExistsVersion,setFileExistsVersion]=useState(0)
  const prevLiveForFiles=useRef({liveCount:0,busy:false})
  const fileExistsEpochRef=useRef(0)
  const remoteFileFilterActive=Boolean(connected&&pane.remote&&pane.ptyId&&directory?.key&&root)
  useEffect(()=>{
    fileExistsEpochRef.current+=1
    fileExistsCache.current.clear()
    fileExistsPending.current.clear()
    setFileExistsVersion(v=>v+1)
  },[pane.ptyId,directory?.key,root])
  useEffect(()=>{
    if(!remoteFileFilterActive||!directory?.key||!pane.ptyId||!root)return
    const prev=prevLiveForFiles.current
    const recheckMissing=liveCount>prev.liveCount||(prev.busy&&!hasLiveActivity)
    prevLiveForFiles.current={liveCount,busy:hasLiveActivity}
    const grouped=new Map<string,Array<{key:string;paths:string[];name:string}>>()
    const enqueued=new Map<string,{key:string;paths:string[];name:string}>()
    const enqueue=(targetRoot:string,key:string,paths:string[],name:string)=>{
      const dk=targetRoot+'\0'+key
      const existing=enqueued.get(dk)
      if(existing){
        for(const p of paths){
          if(existing.paths.length<8 && !existing.paths.includes(p))existing.paths.push(p)
        }
        return
      }
      const list=grouped.get(targetRoot)??[]
      const entry={key,paths:[...paths].slice(0,8),name}
      enqueued.set(dk,entry)
      list.push(entry)
      grouped.set(targetRoot,list)
    }
    const enqueueRef=(ref:DeliveryReference)=>{
      if(!ref.path)return
      const key=(ref.root||root)+'\0'+ref.path
      if(fileExistsPending.current.has(key))return
      const cached=fileExistsCache.current.get(key)
      if(cached===true)return
      if(cached===false&&!recheckMissing)return
      const primaryRoot=ref.root||root
      const paths=[ref.path,...(ref.alternatives||[]).filter(p=>p!==ref.path)]
      const name=ref.path.split('/').filter(Boolean).pop()||ref.path
      enqueue(primaryRoot,key,paths,name)
      if(!ref.root&&ref.siblingCandidates?.length){
        for(const sib of ref.siblingCandidates){
          if(sib.root&&sib.path){
            const sibName=sib.path.split('/').filter(Boolean).pop()||sib.path
            enqueue(sib.root,key,[sib.path],sibName)
          }
        }
      }
    }
    if(effectiveLiveParts?.length){
      for(const part of effectiveLiveParts){
        if(part.kind!=='assistant'||!part.text)continue
        for(const ref of deliveryMessage(closeStreamingMarkdown(part.text),sessionCwd,root).refs){
          enqueueRef(ref)
        }
      }
    }
    for(let t=turns.length-1;t>=0;t--){
      const turn=turns[t]
      for(let i=turn.length-1;i>=0;i--){
        const ev=turn[i]
        if(ev.kind!=='assistant')continue
        for(const ref of messageFor(ev).refs){
          enqueueRef(ref)
        }
      }
    }
    if(!grouped.size)return
    const epoch=fileExistsEpochRef.current
    const dirKey=directory.key
    const ptyId=pane.ptyId
    for(const [targetRoot,allItems] of grouped){
      const projectRootArg=targetRoot!==root?targetRoot:undefined
      for(let start=0;start<allItems.length;start+=60){
        const items=allItems.slice(start,start+60)
        for(const it of items)fileExistsPending.current.add(it.key)
        void window.ttmux.remote.files(ptyId,dirKey,crypto.randomUUID(),'exists-batch',JSON.stringify(items),0,projectRootArg)
          .then((res:{exists?:Record<string,boolean>})=>{
            for(const it of items)fileExistsPending.current.delete(it.key)
            if(fileExistsEpochRef.current!==epoch)return
            const map=res?.exists||{}
            let changed=false
            for(const it of items){
              const ok=map[it.key]===true
              const prior=fileExistsCache.current.get(it.key)
              const merged=prior===true||ok
              if(prior!==merged){
                fileExistsCache.current.set(it.key,merged)
                changed=true
              }
            }
            if(changed)setFileExistsVersion(v=>v+1)
          })
          .catch(()=>{
            for(const it of items)fileExistsPending.current.delete(it.key)
          })
      }
    }
  },[remoteFileFilterActive,directory?.key,pane.ptyId,root,sessionCwd,turns,messageFor,effectiveLiveParts,liveCount,hasLiveActivity])
  const canLinkRemoteFile=useCallback((ref:Reference)=>fileExistsCache.current.get((ref.root||root)+'\0'+ref.path)===true,[root])
  const lastTurnAlreadyEnded=Boolean(
    lastDisplayTurn &&
    isTurnCompleted({
      turn:lastDisplayTurn.turn,
      turnIndex:displayTurns.length-1,
      totalTurns:displayTurns.length,
      ended:lastDisplayTurn.ended,
      results,
      hasLiveActivity:false,
      activeSubagentCount:effectiveActiveSubagentCount,
      activeBackgroundShellCount,
    }),
  )
  // 历史会话重新接回并新发起对话时，新 user 记录尚未落盘前 turns.at(-1) 仍是旧历史轮次，
  // 绝不能沿用旧历史轮次的时间戳，否则灵动岛与工作条会瞬间显示“已工作上万分钟”。
  const liveSessionStartRef=useRef<number|undefined>(undefined)
  const prevNewPendingRef=useRef(false)
  if(hasNewPendingUser && !prevNewPendingRef.current){
    liveSessionStartRef.current=Date.now()
  }
  prevNewPendingRef.current=hasNewPendingUser
  if(hasLiveActivity || hasNewPendingUser){
    if(liveSessionStartRef.current===undefined)liveSessionStartRef.current=Date.now()
  }else if(terminalSettledIdle || !connected){
    liveSessionStartRef.current=undefined
  }
  const latestTurnStartTs=useMemo(()=>{
    if(hasNewPendingUser || !lastDisplayTurn?.turn.length || lastTurnAlreadyEnded){
      return liveSessionStartRef.current
    }
    const last=lastDisplayTurn.turn
    const lastStart=last.filter(e=>e.kind==='start'&&(!e.tool||!results.has(e.tool))).at(-1)
    const candidate=lastStart?.time || last[0]?.time
    const ts=candidate?Date.parse(candidate):NaN
    return Number.isFinite(ts)?ts:liveSessionStartRef.current
  },[hasNewPendingUser,lastDisplayTurn,lastTurnAlreadyEnded,results])
  const latestCompletedStats=useMemo(()=>{
    if(hasLiveActivity||pending||!lastDisplayTurn)return undefined
    const last=lastDisplayTurn.turn
    const prompt=last[0]
    if(!prompt)return undefined
    const done=isTurnCompleted({
      turn:last,
      turnIndex:displayTurns.length-1,
      totalTurns:displayTurns.length,
      ended:lastDisplayTurn.ended,
      results,
      hasLiveActivity,
      activeSubagentCount:effectiveActiveSubagentCount,
      activeBackgroundShellCount,
    })
    if(!done)return undefined
    return computeTurnStats(last,results,lastDisplayTurn.endTime,lastDisplayTurn.endDurationMs)
  },[hasLiveActivity,pending,lastDisplayTurn,displayTurns.length,results,effectiveActiveSubagentCount,activeBackgroundShellCount])
  // 与鸿蒙端对齐：基于 turnStats + 1.5s 空闲防抖的任务真正完成精准通知
  const wasWorkingNotifyRef=useRef(false)
  const lastNotifiedKeyRef=useRef('')
  const notifyTimerRef=useRef<ReturnType<typeof setTimeout>>()
  useEffect(()=>{
    if(hasLiveActivity||pending){
      wasWorkingNotifyRef.current=true
      if(notifyTimerRef.current){clearTimeout(notifyTimerRef.current);notifyTimerRef.current=undefined}
      return
    }
    if(!wasWorkingNotifyRef.current||hasDockedPrompt||!latestCompletedStats||!turns.length)return
    const lastTurn=turns.at(-1)!
    const lastHead=lastTurn[0]
    if(!lastHead)return
    const endKey=`${pane.remote?.claudeSessionId||pane.id}:${lastHead.id}:${latestCompletedStats.finishedAt}`
    if(endKey===lastNotifiedKeyRef.current){wasWorkingNotifyRef.current=false;return}
    if(notifyTimerRef.current)return
    const lastAssistant=[...lastTurn].reverse().find(e=>e.kind==='assistant'&&e.text.trim())
    const preview=(lastAssistant?.text||'任务已完成，点击查看结果').replace(/```[\s\S]*?```/g,' [代码] ').replace(/\s+/g,' ').trim().slice(0,90)
    const statsText=formatTurnStats(latestCompletedStats)
    notifyTimerRef.current=setTimeout(()=>{
      notifyTimerRef.current=undefined
      if(!wasWorkingNotifyRef.current)return
      wasWorkingNotifyRef.current=false
      lastNotifiedKeyRef.current=endKey
      if(!visible || document.hidden || !document.hasFocus()){
        void window.ttmux?.notify?.toast?.({
          paneId:pane.id,
          type:'done',
          title:`${heading} · 任务已完成`,
          detail:statsText?`${preview} · ${statsText}`:preview,
          sourceId:`turn-done:${endKey}`,
        }).catch(()=>{})
      }
    },1500)
  },[hasLiveActivity,pending,hasDockedPrompt,latestCompletedStats,turns,pane.id,pane.remote?.claudeSessionId,heading,visible])
  useEffect(()=>()=>{if(notifyTimerRef.current)clearTimeout(notifyTimerRef.current)},[])
  // 构造单行可展开实时工作胶囊所需的步骤明细、子智能体列表、失败计数与当前运行动作
  const liveWorkModel=useMemo(()=>{
    if(terminalSettledIdle && !hasDockedPrompt)return undefined
    const lastTurn=lastDisplayTurn?.turn
    const lastCompleted=lastDisplayTurn?isTurnCompleted({
      turn:lastDisplayTurn.turn,
      turnIndex:displayTurns.length-1,
      totalTurns:displayTurns.length,
      ended:lastDisplayTurn.ended,
      results,
      hasLiveActivity:false,
      activeSubagentCount,
      activeBackgroundShellCount,
    }):true
    const hasPendingTurnWork=Boolean(lastTurn && !lastCompleted && (lastTurn.some(e=>e.kind==='start'&&(!e.tool||!results.has(e.tool))) || hasLiveActivity))
    if(!connected||(!liveStatus&&!liveBusyFallback&&!activity&&activeSubagentCount===0&&activeBackgroundShellCount===0&&!terminalBusy&&!terminalAuthoritativeBusy&&!hasPendingTurnWork))return undefined
    const steps:LiveStepItem[]=[]
    const processBlocks:TurnBlock[]=[]
    if(lastTurn && !lastCompleted && !optimisticMessages.length && !terminalPromptBubble){
      for(const ev of lastTurn){
        if(ev.kind==='thinking'){
          processBlocks.push({type:'event',event:ev})
          continue
        }
        if(ev.kind!=='start')continue
        processBlocks.push({type:'event',event:ev})
        const res=ev.tool?results.get(ev.tool):undefined
        const badge=liveToolBadge(ev.name)
        const startTs=ev.time?Date.parse(ev.time):NaN
        const endTs=res?.time?Date.parse(res.time):NaN
        const rawDetail=(res?.text||res?.patch||'').trim()
        const detail=rawDetail?(rawDetail.length>1200?rawDetail.slice(0,1200)+'\n…':rawDetail):undefined
        steps.push({
          id:ev.id,
          name:ev.name||'工具',
          tag:badge.tag,
          color:badge.color,
          summary:(ev.text||ev.path||ev.name||'执行中').replace(/\s+/g,' ').trim(),
          ...(detail?{detail}:{}),
          running:!res,
          failed:Boolean(res?.failed),
          startedAt:Number.isFinite(startTs)?startTs:0,
          durationMs:Number.isFinite(startTs)&&Number.isFinite(endTs)&&endTs>=startTs?endTs-startTs:0,
        })
      }
    }
    const workSummary=processBlocks.length>0?summarizeWorkProcess(processBlocks,results):undefined
    const activeAgents:LiveAgentItem[]=[]
    for(const agent of agents.values()){
      if(agent.phase==='running'||agent.phase==='queued'){
        activeAgents.push({
          key:agent.key,
          name:agent.name,
          activity:agent.activity.at(-1),
          startedAt:agent.startedAt,
          phase:agent.phase,
        })
      }
    }
    const runningStep=[...steps].reverse().find(s=>s.running)
    const activeToolFromPreview=effectiveLiveParts?.slice().reverse().find(p=>p.kind==='tool')
    const firstActiveAgent=activeAgents[0]
    const isApproval=activity?.kind==='approval'&&!hasDockedPrompt
    const activeToolName=runningStep?.name || activity?.tool || activeToolFromPreview?.name || (activeSubagentCount>0&&!runningStep?'Agent':activeBackgroundShellCount>0&&!runningStep?'Bash':liveThinking?'thinking':undefined)
    const cleanStatusLabel=parsedLiveStatus.label || terminalRuntimeStatus.label
    const activeSummary=isApproval
      ?'Claude 正在等待工具授权'
      :runningStep
        ?runningStep.summary
        :cleanStatusLabel
          ?cleanStatusLabel
          :activity?.kind==='pre_tool'
            ?(activity.tool?`正在调用 ${activity.tool}`:'正在运行工具')
            :activity?.kind==='post_tool'
              ?(activity.tool?`已收到 ${activity.tool} 结果，继续处理中…`:'已收到工具结果，继续处理中…')
              :activeSubagentCount>0
                ?`${activeSubagentCount>1?`${activeSubagentCount} 个子智能体`:'子智能体'}${firstActiveAgent?.name?` · ${firstActiveAgent.name}`:' 运行中'}`
                :activeBackgroundShellCount>0
                  ?`${activeBackgroundShellCount>1?`${activeBackgroundShellCount} 个后台终端`:'后台终端'}${backgroundShellLabel?` · ${backgroundShellLabel}`:' 运行中'}`
                  :terminalRuntime?.backgroundRunning
                    ?'后台任务 / 子智能体运行中…'
                    :'Claude 正在思考 / 处理中…'
    const activeKey=`${runningStep?.id||activity?.kind||''}|${activeToolName||''}|${activeSummary}`
    const firstShellStart=effectiveActiveBackgroundShells[0]?.startedAt
    const activeStartedAt=runningStep?.startedAt || (effectiveActiveSubagentCount>0&&!runningStep?activeSubagentInfo.earliest:activeBackgroundShellCount>0&&!runningStep&&firstShellStart?firstShellStart:latestTurnStartTs)
    return {
      steps,
      activeAgents,
      activeShells:effectiveActiveBackgroundShells,
      backgroundShellCount:activeBackgroundShellCount,
      backgroundShellLabel,
      summaryHeadline:workSummary&&workSummary.totalTools>0?workSummary.headline:undefined,
      failedCount:workSummary?.failedCount??0,
      thinkingCount:workSummary?.thinkingCount??0,
      liveTokens:parsedLiveStatus.tokens || terminalRuntimeStatus.tokens,
      activeToolName,
      activeSummary,
      activeKey,
      activeStartedAt,
      subagentLabel:firstActiveAgent?.name,
      isApproval,
    }
  },[connected,liveStatus,parsedLiveStatus,terminalRuntimeStatus,terminalRuntime?.backgroundRunning,terminalSettledIdle,terminalAuthoritativeBusy,liveBusyFallback,activity,activeSubagentCount,activeSubagentInfo.earliest,activeBackgroundShells,activeBackgroundShellCount,backgroundShellLabel,terminalBusy,lastDisplayTurn,displayTurns.length,results,effectiveLiveParts,agents,hasDockedPrompt,liveThinking,latestTurnStartTs,hasLiveActivity,optimisticMessages.length,terminalPromptBubble])
  const externalSpectatorBusy=Boolean(
    pane.remoteStatus?.phase==='paused' &&
    pane.remoteStatus.blockKind==='unmapped' &&
    pane.remoteStatus.blockInstances?.length===1 &&
    pane.remoteStatus.blockInstances[0].status==='busy'
  )
  const sidebarWorking=externalSpectatorBusy||Boolean(
    connected &&
    !approvalTool &&
    !terminalAuthoritativeApproval &&
    !terminalAuthoritativeQuestion &&
    !hasQuestionPrompt &&
    (terminalAuthoritativeBusy || optimisticMessages.length>0 || (!terminalSettledIdle && activity?.kind!=='approval' && !liveWorkModel?.isApproval && (Boolean(liveWorkModel)||hasLiveActivity||Boolean(pending)||activeSubagentCount>0)))
  )
  useEffect(()=>{
    window.dispatchEvent(new CustomEvent('ttmux:pane-activity',{detail:{paneId:pane.id,working:sidebarWorking,activeSubagents:connected&&!terminalSettledIdle?activeSubagentCount:0}}))
  },[pane.id,sidebarWorking,connected,activeSubagentCount,terminalSettledIdle])
  useEffect(()=>()=>{
    window.dispatchEvent(new CustomEvent('ttmux:pane-activity',{detail:{paneId:pane.id,working:false,activeSubagents:0}}))
  },[pane.id])
  // 将会话实时工作状态同步到 macOS Boring Notch（以终端实时状态为准，切走会话模式/标签页或切后台均零滞后）
  const notchWasActiveRef=useRef(false)
  const notchFinishTimerRef=useRef<ReturnType<typeof setTimeout>>()
  const notchActionRef=useRef<{key:string;startedAt:number}>({key:'',startedAt:0})
  useEffect(()=>{
    const bridge=window.ttmux?.notch
    if(!bridge)return
    const projectName=root.split('/').filter(Boolean).pop()||pane.remote?.host||undefined
    const sessionId=pane.remote?.claudeSessionId||`pane-${pane.id}`
    const clearFinishTimer=()=>{
      if(notchFinishTimerRef.current){clearTimeout(notchFinishTimerRef.current);notchFinishTimerRef.current=undefined}
    }
    if(!connected){
      clearFinishTimer()
      if(notchWasActiveRef.current){
        notchWasActiveRef.current=false
        void bridge.clearPane(pane.id).catch(()=>{})
      }
      return
    }
    const isApprovalState=Boolean(approvalTool)||terminalAuthoritativeApproval||(!terminalSettledIdle&&(activity?.kind==='approval'||Boolean(liveWorkModel?.isApproval)))
    const isQuestionState=!isApprovalState&&(hasQuestionPrompt||terminalAuthoritativeQuestion)
    const isWorkingState=!isApprovalState&&!isQuestionState&&(terminalAuthoritativeBusy||(!terminalSettledIdle&&(Boolean(liveWorkModel)||hasLiveActivity||Boolean(pending))))
    if(isApprovalState||isQuestionState||isWorkingState){
      clearFinishTimer()
      notchWasActiveRef.current=true
      let phase:NotchWorkPhase='working'
      let shortTitle='工作中'
      let detail='Claude 正在处理任务…'
      let toolName=liveWorkModel?.activeToolName
      let toolTag=toolName?liveToolBadge(toolName).tag:undefined
      let actionKey=''
      if(isApprovalState){
        phase='approval'
        shortTitle='待审批'
        const tool=approvalTool||activity?.tool||liveWorkModel?.activeToolName
        toolName=tool
        toolTag='审批'
        detail=tool?`请求使用 ${tool}`:'Claude 正在等待工具授权'
        actionKey=`approval:${tool||''}`
      }else if(isQuestionState){
        phase='question'
        shortTitle='待选择'
        toolTag='询问'
        detail=questionTitle?questionTitle:'Claude 正在等待你的选择'
        actionKey=`question:${questionTitle||''}`
      }else if(activeBackgroundShellCount>0&&!liveWorkModel?.steps.some(s=>s.running)&&!terminalRuntime?.screenBusy&&activeSubagentCount===0){
        phase='tool'
        shortTitle=activeBackgroundShellCount>1?`${activeBackgroundShellCount}个终端`:'后台终端'
        toolName='Bash'
        toolTag='后台终端'
        detail=backgroundShellLabel
          ?`${activeBackgroundShellCount>1?`${activeBackgroundShellCount} 个后台终端 · `:''}${backgroundShellLabel}`
          :(activeBackgroundShellCount>1?`${activeBackgroundShellCount} 个后台终端运行中`:'1 个后台终端运行中')
        actionKey=`bg-shell:${activeBackgroundShellCount}:${backgroundShellLabel||''}`
      }else if((activeSubagentCount>0||terminalRuntime?.backgroundRunning)&&(!liveWorkModel?.steps.some(s=>s.running))&&(!terminalRuntime?.screenBusy||activeSubagentCount>0)){
        phase='agents'
        shortTitle=activeSubagentCount>1?`${activeSubagentCount}个代理`:'子代理'
        toolName='Agent'
        toolTag='子智能体'
        detail=liveWorkModel?.subagentLabel
          ?`${activeSubagentCount>1?`${activeSubagentCount} 个子智能体 · `:''}${liveWorkModel.subagentLabel}`
          :(activeSubagentCount>1?`${activeSubagentCount} 个子智能体协同工作中`:'子智能体运行中')
        actionKey=`agents:${activeSubagentCount}:${liveWorkModel?.subagentLabel||''}`
      }else if(liveThinking&&!liveWorkModel?.steps.some(s=>s.running)){
        phase='thinking'
        shortTitle='思考中'
        toolName='thinking'
        toolTag='思考'
        detail=parsedLiveStatus.label||terminalRuntimeStatus.label||'正在深度思考与规划步骤…'
        actionKey=`thinking:${detail.slice(0,40)}`
      }else if(liveWorkModel?.activeToolName&&liveWorkModel.activeToolName!=='thinking'){
        phase='tool'
        const desc=describeNotchTool(liveWorkModel.activeToolName,liveWorkModel.activeSummary)
        shortTitle=desc.shortTitle
        detail=desc.detail
        toolTag=liveToolBadge(liveWorkModel.activeToolName).tag
        actionKey=`tool:${liveWorkModel.activeKey}`
      }else{
        phase='working'
        shortTitle='工作中'
        toolTag='处理中'
        detail=liveWorkModel?.activeSummary||parsedLiveStatus.label||terminalRuntimeStatus.label||'Claude 正在处理任务…'
        actionKey=`working:${detail.slice(0,40)}`
      }
      const now=Date.now()
      const safeTurnStart=latestTurnStartTs&&latestTurnStartTs>0&&latestTurnStartTs<=now+5000?Math.min(latestTurnStartTs,now):now
      const candidateStart=hasNewPendingUser
        ? (liveSessionStartRef.current ?? now)
        : (liveWorkModel?.activeStartedAt || safeTurnStart)
      const validStart=candidateStart&&candidateStart>0&&candidateStart<=now+5000&&(!hasNewPendingUser||(now-candidateStart<30*60*1000))
        ? Math.min(candidateStart,now)
        : now
      if(notchActionRef.current.key!==actionKey || (hasNewPendingUser && now-notchActionRef.current.startedAt>5*60*1000)){
        notchActionRef.current={
          key:actionKey,
          startedAt:validStart,
        }
      }
      const payload:Partial<NotchSessionStatus>={
        paneId:pane.id,
        sessionId,
        title:heading,
        project:projectName,
        host:pane.remote?.host,
        phase,
        shortTitle,
        detail,
        toolName,
        toolTag,
        startedAtMs:isApprovalState||isQuestionState?undefined:notchActionRef.current.startedAt,
        turnStartedAtMs:safeTurnStart,
        stepCount:liveWorkModel?.steps.length??0,
        activeSubagents:activeSubagentCount,
        isFocused:visible,
      }
      void bridge.updateStatus(payload).catch(()=>{})
      return
    }
    if(notchWasActiveRef.current&&!notchFinishTimerRef.current){
      const statsText=latestCompletedStats?formatTurnStats(latestCompletedStats):''
      const lastTurn=turns.at(-1)
      const lastAssistant=latestCompletedStats&&lastTurn?[...lastTurn].reverse().find(e=>e.kind==='assistant'&&e.text.trim()):undefined
      const preview=(lastAssistant?.text||'')
        .replace(/```[\s\S]*?```/g,' [代码] ')
        .replace(/\[([^\]]+)\]\((?:https?:\/\/[^)]+)\)/g,'$1')
        .replace(/\$\$([\s\S]*?)\$\$/g,' $1 ')
        .replace(/\\\(([\s\S]*?)\\\)/g,'$1')
        .replace(/\\\[([\s\S]*?)\\\]/g,' $1 ')
        .replace(/\$([^$\n]{1,80})\$/g,'$1')
        .replace(/\\text\{([^{}]*)\}/g,'$1')
        .replace(/\\([%$&#_{}])/g,'$1')
        .replace(/\\(?:times|cdot)/g,'×')
        .replace(/\\approx/g,'≈')
        .replace(/\\leq?/g,'≤')
        .replace(/\\geq?/g,'≥')
        .replace(/\\pm/g,'±')
        .replace(/[*_`~#]+/g,'')
        .replace(/\s+/g,' ')
        .trim()
        .slice(0,68)
      const finishDetail=statsText
        ?(preview?`${preview} · ${statsText}`:`回合已结束 · ${statsText}`)
        :(preview||'回合已结束，点击查看结果')
      // 若终端权威状态已稳定确认空闲（已等待 850ms），缩短结束防抖至 500ms，切回/后台零滞后。
      const finishDelayMs=terminalSettledIdle?500:1500
      notchFinishTimerRef.current=setTimeout(()=>{
        notchFinishTimerRef.current=undefined
        if(!notchWasActiveRef.current)return
        notchWasActiveRef.current=false
        notchActionRef.current={key:'',startedAt:0}
        void bridge.updateStatus({
          paneId:pane.id,
          sessionId,
          title:heading,
          project:projectName,
          host:pane.remote?.host,
          phase:'finished',
          shortTitle:'已结束',
          detail:finishDetail,
          toolTag:'已完成',
          turnStartedAtMs:latestTurnStartTs,
          stepCount:lastTurn?lastTurn.filter(e=>e.kind==='start').length:0,
          activeSubagents:0,
          isFocused:visible,
        }).catch(()=>{})
      },finishDelayMs)
    }
  },[connected,pane.id,pane.remote?.claudeSessionId,pane.remote?.host,root,heading,visible,approvalTool,hasQuestionPrompt,questionTitle,activity,liveWorkModel,hasLiveActivity,pending,activeSubagentCount,activeBackgroundShellCount,backgroundShellLabel,hasNewPendingUser,liveThinking,liveStatus,parsedLiveStatus,terminalRuntime,terminalRuntimeStatus,terminalAuthoritativeApproval,terminalAuthoritativeQuestion,terminalAuthoritativeBusy,terminalSettledIdle,latestTurnStartTs,latestCompletedStats,turns])
  useEffect(()=>()=>{
    if(notchFinishTimerRef.current)clearTimeout(notchFinishTimerRef.current)
    void window.ttmux?.notch?.clearPane?.(pane.id)?.catch?.(()=>{})
  },[pane.id])
  const toggleAllWorkDetails=useCallback(()=>{
    setAllWorkExpanded(prev=>{
      const nextOpen=!prev
      setGlobalExpandSignal(cur=>({seq:(cur?.seq??0)+1,open:nextOpen}))
      return nextOpen
    })
  },[])
  const hasWorkTurns=useMemo(
    ()=>turns.some(t=>t.some(e=>e.kind==='thinking'||e.kind==='start')),
    [turns],
  )
  const showLiveWorkBar=Boolean(liveWorkModel&&!(liveWorkModel.isApproval&&hasDockedPrompt))
  const lastTurnIdx=displayTurns.length-1
  const lastTurnActive=lastTurnIdx>=0&&!isTurnCompleted({
    turn:displayTurns[lastTurnIdx].turn,
    turnIndex:lastTurnIdx,
    totalTurns:displayTurns.length,
    ended:displayTurns[lastTurnIdx].ended,
    results,
    hasLiveActivity,
    activeSubagentCount:effectiveActiveSubagentCount,
    activeBackgroundShellCount,
  })
  const lastTurnHandledByBar=showLiveWorkBar&&lastTurnActive&&!hasNewPendingUser
  const activeTurnHasClaudeHeader=lastTurnActive&&!hasNewPendingUser&&displayTurns[lastTurnIdx].turn.some(e=>e.kind==='assistant'||e.kind==='thinking'||e.kind==='start')
  // 子会话切换、未读状态和预览操作无需重新构建主会话历史。
  const renderedTurns=useMemo(()=>displayTurns.map((item,index)=>{
    const {turn,head:prompt,ended,endTime,endDurationMs,finalPhaseStartId}=item
    const next=displayTurns[index+1]?.head
    const completed=isTurnCompleted({
      turn,
      turnIndex:index,
      totalTurns:displayTurns.length,
      ended,
      results,
      hasLiveActivity,
      activeSubagentCount:effectiveActiveSubagentCount,
      activeBackgroundShellCount,
    })
    const stats=completed?computeTurnStats(turn,results,endTime,endDurationMs):undefined
    return <ConversationTurn key={prompt.id} turn={turn} next={next} root={root} connected={connected}
      ptyId={pane.ptyId ?? undefined} directoryKey={directory?.key}
      a={snapshots.get(prompt.id.split(':')[0])} b={next&&snapshots.get(next.id.split(':')[0])} live={net.get(prompt.id)}
      activeMatch={activeMatch&&turn.some(e=>e.id===activeMatch)?activeMatch:undefined}
      completed={completed} liveHandledByBar={index===lastTurnIdx&&lastTurnHandledByBar}
      endTime={endTime} finalPhaseStartId={finalPhaseStartId} turnStats={stats} autoCollapse={autoCollapse}
      globalExpandSignal={globalExpandSignal}
      onBeforeAutoCollapse={beforeAutoCollapse} onAfterAutoCollapse={afterAutoCollapse}
      canLink={remoteFileFilterActive?canLinkRemoteFile:undefined} linkVersion={fileExistsVersion}
      results={results} messageFor={messageFor} open={open} openTerminal={openTerminal} nodes={nodes.current}/>
  }),[displayTurns,results,snapshots,net,hasLiveActivity,effectiveActiveSubagentCount,activeBackgroundShellCount,lastTurnIdx,lastTurnHandledByBar,autoCollapse,globalExpandSignal,beforeAutoCollapse,afterAutoCollapse,root,messageFor,connected,pane.ptyId,directory?.key,activeMatch,open,openTerminal,remoteFileFilterActive,canLinkRemoteFile,fileExistsVersion])
  const preview=opened&&directory?.key===opened.directoryKey?opened:null
  const [assetFullscreen,setAssetFullscreen]=useState(false)
  useEffect(()=>{if(!preview||!visible)setAssetFullscreen(false)},[!!preview,visible])
  function closeAsset() {
    if(request.current)void window.ttmux.remote.cancel(request.current)
    request.current=''
    setNotice('')
    setAssetFullscreen(false)
    setOpened(null)
  }
  const filesVisible=projectFilesVisible||!!preview
  const hasAgents=agents.size>0
  const hasAgentRail=hasAgents||hasEarlier
  const useAgentDrawer=narrow
  const railVisible=hasAgentRail&&!filesVisible&&drawer
  const drawerVisible=useAgentDrawer&&railVisible
  const agentSource=currentAgent?.source
  const openAgent=useCallback((ref:Reference)=>{if(agentSource)void open(ref,agentSource)},[open,agentSource])
  const history=useAgentHistory(currentAgent,source,connected&&visible&&!drawerVisible&&!(narrow&&preview),epoch)
  const choose=useCallback((key:string|null)=>{
    if(request.current){void window.ttmux.remote.cancel(request.current);request.current='';setNotice('')}
    if(key&&!parentScroll.current&&scroller.current)parentScroll.current={bookmark:captureBookmark(scroller.current),following:follow.current}
    select(key);if(narrow)setDrawer(false)
  },[narrow])
  const rail=hasAgentRail&&<ConversationAgents agents={agents} selected={currentAgent} choose={choose} close={()=>setDrawer(false)}
    narrow={useAgentDrawer} connected={connected} expanded={agentHistoryExpanded} setExpanded={setAgentHistoryExpanded}
    earlier={hasEarlier?()=>void requestEarlier():undefined} loadingEarlier={loadingOlder||searchingEarlier}/>
  return <div className="claude-conversation" ref={reader}><section className="chat-thread" hidden={!!currentAgent}>
    <header className="chat-thread-bar" title="双击跳转到已加载的最早消息（不自动加载更多）" onDoubleClick={e=>{if((e.target as HTMLElement).closest('button'))return;scrollToEarliestLoaded()}}>
      <div className="chat-thread-meta">
        <div className="chat-tag"><i data-online={connected}/><span>{connected?'Claude Code':pane.remoteStatus?.phase==='paused'||pane.remoteStatus?.phase==='waiting'?'Claude Code 离线':pane.remoteStatus?.creating||pane.freshLaunch?'正在新建 Claude Code':'正在连接 Claude Code'}</span></div>
      </div>
      <div className="chat-search">
        {!filesVisible&&hasAgentRail&&<button type="button" className="chat-tool-icon chat-agent-toggle" aria-expanded={railVisible} aria-pressed={railVisible} aria-label={railVisible?'收起子智能体':'查看子智能体'} title={(railVisible?'收起子智能体':'查看子智能体')+(activeSubagentCount>0?`（运行中 ${activeSubagentCount} / 共 ${agents.size}）`:agents.size>0?`（${agents.size}）`:'')} data-active={connected&&activeSubagentCount>0?'true':undefined} onClick={()=>setDrawer(v=>!v)}><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="10" cy="4.2" r="2.1"/><circle cx="3.8" cy="15.5" r="2"/><circle cx="10" cy="15.5" r="2"/><circle cx="16.2" cy="15.5" r="2"/><path d="M10 6.3v7.2"/><path d="M3.8 13.5v-1.3a2.2 2.2 0 0 1 2.2-2.2h8a2.2 2.2 0 0 1 2.2 2.2v1.3"/></svg>{connected&&activeSubagentCount>0&&<i className="chat-agent-dot" aria-hidden="true"/>}</button>}
        {hasWorkTurns&&<button type="button" className="chat-tool-icon" aria-pressed={allWorkExpanded} aria-label={allWorkExpanded?'收起全部工作细节':'展开全部工作细节'} title={allWorkExpanded?'收起全部工作细节':'展开全部工作细节'} onClick={toggleAllWorkDetails}><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{allWorkExpanded?<><path d="m6 8 4-3.5L14 8"/><path d="m6 15.5 4-3.5 4 3.5"/></>:<><path d="m6 7 4 3.5L14 7"/><path d="m6 13.5 4 3.5 4-3.5"/></>}</svg></button>}
        <button type="button" className="chat-tool-icon" disabled={!connected} aria-label="刷新会话记录" title="刷新会话记录" onClick={()=>{if(pane.ptyId!=null)void window.ttmux?.remote?.detachPeers?.(pane.ptyId);refresh()}}><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2"/><path d="M16.5 3.8v3.6h-3.6"/></svg></button>
        <button type="button" className="chat-tool-icon" aria-pressed={searchOpen} aria-label="查找会话内容" title="查找会话内容" onClick={()=>{setSearchOpen(!searchOpen);changeQuery('')}}><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4.2 4.2"/></svg></button>
        <button type="button" className="chat-tool-icon" aria-label="打开内置浏览器" title="打开内置浏览器" onClick={()=>openBrowser?.()}><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><ellipse cx="10" cy="10" rx="3.2" ry="7.5"/><path d="M2.5 10h15"/></svg></button>
      </div>
    </header>
    {searchOpen&&<div className="chat-find-bar" role="search" aria-label="查找会话内容">
      <svg className="chat-find-icon" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4.2 4.2"/></svg>
      <input autoFocus type="search" aria-label="搜索当前对话" placeholder="搜索消息、命令或文件" value={query} onChange={e=>changeQuery(e.target.value)} onKeyDown={e=>{
        if(e.key==='Escape'){e.preventDefault();setSearchOpen(false);changeQuery('')}
        else if(e.key==='Enter'&&matches.length){e.preventDefault();setHit(matches[(hitIndex+(e.shiftKey?matches.length-1:1))%matches.length])}
      }}/>
      {query&&<small className="chat-find-count" aria-live="polite">{matches.length?hitIndex+1:0} / {matches.length}{!matches.length&&!hasEarlier?' · 无匹配':''}</small>}
      {query&&<div className="chat-find-nav"><button type="button" disabled={!matches.length} aria-label="上一个结果" title="上一个结果 (Shift+Enter)" onClick={()=>setHit(matches[(hitIndex+matches.length-1)%matches.length])}>↑</button><button type="button" disabled={!matches.length} aria-label="下一个结果" title="下一个结果 (Enter)" onClick={()=>setHit(matches[(hitIndex+1)%matches.length])}>↓</button></div>}
      {query&&hasEarlier&&<button type="button" className="chat-search-earlier" disabled={!connected||loadingOlder||searchingEarlier} onClick={()=>void searchOlder()}>{searchingEarlier?'正在搜索更早记录…':'搜索更早记录'}</button>}
      <button type="button" className="chat-find-close" aria-label="关闭查找" title="关闭查找 (Esc)" onClick={()=>{setSearchOpen(false);changeQuery('')}}>×</button>
    </div>}
    {(status||notice)&&<div role="status" className="chat-notice">{notice||status}
      {connected&&fileChoices?.key===directory?.key&&fileChoices?.items.map(item=><button key={(item.root||'')+'\0'+item.path} className="chat-path" onClick={()=>void open({...(item.root?{root:item.root}:{}),path:item.path,line:fileChoices.line},fileChoices.source,false)}>{item.label}</button>)}
      <button onClick={terminal}>切换到终端模式</button></div>}
    <div className="chat-scroll" ref={scroller} onScroll={onScroll} onWheel={onWheel}>
    <div className="chat-inner" ref={innerRef}><h1 className="chat-heading">{heading}</h1>
    {!connected&&<SessionRecoveryCard pane={pane} terminal={terminal}/>}
    {hasEarlier&&<div className="chat-history-prev"><button type="button" disabled={!connected||loadingOlder||searchingEarlier} onClick={()=>void requestEarlier(true)}>{loadingOlder?'正在加载更早记录…':'加载更早记录'}</button></div>}
    {olderError&&<p className="chat-empty" role="status">加载更早记录失败 · {olderError}</p>}
    {!turns.length&&!pending&&!optimisticMessages.length&&!terminalPromptBubble&&!activity&&!status&&!liveBody&&!activeLiveFocus&&!liveStatus&&!liveBusyFallback&&<p className="chat-empty">{hasEarlier&&!olderError?'正在查找最近的对话正文…':timeline.identity?'暂无可显示的对话正文':'等待远端会话记录…'}</p>}
    {renderedTurns}
    {optimisticMessages.map(item=><section className="chat-turn" key={'opt-'+item.id}>
      <article className="chat-message user" data-pending-message={item.id}>{linkedText(item.text)}</article>
      {item.state==='offline-waiting'&&<div className="chat-pending-meta" role="status">正在后台连接并自动发送…</div>}
      {item.state==='uncertain'&&<div className="chat-pending-meta" role="status">送达待确认</div>}
    </section>)}
    {terminalPromptBubble&&<section className="chat-turn" key="terminal-optimistic-prompt">
      <article className="chat-message user" data-terminal-optimistic="true">{linkedText(terminalPromptBubble)}</article>
    </section>}
    {liveBody&&<section className="chat-turn chat-live-preview" data-continuation={activeTurnHasClaudeHeader?'true':undefined} aria-label="Claude 实时正文">
      {!activeTurnHasClaudeHeader&&<div className="chat-author"><ClaudeMark/>Claude</div>}
      {liveThinking&&<ConversationThinking text={liveThinking} streaming/>}
      {liveProseParts.map((part,i)=>{
        const prepared=deliveryMessage(closeStreamingMarkdown(part.text),sessionCwd,root)
        return <article key={i} className="chat-message assistant chat-md" data-preview-kind="assistant">
          <ConversationMarkdown value={prepared.markdown} root={root} cwd={prepared.cwd} source={'live:'+i} references={prepared.refs} open={open} canLink={remoteFileFilterActive?canLinkRemoteFile:undefined} linkVersion={fileExistsVersion} ptyId={pane.ptyId ?? undefined} directoryKey={directory?.key} connected={connected}/>
        </article>
      })}
    </section>}
    {activeLiveFocus&&<div className="chat-live-focus-bar" role="status" aria-live="polite" title={activeLiveFocus}>
      <span key={activeLiveFocus} className="chat-live-focus-text">{activeLiveFocus}</span>
    </div>}
    {showLiveWorkBar&&liveWorkModel&&<LiveWorkBar
      steps={liveWorkModel.steps}
      activeAgents={liveWorkModel.activeAgents}
      activeShells={liveWorkModel.activeShells}
      backgroundShellCount={liveWorkModel.backgroundShellCount}
      backgroundShellLabel={liveWorkModel.backgroundShellLabel}
      summaryHeadline={liveWorkModel.summaryHeadline}
      failedCount={liveWorkModel.failedCount}
      liveTokens={liveWorkModel.liveTokens}
      thinkingCount={liveWorkModel.thinkingCount}
      activeToolName={liveWorkModel.activeToolName}
      activeSummary={liveWorkModel.activeSummary}
      activeKey={liveWorkModel.activeKey}
      activeStartedAt={liveWorkModel.activeStartedAt}
      activeSubagentCount={activeSubagentCount}
      subagentStartedAt={activeSubagentInfo.earliest}
      subagentLabel={liveWorkModel.subagentLabel}
      isApproval={liveWorkModel.isApproval}
      onOpenTerminal={terminal}
      onSelectAgent={choose}
    />}
    </div></div>{(!atBottom||unread>0)&&<button type="button" className="chat-new chat-scroll-latest" onClick={bottom}>{unread>0?`查看 ${unread} 条新记录 ↓`:'回到最新 ↓'}</button>}
    </section>{currentAgent&&<AgentReader key={currentAgent.key} agent={currentAgent} index={[...agents.keys()].indexOf(currentAgent.key)} connected={connected}
      root={root} history={history} notice={notice} open={openAgent} back={()=>choose(null)} tasks={!filesVisible&&!railVisible?()=>setDrawer(true):undefined}/>}
    <ConversationSelection reader={reader} pane={pane} visible={visible&&!drawerVisible&&!(narrow&&preview)} readOnly={!!currentAgent} terminal={terminal}/>
    {useAgentDrawer&&railVisible&&rail}{!useAgentDrawer&&railVisible&&inspector&&createPortal(rail,inspector)}{preview&&directory&&inspector&&createPortal(<AssetPreview key={preview.token} opened={preview} directory={directory} pane={pane} fullscreen={assetFullscreen&&visible} setFullscreen={setAssetFullscreen} inspect={r=>void open(r,preview.source,false)} close={closeAsset} back={()=>{if(preview.source!==currentAgent?.source)jump(preview.source);closeAsset()}}/>,inspector)}</div>
}
