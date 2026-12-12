import {syncStorageKey} from '../utils/sessionPair'

export interface RemoteSessionCandidate {
  id: string
  displayName: string
  titleText?: string
  summary?: string
  excerpt?: string
  workingDirectory?: string
  lastModifiedUtc?: string
  activityText?: string
  hasTranscript?: boolean
  hasConversation?: boolean
  usesFallbackName?: boolean
}

export function hasSessionConversation(session: RemoteSessionCandidate): boolean {
  if (typeof session.hasConversation === 'boolean') return session.hasConversation
  if (session.hasTranscript === false) return false
  return Boolean(session.summary?.trim() || session.excerpt?.trim())
}

export function sessionPreviewLine(session: RemoteSessionCandidate): string {
  const raw = session.summary?.trim() || session.excerpt?.trim() || ''
  return raw.replace(/\s*\r?\n+\s*/g, ' · ').replace(/\s+/g, ' ').trim()
}

export function sessionSubtitle(session: RemoteSessionCandidate): string {
  const preview = sessionPreviewLine(session)
  const dir = session.workingDirectory?.trim() || ''
  if (preview && dir) return `${preview} · ${dir}`
  return preview || dir || session.id
}

export type Pair = {local:string; remote:string}
export type Address = Pair & {host:string; session:string}
export type Bookmark = Address & {id:string; name:string}
export type Direction = 'upload'|'download'
export type Mode = 'download'|'realtime'|'paused'
export type Watcher = Pair & {host:string; mode?:Mode; paused:boolean; status:string; lastError?:string; conflicts:number; conflictPaths?:string[]; gitStatus?:string}
export type Change = {kind:string; path:string; sourceBytes:number; isDir?:boolean; isSensitive?:boolean}
export type SourceCounts = {regularFiles:number; gitFiles:number; excludedFiles:number; unreadable:number; warnings:string[]}
export type BackgroundEvent = Pair & {seq:number; at:string; host:string; direction:Direction|'compare'; kind:string; path:string; sourceBytes:number|null; isDir:boolean}
export type Preview = {sourceCounts?:SourceCounts; token:string; bootstrap:boolean; blockedReason:string|null; needsOverwrite:string[]; skippedSymlinks?:string[]; sensitive?:string[]; protectedDirectoryDeletes?:Record<string,string[]>; changes:Change[]}
export type EventLine = {at:string; text:string}
export type Receipt = {at:string; host:string; message:string; id?:string; workspace?:string; session?:string; title?:string;
  local?:string; remote?:string; direction?:Direction|'compare'; file?:string; backgroundKind?:string; sourceCounts?:SourceCounts; byteBasis?:'archive'|'files'; result?:'成功'|'失败'|'已取消'|'已阻止'|'待处理'|'已变更';
  stage?:string; duration?:number; transferred?:number; verifiedBytes?:number; transferredBytes?:number; archiveBytes?:number; reusedBytes?:number; warnings?:string[]; reportedBytes?:number; gitHead?:string; bootstrap?:boolean}
export type Detail = {changes?:Change[]; events:EventLine[]; conflicts?:string[]}
export type Diagnosis = {ssh:boolean; directory:boolean; claude:boolean; detail:string}
export type ConnectionCheck = {at:string; result?:Diagnosis; error?:string}
export const diagnosisKey=(host:string,remote:string)=>JSON.stringify([host,remote.replace(/\/+$/,'')])
export type Saved = {host:string; selected:Record<string,string>; pairs:Record<string,Pair>; jobs:Record<string,string>;
  checks:Record<string,string>; diagnoses?:Record<string,ConnectionCheck>; history:Receipt[]; workspaces:Bookmark[]; activeWorkspaceId?:string}
