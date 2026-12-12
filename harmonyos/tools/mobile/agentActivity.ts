import { linkAgentPage } from '../../../src/main/agentHistory'
import { collectBackgroundShells } from '../../../src/renderer/utils/conversationWork'
import { isTransientFocusPhrase, normalizeLiveFocusPhrase } from '../../../src/renderer/utils/terminalPreview'
import { terminalAgentPhase, type AgentPhase, type ConversationEvent } from '../../../src/shared/conversation'

export { isTransientFocusPhrase, normalizeLiveFocusPhrase }

export interface ActiveAgentRef {
  key: string
  childId?: string
}

export interface ActiveAgentItem {
  key: string
  name: string
  activity?: string
  startedAt: number
  phase: string
}

export interface ActiveAgentInfo {
  label: string
  count: number
  name: string
  status: string
  startedAt: number
  activeAgents: ActiveAgentRef[]
  items: ActiveAgentItem[]
}

export interface ActiveShellItem {
  key: string
  taskId?: string
  label: string
  command: string
  startedAt: number
  phase: string
}

export interface ActiveShellInfo {
  label: string
  count: number
  name: string
  startedAt: number
  items: ActiveShellItem[]
}

function linkTranscriptRecords(records: ConversationEvent[]): {
  events: ConversationEvent[]
  agents: Map<string, string>
} {
  const agents = new Map<string, string>()
  for (const { agent } of records) {
    if (!agent?.key) continue
    if (agent.record === 'update' || agent.record === 'link') {
      if (agent.childId) agents.set(agent.key, agent.childId)
      else if (!agents.has(agent.key)) agents.set(agent.key, '')
    }
  }
  const events = linkAgentPage(
    { agents, pendingAgentNotices: new Map(), pendingAgentUpdates: new Map(), agentStops: new Set() },
    records,
  )
  return { events, agents }
}

// Reconcile notifications and TaskStop receipts using the desktop transcript protocol.
export function activeAgentInfo(records: ConversationEvent[], terminalIdle = false): ActiveAgentInfo | null {
  if (!records.some(e => e.kind === 'agent')) return null
  const { events, agents } = linkTranscriptRecords(records)
  const phases = new Map<string, { phase: AgentPhase; time?: number }>()
  const names = new Map<string, string>()
  const activities = new Map<string, string>()
  const labels = new Map<string, string>()
  const starts = new Map<string, number>()
  const children = new Map<string, string>()
  for (const [k, c] of agents) {
    if (c) children.set(k, c)
  }
  for (const event of events) {
    const { agent } = event
    if (!agent) continue
    if (agent.childId && !children.has(agent.key)) children.set(agent.key, agent.childId)
    if (agent.record === 'link') continue
    if (agent.name) names.set(agent.key, agent.name.trim().replace(/\s+/g, ' '))
    if (agent.activity) activities.set(agent.key, agent.activity.trim().replace(/\s+/g, ' '))
    if (agent.activity || agent.name) labels.set(agent.key, (agent.activity || agent.name)!.trim().replace(/\s+/g, ' '))
    const ts = event.time ? Date.parse(event.time) : NaN
    if (Number.isFinite(ts) && (!starts.has(agent.key) || ts < starts.get(agent.key)!)) starts.set(agent.key, ts)
    const prev = phases.get(agent.key)
    const terminal = prev ? terminalAgentPhase(prev.phase) : false
    if (!terminal || (terminalAgentPhase(agent.phase) && (prev?.time == null || (Number.isFinite(ts) && ts >= prev.time)))) {
      phases.set(agent.key, { phase: agent.phase, time: Number.isFinite(ts) ? ts : undefined })
    }
  }
  const active = [...phases].filter(([key, entry]) => terminalIdle
    ? entry.phase === 'running' && !!children.get(key)
    : entry.phase === 'running' || entry.phase === 'queued')
  if (!active.length) return null
  const status = active.some(([, entry]) => entry.phase === 'running') ? '工作中' : '已调度'
  const name = labels.get(active[0][0]) || ''
  let earliest = Infinity
  const activeAgents: ActiveAgentRef[] = []
  const items: ActiveAgentItem[] = []
  for (const [key, entry] of active) {
    const t = starts.get(key)
    if (t && t < earliest) earliest = t
    const childId = children.get(key)
    activeAgents.push(childId ? { key, childId } : { key })
    const agentName = names.get(key) || labels.get(key) || '子智能体'
    const agentActivity = activities.get(key)
    items.push({
      key,
      name: agentName,
      ...(agentActivity && agentActivity !== agentName ? { activity: agentActivity } : {}),
      startedAt: t && Number.isFinite(t) ? t : 0,
      phase: entry.phase,
    })
  }
  const label = (active.length > 1 ? active.length + ' 个子 Agent ' : '子 Agent ') + status + (name ? ' · ' + name : '')
  return {
    label,
    count: active.length,
    name,
    status,
    startedAt: Number.isFinite(earliest) ? earliest : 0,
    activeAgents,
    items,
  }
}

export function activeBackgroundShellInfo(records: ConversationEvent[]): ActiveShellInfo | null {
  if (!records.some(e => (e.kind === 'start' && e.name === 'Bash' && e.background) || (e.kind === 'result' && Boolean(e.backgroundTaskId)))) {
    return null
  }
  const { events } = linkTranscriptRecords(records)
  const running = collectBackgroundShells(events).filter(item => item.phase === 'running')
  if (!running.length) return null
  let earliest = Infinity
  const items: ActiveShellItem[] = running.map(item => {
    const ts = item.startedAt && Number.isFinite(item.startedAt) ? item.startedAt : 0
    if (ts > 0 && ts < earliest) earliest = ts
    return {
      key: item.key,
      ...(item.taskId ? { taskId: item.taskId } : {}),
      label: item.label,
      command: item.command,
      startedAt: ts,
      phase: item.phase,
    }
  })
  const firstLabel = items[0].label || '后台终端'
  const label = items.length > 1
    ? `${items.length} 个后台终端运行中 · ${firstLabel}`
    : `后台终端运行中 · ${firstLabel}`
  return {
    label,
    count: items.length,
    name: firstLabel,
    startedAt: Number.isFinite(earliest) ? earliest : 0,
    items,
  }
}

export function activeAgentRefs(records: ConversationEvent[]): ActiveAgentRef[] {
  return activeAgentInfo(records)?.activeAgents ?? []
}

export function activeAgentLabel(records: ConversationEvent[]): string {
  return activeAgentInfo(records)?.label ?? ''
}
