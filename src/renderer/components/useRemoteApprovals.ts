import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApprovalAction, ControlTarget, RemoteApprovalItem } from '../../shared/sessionControls'

/**
 * 订阅并轮询远端 `.ttmux/approvals` 审批收件箱（由 PermissionRequest Hook 写入）。
 * 提升到会话/终端公共层后，统一停靠在输入框正上方，避免藏在聊天滚动区里被遗漏。
 */
export function useRemoteApprovals(
  target: ControlTarget | undefined,
  active: boolean,
  isApprovalActivity: boolean,
) {
  const [approvals, setApprovals] = useState<RemoteApprovalItem[]>([])
  const seqRef = useRef(0)
  const countRef = useRef(0)
  countRef.current = approvals.length

  const refresh = useCallback(async (): Promise<number> => {
    const seq = ++seqRef.current
    if (!target || !window.ttmuxSessionControls) {
      setApprovals([])
      return 0
    }
    try {
      const reply = await window.ttmuxSessionControls(target, { op: 'approval-read' })
      if (seq !== seqRef.current) return countRef.current
      if (Array.isArray(reply.approvals)) {
        setApprovals(reply.approvals)
        return reply.approvals.length
      }
    } catch {
      /* 远端未启用审批收件箱或瞬断时保持原降级逻辑 */
    }
    return countRef.current
  }, [target])

  useEffect(() => {
    if (!target || !active) {
      seqRef.current++
      setApprovals([])
      return
    }
    void refresh()
  }, [target, active, refresh])

  useEffect(() => {
    if (!target || !active) {
      seqRef.current++
      setApprovals([])
      return
    }
    if (isApprovalActivity) {
      let cancelled = false
      const timers: ReturnType<typeof setTimeout>[] = []
      const poll = async () => {
        if (cancelled) return
        const count = await refresh()
        if (cancelled || count > 0) return
        for (const delay of [350, 1000, 2000]) {
          timers.push(setTimeout(() => {
            if (!cancelled && countRef.current === 0) void refresh()
          }, delay))
        }
      }
      void poll()
      return () => {
        cancelled = true
        for (const t of timers) clearTimeout(t)
      }
    }
    if (countRef.current > 0) {
      void refresh()
    }
  }, [target, active, isApprovalActivity, refresh])

  useEffect(() => {
    if (!target || !active || !window.ttmux?.remote?.onApprovalsChanged) return
    return window.ttmux.remote.onApprovalsChanged(changedId => {
      if (changedId === target.id) void refresh()
    })
  }, [target, active, refresh])

  const respond = useCallback(async (requestId: string, action: ApprovalAction, reason?: string) => {
    if (!target || !window.ttmuxSessionControls) return '远端连接已失效'
    try {
      const reply = await window.ttmuxSessionControls(target, { op: 'approval-respond', requestId, action, reason })
      if (reply.reason) return reply.reason
      setApprovals(list => list.filter(item => item.id !== requestId))
      return undefined
    } catch {
      return '审批提交失败，请重试或在终端处理'
    }
  }, [target])

  return { approvals, respond, refresh }
}
