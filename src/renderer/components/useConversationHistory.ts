import {collectKnownAgentHints,type ConversationEvent,type ConversationHistoryUpdate,type TranscriptPage} from '../../shared/conversation'
import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react'
import {advanceHistory,emptyTimeline,prependHistory,type ConversationTimeline} from './ConversationTimeline'
import {pollConversation,type ConversationActivity,type ConversationBinding} from './ConversationPolling'

interface Scope {id:number;refresh:()=>void;loading:boolean}

interface StoredTimeline {
  monitorEvents?: boolean
  key: string
  identity: string
  offset: number
  before?: number
  complete?: boolean
  records: ConversationEvent[]
  savedAt: number
}

const MEMORY_CACHE_LIMIT = 24
const IDB_NAME = 'ttmux-conversation-cache-v4'
const IDB_STORE = 'timelines'
const IDB_LIMIT = 20
const MAX_IDB_CHARS = 8_000_000
const STORAGE_PREFIX = 'ttmux:conv-cache:v3:'
const STORAGE_INDEX_KEY = 'ttmux:conv-cache-index:v3'
const STORAGE_LIMIT = 10
const MAX_STORED_CHARS = 180_000
const memoryCache = new Map<string, ConversationTimeline>()

let idbPromise: Promise<IDBDatabase | null> | undefined

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (idbPromise) return idbPromise
  idbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          const store = db.createObjectStore(IDB_STORE, { keyPath: 'key' })
          store.createIndex('savedAt', 'savedAt')
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return idbPromise
}

function cacheSlotKey(key: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
  }
  return STORAGE_PREFIX + (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)
}

function compactRecordForStorage(ev: ConversationEvent): ConversationEvent {
  if (ev.kind === 'thinking' && ev.text && ev.text.length > 600) {
    return { ...ev, text: ev.text.slice(0, 600) + '…' }
  }
  if (ev.kind === 'result' && ((ev.text && ev.text.length > 1600) || (ev.patch && ev.patch.length > 8000))) {
    return {
      ...ev,
      text: ev.text && ev.text.length > 1600 ? ev.text.slice(0, 1600) + '…' : ev.text,
      patch: ev.patch && ev.patch.length > 8000 ? ev.patch.slice(0, 8000) + '\n…' : ev.patch,
    }
  }
  return ev
}

// 旧缓存没有保存通知来源。只让受影响的会话回读原始记录，避免按文本猜测用户身份。
export function needsMonitorRefresh(cache: Pick<StoredTimeline, 'monitorEvents' | 'records'>): boolean {
  return !cache.monitorEvents && cache.records.some(e =>
    e.kind === 'user' && !e.history && e.text.trimStart().startsWith('<task-notification>') && e.text.includes('<event>'))
}

function readCachedTimelineSync(key: string, nextEpoch: number): ConversationTimeline | undefined {
  const mem = memoryCache.get(key)
  if (mem && mem.records.length > 0 && mem.identity) {
    memoryCache.delete(key)
    memoryCache.set(key, mem)
    return { ...mem, epoch: nextEpoch, liveCount: 0 }
  }
  if (typeof localStorage === 'undefined') return undefined
  try {
    const raw = localStorage.getItem(cacheSlotKey(key))
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as StoredTimeline
    if (!parsed || !parsed.identity || !Array.isArray(parsed.records) || !parsed.records.length) return undefined
    if (needsMonitorRefresh(parsed)) return undefined
    const restored: ConversationTimeline = {
      identity: parsed.identity,
      offset: typeof parsed.offset === 'number' ? parsed.offset : 0,
      before: typeof parsed.before === 'number' ? parsed.before : undefined,
      complete: parsed.complete ?? true,
      more: false,
      records: parsed.records,
      epoch: nextEpoch,
      liveCount: 0,
    }
    memoryCache.set(key, restored)
    return restored
  } catch {
    return undefined
  }
}

