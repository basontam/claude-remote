import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {describe,expect,it} from 'vitest'
import {collectKnownAgentHints,type ConversationEvent} from '../src/shared/conversation'
import ConversationAgents,{collectAgents,runningAgentSummary} from '../src/renderer/components/ConversationAgents'

function sidebar(connected:boolean,...updates:NonNullable<ConversationEvent['agent']>[]) {
  const agents=collectAgents(updates.map((agent,i)=>({id:String(i),kind:'agent',cwd:'',time:'',text:'',agent})))
  return renderToStaticMarkup(createElement(ConversationAgents,{agents,connected,narrow:false,choose:()=>{},close:()=>{}}))
}

describe('子智能体历史分组',()=>{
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
      {key:'toolu_a',childId:'child_a'},
      {key:'toolu_b',childId:'child_b',active:true},
    ])
  })
})
