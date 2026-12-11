import { initialControls, isConfiguredCatalogModel, validInitialCatalogModel, validInitialCatalogScope,
  type InitialControlCatalog, type RemoteBinding } from '../shared/remoteWorkspace'
import { catalogKey } from './sessionCatalog'
import { getSessionCatalog } from './sessionControls'
import { canUsePersistentControlWorker, probeHostSessions } from './sessionControlWorker'
import { app, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { createInterface } from 'node:readline'
import {grantRuntimeRoot} from './filesystem'
import { readPreviousWorkspace } from './legacyWorkspace'
import { homedir } from 'node:os'
import { sshHostAliases } from './sshHostAliases'
import { installQuotaProvider } from './quotas'
import { workbenchPipe } from './socket'
import { loadConfig } from './config'
import { ActiveSyncTargets, BackgroundPairScheduler } from './syncTargets'
import { quote, sshArgs, sshExecutable } from './remoteAttach'
import guardScript from '../../resources/remote/workbench-guarded-upgrade.py?raw'
import guardGuide from '../../resources/remote/guard-protocol-2.zh-CN.txt?raw'
import controlScript from '../../resources/remote/session-controls.py?raw'
import runtimeScript from '../../resources/remote/workbench-runtime.py?raw'
import folderScript from '../../resources/remote/workbench-folders.py?raw'

function resource(path: string) {
  return app.isPackaged ? join(process.resourcesPath,path) : join(app.getAppPath(),(/^(engine|mutagen)\//).test(path) ? 'dist' : 'resources', path)
}

function mutagenData(){
  if(process.env.MUTAGEN_DATA_DIRECTORY)return process.env.MUTAGEN_DATA_DIRECTORY
  if (process.platform === 'darwin') return join(app.getPath('userData'),'mutagen')
  const legacy=join(homedir(),'.mutagen')
  return existsSync(join(legacy,'sessions'))?legacy:join(app.getPath('userData'),'mutagen')
}

function run(file: string, args: string[], input: string, line?: (s: string) => void) {
  return new Promise<string>((resolve,reject) => {
    const child = spawn(file,args,{windowsHide:true,stdio:'pipe',env:{...process.env,MUTAGEN_DATA_DIRECTORY:mutagenData()}})
    let report = '', errors = ''
    child.stdout.setEncoding('utf8')
    const reader = createInterface({input:child.stdout})
    reader.on('line',s => { if (line) line(s); else report += s + '\n' })
    child.stderr.setEncoding('utf8').on('data',s => { errors = (errors+s).slice(-3000) })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close',code => code === 0 ? resolve(report) : reject(Error(errors.trim() || '操作未完成')))
    child.stdin.end(input)
  })
}

export async function textHashPolicy(host:string,path:string):Promise<boolean>{
  const raw=await run(resource(process.platform === 'darwin' ? 'engine/Workbench.Engine' : 'engine/Workbench.Engine.exe'),[],JSON.stringify({host,path,op:'file-hash-policy'}))
  const result=raw.trim().split('\n').map(line=>JSON.parse(line)).find(row=>row.type==='result')
  if(typeof result?.data!=='boolean')throw Error('无法确认当前同步规则')
  return result.data
}

const cancellations = new Map<string,string>()
const activeTargets = new ActiveSyncTargets()
const backgroundOperations = new Set<string>()
export const syncInProgress = () => activeTargets.active

async function engineRequest<T>(request:Record<string,unknown>, progress?:(data:unknown)=>void):Promise<T>{
  let result:T|undefined, failure=''
  try{
    await run(resource(process.platform === 'darwin' ? 'engine/Workbench.Engine' : 'engine/Workbench.Engine.exe'),[],JSON.stringify({
      ...request,mutagen:existsSync(join(mutagenData(),'sessions'))?resource(process.platform === 'darwin' ? 'mutagen/mutagen' : 'mutagen/mutagen.exe'):undefined,
      database:join(app.getPath('userData'),'sync-state.db')
    }),line=>{
      try{
        const message=JSON.parse(line)
        if(message.type==='result')result=message.data
        else if(message.type==='error')failure=String(message.data)
        else if(message.type==='progress')progress?.(message.data)
      }catch{failure='无法解析同步引擎的响应'}
    })
  }catch(error){throw failure?Error(failure):error}
  if(failure || result===undefined)throw Error(failure || '未收到同步引擎结果')
  return result
}

type BackgroundPair={host:string;local:string;remote:string;paused:boolean}
export function scheduleBackground(){
  let quitting=false, migrated=false
  const directory=join(app.getPath('userData'),'operations')
  const scheduler=new BackgroundPairScheduler(async pair=>{
    const release=activeTargets.take(pair.host,pair.local,pair.remote)
    if(!release)return
    const cancelPath=join(directory,randomUUID()+'.cancel')
    try{
      mkdirSync(directory,{recursive:true})
      backgroundOperations.add(cancelPath)
      await engineRequest({op:'tick',host:pair.host,local:pair.local,remote:pair.remote,cancelPath})
    }finally{release();backgroundOperations.delete(cancelPath);rmSync(cancelPath,{force:true})}
  })
  const poll=async()=>{
    try{
      if(!migrated){
        await engineRequest({op:'migrate-watchers',host:'localhost'})
        migrated=true
      }
      if(quitting)return
      const pairs=await engineRequest<BackgroundPair[]>({op:'managed-pairs',host:'localhost'})
      scheduler.update(pairs.filter(p=>!p.paused))
    }catch(error){scheduler.update([]);console.warn('后台同步调度失败',String(error))}
    finally{if(!quitting)timer=setTimeout(poll,15000)}
  }
  let timer=setTimeout(poll,2500)
  app.once('will-quit',()=>{
    quitting=true
    scheduler.stop()
    clearTimeout(timer)
    for(const path of backgroundOperations)writeFileSync(path,'')
  })
}

async function diagnose(host:string,remote:string){
  if(!remote.startsWith('/') || remote.split('/').includes('..') || /[\x00-\x1f]/.test(remote))throw Error('远端路径无效')
  return engineRequest<{ssh:boolean;directory:boolean;claude:boolean;detail:string}>({
    op:'diagnose',host,remote,configDir:loadConfig().claudeConfigDirs?.[host]
  })
}

export async function readCreationCatalog(host: string, scope: unknown, currentModel: unknown, configuredModel?: unknown): Promise<InitialControlCatalog | undefined> {
  if (!validInitialCatalogScope(scope)) return
  const observed = validInitialCatalogModel(currentModel) ? currentModel : undefined
  // 仅在原生型号未知时，用完整配置型号精确查找上次核实的强度选项。
  const model = observed ?? (isConfiguredCatalogModel(configuredModel) ? configuredModel : undefined)
  const store = await getSessionCatalog()
  const [models, efforts] = await Promise.all([
    store.get(catalogKey(host, scope, 'model')),
    model ? store.get(catalogKey(host, scope, 'effort', model)) : undefined,
  ])
  if (!models && !efforts) return
  return {
    scope,
    expires: { ...(models && { model: models.expiresAt }), ...(efforts && { effort: efforts.expiresAt }) },
    ...(models && { model: models.choices, modelTypes: models.modelTypes }),
    ...(efforts && { effort: efforts.choices, effortModel: model, effortModelSource: observed ? 'native' : 'configured' }),
  }
}

export function registerWorkbench(guard:(e:IpcMainInvokeEvent)=>void) {
  ipcMain.handle('workbench:quotaProvider',async e=>{
    guard(e)
    await installQuotaProvider((done,total)=>{if(!e.sender.isDestroyed())e.sender.send('workbench:progress','quotaProvider',{completedBytes:done,totalBytes:total})})
  })
  ipcMain.handle('workbench:exportGuard',async (e,kind?:'guide')=>{
    guard(e)
    if(kind!==undefined && kind!=='guide')throw Error('未知的保护器导出类型')
    const selected=await dialog.showSaveDialog({defaultPath:kind==='guide'?'ttmux-保护器协议2-部署.txt':'ttmux-guarded-upgrade'})
    if(selected.canceled || !selected.filePath)return null
    const script=guardScript.replace(/\r\n/g,'\n')
    const content=kind==='guide'?guardGuide.replace('__GUARD_SHA256__',createHash('sha256').update(script).digest('hex')):script
    writeFileSync(selected.filePath,content,'utf8')
    return selected.filePath
  })
  ipcMain.handle('workbench:legacy',e=>{
    guard(e)
    if (process.platform === 'darwin') return null
    return readPreviousWorkspace(process.env.APPDATA || app.getPath('appData'),process.env.LOCALAPPDATA || app.getPath('appData'))
  })
  ipcMain.handle('workbench:cancel',(e,key:string)=>{
    guard(e)
    const path=cancellations.get(key)
    if(path)writeFileSync(path,'')
  })
  ipcMain.handle('workbench:executable',async e=>{
    guard(e)
    const choice=await dialog.showOpenDialog({properties:['openFile'],filters:[{name:'Claude Remote',extensions:['exe']}]})
    return choice.canceled?null:choice.filePaths[0]
  })
  ipcMain.handle('workbench:folder',async e => {
    guard(e)
    const choice = await dialog.showOpenDialog({properties:['openDirectory','createDirectory']})
    if(choice.canceled||!choice.filePaths[0])return null
    grantRuntimeRoot(choice.filePaths[0])
    return choice.filePaths[0]
  })
  const creatingClaude = new Map<string, Promise<string>>()
  ipcMain.handle('workbench:request',async (e,request) => {
    guard(e)
    if (request?.op === 'ssh-hosts') return sshHostAliases()
    if (!request || typeof request.host !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,254}$/.test(request.host))
      throw Error('请输入有效的 SSH 主机或别名')
    const {host,op} = request
    if (op === 'newClaude') {
      const { id, name } = request
      if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
          typeof name !== 'string' || !name.trim() || name.length > 120 || /[\x00-\x1f\x7f]/.test(name))
        throw Error('会话名称或标识无效')
      const command = 'python3 -I - ' + quote(id) + ' ' + quote(name)
      const key = host + ':' + id
      let creation = creatingClaude.get(key)
      if (!creation) {
        // 在同一远端脚本中复用容器识别函数，避免触发会话控制入口。
        const helpers = Buffer.from(controlScript, 'utf8').toString('base64')
        const script = 'import base64\ncontrol_runtime = {"__name__": "ttmux_control_runtime"}\n' +
          `exec(compile(base64.b64decode('${helpers}'), 'session-controls.py', 'exec'), control_runtime)\n` +
          readFileSync(resource('remote/new-claude-session.py'), 'utf8')
        creation = run(sshExecutable, [...sshArgs(host, false), command], script)
          .finally(() => creatingClaude.delete(key))
        creatingClaude.set(key, creation)
      }
      const reply = await creation
      const remote: RemoteBinding = { host, session: 'ttmux-claude--' + id, claudeSessionId: id, attachmentRoot: null }
      try {
        const decoded = JSON.parse(reply)
        const controls = initialControls(decoded?.initialControls)
        const scope = decoded?.catalogScope
        const catalogModel: unknown = decoded?.catalogModel
        const observed = validInitialCatalogScope(scope) && validInitialCatalogModel(catalogModel) ? catalogModel : undefined
        if (controls) {
          delete controls.catalog
          delete controls.observedModel
          remote.initialControls = controls
        }
        if (observed) remote.initialControls = { ...remote.initialControls, observedModel: observed }
        // 缓存缺失时依然保留从同一窗格获得的原生型号。
        const catalog = await readCreationCatalog(host, scope, observed, controls?.model)
        if (catalog) remote.initialControls = { ...remote.initialControls, catalog }
      } catch { /* 配置提示或缓存不可用时仍返回终端绑定。 */ }
      return remote
    }
    if(op==='diagnose')return diagnose(host,String(request.remote || '/opt/claude-code/workspace'))
    if(op==='folders' || op==='create-folder') {
      const path = op === 'folders' && !request.path ? '/opt/claude-code/workspace' : request.path
      if(typeof path !== 'string' || !path.startsWith('/') || path.split('/').includes('..') || /[\x00-\x1f]/.test(path))throw Error('远端路径无效')
      const args = [path]
      if (op === 'create-folder') {
        if (typeof request.name !== 'string' || /[\x00-\x1f\x7f]/.test(request.name)) throw Error('文件夹名称无效')
        args.push(request.name)
      }
      return JSON.parse(await run(sshExecutable,[...sshArgs(host,false),'python3 -I - '+args.map(quote).join(' ')],folderScript))
    }
    if (['check','start','status'].includes(op)) {
      const args = [op]
      if (op !== 'check') {
        const id = op === 'start' ? request.id || randomUUID() : request.id
        if (!/^[a-f0-9-]{36}$/i.test(id)) throw Error('作业 ID 无效')
        args.push(id)
        if (op === 'start') {
          if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(request.version)) throw Error('请重新检查版本')
          args.push(request.version,loadConfig().claudeConfigDirs?.[host] || '/opt/claude-code/home/.claude')
        }
      }
      const reply = await run(sshExecutable,[...sshArgs(host,false),'python3 - '+args.map(quote).join(' ')],
        runtimeScript)
      return JSON.parse(reply)
    }
    if (op === 'sessions' && canUsePersistentControlWorker()) {
      try {
        return await probeHostSessions(host, loadConfig().claudeConfigDirs?.[host])
      } catch {
        /* 宿主机常驻通道不可用时安全回退至同步引擎 */
      }
    }
    if (!['sessions','resume','execute','preview','background','background-history','set-mode'].includes(op)) throw Error('未知操作')
    const release=op==='execute'?activeTargets.take(host,request.local,request.remote):undefined
    if(op==='execute' && !release)throw Error('这个目录正在同步，请稍后再执行')
    const cancellable=op==='preview' || op==='execute'
    const cancelDir=join(app.getPath('userData'),'operations')
    const cancelPath=cancellable?join(cancelDir,randomUUID()+'.cancel'):''
    try {
      if(cancellable){
        mkdirSync(cancelDir,{recursive:true})
        cancellations.set(request.key,cancelPath)
      }
      if(process.platform==='darwin' && op==='preview' && request.previewMode==='native'){
        const {local,remote,direction}=request
        if(![local,remote].every(path=>typeof path==='string' && posix.isAbsolute(path) &&
            posix.normalize(path)!=='/' && !path.split('/').includes('..') && !/[\x00-\x1f]/.test(path)))
          throw Error('请选择有效的本地和远端项目目录')
        if(direction!=='upload' && direction!=='download')throw Error('方向无效')
        const reply=await run(resource('engine/serversync-native'),[],JSON.stringify({
          operation:'preview',host,local,remote,upload:direction==='upload',incremental:false,cancelPath
        }))
        return JSON.parse(reply)
      }
      const executable=process.platform === 'darwin' ? process.execPath : loadConfig().ttmuxExecutable || process.execPath
      if(op==='resume' && (!existsSync(executable) || (process.platform === 'win32' && !/\.exe$/i.test(executable))))throw Error('请在设置中重新选择 Claude Remote 程序')
      return await engineRequest({
        ...request,configDir:loadConfig().claudeConfigDirs?.[host],cancelPath,
        pipe:executable===process.execPath?workbenchPipe:'ttmux',executable
      },data=>{if(!e.sender.isDestroyed())e.sender.send('workbench:progress',request.key,data)})
    } finally {
      release?.()
      if(cancellable){cancellations.delete(request.key);rmSync(cancelPath,{force:true})}
    }
  })
}