async function readCachedTimelineAsync(key: string, nextEpoch: number): Promise<ConversationTimeline | undefined> {
  const db = await openCacheDb()
  if (!db) return undefined
  return new Promise<ConversationTimeline | undefined>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(key)
      req.onsuccess = () => {
        const parsed = req.result as StoredTimeline | undefined
        if (!parsed || !parsed.identity || !Array.isArray(parsed.records) || !parsed.records.length || needsMonitorRefresh(parsed)) {
          resolve(undefined)
          return
        }
        const restored: ConversationTimeline = {
          identity: parsed.identity,
          offset: typeof parsed.offset === 'number' ? parsed.offset : 0,
          before: typeof parsed.before === 'number' ? parsed.before : undefined,
          complete: parsed.complete ?? true,
          more: false,
          records: parsed.records,
          epoch: nextEpoch,
          liveCount: 0,
        }
        memoryCache.set(key, restored)
        resolve(restored)
      }
      req.onerror = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
}

async function writeCachedTimelineIdb(payload: StoredTimeline, large: boolean): Promise<void> {
  const db = await openCacheDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      const store = tx.objectStore(IDB_STORE)
      store.put(payload)
      const idx = store.index('savedAt')
      const keysReq = idx.getAllKeys()
      keysReq.onsuccess = () => {
        const allKeys = keysReq.result
        if (allKeys.length > IDB_LIMIT) {
          const dropCount = allKeys.length - IDB_LIMIT
          for (let i = 0; i < dropCount; i++) {
            store.delete(allKeys[i])
          }
        }
      }
      tx.oncomplete = () => {
        // 大会话的终态已写入 IndexedDB，避免下次启动优先命中旧的运行快照。
        if (large) {
          try {
            const slot = cacheSlotKey(payload.key)
            const raw = localStorage.getItem(slot)
            const old: StoredTimeline | null = raw && JSON.parse(raw)
            if (old?.key === payload.key && old.savedAt < payload.savedAt &&
                collectKnownAgentHints(old.records).some(h => h.active && !h.shell)) localStorage.removeItem(slot)
          } catch { /* best-effort cache */ }
        }
        resolve()
      }
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

function writeCachedTimeline(key: string, timeline: ConversationTimeline): void {
  if (!key || !timeline.identity || !timeline.records.length) return
  memoryCache.delete(key)
  memoryCache.set(key, timeline)
  while (memoryCache.size > MEMORY_CACHE_LIMIT) {
    const oldest = memoryCache.keys().next().value
    if (oldest !== undefined) memoryCache.delete(oldest)
    else break
  }
  const compactRecords = timeline.records.map(compactRecordForStorage)
  const payload: StoredTimeline = {
    monitorEvents: true,
    key,
    identity: timeline.identity,
    offset: timeline.offset,
    before: timeline.before,
    complete: timeline.complete,
    records: compactRecords,
    savedAt: Date.now(),
  }
  let serialized = ''
  try {
    serialized = JSON.stringify(payload)
  } catch {
    return
  }
  if (serialized.length <= MAX_IDB_CHARS) {
    void writeCachedTimelineIdb(payload, serialized.length > MAX_STORED_CHARS)
  }
  if (typeof localStorage === 'undefined' || serialized.length > MAX_STORED_CHARS) return
  try {
    const slot = cacheSlotKey(key)
    const indexRaw = localStorage.getItem(STORAGE_INDEX_KEY)
    let index: string[] = indexRaw ? (JSON.parse(indexRaw) as string[]) : []
    index = index.filter(k => k !== slot)
    index.push(slot)
    while (index.length > STORAGE_LIMIT) {
      const drop = index.shift()
      if (drop) localStorage.removeItem(drop)
    }
    try {
      localStorage.setItem(slot, serialized)
      localStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(index))
    } catch {
      while (index.length > 2) {
        const drop = index.shift()
        if (drop) localStorage.removeItem(drop)
      }
      try {
        localStorage.setItem(slot, serialized)
        localStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(index))
      } catch { /* best-effort cache */ }
    }
  } catch { /* best-effort cache */ }
}

