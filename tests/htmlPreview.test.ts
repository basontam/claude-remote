import {afterEach, describe, expect, it, vi} from 'vitest'
import {EventEmitter} from 'node:events'
import {mkdtemp, mkdir, realpath, rm, symlink, writeFile, truncate} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const fake = vi.hoisted(() => ({partitions:new Map<string, any>(), picked:vi.fn(), granted:vi.fn()}))
vi.mock('electron', () => ({
  protocol:{registerSchemesAsPrivileged:vi.fn()}, BrowserWindow:{fromWebContents:() => ({})}, dialog:{showOpenDialog:fake.picked},
  session:{fromPartition:(name:string) => {
    if (!fake.partitions.has(name)) {
      const ses = Object.assign(new EventEmitter(), {protocol:{handle:vi.fn(),unhandle:vi.fn()},webRequest:{onBeforeRequest:vi.fn()},setDevicePermissionHandler:vi.fn(),setPermissionCheckHandler:vi.fn(),setPermissionRequestHandler:vi.fn(),clearStorageData:async()=>{}})
      fake.partitions.set(name, ses)
    }
    return fake.partitions.get(name)
  }},
}))
vi.mock('../src/main/filesystem', () => ({grantedPreviewPath:fake.granted}))
import {attachBrowserGuests, createHtmlPreview, previewResource, releaseHtmlPreview} from '../src/main/htmlPreview'
import {openLocalHtml, readLocalPreviewFile} from '../src/main/htmlPreviewLocal'

const host = () => Object.assign(new EventEmitter(), {isDestroyed:()=>false,send:vi.fn()})
const call = (ticket: {partition:string}, url:string, method='GET'): Promise<Response> => fake.partitions.get(ticket.partition).protocol.handle.mock.calls[0][1](new Request(url,{method}))
const at = (base:string, path:string) => new URL(path, base).href

