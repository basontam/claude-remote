import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { trackTerminalComposition } from '../utils/terminalComposition'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { ImageAddon } from '@xterm/addon-image'
import { SearchAddon } from '@xterm/addon-search'
import { SerializeAddon } from '@xterm/addon-serialize'
import { TerminalScrollback, terminalScrollbacks } from '../utils/terminalScrollback'
import type { PaneInfo } from '../App'
import { useTheme } from '../App'
import { themes } from '../utils/themeConfig'
import { BlockParser, Block } from '../utils/promptDetector'
import BlockOverlay from './BlockOverlay'
import SearchBar from './SearchBar'
import TabCompletion from './TabCompletion'
import { completionEngine } from '../utils/completionEngine'
import { detectAgent, detectCodexApproval } from '../utils/agentDetect'
import type { BallEventType } from '../../shared/notification'
import { TriggerEngine, type TriggerHit } from '../utils/triggerEngine'
import { debug } from '../utils/debug'
import { decodeTtmuxOsc, TTMUX_OSC_CODE, TTMUX_OSC_PREFIX } from '../utils/ttmuxOsc'


// ─── 从 xterm 当前行读取"光标前的当前输入"（prompt 之后的部分）───
function readCurrentInput(term: Terminal): string {
  try {
    const buf = term.buffer.active
    const cursorY = buf.cursorY + buf.viewportY
    const cursorX = buf.cursorX
    const line = buf.getLine(cursorY)
    if (!line) return ''
    // 取从行首到光标位置的内容
    const text = line.translateToString(true, 0, cursorX)
    if (!text) return ''

    // 尝试匹配各种 prompt 格式：
    //   PowerShell: "PS C:\path> input"
    //   CMD:        "C:\path>input"
    //   Bash:       "user@host:path$ input"
    //   Generic:    "$ input" / "# input" / "❯ input"
    // 策略：从右往左找最后一个 prompt 字符（>、$、#、❯、›），取其后的内容
    // 注意要跳过路径中的 > （Windows 路径不含 >，但 prompt 字符可能在路径中重复，简单处理）
    const promptChars = ['>', '$', '#', '❯', '›']
    let bestIdx = -1
    for (const c of promptChars) {
      const idx = text.lastIndexOf(c)
      if (idx > bestIdx) bestIdx = idx
    }
    if (bestIdx < 0) return ''
    // prompt 字符后面可能有空格，去掉前导空格
    const after = text.slice(bestIdx + 1).replace(/^\s+/, '')
    return after
  } catch {
    return ''
  }
}

import {createPortal} from 'react-dom'
import ConversationPane from './ConversationPane'
import {ConversationOutbox} from './ConversationOutbox'
import {savedSessionPair} from '../utils/sessionPair'
import {terminalReady} from '../../shared/remoteWorkspace'
import RemoteComposer,{type TerminalPaste} from './RemoteComposer'
import {outputDrewMode,readTerminalInputState,readTerminalQuota,readTerminalRuntimeState,sessionFooter,type LocalTerminalInput,type ScreenMode,type TerminalRuntimeState} from '../utils/sessionFooter'
import {readTerminalPreviewScreen,TerminalPreviewTracker,type TerminalPreview} from '../utils/terminalPreview'
import {dispatchPromptAction,readTerminalPrompt,TerminalPromptDisplay} from '../utils/terminalPrompt'
import type {TerminalPromptView} from './TerminalPromptCard'
import {useRemoteApprovals} from './useRemoteApprovals'
import type {ControlTarget} from '../../shared/sessionControls'

interface Props {
  sessionHeading?:string
  active?:boolean
  visible?:boolean
  pane: PaneInfo
  onNotification?: (title: string, body: string, agent?: string, type?: BallEventType) => void
  onUrlDetected?: (url: string, reason: 'localhost' | 'oauth' | 'other') => void
}

