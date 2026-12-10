import type { ConversationEvent as Event } from '../../shared/conversation'
import { formatLocalCommandDivider, parseLocalCommandEvent, type LocalCommandDivider } from './localCommand'

function isLocalCommandOnlyTurn(turn: Event[]): boolean {
  if (!turn.length) return false
  return turn.every(ev => {
    const parsed = parseLocalCommandEvent(ev)
    return parsed !== null && parsed.kind !== 'compact'
  })
}

function isSuppressedCommandTurn(turn: Event[]): boolean {
  if (!isLocalCommandOnlyTurn(turn)) return false
  for (let i = 0; i < turn.length; i++) {
    const parsed = parseLocalCommandEvent(turn[i])
    if (!parsed || parsed.kind === 'caveat') continue
    if (parsed.kind === 'command') {
      const next = turn[i + 1] ? parseLocalCommandEvent(turn[i + 1]) : null
      const output = next && (next.kind === 'stdout' || next.kind === 'stderr') ? next : undefined
      if (output) i++
      if (formatLocalCommandDivider(parsed, output)) return false
    } else if (parsed.kind === 'stdout' || parsed.kind === 'stderr') {
      if (formatLocalCommandDivider(undefined, parsed)) return false
    } else {
      return false
    }
  }
  return true
}

export type TurnBlock =
  | { type: 'event'; event: Event }
  | { type: 'tool-group'; key: string; items: Event[] }
  | { type: 'command-divider'; key: string; events: Event[]; divider: LocalCommandDivider }

export interface GroupedConversation {
  turns: Event[][]
  results: Map<string, Event>
  snapshots: Map<string, Event>
  net: Map<string, Event>
  endedTurns: Set<string>
  endTimes: Map<string, string>
  endDurations: Map<string, number>
}

export function groupConversationRecords(records: Event[]): GroupedConversation {
  const turns: Event[][] = []
  const results = new Map<string, Event>()
  const snapshots = new Map<string, Event>()
  const net = new Map<string, Event>()
  const endedTurns = new Set<string>()
  const endTimes = new Map<string, string>()
  const endDurations = new Map<string, number>()

  for (const e of records) {
    if (e.kind === 'end') {
      let currentHead: Event | undefined
      for (let i = turns.length - 1; i >= 0; i--) {
        if (!isLocalCommandOnlyTurn(turns[i])) {
          currentHead = turns[i][0]
          break
        }
      }
      if (!currentHead) currentHead = turns.at(-1)?.[0]
      if (currentHead) {
        endedTurns.add(currentHead.id)
        if (e.time) endTimes.set(currentHead.id, e.time)
        if (typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs > 0) {
          endDurations.set(currentHead.id, e.durationMs)
        }
      }
      continue
    }
    if (e.kind === 'agent' || e.kind === 'native-queue' || e.kind === 'shell-notice') continue
    if (e.kind === 'snapshot' || e.kind === 'net') {
      if (e.snapshotMessage) (e.kind === 'net' ? net : snapshots).set(e.snapshotMessage, e)
      continue
    }
    if (e.kind === 'result') {
      if (e.tool) results.set(e.tool, e)
      continue
    }
    const parsed = parseLocalCommandEvent(e)
    if (parsed?.kind === 'caveat') continue
    if (parsed?.kind === 'compact') {
      const prev = turns.at(-1)
      const prevHead = prev?.[0] ? parseLocalCommandEvent(prev[0]) : null
      if (prev && prevHead?.kind === 'command' && prevHead.command.toLowerCase() === '/compact') {
        prev.push(e)
        continue
      }
      turns.push([e])
      continue
    }
    if (parsed && (parsed.kind === 'stdout' || parsed.kind === 'stderr')) {
      const prev = turns.at(-1)
      if (prev && prev.length === 1 && parseLocalCommandEvent(prev[0])?.kind === 'command') {
        prev.push(e)
        continue
      }
      turns.push([e])
      continue
    }
    if (parsed?.kind === 'command') {
      turns.push([e])
      continue
    }
    const lastTurn = turns.at(-1)
    const lastHead = lastTurn?.[0]
    const lastHeadLocal = lastHead ? parseLocalCommandEvent(lastHead) : null
    const isContinuationWork = e.kind === 'thinking' || e.kind === 'start' || e.kind === 'assistant'
    if (
      !turns.length ||
      (e.kind === 'user' && lastHead && lastHead.id.split(':')[0] !== e.id.split(':')[0]) ||
      (isContinuationWork && lastHead && (endedTurns.has(lastHead.id) || (lastHeadLocal && lastHeadLocal.kind !== 'caveat')))
    ) {
      turns.push([])
    }
    turns[turns.length - 1].push(e)
  }

  const visibleTurns = turns.filter(t => !isSuppressedCommandTurn(t))
  return { turns: visibleTurns, results, snapshots, net, endedTurns, endTimes, endDurations }
}

