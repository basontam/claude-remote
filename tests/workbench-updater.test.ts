import {test,expect,vi} from 'vitest'
import {createReadStream,existsSync,mkdtempSync,readFileSync,readdirSync,statSync,writeFileSync,rmSync} from 'fs'
import {join} from 'path'
import {tmpdir} from 'os'
import {createHash} from 'crypto'
import {createServer} from 'http'
import {once,EventEmitter} from 'events'
import type {AddressInfo} from 'net'

const h=vi.hoisted(()=>({handlers:new Map<string,Function>(),directory:'',version:'0.8.5',spawn:vi.fn(),quit:vi.fn(),prepareMacUpdate:vi.fn()}))
vi.mock('electron',()=>({app:{getVersion:()=>h.version,getPath:()=>h.directory,quit:h.quit},ipcMain:{handle:(k:string,fn:Function)=>h.handlers.set(k,fn)}}))
vi.mock('child_process',()=>({spawn:h.spawn}))
vi.mock('../src/main/log',()=>({mlog:()=>{}}))
vi.mock('../src/main/macUpdateInstall',()=>({prepareMacUpdate:h.prepareMacUpdate}))
import {macTerminalsIdle,parseLatestYml,setupAutoUpdater,stopAutoUpdater} from '../src/main/updater'

test('Mac 仅把已确认仍在等待输入的原始 PTY Shell 视为空闲',()=>{
  const shells = new Map([[100,'/bin/zsh'],[200,'/bin/bash']])
  const idle = '100   50 Ss+  /bin/zsh\n 200 50 S+ -bash\n'
  expect(macTerminalsIdle(idle,shells)).toBe(true)
  expect(macTerminalsIdle(idle+' 300 100 S+ sleep',shells)).toBe(false)
  expect(macTerminalsIdle(idle.replace('/bin/zsh','/usr/bin/vim'),shells)).toBe(false)
  expect(macTerminalsIdle(idle.replace('Ss+','R+'),shells)).toBe(false)
  expect(macTerminalsIdle(idle.replace('Ss+','Ss'),shells)).toBe(false)
  expect(macTerminalsIdle(idle.split('\n')[0],shells)).toBe(false)
  expect(macTerminalsIdle('',shells)).toBe(false)
})

test('Mac 流式下载超过清单大小时取消剩余响应并清除未完成文件',async()=>{
  const dir=h.directory=mkdtempSync(join(tmpdir(),'mac-update-size-'))
  const version='2.1.0',file=`Claude-Remote-${version}-macOS-arm64.dmg`
  let pulls=0
  const cancel=vi.fn()
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url.endsWith('latest-mac.json'))return Response.json({version,arch:'arm64',file,sha256:'1'.repeat(64),size:4})
    if(url.includes('/releases/tags/'))return Response.json({body:''})
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller){
        if(++pulls===20)controller.close()
        else controller.enqueue(new Uint8Array(3))
      },
      cancel,
    }))
  }))
  try{
    setupAutoUpdater(()=>null,async()=>true,{arch:'arm64',quit:vi.fn()})
    await h.handlers.get('updater:check')!()
    expect((await h.handlers.get('updater:download')!()).error).toContain('大小')
    expect(cancel).toHaveBeenCalledOnce()
    expect(pulls).toBeLessThan(20)
    expect(readdirSync(join(dir,'update-cache'))).toEqual([])
  }finally{stopAutoUpdater();vi.unstubAllGlobals();rmSync(dir,{recursive:true,force:true})}
})

