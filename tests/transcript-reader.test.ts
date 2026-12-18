import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {afterEach,expect,it,vi} from 'vitest'
import {closeTranscriptReaders,readHistoryPage,readLivePage,onTranscriptChanged,warmLiveReader} from '../src/main/transcriptReader'
import type {RemoteAttach} from '../src/main/remoteAttach'

const launch=vi.hoisted(()=>vi.fn())
vi.mock('node:child_process',()=>({spawn:launch}))
vi.mock('../src/main/remoteAttach',()=>({quote:(s:string)=>s,sshArgs:()=>[],sshExecutable:'ssh'}))

function processFixture(){
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn(),
  })
  const requests:string[]=[]
  child.stdin.on('data',chunk=>requests.push(String(chunk)))
  launch.mockReturnValueOnce(child)
  return {child,requests,reply:(value:object)=>child.stdout.write(JSON.stringify(value)+'\n')}
}

afterEach(()=>{vi.useRealTimers();launch.mockReset()})

it('在同一连接上按需读页，远端读页错误后继续复用，闲置时关闭',async()=>{
  vi.useFakeTimers()
  const client={lifetime:new AbortController()} as RemoteAttach
  const f=processFixture()
  const first=readLivePage(client,'fixture','connection',{offset:0})
  expect(f.requests).toHaveLength(2)
  expect(Buffer.from(f.requests[0].trim(),'base64').toString()).toContain('def serve():')
  f.reply({offset:20,events:[]})
  await expect(first).resolves.toEqual({stdout:'{"offset":20,"events":[]}'})
  await vi.advanceTimersByTimeAsync(10000)
  expect(f.requests).toHaveLength(2)
  const next=readLivePage(client,'fixture','connection',{offset:20})
  expect(f.requests[2]).toBe('{"offset":20}\n')
  f.reply({error:'尚无会话记录'})
  await expect(next).rejects.toThrow('尚无会话记录')
  const last=readLivePage(client,'fixture','connection',{offset:20})
  f.reply({offset:21})
  await expect(last).resolves.toMatchObject({stdout:'{"offset":21}'})
  expect(launch).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(60000)
  expect(f.child.kill).toHaveBeenCalledOnce()
})

it('连接更换时拒绝旧连接的在途读取，新连接继续使用原游标',async()=>{
  vi.useFakeTimers()
  const client={lifetime:new AbortController()} as RemoteAttach
  const old=processFixture(),fresh=processFixture()
  const oldRead=readLivePage(client,'fixture','old',{offset:40})
  const next=readLivePage(client,'fixture','new',{offset:40})
  await expect(oldRead).rejects.toThrow('会话记录连接已关闭')
  expect(old.child.kill).toHaveBeenCalledOnce()
  expect(fresh.requests[1]).toBe('{"offset":40}\n')
  fresh.reply({offset:41})
  await expect(next).resolves.toMatchObject({stdout:'{"offset":41}'})
  await vi.advanceTimersByTimeAsync(60000)
})

it('追加通知独立于读取响应，旧连接关闭后不再通知', async()=>{
  vi.useFakeTimers()
  const client={lifetime:new AbortController()} as RemoteAttach
  const changed=vi.fn()
  onTranscriptChanged(changed)
  const f=processFixture()
  const page=readLivePage(client,'fixture','connection',{watch:true})
  f.reply({transcriptChanged:true})
  f.reply({offset:20})
  await expect(page).resolves.toEqual({stdout:'{"offset":20}'})
  expect(changed).toHaveBeenCalledWith(client)
  await vi.advanceTimersByTimeAsync(60000)
  f.reply({transcriptChanged:true})
  expect(changed).toHaveBeenCalledTimes(1)
})

it('预热不发送会话数据，前台监听跨越空闲期，断开时释放所有读取器',async()=>{
  vi.useFakeTimers()
  const status={phase:'connecting',clientToken:'token'}
  const client={lifetime:new AbortController(),status,preferred:true,target:{host:'fixture',claudeSessionId:'session'}} as RemoteAttach
  const main=processFixture(),child=processFixture()
  warmLiveReader(client)
  expect(main.requests).toHaveLength(1)
  status.phase='connected'
  const page=readLivePage(client,'fixture','key',{offset:0})
  main.reply({offset:1})
  await page
  await vi.advanceTimersByTimeAsync(125000)
  expect(main.child.kill).not.toHaveBeenCalled()
  for(const offset of [0,1]){
    const next=readHistoryPage(client,'fixture','key:child',{childId:'child',offset})
    child.reply({offset:offset+1})
    await next
  }
  expect(launch).toHaveBeenCalledTimes(2)
  expect(child.requests).toHaveLength(3)
  closeTranscriptReaders(client)
  expect(main.child.kill).toHaveBeenCalledOnce()
  expect(child.child.kill).toHaveBeenCalledOnce()
})
