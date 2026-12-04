import type {LifecycleSample} from './lifecycleQuota'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,open,rename,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {quotaPeriods,type RemoteQuotaReading,type RemoteQuotaWindow} from '../shared/remoteQuota'

type Windows=Pick<RemoteQuotaReading,'fiveHour'|'sevenDay'>
type HostState={windows?:Windows;binding?:string;revision:number;lastRead:number;pending?:Promise<void>;saved?:string}

function historical(window:RemoteQuotaWindow|null|undefined) {
  return window && !window.historicalOnly?{...window,historicalOnly:true}:window??null
}

function chooseWindow(published:RemoteQuotaWindow|null|undefined, live:RemoteQuotaWindow|null|undefined):RemoteQuotaWindow|null {
  if(!published)return live??null
  if(!live)return published
  if(!live.historicalOnly && live.sampledAt>published.sampledAt)return live
  return published
}

export class PublishedQuotas {
  private hosts=new Map<string,HostState>()
  constructor(private fetch:(host:string)=>Promise<LifecycleSample|undefined>,private changed:(host:string)=>void,
    private directory?:()=>string){}

  private file(host:string){
    return join(this.directory!(),createHash('sha256').update(host).digest('hex')+'.json')
  }

  private async restore(host:string,state:HostState){
    if(!this.directory)return
    try{
      const file=await open(this.file(host),'r')
      let data
      try{
        const buf=Buffer.alloc(4097)
        const {bytesRead}=await file.read(buf,0,buf.length,0)
        if(bytesRead===buf.length)return
        data=JSON.parse(buf.toString('utf8',0,bytesRead))
      }finally{await file.close()}
      if(data.host!==host || typeof data.binding!=='string' || !/^[a-f0-9]{64}$/.test(data.binding))return
      const windows:Windows={fiveHour:null,sevenDay:null}
      for(const [period] of quotaPeriods){
        const w=data[period]
        if(w?.source==='服务器快照' && Number.isFinite(w.remainingPercent) && w.remainingPercent>=0 &&
          w.remainingPercent<=100 && Number.isFinite(w.sampledAt) && w.sampledAt>0 && w.sampledAt<=Date.now()+5000 &&
          (w.resetsAt===null || (Number.isFinite(w.resetsAt) && w.resetsAt>0))){
          windows[period]={remainingPercent:w.remainingPercent,sampledAt:w.sampledAt,resetsAt:w.resetsAt,source:'服务器快照',historicalOnly:true}
        }
      }
      if(!windows.fiveHour && !windows.sevenDay)return
      state.binding=data.binding
      state.windows=windows
      state.revision++
      this.changed(host)
    }catch{ /* 首次使用或旧读数无效时，等待读取服务器快照。 */ }
  }

  private async save(host:string,state:HostState){
    if(!this.directory)return
    const serialized=JSON.stringify({host,binding:state.binding,...state.windows})
    if(state.saved===serialized)return
    const file=this.file(host),temp=file+'.'+randomUUID()+'.tmp'
    try{
      await mkdir(this.directory(),{recursive:true})
      await writeFile(temp,serialized,{mode:0o600})
      await rename(temp,file)
      state.saved=serialized
    }catch{ /* 当前运行仍可使用已核实的内存快照。 */ }
    finally{await rm(temp,{force:true}).catch(()=>{})}
  }

  merge(base:RemoteQuotaReading):RemoteQuotaReading {
    const state=this.hosts.get(base.host)
    if(!state?.windows)return base
    const fiveHour=chooseWindow(state.windows.fiveHour,base.fiveHour)
    const sevenDay=chooseWindow(state.windows.sevenDay,base.sevenDay)
    return {...base,fiveHour,sevenDay,status:fiveHour||sevenDay?'fresh':'pending',
      reason:null,revision:(base.revision??0)+state.revision}
  }

  refresh(host:string,manual=false){
    let state=this.hosts.get(host)
    if(!state){
      state={revision:0,lastRead:-Infinity}
      this.hosts.set(host,state)
    }
    const age=Date.now()-state.lastRead
    if(state.pending || (age>=0 && age<(manual?5000:60000)))return state.pending
    const first=state.lastRead===-Infinity
    state.lastRead=Date.now()
    const current=state
    current.pending=Promise.all([this.fetch(host).catch(()=>undefined),first?this.restore(host,current):undefined]).then(async ([sample])=>{
      // 首次遇到未部署快照的主机，仍可使用本会话已回传的额度。
      if(!sample && !current.windows)return
      const windows:Windows={fiveHour:null,sevenDay:null}
      for(const [period] of quotaPeriods){
        const old=current.windows?.[period],value=sample?.[period]
        if(sample?.matched && value && value.sampledAt>0 && value.sampledAt<=Date.now()+5000){
          if(current.binding===sample.binding && old && !old.historicalOnly && old.sampledAt>value.sampledAt){
            windows[period]=old
          }else windows[period]=value
        }else windows[period]=historical(old)
      }
      // 新容器尚无已核实的快照时，仅保留上次核实过的读数。
      current.windows=windows
      if(sample?.matched)current.binding=sample.binding
      current.revision++
      this.changed(host)
      if(sample?.matched && (sample.fiveHour || sample.sevenDay))await this.save(host,current)
    }).finally(()=>{current.pending=undefined})
    return current.pending
  }
}
