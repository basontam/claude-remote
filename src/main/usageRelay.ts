// 远端用量带内回传 —— 纯逻辑（不 import electron，便于单测）
// 协议见 src/main/usageRelay.ts
import type { ClaudeState } from './claudeMonitor'
import { controlUsage, knownPermissionMode, quotaSample } from '../shared/sessionControls'

export const MAX_RELAY_JSON = 8192

type RemoteContext = NonNullable<ClaudeState['remoteContext']>

export function updateRemoteContext(state: ClaudeState, next: RemoteContext, preferEqual = false) {
  const at = state.remoteContext?.sampledAt
  if (at != null && (next.sampledAt == null || next.sampledAt < at ||
      (next.sampledAt === at && !preferEqual))) return
  state.remoteContext = next
  state.hookUsedPercentage = next.percent ?? undefined
  state.hookContextWindowSize = next.capacity ?? undefined
  state.contextLimit = next.capacity ?? 0
  state.contextTokens = next.tokens ?? 0
}

export interface RelayLimit { used_pct: number | null; resets_at: number | null }

export interface RelayPayload {
  v: 1
  kind: 'status' | 'prompt' | 'pre_tool' | 'post_tool' | 'stop' | 'approval'
  sid: string
  host: string
  cwd: string
  ts: number
  model?: string
  effort?: string
  mode?: string
  sample_ts?: number
  ctx_ts?: number
  status_ctx?: RelayPayload['ctx']
  connection?: string
  ctx?: {
    used_pct: number | null; size: number | null
    input: number | null; cache_create: number | null; cache_read: number | null
    out_total: number | null
  }
  cost?: number | null
  limits?: { five_hour?: RelayLimit; seven_day?: RelayLimit }
  tool?: string
  todos?: { content: string; status: string }[]
}

const KINDS = new Set(['status', 'prompt', 'pre_tool', 'post_tool', 'stop', 'approval'])

function cleanStr(v: unknown, max: number): string {
  if (typeof v !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max)
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function nonneg(v: unknown): number | null {
  const n = num(v)
  return n != null && n >= 0 ? n : null
}

function pct(v: unknown): number | null {
  const n = num(v)
  return n == null ? null : Math.max(0, Math.min(100, n))
}

function limit(v: unknown): RelayLimit | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  return { used_pct: pct(o.used_pct), resets_at: nonneg(o.resets_at) }
}

export function parseRelayPayload(json: string): RelayPayload | null {
  if (typeof json !== 'string' || json.length === 0 || json.length > MAX_RELAY_JSON) return null
  let o: any
  try { o = JSON.parse(json) } catch { return null }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  if (o.v !== 1 || typeof o.kind !== 'string' || !KINDS.has(o.kind)) return null
  const sid = cleanStr(o.sid, 64)
  if (!sid) return null

  const out: RelayPayload = {
    v: 1,
    kind: o.kind,
    sid,
    host: cleanStr(o.host, 64) || 'remote',
    cwd: cleanStr(o.cwd, 256),
    ts: nonneg(o.ts) ?? 0,
  }
  if (o.model !== undefined) out.model = cleanStr(o.model, 64)
  if (o.effort !== undefined) out.effort = cleanStr(o.effort, 16)
  if (knownPermissionMode(o.mode)) out.mode = o.mode
  out.sample_ts = nonneg(o.sample_ts) ?? undefined
  out.ctx_ts = nonneg(o.ctx_ts) ?? undefined
  if (typeof o.connection === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.test(o.connection)) out.connection=o.connection
  for (const key of ['ctx','status_ctx'] as const) {
    const c = o[key]
    if (!c || typeof c !== 'object') continue
    out[key] = {
      used_pct: pct(c.used_pct),
      size: nonneg(c.size),
      input: nonneg(c.input),
      cache_create: nonneg(c.cache_create),
      cache_read: nonneg(c.cache_read),
      out_total: nonneg(c.out_total),
    }
  }
  if (o.cost !== undefined) out.cost = nonneg(o.cost)
  if (o.limits && typeof o.limits === 'object') {
    const limits: RelayPayload['limits'] = {}
    const fh = limit(o.limits.five_hour)
    const sd = limit(o.limits.seven_day)
    if (fh) limits.five_hour = fh
    if (sd) limits.seven_day = sd
    if (fh || sd) out.limits = limits
  }
  if (o.tool !== undefined) out.tool = cleanStr(o.tool, 64)
  if (out.kind === 'pre_tool' && out.tool === 'TodoWrite' && Array.isArray(o.todos)) {
    out.todos = o.todos
      .slice(0, 20)
      .filter((t: unknown) => t && typeof t === 'object')
      .map((t: any) => ({ content: cleanStr(t.content, 80), status: cleanStr(t.status, 16) || 'pending' }))
  }
  return out
}