test('Mac 从已发布的对应架构 DMG 探测更新，用户同意后才下载，繁忙或保存失败时保留旧程序',async()=>{
  const dir=h.directory=mkdtempSync(join(tmpdir(),'mac-update-feed-'))
  const sample=Buffer.from('mac dmg fixture'),version='2.1.0',file=`Claude-Remote-${version}-macOS-arm64.dmg`
  const sha256=createHash('sha256').update(sample).digest('hex')
  const url='https://github.com/basontam/claude-remote/releases/download/v'+version+'/'+file
  const asset={name:file,browser_download_url:url,digest:'sha256:'+sha256,size:sample.length,state:'uploaded'}
  const latest={tag_name:'v2.2.0',assets:[{name:'Claude-Remote-2.2.0-x64-setup.exe'}]}
  const release={tag_name:'v'+version,assets:[asset],body:'Mac fixes'}
  const fetch=vi.fn(async (input:string)=>{
    if(input.endsWith('latest-mac.json'))return new Response(null,{status:404})
    if(input.endsWith('/releases/latest'))return Response.json(latest)
    if(input.includes('/releases?'))return Response.json([{...release,prerelease:true},latest,release])
    if(input===url)return new Response(sample)
    throw Error('Unexpected URL')
  })
  vi.stubGlobal('fetch',fetch)
  const launch=vi.fn(async()=>{}),dispose=vi.fn(async()=>{}),quit=vi.fn()
  h.prepareMacUpdate.mockReset().mockResolvedValue({launch,dispose})
  const canInstall=vi.fn(async()=>true)
  const sent:Array<[string,any]>=[]
  const win={isDestroyed:()=>false,webContents:{send:(name:string,p:any)=>sent.push([name,p])}} as any
  const onProgressIcon=vi.fn()
  setupAutoUpdater(()=>win,canInstall,{arch:'arm64',quit,onProgressIcon})
  const invoke=(k:string,...args:unknown[])=>h.handlers.get('updater:'+k)!(undefined,...args)
  try{
    expect(await invoke('check')).toEqual({status:'available',version})
    expect(fetch.mock.calls.some(([u])=>u===url)).toBe(false)
    expect(await invoke('download')).toEqual({success:true})
    expect(sent).toContainEqual(['updater:progress',{percent:100}])
    const cache=join(dir,'update-cache'),dmgPath=join(cache,readdirSync(cache)[0])
    expect(dmgPath.endsWith('.dmg')).toBe(true)
    expect(readFileSync(dmgPath)).toEqual(sample)
    canInstall.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await invoke('install')).toBe('busy')
    expect(dispose).toHaveBeenCalledOnce()
    expect(onProgressIcon.mock.calls.flat()).toEqual([0,100,'complete'])
    canInstall.mockResolvedValueOnce(true).mockRejectedValueOnce(Error('会话保存失败'))
    await expect(invoke('install',true)).rejects.toThrow('会话保存失败')
    expect(launch).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
    expect(await invoke('install')).toBe('installing')
    expect(h.prepareMacUpdate).toHaveBeenLastCalledWith({dmgPath,version})
    expect(launch).toHaveBeenCalledOnce()
    expect(quit).toHaveBeenCalledOnce()
    stopAutoUpdater()
    expect(readdirSync(cache)).toEqual([])
  }finally{stopAutoUpdater();vi.unstubAllGlobals();rmSync(dir,{recursive:true,force:true})}
})

test('Mac 静态清单优先使用官方文件，错误架构或越界文件名回退；损坏 DMG 不交给安装助手',async()=>{
  const dir=h.directory=mkdtempSync(join(tmpdir(),'mac-update-manifest-'))
  const valid={version:'1.0.9',arch:'arm64',file:'Claude-Remote-1.0.9-macOS-arm64.dmg',size:4,sha256:'c'.repeat(64)}
  let manifest={...valid}
  const fetch=vi.fn(async (url:string)=>{
    if(url.endsWith('latest-mac.json'))return Response.json(manifest)
    if(url.includes('/releases/tags/'))return Response.json({body:'Mac'})
    if(url.endsWith('.dmg'))return new Response('abcd')
    return new Response('',{status:403,headers:{'x-ratelimit-remaining':'0','retry-after':'10'}})
  })
  vi.stubGlobal('fetch',fetch)
  const quit=vi.fn()
  h.prepareMacUpdate.mockClear()
  setupAutoUpdater(()=>null,async()=>true,{arch:'arm64',quit})
  const invoke=(k:string)=>h.handlers.get('updater:'+k)!()
  try{
    expect(await invoke('check')).toEqual({status:'available',version:valid.version})
    expect((await invoke('download')).error).toContain('SHA256')
    expect(readdirSync(join(dir,'update-cache'))).toEqual([])
    expect(h.prepareMacUpdate).not.toHaveBeenCalled()
    manifest={...valid,arch:'x64',file:'../outside.dmg'}
    expect((await invoke('check')).message).toContain('限流')
    expect(fetch.mock.calls.some(([url])=>url.includes('outside.dmg'))).toBe(false)
  }finally{stopAutoUpdater();vi.unstubAllGlobals();rmSync(dir,{recursive:true,force:true})}
})

