import { spawn, execFile } from 'node:child_process'
import { createHash,randomUUID } from 'node:crypto'
import { mkdir,open,rename,rm,stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { stripVTControlCharacters } from 'node:util'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import {localQuotaText,quotaIsCurrent,type LocalQuotaMode,type LocalQuotaProvider,type LocalQuotaReading,type LocalQuotaWindow} from '../shared/remoteQuota'

const exec=promisify(execFile)
function executable(name:string){
  if(name==='agy' && process.platform==='win32'){
    for(const file of [join(process.env.LOCALAPPDATA || homedir(),'agy/bin/agy.exe'),managedAgy()])if(existsSync(file))return file
  }
  for(const folder of (process.env.PATH || '').split(delimiter)){
    const options=[join(folder,name+(process.platform==='win32'?'.exe':''))]
    if(name==='codex' && process.platform==='win32') options.push(join(folder,'node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'))
    for(const file of options)if(existsSync(file))return file
  }
}
type CodexWindow={usedPercent?:number;windowDurationMins?:number;resetsAt?:number}
function codexWindows(limits?:{primary?:CodexWindow;secondary?:CodexWindow}):LocalQuotaWindow[]{
  const windows:LocalQuotaWindow[]=[]
  for(const window of [limits?.primary,limits?.secondary]){
    if(!window || !Number.isFinite(window.usedPercent) || window.usedPercent!<0 || window.usedPercent!>100)continue
    const minutes=window.windowDurationMins
    const name=minutes===300?'5 小时':minutes===10080?'7 天':minutes && minutes>0?minutes+' 分钟':'周期未回传'
    windows.push({group:'',period:name,remaining:100-window.usedPercent!,resetsAt:validReset(window.resetsAt)})
  }
  return windows
}
export function formatCodexUsage(limits?:Parameters<typeof codexWindows>[0]){
  return localQuotaText(codexWindows(limits)) || '未返回额度窗口'
}
const validReset=(value?:number)=>typeof value==='number' && Number.isFinite(value) && value>0 && value<1e11?value:null
const failure=(reason:string):LocalQuotaReading=>({sampledAt:null,windows:[],reason})
const success=(windows:LocalQuotaWindow[],missing:string):LocalQuotaReading=>windows.length?
  {sampledAt:Date.now(),windows,reason:null}:failure(missing)

async function codex():Promise<LocalQuotaReading>{
  const file=executable('codex')
  if(!file)return failure('未安装 Codex')
  return await new Promise<LocalQuotaReading>((resolve)=>{
    const child=spawn(file,['app-server'],{stdio:['pipe','pipe','ignore'],windowsHide:true})
    const lines=createInterface({input:child.stdout})
    let closed=false,account:string|undefined,usage:LocalQuotaReading|undefined
    const timer=setTimeout(()=>finish(failure('读取超时')),15000)
    function finish(value:LocalQuotaReading){
      if(closed)return
      closed=true;clearTimeout(timer);lines.close();child.stdin.end();child.kill();resolve(value)
    }
    const send=(msg:object)=>child.stdin.write(JSON.stringify(msg)+'\n')
    const readAccount=(id:number)=>send({id,method:'account/read',params:{refreshToken:false}})
    child.stdin.on('error',()=>finish(failure('连接已结束')))
    child.on('error',()=>finish(failure('客户端不可用')))
    child.on('close',()=>finish(failure('客户端已关闭')))
    lines.on('line',line=>{
      let packet
      try{packet=JSON.parse(line)}catch{return}
      if(packet.id===1 && packet.result){
        send({method:'initialized'})
        readAccount(2)
      }else if(packet.id===2 || packet.id===4){
        const value=packet.result?.account
        if(packet.error)return finish(failure('无法确认 Codex 账户'))
        if(!value)return finish(failure('Codex 尚未登录'))
        if(value.type!=='chatgpt')return finish(failure('当前登录方式不提供 ChatGPT 额度'))
        if(typeof value.email!=='string' || !value.email)return finish(failure('无法确认 Codex 账户'))
        const identity=JSON.stringify([value.email,value.accountId])
        if(packet.id===4)return finish(identity===account && usage?usage:failure('查询期间账户发生变化，请重新读取'))
        account=identity
        send({id:3,method:'account/rateLimits/read',params:{}})
      }else if(packet.id===3){
        usage=packet.error?failure('当前账户额度不可用'):
          success(codexWindows(packet.result?.rateLimitsByLimitId?.codex??packet.result?.rateLimits),'未返回额度窗口')
        readAccount(4)
      }else if(packet.method==='account/updated' && account){
        finish(failure('查询期间账户发生变化，请重新读取'))
      }
    })
    send({id:1,method:'initialize',params:{clientInfo:{name:'ttmux',version:'0.8.0'}}})
  })
}

const managedAgy=()=>join(homedir(),'.ttmux','providers','agy.exe')
let downloading:Promise<void>|undefined
export function installQuotaProvider(progress:(received:number,total:number)=>void){
  if(process.platform!=='win32' || !['x64','arm64'].includes(process.arch))throw Error('此平台不支持自动配置')
  return downloading??=download().finally(()=>downloading=undefined)
  async function download(){
    const manifest=await fetch('https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_'+(process.arch==='x64'?'amd64':'arm64')+'.json',{signal:AbortSignal.timeout(20000)})
    if(!manifest.ok)throw Error('未能读取 Google 发布清单')
    const {url,sha512}=await manifest.json() as {url:string;sha512:string}
    const address=new URL(url)
    if(address.protocol!=='https:' || address.hostname!=='storage.googleapis.com' || !/^[0-9a-f]{128}$/i.test(sha512))throw Error('Google 发布清单无效')
    const folder=join(homedir(),'.ttmux','providers'),dst=managedAgy(),tmp=join(folder,randomUUID()+'.exe')
    await mkdir(folder,{recursive:true})
    try{
      const response=await fetch(address,{signal:AbortSignal.timeout(15*60*1000)})
      if(!response.ok || !response.body)throw Error('下载失败，请重试')
      const hash=createHash('sha512'),file=await open(tmp,'wx')
      let count=0,last=0
      try{
        const reader=response.body.getReader()
        while(true){
          const {done,value}=await reader.read()
          if(done)break
          hash.update(value);count+=value.length
          await file.writeFile(value)
          if(Date.now()-last>200){progress(count,Number(response.headers.get('content-length')));last=Date.now()}
        }
        await file.sync()
      }finally{await file.close()}
      if(hash.digest('hex')!==sha512.toLowerCase())throw Error('客户端下载校验失败')
      await exec(join(process.env.SystemRoot || 'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1'); $s=Get-AuthenticodeSignature -LiteralPath $env:TTMUX_AGY_CANDIDATE; if($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '(?:^|, )O=Google LLC(?:,|$)'){exit 1}"],{env:{...process.env,TTMUX_AGY_CANDIDATE:tmp},windowsHide:true,timeout:60000})
      await rename(tmp,dst)
    }finally{await rm(tmp,{force:true})}
  }
}
function antigravityWindows(stdout:string){
  const groups=new Map<string,LocalQuotaWindow[]>()
  for(const row of stripVTControlCharacters(stdout).split(/\r?\n/)){
    const [label,period,percent,reset]=row.trim().split(/\t+| {2,}/)
    if(!label || label.includes('@') || !/^\d+(?:\.\d+)?%$/.test(percent || ''))continue
    const window=period==='Five Hour Limit Remaining'?'5 小时':period==='Weekly Limit Remaining'?'本周':null
    if(!window)continue
    const remaining=Number(percent.slice(0,-1))
    if(remaining>100)continue
    const name=label==='Gemini Models'?'Gemini':label==='Claude and GPT models'?'Claude / GPT':label
    const values=groups.get(name) ?? []
    if(values.some(value=>value.period===window))continue
    const resetsAt=reset && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(reset)?validReset(Date.parse(reset)/1000):null
    const value={group:name,period:window,remaining,resetsAt}
    if(window==='5 小时')values.unshift(value)
    else values.push(value)
    groups.set(name,values)
  }
  return [...groups.values()].flat()
}
export function formatAntigravityUsage(stdout:string){
  return localQuotaText(antigravityWindows(stdout)) || '当前客户端未返回额度百分比'
}
async function antigravity():Promise<LocalQuotaReading>{
  const file=executable('agy')
  if(!file){
    const desktop=process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'Programs','Antigravity','Antigravity.exe')
    return failure(desktop && existsSync(desktop)?'已安装桌面版，未检测到 agy':'未检测到 agy')
  }
  try{
    const config=antigravitySettings()
    if(existsSync(config) && JSON.parse(readFileSync(config,'utf8')).disableSlashCommands===true)return failure('请在 Antigravity 启用 /usage')
    const {stdout}=await exec(file,['--print','/usage'],{timeout:15000,windowsHide:true,maxBuffer:256*1024})
    const windows=antigravityWindows(stdout)
    return success(windows,/(?:login required|not logged in|please (?:sign|log) in|unauthenticated)/i.test(stdout)?
      'Antigravity 尚未登录':'当前客户端未返回额度百分比')
  }catch(error){
    return failure((error as {killed?:boolean}).killed?'读取超时':'读取失败，请检查 Antigravity 登录或客户端版本')
  }
}
const antigravitySettings=()=>join(homedir(),'.gemini','antigravity-cli','settings.json')
const pending=new Map<LocalQuotaProvider,Promise<LocalQuotaReading>>()
const cache=new Map<LocalQuotaProvider,{stamp:string;attemptedAt:number;value:LocalQuotaReading}>()

async function providerStamp(provider:LocalQuotaProvider) {
  const files=provider==='codex'?[join(process.env.CODEX_HOME||join(homedir(),'.codex'),'auth.json')]:[antigravitySettings()]
  // 只比较文件元数据。系统钥匙串没有本地可订阅的账号信号，缓存不能作新账号的身份凭证。
  const stamps=await Promise.all(files.map(async file=>{
    try{const s=await stat(file);return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs]}catch{return null}
  }))
  return JSON.stringify([files,stamps])
}

