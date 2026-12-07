import {posix,win32} from 'node:path'

type SyncPair = {host:string;local:string;remote:string}
type DuePair = {pair:SyncPair;host:string;due:number}

export class BackgroundPairScheduler {
  private pairs = new Map<string, DuePair>()
  private activeHosts = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false

  constructor(private run:(pair:SyncPair)=>Promise<void>) {}

  update(pairs:SyncPair[]) {
    if (this.stopped) return
    const next = new Map<string, DuePair>()
    const now = Date.now()
    for (const pair of pairs) {
      const host = pair.host.toLowerCase()
      const key = JSON.stringify([host,pair.local,pair.remote])
      next.set(key,this.pairs.get(key) ?? {pair,host,due:now})
    }
    this.pairs = next
    this.pump()
  }

  stop() {
    this.stopped = true
    this.pairs.clear()
    clearTimeout(this.timer)
  }

  private pump() {
    clearTimeout(this.timer)
    while (!this.stopped && this.activeHosts.size < 2) {
      let first:DuePair|undefined
      for (const item of this.pairs.values()) {
        if (!this.activeHosts.has(item.host) && (!first || item.due < first.due)) first = item
      }
      if (!first) return
      const delay = first.due - Date.now()
      if (delay > 0) {
        this.timer = setTimeout(()=>this.pump(),delay)
        return
      }
      const job = first
      this.activeHosts.add(job.host)
      void this.run(job.pair).catch(error=>console.warn('后台目录检查失败',String(error))).finally(()=>{
        job.due = Date.now() + 15_000
        this.activeHosts.delete(job.host)
        this.pump()
      })
    }
  }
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
