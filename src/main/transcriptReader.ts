import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import source from '../../resources/remote/conversation.py?raw'
import {quote,sshArgs,sshExecutable,type RemoteAttach} from './remoteAttach'

const sessions=new WeakMap<RemoteAttach,ReturnType<typeof openReader>>()
const bootstrap="import base64,sys; scope={'__name__':'transcript'}; exec(compile(base64.b64decode(sys.stdin.buffer.readline()), '<transcript>', 'exec'), scope); scope['serve']()"

function openReader(client:RemoteAttach,host:string,key:string){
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
    if(!pending||Buffer.byteLength(line)>8*1024*1024){close(Error('会话记录响应无效'));return}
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
      timer=setTimeout(()=>close(Error('会话记录读取超时')),18000)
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