test('parseLatestYml 严格校验版本号、官方文件名与 64 字节 base64 SHA-512',()=>{
  const validSha512=createHash('sha512').update('installer-bytes').digest('base64')
  const yml=[
    '\uFEFFversion: 1.0.12',
    'files:',
    '  - url: Claude-Remote-1.0.12-x64-setup.exe',
    `    sha512: ${validSha512}`,
    '    size: 223625240',
    'path: Claude-Remote-1.0.12-x64-setup.exe',
    `sha512: ${validSha512}`,
    "releaseDate: '2026-12-03T03:02:11.373Z'",
  ].join('\r\n')
  expect(parseLatestYml(yml)).toEqual({
    version:'1.0.12',
    path:'Claude-Remote-1.0.12-x64-setup.exe',
    sha512:validSha512,
    releaseDate:'2026-12-03T03:02:11.373Z',
  })
  // 拒绝越权路径、未知文件名、非法 sha512 以及 files 与顶层摘要不一致
  expect(parseLatestYml(yml.replace(/Claude-Remote-1\.0\.12-x64-setup\.exe/g,'../evil.exe'))).toBeNull()
  expect(parseLatestYml(yml.replace(/1\.0\.12/g,'1.0.12-beta.1'))).toBeNull()
  expect(parseLatestYml(yml.replaceAll(validSha512,'not-a-valid-sha512'))).toBeNull()
  const otherSha512=createHash('sha512').update('different-bytes').digest('base64')
  expect(parseLatestYml(yml.replace(`    sha512: ${validSha512}`,`    sha512: ${otherSha512}`))).toBeNull()
})

test('优先走 latest.yml 静态通道与 SHA-512 校验，GitHub API 限流时仍可无缝探测与下载',async()=>{
  const dir=h.directory=mkdtempSync(join(tmpdir(),'claude-remote-yml-'))
  const sample=Buffer.from('v1.0.12-real-installer-payload')
  const sha512=createHash('sha512').update(sample).digest('base64')
  const ymlUrl='https://github.com/basontam/claude-remote/releases/latest/download/latest.yml'
  const assetUrl='https://github.com/basontam/claude-remote/releases/download/v1.0.12/Claude-Remote-1.0.12-x64-setup.exe'
  const makeYml=(ver:string,hash:string)=>[
    `version: ${ver}`,
    'files:',
    `  - url: Claude-Remote-${ver}-x64-setup.exe`,
    `    sha512: ${hash}`,
    `path: Claude-Remote-${ver}-x64-setup.exe`,
    `sha512: ${hash}`,
    "releaseDate: '2026-12-03T03:30:00.000Z'",
  ].join('\n')
  let servedYml=makeYml('1.0.12',sha512)
  let servedBytes=sample
  const called:string[]=[]
  const fetch=vi.fn(async(input:string)=>{
    called.push(input)
    if(input===ymlUrl)return new Response(servedYml,{status:200})
    if(input===assetUrl)return new Response(servedBytes,{status:200})
    if(input.startsWith('https://api.github.com/')){
      return new Response(null,{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(Math.floor(Date.now()/1000)+3600)}})
    }
    return new Response(null,{status:404})
  })
  vi.stubGlobal('fetch',fetch)
  const invoke=(op:string)=>h.handlers.get('updater:'+op)!()
  try{
    h.version='1.0.11'
    setupAutoUpdater(()=>null,async()=>false)
    // 即使 api.github.com 彻底 403 限流，latest.yml 探测与 SHA-512 下载依然完整成功
    expect(await invoke('check')).toEqual({status:'available',version:'1.0.12'})
    expect(await invoke('download')).toEqual({success:true})
    expect(called).toContain(ymlUrl)
    expect(called).toContain(assetUrl)
    // 文件损坏时 SHA-512 校验必须拒绝并清理临时文件
    servedBytes=Buffer.from('corrupted-bytes')
    expect((await invoke('download')).success).toBe(false)
    // 已是最新版本时，绝不触发任何 api.github.com 请求
    called.length=0
    servedYml=makeYml('1.0.11',sha512)
    expect(await invoke('check')).toEqual({status:'up-to-date',version:'1.0.11',publishedVersion:'1.0.11'})
    expect(called).toEqual([ymlUrl])
  }finally{
    h.version='0.8.5';stopAutoUpdater();vi.unstubAllGlobals()
    rmSync(dir,{recursive:true,force:true})
  }
})