describe('isolated HTML preview capabilities', () => {
  const owners:ReturnType<typeof host>[] = []
  const makeOwner = () => { const owner=host(); owners.push(owner); attachBrowserGuests(owner as any); return owner }
  afterEach(() => { for (const owner of owners.splice(0)) owner.emit('destroyed'); fake.partitions.clear(); vi.clearAllMocks() })

  it('resolves nested assets with encoded names, never other scopes, pages or non-static files', async () => {
    const owner = makeOwner(), read = vi.fn(async () => Buffer.from('<p>ok</p>'))
    const ticket = createHtmlPreview(owner as any, {entry:'图 表.HTML', read})
    expect(ticket.partition.startsWith('persist:')).toBe(false)
    expect((await call(ticket,ticket.url)).headers.get('content-security-policy')).toContain("default-src 'none'")
    for (const path of ['a/styles.css','img/a%20b.png','fonts/a.WOFF2']) expect((await call(ticket,at(ticket.url,path))).ok).toBe(true)
    for (const path of ['other.html','../secrets.txt','a.js','%2Ftmp%2Fa.png','a%5Cb.svg','a%00b.jpg']) expect((await call(ticket,at(ticket.url,path))).status).toBe(403)
    expect(previewResource(`ttmux-preview://other/${ticket.id}.css`,ticket.id,'demo.HTML')).toBeUndefined()
    expect((await call(ticket,ticket.url,'POST')).status).toBe(403)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('validates before and after every read, cancels pending reads, respects ownership and per-page budget', async () => {
    const owner = makeOwner(), other = makeOwner(), lifetime = new AbortController()
    const read = vi.fn(async () => Buffer.alloc(8 * 1024 * 1024)), validate=vi.fn(async()=>{})
    const ticket=createHtmlPreview(owner as any,{entry:'a.htm', read, validate,lifetime:lifetime.signal})
    const ses=fake.partitions.get(ticket.partition)
    for(let i=0;i<4;++i) expect((await call(ticket,ticket.url)).status).toBe(200)
    expect((await call(ticket,ticket.url)).status).toBe(413)
    expect(validate).toHaveBeenCalledTimes(8)
    releaseHtmlPreview(other as any,ticket.id)
    expect(ses.protocol.unhandle).not.toHaveBeenCalled()
    lifetime.abort()
    expect((await call(ticket,ticket.url)).status).toBe(410)
    releaseHtmlPreview(owner as any,ticket.id)
    expect(ses.protocol.unhandle).toHaveBeenCalledOnce()
  })

  it('drops bytes acquired across an identity change and permanently revokes the lease', async () => {
    const owner=makeOwner(), validate=vi.fn<()=>Promise<void>>().mockResolvedValueOnce().mockRejectedValueOnce(Error('connection changed'))
    const read=vi.fn(async()=>Buffer.from('old connection'))
    const ticket=createHtmlPreview(owner as any,{entry:'a.html',validate,read})
    expect((await call(ticket,ticket.url)).status).toBe(410)
    expect((await call(ticket,ticket.url)).status).toBe(410)
    expect(read).toHaveBeenCalledOnce()
  })

  it('denies an HTML guest attached to another host; only ordinary web guests can open scoped tabs', () => {
    const owner=makeOwner(), other=makeOwner(), ticket=createHtmlPreview(owner as any,{entry:'index.htm',read:async()=>Buffer.alloc(0)})
    const event={preventDefault:vi.fn()}, prefs:Record<string,unknown>={preload:'x'}, params={src:ticket.url,partition:ticket.partition}
    other.emit('will-attach-webview',event,prefs,params)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    owner.emit('will-attach-webview',event,prefs,params)
    expect(prefs).toMatchObject({javascript:false,sandbox:true,nodeIntegration:false,webviewTag:false,contextIsolation:true,webSecurity:true,devTools:false})
    expect(prefs.preload).toBeUndefined()
    const ses=fake.partitions.get(ticket.partition), before=ses.webRequest.onBeforeRequest.mock.calls[0][0]
    for (const [url,type,cancel] of [[ticket.url,'mainFrame',false],[at(ticket.url,'test.css'),'stylesheet',false],[at(ticket.url,'test.css'),'mainFrame',true],[ticket.url,'subFrame',true],['https://example.invalid/img.png','image',true]]) {
      const reply=vi.fn(); before({url,method:'GET',resourceType:type},reply); expect(reply).toHaveBeenCalledWith({cancel})
    }
    const guest=Object.assign(new EventEmitter(),{session:ses,hostWebContents:owner,id:32,setWindowOpenHandler:vi.fn(),isDestroyed:()=>false})
    owner.emit('did-attach-webview',{},guest)
    expect(guest.setWindowOpenHandler.mock.calls[0][0]({url:'https://example.invalid/'})).toEqual({action:'deny'}); expect(owner.send).not.toHaveBeenCalled()
    guest.session=fake.partitions.get('persist:ttmux-browser')
    owner.emit('did-attach-webview',{},guest)
    guest.setWindowOpenHandler.mock.calls[1][0]({url:'file:///test'})
    expect(owner.send).not.toHaveBeenCalled()
    guest.setWindowOpenHandler.mock.calls[1][0]({url:'https://example.invalid/'})
    expect(owner.send).toHaveBeenCalledWith('browser:open-tab',{guestId:32,url:'https://example.invalid/'})
    expect(other.send).not.toHaveBeenCalled()
  })

  it('loads only authorized static relatives, supports single-file consent, refuses links and large files', async () => {
    const dir=await realpath(await mkdtemp(join(tmpdir(),'preview-test-'))), owner=makeOwner(), entry=join(dir,'index.html')
    try {
      await mkdir(join(dir,'img')); await writeFile(entry,'<p>ok</p>'); await writeFile(join(dir,'img','x.png'),'x')
      fake.granted.mockReturnValue(undefined);fake.picked.mockResolvedValue({canceled:false,filePaths:[entry]})
      const single=await openLocalHtml(owner as any,entry)
      expect(await (await call(single,single.url)).text()).toBe('<p>ok</p>');expect((await call(single,at(single.url,'img/x.png'))).status).toBe(404)
      fake.granted.mockReturnValue(entry)
      const all=await openLocalHtml(owner as any,entry)
      expect(await (await call(all,at(all.url,'img/x.png'))).text()).toBe('x')
      await symlink(join(dir,'img'),join(dir,'alias'),process.platform==='win32'?'junction':'dir')
      expect((await call(all,at(all.url,'alias/x.png'))).status).toBe(404)
      let fileLinkCreated = false
      try {
        await symlink(join(dir,'img','x.png'),join(dir,'alias.png'))
        fileLinkCreated = true
      } catch (err: any) {
        if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err
      }
      if (fileLinkCreated) expect((await call(all,at(all.url,'alias.png'))).status).toBe(404)
      if (process.platform === 'win32') {
        // Windows 大小写不敏感路径仍可正常预览，且拒绝保留设备名与 NTFS ADS
        expect(await (await call(all,at(all.url,'IMG/X.PNG'))).text()).toBe('x')
        const lowerDrive = entry[0].toLowerCase() + entry.slice(1)
        fake.granted.mockReturnValue(undefined); fake.picked.mockResolvedValue({canceled:false,filePaths:[entry]})
        const lowerApproved = await openLocalHtml(owner as any,lowerDrive)
        expect(await (await call(lowerApproved,lowerApproved.url)).text()).toBe('<p>ok</p>')
        await expect(readLocalPreviewFile(join(dir,'CON.css'),new AbortController().signal)).rejects.toThrow()
        await expect(readLocalPreviewFile(join(dir,'x.png:stream'),new AbortController().signal)).rejects.toThrow()
        await expect(readLocalPreviewFile('\\\\server\\share\\index.html',new AbortController().signal)).rejects.toThrow()
      }
      await truncate(entry,8*1024*1024+1);await expect(readLocalPreviewFile(entry,new AbortController().signal)).rejects.toThrow()
      fake.granted.mockReturnValue(undefined); fake.picked.mockResolvedValue({canceled:true,filePaths:[]})
      await expect(openLocalHtml(owner as any,entry)).rejects.toThrow('未授权')
    } finally {await rm(dir,{recursive:true,force:true})}
  })
})
