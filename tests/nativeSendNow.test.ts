import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {catalogKey,SessionCatalog} from '../src/main/sessionCatalog'
import {inflateSync} from 'node:zlib'
import {expect,it,vi} from 'vitest'
import {getSessionCatalog,setupSessionControlsIPC,submitNativeSendNow} from '../src/main/sessionControls'
import type {RemoteAttach} from '../src/main/remoteAttach'
import type {ControlTarget} from '../src/shared/sessionControls'

const fixture=vi.hoisted(()=>{
  const handle=vi.fn(), exec=vi.fn()
  return {handle,exec,stdin:vi.fn(),userData:'.'}
})
vi.mock('electron',()=>({app:{getPath:()=>fixture.userData},ipcMain:{handle:fixture.handle}}))
vi.mock('../src/main/config',()=>({loadConfig:()=>({})}))
vi.mock('node:child_process',()=>({execFile:Object.assign(()=>{}, {[Symbol.for('nodejs.util.promisify.custom')]:fixture.exec})}))

function response(data:unknown, lost=false){
  const result=lost?Promise.reject(Error('断线')):Promise.resolve({stdout:JSON.stringify(data)})
  return Object.assign(result,{child:{stdin:{on:vi.fn(),end:fixture.stdin}}})
}

it('同一连接的独占能力回执只领取一次，单条正文只进入标准输入',async()=>{
  fixture.handle.mockClear()
  fixture.exec.mockReset()
  fixture.stdin.mockClear()
  const target:ControlTarget={id:1,sid:'01234567-89ab-4cde-8fab-0123456789ab',identity:'3:$1:5',token:'ab'.repeat(16)}
  const client={
    status:{phase:'connected',identity:target.identity,clientToken:target.token},
    target:{host:'fixture',claudeSessionId:target.sid},
    connectedSession:'fixture',
    lifetime:new AbortController(),
    runNativeMessage:vi.fn((_target,submit)=>submit()),
  } as unknown as RemoteAttach
  setupSessionControlsIPC(id=>id===target.id?client:undefined,()=>{})
  const read=fixture.handle.mock.calls[0][1]
  const view={phase:'busy',nativeInput:'busy',queuedOnScreen:true,sendNow:true,generation:'7:123'}
  fixture.exec.mockImplementationOnce(()=>response({view,exclusive:false}))
  expect((await read({},target,{op:'read'})).view.sendNow).toBe(false)
  await expect(submitNativeSendNow(client,target,'待发')).resolves.toBe('unavailable')
  fixture.exec.mockImplementationOnce(()=>response({view,exclusive:true}))
  expect((await read({},target,{op:'read'})).view.sendNow).toBe(true)
  const reason=vi.fn()
  await expect(submitNativeSendNow(client,target,'',reason)).resolves.toBe('unavailable')
  expect(reason).toHaveBeenLastCalledWith('没有可立即送出的正文。')
  await expect(submitNativeSendNow(client,target,'/model',reason)).resolves.toBe('unavailable')
  expect(reason).toHaveBeenLastCalledWith('斜杠命令或 Shell 输入请使用普通排队。')
  await expect(submitNativeSendNow(client,{...target,token:'cd'.repeat(16)},'待发')).resolves.toBe('unavailable')

  const text='本地唯一一条\n第二行'
  fixture.exec.mockImplementationOnce(()=>response({submission:'written'}))
  await expect(submitNativeSendNow(client,target,text)).resolves.toBe('written')
  const sent=fixture.exec.mock.calls.at(-1)!
  expect(sent[1].at(-1)).toMatch(/ -$/)
  expect(sent[1].join(' ')).not.toContain(text)
  const frame=fixture.stdin.mock.calls.at(-1)![0] as string
  const split=frame.indexOf('\n')
  expect(sent[1].join(' ').length).toBeLessThan(1024)
  expect(inflateSync(Buffer.from(frame.slice(0,split),'base64')).toString()).toContain('def read_request')
  expect(JSON.parse(frame.slice(split+1))).toMatchObject({op:'send-now',generation:'7:123',text})
  await expect(submitNativeSendNow(client,target,text)).resolves.toBe('unavailable')

  fixture.exec.mockImplementationOnce(()=>response({view,exclusive:true}))
  await read({},target,{op:'read'})
  fixture.exec.mockImplementationOnce(()=>response({submission:'written'}))
  await expect(submitNativeSendNow(client,target,'先入列',undefined,true)).resolves.toBe('written')
  expect(JSON.parse(fixture.stdin.mock.calls.at(-1)![0].split('\n')[1])).toMatchObject({op:'send-now',queueOnly:true,text:'先入列'})
  fixture.exec.mockImplementationOnce(()=>response({view,exclusive:true}))
  await read({},target,{op:'read'})
  const longText='超长正文'.repeat(5000)
  fixture.exec.mockImplementationOnce(()=>response({submission:'written'}))
  await expect(submitNativeSendNow(client,target,longText)).resolves.toBe('written')
  expect(JSON.parse(fixture.stdin.mock.calls.at(-1)![0].split('\n')[1]).text).toBe(longText)

  fixture.exec.mockImplementationOnce(()=>response({view,exclusive:true}))
  await read({},target,{op:'read'})
  const count=fixture.exec.mock.calls.length
  await expect(submitNativeSendNow(client,target,longText.repeat(3),reason)).resolves.toBe('unavailable')
  expect(fixture.exec).toHaveBeenCalledTimes(count)
  expect(reason).toHaveBeenLastCalledWith('消息超过立即送出的传输上限，请使用普通排队。')

  for(const [stage,expected] of [['echo','echo'],['含有正文的远端错误','transport']]){
    fixture.exec.mockImplementationOnce(()=>response({view,exclusive:true}))
    await read({},target,{op:'read'})
    fixture.exec.mockImplementationOnce(()=>response({submission:'uncertain',stage}))
    await expect(submitNativeSendNow(client,target,text,reason)).resolves.toBe('uncertain')
    expect(reason).toHaveBeenLastCalledWith(expect.any(String),expected)
  }

  fixture.exec.mockImplementationOnce(()=>response({view,exclusive:true}))
  await read({},target,{op:'read'})
  fixture.exec.mockImplementationOnce(()=>response(null,true))
  await expect(submitNativeSendNow(client,target,text)).resolves.toBe('uncertain')
  await expect(submitNativeSendNow(client,target,text)).resolves.toBe('unavailable')
})


