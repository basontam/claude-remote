import React,{useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import type {RemoteBinding,RemoteStatus} from '../../shared/remoteWorkspace'
import {createPortal} from 'react-dom'
import StatusQuotas from './StatusQuotas'
import {modeLabels,effortLabels,composerModelTitle,modelName,modelOptionIndex,selectablePermissionModes,samePermissionMode,type ApprovalAction,type RemoteApprovalItem} from '../../shared/sessionControls'
import {useSessionControls} from './useSessionControls'
import ConversationApprovalCard from './ConversationApprovalCard'
import TerminalPromptCard from './TerminalPromptCard'
import type {TerminalPromptView} from './TerminalPromptCard'
import {handoffNote} from '../utils/projectHandoff'
import Icon from './WorkbenchIcon'
import CaptureRegion from './CaptureRegion'
import ComposerCompletion, { detectCompletionQuery, type CompletionItem } from './ComposerCompletion'
import {
  classifySubmittedSlash,
  composeSubmissionWithSkills,
  extractCommandReceiptFromLines,
  SKILL_SOURCE_LABELS,
  type RemoteCommandCatalog,
  type RemoteSkillEntry,
} from '../../shared/composerCommands'
import {copiedRemoteReference} from './fileReference'
import {windowsClipboardPath} from '../utils/windowsClipboardPath'
import {steerSequenceForHint,type LocalTerminalInput,type ScreenMode,type TerminalRuntimeState} from '../utils/sessionFooter'
import type {ConversationOutbox} from './ConversationOutbox'

export type TerminalPaste={source:'clipboard';nativeKey?:boolean}|{source:'files';paths:string[]}|{source:'reference';host:string;path:string}|{source:'text';text:string}
interface Props {outbox:ConversationOutbox;inputRef:React.RefObject<HTMLTextAreaElement>; raw?:boolean; pasteHandler:React.MutableRefObject<((item:TerminalPaste)=>void)|null>;pasteTerminal:(text:string)=>void;readLocalInput?:()=>LocalTerminalInput|undefined;readTerminalLines?:()=>string[];onExtendedKeys?:(enabled:boolean)=>void;onControlBusy?:(busy:boolean)=>void;terminalPrompt?:TerminalPromptView;terminalRuntime?:TerminalRuntimeState;approvals?:RemoteApprovalItem[];onRespondApproval?:(requestId:string,action:ApprovalAction,reason?:string)=>Promise<string|undefined>;pty:number|null; connected:boolean; remote?:RemoteBinding; status?:RemoteStatus; visible:boolean; openTerminal:()=>void; paneId:number; send:(s:string)=>void; screenMode?:ScreenMode}
type Attachment={path:string;label:'已上传'|'本地'|'远端'}
type Transfer={id:string;name:string;size:number;done:number;state:'上传中'|'已就绪'|'失败';result?:string}
type CommandReceipt={id:string;command:string;text:string;at:number}
type GuardConfirm={text:string;command:string;message:string;prevDraft:string;prevAttachments:Attachment[];prevSkills:RemoteSkillEntry[]}
const exitsSession = (command:string) => /^\/(exit|quit)$/i.test(command)
function amount(n:number){return n>=1048576?(n/1048576).toFixed(1)+' MiB':Math.ceil(n/1024)+' KiB'}

export default function RemoteComposer({outbox,inputRef:input,raw=false,pasteHandler,pasteTerminal,readLocalInput,readTerminalLines,onExtendedKeys,onControlBusy,terminalPrompt,terminalRuntime,approvals,onRespondApproval,pty,remote,paneId,send,connected,status,visible,openTerminal,screenMode}:Props){
  const [draft,setDraft]=useState('')
  const [draftTransferDismissed,setDraftTransferDismissed]=useState(false)
  const wrap=useRef<HTMLDivElement>(null)
  const nativeSession=useMemo(()=>raw&&visible&&connected?Symbol():undefined,[raw,visible,connected,pty,remote?.host,remote?.session,remote?.root,remote?.attachmentRoot,remote?.claudeSessionId,status?.identity,status?.clientToken])
  const nativeKey=useRef(nativeSession)
  useLayoutEffect(()=>{
    nativeKey.current=nativeSession
    return ()=>{nativeKey.current=undefined}
  },[nativeSession])
  const [pathChoice,setPathChoice]=useState<{text:string;path:string;destination:symbol}>()
  const choice=pathChoice?.destination===nativeSession?pathChoice:undefined
  const choiceDialog=useRef<HTMLElement>(null)
  useEffect(()=>{
    if(choice)choiceDialog.current?.focus({preventScroll:true})
    else if(pathChoice)setPathChoice(undefined)
  },[choice,pathChoice])
  const [attachments,setAttachments]=useState<Attachment[]>([])
  const [selectedSkills,setSelectedSkills]=useState<RemoteSkillEntry[]>([])
  const draftOccupied=useRef(false)
  useLayoutEffect(()=>{draftOccupied.current=Boolean(draft||attachments.length||selectedSkills.length)},[draft,attachments,selectedSkills])
  const [remoteCatalog,setRemoteCatalog]=useState<RemoteCommandCatalog>({skills:[],commands:[]})
  const [loadingCatalog,setLoadingCatalog]=useState(false)
  const catalogReqRef=useRef(0)
  const [pendingGuard,setPendingGuard]=useState<GuardConfirm|null>(null)
  const [commandReceipts,setCommandReceipts]=useState<CommandReceipt[]>([])
  const [pendingReceiptCmd,setPendingReceiptCmd]=useState('')
  const [copiedReceiptId,setCopiedReceiptId]=useState('')
  const receiptWatcherRef=useRef<{timer?:ReturnType<typeof setInterval>;timeout?:ReturnType<typeof setTimeout>}>({})
  const [transfers,setTransfers]=useState<Transfer[]>([])
  const [showTransfers,setShowTransfers]=useState(false)
  const [notice,setNotice]=useState('')
  const [capture,setCapture]=useState('')
  const [busy,setBusy]=useState(false)
  const [popup,setPopup]=useState<''|'plus'|'context'|'mode'|'model'|'effort'>('')
  const [confirmHighRisk,setConfirmHighRisk]=useState(false)
  const [interrupting,setInterrupting]=useState(false)
  const [stopGuard,setStopGuard]=useState(false)
  const stopGuardTimer=useRef<ReturnType<typeof setTimeout>>()
  const [completionIndex,setCompletionIndex]=useState(0)
  const [completionDismissed,setCompletionDismissed]=useState(false)
  const completionItems=useRef<CompletionItem[]>([])
  const handleCompletionItems=useCallback((items:CompletionItem[])=>{completionItems.current=items},[])
  const stopReceiptWatcher=useCallback(()=>{
    if(receiptWatcherRef.current.timer)clearInterval(receiptWatcherRef.current.timer)
    if(receiptWatcherRef.current.timeout)clearTimeout(receiptWatcherRef.current.timeout)
    receiptWatcherRef.current={}
    setPendingReceiptCmd('')
  },[])
  const commandSession=JSON.stringify([pty,connected,remote?.host,remote?.session,remote?.claudeSessionId,remote?.root,remote?.attachmentRoot,status?.identity,status?.clientToken])
  const commandEpoch=useRef(0)
  const commandView=useRef(false)
  useLayoutEffect(()=>{commandView.current=visible&&!raw},[visible,raw])
  useLayoutEffect(()=>{
    setRemoteCatalog({skills:[],commands:[]})
    setLoadingCatalog(false)
    setSelectedSkills([])
    setPendingGuard(null)
    setCommandReceipts([])
    setCopiedReceiptId('')
    setNotice('')
    completionItems.current=[]
    setCompletionIndex(0)
    return ()=>{
      ++commandEpoch.current
      ++catalogReqRef.current
      stopReceiptWatcher()
    }
  },[commandSession,stopReceiptWatcher])
  useEffect(()=>{setCompletionDismissed(false);setPendingGuard(null)},[draft,attachments,selectedSkills])
  useEffect(()=>()=>{clearTimeout(stopGuardTimer.current);stopReceiptWatcher()},[stopReceiptWatcher])
  const toolbar=useRef<HTMLDivElement>(null)
  const trigger=useRef<HTMLButtonElement|null>(null)
  const mac = /Mac/.test(navigator.platform)
  const sendNowShortcut = mac ? '⌘ Return' : 'Ctrl+Enter'
  const managed=!!remote?.claudeSessionId
  const loadRemoteCatalog=useCallback((force=false)=>{
    if(!managed || !connected || !remote?.host || !window.ttmux?.remote?.commands)return
    const reqId=++catalogReqRef.current
    setLoadingCatalog(true)
    void window.ttmux.remote.commands(remote.host,remote.root,force).then(catalog=>{
      if(catalogReqRef.current!==reqId)return
      setRemoteCatalog(catalog||{skills:[],commands:[]})
    },()=>{
      /* 保留上次目录 */
    }).finally(()=>{
      if(catalogReqRef.current===reqId)setLoadingCatalog(false)
    })
  },[managed,connected,remote?.host,remote?.root])
  useEffect(()=>{
    if(managed && connected && visible && remote?.host)loadRemoteCatalog(false)
  },[managed,connected,visible,remote?.host,commandSession,loadRemoteCatalog])
  useEffect(()=>{
    if(raw)stopReceiptWatcher()
  },[raw,stopReceiptWatcher])
  const target=connected && pty!=null && remote?.claudeSessionId && status?.clientToken && status.identity?
    {id:pty,sid:remote.claudeSessionId,token:status.clientToken,identity:status.identity}:undefined
  const outgoing=React.useSyncExternalStore(outbox.subscribe,outbox.get)
  const head=outgoing.items.find(item=>item.cursor)??outgoing.items[0]
  const firstWaiting=outbox.next(true)
  const next=outbox.next()
  const [slowHead,setSlowHead]=useState<number>()
  const queueWaiting=!!target && visible && !raw && !popup && outgoing.baseline===target.token && next?.identity===target.identity
  const verifyEnd=!!target && visible && !raw && !popup && head?.identity===target.identity && head?.state==='received' && !!head.busySince && outgoing.items.length>1
  const requestId=next && head ? [head.id,next.id,next.after,next.forceToken?'立即':'顺序'].join('-') : undefined
  const control=useSessionControls(target,paneId,visible,popup==='model'||popup==='effort'?popup:undefined,()=>{setPopup('');openTerminal()},screenMode,raw,queueWaiting||verifyEnd,requestId,staleField=>setPopup(staleField),readLocalInput)
  useEffect(()=>{onExtendedKeys?.(control.extendedKeys)},[control.extendedKeys,onExtendedKeys])
  const isControlBusy = connected && (control.phase === 'busy' || control.phase === 'approval')
  const isPromptBusy = Boolean(managed && connected && (control.phase === 'busy' || terminalRuntime?.screenBusy))
  useEffect(()=>{onControlBusy?.(isControlBusy)},[isControlBusy,onControlBusy])
  const autoDetachNextAt = useRef(0)
  useEffect(()=>{
    if(!connected || !visible || !control.shared || !control.canControl || control.pending || control.menu)return
    if(Date.now() < autoDetachNextAt.current)return
    autoDetachNextAt.current = Date.now() + 8000
    void control.detachOtherClients()
  },[connected,visible,control.shared,control.canControl,control.pending,control.menu,control.detachOtherClients])
  useEffect(()=>{if(!raw)setDraftTransferDismissed(false)},[raw])
  useEffect(()=>{setDraftTransferDismissed(false)},[draft])
  const controlBarrier=control.hasPendingIntents || control.failedIntents.length>0
  const firstConnection=useRef<{token:string;identity:string}>()
  useLayoutEffect(()=>{
    if(target && !firstConnection.current)firstConnection.current={token:target.token,identity:target.identity}
  },[target?.token,target?.identity])
  const defaults=(!firstConnection.current || (target?.token===firstConnection.current.token && target.identity===firstConnection.current.identity))?
    remote?.initialControls:undefined
  const mode=control.mode || defaults?.mode
  const model=control.model || defaults?.observedModel || defaults?.model
  const modelSource=defaults?.observedModel?'新建时的远端终端':'创建时配置'
  const modelLabel=model?composerModelTitle(model):defaults?.modelDefault?'远端默认':'模型待回传'
  const initialEffort=defaults && (!model || !defaults.model || modelName(defaults.model)===modelName(model))?defaults.effort:undefined
  const effortLabel=control.effortDisplay.label!=='待确认'?control.effortDisplay.label:
    initialEffort?effortLabels[initialEffort]||'默认':defaults?.effortDefault?'远端默认':'待确认'
  const effortIsDefault=!control.effort && effortLabel!=='待确认'
  const effortButtonLabel=effortIsDefault && effortLabel!=='默认' && effortLabel!=='远端默认'?effortLabel+'（默认）':effortLabel
  const field=popup==='model'||popup==='effort'?popup:undefined
  const sourceCatalog=defaults?.catalog
  const initialCatalog=field && sourceCatalog && (!control.scope || sourceCatalog.scope===control.scope) &&
    (sourceCatalog.expires[field]??0)>Date.now() && (field==='model'||!!model && sourceCatalog.effortModel===model) &&
    sourceCatalog[field]?.length?sourceCatalog:undefined
  const suggestions=field && (initialCatalog?.[field] ?? (field==='model'?defaults?.modelOptions:undefined))
  const [requested,setRequested]=useState<{field:'model'|'effort';label:string;type?:string|null;token:string;scope?:string;model?:string;expires?:number}>()
  const [choiceNotice,setChoiceNotice]=useState('')
  useEffect(()=>{
    if(!requested)return
    if(!visible || raw || field!==requested.field || !target || target.token!==requested.token || control.changedScope ||
       control.readError || control.lookupError || (control.shared && !control.canControl) || ['busy','approval','draft'].includes(control.phase)){setRequested(undefined);return}
    if(!control.choices || (!control.menu && !control.canSelect && !control.canQueueControls))return
    const index=field==='effort'?control.choices.indexOf(requested.label):modelOptionIndex(control.choices,control.modelTypes,requested.label)
    setRequested(undefined)
    if(index<0 || (requested.scope && requested.scope!==control.scope) || (requested.model && requested.model!==control.reportedModel) ||
       (requested.expires && Date.now()>=requested.expires) || (requested.type && requested.type!==control.modelTypes?.[index])){
      setChoiceNotice('当前会话返回的选项已更新，请重新选择');return
    }
    if(index===control.checked){closePopup();return}
    void control.choose(field,index).then(applied=>{if(applied)setPopup('')})
  },[requested,visible,raw,field,target?.token,control.choices,control.menu,control.canSelect,control.canQueueControls,control.phase,control.changedScope,control.readError,control.lookupError,control.shared,control.scope,control.reportedModel])
  const forceBlocked=!!control.menu||!!control.pending||controlBarrier||['approval','menu','draft'].includes(control.phase)
  useEffect(()=>{
    if(queueWaiting&&next&&control.queueBusyAt)outbox.observeQueueWait(next.id,control.queueBusyAt)
  },[outbox,queueWaiting,next,control.queueBusyAt])
  useEffect(()=>{
    const proof=control.queueDrain
    if(!queueWaiting || controlBarrier || !target || !next || !proof)return
    const nativeBusy=proof.nativeInput==='busy'
    // 忙碌时普通消息先停留在输入框上方的待发队列栏中，支持随时一键插话发送、编辑或删除；
    // 仅当用户主动点击立即插话（forceToken）或远端回到空闲（!nativeBusy）时送入终端。
    if(nativeBusy&&!next.forceToken)return
    if(next.forceToken && (target.token!==next.forceToken || nativeBusy&&(!proof.sendNow||!proof.exclusive))){
      outbox.refuse(next.id);setNotice('此时无法单独送出这条消息，可按普通消息发送或撤回编辑。');return
    }
    if(!control.takeQueueDrain(outbox.threshold(next),next.queued&&!next.forceToken,!!next.forceToken||nativeBusy))return
    const wantsSteer = !!next.forceToken && nativeBusy
    let steerSequence: string | undefined
    let action: 'enter' | 'sendNow' | 'directSteer' = 'enter'
    if (wantsSteer) {
      if (proof.localDirect) {
        const liveSnap = readLocalInput?.() ?? control.localInput
        if (!liveSnap || liveSnap.phase !== 'busy' || !liveSnap.emptyPrompt || liveSnap.queuedOnScreen) {
          outbox.refuse(next.id)
          setNotice('终端状态已变化或存在原生排队，已暂停插队，可按普通消息发送或重试。')
          return
        }
        action = 'directSteer'
        steerSequence = steerSequenceForHint(liveSnap.sendNowHint ?? proof.sendNowHint, control.extendedKeys)
      } else {
        action = 'sendNow'
      }
    }
    if(!outbox.begin(next.id,target.identity,wantsSteer))return
    void outbox.prepareLongMessage(next.id,next.text).then(prepared=>{
      if(prepared)void window.ttmux.pty.submitMessageDetailed(target,next.text,action,steerSequence).then(result=>{
        outbox.written(next.id,result.status)
        if(result.status==='written'){
          setTimeout(()=>{window.dispatchEvent(new CustomEvent('ttmux:conversation-wake',{detail:{paneId}}))},120)
        }
        if(result.reason)setNotice(result.reason)
        else if((action==='sendNow'||action==='directSteer')&&result.status==='unavailable')setNotice('远端未接受单条立即送出。消息仍在队列，可按普通消息发送或撤回编辑。')
      },()=>outbox.written(next.id,'uncertain'))
      else outbox.written(next.id,'unavailable')
    },()=>outbox.written(next.id,'unavailable'))
  },[outbox,queueWaiting,controlBarrier,next,head,control.queueDrain,target?.token])
  useEffect(()=>{
    if(control.phase==='busy'&&head)outbox.observeBusy(head.id)
    if(verifyEnd&&head?.busySince&&control.queueDrain&&control.takeQueueDrain(head.busySince,false))outbox.finishIdle(head.id)
  },[outbox,head,control.phase,control.queueDrain,verifyEnd])
  useEffect(()=>{
    setSlowHead(undefined)
    if(!head||!['waiting','received','awaiting'].includes(head.state))return
    const timer=setTimeout(()=>setSlowHead(head.id),head.state==='awaiting'?15000:6500)
    return ()=>clearTimeout(timer)
  },[head?.id,head?.state])
  useEffect(()=>{
    if(connected){
      if(target?.identity)outbox.reconcileReconnect(target.identity)
      return
    }
    for(const item of outgoing.items){
      if(item.state==='waiting'&&item.forceToken)outbox.refuse(item.id)
      else outbox.unconfirmed(item.id)
    }
  },[outbox,outgoing,connected,target?.identity])
  const context=connected?control.context:undefined
  const currentContext=!!context?.sampledAt && Date.now()-context.sampledAt<60000
  const ringPercent=context?.percent
  const previousRaw=useRef(raw)
  useEffect(()=>{
    if(previousRaw.current && !raw && visible && connected && managed && !control.pending && !control.menu)void control.refresh()
    previousRaw.current=raw
  },[raw,visible,connected,managed])
  const obstructed=['approval','draft'].includes(control.phase)
  const formatPeerIdle=(sec:number|undefined)=>sec==null?'':sec>=3600?`已静默 ${Math.floor(sec/3600)} 小时`:sec>=60?`已静默 ${Math.floor(sec/60)} 分钟`:`已静默 ${sec} 秒`
  const sharedPeerLabel=control.shared
    ?(control.canControl
      ?`多端共享（其他端${formatPeerIdle(control.peerIdleSeconds)||'已静默'}）`
      :'其他设备正在活跃输入，请稍候')
    :''
  const controlStatus=control.rechecking && !control.choices?(control.read?'正在重新读取远端状态…':'正在读取远端状态…'):control.readError ||
    (obstructed?'终端空闲后可切换':(control.shared && !control.canControl)?'其他设备正在活跃输入，请稍候或断开其他连接':undefined)
  const retryControls=<button className="session-refresh" disabled={!control.canRead||control.rechecking||control.pending} onClick={()=>void control.retry()}>重新读取</button>
  const detachPeersBtn=control.shared && control.canControl && <button type="button" className="session-refresh" disabled={control.pending} onClick={()=>void control.detachOtherClients()}>断开其他静默连接</button>
  const menuBlocking=(name:typeof popup)=>!connected || (!!control.menu && popup!==name)
  const modeOptions=useMemo(()=>{
    const base:string[]=control.availableModes?.length?[...control.availableModes]:[...selectablePermissionModes]
    if(mode && !base.some(item=>samePermissionMode(item,mode)) && Object.hasOwn(modeLabels,mode))base.unshift(mode)
    return base
  },[control.availableModes,mode])
  const canPickMode=connected && !obstructed && (!control.shared || control.canControl) && (control.canCycle || control.phase==='busy' || !control.read)
  function closePopup(){
    setRequested(undefined)
    if(control.pending && !control.loadingOptions && !!control.menu)return
    control.cancelNative()
    setPopup('')
    setConfirmHighRisk(false)
    trigger.current?.focus()
  }
  useEffect(()=>{setPopup('');setConfirmHighRisk(false)},[pty,remote?.claudeSessionId,status?.identity,status?.clientToken,connected,visible])
  useEffect(()=>{
    if(!popup)return
    const escape=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();closePopup()}}
    const outside=(e:PointerEvent)=>{if(!toolbar.current?.contains(e.target as Node))closePopup()}
    document.addEventListener('keydown',escape);document.addEventListener('pointerdown',outside)
    return ()=>{document.removeEventListener('keydown',escape);document.removeEventListener('pointerdown',outside)}
  })
  function toggle(name:typeof popup,button:HTMLButtonElement){
    if(popup===name){closePopup();return}
    if(control.menu)return
    if(managed && ['model','effort','mode','context'].includes(name) && !control.hasPendingIntents &&
      (control.needsNative || !control.reportedModel || (name==='mode' && !control.canCycle) ||
        (['model','effort'].includes(name) && control.phase==='menu' && !control.openMenuField)))void control.refresh()
    trigger.current=button
    setChoiceNotice('')
    setRequested(undefined)
    setPopup(name)
    setConfirmHighRisk(false)
  }
  const ready=useRef(connected)
  ready.current=connected
  const job=useRef('')
  useEffect(()=>{if(!connected){setCapture('');if(job.current)void window.ttmux.attachments.cancel(job.current)}},[connected])
  async function chooseFiles(){
    if(!ready.current)return
    try{
      const paths=await window.ttmux.attachments.pick()
      if(paths.length)await addFiles(paths)
    }catch(e){setNotice(String(e))}
  }
  const history=useRef<string[]>([])
  const position=useRef(0)
  const savedDraft=useRef('')
  function attach(path:string,label:Attachment['label']){
    if(!ready.current)return
    setAttachments(list=>list.some(item=>item.path===path)?list:[...list,{path,label}])
  }
  function reference(ref:{host:string;path:string}){
    if(!remote || ref.host!==remote.host){setNotice('这个文件属于另一台主机，请切换到对应会话');return}
    attach(ref.path,'远端')
  }
  useEffect(()=>{
    const insert=(event:Event)=>{
      const d=(event as CustomEvent).detail
      if(!ready.current || d?.paneId!==paneId || typeof d.text!=='string')return
      if(d.quote && (!d.sid || d.sid!==remote?.claudeSessionId || !visible))return
      const content=d.quote?d.text.replace(/\r\n?/g,'\n').split('\n').map((line:string)=>'> '+line).join('\n')+'\n\n':d.text
      setDraft(s=>s?s+'\n'+content:content)
      if(d.quote)requestAnimationFrame(()=>{const el=input.current;if(el){el.focus();el.setSelectionRange(el.value.length,el.value.length)}})
    }
    window.addEventListener('ttmux:draft',insert)
    return ()=>window.removeEventListener('ttmux:draft',insert)
  },[paneId,remote?.claudeSessionId,visible])
  useEffect(()=>window.ttmux.workbench.progress((key,p)=>{
    if(key!==job.current)return
    setTransfers(items=>items.map(t=>t.id===key?{...t,size:p.totalBytes||0,done:p.completedBytes}:t))
    if(p.totalBytes>=8*1024*1024)setShowTransfers(true)
  }),[])
  useEffect(()=>()=>{if(job.current)void window.ttmux.attachments.cancel(job.current)},[])
  async function addFiles(paths:string[],destination?:symbol){
    if(!ready.current || pty==null || busy || job.current)return
    setNotice('')
    if(!remote){
      for(const path of paths){const file=path || (await window.ttmux.paste.image())?.path;if(file)attach(file,'本地')}
      return
    }
    if(!connected){setNotice('请等待远端连接完成后再上传');return}
    setBusy(true)
    try{
      for(const path of paths){
        if(!ready.current || destination && destination!==nativeKey.current)break
        const id=crypto.randomUUID(),name=path&&!path.startsWith('clipboard:')?path.split(/[\\/]/).pop()||path:'剪贴板截图.png'
        job.current=id
        setTransfers(list=>[{id,name,size:0,done:0,state:'上传中' as const},...list].slice(0,30))
        const result=await window.ttmux.attachments.send(pty,id,path)
        setTransfers(list=>list.map(t=>t.id===id?{...t,state:'已就绪',result,done:t.size}:t))
        if(!destination)attach(result,'已上传')
        else if(nativeKey.current===destination)pasteTerminal(pathArgument(result)+' ')
        else{setShowTransfers(true);setNotice('附件已上传，终端已切换，可在传输记录中查看远端路径。')}
      }
    }catch(e){
      const id=job.current,message=String(e)
      setTransfers(list=>list.map(t=>t.id===id?{...t,state:'失败',result:message}:t))
      setNotice(message)
    }finally{job.current='';setBusy(false)}
  }
  function pathArgument(path:string){
    if(/[\x00-\x1f\x7f]/u.test(path))throw Error('路径包含终端控制字符')
    return /[\s"'\\]/u.test(path)?JSON.stringify(path):path
  }
  async function nativePaste(item:TerminalPaste){
    const destination=nativeKey.current
    if(!destination)return
    try{
      if(item.source==='clipboard'){
        const data=await window.ttmux.attachments.clipboard()
        if(nativeKey.current!==destination)return
        const ref=copiedRemoteReference(data.text)
        if(data.files.length)item={source:'files',paths:data.files}
        else if(data.image)item={source:'files',paths:[data.imageId||'']}
        else if(ref)item={source:'reference',...ref}
        else if(data.text)item={source:'text',text:data.text}
        else{if(item.nativeKey&&pty!=null)await window.ttmux.pty.write(pty,'\x16');return}
      }
      if(item.source==='files'){
        if(job.current){setNotice('正在上传附件，请等当前传输完成。');return}
        await addFiles(item.paths,destination)
      }else if(item.source==='reference'){
        if(item.host!==remote?.host)throw Error('文件属于另一台远端主机')
        pasteTerminal(pathArgument(item.path)+' ')
      }else{
        const path=windowsClipboardPath(item.text)
        if(path)setPathChoice({text:item.text,path,destination})
        else pasteTerminal(item.text)
      }
    }catch(error){setNotice(String(error))}
  }
  function finishPathChoice(action:'upload'|'text'|'cancel'){
    if(!choice || choice.destination!==nativeKey.current)return
    setPathChoice(undefined)
    wrap.current?.closest('.terminal-page')?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')?.focus({preventScroll:true})
    if(action==='upload')void addFiles([choice.path],choice.destination)
    if(action==='text')pasteTerminal(choice.text)
  }
  useEffect(()=>{
    if(!raw||!visible)return
    const receive=(item:TerminalPaste)=>{void nativePaste(item)}
    pasteHandler.current=receive
    return ()=>{if(pasteHandler.current===receive)pasteHandler.current=null}
  })
  async function paste(){
    if(!ready.current)return
    try{
      const data=await window.ttmux.attachments.clipboard(),ref=copiedRemoteReference(data.text)
      if(!ready.current)return
      if(data.files.length)await addFiles(data.files)
      else if(data.image)await addFiles([remote?data.imageId||'':''])
      else if(ref)reference(ref)
      else setDraft(s=>s+data.text)
    }catch(e){setNotice(String(e))}
  }
  async function screenshot(){if(!ready.current)return;try{const image=await window.ttmux.attachments.capture();if(ready.current)setCapture(image)}catch(e){setNotice(String(e))}}
  async function finishCapture(rect:{x:number;y:number;width:number;height:number}|null){
    setCapture('')
    try{const path=await window.ttmux.attachments.crop(rect);if(path)await addFiles([path])}catch(e){setNotice(String(e))}
  }
  function resubmit(id:number,text?:string){
    if(!text?.trim())return
    if(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)){setNotice('消息包含终端控制字符，请移除后发送。');return}
    setNotice('')
    outbox.submitEdit(id,managed && !ready.current,target?.identity)
  }
  function runControlSlash(targetField:'model'|'effort'|'plan'){
    setDraft('')
    setNotice('')
    setPendingGuard(null)
    if(targetField==='plan'){
      if(!connected){setNotice('远端尚未连接，无法切换计划模式。');return}
      if(samePermissionMode('plan',mode)){setNotice('当前已处于计划模式。');return}
      if(!control.selectMode('plan'))setNotice('当前终端状态暂不允许切换模式，可点击下方模式按钮核对。')
      return
    }
    if(control.menu){setNotice('远端正打开原生菜单，请先关闭或完成当前菜单。');return}
    if(managed && !control.hasPendingIntents &&
      (control.needsNative || !control.reportedModel || (control.phase==='menu' && !control.openMenuField))){
      void control.refresh()
    }
    setChoiceNotice('')
    setRequested(undefined)
    setConfirmHighRisk(false)
    setPopup(targetField)
  }
  function armReceiptWatcher(command:string,beforeLines:string[]){
    stopReceiptWatcher()
    if(!readTerminalLines)return
    setPendingReceiptCmd(command)
    let lastExtracted=''
    let stableTicks=0
    const finish=(text?:string)=>{
      stopReceiptWatcher()
      if(text){
        setCommandReceipts(prev=>[{id:crypto.randomUUID(),command,text,at:Date.now()},...prev].slice(0,3))
      }else{
        setNotice(`${command} 已发送至远端，如未见回执可在终端模式查看。`)
      }
    }
    receiptWatcherRef.current.timer=setInterval(()=>{
      const localSnap=readLocalInput?.()
      if(localSnap?.phase==='menu'){
        stopReceiptWatcher()
        setNotice(`${command} 打开了终端交互界面，请在终端模式中继续。`)
        if(commandView.current)openTerminal()
        return
      }
      const currentLines=readTerminalLines()
      const extracted=extractCommandReceiptFromLines(beforeLines,currentLines,command)
      if(!extracted)return
      if(extracted===lastExtracted)stableTicks++
      else{lastExtracted=extracted;stableTicks=0}
      if(stableTicks>=2 || (localSnap?.phase==='idle' && stableTicks>=1)){
        finish(extracted)
      }
    },160)
    receiptWatcherRef.current.timeout=setTimeout(()=>{
      finish(lastExtracted || undefined)
    },5500)
  }
  function sendDirectSlashCommand(
    text:string,
    command:string,
    behavior:'exec'|'receipt'|'terminal'|'guarded',
    restore:{prevDraft:string;prevAttachments:Attachment[];prevSkills:RemoteSkillEntry[]},
  ){
    if(!ready.current || !target){
      setNotice(`远端尚未连接就绪，连接恢复后即可执行 ${command}。`)
      return
    }
    const localPhase=readLocalInput?.()?.phase
    const outboxBusy=outbox.get().items.some(item=>item.state!=='received')
    if(control.phase==='busy' || localPhase==='busy' || outboxBusy){
      setNotice(`当前远端正在处理上一轮任务，请等本轮结束后再执行 ${command}（旁问可使用 /btw）。`)
      return
    }
    if(forceBlocked || localPhase==='approval' || localPhase==='menu' || localPhase==='draft'){
      setNotice(`终端存在未处理的审批、菜单或草稿，请先处理后再执行 ${command}。`)
      return
    }
    if(control.shared && !control.canControl){
      setNotice(`其他设备正在活跃操作此会话，请稍候再执行 ${command}。`)
      return
    }
    const beforeLines=behavior==='receipt'?(readTerminalLines?.()??[]):[]
    const epoch=commandEpoch.current
    history.current.push(text)
    position.current=history.current.length;savedDraft.current=''
    setDraft('');setAttachments([]);setSelectedSkills([]);setPendingGuard(null)
    draftOccupied.current=false
    window.dispatchEvent(new CustomEvent('ttmux:conversation-scroll-bottom',{detail:{paneId}}))
    clearTimeout(stopGuardTimer.current)
    setStopGuard(true)
    stopGuardTimer.current=setTimeout(()=>setStopGuard(false),400)
    void window.ttmux.pty.submitMessageDetailed(target,text,'enter').then(result=>{
      if(epoch!==commandEpoch.current)return
      if(result.status!=='written'){
        if(result.status==='unavailable' && !draftOccupied.current){
          setDraft(restore.prevDraft);setAttachments(restore.prevAttachments);setSelectedSkills(restore.prevSkills)
        }
        setNotice(result.reason || (result.status==='unavailable' ? `${command} 未发送。` : `${command} 可能已经发送，请在终端核对后再决定是否重试。`))
        return
      }
      if(exitsSession(command)){
        setNotice(`已发送 ${command}。远端退出后，此会话的所有连接都会断开。`)
      }else if(behavior==='terminal' || behavior==='guarded'){
        setNotice(`已发送 ${command}，请在终端中继续操作（完成后可切回会话模式）。`)
        if(commandView.current)openTerminal()
      }else if(behavior==='receipt'){
        if(commandView.current)armReceiptWatcher(command,beforeLines)
      }else{
        if(/^\/(?:clear|rename|add-dir|export|model|effort)\b/i.test(command)){
          setTimeout(()=>{if(epoch===commandEpoch.current)void control.refresh()},450)
        }
      }
    },()=>{
      if(epoch===commandEpoch.current)setNotice(`未收到 ${command} 的发送回执，请先在终端核对。`)
    })
  }
  function applyCompletion(item:CompletionItem,start:number){
    if(item.kind==='slash'){
      if(item.behavior==='control' && item.entry.controlTarget){
        completionItems.current=[]
        setCompletionIndex(0)
        setCompletionDismissed(false)
        runControlSlash(item.entry.controlTarget)
        return
      }
      setDraft(item.insert)
    }else if(item.kind==='skill'){
      setDraft(prev=>prev.slice(0,start))
      setSelectedSkills(list=>list.some(s=>s.command.toLowerCase()===item.skill.command.toLowerCase())?list:[...list,item.skill])
    }else{
      setDraft(prev=>prev.slice(0,start))
      attach(item.fullPath,'远端')
    }
    completionItems.current=[]
    setCompletionIndex(0)
    setCompletionDismissed(false)
    requestAnimationFrame(()=>input.current?.focus())
  }
  async function interruptCurrent(){
    if(!target || interrupting || stopGuard || !window.ttmuxSessionControls)return
    setInterrupting(true)
    setNotice('')
    try{
      const reply=await window.ttmuxSessionControls(target,{op:'interrupt'})
      if(reply.reason)setNotice(reply.reason)
      else {
        setNotice('已向远端发送中断指令（Esc）')
        // Claude Code 收到 Esc 后常不触发 Stop hook，主动延迟刷新以尽快退出 busy 态
        setTimeout(()=>void control.refresh(),350)
      }
    }catch{
      setNotice('中断指令未确认，请在终端模式核对')
    }finally{
      setInterrupting(false)
    }
  }
  function submit(force=false){
    const hasPayload=Boolean(draft.trim()||attachments.length||selectedSkills.length)
    if(busy||(!hasPayload&&!(force&&managed)))return
    const prevDraft=draft,prevAttachments=attachments,prevSkills=selectedSkills
    const composedBody=composeSubmissionWithSkills(selectedSkills,draft.trim().replace(/\r\n?/g,'\n'))
    const text=[composedBody,...attachments.map(a=>'"'+a.path.replaceAll('"','\\"')+'"')].filter(Boolean).join(' ')
    if(managed){
      if(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)){setNotice('消息包含终端控制字符，请移除后发送。');return}
      setNotice('')
      // 旁问有独立的原生回执，超时后须在终端核对，避免重复发送。
      if(/^\/btw$/i.test(text)){
        setNotice('请在 /btw 后输入旁问内容，例如：/btw 这个配置在哪里定义？')
        return
      }
      const btwMatch=/^\/btw\s+([\s\S]+)$/i.exec(text)
      if(btwMatch && ready.current && target && window.ttmuxSessionControls){
        const query=btwMatch[1].trim()
        if(query){
          const epoch=commandEpoch.current
          history.current.push(text)
          position.current=history.current.length;savedDraft.current=''
          setDraft('');setAttachments([]);setSelectedSkills([])
          window.dispatchEvent(new CustomEvent('ttmux:conversation-scroll-bottom',{detail:{paneId}}))
          setNotice('正在发送旁问（/btw）…')
          void window.ttmuxSessionControls(target,{op:'btw',query}).then(reply=>{
            if(epoch!==commandEpoch.current)return
            setNotice(reply.reason || (reply.receipt==='btw'?'旁问已发送（/btw），可在终端模式查看旁问浮窗。':'未收到旁问回执，请先在终端核对。'))
          },()=>{if(epoch===commandEpoch.current)setNotice('未收到旁问回执，请先在终端核对。')})
          return
        }
      }
      const slashInfo=classifySubmittedSlash(text,remoteCatalog)
      if(slashInfo){
        if(slashInfo.behavior==='control'){
          if(slashInfo.controlTarget){
            runControlSlash(slashInfo.controlTarget)
            return
          }
          sendDirectSlashCommand(text,slashInfo.command,'exec',{prevDraft,prevAttachments,prevSkills})
          return
        }
        if(slashInfo.behavior==='guarded'){
          setPendingGuard({
            text,
            command:slashInfo.command,
            message:slashInfo.guardMessage || `确认向远端发送 ${slashInfo.command} 并在终端中继续操作？`,
            prevDraft,
            prevAttachments,
            prevSkills,
          })
          return
        }
        sendDirectSlashCommand(text,slashInfo.command,slashInfo.behavior,{prevDraft,prevAttachments,prevSkills})
        return
      }
      if(!ready.current || !target){
        if(!text)return
        outbox.enqueueOffline(text,remote?.identity || status?.identity || '')
        window.dispatchEvent(new CustomEvent('ttmux:auto-reconnect-pane',{detail:{paneId}}))
      }else{
        if(force&&forceBlocked){
          setNotice('请先在终端模式中处理审批、菜单或已有草稿。');return
        }
        if(!text){
          if(force&&firstWaiting)outbox.requestImmediate(firstWaiting.id,target.identity,target.token)
          return
        }
        const id=outbox.enqueue(text,target.identity,['busy','approval','draft','menu'].includes(control.phase)||isPromptBusy||!!control.menu||!!control.pending)
        if(force)outbox.requestImmediate(id,target.identity,target.token)
      }
    }else{
      if(!ready.current||pty==null)return
      send(text)
    }
    if(text)history.current.push(text)
    position.current=history.current.length;savedDraft.current=''
    setDraft('');setAttachments([]);setSelectedSkills([])
    window.dispatchEvent(new CustomEvent('ttmux:conversation-scroll-bottom',{detail:{paneId}}))
    clearTimeout(stopGuardTimer.current)
    setStopGuard(true)
    stopGuardTimer.current=setTimeout(()=>setStopGuard(false),400)
  }
  function browse(step:number){
    const list=history.current
    if(position.current===list.length)savedDraft.current=draft
    position.current=Math.max(0,Math.min(list.length,position.current+step))
    setDraft(list[position.current]??savedDraft.current)
  }
  const transferBox=showTransfers?(<section role="dialog" aria-label="上传附件" className="transfer-pop">
        <header><b>{busy?'正在上传附件':'附件传输记录'}</b><button aria-label="关闭传输记录" onClick={()=>setShowTransfers(false)}>×</button></header>
        <small>{remote?.host}</small>{!transfers.length && <p>暂无传输记录</p>}
        {transfers.map(t=><article key={t.id}><b>{t.name}</b>　{t.state}<progress max={Math.max(t.size,1)} value={t.state==='已就绪'?Math.max(t.size,1):t.done}/>
          <small>{amount(t.done)} / {amount(t.size)}{t.size>0?'　'+Math.round(100*t.done/t.size)+'%':''}</small>{t.result && <code>{t.result}</code>}
          {t.state==='上传中' && <button onClick={()=>void window.ttmux.attachments.cancel(t.id)}>取消上传</button>}</article>)}</section>):null
  async function clearTerminalDraft(lines:number){
    if(!target)return
    setNotice('')
    const cleared=await window.ttmux.pty.clearDraft?.(target,lines)
    if(cleared)setTimeout(()=>void control.refresh(),160)
    else setNotice('当前无法清空终端草稿，请前往终端模式核对。')
  }
  async function pullTerminalDraft(text:string,lines:number){
    if(!target)return
    setDraft(prev=>prev.trim()?prev+'\n'+text:text)
    await clearTerminalDraft(lines)
    requestAnimationFrame(()=>{const el=input.current;if(el){el.focus();el.setSelectionRange(el.value.length,el.value.length)}})
  }
  const rawDraftText=control.localInput?.draftText?.trim() || ''
  const suppressTransientControlDraft=
    control.pending || control.hasPendingIntents || !!control.menu || control.phase==='menu' ||
    ((popup==='model'||popup==='effort') && /^\/(?:model|effort)(?:\s|$)/.test(rawDraftText))
  const terminalDraft=managed && connected && control.localInput?.draftText && !suppressTransientControlDraft ? control.localInput : undefined
  const hasComposerContent=Boolean(draft.trim()||attachments.length||selectedSkills.length)
  const ghostSuggestion=managed && connected && !raw && !hasComposerContent &&
    control.localInput?.suggestionText && !['approval','menu'].includes(control.phase)
    ? control.localInput.suggestionText
    : ''
  function acceptGhostSuggestion(){
    if(!ghostSuggestion)return
    setDraft(ghostSuggestion)
    requestAnimationFrame(()=>{const el=input.current;if(el){el.focus();el.setSelectionRange(el.value.length,el.value.length)}})
  }
  const showDraftToTerminal=Boolean(raw && managed && connected && draft.trim() && !draftTransferDismissed && !terminalDraft?.draftText)
  const hasHookApprovals=Boolean(!raw && managed && connected && approvals && approvals.length>0 && onRespondApproval)
  const showTerminalPrompt=Boolean(!raw && managed && connected && pty!=null && terminalPrompt && !hasHookApprovals && popup!=='model' && popup!=='effort' && !control.openMenuField)
  const hasDockedPrompt=hasHookApprovals || showTerminalPrompt
  const nativePage=raw&&visible?wrap.current?.closest('.terminal-page'):null
  const quotaSlot=visible && managed?document.getElementById('status-quota-slot'):null
  // 忙碌时排队的待发消息、编辑中及失败/超时核对条目集中展示在输入框上方的贴合队列栏。
  const visibleOutboxItems=outgoing.items.filter(item=>{
    if(item.state==='waiting' && item.queued)return true
    if(item.state==='offline-waiting' || item.state==='editing' || item.state==='refused' || item.state==='uncertain')return true
    if(item===head && item.state==='awaiting' && slowHead===item.id)return true
    return false
  })
  return <div ref={wrap} className="compose-wrap" hidden={raw} data-status-anchor={visible&&!raw} data-session={remote?.claudeSessionId} data-pty={pty}>
    {nativePage && (transferBox||notice||choice||showDraftToTerminal) && createPortal(<div className="native-transfers">{transferBox}{notice&&<div className="native-transfer-notice" role="status">{notice}<button aria-label="关闭附件提示" onClick={()=>setNotice('')}>×</button></div>}
      {showDraftToTerminal && <div className="native-transfer-notice native-draft-handoff" role="status">
        <span>会话框草稿：{draft.trim().replace(/\s+/g,' ').slice(0,36)}{draft.trim().length>36?'…':''}</span>
        <button type="button" className="handoff-apply" onClick={()=>{
          const text=draft.trim()
          pasteTerminal(text)
          setDraft('')
          wrap.current?.closest('.terminal-page')?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')?.focus({preventScroll:true})
        }}>填入终端</button>
        <button type="button" aria-label="关闭草稿同步提示" onClick={()=>setDraftTransferDismissed(true)}>×</button>
      </div>}
      {choice&&<section className="transfer-pop native-path-choice" role="dialog" aria-label="粘贴本地路径" tabIndex={-1} ref={choiceDialog}
        onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();finishPathChoice('cancel')}}}>
        <header><b>粘贴本地路径</b></header>
        <p>{choice.text}</p>
        <div><button disabled={busy} onClick={()=>finishPathChoice('upload')}>上传为附件</button>
          <button onClick={()=>finishPathChoice('text')}>粘贴路径文字</button>
          <button onClick={()=>finishPathChoice('cancel')}>取消</button></div>
      </section>}
    </div>,nativePage)}
    {quotaSlot && createPortal(<StatusQuotas key={status?.clientToken} connection={status?.clientToken} host={remote!.host} pty={pty} connected={connected}/>,quotaSlot)}
    {!raw && (pendingReceiptCmd || commandReceipts.length>0) && <section className="command-receipts" aria-label="命令回执">
      {pendingReceiptCmd && <div className="command-receipt-pending" role="status">
        <span>正在等待 <code>{pendingReceiptCmd}</code> 终端输出回执…</span>
        <button type="button" onClick={()=>{stopReceiptWatcher();openTerminal()}}>去终端查看</button>
        <button type="button" aria-label="取消等待回执" onClick={stopReceiptWatcher}>×</button>
      </div>}
      {commandReceipts.map(card=><article className="command-receipt-card" key={card.id}>
        <header className="command-receipt-head">
          <code>{card.command}</code>
          <small>{new Date(card.at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})}</small>
          <span className="command-receipt-actions">
            <button type="button" onClick={async()=>{
              const epoch=commandEpoch.current
              try{await window.ttmux.copyText(card.text)}catch{
                if(epoch===commandEpoch.current)setNotice('复制回执失败。')
                return
              }
              if(epoch!==commandEpoch.current)return
              setCopiedReceiptId(card.id)
              setTimeout(()=>setCopiedReceiptId(cur=>cur===card.id?'':cur),1500)
            }}>{copiedReceiptId===card.id?'已复制':'复制'}</button>
            <button type="button" onClick={openTerminal}>去终端</button>
            <button type="button" aria-label="关闭命令回执" onClick={()=>setCommandReceipts(list=>list.filter(r=>r.id!==card.id))}>×</button>
          </span>
        </header>
        <pre className="command-receipt-body">{card.text}</pre>
      </article>)}
    </section>}
    {!raw && pendingGuard && <div className="command-guard-bar" role="alert">
      <div className="command-guard-text">
        <b>确认执行 <code>{pendingGuard.command}</code></b>
        <span>{pendingGuard.message}</span>
      </div>
      <div className="command-guard-actions">
        <button type="button" className="danger" onClick={()=>{
          const g=pendingGuard
          setPendingGuard(null)
          sendDirectSlashCommand(g.text,g.command,'guarded',{prevDraft:g.prevDraft,prevAttachments:g.prevAttachments,prevSkills:g.prevSkills})
        }}>{exitsSession(pendingGuard.command)?'确认退出远端会话':'确认发送并去终端'}</button>
        <button type="button" onClick={()=>{setPendingGuard(null);requestAnimationFrame(()=>input.current?.focus())}}>取消</button>
      </div>
    </div>}
    {!raw && terminalDraft?.draftText && <div className="terminal-draft-banner" role="status">
      <span className="terminal-draft-preview" title={terminalDraft.draftText}>
        终端已有草稿：{terminalDraft.draftText.replace(/\s+/g,' ').slice(0,64)}{terminalDraft.draftText.length>64?'…':''}
      </span>
      <span className="terminal-draft-actions">
        <button type="button" onClick={()=>void pullTerminalDraft(terminalDraft.draftText!,terminalDraft.draftLines??1)}>拉入输入框</button>
        <button type="button" onClick={()=>void clearTerminalDraft(terminalDraft.draftLines??1)}>清空</button>
        <button type="button" onClick={openTerminal}>去终端</button>
      </span>
    </div>}
    {managed&&(visibleOutboxItems.length>0||outgoing.receipt)&&<section className="composer-outbox" data-docked={!hasDockedPrompt&&visibleOutboxItems.length>0?'true':undefined} data-receipt-only={visibleOutboxItems.length===0?'true':undefined} aria-label="待发消息队列">
      {visibleOutboxItems.map(item=>{
        const showStatus=item.state!=='waiting'&&item.state!=='editing'
        const statusText={waiting:'排队中','offline-waiting':'待重连',editing:'',writing:'发送中',awaiting:'待确认','native-queued':'远端排队',received:'已收到',refused:'未发送',uncertain:'待核对'}[item.state]
        const canSendNow=item.state==='waiting'&&!!target&&item.identity===target.identity&&firstWaiting?.id===item.id&&!item.forceToken&&!forceBlocked&&!control.shared
        return <div className="outbox-row" key={item.id} data-state={item.state}>
          <span className="outbox-grip" aria-hidden="true">
            <svg viewBox="0 0 12 16" width="11" height="14" fill="currentColor">
              <circle cx="3.5" cy="3" r="1.15"/><circle cx="8.5" cy="3" r="1.15"/>
              <circle cx="3.5" cy="8" r="1.15"/><circle cx="8.5" cy="8" r="1.15"/>
              <circle cx="3.5" cy="13" r="1.15"/><circle cx="8.5" cy="13" r="1.15"/>
            </svg>
          </span>
          {item.state==='editing'?<textarea className="outbox-editor" aria-label="编辑待发消息" autoFocus rows={1}
            value={item.editText??item.text} onChange={e=>outbox.updateEdit(item.id,e.target.value)}
            onKeyDown={e=>{
              if(e.nativeEvent.isComposing||e.nativeEvent.keyCode===229)return
              if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();if(!e.repeat)resubmit(item.id,item.editText)}
              else if(e.key==='Escape'){e.preventDefault();resubmit(item.id,item.text)}
            }}/>:
            <span className="outbox-text" title={item.text}>{item.text}</span>}
          {showStatus&&<small className="outbox-badge" role="status">{statusText}</small>}
          <span className="outbox-actions">
            {item.state==='waiting'&&<>
              <button type="button" className="outbox-icon-btn send-now" aria-label="立即插话发送" title={canSendNow?`立即插话发送（直接插入当前运行中的回合）`:firstWaiting?.id!==item.id?'请先送出上一条待发消息':'当前暂不可立即插话'} disabled={!canSendNow} onClick={()=>{
                if(target){
                  setNotice('')
                  outbox.requestImmediate(item.id,target.identity,target.token)
                  window.dispatchEvent(new CustomEvent('ttmux:conversation-scroll-bottom',{detail:{paneId}}))
                }
              }}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3.2 4.3 16.2 10 13.4l5.7 2.8L10 3.2Z"/></svg>
              </button>
              <button type="button" className="outbox-icon-btn" aria-label="编辑待发消息" title="编辑" onClick={()=>outbox.edit(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13.5 3.6a1.9 1.9 0 0 1 2.7 2.7L7.3 15.2l-3.7 1 1-3.7 8.9-8.9Z"/><path d="M11.6 5.5 14.3 8.2"/><path d="M12.5 16.5h4.2"/></svg>
              </button>
              <button type="button" className="outbox-icon-btn danger" aria-label="移出队列" title="移出队列" onClick={()=>outbox.remove(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.8 5.5h12.4"/><path d="M7.8 5.5V4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1v1.5"/><path d="M5.4 5.5l.8 10a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4l.8-10"/><path d="M10 8.8v4.8"/></svg>
              </button>
            </>}
            {item.state==='offline-waiting'&&<>
              <button type="button" className="outbox-icon-btn" aria-label="编辑待发消息" title="编辑" onClick={()=>outbox.edit(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13.5 3.6a1.9 1.9 0 0 1 2.7 2.7L7.3 15.2l-3.7 1 1-3.7 8.9-8.9Z"/><path d="M11.6 5.5 14.3 8.2"/><path d="M12.5 16.5h4.2"/></svg>
              </button>
              <button type="button" className="outbox-icon-btn danger" aria-label="移出队列" title="移出队列" onClick={()=>outbox.remove(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.8 5.5h12.4"/><path d="M7.8 5.5V4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1v1.5"/><path d="M5.4 5.5l.8 10a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4l.8-10"/><path d="M10 8.8v4.8"/></svg>
              </button>
            </>}
            {item.state==='editing'&&<>
              <button type="button" className="outbox-icon-btn send-now" aria-label="保存修改" title="保存（Enter）" disabled={!item.editText?.trim()} onClick={()=>resubmit(item.id,item.editText)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4.5 10.5 3.6 3.6 7.4-8"/></svg>
              </button>
              <button type="button" className="outbox-icon-btn danger" aria-label="移出队列" title="移出队列" onClick={()=>outbox.remove(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.8 5.5h12.4"/><path d="M7.8 5.5V4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1v1.5"/><path d="M5.4 5.5l.8 10a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4l.8-10"/><path d="M10 8.8v4.8"/></svg>
              </button>
            </>}
            {item.state==='refused'&&<>
              <button type="button" className="outbox-text-btn" disabled={!connected} onClick={()=>outbox.retry(item.id)}>{item.forceToken?'排队发送':'重试'}</button>
              <button type="button" className="outbox-icon-btn" aria-label="编辑待发消息" title="编辑" onClick={()=>outbox.edit(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13.5 3.6a1.9 1.9 0 0 1 2.7 2.7L7.3 15.2l-3.7 1 1-3.7 8.9-8.9Z"/><path d="M11.6 5.5 14.3 8.2"/><path d="M12.5 16.5h4.2"/></svg>
              </button>
              <button type="button" className="outbox-icon-btn danger" aria-label="移出队列" title="移出队列" onClick={()=>outbox.remove(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.8 5.5h12.4"/><path d="M7.8 5.5V4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1v1.5"/><path d="M5.4 5.5l.8 10a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4l.8-10"/><path d="M10 8.8v4.8"/></svg>
              </button>
            </>}
            {(item.state==='uncertain'||item===head&&item.state==='awaiting'&&slowHead===item.id)&&<>
              <button type="button" className="outbox-text-btn" onClick={openTerminal}>去终端</button>
              <button type="button" className="outbox-icon-btn danger" aria-label="已核对移出队列" title="已核对，移出队列" onClick={()=>outbox.remove(item.id)}>
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.8 5.5h12.4"/><path d="M7.8 5.5V4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1v1.5"/><path d="M5.4 5.5l.8 10a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4l.8-10"/><path d="M10 8.8v4.8"/></svg>
              </button>
            </>}
          </span>
        </div>
      })}
      {queueWaiting&&control.hasPendingIntents&&<small className="outbox-foot" role="status">正在应用已选配置，随后发送消息…</small>}
      {queueWaiting&&!control.hasPendingIntents&&control.failedIntents.length>0&&<small className="outbox-foot barrier-warning" role="status">配置同步未完成，已暂停自动发送　<button type="button" onClick={()=>control.retryAllFailed()}>重试配置</button><button type="button" onClick={()=>control.dismissAllIntents()}>忽略配置直接发送</button></small>}
      {queueWaiting&&!controlBarrier&&control.queueDrainReason&&next?.queued&&control.phase!=='busy'&&<small className="outbox-foot">{control.queueDrainReason}</small>}
      {head&&head.state!=='awaiting'&&head.state!=='received'&&slowHead===head.id&&(queueWaiting||verifyEnd)&&!controlBarrier&&control.phase!=='busy'&&!control.queueDrainReason&&<small className="outbox-foot">{control.phase==='menu'?'远端原生菜单待处理':'等待远端输入状态'}　{control.canDismissMenu&&<button type="button" onClick={()=>void control.dismissRemoteMenu()}>关闭远端菜单</button>}<button type="button" onClick={()=>void control.refresh()}>重新检查</button></small>}
      {outgoing.receipt&&<small className="outbox-foot" role="status">{outgoing.receipt}</small>}
    </section>}
    {hasDockedPrompt && <div className="composer-prompt-dock">
      {hasHookApprovals
        ? approvals!.map(item=><ConversationApprovalCard key={item.id} item={item} onRespond={onRespondApproval!} onOpenTerminal={openTerminal}/>)
        : <TerminalPromptCard key={JSON.stringify([commandSession,terminalPrompt!.prompt.id])} {...terminalPrompt!} shared={control.shared} onOpenTerminal={openTerminal}/>}
    </div>}
    <section className="cli-composer" data-locked={!managed && !connected} aria-label="会话输入" onDragOver={e=>e.preventDefault()} onDrop={e=>{
      e.preventDefault();if(!ready.current)return;const raw=e.dataTransfer.getData('application/x-ttmux-reference')
      if(raw){try{reference(JSON.parse(raw))}catch{setNotice('无法识别文件引用')};return}
      if(e.dataTransfer.files.length)void addFiles(Array.from(e.dataTransfer.files,f=>window.ttmux.paste.pathForFile(f)))
    }}>
      <ComposerCompletion
        key={commandSession}
        draft={draft}
        pty={pty}
        connected={connected}
        managed={managed}
        dismissed={completionDismissed}
        remoteCatalog={remoteCatalog}
        loadingCatalog={loadingCatalog}
        onRefreshCatalog={()=>loadRemoteCatalog(true)}
        activeIndex={completionIndex}
        onIndexChange={setCompletionIndex}
        onItemsChange={handleCompletionItems}
        onSelect={applyCompletion}
      />
      <div className="attach-chips">
        {selectedSkills.map(s=><span className="attach-chip skill-chip" key={s.command} title={s.description || s.command}><span className="skill-star" aria-hidden="true">✦</span><code>{s.name}</code><small>{s.plugin || SKILL_SOURCE_LABELS[s.source]}</small><button type="button" disabled={!managed && !connected} aria-label={'移除技能 '+s.name} onClick={()=>setSelectedSkills(list=>list.filter(v=>v.command!==s.command))}>×</button></span>)}
        {(()=>{let imgSeq=0;return attachments.map(a=>{const name=a.path.split('/').pop()||a.path;const isPhoto=/\.(png|jpe?g|gif|webp|heic|heif|bmp|svg)$/i.test(name);const label=isPhoto?`图片${++imgSeq}`:name;return <span className="attach-chip" key={a.path}><Icon name="clip"/><small>{a.label}</small><code title={a.path}>{label}</code><button disabled={!connected} aria-label={'移除 '+a.path} onClick={()=>{setAttachments(list=>list.filter(v=>v!==a));if(pty!==null&&a.path.includes('/.tmp/'))void window.ttmux.attachments.remove?.(pty,a.path)}}>×</button></span>})})()}
      </div>
      <div className="compose-input"><b aria-hidden="true">❯</b><textarea ref={input} disabled={!managed && !connected} tabIndex={visible && !raw ? 0 : -1} rows={Math.min(4,draft.split('\n').length)} spellCheck={false} aria-label="CLI 对话输入框" placeholder={ghostSuggestion || (connected?"继续对话，/ 命令 · @ 调用技能或引用文件，或拖入文件…":managed?"输入消息，发送后将自动在后台连接并送达…":"等待远端会话连接后输入…")} value={draft} onChange={e=>setDraft(e.target.value)}
        onContextMenu={e=>{e.preventDefault();void paste()}} onPaste={e=>{
          const files=Array.from(e.clipboardData.files),ref=copiedRemoteReference(e.clipboardData.getData('text/plain'))
          if(files.length){e.preventDefault();void addFiles(files.map(f=>window.ttmux.paste.pathForFile(f)))}
          else if(ref){e.preventDefault();reference(ref)}
        }} onKeyDown={e=>{
          if(e.nativeEvent.isComposing||e.nativeEvent.keyCode===229||e.altKey)return
          const activeCompletion=completionItems.current
          if(activeCompletion.length>0){
            if(e.key==='ArrowDown'){e.preventDefault();setCompletionIndex(i=>(i+1)%activeCompletion.length);return}
            if(e.key==='ArrowUp'){e.preventDefault();setCompletionIndex(i=>(i-1+activeCompletion.length)%activeCompletion.length);return}
            if(e.key==='Tab'||(e.key==='Enter'&&!e.shiftKey)){
              const detected=detectCompletionQuery(draft)
              const chosen=activeCompletion[completionIndex]??activeCompletion[0]
              if(detected&&chosen){e.preventDefault();applyCompletion(chosen,detected.start);return}
            }
            if(e.key==='Escape'){e.preventDefault();setCompletionDismissed(true);completionItems.current=[];setCompletionIndex(0);return}
          }
          if(pendingGuard && e.key==='Escape'){e.preventDefault();setPendingGuard(null);return}
          if(ghostSuggestion && !draft && !e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key==='Tab'||e.key==='ArrowRight')){
            e.preventDefault();acceptGhostSuggestion();return
          }
          if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();if(!e.repeat)submit(managed&&(e.ctrlKey||e.metaKey))}
          if(!e.shiftKey&&history.current.length&&!draft.includes('\n')&&['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();browse(e.key==='ArrowUp'?-1:1)}
        }}/></div>
      <div ref={toolbar} className={'composer-tools'+(managed?' session-control-tools':'')}>
        {managed ? <>
          <button className="session-plus" aria-label="附件操作" disabled={menuBlocking('plus')} aria-expanded={popup==='plus'} onClick={e=>toggle('plus',e.currentTarget)}><Icon name="plus"/></button>
          <button aria-label="运行模式" data-high={mode==='bypassPermissions'} data-sync={control.intents.mode?.status} title={control.intents.mode?.status==='queued'?'任务结束后自动应用':control.intents.mode?.status==='syncing'||control.intents.mode?.status==='debouncing'?'正在同步运行模式…':control.intents.mode?.error || (!control.reportedMode && defaults?'创建时配置，等待当前会话确认':undefined)} disabled={menuBlocking('mode')} aria-expanded={popup==='mode'} onClick={e=>toggle('mode',e.currentTarget)}>{mode && Object.hasOwn(modeLabels,mode)?modeLabels[mode]:defaults?'远端默认':'模式待回传'}</button>
          <button className="session-context" aria-label="上下文窗口" disabled={menuBlocking('context')} aria-expanded={popup==='context'} onClick={e=>toggle('context',e.currentTarget)} title={ringPercent!=null?'已用 '+ringPercent+'%':'上下文待回传'}>
            <i className="session-ring" style={{'--used':(ringPercent??0)+'%'} as React.CSSProperties}/></button>
          <button className="session-model" data-sync={control.intents.model?.status} title={control.intents.model?.error || control.model || (defaults?modelSource+' · '+modelLabel:undefined)} aria-label="切换模型" disabled={menuBlocking('model')} aria-expanded={popup==='model'} onClick={e=>toggle('model',e.currentTarget)}><span>{modelLabel}</span></button>
          <button className="session-effort" data-sync={control.intents.effort?.status} aria-label="推理强度" title={control.intents.effort?.error || (defaults && control.effortDisplay.label==='待确认'?'创建时配置，等待当前会话确认':control.effortDisplay.title)} disabled={menuBlocking('effort')} aria-expanded={popup==='effort'} onClick={e=>toggle('effort',e.currentTarget)}><span>{connected || defaults?effortButtonLabel:'—'}</span></button>
          {popup && <section role="dialog" aria-label="会话控制" className="session-pop" data-side={popup==='plus'||popup==='mode'?'left':'right'}>
            <h2>{{plus:'附件',mode:'远端容器内的运行模式',context:'本轮上下文',model:'此会话的模型',effort:'此会话的推理强度'}[popup]}</h2>
            {popup==='plus' && <>
              <button onClick={()=>{closePopup();window.dispatchEvent(new CustomEvent('ttmux:open-claude-workspace',{detail:{paneId}}))}}>选择工作区</button>
              <button disabled={busy} onClick={()=>{closePopup();void chooseFiles()}}>选择文件</button>
              <button disabled={busy} onClick={()=>{closePopup();void paste()}}>粘贴附件</button>
              <button disabled={busy} onClick={()=>{closePopup();void screenshot()}}>截图</button>
              <button onClick={()=>{closePopup();setShowTransfers(true)}}>传输记录</button>
              {remote && handoffNote(remote).note && <button onClick={()=>{closePopup();setDraft(s=>[s,handoffNote(remote).note].filter(Boolean).join('\n'))}}>插入上次交接</button>}
            </>}
            {popup==='mode' && (confirmHighRisk ? <>
              <p>切换到「完全访问」模式？</p>
              <p>容器内的工具操作将跳过常规审批。同一会话的其他设备也会看到变更。</p>
              <button onClick={()=>setConfirmHighRisk(false)}>取消</button>
              <button data-high="true" disabled={!canPickMode} onClick={()=>{
                if(control.selectMode('bypassPermissions',true)){setConfirmHighRisk(false);setPopup('');requestAnimationFrame(()=>trigger.current?.focus())}
              }}>确认启用完全访问</button>
            </> : <>
              {modeOptions.map(option=>{
                const active=samePermissionMode(option,mode)
                const highRisk=option==='bypassPermissions'
                const blockedHighRisk=highRisk && control.shared
                return <button key={option} data-high={highRisk||undefined} disabled={!canPickMode || blockedHighRisk} title={blockedHighRisk?'多端共享时禁止直接切换完全访问，请先断开其他静默连接':undefined} onClick={()=>{
                  if(active){closePopup();return}
                  if(highRisk){setConfirmHighRisk(true);return}
                  if(control.selectMode(option)){setPopup('');requestAnimationFrame(()=>trigger.current?.focus())}
                }}><span>{modeLabels[option]||option}</span>{active && <span>✓</span>}</button>
              })}
              {control.shared && <small role="status">{sharedPeerLabel}</small>}
              {detachPeersBtn}
              {control.phase==='busy' && <small role="status">任务运行中 · 所选模式将在本轮结束后自动应用</small>}
              {!canPickMode && <><p role="status">{controlStatus || (control.read?'当前终端尚未确认可切换模式':'正在读取远端状态…')}</p>{retryControls}</>}
              {control.intents.mode?.status==='failed' && <p role="status" className="session-pop-error">{control.intents.mode.error}</p>}
              <button className="session-refresh" onClick={()=>control.fallback('请核对原生模式提示，等待远端回报',control.reportedMode)}>在终端模式中切换</button>
            </>)}
            {popup==='context' && <>
              <p>{context?.percent!=null?context.percent+'% 已用':'等待远端回传用量'}{context?.tokens!=null?' · '+context.tokens.toLocaleString()+' tokens':''}{context?.capacity!=null?' · 窗口 '+context.capacity.toLocaleString():''}</p>
              {context?.percent!=null && <div className="session-meter"><i style={{width:context.percent+'%'}}/></div>}
              <small>{context?.sampledAt?(currentContext?(context.screen?'终端状态行':'远端采样'):'上次样本')+' · '+new Date(context.sampledAt).toLocaleString():context?'上次样本 · 采样时间未知':'等待远端回传窗口大小和用量。'}</small>
            </>}
            {(popup==='model'||popup==='effort') && (control.choices ? <>
              {choiceNotice && <p role="status">{choiceNotice}</p>}
              {!control.menu && (controlStatus || control.lookupError) &&
                <p role="status">{controlStatus || control.lookupError}</p>}
              {control.listNotice && <p role="status">{control.listNotice}</p>}
              {control.choices.map((label,index)=><button key={label} disabled={!control.menu && !control.canSelect && !control.canQueueControls} onClick={async()=>{
                if(await control.choose(popup,index)){setPopup('');requestAnimationFrame(()=>trigger.current?.focus())}
              }}><span>{popup==='effort'?effortLabels[label]||label:label}
                {popup==='model' && control.modelTypes?.[index]!==label && <span className="model-type"> · {control.modelTypes?.[index] || '型号未回传'}</span>}
              </span>{index===control.checked && <span>✓</span>}</button>)}
              {control.phase==='busy' && <small role="status">任务运行中 · 所选项将在本轮结束后自动应用</small>}
              {control.shared && <small role="status">{sharedPeerLabel} · 可安全切换</small>}
              {control.catalogSource==='lkg' && <small role="status">上次核实的选项 · 后台核对中</small>}
              {control.cached && control.checked===-1 && (popup==='model'?control.model:control.effort) && <small>当前会话 · {popup==='model'?control.model:effortLabels[control.effort!]||control.effort}</small>}
              {detachPeersBtn}
              {control.cached&&!control.canSelect?retryControls:control.cached?<button className="session-refresh" disabled={control.pending||!control.canSelect} onClick={()=>void control.openNative(popup)}>刷新选项</button>:<small>远端原生选项 · 仅此会话</small>}
            </>:<>
              {suggestions?.length ? <>
                {suggestions.map((label,index)=><button key={label} title={label} disabled={!target || obstructed || (control.shared && !control.canControl) || !!control.readError || !!control.lookupError || !!requested}
                  onClick={()=>target && setRequested({field:popup,label,token:target.token,scope:initialCatalog?.scope,expires:initialCatalog?.expires[popup],
                    model:popup==='effort'?initialCatalog?.effortModel:undefined,type:popup==='model'?initialCatalog?.modelTypes?.[index]:undefined})}>
                  {popup==='effort'?effortLabels[label]||label:composerModelTitle(label)}
                  {popup==='model' && initialCatalog?.modelTypes?.[index] && <span className="model-type"> · {initialCatalog.modelTypes[index]}</span>}
                </button>)}
                <small role="status">{requested?`已选 ${requested.field==='model'?composerModelTitle(requested.label):effortLabels[requested.label]||requested.label}，等待远端核对`:
                  initialCatalog?'上次核实的选项':'创建时配置 · 远端核对可用型号'}</small>
              </>:<p>{popup==='model'?modelLabel:effortLabel}{(defaults || model || control.effort) && <small> · {popup==='model'?(control.reportedModel?'当前会话':modelSource):control.effortDisplay.label!=='待确认'?control.effortDisplay.title:'创建时配置'}</small>}</p>}
              <p role="status">{control.changedScope?'会话范围已变化，请重新打开菜单。':controlStatus || control.lookupError ||
                (control.pending || control.canAdoptOpenMenu?'正在读取原生选项…':control.read && !control.canSelect && control.phase==='menu'
                  ?(control.openMenuField && control.openMenuField!==popup?'终端正打开其他原生菜单，请先在终端处理':'终端正打开原生菜单，请先在终端核对或关闭')
                  :control.read && !control.canSelect && control.phase!=='busy'?'当前终端尚未确认可切换':'正在读取远端选项…')}</p>
              {!control.changedScope && (control.read || control.readError || control.lookupError) && <>
                {retryControls}
                {control.phase==='menu' && !control.canAdoptOpenMenu && <>
                  {control.canDismissMenu && <button type="button" className="session-refresh" onClick={()=>void control.dismissRemoteMenu()}>关闭远端菜单</button>}
                  <button className="session-refresh" onClick={()=>control.fallback('请在终端模式中处理当前原生菜单')}>在终端中查看</button>
                </>}
              </>}
            </>)}
          </section>}
        </> : <>
        <button disabled={!connected||busy} onClick={()=>void chooseFiles()}><Icon name="clip"/>附件</button>
        <button disabled={!connected||busy} onClick={()=>void screenshot()}><Icon name="camera"/>截图</button>
        {remote && <button aria-expanded={showTransfers} onClick={()=>setShowTransfers(v=>!v)}>传输记录</button>}
        {remote && handoffNote(remote).note && <button disabled={!connected} onClick={()=>setDraft(s=>[s,handoffNote(remote).note].filter(Boolean).join('\n'))}>插入上次交接</button>}
        </>}
        {managed && connected && isPromptBusy && !hasComposerContent ? (
          <button className="send-command stop-command" aria-label="停止当前任务" title="停止本轮生成（发送 Esc）" disabled={interrupting || stopGuard || control.shared} onClick={()=>void interruptCurrent()}>
            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
          </button>
        ) : (
          <button className="send-command" aria-label={managed && isPromptBusy ? '加入待发队列' : '发送消息'} title={managed && isPromptBusy ? `加入待发队列（Enter），或 ${sendNowShortcut} 立即插话` : '发送消息（Enter）'} disabled={(!managed && !connected) || busy || !hasComposerContent} onClick={()=>submit(false)}><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button>
        )}
      </div>

      {!raw && showTransfers && transferBox}
    </section>
    {notice && <p className="compose-error" role="status">{notice}</p>}
    {managed && control.failedIntents.length>0 && <div className="session-hint-bar" role="status" data-high-risk={control.failedIntents.some(item=>item.landedOnHighRisk)||undefined}>
      <span>{control.failedIntents[0].error || '配置未同步到远端'}</span>
      <button type="button" onClick={()=>control.retryIntent(control.failedIntents[0].field)}>重试</button>
      <button type="button" onClick={()=>control.dismissIntent(control.failedIntents[0].field)}>撤销</button>
      <button type="button" onClick={()=>control.fallback('请在终端模式核对当前会话配置',control.reportedMode)}>在终端核对</button>
    </div>}
    {managed && (()=>{
      const hintText=!connected?'连接恢复后可以继续输入。':control.hint || (control.hasPendingIntents?(isPromptBusy?'已预设下一轮配置，将在任务结束后自动应用。':'正在同步所选配置…'):(ghostSuggestion && ['idle','busy'].includes(control.phase)?'':control.phase==='menu'?(hasDockedPrompt?'':'请完成原生菜单操作。'):control.shared && control.phase==='idle'?sharedPeerLabel:(isPromptBusy?(hasComposerContent?`Enter 加入待发队列 · ${sendNowShortcut} 立即插话`:''):({approval:hasDockedPrompt?'':'远端正在等待审批。',busy:'',draft:'终端模式已有输入，请先在终端处理。',idle:'',unknown:''}[control.phase]))))
      const showDismissBtn=connected && !control.hint && !control.hasPendingIntents && !hasDockedPrompt && control.phase==='menu' && control.canDismissMenu
      const showDetachBtn=connected && !control.hint && !control.hasPendingIntents && !showDismissBtn && control.shared && control.canControl && control.phase==='idle'
      return <p className="session-hint" role="status">{hintText && <span className="session-hint-text" title={hintText}>{hintText}</span>}{showDismissBtn && <button type="button" className="ghost-accept-btn" onClick={()=>void control.dismissRemoteMenu()}>关闭远端菜单</button>}{showDetachBtn && <button type="button" className="ghost-accept-btn" disabled={control.pending} onClick={()=>void control.detachOtherClients()}>断开其他静默连接</button>}</p>
    })()}
    <p className="compose-hint">Enter 提交　 ↑ ↓ 历史　 {mac ? '⌥ Return' : 'Alt + Enter'} 专注</p>
    {capture && <CaptureRegion image={capture} finish={rect=>void finishCapture(rect)}/>}
  </div>
}