export interface TurnCompletionInput {
  turn: Event[]
  turnIndex: number
  totalTurns: number
  ended: boolean
  results: Map<string, Event>
  hasLiveActivity: boolean
  activeSubagentCount?: number
  activeBackgroundShellCount?: number
}

export function isTurnCompleted({
  turn,
  turnIndex,
  totalTurns,
  ended,
  results,
  hasLiveActivity,
  activeSubagentCount = 0,
  activeBackgroundShellCount = 0,
}: TurnCompletionInput): boolean {
  if (turnIndex < totalTurns - 1) return true
  if (hasLiveActivity || !ended) return false
  if (activeSubagentCount > 0 || activeBackgroundShellCount > 0) return false
  for (const e of turn) {
    if (e.kind === 'start' && (!e.tool || !results.has(e.tool))) return false
  }
  return true
}

export interface DisplayTaskTurn {
  turn: Event[]
  head: Event
  ended: boolean
  endTime?: string
  endDurationMs?: number
  /** 合并多段续写子轮时，记录最后一段续写子轮的首事件 ID，任务完成后将之前所有中间播报一并收进「工作过程」 */
  finalPhaseStartId?: string
}

/**
 * 将同一人类任务下因中间 end_turn（等待后台子智能体或后台 shell 回调）拆开的续写子轮合并为一个完整任务轮，
 * 避免中间正文被提前当成“历史轮次”折叠隐藏；待最终任务与全部子任务/后台 shell 完成后再统一收拢。
 */
export function mergeContinuationTurns(grouped: GroupedConversation): DisplayTaskTurn[] {
  const merged: DisplayTaskTurn[] = []
  for (const subTurn of grouped.turns) {
    if (!subTurn.length) continue
    const head = subTurn[0]
    const headLocal = parseLocalCommandEvent(head)
    const isContinuationSubTurn =
      head.kind !== 'user' &&
      !headLocal &&
      (head.kind === 'thinking' || head.kind === 'start' || head.kind === 'assistant')
    const prev = merged.at(-1)
    const prevHeadLocal = prev ? parseLocalCommandEvent(prev.head) : null
    const canAttachToPrev =
      Boolean(prev) &&
      isContinuationSubTurn &&
      (!prevHeadLocal || prevHeadLocal.kind === 'caveat')
    if (canAttachToPrev && prev) {
      prev.turn = [...prev.turn, ...subTurn]
      prev.ended = grouped.endedTurns.has(head.id)
      prev.finalPhaseStartId = head.id
      const nextEndTime = grouped.endTimes.get(head.id)
      if (nextEndTime) prev.endTime = nextEndTime
      const nextDur = grouped.endDurations.get(head.id)
      if (typeof nextDur === 'number' && Number.isFinite(nextDur) && nextDur > 0) {
        prev.endDurationMs = (prev.endDurationMs ?? 0) + nextDur
      }
      continue
    }
    merged.push({
      turn: subTurn,
      head,
      ended: grouped.endedTurns.has(head.id),
      endTime: grouped.endTimes.get(head.id),
      endDurationMs: grouped.endDurations.get(head.id),
    })
  }
  return merged
}

export interface BackgroundShellItem {
  key: string
  taskId?: string
  label: string
  command: string
  startedAt?: number
  phase: 'running' | 'completed' | 'failed' | 'stopped'
}

/**
 * 从主会话 .jsonl 记录中追踪后台运行中的 Bash shell（run_in_background / backgroundTaskId），
 * 并在收到对应 <task-notification> 或 TaskStop 回执时自动退出运行态。
 */
