import {describe,expect,it} from 'vitest'
import {advanceHistory,applyTail,collectHistoryEvents,emptyTimeline,optimisticConversationMessages,pendingConversationMessage,prependHistory,restoreBookmark,terminalOptimisticPrompt} from '../src/renderer/components/ConversationTimeline'
import type {ConversationEvent,TranscriptPage} from '../src/shared/conversation'

const event=(id:string,kind:ConversationEvent['kind']='assistant'):ConversationEvent=>({id,kind,time:'',cwd:'',text:id})
const page=(events:ConversationEvent[],fields:Partial<TranscriptPage>={}):TranscriptPage=>
  ({identity:'session-file',offset:600,more:false,reset:false,events,...fields})

describe('会话时间线',()=>{
  it('先用最近页，追尾保留历史游标，前插保留正在推进的实时游标',()=>{
    const tail=applyTail(emptyTimeline(),page([event('recent')],{reset:true,before:400}))
    const live=applyTail(tail,page([event('live'),event('meta','agent')],{offset:720}))
    const older=prependHistory(live,400,page([event('earlier'),event('recent')],{offset:400,before:210}))!
    expect(older.records.map(e=>e.id)).toEqual(['earlier','recent','live','meta'])
    expect(older.offset).toBe(720)
    expect(older.before).toBe(210)
    expect(older.liveCount).toBe(1)
  })

  it('历史页去重，保留前页启动与最新已确认的子任务通知',()=>{
    const agent=(id:string,record:'spawn'|'notice',phase:'running'|'completed'):ConversationEvent=>
      ({...event(id,'agent'),agent:{key:'task',record,phase}})
    const notice=agent('notice','notice','completed')
    const tail=applyTail(emptyTimeline(),page([notice],{before:20,reset:true}))
    const spawn=agent('spawn','spawn','running')
    const older=prependHistory(tail,20,page([spawn,spawn,notice],{before:0}))!
    expect(older.records).toEqual([spawn,notice])
    expect(older.records[1]).toBe(notice)
    expect(older.before).toBe(0)
    expect(older.liveCount).toBe(0)
  })

  it('元数据和空页也可推进，拒绝不减小或属于其他会话的历史游标',()=>{
    const tail=applyTail(emptyTimeline(),page([event('meta','snapshot')],{before:30,reset:true}))
    expect(prependHistory(tail,30,page([],{before:30}))).toBeNull()
    expect(prependHistory(tail,30,page([],{before:0,identity:'another'}))).toBeNull()
    expect(prependHistory(tail,20,page([],{before:0}))).toBeNull()
    const older=prependHistory(tail,30,page([],{before:20}))!
    expect(older.before).toBe(20)
    expect(older.records).toBe(tail.records)
  })

  it('旧完整历史保持兼容，新文件重置时丢弃前一文件的历史范围',()=>{
    const legacy=applyTail(emptyTimeline(),page([event('first','user'),event('full')],{reset:true}))
    expect(legacy.before).toBeUndefined()
    const newer=applyTail(legacy,page([event('another')],{identity:'rotated',before:300}))
    expect(newer.records).toEqual([event('another')])
    expect(newer.epoch).toBe(legacy.epoch+1)
    expect(prependHistory(newer,300,page([event('stale')],{before:0}))).toBeNull()
  })

  it('没有可锚定正文时保留当前位置，新增正文可从头阅读',()=>{
    const scroller={scrollTop:0,scrollHeight:1600} as HTMLElement
    restoreBookmark(scroller,{relativeTop:0,scrollTop:0,scrollHeight:240},new Map())
    expect(scroller.scrollTop).toBe(0)
  })
})



it('确认真实用户消息，并跨页将首条结束证据与同一用户消息关联',()=>{
  const record=(id:string,kind:ConversationEvent['kind'],history?:ConversationEvent['history']):ConversationEvent=>
    ({id,kind,history,time:'',cwd:'',text:''})
  const user=record('user:0','user','user_message')
  const end=record('assistant:end','end','end_turn')
  const first=collectHistoryEvents(undefined,[record('orphan:end','end','turn_duration'),user,record('user:1','user')])
  expect(first.events).toEqual([{type:'user-message',user}])
  const second=collectHistoryEvents(first.user,[record('tool:0','start'),record('result:0','result'),end,record('duration:end','end','turn_duration')])
  expect(second.events).toEqual([{type:'turn-ended',user,end}])
  expect(second.user).toBeUndefined()
})


