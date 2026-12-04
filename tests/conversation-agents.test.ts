import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {describe,expect,it} from 'vitest'
import type {ConversationEvent} from '../src/shared/conversation'
import ConversationAgents,{collectAgents} from '../src/renderer/components/ConversationAgents'

function sidebar(connected:boolean,...updates:NonNullable<ConversationEvent['agent']>[]) {
  const agents=collectAgents(updates.map((agent,i)=>({id:String(i),kind:'agent',cwd:'',time:'',text:'',agent})))
  return renderToStaticMarkup(createElement(ConversationAgents,{agents,connected,narrow:false,choose:()=>{},close:()=>{}}))
}

describe('子智能体历史分组',()=>{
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
})