export function collectBackgroundShells(records: readonly Event[]): BackgroundShellItem[] {
  const bashStarts = new Map<string, Event>()
  const byTool = new Map<string, BackgroundShellItem>()
  const byTaskId = new Map<string, BackgroundShellItem>()
  for (const ev of records) {
    if (ev.kind === 'start' && ev.name === 'Bash' && ev.tool) {
      bashStarts.set(ev.tool, ev)
      if (ev.background) {
        const startedAt = ev.time ? Date.parse(ev.time) : NaN
        const command = (ev.text || '').replace(/\s+/g, ' ').trim()
        const label = (ev.description || command || '后台 Shell').replace(/\s+/g, ' ').trim()
        const item: BackgroundShellItem = {
          key: ev.tool,
          label,
          command,
          ...(Number.isFinite(startedAt) ? { startedAt } : {}),
          phase: 'running',
        }
        byTool.set(ev.tool, item)
      }
      continue
    }
    if (ev.kind === 'result') {
      if (ev.tool) {
        const existing = byTool.get(ev.tool)
        if (existing) {
          if (ev.backgroundTaskId) {
            existing.taskId = ev.backgroundTaskId
            byTaskId.set(ev.backgroundTaskId, existing)
          }
          if (ev.failed) existing.phase = 'failed'
        } else if (ev.backgroundTaskId && !ev.failed) {
          const startEv = bashStarts.get(ev.tool)
          const startedAt = (startEv?.time ? Date.parse(startEv.time) : NaN) || (ev.time ? Date.parse(ev.time) : NaN)
          const command = (startEv?.text || '').replace(/\s+/g, ' ').trim()
          const label = (startEv?.description || command || '后台 Shell').replace(/\s+/g, ' ').trim()
          const item: BackgroundShellItem = {
            key: ev.tool,
            taskId: ev.backgroundTaskId,
            label,
            command,
            ...(Number.isFinite(startedAt) ? { startedAt } : {}),
            phase: 'running',
          }
          byTool.set(ev.tool, item)
          byTaskId.set(ev.backgroundTaskId, item)
        }
      }
      if (ev.stoppedShellTask && !ev.failed) {
        const stopped = byTaskId.get(ev.stoppedShellTask)
        if (stopped && stopped.phase === 'running') stopped.phase = 'stopped'
      }
      continue
    }
    if (ev.kind === 'shell-notice' && ev.shellNotice) {
      const target =
        (ev.shellNotice.taskId ? byTaskId.get(ev.shellNotice.taskId) : undefined) ??
        (ev.shellNotice.key ? byTool.get(ev.shellNotice.key) : undefined)
      if (target && target.phase === 'running') {
        if (ev.shellNotice.phase === 'completed' || ev.shellNotice.phase === 'failed' || ev.shellNotice.phase === 'stopped') {
          target.phase = ev.shellNotice.phase
        }
      }
      continue
    }
    if (ev.kind === 'agent' && ev.agent?.record === 'notice') {
      const target =
        (ev.agent.taskId ? byTaskId.get(ev.agent.taskId) : undefined) ??
        (ev.agent.key ? byTool.get(ev.agent.key) : undefined)
      if (target && target.phase === 'running') {
        if (ev.agent.phase === 'completed' || ev.agent.phase === 'failed' || ev.agent.phase === 'stopped') {
          target.phase = ev.agent.phase
        }
      }
    }
  }
  return Array.from(byTool.values())
}

export interface PartitionedTurnBlocks {
  collapsible: boolean
  leading: TurnBlock[]
  process: TurnBlock[]
  final: TurnBlock[]
}

function blockHasWork(block: TurnBlock): boolean {
  if (block.type === 'tool-group') return block.items.length > 0
  if (block.type === 'event') return block.event.kind === 'thinking' || block.event.kind === 'start'
  return false
}

function countFailedInBlocks(blocks: TurnBlock[], results: Map<string, Event>): number {
  let failed = 0
  for (const block of blocks) {
    if (block.type === 'tool-group') {
      for (const item of block.items) {
        if (item.tool && results.get(item.tool)?.failed) failed++
      }
    } else if (block.type === 'event' && block.event.kind === 'start') {
      if (block.event.tool && results.get(block.event.tool)?.failed) failed++
    }
  }
  return failed
}

function isEmptyAssistantBlock(block: TurnBlock): boolean {
  return block.type === 'event' && block.event.kind === 'assistant' && block.event.text.trim().length === 0
}

function isFailedToolBlock(block: TurnBlock, results: Map<string, Event>): boolean {
  if (block.type === 'event' && block.event.kind === 'start') {
    return Boolean(block.event.tool && results.get(block.event.tool)?.failed)
  }
  if (block.type === 'tool-group' && block.items.length > 0) {
    const last = block.items[block.items.length - 1]
    return Boolean(last.tool && results.get(last.tool)?.failed)
  }
  return false
}

