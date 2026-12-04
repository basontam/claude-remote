import React, { useEffect, useState } from 'react'

interface UsageSnapshot {
  timestamp: number
  contextTokens: number
  outputTokens: number
  cacheReadTokens: number
  costUsd: number | null
  toolName: string | null
}

interface ClaudeState {
  sessionId: string | null
  contextTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  contextLimit: number
  hookContextWindowSize?: number
  hookUsedPercentage?: number
  hookCostUsd?: number
  model: string | null
  toolUseCount: number
}

interface Props {
  paneId: number | null
}

export default function ContextLedger({ paneId }: Props) {
  const [history, setHistory] = useState<UsageSnapshot[]>([])
  const [state, setState] = useState<ClaudeState | null>(null)

  // Load history on mount and periodically
  useEffect(() => {
    if (paneId == null) return
    const load = () => {
      window.ttmux?.claude?.usageHistory?.(paneId).then((h: UsageSnapshot[]) => {
        if (h) setHistory(h)
      })
    }
    load()
    const timer = setInterval(load, 3000)
    return () => clearInterval(timer)
  }, [paneId])

  // Subscribe to live state
  useEffect(() => {
    if (!window.ttmux?.claude?.onUpdate) return
    const handler = (states: Record<number, ClaudeState>) => {
      if (paneId != null && states[paneId]) {
        setState(states[paneId] as any)
      }
    }
    const unsub = window.ttmux.claude.onUpdate(handler)
    return unsub
  }, [paneId])

  useEffect(() => {
    if (paneId == null) return
    window.ttmux?.claude?.state(paneId).then((s: any) => {
      if (s) setState(s)
    })
  }, [paneId])

  if (!state?.sessionId) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="text-center text-xs text-text-muted p-4">
          <div className="text-2xl mb-2 opacity-30">📊</div>
          <div>暂无活动会话</div>
          <div className="text-text-placeholder mt-1">运行 Claude 会话时会显示用量数据</div>
        </div>
      </div>
    )
  }

  const ctxLimit = state.hookContextWindowSize || state.contextLimit
  const ctxUsed = state.hookUsedPercentage != null
    ? state.hookUsedPercentage
    : (ctxLimit > 0 ? (state.contextTokens / ctxLimit) * 100 : 0)

  return (
    <div className="h-full flex flex-col bg-term-bg">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-border-subtle bg-sidebar-bg">
        <span className="text-xs text-text-muted font-medium uppercase tracking-wider">用量概览</span>
        {state.hookCostUsd != null && (
          <span className="text-xs text-yellow-300 font-mono">${state.hookCostUsd.toFixed(3)}</span>
        )}
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-2 gap-2 p-3 border-b border-border-subtle">
        <StatCard label="上下文" value={formatTokens(state.contextTokens)} sub={`已用 ${ctxUsed.toFixed(0)}%，上限 ${formatTokens(ctxLimit)}`} color="text-blue-400" />
        <StatCard label="输出" value={formatTokens(state.outputTokens)} sub="累计" color="text-green-400" />
        <StatCard label="缓存读取" value={formatTokens(state.cacheReadTokens)} sub="节省的输入" color="text-purple-400" />
        <StatCard label="工具调用" value={String(state.toolUseCount)} sub="总计" color="text-orange-400" />
      </div>

      {/* Context usage bar */}
      <div className="px-3 py-2 border-b border-border-subtle">
        <div className="flex items-center justify-between text-[10px] text-text-muted mb-1">
          <span>上下文窗口</span>
          <span>{ctxUsed.toFixed(1)}%</span>
        </div>
        <div className="h-2 bg-surface rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-500 ${
              ctxUsed > 90 ? 'bg-red-500' : ctxUsed > 70 ? 'bg-yellow-500' : 'bg-green-500'
            }`}
            style={{ width: `${Math.min(100, ctxUsed)}%` }}
          />
        </div>
      </div>

      {/* SVG Chart */}
      <div className="flex-1 overflow-hidden p-3">
        <div className="text-[10px] text-text-muted mb-1">Token 用量趋势</div>
        <UsageChart history={history} />
      </div>

      {/* Model info */}
      <div className="px-3 py-2 border-t border-border-subtle text-[10px] text-text-placeholder flex items-center justify-between">
        <span>{state.model || '未知模型'}</span>
        <span>{state.sessionId?.slice(0, 8)}</span>
      </div>
    </div>
  )
}

function StatCard({ label, value, sub, color }: { label: string; value: string; sub: string; color: string }) {
  return (
    <div className="bg-surface rounded-md p-2">
      <div className="text-[10px] text-text-muted">{label}</div>
      <div className={`text-sm font-mono font-semibold ${color}`}>{value}</div>
      <div className="text-[9px] text-text-placeholder">{sub}</div>
    </div>
  )
}

function UsageChart({ history }: { history: UsageSnapshot[] }) {
  if (history.length < 2) {
    return (
      <div className="h-full flex items-center justify-center text-[10px] text-text-placeholder">
        正在收集用量数据…
      </div>
    )
  }

  const W = 300
  const H = 100
  const padding = { top: 5, right: 5, bottom: 5, left: 5 }
  const chartW = W - padding.left - padding.right
  const chartH = H - padding.top - padding.bottom

  const maxCtx = Math.max(...history.map(h => h.contextTokens), 1)
  const maxOut = Math.max(...history.map(h => h.outputTokens), 1)
  const maxVal = Math.max(maxCtx, maxOut)

  const ctxPoints = history.map((h, i) => {
    const x = padding.left + (i / (history.length - 1)) * chartW
    const y = padding.top + chartH - (h.contextTokens / maxVal) * chartH
    return `${x},${y}`
  }).join(' ')

  const outPoints = history.map((h, i) => {
    const x = padding.left + (i / (history.length - 1)) * chartW
    const y = padding.top + chartH - (h.outputTokens / maxVal) * chartH
    return `${x},${y}`
  }).join(' ')

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-full" preserveAspectRatio="none">
      {/* Grid lines */}
      {[0.25, 0.5, 0.75].map(ratio => (
        <line
          key={ratio}
          x1={padding.left}
          y1={padding.top + chartH * (1 - ratio)}
          x2={W - padding.right}
          y2={padding.top + chartH * (1 - ratio)}
          stroke="currentColor"
          className="text-border-subtle"
          strokeWidth="0.5"
          strokeDasharray="2,2"
        />
      ))}
      {/* Context tokens line */}
      <polyline
        points={ctxPoints}
        fill="none"
        stroke="#60a5fa"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {/* Output tokens line */}
      <polyline
        points={outPoints}
        fill="none"
        stroke="#4ade80"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}
