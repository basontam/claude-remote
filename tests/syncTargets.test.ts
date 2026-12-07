import {afterEach,expect,it,vi} from 'vitest'
import {ActiveSyncTargets,BackgroundPairScheduler} from '../src/main/syncTargets'

afterEach(()=>vi.useRealTimers())
const pair=(host:string,id:string)=>({host,local:`/local/${id}`,remote:`/remote/${id}`})

it('同一主机不同目录可并行，任一端点重复时等待，取消后可立即重试',()=>{
  const busy=new ActiveSyncTargets()
  const finish=busy.take('one','D:/a','/project/a')
  expect(finish).toBeTypeOf('function')
  const other=busy.take('one','D:/b','/project/b')
  expect(other).toBeTypeOf('function')
  expect(busy.take('two','d:/A/','/different')).toBeUndefined()
  expect(busy.take('one','D:/c','/project/./a/')).toBeUndefined()
  finish!()
  const retry=busy.take('one','D:/a','/project/a')
  expect(retry).toBeTypeOf('function')
  retry!();other!()
  expect(busy.active).toBe(false)
})

it('同主机串行、全局两个槽，快主机的下一轮不用等待慢主机',async()=>{
  vi.useFakeTimers()
  const jobs=[pair('one','1'),pair('ONE','2'),pair('two','3'),pair('three','4')]
  const seen:string[]=[]
  const finish=new Map<string,()=>void>()
  const scheduler=new BackgroundPairScheduler(p=>new Promise(resolve=>{
    seen.push(p.local)
    finish.set(p.local,resolve)
  }))
  scheduler.update(jobs)
  expect(seen).toEqual(['/local/1','/local/3'])
  await vi.advanceTimersByTimeAsync(20_000)
  expect(seen).toHaveLength(2)
  finish.get('/local/3')!()
  await vi.advanceTimersByTimeAsync(1)
  expect(seen.at(-1)).toBe('/local/4')
  finish.get('/local/4')!()
  await vi.advanceTimersByTimeAsync(14_999)
  expect(seen).toEqual(['/local/1','/local/3','/local/4','/local/3'])
  finish.get('/local/1')!()
  await vi.advanceTimersByTimeAsync(1)
  expect(seen.at(-1)).toBe('/local/2')
  scheduler.stop()
  for(const resolve of finish.values())resolve()
})

it('刷新时丢弃已移除的排队目录并加入新目录，退出后不再派发',async()=>{
  vi.useFakeTimers()
  const a=pair('a','1'),b=pair('b','2'),removed=pair('c','3'),added=pair('d','4')
  const seen:string[]=[]
  const releases:(()=>void)[]=[]
  const scheduler=new BackgroundPairScheduler(p=>new Promise(resolve=>{seen.push(p.host);releases.push(resolve)}))
  scheduler.update([a,b,removed])
  scheduler.update([a,b,added])
  expect(seen).toEqual(['a','b'])
  releases[0]()
  await vi.advanceTimersByTimeAsync(1)
  expect(seen).toEqual(['a','b','d'])
  scheduler.stop()
  for(const resolve of releases)resolve()
  scheduler.update([removed])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(seen).toEqual(['a','b','d'])
})