export function applyRelayPayload(state: ClaudeState, p: RelayPayload, freshEvent = true): boolean {
  const previous = state.remoteControl
  const c = p.ctx_ts != null ? p.ctx : p.status_ctx ?? p.ctx
  const ctxTime = p.ctx_ts ?? p.sample_ts
  const freshContext = !!(c || ctxTime) && (previous?.usage.sampledAt == null
    ? freshEvent || ctxTime != null : ctxTime != null && ctxTime * 1000 > previous.usage.sampledAt)
  const previousStatus = previous?.usage.statusSampledAt===undefined?previous?.usage.sampledAt:previous.usage.statusSampledAt
  const freshStatus = p.sample_ts != null && p.sample_ts*1000>(previousStatus??0)
  const freshQuota = p.sample_ts != null
    ? p.sample_ts * 1000 > (previous?.quotas?.sampledAt ?? 0)
    : !!c && !p.ctx_ts && !previous?.quotas && freshEvent
  if (!freshContext && !freshStatus && !freshQuota && !freshEvent) return false
  let usage = freshContext ? controlUsage(p.model,p.effort,ctxTime,c,p.sample_ts ?? null)
    : previous?.usage ?? controlUsage(undefined,undefined,undefined)
  // 上下文边界可以晚于状态采样，分别保留两个时间轴的最新值。
  const status = freshStatus ? controlUsage(p.model,p.effort,p.sample_ts) : previousStatus != null ? previous?.usage : undefined
  if (status) usage = {...usage, model:status.model, effort:status.effort,
    statusSampledAt:freshStatus?status.sampledAt:previousStatus ?? null}
  state.source = 'remote'
  state.sessionId = p.sid
  state.host = p.host
  state.remoteControl = {
    usage,
    quotas: freshQuota ? quotaSample(p.sample_ts,p.limits) : previous?.quotas,
    connection:p.connection,
    mode: freshEvent && p.mode ? p.mode : previous?.mode,
    modeAt: freshEvent && p.mode ? p.ts*1000 : previous?.modeAt ?? 0,
    phase: freshEvent && p.kind!=='status' ? (p.kind==='approval'?'approval':p.kind==='stop'?'idle':'busy') : previous?.phase ?? 'unknown',
    activitySeq: freshEvent && p.kind!=='status'
      ? (previous?.connection===p.connection ? previous?.activitySeq ?? 0 : 0)+1 : previous?.activitySeq,
    activityKind: freshEvent && p.kind!=='status' ? p.kind : previous?.activityKind,
    phaseAt: freshEvent && p.kind!=='status' ? p.ts*1000 : previous?.phaseAt ?? 0,
  }

  // 用量字段：statusline 缓存经 hook 一并带回，所以不限定 kind；带 ctx 的 payload 视为一次完整用量刷新
  if (freshContext) {
    if (p.model) state.model = p.model
    const usage = state.remoteControl.usage
    updateRemoteContext(state, {percent:usage.percent,tokens:usage.tokens,capacity:usage.capacity,sampledAt:usage.sampledAt})
    state.inputTokens = c?.input ?? 0
    state.cacheReadTokens = c?.cache_read ?? 0
    state.cacheCreationTokens = c?.cache_create ?? 0
    if (c?.out_total != null) state.outputTokens = c.out_total
    if (p.cost != null) state.hookCostUsd = p.cost
  }
  if (freshQuota) {
    // 配额窗口过期后 Claude Code 会不再上报该窗口 → 这里同步清掉，避免陈旧的 5h/7d 一直挂着
    const rl: NonNullable<ClaudeState['rateLimits']> = {}
    if (p.limits?.five_hour?.used_pct != null) {
      rl.fiveHour = { usedPct: p.limits.five_hour.used_pct, resetsAt: p.limits.five_hour.resets_at }
    }
    if (p.limits?.seven_day?.used_pct != null) {
      rl.sevenDay = { usedPct: p.limits.seven_day.used_pct, resetsAt: p.limits.seven_day.resets_at }
    }
    state.rateLimits = (rl.fiveHour || rl.sevenDay) ? rl : undefined
  }
  if (!freshEvent) return true
  switch (p.kind) {
    case 'status':
      break
    case 'prompt':
    case 'approval':
      state.isWorking = true
      break
    case 'pre_tool':
      state.isWorking = true
      state.currentTool = p.tool || null
      state.toolUseCount += 1
      if (p.tool === 'TodoWrite' && p.todos) state.todos = p.todos
      break
    case 'post_tool':
      state.currentTool = null
      break
    case 'stop':
      state.isWorking = false
      state.currentTool = null
      break
  }
  return true
}