export function useConversationHistory(source:ConversationBinding, key:string, connected:boolean, syncActive:boolean,onHistoryEvents?:(update:ConversationHistoryUpdate)=>void){
  const cursor=useRef(emptyTimeline()),binding=useRef('')
  const pendingUser=useRef<ConversationEvent>(),pendingCommands=useRef<ConversationEvent[]>([]),listener=useRef(onHistoryEvents)
  const updates=useRef<ConversationHistoryUpdate[]>([])
  const forceReconcileRef=useRef(false)
  const persistTimer=useRef<ReturnType<typeof setTimeout>>()
  const [revision,bumpRevision]=useState(0)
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
  const agentHints=useRef<ReturnType<typeof collectKnownAgentHints>>([])
  const runningAgents=useCallback(()=>agentHints.current.some(a=>a.active&&a.childId&&!a.shell),[])
  const active=connected&&(syncActive||runningAgents())
  const [activity,setActivity]=useState<ConversationActivity>()
  const [status,setStatus]=useState(''),[olderError,setOlderError]=useState('')
  const [loadingOlder,setLoadingOlder]=useState(false), scope=useRef<Scope>()

  const schedulePersist=useCallback((cacheKey:string, next:ConversationTimeline)=>{
    if(!cacheKey || !next.identity || !next.records.length)return
    memoryCache.delete(cacheKey)
    memoryCache.set(cacheKey, next)
    clearTimeout(persistTimer.current)
    persistTimer.current=setTimeout(()=>writeCachedTimeline(cacheKey, next), 350)
  },[])

  useEffect(()=>()=>{clearTimeout(persistTimer.current)},[])

  const publish=useCallback((next:ConversationTimeline, cacheKey?:string)=>{
    if(cursor.current===next)return
    if(cursor.current.records!==next.records)agentHints.current=collectKnownAgentHints(next.records)
    cursor.current=next
    setTimeline(next)
    if(cacheKey)schedulePersist(cacheKey, next)
  },[schedulePersist])

  // 当冷启动命中大体积 IndexedDB 缓存且尚未收到远端首包时，立刻秒开历史记录
  useEffect(()=>{
    if(!key)return
    let cancelled = false
    if(binding.current!==key){
      binding.current=key
      const syncCached = readCachedTimelineSync(key, cursor.current.epoch+1)
      const targetEpoch = cursor.current.epoch+1
      publish(syncCached ?? emptyTimeline(targetEpoch))
      setOlderError('')
      if(!syncCached){
        void readCachedTimelineAsync(key, targetEpoch).then(asyncCached => {
          if(cancelled || !asyncCached || binding.current!==key)return
          if(cursor.current.records.length===0 && !cursor.current.identity){
            publish(asyncCached)
          }
        })
      }
    }
    return ()=>{ cancelled = true }
  },[key,publish])

  useEffect(()=>{
    setLoadingOlder(false)
    setActivity(undefined)
    if(!active)return
    let firstRead=true
    const {pty:id}=source
    const poll=pollConversation(source,()=>{
      const cur=cursor.current
      const force=forceReconcileRef.current
      forceReconcileRef.current=false
      const known=cur.identity&&cur.offset>0?agentHints.current:undefined
      return window.ttmux.remote.transcript(id,cur.identity,cur.offset,known?.length?known:undefined,force||undefined)
    },page=>{
      const {next,reset,user,commands,update,ended}=advanceHistory(cursor.current,page,pendingUser.current,firstRead,pendingCommands.current)
      firstRead=false
      if(reset)setOlderError('')
      pendingUser.current=user
      pendingCommands.current=commands
      publish(next, key)
      setStatus('')
      if(ended)setActivity(undefined)
      if(update){
        updates.current.push({...source,...update})
        bumpRevision(revision=>revision+1)
      }
    },setStatus,kind=>setActivity(kind.kind==='stop'?undefined:kind),runningAgents)
    const current:Scope={id,refresh:poll.refresh,loading:false}
    scope.current=current
    return ()=>{poll.stop();if(scope.current===current)scope.current=undefined}
  },[source,key,active,publish,runningAgents])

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
      publish(next, binding.current)
      return next
    }catch(error){
      if(scope.current===context&&cursor.current.epoch===initial.epoch)setOlderError((error as Error).message)
    }finally{
      context.loading=false
      if(scope.current===context)setLoadingOlder(false)
    }
  },[publish])

  const applyPeekPage=useCallback((page:TranscriptPage)=>{
    const {next}=advanceHistory(cursor.current,page,undefined,false,[])
    publish(next, binding.current)
  },[publish])

  const refreshHistory=useCallback(()=>{
    forceReconcileRef.current=true
    scope.current?.refresh()
  },[])
  return {timeline,status,activity,olderError,loadingOlder,earlier,refreshHistory,applyPeekPage}
}
