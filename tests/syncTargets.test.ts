import {expect,it} from 'vitest'
import {ActiveSyncTargets,runBackgroundPairs} from '../src/main/syncTargets'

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

it('后台轮询按主机排队，同主机的其他目录本轮也会检查',async()=>{
  const pairs=['one','ONE','two','three','one'].map((host,id)=>({host,id}))
  const active=new Set<string>(),seen:number[]=[]
  let peak=0
  await runBackgroundPairs(pairs,()=>false,async pair=>{
    const host=pair.host.toLowerCase()
    expect(active.has(host)).toBe(false)
    active.add(host)
    peak=Math.max(peak,active.size)
    seen.push(pair.id)
    await Promise.resolve()
    active.delete(host)
  })
  expect(peak).toBe(2)
  expect(seen.slice(0,2)).toEqual([0,2])
  expect(seen.slice().sort()).toEqual([0,1,2,3,4])
})

it('退出时等待正在执行的检查并停止发起后续检查',async()=>{
  let quitting=false,count=0
  const finish=Promise.resolve().then(()=>{quitting=true})
  await runBackgroundPairs([{host:'a'},{host:'a'},{host:'b'},{host:'b'}],()=>quitting,async()=>{
    count++
    await finish
  })
  expect(count).toBe(2)
})