it('首屏给出空事件基线，同文件重绑时交付漏读记录及后续纯游标推进',()=>{
  const oldUser={...event('old:0','user'),history:'user_message'} as const
  const initial=advanceHistory(emptyTimeline(),page([oldUser],{reset:true,before:40,offset:100}),undefined,true)
  expect(initial.update).toMatchObject({mode:'baseline',fromOffset:40,offset:100,events:[]})
  const newUser={...event('new:0','user'),history:'user_message',logOffset:125} as const
  const reopened=advanceHistory(initial.next,page([newUser],{offset:200}),initial.user,true)
  expect(reopened.update).toMatchObject({mode:'delta',fromOffset:100,offset:200,events:[{type:'user-message',user:newUser}]})
  const ignored=advanceHistory(reopened.next,page([],{offset:250}),reopened.user,false)
  expect(ignored.update).toMatchObject({mode:'delta',fromOffset:200,offset:250,events:[]})
  expect(advanceHistory(ignored.next,page([],{offset:250}),ignored.user,false).update).toBeUndefined()
  expect(advanceHistory(ignored.next,page([],{offset:250}),ignored.user,true).update)
    .toMatchObject({mode:'delta',fromOffset:250,offset:250,events:[]})
  expect(advanceHistory(ignored.next,page([oldUser],{offset:80,reset:true}),ignored.user,false).update)
    .toMatchObject({mode:'baseline',offset:80,events:[]})
})

it('未追踪到回合起点时，末尾出现 end_turn 或 turn_duration 仍将 ended 标记为 true',()=>{
  const base=applyTail(emptyTimeline(),page([event('mid:assistant','assistant')],{offset:100,reset:true}))
  const endedDelta=advanceHistory(base,page([
    {...event('mid:end','end'),history:'turn_duration'},
  ],{offset:160}),undefined,false)
  expect(endedDelta.ended).toBe(true)
  const reopened=advanceHistory(endedDelta.next,page([
    {...event('mid:end2','end'),history:'end_turn'},
    {...event('next:user','user'),history:'user_message'},
  ],{offset:220}),undefined,false)
  expect(reopened.ended).toBe(false)
})


it('零基线后确认首句并推进新文件游标，积压未读齐时报告 more',()=>{
  const absent='absent:fixture'
  const initial=advanceHistory(emptyTimeline(),page([],{identity:absent,offset:0,reset:true,complete:true}),undefined,true)
  expect(initial.update).toMatchObject({mode:'baseline',identity:absent,offset:0,complete:true,more:false,events:[]})
  const user={...event('first:0','user'),history:'user_message',logOffset:0} as const
  const created=advanceHistory(initial.next,page([user],{offset:120,created:true,more:true,complete:false}),undefined,false)
  expect(created.update).toMatchObject({mode:'created',identity:'session-file',previousIdentity:absent,
    fromOffset:0,offset:120,complete:false,more:true,events:[{type:'user-message',user}]})
  const drained=advanceHistory(created.next,page([],{offset:120,complete:true}),created.user,false)
  expect(drained.update).toMatchObject({mode:'delta',offset:120,complete:true,more:false,events:[]})
})



it('只展示正在发送的队首气泡，正式消息到达时以同文本及起始游标去重',()=>{
  const user={...event('same:0','user'),history:'user_message',historyText:'一样的正文',logOffset:90} as const
  const history=applyTail(emptyTimeline(),page([user],{offset:100,reset:true}))
  const head={id:1,text:'一样的正文',identity:'tmux',queued:true,state:'awaiting',after:0,
    cursor:{identity:history.identity,offset:100}} as const
  expect(pendingConversationMessage({...head,state:'waiting'},history)).toBeUndefined()
  expect(pendingConversationMessage({...head,state:'refused'},history)).toBeUndefined()
  expect(pendingConversationMessage({...head,state:'received'},history)).toBeUndefined()
  expect(pendingConversationMessage(head,history)).toBe(head)
  const arrived=applyTail(history,page([{...user,id:'sent:0',logOffset:100}],{offset:215}))
  expect(pendingConversationMessage(head,arrived)).toBeUndefined()
  const first={...head,cursor:{identity:'absent:fixture',offset:0}}
  expect(pendingConversationMessage(first,arrived,'fixture')).toBeUndefined()
})