const HEREDOC = 'TTMUX_RELAY_EOF'

const DOCKER_CONTAINER_INSTALL = `
# claude 在 Docker 容器内运行 Claude，宿主机的 settings.json 不会被容器读取。
if [ -n "$(printenv TTMUX_RELAY_DOCKER_NETWORK)" ]; then
  if command -v docker >/dev/null 2>&1; then
    ttmux_claude_network="$(printenv TTMUX_RELAY_DOCKER_NETWORK 2>/dev/null || true)"
    ttmux_claude_ids="$(sudo -n docker ps --quiet --filter "network=$ttmux_claude_network" 2>/dev/null)"
    ttmux_claude_count="$(printf '%s\\n' "$ttmux_claude_ids" | sed '/^[[:space:]]*$/d' | wc -l)"
    if [ "$ttmux_claude_count" -eq 1 ]; then
      ttmux_claude_container="$(printf '%s\\n' "$ttmux_claude_ids" | sed '/^[[:space:]]*$/d')"
      ttmux_claude_home="$(sudo -n docker exec --user 1000:1000 "$ttmux_claude_container" sh -lc 'printf %s "$HOME"' 2>/dev/null)"
      if [ -z "$ttmux_claude_home" ]; then ttmux_claude_home=/home/node; fi
      if sudo -n docker exec -i --user 1000:1000 -e HOME="$ttmux_claude_home" "$ttmux_claude_container" sh -lc 'mkdir -p "$HOME/.ttmux" && cat > "$HOME/.ttmux/ttmux-relay.py" && python3 "$HOME/.ttmux/ttmux-relay.py" --install' < ~/.ttmux/ttmux-relay.py; then
        :
      else
        echo "ttmux relay: failed to install inside the claude container" >&2
      fi
    else
      echo "ttmux relay: claude container not found or not unique; run the install command while it is running" >&2
    fi
  else
    echo "ttmux relay: claude found but docker is unavailable; host relay installed only" >&2
  fi
fi
`

/** 生成用户粘贴到远端 shell 的一次性安装命令（heredoc 写脚本 + --install）。 */
export function buildInstallCommand(relaySource: string): string {
  if (relaySource.includes(HEREDOC)) throw new Error('relay source must not contain the heredoc terminator')
  const body = relaySource.endsWith('\n') ? relaySource : relaySource + '\n'
  return `mkdir -p ~/.ttmux && cat > ~/.ttmux/ttmux-relay.py <<'${HEREDOC}'\n${body}${HEREDOC}\npython3 ~/.ttmux/ttmux-relay.py --install\n${DOCKER_CONTAINER_INSTALL}`
}
