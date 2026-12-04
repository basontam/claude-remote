import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { parseRelayPayload, applyRelayPayload, buildInstallCommand, MAX_RELAY_JSON } from '../src/main/usageRelay'
import type { RelayPayload } from '../src/main/usageRelay'
import type { ClaudeState } from '../src/main/claudeMonitor'

function emptyState(): ClaudeState {
  return {
    sessionId: null, jsonlPath: null, model: null, isWorking: false, currentTool: null, toolUseCount: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    contextTokens: 0, contextLimit: 1_000_000, todos: [], gitBranch: null,
  }
}

const status = {
  v: 1, kind: 'status', sid: 'sess-123', host: 'srv01', cwd: '/home/u/proj', ts: 1725350000,
  model: 'claude-opus-5',
  ctx: { used_pct: 42.5, size: 1000000, input: 2, cache_create: 13046, cache_read: 26351, out_total: 4521 },
  cost: 0.1234,
  limits: { five_hour: { used_pct: 12, resets_at: 1725360000 }, seven_day: { used_pct: 34, resets_at: 1725900000 } },
}

it('上下文时间领先时独立更新当前模型和强度',()=>{
  const state=emptyState()
  const event=parseRelayPayload(JSON.stringify(status))!
  applyRelayPayload(state,{...event,sample_ts:10,ctx_ts:30,effort:'high'})
  applyRelayPayload(state,{...event,sample_ts:20,ctx_ts:20,effort:'low'},false)
  expect(state.remoteControl?.usage).toMatchObject({effort:'low',sampledAt:30000,statusSampledAt:20000})
  applyRelayPayload(state,{...event,sample_ts:15,ctx_ts:40,effort:'medium'},false)
  expect(state.remoteControl?.usage).toMatchObject({effort:'low',sampledAt:40000,statusSampledAt:20000})
})

describe('parseRelayPayload', () => {
  it('停止事件立即解除忙碌，普通用量帧保留上一条明确模式和任务状态',()=>{
    const state=emptyState()
    const event=parseRelayPayload(JSON.stringify(status))!
    applyRelayPayload(state,{...event,kind:'prompt',mode:'plan',ts:1})
    applyRelayPayload(state,{...event,kind:'status',ts:2})
    expect(state.remoteControl).toMatchObject({mode:'plan',modeAt:1000,phase:'busy',phaseAt:1000})
    applyRelayPayload(state,{...event,kind:'stop',ts:3})
    expect(state.remoteControl).toMatchObject({mode:'plan',phase:'idle',phaseAt:3000})
  })
  it('accepts a valid status payload', () => {
    const p = parseRelayPayload(JSON.stringify(status))!
    expect(p).not.toBeNull()
    expect(p.kind).toBe('status')
    expect(p.sid).toBe('sess-123')
    expect(p.ctx!.cache_create).toBe(13046)
    expect(p.limits!.five_hour!.used_pct).toBe(12)
  })

  it('rejects non-JSON, wrong version, unknown kind, missing sid', () => {
    expect(parseRelayPayload('not json')).toBeNull()
    expect(parseRelayPayload(JSON.stringify({ ...status, v: 2 }))).toBeNull()
    expect(parseRelayPayload(JSON.stringify({ ...status, kind: 'evil' }))).toBeNull()
    expect(parseRelayPayload(JSON.stringify({ ...status, sid: '' }))).toBeNull()
    expect(parseRelayPayload(JSON.stringify({ ...status, sid: 42 }))).toBeNull()
  })

  it('rejects oversize input', () => {
    const big = JSON.stringify({ ...status, cwd: 'x'.repeat(MAX_RELAY_JSON) })
    expect(parseRelayPayload(big)).toBeNull()
  })

  it('strips control characters and truncates strings', () => {
    const p = parseRelayPayload(JSON.stringify({ ...status, host: 'a\u001b[31mb'.padEnd(200, 'z'), model: '\u0007m' }))!
    expect(p.host).toBe('a[31mb'.padEnd(64, 'z').slice(0, 64))
    expect(p.host.length).toBe(64)
    expect(p.model).toBe('m')
  })

  it('clamps percentages and drops negative or non-finite numbers', () => {
    const p = parseRelayPayload(JSON.stringify({
      ...status,
      ctx: { used_pct: 250, size: -1, input: 'x', cache_create: null, cache_read: 5, out_total: 1e400 },
      limits: { five_hour: { used_pct: -3, resets_at: 'soon' } },
    }))!
    expect(p.ctx).toEqual({ used_pct: 100, size: null, input: null, cache_create: null, cache_read: 5, out_total: null })
    expect(p.limits!.five_hour).toEqual({ used_pct: 0, resets_at: null })
  })

  it('caps todos at 20 entries and 80 chars', () => {
    const todos = Array.from({ length: 30 }, () => ({ content: 'c'.repeat(200), status: 'pending' }))
    const p = parseRelayPayload(JSON.stringify({ v: 1, kind: 'pre_tool', sid: 's', host: 'h', cwd: '', ts: 0, tool: 'TodoWrite', todos }))!
    expect(p.todos!.length).toBe(20)
    expect(p.todos![0].content.length).toBe(80)
  })

  it('ignores todos unless kind is pre_tool with tool TodoWrite', () => {
    const todos = [{ content: 'a', status: 'pending' }]
    const nonTodoWriteTool = parseRelayPayload(JSON.stringify({ v: 1, kind: 'pre_tool', sid: 's', host: 'h', cwd: '', ts: 0, tool: 'Bash', todos }))!
    expect(nonTodoWriteTool.todos).toBeUndefined()

    const nonPreTool = parseRelayPayload(JSON.stringify({ ...status, todos }))!
    expect(nonPreTool.todos).toBeUndefined()

    const validTodoWrite = parseRelayPayload(JSON.stringify({ v: 1, kind: 'pre_tool', sid: 's', host: 'h', cwd: '', ts: 0, tool: 'TodoWrite', todos }))!
    expect(validTodoWrite.todos!.length).toBe(1)
  })
})

