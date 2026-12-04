import {promisify} from 'node:util'
import {expect,it,vi} from 'vitest'
import type {AdvisorRequest,AdvisorView} from '../src/shared/advisor'

const mock=vi.hoisted(()=>({handle:vi.fn(),exec:vi.fn()}))
vi.mock('electron',()=>({ipcMain:{handle:mock.handle}}))
vi.mock('node:child_process',()=>({execFile:mock.exec}))
vi.mock('../src/main/config',()=>({loadConfig:()=>({})}))
import {registerAdvisor} from '../src/main/advisor'

it('同一主机重复请求复用同一次读取，设置冲突和失败均不会自动重试',async()=>{
  let finish!:(view:AdvisorView)=>void,fail!:()=>void
  const native=vi.fn(()=>{
    const result=new Promise((resolve,reject)=>{
      finish=view=>resolve({stdout:JSON.stringify(view)})
      fail=()=>reject(Error('连接中断'))
    })
    return Object.assign(result,{child:{}})
  })
  Object.defineProperty(mock.exec,promisify.custom,{value:native,configurable:true})
  registerAdvisor(()=>{})
  const handler=mock.handle.mock.calls[0][1]
  const call=(op:AdvisorRequest)=>handler({},op)
  const options={op:'options',host:'advisor.invalid'} as const
  const read1=call(options),read2=call(options)
  const rejected=await call({op:'save',host:options.host,revision:'a'.repeat(64),model:'sonnet'})
  expect(rejected.reason).toContain('正在处理')
  expect(native).toHaveBeenCalledTimes(1)
  finish({supported:true,choices:['opus'],reason:''})
  expect(await read1).toEqual(await read2)
  const failing=call(options)
  fail()
  expect((await failing).supported).toBe(false)
  expect(native).toHaveBeenCalledTimes(2)
  const snapshot=call({op:'read',host:options.host})
  finish({snapshot:true,supported:false,reason:'',model:'opus'})
  expect((await snapshot).model).toBe('opus')
  expect(native).toHaveBeenCalledTimes(3)
})