export default function TerminalPane({ sessionHeading,active=true,visible=true,pane, onNotification, onUrlDetected }: Props) {
  const [inspector,setInspector]=useState<HTMLDivElement|null>(null)
  const [screenMode,setScreenMode]=useState<ScreenMode>()
  const extendedKeysRef=useRef(false)
  const handleExtendedKeys=React.useCallback((enabled:boolean)=>{extendedKeysRef.current=enabled},[])
  const readLocalInput=React.useCallback(():LocalTerminalInput|undefined=>xtermRef.current?readTerminalInputState(xtermRef.current):undefined,[])
  const readTerminalLines=React.useCallback(():string[]=>{
    const term=xtermRef.current
    if(!term)return []
    const buf=term.buffer.active
    const total=buf.length
    const start=Math.max(0,total-160)
    const lines:string[]=[]
    for(let i=start;i<total;i++)lines.push(buf.getLine(i)?.translateToString(true)??'')
    return lines
  },[])
  const toolbarSlot=document.getElementById('chat-toolbar-slot')
  const [raw,setRaw]=useState(false)
  const managed=Boolean(pane.remote?.claudeSessionId)
  const outbox=React.useMemo(()=>new ConversationOutbox(),[pane.id,pane.remote?.host,pane.remote?.claudeSessionId])
  const onHistoryEvents=React.useCallback((update:import('../../shared/conversation').ConversationHistoryUpdate)=>{
    const status=pane.remoteStatus
    if(status?.identity && status.phase==='connected' && status.clientToken===update.connection &&
        pane.ptyId===update.pty && pane.remote?.claudeSessionId===update.session)outbox.history(update,status.identity)
  },[outbox,pane.ptyId,pane.remote?.claudeSessionId,pane.remoteStatus])
  const conversation=managed && !raw
  const selected = visible && active
  const ready = terminalReady(pane)
  const connection=ready&&managed&&visible?pane.remoteStatus?.clientToken:undefined
  const previewTracker=React.useMemo(()=>new TerminalPreviewTracker(),[connection,pane.ptyId,pane.remote?.host,
    pane.remote?.session,pane.remote?.claudeSessionId,pane.remoteStatus?.identity])
  const previewSource=useRef({connection,tracker:previewTracker})
  previewSource.current={connection,tracker:previewTracker}
  const [preview,setPreview]=useState<{tracker:TerminalPreviewTracker;value:TerminalPreview}>()
  const [promptView,setPromptView]=useState<TerminalPromptView>()
  const terminalPrompt=promptView?.prompt
  const [terminalRuntime,setTerminalRuntime]=useState<TerminalRuntimeState>()
  const [approvalActivity,setApprovalActivity]=useState(false)
  const syncPromptRef=useRef<(reset?:boolean)=>void>()
  const approvalTarget:ControlTarget|undefined=React.useMemo(()=>
    ready&&managed&&pane.ptyId!=null&&pane.remote?.claudeSessionId&&pane.remoteStatus?.clientToken&&pane.remoteStatus.identity
      ?{id:pane.ptyId,sid:pane.remote.claudeSessionId,token:pane.remoteStatus.clientToken,identity:pane.remoteStatus.identity}
      :undefined
  ,[ready,managed,pane.ptyId,pane.remote?.claudeSessionId,pane.remoteStatus?.clientToken,pane.remoteStatus?.identity])
  const {approvals,respond:respondApproval}=useRemoteApprovals(approvalTarget,visible&&conversation,approvalActivity)
  const previewInput=useRef<(text?:string,fromComposer?:boolean)=>void>()
  const previewBind=useRef<()=>void>()
  const [cursorBlink, setCursorBlink] = useState(true)
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const lastInput = useRef<'terminal' | 'composer'>('terminal')
  const focusRequest = useRef<Element | null>(null)
  const terminalInput = useRef({ enabled: false, tabbable: false })
  terminalInput.current = { enabled: visible && !conversation && ready, tabbable: selected }
  const nativePaste=useRef<((item:TerminalPaste)=>void)|null>(null)
  const nativeInput=useRef(false)
  nativeInput.current=managed && raw
  const activePane = useRef(pane)
  activePane.current = pane
  const activeSelected = useRef(selected)
  activeSelected.current = selected
  const notifiedPromptId = useRef('')
  const { theme: currentTheme } = useTheme()
  const termRef = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const ptyIdRef = useRef<number | null>(null)
  useLayoutEffect(()=>{
    setPreview(previous=>previous?.tracker===previewTracker?previous:undefined)
    previewBind.current?.()
  },[previewTracker])
  useLayoutEffect(()=>{
    syncPromptRef.current?.(true)
    notifiedPromptId.current=''
    setApprovalActivity(false)
  },[previewTracker])
  useLayoutEffect(()=>{
    if(connection && conversation)requestAnimationFrame(()=>syncPromptRef.current?.())
  },[previewTracker,connection,conversation])
  useLayoutEffect(()=>{
    if(!connection)return
    let writing:number|undefined
    return outbox.subscribe(()=>{
      const {writer,items}=outbox.get()
      if(writer!==undefined&&writer!==writing)previewInput.current?.(items.find(item=>item.id===writer)?.text,true)
      writing=writer
    })
  },[connection,outbox,previewTracker])

  function updateTerminalFocusability(term: Terminal | null) {
    const input = term?.textarea
    if (!input) return
    const { enabled, tabbable } = terminalInput.current
    input.disabled = !enabled
    input.tabIndex = enabled && tabbable ? 0 : -1
  }

  function focusPaneInput() {
    if (!selected || !ready) return
    const useComposer = managed ? conversation : lastInput.current === 'composer'
    const input = useComposer ? composerInput.current : xtermRef.current?.textarea
    if (input && !input.disabled && input.getClientRects().length) input.focus({ preventScroll: true })
  }

  function selectView(nextRaw: boolean) {
    if (raw === nextRaw) {
      focusPaneInput()
    } else {
      setRaw(nextRaw)
      if (!nextRaw) {
        window.dispatchEvent(new CustomEvent('ttmux:conversation-wake', { detail: { paneId: pane.id } }))
      }
    }
  }

  useLayoutEffect(() => {
    focusRequest.current = selected ? document.activeElement : null
  }, [selected, conversation])

  useLayoutEffect(() => {
    updateTerminalFocusability(xtermRef.current)
    if (!ready || !focusRequest.current) return
    const frame = requestAnimationFrame(() => {
      const previous = focusRequest.current
      focusRequest.current = null
      // 连接恢复或切页等待期间，若用户已转向其他控件，不抢回焦点。
      const focused = document.activeElement
      if (previous && (focused === previous || focused === document.body) &&
          !focused?.closest('[role="dialog"], dialog') && !document.querySelector('dialog:modal')) {
        focusPaneInput()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [selected, visible, ready, conversation])

  const ptyDataUnsubRef = useRef<(() => void) | null>(null)
  const [blocks, setBlocks] = useState<Block[]>([])
  const blockParserRef = useRef<BlockParser>(new BlockParser((b) => setBlocks(b)))
  // T2：Block 视图开关（此前写死 visible={false}，功能等于不存在）
  const [showBlocks, setShowBlocks] = useState(false)
  // T1：搜索面板开关 + addon 引用（addon 原本是 useEffect 内局部变量，外部拿不到）
  const [showSearch, setShowSearch] = useState(false)
  const [controlBusy, setControlBusy] = useState(false)
  const searchAddonRef = useRef<SearchAddon | null>(null)
  // V6-1：Trigger 引擎 —— 输出正则匹配 → 桌宠事件 / 通知
  useEffect(()=>{
    const selection=(event:Event)=>{const d=(event as CustomEvent).detail;if(d.paneId===pane.id)d.text=xtermRef.current?.getSelection() || ''}
    window.addEventListener('ttmux:selected-text',selection)
    return ()=>window.removeEventListener('ttmux:selected-text',selection)
  },[pane.id])
  const triggerEngineRef = useRef<TriggerEngine | null>(null)
  if (!triggerEngineRef.current) {
    triggerEngineRef.current = new TriggerEngine((hit: TriggerHit) => {
      debug('Trigger', hit.ruleId, hit.matched)
      onNotification?.(hit.ruleName, hit.line, undefined, hit.action === 'notify' ? 'attention' : hit.action)
    })
  }
  const [completionSuggestion, setCompletionSuggestion] = useState<string | null>(null)
  const [currentInput, setCurrentInput] = useState<string>('')
  // ref 镜像，供 keydown 闭包内同步读取最新值
  const completionSuggestionRef = useRef<string | null>(null)
  const currentInputRef = useRef<string>('')
  const cycleIndexRef = useRef<number>(0)
  const lastInputForCycleRef = useRef<string>('')

  /**
   * 同步更新 ref + state。
   *
   * 修复「按 Tab 补全后立刻回车无法执行」：
   * 原实现用 useEffect 把 state 镜像到 ref，而 useEffect 在浏览器绘制后才跑。
   * 键盘事件处理器是同步执行的，用户在「suggestion 已算出但 effect 未执行」
   * 这段窗口里按 Tab 时，completionSuggestionRef.current 还是 null，
   * Tab 分支条件不成立 → return true 把 Tab 透传给 shell，
   * 于是 ghost text 仍挂着、补全没被接受，回车自然只是执行了半截命令。
   * 直接在 setter 里同步写 ref，消除这段窗口。
   */
  const updateSuggestionState = (value: string | null) => {
    completionSuggestionRef.current = value
    setCompletionSuggestion(value)
  }
  const updateCurrentInputState = (value: string) => {
    currentInputRef.current = value
    setCurrentInput(value)
  }

  useEffect(() => {
    if (!termRef.current) return

    const term = new Terminal({
      fontFamily: '"Cascadia Code", "Sarasa Mono SC", "NSimSun", Consolas, monospace',
      fontSize: 14,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: 'block',
      cursorInactiveStyle: 'none',
      // 对比度兜底：程序可能输出调色板之外的 24 位真彩色（PSReadLine、eza、bat 都会），
      // 那些色值往往是按深色背景挑的，落在白底上会糊掉。
      // xterm 会自动调整前景色直到达到该对比度，比逐个改调色板更彻底。
      minimumContrastRatio: 4.5,   // WCAG AA 级正文标准
      theme: {
        background: themes[currentTheme].xterm.background,
        foreground: themes[currentTheme].xterm.foreground,
        cursor: themes[currentTheme].xterm.cursor,
        cursorAccent: themes[currentTheme].xterm.cursorAccent,
        selectionBackground: themes[currentTheme].xterm.selectionBackground,
        selectionForeground: themes[currentTheme].xterm.foreground,
        black: themes[currentTheme].xterm.black,
        red: themes[currentTheme].xterm.red,
        green: themes[currentTheme].xterm.green,
        yellow: themes[currentTheme].xterm.yellow,
        blue: themes[currentTheme].xterm.blue,
        magenta: themes[currentTheme].xterm.magenta,
        cyan: themes[currentTheme].xterm.cyan,
        white: themes[currentTheme].xterm.white,
        brightBlack: themes[currentTheme].xterm.brightBlack,
        brightRed: themes[currentTheme].xterm.brightRed,
        brightGreen: themes[currentTheme].xterm.brightGreen,
        brightYellow: themes[currentTheme].xterm.brightYellow,
        brightBlue: themes[currentTheme].xterm.brightBlue,
        brightMagenta: themes[currentTheme].xterm.brightMagenta,
        brightCyan: themes[currentTheme].xterm.brightCyan,
        brightWhite: themes[currentTheme].xterm.brightWhite,
      },
      allowProposedApi: true,
    })

    const fitAddon = new FitAddon()
    const unicode11 = new Unicode11Addon()
    const webLinks = new WebLinksAddon((_event, url) => {
      // 用户点击终端中的链接 → 通知 App 打开浏览器 pane
      if (onUrlDetected) {
        const reason = /localhost|127\.0\.0\.1/i.test(url) ? 'localhost' : 'other'
        onUrlDetected(url, reason)
      }
    })
    const imageAddon = new ImageAddon()
    const searchAddon = new SearchAddon()
    const serializeAddon = new SerializeAddon()
    searchAddonRef.current = searchAddon   // T1：暴露给渲染层的搜索栏使用

    term.loadAddon(fitAddon)
    term.loadAddon(unicode11)
    term.loadAddon(webLinks)
    term.loadAddon(imageAddon)
    term.loadAddon(searchAddon)
    term.loadAddon(serializeAddon)
    term.unicode.activeVersion = '11'

    // xterm 的尺寸回调可能晚于 React 卸载到达；统一用生命周期标记拦截过期回调。
    let disposed = false
    let terminalOpened = false
    let footerTimer:ReturnType<typeof setTimeout>|undefined
    let liveOutputToken:string|undefined
    let modeOutput=''
    let observedMode:ScreenMode|undefined
    let previousFooter=''
    const promptSourceMatches=()=>!!liveOutputToken && previewSource.current.connection===liveOutputToken
    const display=new TerminalPromptDisplay((prompt,confirmed)=>{
      if(disposed)return
      const current=activePane.current, {connection,tracker}=previewSource.current
      if(!prompt || !promptSourceMatches() || !connection || current.ptyId==null || !current.remote?.claudeSessionId || !current.remoteStatus?.identity){
        setPromptView(undefined)
        return
      }
      const target={id:current.ptyId,sid:current.remote.claudeSessionId,token:connection,identity:current.remoteStatus.identity}
      const readPrompt=()=>{
        if(disposed || pendingOutput || nativeInput.current || !activeSelected.current ||
          activePane.current.remoteStatus?.clientToken!==connection ||
          previewSource.current.tracker!==tracker || !promptSourceMatches())return
        return readTerminalPrompt(term)
      }
      setPromptView({prompt,confirmed,target,readCurrent:()=>confirmed?readPrompt():undefined,sendSteps:action=>{
        if(disposed || !confirmed || !activeSelected.current || previewSource.current.tracker!==tracker ||
          activePane.current.remote?.claudeSessionId!==current.remote?.claudeSessionId ||
          activePane.current.remoteStatus?.identity!==current.remoteStatus?.identity)throw Error('stale connection')
        return dispatchPromptAction(prompt,action,()=>!disposed && previewSource.current.tracker===tracker &&
          activePane.current.remoteStatus?.clientToken===connection && !nativeInput.current && activeSelected.current,
        readPrompt,data=>window.ttmux.pty.writePromptKey(target,data))
      }})
      if(confirmed && (!activeSelected.current || document.hidden) && notifiedPromptId.current!==prompt.id){
        notifiedPromptId.current=prompt.id
        onNotification?.(`${prompt.badge} · Claude Code`,prompt.title,'Claude Code','attention')
      }
    })
    const samplePrompt=(input:LocalTerminalInput)=>{
      if(!promptSourceMatches())display.reset()
      else display.sample(readTerminalPrompt(term,input),input.phase)
    }
    let lastScreenQuota:{token:string;fiveHourPct?:number;sevenDayPct?:number;at:number}|undefined
    const reportScreenQuota=(paneId:number,token:string,at:number)=>{
      const q=readTerminalQuota(term)
      if(!q)return
      const prev=lastScreenQuota
      if(prev && prev.token===token && prev.fiveHourPct===q.fiveHourPct && prev.sevenDayPct===q.sevenDayPct && at-prev.at<60000)return
      lastScreenQuota={token,fiveHourPct:q.fiveHourPct,sevenDayPct:q.sevenDayPct,at}
      void window.ttmux.remoteQuota?.reportScreen?.({
        paneId,
        connection:token,
        ...(q.fiveHourPct!==undefined?{fiveHourPct:q.fiveHourPct}:{}),
        ...(q.sevenDayPct!==undefined?{sevenDayPct:q.sevenDayPct}:{}),
        sampledAt:at,
      }).catch(()=>{})
    }
    const publishRuntime=(next:TerminalRuntimeState|undefined)=>{
      setTerminalRuntime(prev=>{
        if(!next)return prev?undefined:prev
        if(
          prev &&
          prev.phase===next.phase &&
          prev.screenBusy===next.screenBusy &&
          prev.backgroundRunning===next.backgroundRunning &&
          prev.backgroundTaskCount===next.backgroundTaskCount &&
          prev.backgroundAgentCount===next.backgroundAgentCount &&
          prev.waitingAgentCount===next.waitingAgentCount &&
          prev.backgroundShellCount===next.backgroundShellCount &&
          prev.backgroundShellLabel===next.backgroundShellLabel &&
          prev.backgroundOverlay?.kind===next.backgroundOverlay?.kind &&
          prev.backgroundOverlay?.running===next.backgroundOverlay?.running &&
          prev.backgroundOverlay?.title===next.backgroundOverlay?.title &&
          prev.statusText===next.statusText
        )return prev
        return next
      })
    }
    syncPromptRef.current=(reset=false)=>{
      if(reset){
        display.reset()
        publishRuntime(undefined)
        return
      }
      const current=activePane.current
      if(disposed || !current.remote?.claudeSessionId || current.remoteStatus?.phase!=='connected')return
      const inputState=readTerminalInputState(term)
      samplePrompt(inputState)
      if(liveOutputToken && current.remoteStatus.clientToken===liveOutputToken){
        const at=Date.now()
        const footer=sessionFooter(term)
        publishRuntime(readTerminalRuntimeState(term,footer,inputState))
        reportScreenQuota(current.id,liveOutputToken,at)
        window.dispatchEvent(new CustomEvent('ttmux:session-footer',{detail:{paneId:current.id,token:liveOutputToken,footer,input:inputState,at}}))
      }
    }
    const readFooter=()=>{
      footerTimer=undefined
      const current=activePane.current, token=liveOutputToken
      if(disposed || !token || !current.remote?.claudeSessionId)return
      // 预览源硬重置后，旧连接的未解析输出不能驱动新连接的问卷采样。
      if(previewSource.current.connection && token!==previewSource.current.connection){display.reset();return}
      const output=modeOutput
      modeOutput=output.slice(-128)
      const footer=sessionFooter(term)
      const inputState=readTerminalInputState(term)
      const connectedMatch=current.remoteStatus?.phase==='connected' && current.remoteStatus.clientToken===token
      samplePrompt(inputState)
      publishRuntime(connectedMatch ? readTerminalRuntimeState(term,footer,inputState) : undefined)
      if(connectedMatch)reportScreenQuota(current.id,token,Date.now())
      if(!footer){
        if(connectedMatch){
          const signature=JSON.stringify([token,null,inputState])
          if(signature!==previousFooter){
            previousFooter=signature
            window.dispatchEvent(new CustomEvent('ttmux:session-footer',{detail:{paneId:current.id,token,input:inputState,at:Date.now()}}))
          }
        } else {
          previousFooter=''
        }
        return
      }
      const at=Date.now(), mode=footer.mode
      // 首次重画可能早于连接证明。先按输出令牌保存模式，连接核实后才展示。
      const changedInConnection=observedMode?.token===token && observedMode.mode!==mode
      if(mode && outputDrewMode(output,mode,changedInConnection)){
        // 完整重画能更新同名旧底栏。消费这次证据，避免随后仅移动光标也续写读数。
        modeOutput=''
        observedMode={token,mode,at}
        setScreenMode(observedMode)
      }
      if(current.remoteStatus?.phase!=='connected' || current.remoteStatus.clientToken!==token)return
      const signature=JSON.stringify([token,footer,inputState])
      if(signature===previousFooter)return
      previousFooter=signature
      window.dispatchEvent(new CustomEvent('ttmux:session-footer',{detail:{paneId:current.id,token,footer,input:inputState,at}}))
    }
    let composition: ReturnType<typeof trackTerminalComposition> | undefined
    let openObserver: ResizeObserver | null = null
    let fitTimer: ReturnType<typeof setTimeout> | null = null
    let initCmdTimer: ReturnType<typeof setTimeout> | null = null

    const scrollback = terminalScrollbacks.get(pane.id) ?? new TerminalScrollback()
    terminalScrollbacks.set(pane.id, scrollback)
    let restoring: Promise<void> | undefined
    let restoreStarted = false
    let restored = false
    let pendingOutput = 0
    let previewTimer:ReturnType<typeof setTimeout>|undefined
    let previewDirty:TerminalPreviewTracker|undefined
    let hookTracker:TerminalPreviewTracker|undefined,seenActivity=0
    const publishPreview=(tracker:TerminalPreviewTracker,value:TerminalPreview|undefined)=>{
      setPreview(previous=>{
        if(!value)return previous?.tracker===tracker?undefined:previous
        const old=previous?.tracker===tracker?previous.value:undefined
        if(old?.round===value.round&&old.active===value.active&&old.prompt===value.prompt&&old.status===value.status&&
          old.fromTerminalInput===value.fromTerminalInput&&old.fromComposer===value.fromComposer&&
          old.thinking===value.thinking&&old.summary===value.summary&&old.stream===value.stream&&JSON.stringify(old.parts)===JSON.stringify(value.parts))return previous
        return {tracker,value}
      })
    }
    const samplePreview=()=>{
      const {connection,tracker}=previewSource.current
      if(disposed||previewTimer||!connection||!restored||previewDirty!==tracker)return
      previewTimer=setTimeout(()=>{
        previewTimer=undefined
        if(disposed)return
        if(previewSource.current.tracker!==tracker||previewDirty!==tracker){samplePreview();return}
        previewDirty=undefined
        publishPreview(tracker,tracker.draw(readTerminalPreviewScreen(term)))
      },16)
    }
    const renderPreview=term.onRender(samplePreview)
    const invalidatePreview=()=>{
      const {connection,tracker}=previewSource.current
      if(connection)publishPreview(tracker,tracker.draw(undefined))
    }
    const previewScroll=term.onScroll(()=>{
      if(term.buffer.active.viewportY!==term.buffer.active.baseY)invalidatePreview()
    })
    previewBind.current=()=>{
      const {connection,tracker}=previewSource.current
      // tmux 的首屏可早于连接证明。令牌核验后，这块已渲染的画面只用作初始锚点。
      if(connection&&connection===liveOutputToken&&restored)
        publishPreview(tracker,tracker.seed(readTerminalPreviewScreen(term)))
    }
    previewInput.current=(text,fromComposer)=>{
      const {connection,tracker}=previewSource.current
      if(connection)publishPreview(tracker,tracker.arm(false,text,fromComposer))
    }
    const previewHook=window.ttmux.claude.onUpdate(states=>{
      const {connection,tracker}=previewSource.current,current=activePane.current
      const state=states[current.id],control=state?.remoteControl
      if(!connection||state?.source!=='remote'||state.sessionId!==current.remote?.claudeSessionId||
        control?.connection!==connection)return
      if(hookTracker!==tracker){hookTracker=tracker;seenActivity=0}
      const marker=control.activitySeq??control.phaseAt??0
      if(marker<=seenActivity)return
      seenActivity=marker
      if(control.activityKind==='stop'||control.phase==='idle'){
        setApprovalActivity(false)
        publishPreview(tracker,tracker.stop())
        if(!footerTimer)footerTimer=setTimeout(readFooter,60)
      } else if(control.phase==='approval'||control.activityKind==='approval'){
        setApprovalActivity(true)
        if(!footerTimer)footerTimer=setTimeout(readFooter,60)
      } else {
        setApprovalActivity(false)
        publishPreview(tracker,tracker.arm(true))
        if(!footerTimer)footerTimer=setTimeout(readFooter,60)
      }
    })
    let stopWaiting!: () => void
    const detached = new Promise<void>(resolve => { stopWaiting = resolve })
    const restoreBuffer = () => {
      if (!restoring && !restored) {
        const cached = scrollback.cachedContent
        const key = activePane.current.bufferKey
        const loading = cached ?? (key ? window.ttmux?.session?.loadBuffer?.(key) : null)
        restoring = Promise.resolve(loading).then(async history => {
          if (disposed) return
          if (history) {
            const content = cached === undefined
              ? history + '\r\n\x1b[2m──── 以上为上次会话的历史输出 ────\x1b[0m\r\n'
              : history
            await new Promise<void>(resolve => term.write(content, resolve))
          }
          if (!disposed){restored=true;previewBind.current?.()}
        }).finally(() => { restoring = undefined })
      }
      return restoring
    }
    const bufferView = {
      serialize: () => serializeAddon.serialize(),
      ready: () => restored && !disposed,
      pending: () => {
        if (!restoreStarted || disposed || (restored && !pendingOutput)) return
        return Promise.race([detached, (async () => {
          await restoreBuffer()
          // 空写入只用来等待前面已排队的数据解析完毕，不改变缓冲版本。
          if (!disposed && pendingOutput) await new Promise<void>(resolve => term.write('', resolve))
        })()])
      },
    }
    scrollback.attach(bufferView)
    term.onResize(() => { if (restored && !disposed) scrollback.changed() })

    const writeOutput = (data: string, token?:string) => {
      if (!data) return
      // 当前连接已确认后，旧连接迟到的帧不得改写隐藏终端或输出令牌。
      const currentConnection=previewSource.current.connection
      if(token && currentConnection && token!==currentConnection &&
        activePane.current.remoteStatus?.clientToken===currentConnection)return
      pendingOutput++
      try {
        term.write(data, () => {
          pendingOutput--
          if (disposed) return
          scrollback.changed()
          const source=previewSource.current
          if(source.connection){
            if(token===source.connection&&restored){
              previewDirty=source.tracker
              // 隐藏的原生终端也会解析 PTY 写入，渲染帧延后时仍可读取同一个 viewport。
              samplePreview()
            }else if(token){
              previewDirty=undefined
              invalidatePreview()
            }
          }
          if(token!==liveOutputToken)modeOutput=''
          liveOutputToken=token
          if(token && activePane.current.remote?.claudeSessionId){
            modeOutput=(modeOutput+data.slice(-4096)).slice(-4096)
            if(!footerTimer)footerTimer=setTimeout(readFooter,40)
          }
        })
      } catch (error) {
        pendingOutput--
        throw error
      }
    }

    const fitIfReady = () => {
      if (disposed || !terminalOpened) return
      try { fitAddon.fit() } catch {}
    }

    const openTerminal = (el: HTMLDivElement) => {
      if (disposed || terminalOpened || !el.isConnected) return
      try {
        term.open(el)
        terminalOpened = true
        postOpen()
      } catch {}
    }

    // 等待容器有实际尺寸再 open（非活跃 workspace 用 display:none，尺寸为 0）
    const openWhenReady = () => {
      if (disposed || terminalOpened) return
      const el = termRef.current
      if (!el) return
      if (el.offsetWidth > 0 && el.offsetHeight > 0) {
        openTerminal(el)
      } else {
        // 容器不可见，等待切换到该 workspace 时 display 变为 flex → 有尺寸
        openObserver?.disconnect()
        openObserver = new ResizeObserver((entries) => {
          if (disposed || terminalOpened) return
          for (const entry of entries) {
            if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
              openObserver?.disconnect()
              openObserver = null
              openTerminal(el)
              break
            }
          }
        })
        openObserver.observe(el)
      }
    }

    function postOpen() {
    if (disposed || !terminalOpened) return
    updateTerminalFocusability(term)
    if (term.textarea) composition = trackTerminalComposition(term.textarea)
    term.attachCustomKeyEventHandler((e) => {
      // 不调用 preventDefault，保留 Enter 提交拼音和空格选字的输入法行为。
      if (composition?.active(e)) return false
      if (e.type !== 'keydown') return true

      const clipboardModifier = /Mac/.test(navigator.platform) ? e.metaKey : e.ctrlKey
      if(nativeInput.current){
        const key=e.key.toLowerCase()
        if(clipboardModifier&&!e.altKey && key==='v'){
          e.preventDefault()
          nativePaste.current?.({source:'clipboard',nativeKey:!e.shiftKey})
          return false
        }
        if(clipboardModifier&&!e.altKey&&key==='c'&&term.hasSelection()){
          e.preventDefault();void navigator.clipboard.writeText(term.getSelection()).catch(()=>{});term.clearSelection()
          return false
        }
        // 已确认远端 tmux extended-keys on 时，将终端模式下的 Ctrl+Enter / Shift+Enter 透传为 CSI-u 序列。
        if(extendedKeysRef.current && e.key==='Enter' && !e.altKey && (e.ctrlKey || e.shiftKey) && !(e.ctrlKey && e.shiftKey)){
          const ptyId = (term as any).__ptyId
          if(ptyId != null){
            e.preventDefault()
            void window.ttmux.pty.write(ptyId, e.ctrlKey ? '\x1b[13;5u' : '\x1b[13;2u')
            return false
          }
        }
        return true
      }

      // Ctrl+V 智能粘贴
      if (clipboardModifier && !e.shiftKey && !e.altKey && e.key === 'v') {
        e.preventDefault()
        handleSmartPaste(term)
        return false
      }

      // Ctrl+X — 剪切：有选区时复制到剪贴板 + 发送对应数量的 Backspace 删除
      if (clipboardModifier && !e.shiftKey && !e.altKey && e.key === 'x') {
        const sel = term.getSelection()
        if (sel && sel.length > 0) {
          // 复制到剪贴板
          navigator.clipboard.writeText(sel).catch(() => {})
          // 向 PTY 发送 N 个 0x7f (Backspace) 删除选中字符
          const ptyId = (term as any).__ptyId
          if (ptyId != null) {
            const charCount = Array.from(sel).length  // 用 Array.from 正确处理多字节字符
            const backspaces = '\x7f'.repeat(charCount)
            window.ttmux.pty.write(ptyId, backspaces)
          }
          term.clearSelection()
          return false
        }
        // 无选区 → 让 Ctrl+X 传给 PTY（Claude Code 可能用它做别的）
        return true
      }

      // Ctrl+C — 有选区时复制；无选区时正常发送 Ctrl+C 中断
      if (clipboardModifier && !e.shiftKey && !e.altKey && e.key === 'c') {
        const sel = term.getSelection()
        if (sel && sel.length > 0) {
          navigator.clipboard.writeText(sel).catch(() => {})
          term.clearSelection()
          return false
        }
        return true
      }

      // Backspace / Delete — 有选区时删除选区（发送对应数量的 Backspace）
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey) {
        const sel = term.getSelection()
        if (sel && sel.length > 0) {
          const ptyId = (term as any).__ptyId
          if (ptyId != null) {
            const charCount = Array.from(sel).length
            const backspaces = '\x7f'.repeat(charCount)
            window.ttmux.pty.write(ptyId, backspaces)
          }
          term.clearSelection()
          return false
        }
        return true
      }

      // Ctrl+Shift+? 全局快捷键 — 让其冒泡到 useHotkeys 处理
      if (e.ctrlKey && e.shiftKey) {
        const k = e.key.toLowerCase()
        // 'n' = V6-4 跳转未读 pane；其余为面板/工作区快捷键
        if (['t', 'd', 'e', 'b', 'i', 'w', 'f', 'g', 'p', 'k', 'n'].includes(k)) {
          return false
        }
      }

      // Ctrl+Shift+P / Ctrl+, 也由 App 层处理
      if (e.ctrlKey && e.key === ',') return false

      // 仅在 keydown 阶段处理（xterm 同时回调 keydown 和 keyup）
      if (e.type !== 'keydown') return true

      // T1：Ctrl+F 打开终端内搜索。
      // 在 xterm 的 keyEventHandler 里处理而非 window 级 useHotkeys —— 后者是
      // capture + preventDefault，会连带拦掉其他面板输入框的 Ctrl+F。
      // 注意：返回 false 时 xterm 不会帮我们 preventDefault（它直接 return），
      // 所以浏览器自带的默认行为（查找栏、焦点切换等）必须自己拦。
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setShowSearch(true)
        return false
      }

      // T2：Ctrl+Shift+O 切换 Block 视图（Output blocks，命令/输出分块列表）
      // 注意不能用 Ctrl+Shift+B —— App.tsx:461 已占用为切换侧栏
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        setShowBlocks(v => !v)
        return false
      }

      // 远端 Claude 使用 Tab 和 Shift+Tab 操作自己的菜单及权限模式。
      if (e.key === 'Tab' && activePane.current.remote?.claudeSessionId) return true
      // Shift+Tab：循环切换候选（不接受）
      // 同样要自己 preventDefault —— Shift+Tab 是浏览器的反向焦点切换键，
      // 不拦住就会把焦点移到上一个可聚焦元素，终端失焦。
      if (e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        debug('TabComp', 'Shift+Tab pressed, current input:', currentInputRef.current)
        const curInput = currentInputRef.current
        if (curInput) {
          cycleIndexRef.current += 1
          const next = completionEngine.getBestSuggestion(curInput, cycleIndexRef.current)
          debug('TabComp', 'Cycle to index', cycleIndexRef.current, '->', next)
          updateSuggestionState(next && next !== curInput ? next : null)
          return false
        }
        return false  // 即使没输入也吃掉 Shift+Tab，避免发送 ESC[Z
      }

      // Tab 补全：有 suggestion 时接受补全
      if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        const sug = completionSuggestionRef.current
        const curInput = currentInputRef.current
        debug('TabComp', 'Tab pressed, sug:', sug, 'input:', curInput)
        if (sug && curInput && sug.length > curInput.length && sug.toLowerCase().startsWith(curInput.toLowerCase())) {
          // 关键：必须自己 preventDefault。
          //
          // xterm 的 _keyDown 第一行就是
          //   if (customKeyEventHandler(e) === false) return false
          // 它直接 return，内部的 cancel(e, true) —— 也就是 preventDefault ——
          // 根本不会执行。而 Tab 是浏览器的焦点切换键，默认行为会把焦点移到
          // 下一个可聚焦元素上：终端失焦 → 光标变空心描边 → 后续 Enter 收不到，
          // 必须用鼠标点一下才能恢复。
          // 之前试过在 rAF 里补 focus()，那是治标，且时序未必赶在焦点转移之后。
          e.preventDefault()
          e.stopPropagation()

          const suffix = sug.slice(curInput.length)
          const ptyId = (term as any).__ptyId
          if (ptyId != null) {
            window.ttmux.pty.write(ptyId, suffix)
          }
          updateSuggestionState(null)
          // 同步把 input 推进到补全后的完整命令。
          // 否则 PTY 回显要 30ms 才回来，这期间 currentInputRef 仍是补全前的值，
          // 紧接着的第二次 Tab 会拿过期 input 重复算出同一个 suffix、重复写入。
          updateCurrentInputState(sug)
          lastInputForCycleRef.current = sug
          cycleIndexRef.current = 0
          // 兜底：若焦点仍被移走（某些输入法/无障碍场景），下一帧抢回来
          requestAnimationFrame(() => {
            try { if (!term.element?.contains(document.activeElement)) term.focus() } catch {}
          })
          return false
        }
        // 没有 suggestion，让 Tab 正常传递给 shell
        return true
      }

      // Enter — 把当前输入加入历史（不用 buffer，从 xterm 读取真实行）
      if (e.key === 'Enter') {
        const cmd = readCurrentInput(term)
        if (cmd && cmd.trim()) {
          completionEngine.addHistory(cmd.trim())
        }
        updateSuggestionState(null)
        updateCurrentInputState('')
        cycleIndexRef.current = 0
      }

      return true
    })

    xtermRef.current = term
    fitRef.current = fitAddon

    // 外部命令仍可按需读取当前终端内容。
    const bufTable: Map<number, () => string> =
      (window as any).__ttmuxBuffers || ((window as any).__ttmuxBuffers = new Map())
    bufTable.set(pane.id, () => {
      try { return serializeAddon.serialize() } catch { return '' }
    })

    // 延迟 fit，等容器有尺寸后再创建 PTY
    fitTimer = setTimeout(() => {
      fitTimer = null
      if (disposed || !terminalOpened) return
      fitIfReady()
      initPty(term)
    }, 100)

    // 监听外部 reset-pty 事件（App.tsx Vault 恢复等场景触发）
    const handleResetPty = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (detail?.paneId !== pane.id || pane.remote) return
      resetPty(term, detail.cwd, detail.initCmd)
    }
    window.addEventListener('ttmux:reset-pty', handleResetPty)
    // cleanup 中需要移除
    ;(termRef.current as any).__resetPtyHandler = handleResetPty
    } // end postOpen

    openWhenReady()

    // OSC 通知检测 (OSC 9/99/777)
    term.parser.registerOscHandler(9, (data) => {
      onNotification?.('Terminal', data)
      return true
    })
    term.parser.registerOscHandler(99, (data) => {
      const semi = data.indexOf(';')
      const body = semi >= 0 ? data.slice(semi + 1) : data
      onNotification?.('Notification', body)
      return true
    })
    term.parser.registerOscHandler(TTMUX_OSC_CODE, (data) => {
      // 远端用量带内回传：服务器上的 ttmux-relay.py 经 Claude Code 的 hook terminalSequence
      // 发出 OSC 777，帧体以 ttmux;usage; 开头；其余 OSC 777 仍按桌面通知处理
      if (data.startsWith(TTMUX_OSC_PREFIX)) {
        const json = decodeTtmuxOsc(data)
        if (json) {
          const current = activePane.current
          if (current.remote?.claudeSessionId) {
            if (!terminalReady(current)) return true
            try {
              const payload = JSON.parse(json)
              if (payload.sid === current.remote.claudeSessionId)
                void window.ttmux.claude.ingest(current.id, JSON.stringify({...payload,connection:current.remoteStatus?.clientToken})).catch(()=>{})
            } catch {}
          } else void window.ttmux.claude.ingest(current.id, json).catch(()=>{})
        }
        return true
      }
      const parts = data.split(';')
      if (parts.length >= 3) {
        onNotification?.(parts[1], parts[2])
      }
      return true
    })

    function initPty(t: Terminal, cwd?: string, initCmd?: string) {
      if (disposed || !terminalOpened) return
      const { cols, rows } = t
      const effectiveCwd = cwd || pane.cwd || undefined

      if (!restoreStarted) {
        restoreStarted = true
        void restoreBuffer()?.catch(() => {}) // 后续保存会重试，读回前保留磁盘上的旧缓冲。
      }

      if (!window.ttmux?.pty) {
        writeOutput('\r\n\x1b[31m[ERROR] window.ttmux.pty is not available.\x1b[0m\r\n')
        return
      }

      // 如果 pane 已有 PTY（remount 场景），重连而非新建
      const existingPtyId = pane.ptyId
      if (existingPtyId != null) {
        debug('TerminalPane', `reattach paneId=${pane.id} ptyId=${existingPtyId}`)
        ptyIdRef.current = existingPtyId
        ;(t as any).__ptyId = existingPtyId

        // 重新订阅 PTY 数据
        ptyDataUnsubRef.current = window.ttmux.pty.onData((ptyId, data, token) => {
          if (ptyId === existingPtyId) {
            writeOutput(data,token)
            // T2：喂给 BlockParser 做命令/输出分块
            try { blockParserRef.current.processData(data) } catch {}
            // V6-1：喂给 Trigger 引擎做错误/完成检测
            try { triggerEngineRef.current?.processData(data) } catch {}
          }
        })
        t.onData((data) => {
          if(nativeInput.current&&data==='\r'){
            const inputState=readTerminalInputState(t)
            const submitted=inputState.phase==='approval'||inputState.phase==='menu'||inputState.slashCompletionOpen||inputState.backgroundOverlay
              ?undefined
              :(!inputState.emptyPrompt&&inputState.draftText?.trim())||(!inputState.emptyPrompt?readCurrentInput(t).trim()||undefined:undefined)
            if(submitted && !/^\/[^\s]*$/.test(submitted)){
              previewInput.current?.(submitted)
              const targetPaneId=activePane.current.id
              window.dispatchEvent(new CustomEvent('ttmux:conversation-scroll-bottom',{detail:{paneId:targetPaneId}}))
              window.dispatchEvent(new CustomEvent('ttmux:conversation-wake',{detail:{paneId:targetPaneId}}))
              setTimeout(()=>window.dispatchEvent(new CustomEvent('ttmux:conversation-wake',{detail:{paneId:targetPaneId}})),220)
            }
          }
          window.ttmux.pty.write(existingPtyId, data)
        })
        t.onResize(({ cols, rows }) => { window.ttmux.pty.resize(existingPtyId, cols, rows) })

        // resize 到当前尺寸
        window.ttmux.pty.resize(existingPtyId, cols, rows)
        return
      }

      debug('TerminalPane', `initPty cols=${cols} rows=${rows} cwd=${effectiveCwd || '(default)'}`)
      const remote = activePane.current.remote
      const pair = remote && savedSessionPair(remote.host,remote.claudeSessionId)
      const ensureDir = pane.ensureDirectory
      pane.ensureDirectory = undefined
      const freshLaunch = pane.freshLaunch
      pane.freshLaunch = undefined
      window.ttmux.pty.create({ cols, rows, paneId:pane.id, cwd: effectiveCwd, remote:pair ? {...remote,attachmentRoot:pair.remote} : remote, ticket:pane.launchTicket, ensureDirectory: ensureDir, freshLaunch }).then(({ id, cwd: localCwd, cwdFallback, shellName }) => {
        if (disposed) {
          try { window.ttmux.pty.kill(id) } catch {}
          return
        }
        ptyIdRef.current = id
        pane.ptyId = id
        ;(t as any).__ptyId = id

        // 广播 PTY 就绪事件（供 App.tsx 等外部逻辑监听）
        window.dispatchEvent(new CustomEvent('ttmux:pty-ready', { detail: { paneId: pane.id, ptyId: id, localCwd, cwdFallback, shellName } }))

        // onData 通过 ptyId 过滤，kill 旧 PTY 后旧 id 不会再有数据
        ptyDataUnsubRef.current = window.ttmux.pty.onData((ptyId, data, token) => {
          if (ptyId === id) {
            writeOutput(data,token)
            // T2：喂给 BlockParser 做命令/输出分块（Ctrl+Shift+O 查看）
            try { blockParserRef.current.processData(data) } catch {}
            // V6-1：喂给 Trigger 引擎做错误/完成检测
            try { triggerEngineRef.current?.processData(data) } catch {}
            // 受管远端 Claude 会话改由官方审批 Hook 与终端交互解析器精准提醒，不再对裸 PTY 文本跑宽泛正则避免误报。
            if (!activePane.current.remote?.claudeSessionId) {
              const codexApproval = detectCodexApproval(data, pane.id)
              if (codexApproval) {
                void window.ttmux?.notify?.agentNeedsAttention({
                  agent: 'Codex',
                  paneId: pane.id,
                  tool: '权限请求',
                  message: codexApproval,
                }).catch(console.error)
              } else {
                const agent = detectAgent(data, pane.id)
                if (agent === 'Claude Code') {
                  onNotification?.(`${agent} 等待输入`, '需要你在终端中查看', agent, 'attention')
                } else if (agent) {
                  void window.ttmux?.notify?.agentNeedsAttention({
                    agent, paneId: pane.id, tool: `${agent} 等待输入`, message: '需要你在终端中查看',
                  }).catch(console.error)
                }
              }
            }
          }
        })

        t.onData((data) => {
          if(nativeInput.current&&data==='\r'){
            const inputState=readTerminalInputState(t)
            const submitted=inputState.phase==='approval'||inputState.phase==='menu'||inputState.slashCompletionOpen||inputState.backgroundOverlay
              ?undefined
              :(!inputState.emptyPrompt&&inputState.draftText?.trim())||(!inputState.emptyPrompt?readCurrentInput(t).trim()||undefined:undefined)
            if(submitted && !/^\/[^\s]*$/.test(submitted)){
              previewInput.current?.(submitted)
              const targetPaneId=activePane.current.id
              window.dispatchEvent(new CustomEvent('ttmux:conversation-scroll-bottom',{detail:{paneId:targetPaneId}}))
              window.dispatchEvent(new CustomEvent('ttmux:conversation-wake',{detail:{paneId:targetPaneId}}))
              setTimeout(()=>window.dispatchEvent(new CustomEvent('ttmux:conversation-wake',{detail:{paneId:targetPaneId}})),220)
            }
          }
          window.ttmux.pty.write(id, data)
        })

        t.onResize(({ cols, rows }) => {
          window.ttmux.pty.resize(id, cols, rows)
        })

        if (cwdFallback) writeOutput('\r\n原工作目录不可用，已在本机备用目录打开。原目录的恢复命令已暂停。\r\n')
        // PTY 就绪后注入启动命令
        if (initCmd && !cwdFallback) {
          initCmdTimer = setTimeout(() => {
            initCmdTimer = null
            if (disposed) return
            window.ttmux.pty.write(id, `${initCmd}\r`)
          }, 150)
        }
      }).catch((err: any) => {
        if (disposed) return
        writeOutput(`\r\n\x1b[31m[ERROR] PTY creation failed: ${err.message}\x1b[0m\r\n`)
        if (pane.remote) window.dispatchEvent(new CustomEvent('ttmux:remote-start-failed', {
          detail: { paneId: pane.id, attempt: pane.remoteAttempt ?? 0, reason: err.message || '无法打开远端终端' },
        }))
        else window.dispatchEvent(new CustomEvent('ttmux:local-start-failed', {
          detail: { paneId: pane.id, reason: err.message || '无法打开本机终端' },
        }))
      })
    }

    // resetPty：销毁旧 PTY → 清屏 → 创建新 PTY（带可选 cwd 和启动命令）
    function resetPty(t: Terminal, cwd?: string, initCmd?: string) {
      if (disposed || !terminalOpened) return
      debug('TerminalPane', `resetPty paneId=${pane.id} cwd=${cwd || '(same)'} initCmd=${initCmd || '(none)'}`)
      // 1. 杀旧 PTY
      const oldPtyId = ptyIdRef.current
      if (oldPtyId !== null) {
        try { window.ttmux.pty.kill(oldPtyId) } catch {}
        ptyIdRef.current = null
        pane.ptyId = null
        ;(t as any).__ptyId = null
      }
      // 2. 重置 xterm 屏幕
      t.reset()
      if (restored) scrollback.changed()
      // 3. 更新 pane cwd
      if (cwd) pane.cwd = cwd
      // 4. 创建新 PTY
      initPty(t, cwd, initCmd)
    }

    // resize observer
    const resizeObserver = new ResizeObserver((entries) => {
      if (disposed || !terminalOpened) return
      for (const entry of entries) {
        if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
          fitIfReady()
        }
      }
    })
    resizeObserver.observe(termRef.current)

    // 文件拖拽到终端 → 插入路径
    const dragOverHandler = (e: DragEvent) => { e.preventDefault(); e.stopPropagation() }
    const dropHandler = async (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const ptyId = ptyIdRef.current
      if (ptyId === null) return
      if(nativeInput.current){
        const drop=e.dataTransfer
        if(!drop)return
        const ref=drop.getData('application/x-ttmux-reference'),tree=drop.getData('application/x-ttmux-path')
        if(ref){try{const data=JSON.parse(ref);nativePaste.current?.({source:'reference',host:data.host,path:data.path})}catch{}}
        else if(drop.files.length||tree)nativePaste.current?.({source:'files',paths:tree?[tree]:Array.from(drop.files,f=>window.ttmux.paste.pathForFile(f)).filter(Boolean)})
        else if(drop.getData('text/plain'))nativePaste.current?.({source:'text',text:drop.getData('text/plain')})
        return
      }

      // 1. 优先：来自文件树的内部拖拽（text/plain 携带路径）
      const internalPath = e.dataTransfer?.getData('application/x-ttmux-path')
                         || e.dataTransfer?.getData('text/plain')
      if (internalPath && /^[A-Za-z]:|^\//i.test(internalPath)) {
        // 转为相对路径（相对终端 CWD）
        const cwd = pane.cwd || ''
        let displayPath = internalPath
        if (cwd && internalPath.toLowerCase().startsWith(cwd.toLowerCase())) {
          displayPath = internalPath.slice(cwd.length).replace(/^[\\/]/, '')
        }
        const text = displayPath.includes(' ') ? `"${displayPath}"` : displayPath
        window.ttmux.pty.write(ptyId, text)
        return
      }

      // 2. 来自外部资源管理器的文件拖拽（dataTransfer.files）
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        const cwd = pane.cwd || ''
        const paths = Array.from(e.dataTransfer.files, file => window.ttmux.paste.pathForFile(file)).filter(Boolean)
        if (paths.length > 0) {
          // 在 CWD 内的文件用相对路径，否则用完整路径
          const displayPaths = paths.map(p => {
            if (cwd && p.toLowerCase().startsWith(cwd.toLowerCase())) {
              return p.slice(cwd.length).replace(/^[\\/]/, '')
            }
            return p
          })
          const text = displayPaths.map(p => p.includes(' ') ? `"${p}"` : p).join(' ')
          window.ttmux.pty.write(ptyId, text)
        }
      }
    }

    // 右键菜单 — 粘贴/复制
    const contextMenuHandler = async (e: MouseEvent) => {
      e.preventDefault()
      // 如果有选中文字，复制；否则粘贴
      const selection = term.getSelection()
      if (selection) {
        // 复制
        try {
          await navigator.clipboard.writeText(selection)
          term.clearSelection()
        } catch {}
      } else {
        if(nativeInput.current){
          nativePaste.current?.({source:'clipboard'})
        }else handleSmartPaste(term)
      }
    }
    termRef.current.addEventListener('contextmenu', contextMenuHandler)
    termRef.current.addEventListener('dragover', dragOverHandler)
    termRef.current.addEventListener('drop', dropHandler)

    return () => {
      // 先暂存已经回放的内容，分屏重挂载可从同一版本继续。
      try { scrollback.detach(bufferView, ptyIdRef.current !== null) }
      catch (error) { console.error('[Session] 暂存终端缓冲失败:', error) }
      disposed = true
      clearTimeout(footerTimer)
      display.reset()
      syncPromptRef.current=undefined
      clearTimeout(previewTimer)
      renderPreview.dispose()
      previewScroll.dispose()
      previewHook()
      previewInput.current=undefined
      previewBind.current=undefined
      stopWaiting()
      composition?.dispose()
      openObserver?.disconnect()
      openObserver = null
      resizeObserver.disconnect()
      if (fitTimer) clearTimeout(fitTimer)
      if (initCmdTimer) clearTimeout(initCmdTimer)
      ptyDataUnsubRef.current?.()
      termRef.current?.removeEventListener('dragover', dragOverHandler)
      termRef.current?.removeEventListener('drop', dropHandler)
      termRef.current?.removeEventListener('contextmenu', contextMenuHandler)
      const resetHandler = (termRef.current as any)?.__resetPtyHandler
      if (resetHandler) window.removeEventListener('ttmux:reset-pty', resetHandler)
      const key = activePane.current.bufferKey
      const save = window.ttmux?.session?.saveBuffer
      if (key && save) void scrollback.flush(key, save).catch(error => console.error('[Session]', error))
      // 摘掉外部 capture 登记，释放已卸载的终端引用。
      try {
        const tbl = (window as any).__ttmuxBuffers as Map<number, () => string> | undefined
        tbl?.delete(pane.id)
      } catch {}
      // xterm.js 5.5.0 的 Viewport 会在 open 后排队一次延迟同步；让它先完成再销毁渲染服务。
      setTimeout(() => term.dispose(), 0)
    }
  }, [])

  // ─── T3：让设置面板里的字体/字号/行高/光标真正生效 ───
  // 原实现把这些值写死在 Terminal 构造参数里（fontFamily: '"Cascadia Code"...'），
  // SettingsPanel 存了配置但终端从不读取，用户改完等于没改。
  useEffect(() => {
    const applyConfig = (cfg: any) => {
      const term = xtermRef.current
      if (!term || !cfg) return
      let changed = false
      if (cfg.fontFamily && cfg.fontFamily !== term.options.fontFamily) {
        term.options.fontFamily = cfg.fontFamily; changed = true
      }
      if (cfg.fontSize && cfg.fontSize !== term.options.fontSize) {
        term.options.fontSize = cfg.fontSize; changed = true
      }
      if (cfg.lineHeight && cfg.lineHeight !== term.options.lineHeight) {
        term.options.lineHeight = cfg.lineHeight; changed = true
      }
      if (typeof cfg.cursorBlink === 'boolean') setCursorBlink(cfg.cursorBlink)
      if (cfg.cursorStyle && cfg.cursorStyle !== term.options.cursorStyle) {
        term.options.cursorStyle = cfg.cursorStyle
      }
      // 字体度量变化会改变 cols/rows，必须重新 fit 并把新尺寸同步给 PTY，
      // 否则终端换行位置与实际不符（表现为输出错行）
      if (changed) {
        try {
          fitRef.current?.fit()
          const ptyId = ptyIdRef.current
          if (ptyId != null) {
            window.ttmux.pty.resize(ptyId, term.cols, term.rows)
          }
        } catch {}
      }
    }

    // 首次挂载：异步读配置后应用（Terminal 在同步 effect 中构造，不能 await）
    let cancelled = false
    window.ttmux?.config?.load?.()
      .then((cfg: any) => { if (!cancelled) applyConfig(cfg) })
      .catch(() => {})

    // 设置面板保存后广播（SettingsPanel.tsx:73）
    const onConfigUpdated = (e: Event) => applyConfig((e as CustomEvent).detail)
    window.addEventListener('ttmux:config-updated', onConfigUpdated)
    return () => {
      cancelled = true
      window.removeEventListener('ttmux:config-updated', onConfigUpdated)
    }
  }, [])

  // 主题变化时动态更新 xterm 配色
  useEffect(() => {
    const term = xtermRef.current
    if (!term) return
    const xt = themes[currentTheme].xterm
    term.options.theme = {
      background: xt.background,
      foreground: xt.foreground,
      cursor: xt.cursor,
      cursorAccent: xt.cursorAccent,
      selectionBackground: xt.selectionBackground,
      black: xt.black,
      red: xt.red,
      green: xt.green,
      yellow: xt.yellow,
      blue: xt.blue,
      magenta: xt.magenta,
      cyan: xt.cyan,
      white: xt.white,
      brightBlack: xt.brightBlack,
      brightRed: xt.brightRed,
      brightGreen: xt.brightGreen,
      brightYellow: xt.brightYellow,
      brightBlue: xt.brightBlue,
      brightMagenta: xt.brightMagenta,
      brightCyan: xt.brightCyan,
      brightWhite: xt.brightWhite,
    }
  }, [currentTheme])

  // 启动时加载 PATH 命令列表
  useEffect(() => {
    completionEngine.loadCommands()
  }, [])

  // 监听 xterm 光标移动 → 读取当前输入 → 更新补全建议
  // 用 onCursorMove 比拦截 keydown 更可靠（覆盖方向键、PSReadLine 自动补全、复制粘贴等所有场景）
  // 用 setInterval 轮询挂载，等待 xterm 创建完成
  useEffect(() => {
    let disposer: any = null
    let timer: any = null
    const tryMount = () => {
      const term = xtermRef.current
      if (!term) return false
      const updateSuggestion = () => {
        if(nativeInput.current)return
        try {
          const input = readCurrentInput(term)
          updateCurrentInputState(input)
          if (!input || input.length < 1) {
            updateSuggestionState(null)
            cycleIndexRef.current = 0
            lastInputForCycleRef.current = ''
            return
          }
          // 输入变化时重置 cycle index
          if (input !== lastInputForCycleRef.current) {
            cycleIndexRef.current = 0
            lastInputForCycleRef.current = input
          }
          const s = completionEngine.getBestSuggestion(input, cycleIndexRef.current)
          updateSuggestionState(s && s !== input ? s : null)
        } catch {}
      }
      const debounced = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(updateSuggestion, 30)
      }
      disposer = term.onCursorMove(debounced)
      return true
    }
    if (!tryMount()) {
      const interval = setInterval(() => {
        if (tryMount()) clearInterval(interval)
      }, 100)
      return () => {
        clearInterval(interval)
        if (timer) clearTimeout(timer)
        try { disposer?.dispose() } catch {}
      }
    }
    return () => {
      if (timer) clearTimeout(timer)
      try { disposer?.dispose() } catch {}
    }
  }, [])

  return (
    <div data-chat={conversation} data-native-cli={managed && raw} data-cursor-blink={cursorBlink}
      className="terminal-page w-full h-full relative flex flex-col" style={{ minHeight:'100px' }}
      onFocusCapture={event => {
        const target: EventTarget = event.target
        if (target === composerInput.current) lastInput.current = 'composer'
        if (target === xtermRef.current?.textarea) lastInput.current = 'terminal'
      }}>
      {!managed&&<div className="terminal-identity" data-claude={Boolean(pane.remote?.claudeSessionId)}>
        <b>{pane.remote?.claudeSessionId?'Claude Code':pane.remote?'SSH 终端':pane.title || '本地终端'}</b>
        <small>{[pane.remote?.host || '本机',pane.remote?.root || pane.localStart?.cwd || pane.cwd].filter(Boolean).join('　·　')}</small>
      </div>}
      {managed&&visible&&active&&toolbarSlot&&createPortal(<div className="chat-mode" aria-label="会话视图"><button aria-pressed={!raw} onClick={()=>selectView(false)}>会话模式</button><button aria-pressed={raw} onClick={()=>selectView(true)}>终端模式</button></div>,toolbarSlot)}
      <div className="chat-main-column relative flex-1 min-h-0">
        <div ref={termRef} className="terminal-surface absolute inset-0" onPasteCapture={e=>{
          if(!nativeInput.current)return
          e.preventDefault();e.stopPropagation()
          nativePaste.current?.({source:'clipboard'})
        }} style={{visibility:conversation?'hidden':'visible'}}/>
        {managed&&<div className="conversation-surface absolute inset-0" hidden={raw}><ConversationPane terminalBusy={controlBusy} terminalRuntime={ready?terminalRuntime:undefined} hasDockedPrompt={approvals.length>0||Boolean(terminalPrompt)} approvalTool={approvals[0]?.tool} hasQuestionPrompt={Boolean(terminalPrompt)} questionTitle={terminalPrompt?.title} outbox={outbox} onHistoryEvents={onHistoryEvents} livePreview={connection&&preview?.tracker===previewTracker?preview.value:undefined} inspector={inspector} heading={sessionHeading||pane.title||'Claude 会话'} visible={visible && !raw} syncActive={visible} key={[pane.remote?.host,pane.remote?.claudeSessionId,pane.remote?.root].join('|')} pane={pane} terminal={()=>selectView(true)}/></div>}
      </div>
      {(managed||pane.ptyId!=null) && <RemoteComposer key={[pane.remote?.host,pane.remote?.claudeSessionId||pane.id].join('|')}
        inputRef={composerInput} pasteHandler={nativePaste} pasteTerminal={text=>{if(nativeInput.current)xtermRef.current?.paste(text)}} raw={managed && raw} visible={selected} status={pane.remoteStatus} openTerminal={()=>selectView(true)}
        readLocalInput={readLocalInput} readTerminalLines={readTerminalLines} onExtendedKeys={handleExtendedKeys} onControlBusy={setControlBusy}
        terminalPrompt={promptView} approvals={approvals} onRespondApproval={respondApproval} terminalRuntime={ready?terminalRuntime:undefined}
        outbox={outbox} connected={ready} remote={pane.remote} paneId={pane.id} pty={pane.ptyId} screenMode={screenMode}
        send={text=>{previewInput.current?.(text);xtermRef.current?.paste(text);void window.ttmux.pty.write(pane.ptyId!,'\r')}}/>}
      {managed&&<div className="chat-inspector-slot" hidden={!conversation} ref={setInspector}/>}
      {/* T2：Block 视图（Ctrl+Shift+O 切换） */}
      <BlockOverlay
        blocks={blocks}
        visible={showBlocks}
        onClose={() => { setShowBlocks(false); xtermRef.current?.focus() }}
      />
      {/* T1：终端内搜索（Ctrl+F 唤起）。SearchBar 已自带输入/聚焦/Esc，此处只接线 */}
      {showSearch && (
        <SearchBar
          onSearch={(query, direction) => {
            const addon = searchAddonRef.current
            if (!addon || !query) return
            const opts = { decorations: {
              matchBackground: '#ffcc0055',
              activeMatchBackground: '#ff9900aa',
              // 这两项是 ISearchDecorationOptions 的必填字段（右侧概览标尺颜色）
              matchOverviewRuler: '#ffcc00',
              activeMatchColorOverviewRuler: '#ff9900',
            } }
            try {
              if (direction === 'next') addon.findNext(query, opts)
              else addon.findPrevious(query, opts)
            } catch {}
          }}
          onClose={() => {
            setShowSearch(false)
            try { searchAddonRef.current?.clearDecorations() } catch {}
            xtermRef.current?.focus()
          }}
        />
      )}
      <TabCompletion
        suggestion={completionSuggestion}
        input={currentInput}
        visible={!raw && !!completionSuggestion}
      />
    </div>
  )
}

