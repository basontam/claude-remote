import { linkAgentPage } from '../../../src/main/agentHistory'
import { terminalAgentPhase, type AgentPhase, type ConversationEvent } from '../../../src/shared/conversation'

// Reconcile notifications and TaskStop receipts using the desktop transcript protocol.
export function activeAgentLabel(records: ConversationEvent[]): string {
  if (!records.some(e => e.kind === 'agent')) return ''
  const agents = new Map<string, string>()
  for (const {agent} of records) {
    if (!agent?.key) continue
    if (agent.record === 'update') {
      if (agent.childId) agents.set(agent.key, agent.childId)
      else if (!agents.has(agent.key)) agents.set(agent.key, '')
    }
  }
  const events = linkAgentPage({agents, pendingAgentNotices:new Map(), pendingAgentUpdates:new Map(), agentStops:new Set()}, records)
  const phases = new Map<string, AgentPhase>()
  const labels = new Map<string, string>()
  for (const {agent} of events) {
    if (!agent || agent.record === 'link') continue
    if (agent.activity || agent.name) labels.set(agent.key, (agent.activity || agent.name)!.trim().replace(/\s+/g, ' '))
    if (!terminalAgentPhase(phases.get(agent.key) ?? 'unknown')) phases.set(agent.key, agent.phase)
  }
  const active = [...phases].filter(([,phase]) => phase === 'running' || phase === 'queued')
  if (!active.length) return ''
  const status = active.some(([,phase]) => phase === 'running') ? '工作中' : '已调度'
  const name = labels.get(active[0][0])
  return (active.length > 1 ? active.length + ' 个子 Agent ' : '子 Agent ') + status + (name ? ' · ' + name : '')
}
