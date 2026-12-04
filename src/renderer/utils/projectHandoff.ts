import type {RemoteBinding} from '../../shared/remoteWorkspace'

export function handoffKey(remote:RemoteBinding){
  const project=remote.attachmentRoot?.split('/').filter(part=>part && part!=='.').join('/')
  const scope=project?['project','/'+project]:remote.claudeSessionId?['claude',remote.claudeSessionId]:['tmux',remote.session]
  return 'project-handoff:v2:'+JSON.stringify([remote.host,...scope])
}

export function handoffNote(remote:RemoteBinding,storage:Pick<Storage,'getItem'>=localStorage){
  const current=storage.getItem(handoffKey(remote))
  if(current!==null)return {note:current}
  const root=remote.root?.replace(/\/+$/,'')
  const origin=root || remote.claudeSessionId || remote.session
  const legacy=storage.getItem('project-handoff:'+JSON.stringify([remote.host,origin]))
  if(!legacy)return {note:''}
  // 旧版按启动目录存储，只有旧键就是当前未绑定的会话时才能自动沿用。
  if(!root && !remote.attachmentRoot)return {note:legacy}
  return {note:'',legacy,origin}
}