export function normalizedDirectoryPair(pair:Pair):Pair {
  const local=pair.local.trim(),remote=pair.remote.trim()
  if(!/^(?:[a-z]:[\\/]|\\\\[^\\]+\\)/i.test(local) || !remote.startsWith('/') ||
    remote.split('/').includes('..') || /[\x00-\x1f\x7f]/.test(pair.local+pair.remote))
    throw Error('请输入有效的本机和远端绝对路径')
  return {local,remote}
}
export const blank = {local:'',remote:''}
export const directions = {upload:'上传',download:'下载',compare:'双端比对'}
export const modes = {download:'自动下载',realtime:'双向实时',paused:'暂停'}
export const pairKey = (host:string,session:string)=>JSON.stringify([host,session])
export const directoryKey = (p:Pair & {host:string})=>JSON.stringify([p.host,p.local.replace(/[\\/]+$/,'').replaceAll('/','\\').toLowerCase(),p.remote.replace(/\/+$/,'')])
export const size = (n:number)=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KiB':n<1073741824?(n/1048576).toFixed(1)+' MiB':(n/1073741824).toFixed(2)+' GiB'
export const duration = (ms:number)=>{if(ms>0 && ms<1000)return '不足 1 秒';const s=Math.max(0,Math.floor(ms/1000));return s>=60?Math.floor(s/60)+' 分 '+s%60+' 秒':s+' 秒'}
export const errorText = (e:unknown)=>(e instanceof Error?e.message:String(e)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
export const when = (at:string)=>new Date(at).toLocaleString('zh-CN',{hour12:false})
export const kindName = (kind:string)=>({Add:'新增',Modify:'修改',Delete:'删除',Attrib:'属性',Conflict:'冲突',Skipped:'跳过'}[kind] || kind)
export const plannedBytes = (changes:Change[])=>changes.reduce((sum,c)=>sum+(c.kind==='Delete'||c.isDir?0:c.sourceBytes),0)
export function previewGate(plan:Preview,del:boolean,overwrite:boolean,approvedPaths:readonly string[]=[]) {
  const sensitive=new Set(plan.sensitive)
  const approved=new Set(approvedPaths.filter(path=>sensitive.has(path)))
  const parents=new Set<string>()
  for(const path of approved){
    for(let i=path.lastIndexOf('/');i>0;i=path.lastIndexOf('/',i-1))parents.add(path.slice(0,i))
  }
  const protectedDeletes=new Map(Object.entries(plan.protectedDirectoryDeletes??{}))
  const changes=plan.changes.filter(c=>{
    if(c.isDir && c.kind==='Delete' && protectedDeletes.has(c.path))
      return protectedDeletes.get(c.path)!.every(path=>approved.has(path))
    if(c.isDir && c.isSensitive)return parents.has(c.path)
    return !sensitive.has(c.path)||approved.has(c.path)
  })
  const deletes=changes.filter(c=>c.kind==='Delete').length
  const included=new Set(changes.map(c=>c.path))
  const conflicts=Array.isArray(plan.needsOverwrite)?plan.needsOverwrite.filter(path=>included.has(path)):[]
  const blocked=typeof plan.blockedReason==='string'?(plan.blockedReason||'引擎已阻止本次传输。'):
    plan.blockedReason!==null || !Array.isArray(plan.needsOverwrite)?'当前引擎未提供完整的来源及覆盖检查，请更新引擎后重新预览。':''
  return {changes,deletes,conflicts,blocked,canExecute:!blocked && (!deletes || del) && (!conflicts.length || overwrite)}
}

export function loadSaved():Saved {
  const initial:Saved={host:'',selected:{},pairs:{},jobs:{},checks:{},history:[],workspaces:[]}
  try {return {...initial,...JSON.parse(localStorage.getItem(syncStorageKey)||'{}')}} catch {return initial}
}
export function activate(s:Saved,a:Address,id?:string):Saved {
  return {...s,host:a.host,activeWorkspaceId:id,selected:{...s.selected,[a.host]:a.session},
    pairs:a.session?{...s.pairs,[pairKey(a.host,a.session)]:{local:a.local,remote:a.remote}}:s.pairs}
}
export function knownAddresses(s:Saved):Address[] {
  return Object.entries(s.pairs).flatMap(([key,pair])=>{
    try {const [host,session]=JSON.parse(key);return [{host,session,...pair}]} catch {return []}
  })
}
export function mergeLegacy(s:Saved,old:Partial<Saved>,alreadyImported:boolean):Saved {
  const names=new Set(s.workspaces.map(w=>w.id))
  const workspaces=[...s.workspaces,...(old.workspaces||[]).filter(w=>w.id && w.name && w.host && !names.has(w.id))]
  if(alreadyImported){
    const active=!s.activeWorkspaceId && workspaces.find(w=>w.id===old.activeWorkspaceId && w.host===s.host && w.session===s.selected[s.host] && w.local===s.pairs[pairKey(w.host,w.session)]?.local && w.remote===s.pairs[pairKey(w.host,w.session)]?.remote)
    return {...s,workspaces,activeWorkspaceId:s.activeWorkspaceId || (active?active.id:undefined)}
  }
  const next={...s,host:s.host||old.host||'',selected:{...old.selected,...s.selected},pairs:{...old.pairs,...s.pairs},
    workspaces,history:[...s.history,...old.history||[]]}
  const active=!s.host && workspaces.find(w=>w.id===old.activeWorkspaceId)
  return active?activate(next,active,active.id):next
}

// 大清单写入当前用户的 IndexedDB。仅在展开详情时读取文件与事件。
let database:Promise<IDBDatabase>|undefined
function historyDB(){
  if(!database)database=new Promise<IDBDatabase>((resolve,reject)=>{
    const open=indexedDB.open(syncStorageKey+'.receipts',1)
    open.onupgradeneeded=()=>{open.result.createObjectStore('rows',{keyPath:'id'});open.result.createObjectStore('details')}
    open.onsuccess=()=>resolve(open.result)
    open.onerror=()=>{database=undefined;reject(open.error)}
  })
  return database
}
export async function saveReceipt(row:Receipt,detail:Detail) {
  const db=await historyDB()
  return new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(['rows','details'],'readwrite')
    tx.objectStore('rows').put(row)
    tx.objectStore('details').put(detail,row.id!)
    tx.oncomplete=()=>resolve()
    tx.onabort=()=>reject(tx.error)
  })
}
export async function readHistory():Promise<Receipt[]> {
  const db=await historyDB()
  return new Promise((resolve,reject)=>{
    const req=db.transaction('rows').objectStore('rows').getAll()
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)
  })
}
export async function readDetail(id:string):Promise<Detail> {
  const db=await historyDB()
  return new Promise((resolve,reject)=>{
    const req=db.transaction('details').objectStore('details').get(id)
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)
  })
}
