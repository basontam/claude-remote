import {it,expect} from 'vitest'
import {composerContext,composerEffort,composerEffortDisplay,composerModel,composerModelTitle,controlUsage,currentQuota,latestPermissionMode,latestSessionContext,modelOptionIndex,modelTitle,quotaSample} from '../src/shared/sessionControls'
import {parseRelayPayload} from '../src/main/usageRelay'

it('配置只参与显示，并由有效的会话实测覆盖',()=>{
  const model='claude-opus-4-6'
  const view={phase:'idle' as const,exclusive:true,generation:'1:23',model,modelSince:5000,
    effortConfig:{level:'xhigh',source:'user' as const,model}}
  const effort=composerEffort(view,model,undefined,undefined,10000)
  expect(effort).toBeUndefined()
  expect(composerEffortDisplay(effort,view,model)).toEqual({label:'极高',title:'远端配置（用户设置），待会话确认'})
  const measured=composerEffort(view,model,controlUsage(model,'low',8),undefined,10000)
  expect(composerEffortDisplay(measured,view,model)).toEqual({label:'低',title:'当前会话实测'})
  expect(composerEffortDisplay(undefined,view,'claude-sonnet-4-6').label).toBe('待确认')
  expect(composerEffortDisplay(undefined,{...view,effortConfig:{level:'auto',source:'default',model}},model).label).toBe('默认')
})

it('首次只读加载已验证会话的强度，并使用状态采样时间',()=>{
  const model='claude-opus-4-6'
  const usage=controlUsage(model,'high',9,undefined,6)
  const view={phase:'idle' as const,exclusive:true,generation:'1:23',model,modelSince:5000,usage}
  expect(composerEffort(view,model,undefined,undefined,10000)).toBe('high')
  expect(composerEffort({...view,generation:undefined},model,usage,undefined,10000)).toBeUndefined()
  expect(composerEffort({...view,generation:'2:45',modelSince:7000},model,usage,undefined,10000)).toBeUndefined()
  expect(composerEffort(view,'claude-sonnet-4-6',usage,undefined,10000)).toBeUndefined()
  expect(composerEffort(view,model,usage,undefined,10000,7000)).toBeUndefined()
})

it('较新的本模型状态取代原生底栏，省略强度时清除旧值',()=>{
  const model='claude-opus-4-6'
  const view={phase:'idle' as const,exclusive:true,generation:'1:23',model,modelSince:5000,effort:'medium',effortSampledAt:7000}
  const relay=controlUsage(model,'xhigh',8)
  expect(composerEffort(view,model,relay,undefined,10000)).toBe('xhigh')
  expect(composerEffort(view,model,relay,{model,effort:'low',at:9000},10000)).toBe('low')
  expect(composerEffort(view,model,controlUsage(model,undefined,9),undefined,10000)).toBeUndefined()
})

it('原生菜单或回执读数优先于旧采样和空字段，由较新的有效强度覆盖',()=>{
  const model='claude-opus-4-6'
  const view={phase:'idle' as const,exclusive:true,generation:'1:23',model,modelSince:5000,
    effort:'xhigh',effortSampledAt:8000}
  const selected={effort:'medium',at:8000}
  expect(composerEffort(view,model,controlUsage(model,undefined,9),undefined,10000,0,selected)).toBe('medium')
  expect(composerEffort(view,model,controlUsage(model,'low',9),undefined,10000,0,selected)).toBe('low')
  expect(composerEffort(view,model,undefined,{model,effort:'high',at:9000},10000,0,selected)).toBe('high')
  expect(composerEffort({...view,modelSince:9000},model,undefined,undefined,10000,0,selected)).toBeUndefined()
  expect(composerEffort({...view,modelSince:undefined},model,undefined,undefined,10000,0,selected)).toBe('medium')
})

it('只展示已观察到的权限模式，空屏与过期回传不能遮掉较新的回执',()=>{
  const previous={mode:'bypassPermissions',at:7000},receipt={mode:'plan',at:8000}
  expect(latestPermissionMode(9000,undefined,previous)).toBe(previous)
  expect(latestPermissionMode(9000,receipt,previous,{mode:'manual',at:90000})).toBe(receipt)
  expect(latestPermissionMode(9000,{mode:'unknown',at:9000})).toBeUndefined()
  expect(parseRelayPayload('{"v":1,"kind":"status","sid":"s","mode":"__proto__"}')?.mode).toBeUndefined()
})

it('只有底栏缩短可识别的 Claude 名称，保留供应商型号变体及其他模型原名',()=>{
  for(const [id,label] of [
    ['Claude Sonnet 5.5','Sonnet 5.5'],['claude-sonnet-5-5','Sonnet 5.5'],
    ['anthropic/claude-sonnet-4.6','Sonnet 4.6'],['global.anthropic.claude-opus-4-6[1m]','Opus 4.6[1m]'],
    ['us.anthropic.claude-3-5-sonnet-20241022-v2:0','Sonnet 3.5-20241022-v2:0'],
    ['publishers/anthropic/models/claude-haiku-4-5@20251001','Haiku 4.5@20251001'],
    ['Example Claude Sonnet','Example Claude Sonnet'],['Claude Enterprise','Claude Enterprise'],
    ['custom/claude-sonnet-5-5','custom/claude-sonnet-5-5'],['claude-sonnet-5-5-tenant','claude-sonnet-5-5-tenant']
  ])expect(composerModelTitle(id)).toBe(label)
  expect(modelTitle('claude-sonnet-5-5')).toBe('Claude Sonnet 5.5')
})

