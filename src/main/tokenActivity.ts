import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import source from '../../resources/remote/token-activity.py?raw'
import {loadConfig} from './config'
import {quote,sshArgs,sshExecutable} from './remoteAttach'
import type {TokenActivity,ActivityTarget} from '../shared/tokenActivity'

const pending=new Map<string,Promise<TokenActivity>>()
export function readTokenActivity({host,sid}:ActivityTarget):Promise<TokenActivity> {
  if(typeof host!=='string' || host.length>255 || !/^(?:[\w.-]+@)?(?:[\w][\w.-]*|\[[\da-f:]+\]|[\da-f]*:[\da-f:]+)$/i.test(host) || host.startsWith('-')) throw Error('请选择有效的 SSH 主机')
  if(sid!=null && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(sid))throw Error('会话标识无效')
  const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone
  const now=new Date()
  const date=[now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-')
  const cfg=loadConfig().claudeConfigDirs?.[host] || '/opt/claude-code/home/.claude'
  const arg=Buffer.from(JSON.stringify({config:cfg,sid,date,timezone})).toString('base64')
  const key=host+'|'+arg
  const busy=pending.get(key)
  if(busy)return busy
  const child=promisify(execFile)(sshExecutable,[...sshArgs(host,false),'python3 -I -B - '+quote(arg)],
    {timeout:120000,maxBuffer:1024*1024,windowsHide:true})
  child.child.stdin?.on('error',()=>{}).end(source)
  const run=child.then(({stdout})=>{
    const result:TokenActivity=JSON.parse(stdout)
    if(!result.days || typeof result.partial!=='boolean' || !/^\d{4}-\d{2}-\d{2}$/.test(result.through))throw Error()
    return result
  }).catch(()=>{throw Error('未读到远端用量统计，请检查 SSH 连接和会话记录目录后重试')}).finally(()=>pending.delete(key))
  pending.set(key,run)
  return run
}
