import {afterEach,expect,it,vi} from 'vitest'
import {forgetRemoteQuotaRoute,readRemoteQuota,recordRemoteQuota} from '../src/main/remoteQuota'
import {localQuotaText,quotaMaxAge,remoteQuotaDeadline,selectRemoteQuotaWindow,type RemoteQuotaReading} from '../src/shared/remoteQuota'
import {quotaSample} from '../src/shared/sessionControls'
import type {RemoteBinding,RemoteStatus} from '../src/shared/remoteWorkspace'

const now=Date.UTC(2026,10,30,12)
const client=(token:string,sid:string,host='fixture')=>{
  const status:RemoteStatus={phase:'connected',clientToken:token}
  const target:RemoteBinding={host,session:sid,claudeSessionId:sid}
  return {target,status}
}
const limits=(five:number|null,week:number|null,reset=now/1000+3600)=>({
  five_hour:five==null?undefined:{used_pct:five,resets_at:reset},
  seven_day:week==null?undefined:{used_pct:week,resets_at:reset+3600},
})

afterEach(()=>{
  for(const id of [1,2,3])forgetRemoteQuotaRoute(id)
  vi.useRealTimers()
})

it('两个视图共享已核验快照，分开保留每个窗口的采样时间',()=>{
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const attached=client('连接甲','甲')
  const status=vi.fn(),ball=vi.fn()
  expect(readRemoteQuota(4,attached,'连接甲',1,status)).toMatchObject({status:'pending',fiveHour:null,sevenDay:null})
  readRemoteQuota(4,attached,'连接甲',2,ball)
  recordRemoteQuota(4,attached,'连接甲',quotaSample(now/1000,limits(0,12)),'中继')
  vi.advanceTimersByTime(1000)
  recordRemoteQuota(4,attached,'连接甲',quotaSample(now/1000+1,limits(null,77)),'会话缓存')
  const value=readRemoteQuota(4,attached,'连接甲',1,status)
  expect(ball).toHaveBeenLastCalledWith(value)
  expect(status).toHaveBeenLastCalledWith(value)
  expect(selectRemoteQuotaWindow(value,'fiveHour',now+1000)).toMatchObject({used:0,sampledAt:now,source:'中继'})
  expect(selectRemoteQuotaWindow(value,'sevenDay',now+1000)).toMatchObject({used:77,sampledAt:now+1000,source:'会话缓存'})
  recordRemoteQuota(4,attached,'连接甲',quotaSample(now/1000+2),'中继')
  recordRemoteQuota(4,attached,'连接甲',quotaSample(now/1000-1,limits(91,92)),'中继')
  expect(readRemoteQuota(4,attached,'连接甲',1,status)).toEqual(value)
  expect(status).toHaveBeenCalledTimes(2)
})

it('同一主机的会话和重连隔离，已有读回可作废上一代进程的窗口',()=>{
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const a=client('连接甲','甲'),b=client('连接乙','乙'),c=client('连接甲','甲','不同主机')
  recordRemoteQuota(4,a,'连接甲',quotaSample(now/1000,limits(44,55)),'中继')
  expect(readRemoteQuota(5,b,'连接乙',2,vi.fn())).toMatchObject({fiveHour:null,sevenDay:null})
  expect(readRemoteQuota(4,c,'连接甲',3,vi.fn())).toMatchObject({fiveHour:null,sevenDay:null})
  a.status.clientToken='重连'
  recordRemoteQuota(4,a,'连接甲',quotaSample(now/1000,limits(66,77)),'中继')
  expect(readRemoteQuota(4,a,'重连',1,vi.fn())).toMatchObject({fiveHour:null,sevenDay:null})
  vi.advanceTimersByTime(3000)
  recordRemoteQuota(4,a,'重连',quotaSample(now/1000+3,limits(null,23)),'中继')
  recordRemoteQuota(4,a,'重连',quotaSample(now/1000,limits(99,null)),'会话缓存',now+2000)
  expect(readRemoteQuota(4,a,'重连',1,vi.fn())).toMatchObject({fiveHour:null,sevenDay:{remainingPercent:77}})
})

