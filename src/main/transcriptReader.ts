import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import source from '../../resources/remote/conversation.py?raw'
import {quote,sshArgs,sshExecutable,type RemoteAttach} from './remoteAttach'

const sessions=new WeakMap<RemoteAttach,ReturnType<typeof openReader>>()
const childSessions=new WeakMap<RemoteAttach,ReturnType<typeof openReader>>()
const historySessions=new WeakMap<RemoteAttach,ReturnType<typeof openReader>>()
let onChange:((client:RemoteAttach)=>void)|undefined
export function onTranscriptChanged(listener:(client:RemoteAttach)=>void){onChange=listener}
const program=Buffer.from(source).toString('base64')+'\n'
const bootstrap="import base64,sys; scope={'__name__':'transcript'}; exec(compile(base64.b64decode(sys.stdin.buffer.readline()), '<transcript>', 'exec'), scope); scope['serve']()"

function openReader(client:RemoteAttach,host:string,key:string,readTimeoutMs=18000,maxLineBytes=8*1024*1024){
  const child=spawn(sshExecutable,['-C',...sshArgs(host,false),'python3 -I -B -u -c '+quote(bootstrap)],
    {windowsHide:true,signal:client.lifetime.signal})
  const lines=createInterface({input:child.stdout})
  let pending:{resolve:(reply:{stdout:string})=>void;reject:(error:Error)=>void}|undefined
  let timer:ReturnType<typeof setTimeout>|undefined
  let closed=false,stderr=''
  function close(error=Error('会话记录连接已关闭')){
    if(closed)return
    closed=true
    clearTimeout(timer)
    lines.close()
    pending?.reject(error)
    pending=undefined
    child.kill()
  }
  function idle(){
    if(client.preferred && sessions.get(client)===reader && client.status.phase==='connected' &&
        client.status.clientToken===token && !client.lifetime.signal.aborted){
      timer=setTimeout(idle,60000)
    }else close()
  }
  const token=client.status?.clientToken
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-250)})
  child.on('error',close)
  child.stdin.on('error',close)
  child.on('close',()=>close(Object.assign(Error('会话记录连接已关闭'),{stderr})))
  lines.on('line',line=>{
    if(line==='{"transcriptChanged":true}'){
      if(!closed && sessions.get(client)===reader && reader.key && client.status?.clientToken===token && !client.lifetime.signal.aborted)onChange?.(client)
      return
    }
    if(!pending||Buffer.byteLength(line)>maxLineBytes){close(Error('会话记录响应无效'));return}
    const request=pending
    pending=undefined
    clearTimeout(timer)
    timer=setTimeout(idle,60000)
    try{
      const reply=JSON.parse(line)
      if(typeof reply.error==='string')request.reject(Object.assign(Error(reply.error),{stderr:reply.error}))
      else request.resolve({stdout:line})
    }catch{request.reject(Error('会话记录响应无效'));close()}
  })
  child.stdin.write(program)
  timer=setTimeout(close,30000)
  const reader={key,host,token,get closed(){return closed},close,read(req:Record<string,unknown>){
    const input=JSON.stringify(req)+'\n'
    if(pending)return Promise.reject(Error('正在读取会话记录'))
    clearTimeout(timer)
    return new Promise<{stdout:string}>((resolve,reject)=>{
      pending={resolve,reject}
      timer=setTimeout(()=>close(Error('会话记录读取超时')),readTimeoutMs)
      child.stdin.write(input)
    })
  }}
  return reader
}

// 与真实 PTY 握手并行启动解释器。此时不传会话 ID、目录或游标，核验后才允许读取。
export function warmLiveReader(client:RemoteAttach){
  if(client.lifetime.signal.aborted||!client.target.claudeSessionId||client.status.phase!=='connecting'||!client.status.clientToken)return
  sessions.get(client)?.close()
  try{sessions.set(client,openReader(client,client.target.host,''))}catch{ /* 首读仍可正常建连 */ }
}

export function closeTranscriptReaders(client:RemoteAttach){
  for(const pool of [sessions,historySessions,childSessions]){
    pool.get(client)?.close()
    pool.delete(client)
  }
}

export function readLivePage(client:RemoteAttach,host:string,key:string,req:Record<string,unknown>){
  let reader=sessions.get(client)
  if(reader && !reader.key && reader.token===client.status?.clientToken && reader.host===host)reader.key=key
  if(!reader||reader.closed||reader.key!==key||reader.token!==client.status?.clientToken||reader.host!==host){
    reader?.close()
    reader=openReader(client,host,key)
    sessions.set(client,reader)
  }
  return reader.read(req)
}

export async function readHistoryPage(client:RemoteAttach,host:string,key:string,req:Record<string,unknown>){
  // 子会话分页不能占用主会话的监听通道，也不应每页重新握手。
  const pool=req.childId?childSessions:historySessions
  for(let attempt=0;attempt<2;attempt++){
    let reader=pool.get(client)
    const reused=!!(reader&&!reader.closed&&reader.key===key)
    if(!reused){
      reader?.close()
      reader=openReader(client,host,key,30000,16*1024*1024)
      pool.set(client,reader)
    }
    try{
      return await reader!.read(req)
    }catch(error){
      // 仅对复用的长连接断管自动重连重试一次；明确业务报错或新连接失败直接抛给上层。
      if(attempt===0&&reused&&pool.get(client)===reader&&reader!.closed&&!client.lifetime.signal.aborted)continue
      throw error
    }
  }
  throw Error('早期会话记录读取失败')
}
