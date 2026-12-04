import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type Paths={SshHost?:string;LocalPath?:string;RemotePath?:string}
type Workspace=Paths & {Id:string;Name?:string;ClaudeSessionId?:string;SessionPathsPending?:boolean;ClaudeSessionPaths?:Record<string,Paths>}

export function readPreviousWorkspace(roaming:string,local:string){
  const configFile=join(roaming,'ServerSync','config.json')
  const dbFile=join(local,'ServerSync','state.db')
  if(!existsSync(configFile) && !existsSync(dbFile))return null
  const config=existsSync(configFile)?JSON.parse(readFileSync(configFile,'utf8').replace(/^\uFEFF/,'')):{}
  const rows:Workspace[]=config.Workspaces || []
  const pairs:Record<string,{local:string;remote:string}>={}
  const selected:Record<string,string>={}
  const history:{at:string;host:string;message:string}[]=[]
  const workspaces:{id:string;name:string;host:string;session:string;local:string;remote:string}[]=[]
  for(const ws of rows){
    if(!ws.SshHost)continue
    const host=ws.SshHost
    function add(id:string,p:Paths){
      if(id && p.LocalPath && p.RemotePath && (!p.SshHost || p.SshHost===host))pairs[JSON.stringify([host,id])]={local:p.LocalPath,remote:p.RemotePath}
    }
    for(const [id,p] of Object.entries(ws.ClaudeSessionPaths || {}))add(id,p)
    const session=ws.ClaudeSessionId || ''
    const remembered=pairs[JSON.stringify([host,session])]
    const paths=ws.SessionPathsPending?remembered:{local:ws.LocalPath || remembered?.local,remote:ws.RemotePath || remembered?.remote}
    workspaces.push({id:ws.Id,name:ws.Name?.trim() || host,host,session,local:paths?.local || '',remote:paths?.remote || ''})
    if(ws.ClaudeSessionId){
      selected[host]=ws.ClaudeSessionId
      if(!ws.SessionPathsPending)add(ws.ClaudeSessionId,ws)
    }
  }
  if(existsSync(dbFile)){
    const db=new DatabaseSync(dbFile,{readOnly:true})
    try{
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history'").get()){
        const hosts=new Map(rows.map(ws=>[ws.Id.toLowerCase(),ws.SshHost || '']))
        for(const row of db.prepare('SELECT workspace_id,action,result,details,occurred_at FROM history ORDER BY occurred_at DESC').iterate()){
          history.push({at:new Date(Number(row.occurred_at)).toISOString(),host:hosts.get(String(row.workspace_id).toLowerCase()) || '',
            message:[row.action,row.result,row.details].filter(Boolean).join(' · ')})
        }
      }
    }finally{db.close()}
  }
  return {host:(rows.find(ws=>ws.Id===config.CurrentWorkspaceId) || rows[0])?.SshHost || '',pairs,selected,history,workspaces,activeWorkspaceId:config.CurrentWorkspaceId}
}