test('静态清单缺失时回退 GitHub API，优先下载 Claude Remote 安装包并兼容旧文件名',async()=>{
  const dir=h.directory=mkdtempSync(join(tmpdir(),'claude-remote-update-'))
  const version='1.2.3', tag='v'+version
  const url='https://github.com/basontam/claude-remote/releases/download/'+tag+'/'
  const sample='安装包校验样本'
  const digest='sha256:'+createHash('sha256').update(sample).digest('hex')
  const asset=(name:string)=>({name,browser_download_url:url+name,digest})
  const current=asset('Claude-Remote-'+version+'-x64-setup.exe')
  const legacy=asset('ttmux-'+version+'-x64-setup.exe')
  const portable=asset('Claude-Remote-'+version+'-portable.exe')
  let assets=[portable,legacy,current]
  const fetch=vi.fn(async (input:string)=>input.endsWith('/latest.yml')
    ?new Response(null,{status:404})
    :input.startsWith('https://api.github.com/')
      ?Response.json({tag_name:tag,assets})
      :new Response(sample))
  vi.stubGlobal('fetch',fetch)
  const invoke=(op:string)=>h.handlers.get('updater:'+op)!()
  try {
    setupAutoUpdater(()=>null,async()=>false)
    expect(await invoke('check')).toEqual({status:'available',version})
    expect(await invoke('download')).toEqual({success:true})
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(current.browser_download_url)
    expect(readdirSync(dir)[0]).toMatch(/^Claude-Remote-setup-/)
    assets=[portable,legacy]
    expect(await invoke('check')).toEqual({status:'available',version})
    expect(await invoke('download')).toEqual({success:true})
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(legacy.browser_download_url)
    assets=[portable,{...current,digest:''},legacy]
    expect((await invoke('check')).status).toBe('error')
    assets=[portable]
    expect((await invoke('check')).status).toBe('error')
  } finally {
    stopAutoUpdater();vi.unstubAllGlobals()
    rmSync(dir,{recursive:true,force:true})
  }
})

