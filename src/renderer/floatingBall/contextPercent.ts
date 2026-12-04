interface ContextState {
  source?: 'local' | 'remote'
  hookUsedPercentage?: number | null
  hookContextWindowSize?: number
  contextTokens: number
  contextLimit: number
}

export function rawContextPercent(state?: ContextState | null): number | null {
  if (!state) return null
  let value = state.hookUsedPercentage
  if (value == null) {
    const limit = state.hookContextWindowSize || state.contextLimit
    if (state.source === 'remote' || !limit || !state.contextTokens) return null
    value = state.contextTokens * 100 / limit
  }
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
}

export function contextPercent(state?: ContextState | null): number | null {
  const n=rawContextPercent(state)
  if(n==null)return null
  // 显示整数沿用远端状态行的半偶舍入，水位和配色使用原始值。
  const floor = Math.floor(n)
  return n - floor === .5 && floor % 2 === 0 ? floor : Math.round(n)
}
