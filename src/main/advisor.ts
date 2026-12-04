import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import helper from '../../resources/remote/advisor.py?raw'
import { loadConfig } from './config'
import { quote, sshArgs, sshExecutable } from './remoteAttach'
import type { AdvisorRequest, AdvisorView } from '../shared/advisor'

const bootstrap = [
  'import base64,json,sys',
  'src=sys.stdin.read()',
  'ns={"__name__":"advisor"}',
  'exec(compile(src,"advisor.py","exec"),ns)',
  'ns["reply"](lambda:ns["container"](json.loads(base64.b64decode(sys.argv[1])),src))',
].join(';')

async function invokeAdvisor(host:string,arg:string):Promise<AdvisorView> {
  try {
    const child=promisify(execFile)(sshExecutable,[...sshArgs(host,false),'python3 -I -B -c '+quote(bootstrap)+' '+quote(arg)],
      {timeout:90000,maxBuffer:65536,windowsHide:true})
    child.child.stdin?.on('error',()=>{}).end(helper)
    const {stdout}=await child
    const view:AdvisorView=JSON.parse(stdout)
    if(typeof view.supported!=='boolean' || typeof view.reason!=='string')throw Error()
    return view
  } catch {
    return {supported:false,reason:'远端 Advisor 没有返回有效回执，请检查 SSH 连接后重新读取'}
  }
}

export function registerAdvisor(check:(event:IpcMainInvokeEvent)=>void) {
  const pending=new Map<string,{arg:string;result:Promise<AdvisorView>}>()
  ipcMain.handle('remote:advisor', async (event, request:AdvisorRequest):Promise<AdvisorView> => {
    check(event)
    const host=request?.host
    if(typeof host!=='string' || host.length>255 || !/^(?:[\w.-]+@)?(?:[\w][\w.-]*|\[[\da-f:]+\]|[\da-f]*:[\da-f:]+)$/i.test(host) || host.startsWith('-'))
      throw Error('请选择有效的 SSH 主机')
    if(request.op!=='read' && request.op!=='options' && request.op!=='save')throw Error('未知的 Advisor 操作')
    if(request.op==='save' && (!/^[a-f\d]{64}$/.test(request.revision) ||
      (request.model!==null && (typeof request.model!=='string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(request.model)))))
      throw Error('模型或远端设置版本无效')
    const config=loadConfig().claudeConfigDirs?.[host] || '/opt/claude-code/home/.claude'
    const input=request.op==='save'?{config,op:request.op,revision:request.revision,model:request.model}:{config,op:request.op}
    const arg=Buffer.from(JSON.stringify(input)).toString('base64')
    const key=JSON.stringify([host,config,request.op==='read'?'snapshot':'native'])
    const active=pending.get(key)
    if(active)return active.arg===arg?active.result:{supported:false,reason:'当前主机正在处理另一项 Advisor 操作，请稍后重新读取'}
    const result=invokeAdvisor(host,arg).finally(()=>pending.delete(key))
    pending.set(key,{arg,result})
    return result
  })
}
