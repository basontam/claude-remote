import { linkAgentPage } from '../../../src/main/agentHistory'
import { terminalAgentPhase, type AgentPhase, type ConversationEvent } from '../../../src/shared/conversation'

export interface ActiveAgentInfo {
  label: string
  count: number
  name: string
  status: string
  startedAt: number
}

// Reconcile notifications and TaskStop receipts using the desktop transcript protocol.
export function activeAgentInfo(records: ConversationEvent[]): ActiveAgentInfo | null {
  if (!records.some(e => e.kind === 'agent')) return null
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
  const starts = new Map<string, number>()
  for (const event of events) {
    const {agent} = event
    if (!agent || agent.record === 'link') continue
    if (agent.activity || agent.name) labels.set(agent.key, (agent.activity || agent.name)!.trim().replace(/\s+/g, ' '))
    const ts = event.time ? Date.parse(event.time) : NaN
    if (Number.isFinite(ts) && (!starts.has(agent.key) || ts < starts.get(agent.key)!)) starts.set(agent.key, ts)
    if (!terminalAgentPhase(phases.get(agent.key) ?? 'unknown')) phases.set(agent.key, agent.phase)
  }
  const active = [...phases].filter(([,phase]) => phase === 'running' || phase === 'queued')
  if (!active.length) return null
  const status = active.some(([,phase]) => phase === 'running') ? '工作中' : '已调度'
  const name = labels.get(active[0][0]) || ''
  let earliest = Infinity
  for (const [key] of active) {
    const t = starts.get(key)
    if (t && t < earliest) earliest = t
  }
  const label = (active.length > 1 ? active.length + ' 个子 Agent ' : '子 Agent ') + status + (name ? ' · ' + name : '')
  return {
    label,
    count: active.length,
    name,
    status,
    startedAt: Number.isFinite(earliest) ? earliest : 0,
  }
}

export function activeAgentLabel(records: ConversationEvent[]): string {
  return activeAgentInfo(records)?.label ?? ''
}