it('长消息用完整正文摘要去重，不会用截取的正文代替摘要',()=>{
  const digest='a'.repeat(64)
  const user={...event('long:0','user'),text:'截取正文',history:'user_message',historyDigest:digest,logOffset:100} as const
  const timeline=applyTail(emptyTimeline(),page([user],{offset:200,reset:true}))
  const head={id:1,text:'截取正文',identity:'tmux',queued:false,state:'awaiting',after:0,
    cursor:{identity:timeline.identity,offset:100}} as const
  expect(pendingConversationMessage(head,timeline)).toBe(head)
  const other={...head,digest:'b'.repeat(64)}
  expect(pendingConversationMessage(other,timeline)).toBe(other)
  expect(pendingConversationMessage({...head,text:'完整长正文',digest},timeline)).toBeUndefined()
  const older={...head,digest,cursor:{identity:timeline.identity,offset:101}}
  expect(pendingConversationMessage(older,timeline)).toBe(older)
})

it('原生入队只发等待回执，出队日志不确认，消费附件在原轮末收到完成',()=>{
  const original={...event('original:0','user'),history:'user_message'} as const
  const queued={...event('native:enqueue:20','native-queue'),history:'native_queued',historyText:'单条输入',logOffset:20} as const
  const dequeue={...event('native:dequeue:40','native-queue'),history:'native_dequeue',historyText:'单条输入',logOffset:40} as const
  const attachment={...event('native:queued_command:cmd','user'),history:'queued_command',historyText:'单条输入',logOffset:80,
    nativeQueue:{operation:'queued_command',commandId:'cmd'}} as const
  const merged={...event('merged:0','user'),history:'user_message',historyText:'单条输入\n另一条'} as const
  const end={...event('end:end','end'),history:'turn_duration'} as const
  const enqueued=collectHistoryEvents(original,[queued,dequeue])
  expect(enqueued.events).toEqual([{type:'native-queued',user:queued}])
  expect(enqueued.user).toBe(original)
  const consumed=collectHistoryEvents(enqueued.user,[merged,attachment],enqueued.commands)
  expect(consumed.events).toEqual([{type:'user-message',user:merged},{type:'user-message',user:attachment}])
  expect(collectHistoryEvents(consumed.user,[end],consumed.commands).events).toEqual([
    {type:'turn-ended',user:merged,end},{type:'turn-ended',user:attachment,end},
  ])
})

it('异步乐观消息列表包含等待/离线/投递中条目，正式消息落盘后自动去重',()=>{
  const user={...event('opt:0','user'),history:'user_message',historyText:'你好 Claude',logOffset:100} as const
  const history=applyTail(emptyTimeline(),page([],{offset:100,reset:true}))
  const items=[
    {id:1,text:'你好 Claude',identity:'tmux',queued:false,state:'waiting' as const,after:0,cursor:{identity:history.identity,offset:100}},
    {id:2,text:'离线消息',identity:'',queued:true,state:'offline-waiting' as const,after:0},
    {id:3,text:'失败消息',identity:'tmux',queued:false,state:'refused' as const,after:0},
    {id:4,text:'已收到',identity:'tmux',queued:false,state:'received' as const,after:0},
    {id:5,text:'忙碌时待发队列消息',identity:'tmux',queued:true,state:'waiting' as const,after:0},
  ]
  expect(optimisticConversationMessages(items,history,'sid').map(i=>i.id)).toEqual([1,2])
  const arrived=applyTail(history,page([user],{offset:210}))
  expect(optimisticConversationMessages(items,arrived,'sid').map(i=>i.id)).toEqual([2])
})

