import type {ConversationEvent,ConversationHistoryUpdate} from '../../shared/conversation'
import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react'
import {advanceHistory,emptyTimeline,prependHistory,type ConversationTimeline} from './ConversationTimeline'
import {pollConversation,type ConversationActivity,type ConversationBinding} from './ConversationPolling'

interface Scope {id:number;refresh:()=>void;loading:boolean}

export function useConversationHistory(source:ConversationBinding, key:string, active:boolean,onHistoryEvents?:(update:ConversationHistoryUpdate)=>void){
  const cursor=useRef(emptyTimeline()),binding=useRef('')
  const pendingUser=useRef<ConversationEvent>(),pendingCommands=useRef<ConversationEvent[]>([]),listener=useRef(onHistoryEvents)
  const updates=useRef<ConversationHistoryUpdate[]>([])
  const [revision,bumpRevision]=useState(0)
  // 先提交正式气泡，再通知发件箱移除本地气泡。
  useLayoutEffect(()=>{
    listener.current=onHistoryEvents
  },[onHistoryEvents])
  useLayoutEffect(()=>{
    for(const update of updates.current.splice(0)){
      if(update.pty===source.pty&&update.session===source.session&&update.connection===source.connection)
        listener.current?.(update)
    }
  },[revision,source])
  const [timeline,setTimeline]=useState(cursor.current)
  const [activity,setActivity]=useState<ConversationActivity>()
  const [status,setStatus]=useState(''),[olderError,setOlderError]=useState('')
  const [loadingOlder,setLoadingOlder]=useState(false), scope=useRef<Scope>()

  const publish=useCallback((next:ConversationTimeline)=>{
    if(cursor.current===next)return
    cursor.current=next
    setTimeline(next)
  },[])

  useEffect(()=>{
    setLoadingOlder(false)
    setActivity(undefined)
    if(!active)return
    if(binding.current!==key){
      binding.current=key
      publish(emptyTimeline(cursor.current.epoch+1))
      setOlderError('')
    }
    let firstRead=true
    const {pty:id}=source
    const poll=pollConversation(source,()=>window.ttmux.remote.transcript(id,cursor.current.identity,cursor.current.offset),page=>{
      const {next,reset,user,commands,update,ended}=advanceHistory(cursor.current,page,pendingUser.current,firstRead,pendingCommands.current)
      firstRead=false
      if(reset)setOlderError('')
      pendingUser.current=user
      pendingCommands.current=commands
      publish(next)
      setStatus('')
      if(ended)setActivity(undefined)
      if(update){
        updates.current.push({...source,...update})
        bumpRevision(revision=>revision+1)
      }
    },setStatus,kind=>setActivity(kind.kind==='stop'?undefined:kind))
    const current:Scope={id,refresh:poll.refresh,loading:false}
    scope.current=current
    return ()=>{poll.stop();if(scope.current===current)scope.current=undefined}
  },[source,key,active,publish])

  const earlier=useCallback(async (beforeCommit?:()=>void)=>{
    const context=scope.current, initial=cursor.current
    const before=initial.before
    const remote=window.ttmux.remote
    if(!context||context.loading||!before||!remote.earlierTranscript)return
    context.loading=true
    setLoadingOlder(true)
    setOlderError('')
    try{
      const page=await remote.earlierTranscript(context.id,initial.identity,before)
      if(scope.current!==context||cursor.current.epoch!==initial.epoch)return
      const next=prependHistory(cursor.current,before,page)
      if(!next) {
        if(page.reset||page.identity!==initial.identity)context.refresh()
        setOlderError('此前的记录位置已变化，请刷新或重试')
        return
      }
      if(next.records!==cursor.current.records)beforeCommit?.()
      publish(next)
      return next
    }catch(error){
      if(scope.current===context&&cursor.current.epoch===initial.epoch)setOlderError((error as Error).message)
    }finally{
      context.loading=false
      if(scope.current===context)setLoadingOlder(false)
    }
  },[publish])

  const refreshHistory=useCallback(()=>scope.current?.refresh(),[])
  return {timeline,status,activity,olderError,loadingOlder,earlier,refreshHistory}
}