test.skipIf(!process.env.TTMUX_QA_RELEASE)('重放 GitHub 实际回执和对应安装包，验证前向更新与禁止降级',async()=>{
  const release=JSON.parse(readFileSync(process.env.TTMUX_QA_RELEASE!,'utf8').replace(/^\uFEFF/,''))
  const version=release.tag_name.replace(/^v/,'')
  const asset=release.assets.find((a:{name:string})=>a.name==='ttmux-'+version+'-x64-setup.exe')
  const file=process.env.TTMUX_QA_INSTALLER!
  expect(statSync(file).size).toBe(asset.size)
  const dir=h.directory=mkdtempSync(join(tmpdir(),'ttmux-release-'))
  const server=createServer((req,res)=>{
    if(req.url==='/latest')res.end(JSON.stringify(release))
    else if(req.url==='/asset')createReadStream(file).pipe(res)
    else{res.writeHead(404);res.end()}
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const local='http://127.0.0.1:'+(server.address() as AddressInfo).port, fetch=globalThis.fetch
  const api='https://api.github.com/repos/basontam/claude-remote/releases/latest'
  const requests:string[]=[]
  vi.stubGlobal('fetch',(url:string,opts:RequestInit)=>{
    if(url.endsWith('/latest.yml'))return Promise.resolve(new Response(null,{status:404}))
    requests.push(url)
    return fetch(local+(url===api?'/latest':url===asset.browser_download_url?'/asset':'/unknown'),opts)
  })
  const invoke=(op:string)=>h.handlers.get('updater:'+op)!()
  try {
    h.version='0.0.0';setupAutoUpdater(()=>null,async()=>false);stopAutoUpdater()
    expect(await invoke('check')).toEqual({status:'available',version})
    expect(await invoke('download')).toEqual({success:true})
    expect(await invoke('install')).toBe('busy')
    expect(requests).toEqual([api,asset.browser_download_url])
    stopAutoUpdater()
    h.version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version
    setupAutoUpdater(()=>null,async()=>false)
    if(h.version.localeCompare(version,undefined,{numeric:true})>=0){
      expect(await invoke('check')).toEqual({status:'up-to-date',version:h.version,publishedVersion:version})
      expect((await invoke('download')).success).toBe(false)
    }
    console.log('GitHub 回执与文件回环重放',version,asset.size,asset.digest,'当前源码版本',h.version)
  } finally {
    h.version='0.8.5';stopAutoUpdater();vi.unstubAllGlobals()
    server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()))
    rmSync(dir,{force:true,recursive:true})
  }
},60000)

test('回退 GitHub API 时并发检查共享请求，限流在指定时间后恢复',async()=>{
  vi.useFakeTimers()
  const reset=Math.floor(Date.now()/1000)+30
  let apiCalls=0
  const fetch=vi.fn(async(input:string)=>{
    if(input.endsWith('/latest.yml'))return new Response(null,{status:404})
    apiCalls++
    if(apiCalls===1){
      return new Response(null,{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(reset)}})
    }
    return Response.json({tag_name:'v0.7.8',assets:[]})
  })
  vi.stubGlobal('fetch',fetch)
  try {
    setupAutoUpdater(()=>null,async()=>true)
    const check=()=>h.handlers.get('updater:check')!()
    const [a,b]=await Promise.all([check(),check()])
    expect(a.status).toBe('error')
    expect(a.message).toContain('限流')
    expect(b).toEqual(a)
    expect(await check()).toEqual(a)
    expect(apiCalls).toBe(1)
    vi.setSystemTime(reset*1000+1)
    expect(await check()).toEqual({status:'up-to-date',version:'0.8.5',publishedVersion:'0.7.8'})
    expect(apiCalls).toBe(2)
  } finally {
    stopAutoUpdater();vi.unstubAllGlobals();vi.useRealTimers()
  }
})