describe('applyRelayPayload', () => {
  it('maps a status payload onto ClaudeState', () => {
    const s = emptyState()
    applyRelayPayload(s, parseRelayPayload(JSON.stringify(status))!)
    expect(s.source).toBe('remote')
    expect(s.sessionId).toBe('sess-123')
    expect(s.host).toBe('srv01')
    expect(s.model).toBe('claude-opus-5')
    expect(s.hookUsedPercentage).toBe(42.5)
    expect(s.hookContextWindowSize).toBe(1000000)
    expect(s.contextLimit).toBe(1000000)
    expect(s.contextTokens).toBe(39399)
    expect(s.inputTokens).toBe(2)
    expect(s.outputTokens).toBe(4521)
    expect(s.hookCostUsd).toBe(0.1234)
    expect(s.cacheReadTokens).toBe(26351)
    expect(s.cacheCreationTokens).toBe(13046)
    expect(s.rateLimits).toEqual({
      fiveHour: { usedPct: 12, resetsAt: 1725360000 },
      sevenDay: { usedPct: 34, resetsAt: 1725900000 },
    })
  })

  it('缺失的上下文清除旧值并保留未知状态', () => {
    const s = emptyState()
    s.contextTokens = 7
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...status, ctx: {}, cost: null, limits: undefined }))!)
    expect(s.remoteContext).toMatchObject({percent:null,tokens:null})
    expect(s.contextTokens).toBe(0)
    expect(s.hookCostUsd).toBeUndefined()
    expect(s.rateLimits).toBeUndefined()
  })

  it('prompt / pre_tool / post_tool / stop drive working state and tools', () => {
    const s = emptyState()
    const base = { v: 1, sid: 's', host: 'h', cwd: '', ts: 0 }
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...base, kind: 'prompt' }))!)
    expect(s.isWorking).toBe(true)
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...base, kind: 'pre_tool', tool: 'Bash' }))!)
    expect(s.currentTool).toBe('Bash')
    expect(s.toolUseCount).toBe(1)
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...base, kind: 'pre_tool', tool: 'TodoWrite', todos: [{ content: 'a', status: 'completed' }] }))!)
    expect(s.todos).toEqual([{ content: 'a', status: 'completed' }])
    expect(s.toolUseCount).toBe(2)
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...base, kind: 'post_tool', tool: 'TodoWrite' }))!)
    expect(s.currentTool).toBeNull()
    expect(s.isWorking).toBe(true)
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...base, kind: 'stop' }))!)
    expect(s.isWorking).toBe(false)
    expect(s.currentTool).toBeNull()
  })

  it('does not overwrite todos from a non-TodoWrite pre_tool', () => {
    const s = emptyState()
    s.todos = [{ content: 'keep', status: 'pending' }]
    const p: RelayPayload = {
      v: 1, kind: 'pre_tool', sid: 's', host: 'h', cwd: '', ts: 0,
      tool: 'Bash', todos: [{ content: 'x', status: 'pending' }],
    }
    applyRelayPayload(s, p)
    expect(s.todos).toEqual([{ content: 'keep', status: 'pending' }])
    expect(s.currentTool).toBe('Bash')
  })

  it('applies usage fields carried by a hook payload', () => {
    const s = emptyState()
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...status, kind: 'stop' }))!)
    expect(s.isWorking).toBe(false)
    expect(s.model).toBe('claude-opus-5')
    expect(s.hookUsedPercentage).toBe(42.5)
    expect(s.contextTokens).toBe(39399)
    expect(s.rateLimits!.fiveHour!.usedPct).toBe(12)
  })

  it('clears rateLimits when a usage-bearing payload has no limits, keeps them otherwise', () => {
    const s = emptyState()
    applyRelayPayload(s, parseRelayPayload(JSON.stringify(status))!)
    expect(s.rateLimits).toBeDefined()
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ v: 1, kind: 'prompt', sid: 'sess-123', host: 'h', cwd: '', ts: 0 }))!)
    expect(s.rateLimits).toBeDefined()
    applyRelayPayload(s, parseRelayPayload(JSON.stringify({ ...status, limits: undefined }))!)
    expect(s.rateLimits).toBeUndefined()
  })
})