/**
 * 将一轮对话按「用户输入前缀 / 可折叠工作过程（思考、工具、中间说明）/ 最终答复正文」切分。
 * - 纯问答（无思考且无工具）或纯命令轮次不生成折叠块。
 * - 最终答复之前的全部思考、工具和中间过渡性说明归入 process；末尾连续最终答复（及末尾 notice）留在外层。
 * - 无最终答复的多步过程轮次（如自动压缩切分、中断或纯工具/思考轮次）：
 *   - 若未以失败工具收尾（例如中途 grep 返回非零退出码后仍继续执行），整段过程可折叠并在摘要栏标红提示失败项；
 *   - 若以失败工具收尾且此前已有 >=2 步过程，仅折叠前置中间过程、将末尾失败工具留在外层以便直接排查；
 *   - 极短的失败轮次保持展开，避免隐藏报错信息。
 */
export function partitionTurnBlocks(
  blocks: TurnBlock[],
  results: Map<string, Event>,
  finalPhaseStartId?: string,
): PartitionedTurnBlocks {
  if (!blocks.some(blockHasWork) && !finalPhaseStartId) {
    return { collapsible: false, leading: blocks, process: [], final: [] }
  }
  const bodyStart = blocks.findIndex(
    b =>
      b.type === 'tool-group' ||
      (b.type === 'event' && (b.event.kind === 'thinking' || b.event.kind === 'start' || b.event.kind === 'assistant')),
  )
  if (bodyStart < 0) {
    return { collapsible: false, leading: blocks, process: [], final: [] }
  }
  const leading = blocks.slice(0, bodyStart)
  const body = blocks.slice(bodyStart)

  // 从末尾向前收集最终答复（连续的非空 assistant；忽略末尾空白 assistant、notice 与 command-divider）；
  // 遇到多段续写的最后子轮边界（finalPhaseStartId）或已有正式最终回复前的 thinkingSummary 时停止，
  // 确保等待子智能体/后台任务期间的所有中间进度播报一并折入「工作过程」。
  let splitIdx = body.length
  let sawFinalAssistant = false
  let sawNonSummaryFinal = false
  while (splitIdx > 0) {
    if (sawFinalAssistant && finalPhaseStartId && splitIdx < body.length && blocksContainEvent([body[splitIdx]], finalPhaseStartId)) {
      break
    }
    const candidate = body[splitIdx - 1]
    if (candidate.type === 'event' && candidate.event.kind === 'assistant' && candidate.event.text.trim().length > 0) {
      if (sawNonSummaryFinal && candidate.event.thinkingSummary) {
        break
      }
      sawFinalAssistant = true
      if (!candidate.event.thinkingSummary) sawNonSummaryFinal = true
      splitIdx--
      continue
    }
    if (
      !sawFinalAssistant &&
      (isEmptyAssistantBlock(candidate) ||
        candidate.type === 'command-divider' ||
        (candidate.type === 'event' && candidate.event.kind === 'notice'))
    ) {
      splitIdx--
      continue
    }
    break
  }

  if (sawFinalAssistant && splitIdx > 0) {
    const process = body.slice(0, splitIdx)
    const final = body.slice(splitIdx)
    if (process.some(blockHasWork) || Boolean(finalPhaseStartId)) {
      return { collapsible: true, leading, process, final }
    }
  }

  // 无最终答复的纯工具/思考轮次（含自动压缩切轮或中断前的多步调试过程）
  if (!sawFinalAssistant) {
    const process = body.slice(0, splitIdx)
    const final = body.slice(splitIdx)
    if (process.length >= 2 && process.some(blockHasWork)) {
      const failed = countFailedInBlocks(process, results)
      if (failed === 0) {
        return { collapsible: true, leading, process, final }
      }
      const lastMeaningfulIdx = process.length - 1
      if (!isFailedToolBlock(process[lastMeaningfulIdx], results)) {
        return { collapsible: true, leading, process, final }
      }
      const prior = process.slice(0, lastMeaningfulIdx)
      if (prior.length >= 2 && prior.some(blockHasWork)) {
        return { collapsible: true, leading, process: prior, final: body.slice(lastMeaningfulIdx) }
      }
    }
  }

  return { collapsible: false, leading: blocks, process: [], final: [] }
}

export function blocksContainEvent(blocks: TurnBlock[], eventId: string | undefined): boolean {
  if (!eventId) return false
  for (const block of blocks) {
    if (block.type === 'event' && block.event.id === eventId) return true
    if (block.type === 'tool-group' && block.items.some(item => item.id === eventId)) return true
    if (block.type === 'command-divider' && block.events.some(ev => ev.id === eventId)) return true
  }
  return false
}

