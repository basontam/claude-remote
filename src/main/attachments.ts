import { BrowserWindow, dialog, desktopCapturer, screen, app, clipboard, nativeImage, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash,randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { stat, mkdir, writeFile } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { quote, sshArgs, sshExecutable } from './remoteAttach'
import type { FileOrigin } from './fileDiscovery'
import helper from '../../resources/remote/workspace-upload.py?raw'

const jobs = new Map<string,AbortController>()
export const uploadingAttachments = ()=>jobs.size>0
export async function sendWorkspaceFile(target:FileOrigin,spec:{root:string;name:string;size:number;op?:'upload-file'},
  source:Readable,signal:AbortSignal,onProgress:(sent:number)=>void):Promise<string> {
  const encoded=Buffer.from(JSON.stringify(spec)).toString('base64')
  const child=spawn(sshExecutable,[...(target.options || []),...sshArgs(target.host,false),
    'python3 -I -B -c '+quote(helper)+' '+quote(encoded)],{windowsHide:true,signal})
  const hash=createHash('sha256')
  let total=0,last=0,received='',errors=''
  child.stdout.setEncoding('utf8').on('data',s=>received+=s)
  child.stderr.setEncoding('utf8').on('data',s=>errors=(errors+s).slice(-2000))
  const closed=new Promise<void>((resolve,reject)=>{
    child.once('error',reject)
    child.once('close',code=>code===0?resolve():reject(Error(errors.trim().split('\n').at(-1) || '上传失败')))
  })
  const meter=new Transform({transform(chunk,_,next){
    hash.update(chunk);total+=chunk.length
    if(Date.now()-last>=120 || total===spec.size){last=Date.now();onProgress(total)}
    next(null,chunk)
  }})
  const stream=pipeline(source,meter,child.stdin,{signal})
  try {
    await Promise.all([closed,stream])
    const result=JSON.parse(received)
    if(result.sha256!==hash.digest('hex') || result.bytes!==spec.size || typeof result.name!=='string')throw Error('上传内容校验失败')
    return result.name
  } finally {
    child.kill()
    await Promise.allSettled([closed,stream])
  }
}

export function registerAttachments(guard:(e:IpcMainInvokeEvent)=>void,origin:(id:number)=>Promise<FileOrigin|undefined>) {
  const clipImages=new WeakMap<Electron.WebContents,{key:string;png:Buffer}>()
  ipcMain.handle('attachment:pick',async e=>{
    guard(e)
    const parent=BrowserWindow.fromWebContents(e.sender)
    if(!parent || parent.isDestroyed())return []
    let defaultPath:string|undefined
    for(const name of ['documents','home','temp'] as const){
      try{
        const folder=app.getPath(name)
        if((await stat(folder)).isDirectory()){
          defaultPath=folder
          break
        }
      }catch{/* 文档目录可能被重定向到离线磁盘。 */}
    }
    const result=await dialog.showOpenDialog(parent,{title:'选择附件',defaultPath,properties:['openFile','multiSelections','dontAddToRecent']})
    return result.canceled?[]:result.filePaths
  })
  const captures=new Map<number,Electron.NativeImage>()
  ipcMain.handle('attachment:capture',async e=>{
    guard(e)
    const display=screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const thumbnailSize={width:Math.round(display.size.width*display.scaleFactor),height:Math.round(display.size.height*display.scaleFactor)}
    const sources=await desktopCapturer.getSources({types:['screen'],thumbnailSize})
    const source=sources.find(s=>s.display_id===String(display.id)) || (sources.length===1?sources[0]:undefined)
    if(!source || source.thumbnail.isEmpty())throw Error('无法读取当前显示器')
    captures.set(e.sender.id,source.thumbnail)
    return source.thumbnail.toDataURL()
  })
  ipcMain.handle('attachment:crop',async(e,rect:Electron.Rectangle|null)=>{
    guard(e)
    const source=captures.get(e.sender.id)
    captures.delete(e.sender.id)
    if(!source || !rect)return null
    const {width,height}=source.getSize()
    if(![rect.x,rect.y,rect.width,rect.height].every(Number.isInteger) || rect.x<0 || rect.y<0 || rect.width<1 || rect.height<1 || rect.x+rect.width>width || rect.y+rect.height>height)throw Error('截图选区无效')
    const dir=join(app.getPath('home'),'.ttmux','pastes')
    await mkdir(dir,{recursive:true})
    const file=join(dir,'截图-'+Date.now()+'.png')
    await writeFile(file,source.crop(rect).toPNG(),{flag:'wx'})
    return file
  })
  ipcMain.handle('ui:copy-text',async(e,value:string)=>{
    guard(e)
    if(typeof value!=='string'||value.length>2_000_000)throw Error('文本过长，无法复制')
    await clipboard.writeText(value)
  })
  ipcMain.handle('attachment:clipboard',async e=>{
    guard(e)
    const items=await clipboard.read()
    async function bytes(format:string) {
      const type='electron application/osclipboard;format="'+format+'"'
      const item=items.find(i=>i.types.includes(type))
      const value=item && await item.getType(type)
      return value && 'arrayBuffer' in value?Buffer.from(await value.arrayBuffer()):Buffer.alloc(0)
    }
    let files:string[]=[]
    if (process.platform === 'darwin') {
      for (const item of items) {
        const type = item.types.find(t => t === 'text/uri-list' || t === 'electron application/osclipboard;format="public.file-url"')
        if (!type) continue
        const value = await item.getType(type)
        const text = await value.text()
        for (const uri of text.split(/\r?\n/)) {
          try { if (uri.startsWith('file:')) files.push(fileURLToPath(uri)) } catch { /* Ignore non-local file URLs. */ }
        }
      }
    }
    const drop=await bytes('CF_HDROP')
    if(drop.length>=20 && drop.readUInt32LE(16)!==0){
      const offset=drop.readUInt32LE(0)
      if(offset>=20 && offset<drop.length)files=drop.subarray(offset).toString('utf16le').split('\0').filter(Boolean)
    }
    if (!files.length) files=(await bytes('FileNameW')).toString('utf16le').split('\0').filter(Boolean)
    const image=!files.length && items.find(i=>i.types.includes('image/png')||i.types.includes('image/jpeg'))
    if(image){
      const blob=await image.getType(image.types.includes('image/png')?'image/png':'image/jpeg')
      const png=nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer())).toPNG()
      if(!png.length)throw Error('无法读取剪贴板截图')
      const key='clipboard:'+randomUUID(),sender=e.sender
      clipImages.set(sender,{key,png})
      setTimeout(()=>{if(clipImages.get(sender)?.key===key)clipImages.delete(sender)},60000).unref()
      return {files,image:true,imageId:key,text:''}
    }
    return {files,image:false,text:files.length?'':await clipboard.readText()}
  })
  ipcMain.handle('attachment:cancel',(e,key:string)=>{guard(e);jobs.get(key)?.abort()})
  ipcMain.handle('attachment:send',async(e,id:number,key:string,path:string)=>{
    guard(e)
    const target = await origin(id)
    if (!target) throw Error('窗格 '+String(id)+' 的远端会话尚未就绪，请等待连接完成再上传')
    if(jobs.has(key))throw Error('附件上传请求已存在')
    const root=(target.attachmentRoot===undefined?target.root:target.attachmentRoot) || '/opt/claude-code/workspace/claude'
    const mount='/opt/claude-code/workspace'
    if(!root.startsWith(mount+'/') && root!==mount) throw Error('项目不在 Claude 的工作区挂载内')
    let png:Buffer|undefined
    if(path.startsWith('clipboard:')){
      const item=clipImages.get(e.sender)
      if(!item || item.key!==path)throw Error('截图已过期，请重新粘贴')
      png=item.png;clipImages.delete(e.sender)
    }else if (!path) {
      const items=await clipboard.read()
      const item=items.find(i=>i.types.includes('image/png') || i.types.includes('image/jpeg'))
      if(!item)throw Error('剪贴板中没有图片')
      const blob=await item.getType(item.types.includes('image/png')?'image/png':'image/jpeg')
      const image=nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()))
      if(image.isEmpty())throw Error('无法读取剪贴板图片')
      png=image.toPNG()
    }
    const source = png ? undefined : await stat(path)
    if (source && !source.isFile()) throw Error('请选择普通文件')
    const size = png?.length ?? source!.size
    const name = png ? '截图-'+Date.now()+'.png' : basename(path)
    const controller=new AbortController()
    jobs.set(key,controller)
    if(!e.sender.isDestroyed())e.sender.send('workbench:progress',key,{completedBytes:0,totalBytes:size})
    try {
      const result = await sendWorkspaceFile(target,{root,name,size},png?Readable.from([png]):createReadStream(path),controller.signal,
        total=>{if(!e.sender.isDestroyed())e.sender.send('workbench:progress',key,{completedBytes:total,totalBytes:size})})
      return '/workspace'+root.slice(mount.length)+'/.tmp/'+result
    } finally {controller.abort();jobs.delete(key)}
  })
  ipcMain.handle('attachment:remove',async(e,id:number,remotePath:string)=>{
    guard(e)
    const target = await origin(id)
    if (!target || typeof remotePath !== 'string') return false
    const idx = remotePath.lastIndexOf('/.tmp/')
    if (idx < 0) return false
    const name = remotePath.slice(idx + '/.tmp/'.length)
    if (!name || /[\/\\\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') return false
    const root = (target.attachmentRoot===undefined?target.root:target.attachmentRoot) || '/opt/claude-code/workspace/claude'
    const mount = '/opt/claude-code/workspace'
    if (!root.startsWith(mount+'/') && root !== mount) return false
    const spec = Buffer.from(JSON.stringify({op:'delete',root,name})).toString('base64')
    try {
      await new Promise<void>((resolve,reject)=>{
        const child = spawn(sshExecutable,[...(target.options || []),...sshArgs(target.host,false),
          'python3 -I -B -c '+quote(helper)+' '+quote(spec)],{windowsHide:true})
        child.once('error',reject)
        child.once('close',code=>code===0?resolve():reject(Error('删除远端附件失败')))
      })
      return true
    } catch { return false }
  })
}