describe('buildInstallCommand', () => {
  it('wraps the script in a heredoc and runs --install', () => {
    const cmd = buildInstallCommand('print("hi")\n')
    expect(cmd.startsWith("mkdir -p ~/.ttmux && cat > ~/.ttmux/ttmux-relay.py <<'TTMUX_RELAY_EOF'\n")).toBe(true)
    expect(cmd).toContain('print("hi")\n')
    expect(cmd).toContain('\nTTMUX_RELAY_EOF\n')
    expect(cmd).toContain('\npython3 ~/.ttmux/ttmux-relay.py --install\n')
  })

  it('adds a claude Docker-container installation path without changing the host path', () => {
    const cmd = buildInstallCommand('print("hi")\n')
    expect(cmd).toContain('printenv TTMUX_RELAY_DOCKER_NETWORK')
    expect(cmd).not.toContain('ttmux_claude_network=default')
    expect(cmd).toContain('sudo -n docker exec -i --user 1000:1000')
    expect(cmd).toContain('HOME="$ttmux_claude_home"')
    expect(cmd.indexOf('python3 ~/.ttmux/ttmux-relay.py --install')).toBeLessThan(cmd.indexOf('printenv TTMUX_RELAY_DOCKER_NETWORK'))
  })

  it('refuses a script containing the heredoc terminator', () => {
    expect(() => buildInstallCommand('TTMUX_RELAY_EOF')).toThrow()
  })

  it('the shipped relay script passes the heredoc guard and is inlined whole', () => {
    const src = readFileSync(fileURLToPath(new URL('../resources/remote/ttmux-relay.py', import.meta.url)), 'utf-8')
    const cmd = buildInstallCommand(src)
    expect(cmd).toContain('def install()')
    expect(cmd).toContain('def uninstall()')
    expect(cmd).toContain('\npython3 ~/.ttmux/ttmux-relay.py --install\n')
  })
})
