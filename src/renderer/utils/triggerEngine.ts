// Trigger 引擎：对终端输出做正则匹配，命中后触发动作。
// 灵感来自 iTerm2 Triggers / Tabby 的进程完成通知。
//
// 设计取舍：
//  - 放在渲染端而非主进程 —— PTY 输出量大，逐段 IPC 到主进程会有明显开销，
//    而这里只需要在命中时才跨进程通知一次。
//  - 只对"行"做匹配，不跨行。跨行状态机复杂且容易误判。
//  - 每条规则自带冷却时间，防止 webpack 那种连续刷错误时疯狂弹通知。

export type TriggerAction = 'error' | 'done' | 'notify'

export interface TriggerRule {
  id: string
  name: string
  /** 正则源码（字符串形式，便于存 config / 用户编辑） */
  pattern: string
  flags?: string
  action: TriggerAction
  /** 同一规则的最小触发间隔（毫秒） */
  cooldownMs?: number
  enabled?: boolean
}

export interface TriggerHit {
  ruleId: string
  ruleName: string
  action: TriggerAction
  /** 命中的那一行（已去 ANSI，截断） */
  line: string
  matched: string
}

/**
 * 预置规则。
 * 刻意保守：宁可漏报，也不要因为误报把桌宠变成"狼来了"。
 * 例如不匹配裸 'error' 单词 —— 正常输出里 "0 errors" / "errorHandler" 太常见。
 */
export const DEFAULT_TRIGGER_RULES: TriggerRule[] = [
  {
    id: 'builtin.error',
    name: '错误输出',
    // 组成：
    //  1) ERROR/FATAL 等大写关键词（大写形式在正常输出里极少作为普通词出现）
    //  2) error:/fatal: 带冒号形式（git、cargo、go 等）
    //  3) `error TSxxxx` / `error C1234` —— tsc/MSVC 的错误码格式
    //  4) 行首失败符号 ✗ × ✖（vitest/jest 风格）
    //  5) Python traceback 与 npm ERR!
    // 刻意不匹配裸 error 单词 —— "0 errors" / errorHandler / log_level=error 都会误报
    pattern: '(?:^|\\s)(?:ERROR|FATAL|Fatal error)(?:\\s|:)|(?:^|\\s)(?:error|fatal):\\s|(?:^|\\s)error\\s+[A-Z]+\\d{2,}|^\\s*(?:✗|×|✖)\\s|Traceback \\(most recent call last\\)|npm ERR!',
    flags: '',
    action: 'error',
    cooldownMs: 8000,
    enabled: true,
  },
  {
    id: 'builtin.testFail',
    name: '测试失败',
    pattern: '(?:\\d+\\s+(?:tests?|specs?)\\s+failed)|(?:FAIL\\s+\\S+\\.(?:test|spec)\\.)|(?:Tests:\\s+\\d+\\s+failed)',
    flags: 'i',
    action: 'error',
    cooldownMs: 8000,
    enabled: true,
  },
  {
    id: 'builtin.buildDone',
    name: '构建完成',
    pattern: '(?:built in \\d)|(?:compiled successfully)|(?:Build (?:complete|succeeded))|(?:✓ built)',
    flags: 'i',
    action: 'done',
    cooldownMs: 8000,
    enabled: true,
  },
  {
    id: 'builtin.portReady',
    name: '服务已就绪',
    pattern: '(?:Local:\\s+https?:\\/\\/)|(?:listening on port \\d+)|(?:Server running at)',
    flags: 'i',
    action: 'notify',
    cooldownMs: 15000,
    enabled: true,
  },
]

const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g

interface CompiledRule extends TriggerRule {
  re: RegExp | null
  lastFiredAt: number
}

export class TriggerEngine {
  private rules: CompiledRule[] = []
  private pending = ''
  private onHit?: (hit: TriggerHit) => void

  constructor(onHit?: (hit: TriggerHit) => void) {
    this.onHit = onHit
    this.setRules(DEFAULT_TRIGGER_RULES)
  }

  setRules(rules: TriggerRule[]): void {
    this.rules = rules
      .filter(r => r.enabled !== false)
      .map(r => {
        let re: RegExp | null = null
        try {
          // 用户可自定义正则，编译失败不能连带崩掉终端
          re = new RegExp(r.pattern, r.flags || '')
        } catch {
          re = null
        }
        return { ...r, re, lastFiredAt: 0 }
      })
  }

  /** 处理 PTY 数据块。与 BlockParser 一样要处理跨 chunk 的半行。 */
  processData(data: string): void {
    if (!data || this.rules.length === 0) return
    const buf = this.pending + data
    const segments = buf.split('\n')
    this.pending = segments.pop() ?? ''
    // 防止无换行的长输出把缓冲撑爆
    if (this.pending.length > 8192) this.pending = this.pending.slice(-1024)

    for (const seg of segments) {
      // 取 \r 覆盖后的最终态，与 BlockParser 保持一致
      const parts = seg.replace(/\r$/, '').split('\r')
      const raw = parts.length > 1 ? parts[parts.length - 1] : parts[0]
      const line = raw.replace(ANSI_RE, '')
      if (!line.trim()) continue
      this.matchLine(line)
    }
  }

  private matchLine(line: string): void {
    const now = Date.now()
    for (const rule of this.rules) {
      if (!rule.re) continue
      const cooldown = rule.cooldownMs ?? 5000
      if (now - rule.lastFiredAt < cooldown) continue
      // 每次匹配前重置 lastIndex，防止带 g 标志的正则状态残留
      rule.re.lastIndex = 0
      const m = rule.re.exec(line)
      if (!m) continue
      rule.lastFiredAt = now
      this.onHit?.({
        ruleId: rule.id,
        ruleName: rule.name,
        action: rule.action,
        line: line.slice(0, 200),
        matched: (m[0] || '').slice(0, 80),
      })
    }
  }

  reset(): void {
    this.pending = ''
    for (const r of this.rules) r.lastFiredAt = 0
  }
}
