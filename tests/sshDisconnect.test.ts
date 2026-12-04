import {expect,it} from 'vitest'
import {createConnection,createServer,type Socket,type AddressInfo} from 'node:net'
import {spawn,execFileSync,type ChildProcess} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {attachScript,quote,sshArgs,sshExecutable} from '../src/main/remoteAttach'

const host=process.env.TTMUX_DISCONNECT_TEST_HOST
it.skipIf(!host)('同会话双客户端中一条链路停止收发后，该 SSH 客户端退出，另一客户端与原窗格存活',async()=>{
  if(!host || !/^[a-zA-Z0-9_][\w.@-]*$/.test(host))throw Error('缺少隔离测试主机')
  const ssh=(cmd:string)=>execFileSync(sshExecutable,[...sshArgs(host,false),cmd],{encoding:'utf8',windowsHide:true,timeout:12000}).trim()
  const cfg=execFileSync(sshExecutable,['-G','--',host],{encoding:'utf8',windowsHide:true})
  const get=(key:string)=>new RegExp('^'+key+' (.+)$','m').exec(cfg)?.[1]?.trim()
  const dest=get('hostname')!,port=Number(get('port')),session='ttmux-link-'+randomUUID()
  const sockets=new Set<Socket>(),clients:ChildProcess[]=[]
  let drop=false,created=false
  const proxy=createServer(local=>{
    const upstream=createConnection({host:dest,port})
    sockets.add(local);sockets.add(upstream)
    for(const [source,target] of [[local,upstream],[upstream,local]]){
      source.on('data',(chunk:Buffer)=>{if(!drop)target.write(chunk)})
      source.on('error',()=>target.destroy())
      source.on('close',()=>target.destroy())
    }
  })
  try{
    await new Promise<void>((resolve,reject)=>{proxy.once('error',reject);proxy.listen(0,'127.0.0.1',resolve)})
    ssh('tmux new-session -d -s '+quote(session)+' "sleep 180"')
    created=true
    const key=get('hostkeyalias') || (port===22?dest:'['+dest+']:'+port)
    for(const extra of [[],['-p',String((proxy.address() as AddressInfo).port),'-o','HostName=127.0.0.1','-o','HostKeyAlias='+key]]){
      const p=spawn(sshExecutable,[...extra,...sshArgs(host,true),attachScript({host,session},randomUUID().replaceAll('-',''))],{env:{...process.env,TERM:'xterm-256color'},stdio:'pipe',windowsHide:true})
      p.stdout.resume();p.stderr.resume();clients.push(p)
    }
    const info=()=>ssh('tmux display-message -p -t '+quote('='+session+':')+' '+quote('#{pane_pid} #{session_attached}')).split(' ')
    const deadline=Date.now()+20000
    let [pid,count]=info()
    while(count!=='2' && Date.now()<deadline){await delay(500);[pid,count]=info()}
    expect(count).toBe('2')
    drop=true
    const start=Date.now()
    while(clients[1].exitCode===null && Date.now()-start<25000)await delay(150)
    expect(clients[1].exitCode).toBe(255)
    expect(clients[0].exitCode).toBe(null)
    await delay(500)
    expect(info()).toEqual([pid,'1'])
    console.log('丢弃应用数据后 SSH 退出、原终端仍有另一客户端，经过毫秒',Date.now()-start)
  }finally{
    for(const client of clients)if(client.exitCode===null)client.kill()
    for(const socket of sockets)socket.destroy()
    proxy.close()
    if(created)ssh('tmux kill-session -t '+quote('='+session))
  }
},70000)
