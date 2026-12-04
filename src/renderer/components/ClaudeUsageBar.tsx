import React, { useEffect, useRef, useState } from 'react'

import { contextPercent } from '../floatingBall/contextPercent'

interface ClaudeState {
  sessionId: string | null
  jsonlPath: string | null
  model: string | null
  isWorking: boolean
  currentTool: string | null
  toolUseCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  contextTokens: number
  contextLimit: number
  hookContextWindowSize?: number
  hookUsedPercentage?: number
  hookCostUsd?: number
  todos: { content: string; status: string }[]
  gitBranch: string | null
  source?: 'local' | 'remote'
  host?: string
  remoteContext?: { tokens: number | null; capacity: number | null }
  rateLimits?: {
    fiveHour?: { usedPct: number; resetsAt: number | null }
    sevenDay?: { usedPct: number; resetsAt: number | null }
  }
}

interface Props {
  paneId: number | null
  ptyId: number | null
  cwd: string
}

export default function ClaudeUsageBar({ paneId, ptyId, cwd }: Props) {
  const [state, setState] = useState<ClaudeState | null>(null)
  const stateRef = useRef<ClaudeState | null>(null)
  const pushVersion = useRef(0)
  stateRef.current = state

  // 只有当前 pane 的 PTY 子进程树里确实运行了 Agent，才绑定会话监控。
  useEffect(() => {
    stateRef.current = null
    setState(null)
    if (paneId == null || ptyId == null || !cwd || !window.ttmux?.pty?.isAgentRunning) {
      setState(null)
      return
    }
    let cancelled = false
    let checking = false
    let monitorBound = false

    const refresh = async () => {
      if (cancelled || checking) return
      checking = true
      try {
        const agentRunning = await window.ttmux.pty.isAgentRunning(ptyId)
        if (cancelled) return
        if (!agentRunning) {
          // 只回收本 pane 自己绑定过的本地 monitor；远端（SSH）会话的状态来自
          // claude:update 广播，这里不能清空，否则每秒都会把远端用量抹掉
          if (monitorBound) {
            monitorBound = false
            await window.ttmux.claude.unbind(paneId)
            if (!cancelled) setState(null)
            return
          }
          // 远端会话：ssh 等远程启动器已经退出 → 立即解绑，避免退出 ssh 后旧用量挂 30 分钟
          if (stateRef.current?.source === 'remote' && window.ttmux.pty.isRemoteLaunched) {
            const alive = await window.ttmux.pty.isRemoteLaunched(ptyId)
            if (!alive && !cancelled) await window.ttmux.claude.unbind(paneId)
          }
          return
        }

        await window.ttmux.claude.bind(paneId, cwd)
        monitorBound = true
        const version = pushVersion.current
        const next = await window.ttmux.claude.state(paneId)
        if (!cancelled && version === pushVersion.current) setState(next?.sessionId ? next as ClaudeState : null)
      } catch {
        if (!cancelled) setState(null)
      } finally {
        checking = false
      }
    }

    refresh()
    const timer = window.setInterval(refresh, 1000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      if (monitorBound) {
        monitorBound = false
        window.ttmux.claude.unbind(paneId).catch(() => {})
      }
    }
  }, [paneId, ptyId, cwd])

  // 订阅推送更新
  useEffect(() => {
    if (!window.ttmux?.claude?.onUpdate) return
    const handler = (states: Record<number, ClaudeState>) => {
      if (paneId != null) {
        ++pushVersion.current
        setState(states[paneId]?.sessionId ? states[paneId] : null)
      }
    }
    const unsub = window.ttmux.claude.onUpdate(handler)
    return unsub
  }, [paneId])

  if (!state || !state.sessionId) {
    return null  // 没有 Claude 会话，不显示
  }

  const totalOutput = state.outputTokens
  const ctxPct = contextPercent(state)
  const ctxRatio = (ctxPct ?? 0) / 100
  const ctxLimit = state.source === 'remote' ? state.remoteContext?.capacity : state.hookContextWindowSize || state.contextLimit
  const ctxTokens = state.source === 'remote' ? state.remoteContext?.tokens : state.contextTokens
  const ctxDetail = (ctxTokens?.toLocaleString() ?? '—')+' / '+(ctxLimit?.toLocaleString() ?? '—')+' tokens'

  const ctxColor = ctxRatio > 0.9 ? 'text-red-400' : ctxRatio > 0.7 ? 'text-yellow-400' : 'text-green-400'
  const barFilled = Math.max(0, Math.min(10, Math.round(ctxRatio * 10)))

  const todoProgress = state.todos.length > 0
    ? `${state.todos.filter(t => t.status === 'completed').length}/${state.todos.length}`
    : null

  return (
    <div className="h-6 flex items-center gap-3 px-3 bg-surface border-t border-border-subtle text-[11px] text-text-muted select-none cursor-default">
      {/* Claude 模型 */}
      {state.model && (
        <span className="flex items-center gap-1">
          <span className="text-accent">●</span>
          <span>{shortenModel(state.model)}</span>
        </span>
      )}

      {/* 远端会话：主机名 */}
      {state.host && (
        <span className="text-text-muted" title="经 SSH 回传的远端会话">@{state.host}</span>
      )}

      {/* 上下文使用 */}
      <span className={`flex items-center gap-1 ${ctxPct == null ? 'text-text-muted' : ctxColor}`} title={ctxDetail}>
        <span className="inline-flex items-center gap-px">
          <span className="text-[10px]">[</span>
          <span className="inline-block h-2.5 rounded-sm bg-current" style={{ width: `${barFilled * 6}px` }} />
          <span className="inline-block h-2.5 rounded-sm bg-current opacity-25" style={{ width: `${(10 - barFilled) * 6}px` }} />
          <span className="text-[10px]">]</span>
        </span>
        <span>{ctxPct == null ? '上下文待回传' : ctxPct+'%'}</span>
      </span>

      {/* 总输出 tokens */}
      <span title={`上下文 ${ctxDetail}\n累计输出 ${state.outputTokens.toLocaleString()}\n缓存读取 ${state.cacheReadTokens.toLocaleString()}\n缓存创建 ${state.cacheCreationTokens.toLocaleString()}`}>
        Out {formatTokens(totalOutput)}
      </span>

      {/* 当前工具 */}
      {state.currentTool && (
        <span className="text-blue-400">⚙ {state.currentTool}</span>
      )}

      {/* Todo 进度 */}
      {todoProgress && (
        <span className="text-purple-400">✓ {todoProgress}</span>
      )}

      {/* Cost */}
      {state.hookCostUsd != null && (
        <span className="text-yellow-300">${state.hookCostUsd.toFixed(2)}</span>
      )}

      {/* 账号级配额（仅远端回传时有） */}
      {state.rateLimits?.fiveHour && (
        <span
          className={state.rateLimits.fiveHour.usedPct > 90 ? 'text-red-400' : state.rateLimits.fiveHour.usedPct > 70 ? 'text-yellow-400' : 'text-text-muted'}
          title={`5 小时窗口已用 ${state.rateLimits.fiveHour.usedPct.toFixed(0)}%${state.rateLimits.sevenDay ? `\n7 天窗口已用 ${state.rateLimits.sevenDay.usedPct.toFixed(0)}%` : ''}`}
        >
          5h {state.rateLimits.fiveHour.usedPct.toFixed(0)}%
        </span>
      )}

      {/* Session ID (短) */}
      <span className="ml-auto text-text-placeholder truncate" title={state.jsonlPath || ''}>
        {state.sessionId?.slice(0, 8)}
      </span>
    </div>
  )
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function shortenModel(m: string): string {
  // claude-opus-4-6 → opus-4-6
  return m.replace(/^claude-/, '').replace(/\[1m\]/, '·1M')
}


