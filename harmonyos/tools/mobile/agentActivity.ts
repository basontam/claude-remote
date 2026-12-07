import { linkAgentPage } from '../../../src/main/agentHistory'
import { terminalAgentPhase, type AgentPhase, type ConversationEvent } from '../../../src/shared/conversation'

export interface ActiveAgentRef {
  key: string
  childId?: string
}

export interface ActiveAgentInfo {
  label: string
  count: number
  name: string
  status: string
  startedAt: number
  activeAgents: ActiveAgentRef[]
}

// Reconcile notifications and TaskStop receipts using the desktop transcript protocol.
export function activeAgentInfo(records: ConversationEvent[]): ActiveAgentInfo | null {
  if (!records.some(e => e.kind === 'agent')) return null
  const agents = new Map<string, string>()
  for (const {agent} of records) {
    if (!agent?.key) continue
    if (agent.record === 'update' || agent.record === 'link') {
      if (agent.childId) agents.set(agent.key, agent.childId)
      else if (!agents.has(agent.key)) agents.set(agent.key, '')
    }
  }
  const events = linkAgentPage({agents, pendingAgentNotices:new Map(), pendingAgentUpdates:new Map(), agentStops:new Set()}, records)
  const phases = new Map<string, {phase: AgentPhase; time?: number}>()
  const labels = new Map<string, string>()
  const starts = new Map<string, number>()
  const children = new Map<string, string>()
  for (const [k, c] of agents) {
    if (c) children.set(k, c)
  }
  for (const event of events) {
    const {agent} = event
    if (!agent) continue
    if (agent.childId && !children.has(agent.key)) children.set(agent.key, agent.childId)
    if (agent.record === 'link') continue
    if (agent.activity || agent.name) labels.set(agent.key, (agent.activity || agent.name)!.trim().replace(/\s+/g, ' '))
    const ts = event.time ? Date.parse(event.time) : NaN
    if (Number.isFinite(ts) && (!starts.has(agent.key) || ts < starts.get(agent.key)!)) starts.set(agent.key, ts)
    const prev = phases.get(agent.key)
    const terminal = prev ? terminalAgentPhase(prev.phase) : false
    if (!terminal || (terminalAgentPhase(agent.phase) && (prev?.time == null || (Number.isFinite(ts) && ts >= prev.time)))) {
      phases.set(agent.key, {phase: agent.phase, time: Number.isFinite(ts) ? ts : undefined})
    }
  }
  const active = [...phases].filter(([,entry]) => entry.phase === 'running' || entry.phase === 'queued')
  if (!active.length) return null
  const status = active.some(([,entry]) => entry.phase === 'running') ? '工作中' : '已调度'
  const name = labels.get(active[0][0]) || ''
  let earliest = Infinity
  const activeAgents: ActiveAgentRef[] = []
  for (const [key] of active) {
    const t = starts.get(key)
    if (t && t < earliest) earliest = t
    const childId = children.get(key)
    activeAgents.push(childId ? {key, childId} : {key})
  }
  const label = (active.length > 1 ? active.length + ' 个子 Agent ' : '子 Agent ') + status + (name ? ' · ' + name : '')
  return {
    label,
    count: active.length,
    name,
    status,
    startedAt: Number.isFinite(earliest) ? earliest : 0,
    activeAgents,
  }
}

export function activeAgentRefs(records: ConversationEvent[]): ActiveAgentRef[] {
  return activeAgentInfo(records)?.activeAgents ?? []
}

export function activeAgentLabel(records: ConversationEvent[]): string {
  return activeAgentInfo(records)?.label ?? ''
}
