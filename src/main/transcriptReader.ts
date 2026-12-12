import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import source from '../../resources/remote/conversation.py?raw'
import {quote,sshArgs,sshExecutable,type RemoteAttach} from './remoteAttach'

const sessions=new WeakMap<RemoteAttach,ReturnType<typeof openReader>>()
const historySessions=new WeakMap<RemoteAttach,ReturnType<typeof openReader>>()
let onChange:((client:RemoteAttach)=>void)|undefined
export function onTranscriptChanged(listener:(client:RemoteAttach)=>void){onChange=listener}
const bootstrap="import base64,sys; scope={'__name__':'transcript'}; exec(compile(base64.b64decode(sys.stdin.buffer.readline()), '<transcript>', 'exec'), scope); scope['serve']()"

function openReader(client:RemoteAttach,host:string,key:string,readTimeoutMs=18000,maxLineBytes=8*1024*1024){
  const child=spawn(sshExecutable,[...sshArgs(host,false),'python3 -I -B -u -c '+quote(bootstrap)],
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
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-250)})
  child.on('error',close)
  child.stdin.on('error',close)
  child.on('close',()=>close(Object.assign(Error('会话记录连接已关闭'),{stderr})))
  lines.on('line',line=>{
    if(line==='{"transcriptChanged":true}'){
      if(!closed && sessions.get(client)?.key===key && !client.lifetime.signal.aborted)onChange?.(client)
      return
    }
    if(!pending||Buffer.byteLength(line)>maxLineBytes){close(Error('会话记录响应无效'));return}
    const request=pending
    pending=undefined
    clearTimeout(timer)
    timer=setTimeout(close,60000)
    try{
      const reply=JSON.parse(line)
      if(typeof reply.error==='string')request.reject(Object.assign(Error(reply.error),{stderr:reply.error}))
      else request.resolve({stdout:line})
    }catch{request.reject(Error('会话记录响应无效'));close()}
  })
  child.stdin.write(Buffer.from(source).toString('base64')+'\n')
  return {key,get closed(){return closed},close,read(req:Record<string,unknown>){
    const input=JSON.stringify(req)+'\n'
    if(pending)return Promise.reject(Error('正在读取会话记录'))
    clearTimeout(timer)
    return new Promise<{stdout:string}>((resolve,reject)=>{
      pending={resolve,reject}
      timer=setTimeout(()=>close(Error('会话记录读取超时')),readTimeoutMs)
      child.stdin.write(input)
    })
  }}
}

export function readLivePage(client:RemoteAttach,host:string,key:string,req:Record<string,unknown>){
  let reader=sessions.get(client)
  if(!reader||reader.closed||reader.key!==key){
    reader?.close()
    reader=openReader(client,host,key)
    sessions.set(client,reader)
  }
  return reader.read(req)
}

export async function readHistoryPage(client:RemoteAttach,host:string,key:string,req:Record<string,unknown>){
  for(let attempt=0;attempt<2;attempt++){
    let reader=historySessions.get(client)
    const reused=!!(reader&&!reader.closed&&reader.key===key)
    if(!reused){
      reader?.close()
      reader=openReader(client,host,key,30000,16*1024*1024)
      historySessions.set(client,reader)
    }
    try{
      return await reader!.read(req)
    }catch(error){
      // 仅对复用的长连接断管自动重连重试一次；明确业务报错或新连接失败直接抛给上层。
      if(attempt===0&&reused&&reader!.closed&&!client.lifetime.signal.aborted)continue
      throw error
    }
  }
  throw Error('早期会话记录读取失败')
}