it('多行消息短首行、粘贴占位符与会话框回显均不另建气泡',()=>{
  const first='公司反馈：'
  const text=first+'\n第二行内容'
  const u={...event('u','user'),text}
  const preview={prompt:first,active:true}
  const prev=event('prev','end')
  expect(terminalOptimisticPrompt(preview,[prev,u],prev,[])).toBeUndefined()
  expect(terminalOptimisticPrompt(preview,[prev,u],u,[])).toBeUndefined()
  expect(terminalOptimisticPrompt(preview,[u],undefined,[])).toBeUndefined()
  expect(terminalOptimisticPrompt(preview,[],undefined,[{id:1,text,identity:'p',state:'awaiting',after:1,queued:false}])).toBeUndefined()
  expect(terminalOptimisticPrompt({...preview,fromComposer:true},[],undefined,[])).toBeUndefined()
  expect(terminalOptimisticPrompt({...preview,prompt:'[Pasted text #1 +12 lines]'},[],undefined,[])).toBeUndefined()
  expect(terminalOptimisticPrompt({...preview,fromTerminalInput:true},[u,prev],prev,[])).toBe(first)
})

it('终端直输乐观用户气泡优先显示在 Claude 动作之前，落盘或重复短消息可精准去重',()=>{
  const prevUser={...event('u1','user'),text:'继续'}
  const prevEnd={...event('e1','end'),history:'end_turn' as const}
  const records=[prevUser,prevEnd]
  // 终端再次发出相同的“继续”，因为锚点 after=prevEnd 之后尚未出现新 user，立即显示
  expect(terminalOptimisticPrompt({prompt:'继续',active:true,parts:[],fromTerminalInput:true},records,prevEnd,[])).toBe('继续')
  // 新 user 落盘到锚点之后，立刻自动去重
  const nextUser={...event('u2','user'),text:'继续'}
  expect(terminalOptimisticPrompt({prompt:'继续',active:true,parts:[],fromTerminalInput:true},[...records,nextUser],prevEnd,[])).toBeUndefined()
  // 已由会话输入框乐观队列渲染时去重；本地斜杠控制命令不作为用户气泡
  expect(terminalOptimisticPrompt({prompt:'新指令',active:true,parts:[]},records,prevEnd,[
    {id:1,text:'新指令',identity:'tmux',queued:false,state:'waiting',after:0},
  ])).toBeUndefined()
  expect(terminalOptimisticPrompt({prompt:'/compact',active:true,parts:[]},records,prevEnd,[])).toBeUndefined()
  // 终端输入半截斜杠前缀（如 /us 选中 /usage）绝不产生残余乐观用户气泡
  expect(terminalOptimisticPrompt({prompt:'/us',active:true,parts:[]},records,prevEnd,[])).toBeUndefined()
  expect(terminalOptimisticPrompt({prompt:'/mo',active:true,parts:[]},records,prevEnd,[])).toBeUndefined()
  // 未活动态且无外部活跃信号时不残留
  expect(terminalOptimisticPrompt({prompt:'旧草稿',active:false,parts:[]},records,prevEnd,[])).toBeUndefined()
  expect(terminalOptimisticPrompt({prompt:'刚回车',active:false,parts:[]},records,prevEnd,[],true)).toBe('刚回车')
})


it('后台续答期间的重绘不能在历史末尾再次显示旧提示，即使重连丢失锚点',()=>{
  const u={...event('u','user'),text:'核对金额',history:'user_message' as const}
  const history=[u,...Array.from({length:17},(_,i)=>[
    event('a'+i),event('end'+i,'end'),event('return'+i,'agent'),
  ]).flat(),{...event('compact','user'),compactSummary:true},event('answer')]
  const preview={prompt:u.text,active:true}
  for(const anchor of [undefined,history[2],history[33],history.at(-1)]){
    expect(terminalOptimisticPrompt(preview,history,anchor,[])).toBeUndefined()
  }
  expect(terminalOptimisticPrompt({...preview,prompt:'新内容'},history,history.at(-1),[])).toBe('新内容')
})

it('连续主动提交同文不要求前一轮结束，正式回执只接替这一条预览',()=>{
  const first={...event('a','user'),text:'继续',history:'user_message' as const,logOffset:100}
  const second={...first,id:'b',logOffset:200}
  const preview={prompt:first.text,active:true,fromTerminalInput:true}
  expect(terminalOptimisticPrompt(preview,[first],first,[])).toBe(first.text)
  const restored=applyTail(emptyTimeline(),page([first,second],{reset:true}))
  expect(terminalOptimisticPrompt(preview,restored.records,first,[])).toBeUndefined()
  expect(restored.records.map(e=>e.id)).toEqual(['a','b'])
  expect(terminalOptimisticPrompt({...preview,fromTerminalInput:false},restored.records,second,[])).toBeUndefined()
})