test('回环发布源的重定向、中断重试、校验和繁忙安装',async()=>{
  const dir=h.directory=mkdtempSync(join(tmpdir(),'ttmux-update-'))
  const asset='ttmux-0.8.6-x64-setup.exe',url='https://github.com/basontam/claude-remote/releases/download/v0.8.6/'+asset
  const installer=process.env.TTMUX_QA_INSTALLER
  const sample=Buffer.from('仅用于校验的样本')
  const sha=createHash('sha256')
  if(installer){for await(const chunk of createReadStream(installer))sha.update(chunk)}else sha.update(sample)
  const digest=sha.digest('hex')
  let mode='中断',busy=true,assetUrl=url,publishedDigest='sha256:'+digest
  const server=createServer((req,res)=>{
    if(req.url==='/latest'){
      res.end(JSON.stringify({tag_name:'v0.8.6',assets:[{name:asset,browser_download_url:assetUrl,digest:publishedDigest}]}))
    }else if(req.url==='/asset'){res.writeHead(302,{location:'/bytes'});res.end()}
    else if(mode==='中断'){
      res.writeHead(200,{'content-length':1024});res.write('部分数据');setTimeout(()=>res.destroy(),20)
    }else if(mode==='损坏')res.end('损坏')
    else if(installer){res.writeHead(200,{'content-length':statSync(installer).size});createReadStream(installer).pipe(res)}
    else res.end(sample)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port
  const realFetch=globalThis.fetch
  vi.stubGlobal('fetch',(input:string,init:RequestInit)=>input.endsWith('/latest.yml')
    ?Promise.resolve(new Response(null,{status:404}))
    :realFetch(base+(input===url?'/asset':'/latest'),init))
  const invoke=(k:string)=>h.handlers.get('updater:'+k)!()
  h.spawn.mockImplementation(()=>{const child=Object.assign(new EventEmitter(),{unref:()=>{}});queueMicrotask(()=>child.emit('spawn'));return child})
  try{
    setupAutoUpdater(()=>null,async()=>!busy)
    publishedDigest=''
    expect((await invoke('check')).status).toBe('error')
    publishedDigest='sha256:'+digest
    assetUrl=url.replace('v0.8.6/','v0.8.7/')
    expect((await invoke('check')).status).toBe('error')
    assetUrl=url
    expect((await invoke('check')).status).toBe('available')
    for(mode of ['中断','损坏']){
      expect((await invoke('download')).success).toBe(false)
      expect(readdirSync(dir)).toEqual([])
    }
    mode='完整'
    const [first,second]=await Promise.all([invoke('download'),invoke('download')])
    expect([first.success,second.success]).toEqual([true,false])
    expect(await invoke('install')).toBe('busy')
    busy=false
    const downloaded=join(dir,readdirSync(dir)[0])
    writeFileSync(downloaded,'校验后被替换')
    await expect(invoke('install')).rejects.toThrow('校验')
    expect(h.spawn).not.toHaveBeenCalled()
    expect((await invoke('download')).success).toBe(true)
    expect(existsSync(downloaded)).toBe(false)
    expect(await Promise.all([invoke('install'),invoke('install')])).toEqual(['installing','busy'])
    expect(h.spawn).toHaveBeenCalledTimes(1)
    expect(h.spawn.mock.calls[0][1]).toEqual(['/S','--updated','--force-run'])
    if(installer)console.log('真实安装包经回环 HTTP 下载并校验',statSync(installer).size,digest)
  }finally{
    stopAutoUpdater();vi.unstubAllGlobals()
    server.closeAllConnections()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    rmSync(dir,{recursive:true,force:true})
  }
},60000)

test('主进程维护更新状态快照、支持强制重启参数与 --updated 升级完成提示',async()=>{
  const dir=h.directory=mkdtempSync(join(tmpdir(),'claude-remote-state-'))
  const origArgv=[...process.argv]
  process.argv=[...origArgv,'--updated']
  const sent:Array<[string,any]>=[]
  const fakeWin={isDestroyed:()=>false,webContents:{send:(ch:string,p:any)=>sent.push([ch,p])},on:vi.fn(),removeListener:vi.fn()} as any
  const version='2.0.0', tag='v'+version
  const name='Claude-Remote-'+version+'-x64-setup.exe'
  const url='https://github.com/basontam/claude-remote/releases/download/'+tag+'/'+name
  const sample='v2-payload'
  const digest='sha256:'+createHash('sha256').update(sample).digest('hex')
  const fetch=vi.fn(async(input:string)=>input.endsWith('/latest.yml')
    ?new Response(null,{status:404})
    :input.startsWith('https://api.github.com/')
      ?Response.json({tag_name:tag,assets:[{name,browser_download_url:url,digest}],body:'新特性说明'})
      :new Response(sample))
  vi.stubGlobal('fetch',fetch)
  h.spawn.mockReset()
  h.spawn.mockImplementation(()=>{const child=Object.assign(new EventEmitter(),{unref:()=>{}});queueMicrotask(()=>child.emit('spawn'));return child})
  const canInstall=vi.fn(async(force?:boolean)=>Boolean(force))
  try{
    setupAutoUpdater(()=>fakeWin,canInstall)
    const invoke=(op:string,...args:any[])=>h.handlers.get('updater:'+op)!(undefined,...args)
    expect(await invoke('state')).toMatchObject({status:'idle',currentVersion:'0.8.5',justUpdated:true})
    await invoke('dismiss-updated')
    expect((await invoke('state')).justUpdated).toBe(false)
    expect(await invoke('check')).toEqual({status:'available',version})
    expect(await invoke('state')).toMatchObject({status:'available',version,releaseNotes:'新特性说明'})
    expect(await invoke('download')).toEqual({success:true})
    expect(await invoke('state')).toMatchObject({status:'downloaded',version,progress:100})
    expect(await invoke('install')).toBe('busy')
    expect(await invoke('install',true)).toBe('installing')
    expect(canInstall).toHaveBeenLastCalledWith(true)
    expect(h.spawn).toHaveBeenCalledTimes(1)
    expect(h.spawn.mock.calls[0][1]).toEqual(['/S','--updated','--force-run'])
    expect(sent.some(([ch,p])=>ch==='updater:state'&&p.status==='installing')).toBe(true)
  }finally{
    process.argv=origArgv
    stopAutoUpdater();vi.unstubAllGlobals()
    rmSync(dir,{recursive:true,force:true})
  }
})

test('Mac 自动检测失败后重试，成功通知窗口，手动检测不覆盖自动检查时间', async () => {
  const dir = h.directory = mkdtempSync(join(tmpdir(), 'mac-auto-check-'))
  vi.useFakeTimers()
  let offline = true
  const version = '2.1.0'
  const manifest = {version, arch:'arm64', file:'Claude-Remote-2.1.0-macOS-arm64.dmg', sha256:'1'.repeat(64), size:4}
  const fetcher = vi.fn(async (url:string) => {
    if (offline) throw new Error('offline')
    return url.endsWith('latest-mac.json') ? Response.json(manifest) : Response.json({body:''})
  })
  vi.stubGlobal('fetch', fetcher)
  const send = vi.fn()
  const win = Object.assign(new EventEmitter(), {isDestroyed:()=>false, webContents:{send}})
  const state = () => h.handlers.get('updater:state')!()
  try {
    setupAutoUpdater(()=>win as any, async()=>true, {arch:'arm64', quit:vi.fn()})
    expect(state().autoCheck).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5000)
    expect(state().autoCheck).toEqual({completedAt:Date.now(), failed:true})
    offline = false
    await vi.advanceTimersByTimeAsync(60000)
    const completedAt = Date.now()
    expect(state()).toMatchObject({autoCheck:{completedAt,failed:false},status:'available',version})
    expect(send.mock.calls.some(([channel])=>channel === 'updater:available')).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    await h.handlers.get('updater:check')!()
    expect(state().autoCheck.completedAt).toBe(completedAt)
    await vi.advanceTimersByTimeAsync(15*60000)
    win.emit('focus')
    await vi.advanceTimersByTimeAsync(0)
    expect(state().autoCheck.completedAt).toBe(Date.now())
    await vi.advanceTimersByTimeAsync(30*60000)
    expect(state().autoCheck.completedAt).toBeGreaterThan(completedAt+15*60000)
    expect(fetcher.mock.calls.some(([url])=>url.endsWith('.dmg'))).toBe(false)
  } finally {
    stopAutoUpdater()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    rmSync(dir,{recursive:true,force:true})
  }
})
