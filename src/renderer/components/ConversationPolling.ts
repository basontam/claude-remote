import type {TranscriptPage} from '../../shared/conversation'

const WRITE_RETRY_DELAYS=[780,1600]
const ERROR_DELAYS=[1500,5000,15000,30000]
const ACTIVE_MIN_INTERVAL=750
const ACTIVITY_DELAY=100
const TERMINAL_CONTROL=/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g

export interface ConversationBinding {pty:number;pane:number;session?:string;connection?:string}

export interface ConversationActivity {kind:'prompt'|'pre_tool'|'post_tool'|'approval'|'stop';tool?:string}

export function pollConversation(binding:ConversationBinding,read:()=>Promise<TranscriptPage>,
  receive:(page:TranscriptPage)=>void,reportError:(message:string)=>void,onActivity?:(kind:ConversationActivity)=>void){
  let closed=false,reading=false,requested=false,immediate=false
  let retry=WRITE_RETRY_DELAYS.length,failures=0,lastRead=-Infinity,scheduled=Infinity,seenHook=0,seenPhase=''
  let checked=false
  let timer:ReturnType<typeof setTimeout>|undefined

  function schedule(delay:number){
    if(closed||document.hidden||!Number.isFinite(delay))return
    const next=performance.now()+delay
    if(next>=scheduled)return
    scheduled=next
    clearTimeout(timer)
    timer=setTimeout(run,delay)
  }

  function wake(now=false){
    if(closed||document.hidden)return
    // 失败时保持当前退避。用户刷新或重新回到前台可立即重试。
    if(failures&&!now&&(reading||Number.isFinite(scheduled)))return
    failures=0
    retry=now?WRITE_RETRY_DELAYS.length:0
    if(reading){requested=true;immediate||=now;return}
    schedule(now?0:activityDelay())
  }

  function activityDelay(){
    return Math.max(ACTIVITY_DELAY,lastRead+ACTIVE_MIN_INTERVAL-performance.now())
  }

  async function run(){
    scheduled=Infinity
    if(closed||document.hidden)return
    reading=true
    lastRead=performance.now()
    let delay=Infinity
    try{
      const page=await read()
      if(closed)return
      if(!checked&&page.complete===false&&!page.more)retry=0
      checked=true
      receive(page)
      failures=0
      // 活动可能先于日志落盘。只补读有限次，读到轮末即停止补读。
      if(!requested&&page.events.some(event=>event.kind==='end'))retry=WRITE_RETRY_DELAYS.length
      delay=page.more?20:WRITE_RETRY_DELAYS[retry++]??Infinity
    }catch(error){
      if(!closed)reportError((error as Error).message)
      delay=ERROR_DELAYS[failures++]??Infinity
    }finally{
      reading=false
      if(requested&&(!failures||immediate))delay=Math.min(delay,immediate?0:activityDelay())
      requested=immediate=false
      schedule(delay)
    }
  }

  function visibility(){
    if(document.hidden){
      clearTimeout(timer)
      scheduled=Infinity
      requested=immediate=false
    }else wake(true)
  }
  const focus=()=>{if(!reading&&!Number.isFinite(scheduled))wake(true)}

  // 只让当前 PTY 的可见输出催促读取，忽略纯光标/状态控制帧。
  const removeData=window.ttmux.pty.onData((id,data,token)=>{
    if(id===binding.pty&&(!token||token===binding.connection)&&/[^\s\x00-\x1f\x7f]/.test(data.replace(TERMINAL_CONTROL,'')))wake()
  })
  const removeHook=window.ttmux.claude.onUpdate(states=>{
    // 主进程已按会话和连接校验 OSC；提示、工具、审批及结束都可唤醒。
    const state=states[binding.pane],control=state?.remoteControl
    const marker=control?.activitySeq??control?.phaseAt??0
    if(binding.session&&binding.connection&&state?.sessionId===binding.session&&
      control?.connection===binding.connection&&Number.isFinite(marker)&&marker>0&&
      (marker>seenHook||marker===seenHook&&!control.activitySeq&&control.phase!==seenPhase)){
      seenHook=marker
      seenPhase=control.phase
      onActivity?.({kind:control.activityKind??(control.phase==='idle'?'stop':control.phase==='approval'?'approval':'prompt'),
        tool:state.currentTool??undefined})
      wake()
    }
  })
  const onManualWake=(event:Event)=>{
    const detail=(event as CustomEvent<{paneId?:number}>).detail
    if(detail?.paneId===binding.pane)wake(true)
  }
  window.addEventListener('ttmux:conversation-wake',onManualWake)
  document.addEventListener('visibilitychange',visibility)
  window.addEventListener('focus',focus)
  wake(true)
  return {refresh:()=>wake(true),stop:()=>{
    closed=true
    clearTimeout(timer)
    removeData()
    removeHook()
    window.removeEventListener('ttmux:conversation-wake',onManualWake)
    document.removeEventListener('visibilitychange',visibility)
    window.removeEventListener('focus',focus)
  }}
}
