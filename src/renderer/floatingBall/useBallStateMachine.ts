import { useEffect, useRef, useState } from 'react'

/**
 * B2：悬浮球（桌宠）状态机。
 *
 * 设计要点：所有输入信号都来自已有数据源 —— claudeMonitor 每秒广播的 ClaudeState
 * 与主进程的事件队列，本 hook 不新增任何采集逻辑。
 *
 *   idle ──检测到活动──→ working ──收到审批──→ waiting ──用户响应──→ working
 *     ↑                     │                    │
 *     └──静默 IDLE_DELAY─────┴── error/done ──→ alert / celebrate（短暂后回落）
 *
 * 优先级：waiting（有人等你） > alert（出错了） > celebrate > working > idle
 */

export type BallState = 'idle' | 'working' | 'waiting' | 'alert' | 'celebrate'

export interface SessionLike {
  sessionId?: string | null
  model?: string | null
  isWorking?: boolean
  currentTool?: string | null
  outputTokens?: number
  contextTokens: number
  contextLimit: number
  hookUsedPercentage?: number | null
  todos?: { content: string; status: string }[]
}

export interface BallEventLike {
  id: number
  type: 'error' | 'done' | 'attention'
  paneId: number
  project?: string
  agent?: string
  approvalId?: number
  title: string
  detail?: string
  timestamp: number
}

interface Options {
  states: Record<number, SessionLike>
  approvalCount: number
  events: BallEventLike[]
}

/** 瞬时状态（alert/celebrate）的展示时长 */
const TRANSIENT_MS = 3000
/** 无活动多久之后回落到 idle */
const IDLE_DELAY_MS = 30000

export function useBallStateMachine({ states, approvalCount, events }: Options) {
  const [state, setState] = useState<BallState>('idle')
  const [intensity, setIntensity] = useState(0)

  // 最近一次检测到 agent 活动的时刻
  const lastActivityRef = useRef(0)
  // 输出 token 采样，用于估算"忙碌程度"
  const tokenSamplesRef = useRef<Array<{ t: number; tokens: number }>>([])
  // 瞬时状态到期时间
  const transientRef = useRef<{ kind: 'alert' | 'celebrate'; until: number } | null>(null)
  const seenEventIdRef = useRef<number>(0)

  // 采集活动信号与 token 速率
  useEffect(() => {
    const sessions = Object.values(states).filter(s => s?.sessionId)
    const active = sessions.some(s => s.isWorking || s.currentTool)
    const now = Date.now()
    if (active) lastActivityRef.current = now

    const totalOutput = sessions.reduce((sum, s) => sum + (s.outputTokens || 0), 0)
    const samples = tokenSamplesRef.current
    samples.push({ t: now, tokens: totalOutput })
    // 只保留最近 10 秒
    while (samples.length > 0 && now - samples[0].t > 10000) samples.shift()
    if (samples.length >= 2) {
      const first = samples[0]
      const last = samples[samples.length - 1]
      const dtSec = Math.max(0.001, (last.t - first.t) / 1000)
      const rate = Math.max(0, (last.tokens - first.tokens) / dtSec)   // tokens/s
      // 归一化：约 60 tokens/s 视为满强度（经验值，够驱动动画差异）
      const norm = Math.max(0, Math.min(1, rate / 60))
      setIntensity(prev => prev + (norm - prev) * 0.3)   // 平滑，避免动画抖动
    } else if (!active) {
      setIntensity(prev => prev * 0.8)
    }
  }, [states])

  // 新事件 → 触发瞬时状态
  useEffect(() => {
    if (!events || events.length === 0) return
    const latest = events[events.length - 1]
    if (!latest || latest.id <= seenEventIdRef.current) return
    seenEventIdRef.current = latest.id
    transientRef.current = {
      kind: latest.type === 'error' ? 'alert' : 'celebrate',
      until: Date.now() + TRANSIENT_MS,
    }
  }, [events])

  // 状态判定循环（4Hz 足够，动画本身由 rAF 驱动）
  useEffect(() => {
    const decide = () => {
      const now = Date.now()

      // 1. 有人等审批 —— 最高优先级
      if (approvalCount > 0) { setState('waiting'); return }

      // 2. 瞬时状态未过期
      const tr = transientRef.current
      if (tr && now < tr.until) { setState(tr.kind); return }
      if (tr && now >= tr.until) transientRef.current = null

      // 3. 正在工作
      const sessions = Object.values(states).filter(s => s?.sessionId)
      if (sessions.some(s => s.isWorking || s.currentTool)) { setState('working'); return }

      // 4. 刚刚还在动 → 维持 working 一段时间，避免频繁跳变
      if (lastActivityRef.current > 0 && now - lastActivityRef.current < IDLE_DELAY_MS) {
        setState('working'); return
      }

      setState('idle')
    }
    decide()
    const timer = setInterval(decide, 250)
    return () => clearInterval(timer)
  }, [states, approvalCount, events])

  return { state, intensity }
}
