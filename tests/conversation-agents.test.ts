import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {describe,expect,it} from 'vitest'
import {collectKnownAgentHints,type ConversationEvent} from '../src/shared/conversation'
import ConversationAgents,{collectAgents,runningAgentSummary} from '../src/renderer/components/ConversationAgents'
import {backgroundWorkLabel,readTerminalRuntimeState} from '../src/renderer/utils/sessionFooter'
import {isTurnCompleted} from '../src/renderer/utils/conversationWork'
import {Terminal} from '@xterm/xterm'

function sidebar(connected:boolean,...updates:NonNullable<ConversationEvent['agent']>[]) {
  const agents=collectAgents(updates.map((agent,i)=>({id:String(i),kind:'agent',cwd:'',time:'',text:'',agent})))
  return renderToStaticMarkup(createElement(ConversationAgents,{agents,connected,narrow:false,choose:()=>{},close:()=>{}}))
}

describe('子智能体历史分组',()=>{
  it('子智能体先完成时，终端仍在运行的嵌套任务保持可见，消失后不残留计时',async()=>{
    const term=new Terminal({allowProposedApi:true,cols:100,rows:10})
    const history:ConversationEvent[]=[
      {id:'spawn',kind:'agent',cwd:'',text:'',time:'2026-12-13T14:29:00Z',agent:{key:'run',childId:'sub',record:'spawn',phase:'running'}},
      {id:'done',kind:'agent',cwd:'',text:'',time:'2026-12-13T14:34:31Z',agent:{key:'run',taskId:'sub',record:'notice',phase:'completed'}},
    ]
    const agents=collectAgents(history)
    const frame=async (suffix:string)=>{
      await new Promise<void>(ok=>term.write('\x1b[2J\x1b[H'+['✻ Crunched for 1m 27s · done 10:36 PM'+suffix,'─'.repeat(100),'❯ ','─'.repeat(100),'  ⏵⏵ bypass permissions on'].join('\r\n'),ok))
      const runtime=readTerminalRuntimeState(term)
      const {count}=runningAgentSummary(agents,runtime.backgroundAgentCount)
      const backgroundLabel=backgroundWorkLabel(count,runtime.backgroundShellCount??0,runtime)
      const html=renderToStaticMarkup(createElement(ConversationAgents,{agents,connected:true,narrow:false,expanded:false,
        setExpanded:()=>{},choose:()=>{},close:()=>{},backgroundLabel}))
      const completed=isTurnCompleted({turn:[],turnIndex:0,totalTurns:1,ended:true,results:new Map(),
        hasLiveActivity:runtime.backgroundRunning,activeSubagentCount:count,activeBackgroundShellCount:runtime.backgroundShellCount})
      return {html,completed}
    }
    try{
      for(const [hint,label] of [['2 shells','2 个后台终端'],['1 agent','1 个子智能体'],['2 tasks','2 个后台任务']]){
        const live=await frame(' · '+hint+' still running')
        expect(live.completed).toBe(false)
        expect(live.html).toContain(label+'运行中')
        expect(live.html).toContain('已完成 1')
      }
      const idle=await frame('')
      expect(idle.completed).toBe(true)
      expect(idle.html).not.toContain('运行中')
      expect(collectKnownAgentHints(history).some(h=>h.active)).toBe(false)
    }finally{term.dispose()}
  })
  it('历史页原始回执仅结束相应续跑，当前后台任务继续计时',()=>{
    const events:ConversationEvent[]=[
      {id:'n',kind:'agent',time:'2026-12-14T02:00:00Z',cwd:'',text:'',agent:{key:'foreign',record:'notice',taskId:'same',phase:'completed'}},
      {id:'a',kind:'agent',time:'2026-12-14T01:00:00Z',cwd:'',text:'',agent:{key:'a',record:'spawn',childId:'same',phase:'running'}},
      {id:'b',kind:'agent',time:'2026-12-14T03:00:00Z',cwd:'',text:'',agent:{key:'b',record:'spawn',childId:'same',phase:'running'}},
      {id:'e',kind:'end',time:'2026-12-14T03:01:00Z',cwd:'',text:'',history:'end_turn'},
    ]
    const agents=collectAgents(events)
    expect(agents.size).toBe(2)
    expect(agents.get('a')?.phase).toBe('completed')
    expect(runningAgentSummary(agents)).toEqual({count:1,confirmed:1,earliest:Date.parse(events[2].time)})
    expect(collectKnownAgentHints(events).filter(h=>h.active).map(h=>h.key)).toEqual(['b'])
  })
  it('主回合结束后保留三个已启动的代理，按任务通知逐个收尾，不叠加 CLI 计数',()=>{
    const events:ConversationEvent[]=['a','b','c'].map(key=>({
      kind:'agent',id:key,cwd:'',time:'',text:'',agent:{key,record:'update',phase:'running',childId:'child-'+key},
    }))
    events.push({kind:'end',id:'end',cwd:'',time:'',text:''})
    expect(runningAgentSummary(collectAgents(events),3)).toMatchObject({count:3,confirmed:3})
    for(const [i,key] of ['b','a','c'].entries()){
      events.push({kind:'agent',id:'stop-'+key,cwd:'',time:'',text:'',agent:{key:'',taskId:'child-'+key,record:'notice',phase:'completed'}})
      expect(runningAgentSummary(collectAgents(events)).confirmed).toBe(2-i)
    }
    expect(runningAgentSummary(collectAgents(events),1).confirmed).toBe(1)
  })
  it('没有已完成任务时省略分组，离线排队任务仍可见',()=>{
    const pending={key:'a',name:'等待调度的检查',phase:'queued'} as const
    expect(sidebar(true,pending)).toContain('排队中')
    const offline=sidebar(false,pending)
    expect(offline).toContain('等待调度的检查')
    expect(offline).toContain('待确认')
    expect(offline).not.toContain('aria-expanded')
  })
  it('按任务计数，重复的完成通知与后到的子会话关联不会新增历史行',()=>{
    const completed={key:'b',name:'已归档的检查',phase:'completed'} as const
    const html=sidebar(true,completed,completed,{key:'b',phase:'unknown',record:'link',childId:'child'})
    expect(html).toContain('已完成 1，已收起')
    expect(html).toContain('aria-label="收起子智能体"')
    expect(html).not.toContain('已归档的检查')
  })
  it('父会话回合结束不影响未完成子任务，延迟的旧回执也不会覆盖终态',()=>{
    const events:ConversationEvent[] = [
      {id:'1',kind:'agent',cwd:'',time:'2026-01-01T00:00:00Z',text:'',agent:{key:'a',phase:'running'}},
      {id:'2',kind:'agent',cwd:'',time:'2026-01-01T00:00:01Z',text:'',agent:{key:'b',phase:'running'}},
      {id:'3',kind:'end',cwd:'',time:'2026-01-01T00:00:05Z',text:''},
      {id:'4',kind:'agent',cwd:'',time:'2026-01-01T00:00:04Z',text:'',agent:{key:'a',phase:'failed'}},
      {id:'5',kind:'agent',cwd:'',time:'2026-01-01T00:00:01Z',text:'',agent:{key:'a',phase:'running'}},
      {id:'6',kind:'agent',cwd:'',time:'2026-01-01T00:00:03Z',text:'',agent:{key:'a',phase:'completed'}},
    ]
    const agents=collectAgents(events)
    expect(agents.get('a')?.phase).toBe('failed')
    expect(agents.get('b')?.phase).toBe('running')
    const offline=renderToStaticMarkup(createElement(ConversationAgents,{agents,connected:false,narrow:false,choose:()=>{},close:()=>{}}))
    expect(offline).toContain('失败')
    expect(offline).toContain('待确认')
    expect(offline).not.toContain('运行中')
  })

  it('按唯一 childId 解析空 tool key 的完成通知，并生成已知与活跃子智能体提示',()=>{
    const events:ConversationEvent[] = [
      {id:'s1',kind:'agent',cwd:'',time:'2026-01-01T00:00:00Z',text:'',agent:{key:'toolu_a',record:'spawn',name:'任务甲',phase:'queued'}},
      {id:'u1',kind:'agent',cwd:'',time:'2026-01-01T00:00:01Z',text:'',agent:{key:'toolu_a',record:'update',childId:'child_a',phase:'running'}},
      {id:'s2',kind:'agent',cwd:'',time:'2026-01-01T00:00:02Z',text:'',agent:{key:'toolu_b',record:'spawn',name:'任务乙',phase:'queued'}},
      {id:'u2',kind:'agent',cwd:'',time:'2026-01-01T00:00:03Z',text:'',agent:{key:'toolu_b',record:'update',childId:'child_b',phase:'running'}},
      {id:'n1',kind:'agent',cwd:'',time:'2026-01-01T00:01:00Z',text:'',agent:{key:'',record:'notice',taskId:'child_a',phase:'completed'}},
    ]
    const agents=collectAgents(events)
    expect(agents.get('toolu_a')?.phase).toBe('completed')
    expect(agents.get('toolu_b')?.phase).toBe('running')
    expect(collectKnownAgentHints(events)).toEqual([
      {key:'toolu_a',childId:'child_a',startedAt:Date.parse(events[0].time)},
      {key:'toolu_b',childId:'child_b',startedAt:Date.parse(events[2].time),active:true},
    ])
  })
})