export interface WorkProcessSummary {
  thinkingCount: number
  narrationCount: number
  reads: number
  searches: number
  edits: number
  commands: number
  agents: number
  otherTools: number
  totalTools: number
  failedCount: number
  durationMs: number
  headline: string
  durationLabel: string
}

const READ_TOOLS = new Set(['Read'])
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'ToolSearch', 'LSP', 'WebSearch', 'WebFetch'])
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const COMMAND_TOOLS = new Set(['Bash'])
const AGENT_TOOLS = new Set(['Agent', 'Task'])

export interface ParsedLiveStatus {
  label: string
  tokens?: string
  thought?: string
}

/**
 * 清洗 Claude Code 终端原生活动状态文案（如 `· Germinating... (14m 57s · ↓ 46.6k tokens · thought for 1s)`）：
 * 去掉前导符号（UI 已有三点动效）和括号内重复耗时，提取可复用的 token 指标，避免同屏出现多重计时器。
 */
export function parseLiveStatusText(raw?: string): ParsedLiveStatus {
  const cleaned = (raw || '').trim().replace(/^[✻✽✢✶✳∗·∴]+\s*/u, '').trim()
  if (!cleaned) return { label: '' }
  let label = cleaned
  let tokens: string | undefined
  let thought: string | undefined
  const parenMatch = /\s*\(([^()]*)\)\s*$/.exec(cleaned)
  if (parenMatch) {
    const inside = parenMatch[1]
    const segments = inside.split(/\s*[·•]\s*/).map(s => s.trim()).filter(Boolean)
    const kept: string[] = []
    for (const seg of segments) {
      const tok = /(?:[↓↑]\s*)?\d+(?:\.\d+)?\s*[kKmM]?\s*tokens?\b/i.exec(seg)
      if (tok) {
        tokens = tok[0].replace(/\s*tokens?\b/i, '').replace(/\s+/g, ' ').trim()
        continue
      }
      if (/^thought\s+for\s+/i.test(seg)) {
        thought = seg
        continue
      }
      // 跳过纯耗时片段（例如 14m 57s / 8m 2s / 12s… / 1h 2m）
      if (/^(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+(?:\.\d+)?\s*s(?:\.\.\.|…)?$/i.test(seg) || /^\d+\s*[hm](?:\.\.\.|…)?$/i.test(seg)) {
        continue
      }
      kept.push(seg)
    }
    const base = cleaned.slice(0, parenMatch.index).trim()
    label = kept.length > 0 ? `${base} (${kept.join(' · ')})` : base
  }
  return {
    label: label || cleaned,
    ...(tokens ? { tokens } : {}),
    ...(thought ? { thought } : {}),
  }
}

export function formatWorkDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 500) return ''
  const totalSec = ms / 1000
  if (totalSec < 60) {
    return totalSec < 10 ? `${totalSec.toFixed(1)} 秒` : `${Math.round(totalSec)} 秒`
  }
  const mins = Math.floor(totalSec / 60)
  const secs = Math.round(totalSec % 60)
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`
}

export function summarizeWorkProcess(
  processBlocks: TurnBlock[],
  results: Map<string, Event>,
  endTime?: string,
): WorkProcessSummary {
  let thinkingCount = 0
  let narrationCount = 0
  let reads = 0
  let searches = 0
  let edits = 0
  let commands = 0
  let agents = 0
  let otherTools = 0
  let failedCount = 0
  let minStart = Infinity
  let maxEnd = -Infinity

  const touchTime = (iso?: string) => {
    if (!iso) return
    const ts = Date.parse(iso)
    if (!Number.isFinite(ts)) return
    if (ts < minStart) minStart = ts
    if (ts > maxEnd) maxEnd = ts
  }

  const visitTool = (event: Event) => {
    touchTime(event.time)
    const name = event.name || ''
    if (READ_TOOLS.has(name)) reads++
    else if (SEARCH_TOOLS.has(name)) searches++
    else if (EDIT_TOOLS.has(name)) edits++
    else if (COMMAND_TOOLS.has(name)) commands++
    else if (AGENT_TOOLS.has(name)) agents++
    else otherTools++
    const res = event.tool ? results.get(event.tool) : undefined
    if (res) {
      if (res.failed) failedCount++
      touchTime(res.time)
    }
  }

  for (const block of processBlocks) {
    if (block.type === 'tool-group') {
      for (const item of block.items) visitTool(item)
    } else if (block.type === 'event') {
      const ev = block.event
      touchTime(ev.time)
      if (ev.kind === 'thinking') thinkingCount++
      else if (ev.kind === 'start') visitTool(ev)
      else if (ev.kind === 'assistant' && ev.text.trim()) narrationCount++
    }
  }

  if (endTime) touchTime(endTime)

  const totalTools = reads + searches + edits + commands + agents + otherTools
  const durationMs = Number.isFinite(minStart) && Number.isFinite(maxEnd) && maxEnd >= minStart ? maxEnd - minStart : NaN
  const durationLabel = formatWorkDuration(durationMs)

  const parts: string[] = []
  if (thinkingCount > 0) parts.push(`思考 ${thinkingCount} 次`)
  const toolParts: string[] = []
  if (reads > 0) toolParts.push(`读取 ${reads}`)
  if (searches > 0) toolParts.push(`搜索 ${searches}`)
  if (edits > 0) toolParts.push(`修改 ${edits}`)
  if (commands > 0) toolParts.push(`命令 ${commands}`)
  if (agents > 0) toolParts.push(`子任务 ${agents}`)
  if (otherTools > 0) toolParts.push(`工具 ${otherTools}`)

  if (toolParts.length <= 3) {
    parts.push(...toolParts)
  } else {
    parts.push(`执行 ${totalTools} 步工具`)
    if (edits > 0) parts.push(`修改 ${edits} 处`)
  }
  if (parts.length === 0 && narrationCount > 0) {
    parts.push(`${narrationCount} 段中间说明`)
  }

  const headline = parts.join(' · ') || '工作过程'

  return {
    thinkingCount,
    narrationCount,
    reads,
    searches,
    edits,
    commands,
    agents,
    otherTools,
    totalTools,
    failedCount,
    durationMs,
    headline,
    durationLabel,
  }
}

export interface TurnStats {
  finishedAt: number
  durationMs: number
  totalTokens: number
}

export function computeTurnStats(
  turn: Event[],
  results: Map<string, Event>,
  endTime?: string,
  endDurationMs?: number,
): TurnStats | undefined {
  let minTs = Infinity
  let maxTs = -Infinity
  const touch = (iso?: string) => {
    if (!iso) return
    const ts = Date.parse(iso)
    if (!Number.isFinite(ts)) return
    if (ts < minTs) minTs = ts
    if (ts > maxTs) maxTs = ts
  }
  const seenMsgs = new Set<string>()
  let totalTokens = 0
  let hasAssistantOrWork = false
  for (const e of turn) {
    touch(e.time)
    if (e.kind === 'assistant' || e.kind === 'thinking' || e.kind === 'start') hasAssistantOrWork = true
    if (e.tool) {
      const res = results.get(e.tool)
      if (res) touch(res.time)
    }
    if (e.usage) {
      const key = e.usage.messageId || e.id
      if (!seenMsgs.has(key)) {
        seenMsgs.add(key)
        totalTokens +=
          (e.usage.input || 0) +
          (e.usage.output || 0) +
          (e.usage.cacheCreate || 0) +
          (e.usage.cacheRead || 0)
      }
    }
  }
  if (!hasAssistantOrWork) return undefined
  if (endTime) touch(endTime)
  const finishedAt = Number.isFinite(maxTs) ? maxTs : 0
  const durationMs =
    typeof endDurationMs === 'number' && Number.isFinite(endDurationMs) && endDurationMs > 0
      ? endDurationMs
      : Number.isFinite(minTs) && Number.isFinite(maxTs) && maxTs > minTs
        ? maxTs - minTs
        : 0
  if (!finishedAt && !durationMs && !totalTokens) return undefined
  return { finishedAt, durationMs, totalTokens }
}

export function formatTurnStats(stats: TurnStats, now = Date.now()): string {
  const parts: string[] = []
  if (stats.finishedAt > 0) {
    const d = new Date(stats.finishedAt)
    const cur = new Date(now)
    const sameDay =
      d.getFullYear() === cur.getFullYear() &&
      d.getMonth() === cur.getMonth() &&
      d.getDate() === cur.getDate()
    const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    parts.push(
      sameDay
        ? hm
        : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`,
    )
  }
  if (stats.totalTokens > 0) {
    const tok =
      stats.totalTokens >= 1_000_000
        ? `${(stats.totalTokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
        : stats.totalTokens >= 1_000
          ? `${(stats.totalTokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`
          : String(stats.totalTokens)
    parts.push(`消耗 ${tok} tokens`)
  }
  return parts.join(' · ')
}
