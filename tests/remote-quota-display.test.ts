import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {afterEach,describe,expect,it,vi} from 'vitest'
import StatusQuotas from '../src/renderer/components/StatusQuotas'
import {remoteQuotaDisplay,remoteQuotaHint} from '../src/renderer/utils/remoteQuotaDisplay'
import {quotaMaxAge,remoteQuotaDeadline,selectRemoteQuotaWindow,type RemoteQuotaReading} from '../src/shared/remoteQuota'

const {useQuotaView}=vi.hoisted(()=>({useQuotaView:vi.fn()}))
vi.mock('../src/renderer/floatingBall/useRemoteQuota',()=>({useQuotaView}))

const now=Date.UTC(2026,10,30,12)
const future=(now+3600000)/1000
const sample=(sampledAt:number,resetsAt:number|null=future):RemoteQuotaReading=>({
  status:'fresh',host:'fixture',reason:null,
  fiveHour:{remainingPercent:100,sampledAt,resetsAt,source:'中继'},
  sevenDay:{remainingPercent:88,sampledAt,resetsAt,source:'会话缓存'},
})

describe('会话底栏和悬浮球共用的远端额度显示',()=>{
  it('新鲜的 0% 和 12% 都作为实时已用值',()=>{
    const reading=sample(now-1000)
    expect(remoteQuotaDisplay(reading,'fiveHour',now)).toMatchObject({used:0,text:'0%'})
    expect(remoteQuotaDisplay(reading,'sevenDay',now)).toMatchObject({used:12,text:'12%'})
    expect(remoteQuotaDisplay(reading,'sevenDay',now,true,'remaining')).toMatchObject({remaining:88,text:'88%'})
  })

  it('跨容器的服务器快照永远标为上次，重置之后也保留历史读数',()=>{
    const reading:RemoteQuotaReading={...sample(now-1000),sevenDay:null,
      fiveHour:{remainingPercent:9,resetsAt:now/1000+60,sampledAt:now-1000,source:'服务器快照',historicalOnly:true}}
    expect(selectRemoteQuotaWindow(reading,'fiveHour',now)?.state).toBe('historical')
    expect(remoteQuotaDeadline(reading,now)).toBe(Infinity)
    const afterReset=now+120000
    expect(selectRemoteQuotaWindow(reading,'fiveHour',afterReset)?.state).toBe('historical')
    const used=remoteQuotaDisplay(reading,'fiveHour',afterReset)
    expect(used.used).toBeUndefined()
    expect(used.text).toBe('上次 91%')
    expect(used.details).toMatch(/服务器快照.*采样.*上次核实的读数/)
    expect(remoteQuotaDisplay(reading,'fiveHour',afterReset,true,'remaining')).toMatchObject({text:'上次 9%'})
  })

  it('超过 30 分钟但可确认仍在同一窗口时，显示上次和采样时间',()=>{
    const reading=sample(now-quotaMaxAge)
    expect(remoteQuotaDisplay(reading,'fiveHour',now)).toMatchObject({text:'上次 0%'})
    const week=remoteQuotaDisplay(reading,'sevenDay',now)
    expect(week.used).toBeUndefined()
    expect(week.text).toBe('上次 12%')
    expect(week.details).toContain('采样 '+new Date(now-quotaMaxAge).toLocaleString('zh-CN',{hour12:false}))
  })

  it('窗口已重置、无法证实旧值属于当前窗口或没有样本时等待回传',()=>{
    const missing={text:'等待回传',details:remoteQuotaHint}
    expect(remoteQuotaDisplay(sample(now-1000,now/1000),'sevenDay',now)).toEqual(missing)
    expect(remoteQuotaDisplay(sample(now-quotaMaxAge,null),'sevenDay',now)).toEqual(missing)
    expect(remoteQuotaDisplay(undefined,'sevenDay',now)).toEqual(missing)
    const partial=sample(now-1000)
    partial.sevenDay=null
    expect(remoteQuotaDisplay(partial,'sevenDay',now)).toEqual(missing)
    expect(remoteQuotaDisplay(partial,'fiveHour',now)).toMatchObject({used:0})
  })

  it('两个窗口独立使用自己的时间和来源，断开不显示旧额度',()=>{
    const reading=sample(now-1000)
    reading.sevenDay!.sampledAt=now-quotaMaxAge-1000
    expect(remoteQuotaDisplay(reading,'fiveHour',now)).toMatchObject({used:0,text:'0%',details:expect.stringContaining('中继')})
    expect(remoteQuotaDisplay(reading,'sevenDay',now)).toMatchObject({text:'上次 12%',details:expect.stringContaining('会话缓存')})
    expect(remoteQuotaDisplay(reading,'fiveHour',now,false).text).toBe('未连接')
    expect(remoteQuotaDisplay({...reading,status:'unavailable'},'sevenDay',now).text).toBe('未连接')
  })
})

describe('会话底栏的额度仪表',()=>{
  afterEach(()=>vi.unstubAllGlobals())

  it('只给实时值渲染仪表，历史值和无样本不渲染实时无障碍读数',()=>{
    vi.stubGlobal('window',{})
    const render=()=>renderToStaticMarkup(createElement(StatusQuotas,{host:'fixture',pty:1,connection:'token',connected:true}))
    useQuotaView.mockReturnValue({reading:sample(now-1000),now})
    expect(render()).toContain('aria-valuenow="0"')
    expect(render()).toContain('aria-valuenow="12"')

    const reading=sample(now-quotaMaxAge)
    reading.fiveHour!.resetsAt=now/1000
    useQuotaView.mockReturnValue({reading,now})
    const html=render()
    expect(html).toContain('上次 12%')
    expect(html).toContain('等待回传')
    expect(html).toContain('服务器快照')
    expect(html).not.toContain('role="meter"')
  })

  it('主机已选但没有 Claude 终端时仍启用读取和刷新按钮',()=>{
    vi.stubGlobal('window',{})
    const render=(host:string,pty:number|null)=>renderToStaticMarkup(createElement(StatusQuotas,{host,pty,connected:true,showReload:true}))
    useQuotaView.mockReturnValue({reading:undefined,now})
    expect(render('fixture',null)).not.toContain('disabled')
    expect(useQuotaView.mock.lastCall?.slice(1,4)).toEqual(['fixture',null,true])
    expect(render('fixture',12)).toContain('disabled')
    expect(render(' ',null)).toContain('disabled')
  })
})
