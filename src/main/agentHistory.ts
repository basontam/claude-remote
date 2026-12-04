import type { ConversationEvent } from '../shared/conversation'

export interface AgentHistory {
  agents: Map<string, string>
  pendingAgentNotices: Map<string, ConversationEvent>
  pendingAgentUpdates: Map<string, ConversationEvent>
  agentStops: Set<string>
}

export function linkAgentPage(state: AgentHistory, events: ConversationEvent[]): ConversationEvent[] {
  const { agents, pendingAgentNotices, pendingAgentUpdates, agentStops } = state
  const otherTools = new Set<string>()
  for (const { agent, kind, name, tool } of events) {
    if (agent?.record === 'spawn' && !agents.has(agent.key)) agents.set(agent.key, '')
    if (kind === 'start' && tool) {
      otherTools.add(tool)
      if (name === 'TaskStop') agentStops.add(tool)
    }
  }

  const deferred: ConversationEvent[] = []
  for (const [id, event] of pendingAgentUpdates) {
    const { agent, tool } = event
    if ((agent && agents.has(agent.key)) || (tool && (agents.has(tool) || agentStops.has(tool)))) {
      deferred.push(event)
      pendingAgentUpdates.delete(id)
    } else if (tool && otherTools.has(tool)) pendingAgentUpdates.delete(id)
  }
  for (const { agent } of [...deferred, ...events]) {
    if (agent?.childId && agent.record !== 'notice' && agents.get(agent.key) === '') agents.set(agent.key, agent.childId)
  }

  const byChild = new Map<string, string | null>()
  if (deferred.length || pendingAgentNotices.size || events.some(e => e.agent?.record === 'notice' || e.stoppedAgentTask)) {
    for (const [key, child] of agents) {
      if (child) byChild.set(child, byChild.has(child) ? null : key)
    }
  }
  function resolveNotice(event: ConversationEvent) {
    const agent = event.agent!
    const linked = agent.taskId ? byChild.get(agent.taskId) : undefined
    // 工具 ID 优先。缺失或是继续该子会话的其他工具时，要求子任务在当前父会话中有唯一归属。
    const key = agents.has(agent.key) ? (!linked || linked === agent.key ? agent.key : undefined) : linked
    return key ? { ...event, agent: { ...agent, key } } : undefined
  }

  const output: ConversationEvent[] = []
  function appendNotice(event: ConversationEvent) {
    const linked = resolveNotice(event)
    if (linked) { output.push(linked); return }
    const { key, taskId, phase } = event.agent!
    if ((taskId || key) && !agents.has(key)) {
      // 前翻晚到的旧通知不能替掉已读到的同状态新通知。
      const slot = JSON.stringify([key, taskId, phase])
      const previous = pendingAgentNotices.get(slot)
      if (!previous || event.time >= previous.time) pendingAgentNotices.set(slot, event)
      if (pendingAgentNotices.size > 256) pendingAgentNotices.delete(pendingAgentNotices.keys().next().value!)
    }
  }
  function rememberUpdate(event: ConversationEvent) {
    pendingAgentUpdates.set(event.id, event)
    if (pendingAgentUpdates.size > 512) pendingAgentUpdates.delete(pendingAgentUpdates.keys().next().value!)
  }
  function appendEvent(event: ConversationEvent, replay: boolean) {
    const { agent, tool } = event
    if (agent?.record === 'notice') {
      appendNotice(event)
    } else if (agent) {
      if (!agents.has(agent.key)) rememberUpdate(event)
      else if (agent.childId && agent.childId !== agents.get(agent.key)) {
        // 展示的历史入口必须和读子会话所用的归属一致。
        output.push({ ...event, agent: { ...agent, childId: undefined } })
      } else output.push(event)
    } else if (event.kind === 'result' && tool) {
      if (agents.has(tool)) {
        // 原始工具结果可能已经由尾页交付，补关联使用独立且稳定的 ID。
        output.push({ ...event, id: `agent-result:${event.id}`, kind: 'agent', agent: { key: tool, record: 'update',
          phase: event.agentPhase ?? (event.failed ? 'failed' : 'unknown'), result: event.text } })
        return
      }
      if (!replay) output.push(event)
      if (event.stoppedAgentTask && !event.failed && agentStops.has(tool)) {
        appendNotice({ ...event, id: `${event.id}:agent-stop`, kind: 'agent', text: '',
          agent: { key: '', taskId: event.stoppedAgentTask, record: 'notice', phase: 'stopped' } })
      } else if (!replay && !otherTools.has(tool)) {
        const {id,kind,time,cwd,text,failed,agentPhase,stoppedAgentTask}=event
        rememberUpdate({id,kind,time,cwd,text,tool,failed,agentPhase,stoppedAgentTask})
      }
    } else output.push(event)
  }
  for (const event of events) appendEvent(event, false)
  for (const event of deferred) appendEvent(event, true)
  // 归属由本页补齐时，先交付本页的 spawn，后补近期通知和结果。
  for (const [key, event] of pendingAgentNotices) {
    const linked = resolveNotice(event)
    if (linked) {
      output.push(linked)
      pendingAgentNotices.delete(key)
    }
  }
  return output
}
