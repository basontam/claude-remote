import {createHash} from 'node:crypto'
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises'
import {dirname} from 'node:path'
import type {ControlField,ModelTypes} from '../shared/sessionControls'

const lifetime=24*60*60*1000
const previewLifetime=30*lifetime
const limit=160
type Entry={choices:string[]; modelTypes?:ModelTypes; at:number}

export function validModelTypes(value:unknown,choices:string[]):value is ModelTypes {
  return Array.isArray(value) && value.length===choices.length && value.every(t=>t===null ||
    typeof t==='string' && t.length<=96 && /^(?:(?:Claude )?[A-Z][A-Za-z]{1,23} \d+(?:\.\d+){0,2}|[\w][\w.:/-]*)$/.test(t))
}

export function validChoices(value:unknown):value is string[] {
  return Array.isArray(value) && value.length>0 && value.length<=24 &&
    value.every(item=>typeof item==='string' && item.trim()===item && item.length>0 &&
      item.length<=80 && !/[\x00-\x1f\x7f]/.test(item)) && new Set(value).size===value.length
}

export function catalogKey(host:string,scope:string|undefined,field:ControlField,model?:string) {
  if (!scope || !/^[0-9a-f]{64}$/.test(scope) || (field==='effort' && !model)) return
  return createHash('sha256').update(JSON.stringify([host,scope,field,field==='effort'?model:'native-model-types-v2'])).digest('hex')
}

/** 主机级 LKG（Last-Known-Good）兜底键：同样 SHA-256 哈希，不落明文 host/model，供 SWR 0ms 菜单展开。 */
export function lkgCatalogKey(host:string,field:ControlField,model?:string) {
  if (!host || (field==='effort' && !model)) return
  return createHash('sha256').update(JSON.stringify([host,'lkg-v1',field,field==='effort'?model:'native-model-types-v2'])).digest('hex')
}

export class SessionCatalog {
  private entries=new Map<string,Entry>()
  private ready:Promise<void>
  private writes=Promise.resolve()
  constructor(private file:string,private now:()=>number=Date.now) {
    this.ready=this.restore()
  }
  private async restore() {
    try {
      const saved=JSON.parse(await readFile(this.file,'utf8'))
      if (saved.version!==1 || !Array.isArray(saved.entries)) return
      for (const row of saved.entries.slice(-limit)) {
        if (!Array.isArray(row)) continue
        const [key,entry]=row
        if (typeof key==='string' && /^[0-9a-f]{64}$/.test(key) && entry &&
            validChoices(entry.choices) && (entry.modelTypes===undefined || validModelTypes(entry.modelTypes,entry.choices)) &&
            this.fresh(entry.at,previewLifetime)) this.entries.set(key,{choices:entry.choices,modelTypes:entry.modelTypes,at:entry.at})
      }
    } catch { /* 首次启动或缓存损坏时重新读取原生菜单。 */ }
  }
  private fresh(at:number,ttl:number) {
    const age=this.now()-at
    return Number.isFinite(at) && age>=0 && age<ttl
  }
  get(key:string|undefined) { return this.lookup(key,lifetime) }
  // 仅用于展示。提交仍要求有效的精确目录，或重新核对原生菜单。
  preview(key:string|undefined) { return this.lookup(key,previewLifetime) }
  private async lookup(key:string|undefined,ttl:number) {
    await this.ready
    const entry=key && this.entries.get(key)
    return entry && this.fresh(entry.at,ttl)?{choices:[...entry.choices],modelTypes:entry.modelTypes?.slice(),expiresAt:entry.at+ttl}:undefined
  }
  async save(key:string|undefined,choices:unknown,modelTypes?:unknown) {
    if (!key || !validChoices(choices) || (modelTypes!==undefined && !validModelTypes(modelTypes,choices))) return
    await this.ready
    this.entries.delete(key)
    this.entries.set(key,{choices:[...choices],modelTypes:validModelTypes(modelTypes,choices)?modelTypes.slice():undefined,at:this.now()})
    if (this.entries.size>limit) this.entries.delete(this.entries.keys().next().value!)
    this.writes=this.writes.then(async()=>{
      await mkdir(dirname(this.file),{recursive:true})
      const tmp=this.file+'.tmp'
      await writeFile(tmp,JSON.stringify({version:1,entries:[...this.entries]}),{mode:0o600})
      await rename(tmp,this.file)
    }).catch(()=>{ /* 磁盘不可写时本次运行继续使用内存中的目录。 */ })
    await this.writes
  }
}
