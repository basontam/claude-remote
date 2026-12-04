import {useCallback,useEffect,useRef,useState} from 'react'
import {remoteQuotaDeadline,type RemoteQuotaAPI,type RemoteQuotaReading} from '../../shared/remoteQuota'

export function useQuotaView(api:RemoteQuotaAPI|undefined,host:string,paneId:number|null,enabled:boolean,key:string,connection?:string){
  const [reading,setReading]=useState<{key:string;value:RemoteQuotaReading}>()
  const [now,setNow]=useState(Date.now)
  const generation=useRef(0)
  const request=useRef(0)
  const binding=useRef<string>()
  const early=useRef(new Map<string,RemoteQuotaReading>())
  const accept=useCallback((value:RemoteQuotaReading)=>{
    setReading(old=>old?.key===key && old.value.scope===value.scope && (old.value.revision??0)>(value.revision??0)
      ?old:{key,value})
    setNow(Date.now())
  },[key])
  const read=useCallback(async(mode:'refresh'|'manual'='refresh')=>{
    if(!api || !enabled)return
    const version=generation.current
    const serial=++request.current
    const selectedHost=host.trim()
    const reply=await api.read({paneId,connection,mode,...(selectedHost?{host:selectedHost}:{})}).catch(()=>undefined)
    if(version!==generation.current || serial!==request.current)return
    if(!reply){
      if(!binding.current)accept({status:'unavailable',host,reason:'暂时无法读取服务器快照',fiveHour:null,sevenDay:null})
      return
    }
    binding.current=reply.scope
    const push=reply.scope?early.current.get(reply.scope):undefined
    early.current.clear()
    accept(push && (push.revision??0)>=(reply.revision??0)?push:reply)
  },[api,enabled,host,paneId,connection,accept])

  useEffect(()=>{
    if(!api || !enabled)return
    const off=api.onUpdate?.(value=>{
      if(!value.scope)return
      if(value.scope===binding.current)accept(value)
      else if(!binding.current && (value.revision??0)>=(early.current.get(value.scope)?.revision??0))early.current.set(value.scope,value)
    })
    const updateClock=()=>setNow(Date.now())
    const onVisibility=()=>{
      setNow(Date.now())
      if(!document.hidden)void read('refresh')
    }
    const refreshTimer=setInterval(()=>{
      if(!document.hidden)void read('refresh')
    },120000)
    document.addEventListener('visibilitychange',onVisibility)
    window.addEventListener('focus',updateClock)
    void read('refresh')
    return ()=>{
      ++generation.current
      binding.current=undefined
      early.current.clear()
      clearInterval(refreshTimer)
      off?.()
      document.removeEventListener('visibilitychange',onVisibility)
      window.removeEventListener('focus',updateClock)
    }
  },[api,enabled,read,accept])

  const value=enabled && reading?.key===key?reading.value:undefined
  const next=remoteQuotaDeadline(value,now)
  useEffect(()=>{
    if(!Number.isFinite(next))return
    const timer=setTimeout(()=>setNow(Date.now()),Math.min(0x7fffffff,Math.max(1,next-Date.now()+1)))
    return ()=>clearTimeout(timer)
  },[next,now])
  return {reading:value,now,read}
}

export function useRemoteQuota(visible:boolean){
  const [revision,setRevision]=useState(0)
  const bridge=(window as unknown as {floatingBall:{remoteQuota:RemoteQuotaAPI;onQuotaTarget:(cb:(id:number|null)=>void)=>()=>void}}).floatingBall
  useEffect(()=>bridge.onQuotaTarget(()=>setRevision(prev=>prev+1)),[bridge])
  return useQuotaView(bridge.remoteQuota,'',null,visible,String(revision))
}