export async function readLocalQuota(provider:LocalQuotaProvider,mode:LocalQuotaMode='snapshot',
    publish:(reading:LocalQuotaReading)=>void=()=>{}):Promise<LocalQuotaReading>{
  const stamp=await providerStamp(provider)
  let prior=cache.get(provider)
  if(prior && prior.stamp!==stamp){
    cache.delete(provider)
    prior=undefined
    publish(failure('客户端登录配置已变化，等待刷新'))
  }
  const cached=prior?{...prior.value,cached:true}:failure('暂无额度缓存')
  if(mode==='snapshot')return cached
  const now=Date.now()
  if(mode==='refresh' && prior && ((cached.sampledAt && cached.windows.length &&
    cached.windows.every(window=>quotaIsCurrent(cached.sampledAt!,window.resetsAt,now))) || now-prior.attemptedAt<30000))return cached
  const running=pending.get(provider)
  if(running)return running
  const result=(provider==='codex'?codex():antigravity()).then(async value=>{
    const current=await providerStamp(provider)
    if(current!==stamp)value=failure('查询期间客户端登录配置已变化，请刷新')
    cache.set(provider,{stamp:current,attemptedAt:now,value})
    publish(value)
    return value
  }).finally(()=>pending.delete(provider))
  pending.set(provider,result)
  return result
}