it('样本到龄后仍等待各自重置，跨重置只改变本地显示',()=>{
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const attached=client('时钟','甲')
  const reset=now+quotaMaxAge+20000
  recordRemoteQuota(4,attached,'时钟',quotaSample(now/1000,limits(0,20,reset/1000)),'中继')
  const value=readRemoteQuota(4,attached,'时钟',1,vi.fn())
  expect(remoteQuotaDeadline(value,now)).toBe(now+quotaMaxAge)
  vi.advanceTimersByTime(quotaMaxAge)
  expect(selectRemoteQuotaWindow(value,'fiveHour',Date.now())?.state).toBe('historical')
  expect(remoteQuotaDeadline(value,Date.now())).toBe(reset)
  vi.advanceTimersByTime(20000)
  expect(selectRemoteQuotaWindow(value,'fiveHour',Date.now())?.state).toBe('expired')
  expect(selectRemoteQuotaWindow(value,'sevenDay',Date.now())?.state).toBe('historical')
  expect(remoteQuotaDeadline(value,Date.now())).toBe(reset+3600000)
})

it('旧官方快照即便还在时间窗口内也不能显示',()=>{
  const legacy={status:'fresh',host:'fixture',sampledAt:now,reason:null,sevenDay:null,
    fiveHour:{remainingPercent:43,sampledAt:now,resetsAt:now/1000+600}} as unknown as RemoteQuotaReading
  expect(selectRemoteQuotaWindow(legacy,'fiveHour',now)).toBeUndefined()
  expect(remoteQuotaDeadline(legacy,now)).toBe(Infinity)
})

it('本机额度按窗口失效，保持另一个窗口的真实零值',()=>{
  const start=100000
  const windows=[{group:'Gemini',period:'5 小时',remaining:29.9,resetsAt:105},
    {group:'Gemini',period:'本周',remaining:0,resetsAt:200}]
  expect(localQuotaText(windows,start,104999)).toBe('Gemini · 5 小时 29.9% / 本周 0%')
  expect(localQuotaText(windows,start,105000)).toBe('Gemini · 5 小时 已过期 / 本周 0%')
})

it('终端状态行在无中继时兜底显示，中继到达后优先升级且不被同值终端行降级',()=>{
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const attached=client('连接丙','丙')
  const notify=vi.fn()
  readRemoteQuota(8,attached,'连接丙',1,notify)

  // 无中继时接收终端状态行 5h 24%
  recordRemoteQuota(8,attached,'连接丙',{sampledAt:now,fiveHour:{usedPct:24,resetsAt:null}},'终端状态行')
  let value=readRemoteQuota(8,attached,'连接丙',1,notify)
  expect(selectRemoteQuotaWindow(value,'fiveHour',now)).toMatchObject({state:'current',used:24,source:'终端状态行'})

  // 中继带精确重置时间到达，即使服务器时钟慢 5 秒也升级覆盖终端状态行
  recordRemoteQuota(8,attached,'连接丙',quotaSample((now-5000)/1000,limits(24.5,31)),'中继')
  value=readRemoteQuota(8,attached,'连接丙',1,notify)
  expect(selectRemoteQuotaWindow(value,'fiveHour',now)).toMatchObject({state:'current',used:24.5,source:'中继'})
  expect(value.fiveHour?.resetsAt).toBe(now/1000+3600)

  // 随后终端重绘同一取整值 25%，不得降级覆盖中继及其重置时间
  vi.advanceTimersByTime(20000)
  recordRemoteQuota(8,attached,'连接丙',{sampledAt:now+20000,fiveHour:{usedPct:25,resetsAt:null}},'终端状态行')
  value=readRemoteQuota(8,attached,'连接丙',1,notify)
  expect(value.fiveHour).toMatchObject({source:'中继',remainingPercent:75.5,resetsAt:now/1000+3600})
})