it('同一用户数据目录复用同一个目录 Promise，不同目录分别加载',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'ttmux-catalog-singleton-'))
  try {
    fixture.userData=join(directory,'profile-a')
    const first=getSessionCatalog()
    expect(getSessionCatalog()).toBe(first)
    fixture.userData=join(directory,'profile-b')
    const second=getSessionCatalog()
    expect(second).not.toBe(first)
    expect(await first).not.toBe(await second)
    fixture.userData=join(directory,'profile-a')
    expect(getSessionCatalog()).toBe(first)
    await Promise.all([(await first).get(undefined),(await second).get(undefined)])
  } finally {
    fixture.userData='.'
    await rm(directory,{recursive:true,force:true})
  }
})

it('首次只读使用已保存的目录，冷目录经原生菜单取得，无 scope 仍可按 revision 切换',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'ttmux-control-catalog-'))
  fixture.userData=directory
  const saves=vi.spyOn(SessionCatalog.prototype,'save')
  fixture.handle.mockClear()
  fixture.exec.mockReset()
  try {
    const scope='a'.repeat(64), model='claude-opus-5-5'
    const target:ControlTarget={id:2,sid:'01234567-89ab-4cde-8fab-0123456789ab',identity:'3:$2:5',token:'ab'.repeat(16)}
    const client={
      target:{host:'fixture',claudeSessionId:target.sid},connectedSession:'fixture',lifetime:new AbortController(),
      status:{phase:'connected',identity:target.identity,clientToken:target.token},
    } as unknown as RemoteAttach
    const saved=new SessionCatalog(join(directory,'session-options-v1.json'))
    await saved.save(catalogKey('fixture',scope,'model'),['Default','Sonnet'],['Opus 5.5','Sonnet 5.5'])
    setupSessionControlsIPC(()=>client,()=>{})
    const invoke=fixture.handle.mock.calls[0][1]
    const read=(catalogScope?:string)=>({view:{phase:'idle',model,catalogScope},exclusive:true})
    fixture.exec.mockImplementationOnce(()=>response(read(scope)))
    expect(await invoke({},target,{op:'read'})).toMatchObject({
      catalogs:{model:['Default','Sonnet']},modelTypes:['Opus 5.5','Sonnet 5.5'],
      catalogExpires:{model:expect.any(Number)},
    })
    expect(await invoke({},target,{op:'catalog',field:'model'})).toMatchObject({
      scope,model,choices:['Default','Sonnet'],catalogExpires:{model:expect.any(Number)},
    })
    expect((await invoke({},target,{op:'catalog',field:'effort'})).choices).toBeUndefined()
    expect(fixture.exec).toHaveBeenCalledTimes(1)

    const effortMenu={choices:['low','high'],selected:1,revision:'强度菜单'}
    fixture.exec.mockImplementationOnce(()=>response({menu:effortMenu,scope,model}))
    expect(await invoke({},target,{op:'open',field:'effort'})).toMatchObject({menu:effortMenu})
    expect(await invoke({},target,{op:'catalog',field:'effort'})).toMatchObject({choices:['low','high'],scope,model})
    fixture.exec.mockImplementationOnce(()=>response({}))
    await invoke({},target,{op:'cancel',field:'effort',revision:effortMenu.revision})
    fixture.exec.mockImplementationOnce(()=>response(read(scope)))
    expect(await invoke({},target,{op:'read'})).toMatchObject({catalogs:{effort:['low','high']}})
    await vi.waitFor(async()=>{
      const restored=new SessionCatalog(join(directory,'session-options-v1.json'))
      expect(await restored.get(catalogKey('fixture',scope,'effort',model))).toMatchObject({choices:['low','high']})
    })

    fixture.exec.mockImplementationOnce(()=>response(read('b'.repeat(64))))
    expect((await invoke({},target,{op:'read'})).catalogs.model).toBeUndefined()
    fixture.exec.mockImplementationOnce(()=>response(read()))
    expect((await invoke({},target,{op:'read'})).catalogs).toBeUndefined()
    const menu={choices:['Default','Sonnet'],selected:1,revision:'当前菜单'}
    fixture.exec.mockImplementationOnce(()=>response({menu,model}))
    expect(await invoke({},target,{op:'open',field:'model'})).toMatchObject({menu})
    expect((await invoke({},target,{op:'catalog',field:'model'})).choices).toBeUndefined()
    fixture.exec.mockImplementationOnce(()=>response({receipt:'Default (Opus 5.5)',model}))
    expect(await invoke({},target,{op:'apply',field:'model',index:0,revision:menu.revision}))
      .toMatchObject({receipt:'Default (Opus 5.5)',model})
  } finally {
    await Promise.all(saves.mock.results.map(result=>result.value))
    saves.mockRestore()
    fixture.userData='.'
    await rm(directory,{recursive:true,force:true})
  }
})