// placeholder ↔ path 映射（占位符回查路径）
const placeholderMap = new Map<string, string>()

export function resolveImagePlaceholder(text: string): string {
  // 把 [img#N] 替换为真实路径
  return text.replace(/\[img#\d+\]/g, (match) => {
    const path = placeholderMap.get(match)
    return path ? path : match
  })
}

// 智能粘贴处理
async function handleSmartPaste(term: Terminal) {
  try {
    // 1. 先检查剪贴板是否有图片（截图）
    if (window.ttmux?.paste) {
      const result = await window.ttmux.paste.image()
      if (result && typeof result === 'object' && result.placeholder) {
        // 截图：插入 [img#N] 占位符，记录映射
        placeholderMap.set(result.placeholder, result.path)
        const ptyId = (term as any).__ptyId
        if (ptyId != null) {
          window.ttmux.pty.write(ptyId, result.placeholder)
        } else {
          term.paste(result.placeholder)
        }
        debug('Paste', `Inserted ${result.placeholder} -> ${result.path}`)
        return
      }
    }

    // 2. 没有图片，读取普通文本粘贴
    const text = await navigator.clipboard.readText()
    if (text) {
      term.paste(text)
    }
  } catch (e) {
    try {
      const text = await navigator.clipboard.readText()
      if (text) term.paste(text)
    } catch {}
  }
}
