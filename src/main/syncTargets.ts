import {posix,win32} from 'node:path'

export async function runBackgroundPairs<T extends {host:string}>(pairs:T[],stopped:()=>boolean,run:(pair:T)=>Promise<void>){
  // 同一主机串行做后台校验，其他主机仍可使用第二个槽位。
  const queue=pairs.slice()
  const activeHosts=new Set<string>()
  async function advance(){
    while(!stopped()){
      const index=queue.findIndex(pair=>!activeHosts.has(pair.host.toLowerCase()))
      if(index<0)return
      const [pair]=queue.splice(index,1)
      const host=pair.host.toLowerCase()
      activeHosts.add(host)
      try{await run(pair)}finally{activeHosts.delete(host)}
    }
  }
  const workers=await Promise.allSettled([advance(),advance()])
  for(const result of workers)if(result.status==='rejected')throw result.reason
}

export class ActiveSyncTargets {
  private readonly keys=new Set<string>()
  get active(){return this.keys.size>0}
  take(host:string,local:string,remote:string){
    const keys=['local:'+(process.platform === 'darwin' && local.startsWith('/') ? posix.resolve(local).normalize('NFC').toLowerCase() : win32.resolve(local).toLowerCase()),JSON.stringify([host,posix.resolve('/',remote)])]
    if(keys.some(key=>this.keys.has(key)))return
    for(const key of keys)this.keys.add(key)
    return ()=>{for(const key of keys)this.keys.delete(key)}
  }
}