it('接回后仅勾选唯一匹配的真实型号，多个别名指向同一型号时保留未知',()=>{
  const labels=['Default','Opus','Sonnet'],types=['Opus 5.5','Opus 5.5','Sonnet 5.5']
  expect(modelOptionIndex(labels,types,'claude-sonnet-5-5')).toBe(2)
  expect(modelOptionIndex(labels,types,'claude-opus-5-5')).toBe(-1)
  expect(modelOptionIndex(labels,types,'Default')).toBe(0)
})

it('型号只从已核验的窗格或本进程回传读取，切换前的用量不能覆盖回执',()=>{
  const usage=controlUsage('old',undefined,10)
  const view={phase:'idle' as const,exclusive:true,modelSince:11000,usage}
  expect(composerModel(view,usage,13000)).toBeUndefined()
  expect(composerModel(undefined,usage,13000)).toBeUndefined()
  expect(composerModel({...view,model:'new'},usage,13000)).toBe('new')
  expect(composerModel(view,{...usage,sampledAt:12000,model:'live'},13000)).toBe('live')
  expect(composerModel(view,controlUsage('old',undefined,12,undefined,10),13000)).toBeUndefined()
  expect(composerModel(view,{...usage,sampledAt:12000},72000)).toBeUndefined()
})

it('压缩后采用当前窗格的零值，旧缓存和迟到的同会话帧不能填满圆环',()=>{
  const full={...controlUsage('',undefined,10),percent:100,tokens:200000,capacity:200000}
  const view={phase:'idle' as const,exclusive:true,modelSince:1000,nativeContext:{source:'screen' as const,percent:0,sampledAt:20000},usage:full}
  for(const relay of [full,{...full,sampledAt:null},{...full,sampledAt:999999}])
    expect(composerContext(view,relay,21000)).toEqual({percent:0,tokens:null,capacity:null,sampledAt:20000,screen:true})
  expect(composerContext(view,{...full,percent:3,sampledAt:20500},21000)?.percent).toBe(3)
  expect(composerContext({...view,nativeContext:undefined,modelSince:15000},full,21000)).toBeUndefined()
  expect(composerContext(undefined,full,21000)).toBeUndefined()
})

it('转发给订阅者的读数按连接和进程隔离，更新的空读数可以清除旧值',()=>{
  const target={id:3,sid:'会话',token:'连接',identity:'窗格'}
  const view={phase:'idle' as const,exclusive:true,generation:'1:23',nativeContext:{source:'screen' as const,percent:0,sampledAt:2000}}
  const previous=latestSessionContext(target,'主机',view)!
  const stale={...view,nativeContext:{source:'status' as const,percent:100,sampledAt:1000}}
  expect(latestSessionContext(target,'主机',stale,previous)).toBe(previous)
  for(const changed of [{id:4},{sid:'另一个会话'},{identity:'另一个窗格'},{token:'新连接'}])
    expect(latestSessionContext({...target,...changed},'主机',{...view,nativeContext:undefined},previous)).toBeUndefined()
  expect(latestSessionContext(target,'主机',{...view,generation:'1:24',nativeContext:undefined},previous)).toBeUndefined()
  expect(latestSessionContext(target,'主机',{...view,nativeContext:{source:'status',percent:null,sampledAt:3000}},previous)?.percent).toBeNull()
})

it('5 小时与周额度独立显示已用比例，并在各自的重置点失效',()=>{
  const now=10000
  for(const [used,tone] of [[0,'normal'],[70,'normal'],[70.1,'warning'],[90,'warning'],[90.1,'danger'],[100,'danger']] as const) {
    const sample=quotaSample(10,{five_hour:{used_pct:used,resets_at:20},seven_day:{used_pct:0,resets_at:30}})
    expect(currentQuota(sample,'fiveHour',now)).toEqual({used,tone})
    expect(currentQuota(sample,'fiveHour',20000)).toBeUndefined()
    expect(currentQuota(sample,'sevenDay',20000)?.used).toBe(0)
  }
  expect(currentQuota( quotaSample(10,{seven_day:{used_pct:17,resets_at:null}}),'fiveHour',now)).toBeUndefined()
  expect(currentQuota( quotaSample(10,{seven_day:{used_pct:17,resets_at:null}}),'sevenDay',1810000)).toBeUndefined()
  expect(quotaSample(undefined)).toBeUndefined()
})
it('完整的零值保留，缺项不可推算成已用 token 数',()=>{
  const ctx={used_pct:34,size:200000,input:0,cache_read:0,cache_create:0}
  expect(controlUsage('m','high',12,ctx)).toEqual({model:'m',effort:'high',percent:34,capacity:200000,tokens:0,sampledAt:12000})
  expect(controlUsage('m',undefined,undefined,{...ctx,cache_read:null})).toMatchObject({tokens:null,sampledAt:null})
  expect(controlUsage(undefined,'未支持',0)).toMatchObject({effort:'',percent:null,capacity:null,tokens:null})
})
it('增量兼容字段和输入栏的同次采样可以独立读取',()=>{
  const frame=parseRelayPayload(JSON.stringify({v:1,sid:'s',kind:'stop',ctx:{input:5},status_ctx:{input:2},sample_ts:10}))
  expect(frame?.ctx?.input).toBe(5)
  expect(frame?.status_ctx?.input).toBe(2)
  expect(frame?.status_ctx?.cache_read).toBeNull()
})
