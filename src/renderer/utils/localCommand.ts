import type { ConversationEvent } from '../../shared/conversation'
import { composerModelTitle, effortLabels, modeLabels } from '../../shared/sessionControls'

const ANSI_ESCAPE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])/g
const COMMAND_TAG = /<(command-name|command-message|command-args)>([\s\S]*?)<\/\1>/g
const COMPACT_SUMMARY_PREFIX = /^This session is being continued from a previous conversation that ran out of context\.(?:\s*The summary below covers the earlier portion of the conversation\.)?/i
const SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/gi

export type ParsedCommandInvoke = { kind: 'command'; command: string; args: string }
export type ParsedCommandOutput = { kind: 'stdout' | 'stderr'; output: string }
export type ParsedCompactSummary = { kind: 'compact'; summary: string }
export type ParsedLocalCommand = { kind: 'caveat' } | ParsedCommandInvoke | ParsedCommandOutput | ParsedCompactSummary

export interface LocalCommandDivider {
  label: string
  detail?: string
  isError?: boolean
  rawTitle?: string
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, '')
}

function formatModelLabel(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\.$/, '')
    .trim()
    .replace(/^`+|`+$/g, '')
    .trim()
  if (!cleaned) return ''
  if (/^default(?:\s*\(.*\))?$/i.test(cleaned)) return '默认模型'
  // 去掉模型名末尾的 "(default)" / "(recommended)" 标注，保留 "(1M context)" 等有意义的规格标识
  const normalized = cleaned.replace(/\s*\((?:default|recommended)\)\s*$/i, '').trim()
  // 如 "claude-opus-4-6 (Opus 4.6)" 或 "Opus 4.6"
  const paren = /^([a-z0-9._:/+-]+)\s*\(([^()]+)\)$/i.exec(normalized)
  if (paren) {
    const inner = paren[2].trim()
    if (inner && !/^(?:recommended|default)$/i.test(inner)) return inner
    return composerModelTitle(paren[1])
  }
  return composerModelTitle(normalized)
}

function isNoOpControlOutput(out: string): boolean {
  const trimmed = out.trim()
  if (!trimmed) return true
  return (
    /^(?:cancelled|canceled|dismissed|unchanged|no changes? made)\.?$/i.test(trimmed) ||
    /^kept\s+(?:effort(?:\s+level)?|model)\s+as\b/i.test(trimmed) ||
    /^(?:current\s+)?(?:effort(?:\s+level)?|model)\s+(?:is\b|remains\b|unchanged\b|:)/i.test(trimmed) ||
    /^(?:effort(?:\s+level)?|model)\s+(?:selection\s+)?(?:cancelled|canceled|dismissed|unchanged)\b/i.test(trimmed)
  )
}

function formatEffortLabel(raw: string): string {
  const key = raw.trim().toLowerCase()
  if (key === 'auto' || key === 'default') return '默认'
  return Object.hasOwn(effortLabels, key) ? effortLabels[key] : raw.trim()
}

function cleanCompactSummary(text: string): string {
  const stripped = text
    .replace(COMPACT_SUMMARY_PREFIX, '')
    .replace(SYSTEM_REMINDER_BLOCK, '')
    .replace(/^\s*Summary:\s*/i, '')
    .trim()
  return stripped || text.trim()
}

export function parseLocalCommandText(text: string): ParsedLocalCommand | null {
  if (!text) return null
  const trimmed = text.trim()
  if (COMPACT_SUMMARY_PREFIX.test(trimmed)) {
    return { kind: 'compact', summary: cleanCompactSummary(trimmed) }
  }
  if (!trimmed.startsWith('<')) return null

  if (/^<local-command-caveat>[\s\S]*<\/local-command-caveat>$/.test(trimmed)) {
    return { kind: 'caveat' }
  }
  const stdoutMatch = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/.exec(trimmed)
  if (stdoutMatch) {
    return { kind: 'stdout', output: stripAnsi(stdoutMatch[1]).trim() }
  }
  const stderrMatch = /^<local-command-stderr>([\s\S]*)<\/local-command-stderr>$/.exec(trimmed)
  if (stderrMatch) {
    return { kind: 'stderr', output: stripAnsi(stderrMatch[1]).trim() }
  }

  // 严格校验整段仅由 command-* XML 标签与空白组成，避免误判普通对话里引用的标签文字
  let name = ''
  let message = ''
  let args = ''
  let matched = false
  const remainder = trimmed.replace(COMMAND_TAG, (_full, tag: string, value: string) => {
    matched = true
    const clean = stripAnsi(value).trim()
    if (tag === 'command-name') name = clean
    else if (tag === 'command-message') message = clean
    else if (tag === 'command-args') args = clean
    return ''
  })
  if (!matched || remainder.trim() !== '') return null
  const rawCommand = name || message
  if (!rawCommand) return null
  const command = rawCommand.startsWith('/') ? rawCommand : '/' + rawCommand
  return { kind: 'command', command, args }
}

export function parseLocalCommandEvent(event: ConversationEvent): ParsedLocalCommand | null {
  if (event.kind !== 'user') return null
  if (event.compactSummary) {
    return { kind: 'compact', summary: cleanCompactSummary(event.text || '') }
  }
  return parseLocalCommandText(event.text)
}

export function formatCompactSummaryDivider(
  compact: ParsedCompactSummary,
  manual = false,
): LocalCommandDivider {
  return {
    label: manual ? '已压缩上下文' : '已自动压缩上下文',
    ...(compact.summary ? { detail: compact.summary } : {}),
    rawTitle: manual
      ? '已压缩早期对话上下文（点击展开摘要）'
      : 'Claude Code 已自动压缩早期对话上下文（点击展开摘要）',
  }
}

export function formatLocalCommandDivider(
  command?: ParsedCommandInvoke,
  output?: ParsedCommandOutput,
): LocalCommandDivider | null {
  const cmd = command?.command || ''
  const cmdLower = cmd.toLowerCase()
  const args = command?.args || ''
  const out = output?.output || ''
  const isError = output?.kind === 'stderr'
  const rawTitle = [cmd && (args ? `${cmd} ${args}` : cmd), out].filter(Boolean).join('\n') || undefined

  if (out && !isError) {
    // 1. 推理强度切换，例如：Set effort level to high (this session only): ...
    const effortSet = /^(?:Set effort level to|Effort level set to|Effort set to|Switched effort(?: level)? to)\s+`?([a-zA-Z0-9_-]+)`?/i.exec(out)
    if (effortSet) {
      const sessionOnly = /\bthis session only\b/i.test(out)
      return {
        label: `推理强度已切换为 ${formatEffortLabel(effortSet[1])}${sessionOnly ? '（仅此会话）' : ''}`,
        rawTitle,
      }
    }

    // 2. 模型切换，例如：Set model to claude-opus-4-6 (Opus 4.6) for this session only
    // 或：Set model to `Opus 5.5 (default)` and saved as your default for new sessions
    const modelSet = /^(?:Set model to|Model set to|Switched model to)\s+(.+?)(?:\s+(?:for this session only|\(this session only\)|and saved as your default(?: for new sessions)?|\(saved as your default(?: for new sessions)?\)))*(?::\s+.*)?\.?$/im.exec(out)
    if (modelSet) {
      const sessionOnly = /\bthis session only\b/i.test(out)
      const modelLabel = formatModelLabel(modelSet[1])
      if (modelLabel) {
        return {
          label: `模型已切换为 ${modelLabel}${sessionOnly ? '（仅此会话）' : ''}`,
          rawTitle,
        }
      }
    }

    // /effort 与 /model 仅在真正发生切换时展示；取消、未更改或仅查看当前值时静默隐藏
    if (cmdLower === '/effort' || cmdLower === '/model') {
      return null
    }
    if (!cmd && isNoOpControlOutput(out)) {
      return null
    }

    // 3. 运行模式切换
    const modeSet = /^(?:Set permission mode to|Permission mode set to)\s+([a-zA-Z0-9_-]+)/i.exec(out)
    if (modeSet) {
      const modeKey = modeSet[1]
      const modeLabel = Object.hasOwn(modeLabels, modeKey) ? modeLabels[modeKey] : modeKey
      return { label: `运行模式已切换为 ${modeLabel}`, rawTitle }
    }

    // 4. 快速模式 / 压缩 / 清空
    if (/^Fast mode\s+(?:ON|enabled)/i.test(out)) return { label: '已开启快速模式', rawTitle }
    if (/^Fast mode\s+(?:OFF|disabled)/i.test(out)) return { label: '已关闭快速模式', rawTitle }
    if (cmdLower === '/compact' || /^Compacted\b/i.test(out)) {
      const multiLine = out.includes('\n')
      return { label: '已压缩上下文', ...(multiLine ? { detail: out } : {}), rawTitle }
    }
    if (cmdLower === '/clear' || /^Conversation cleared\b/i.test(out)) {
      return { label: '已清空对话历史', rawTitle }
    }
  }

  if (out) {
    const lines = out
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
    const firstLine = lines[0] || ''
    const prefix = cmd ? (args ? `${cmd} ${args}` : cmd) : ''
    if (lines.length === 1 && firstLine.length <= 84) {
      return {
        label: prefix ? `${prefix} · ${firstLine}` : firstLine,
        isError: isError || undefined,
        rawTitle,
      }
    }
    const preview = firstLine.length > 52 ? firstLine.slice(0, 52) + '…' : firstLine
    return {
      label: prefix ? `${prefix} · ${preview}` : preview || (isError ? '命令执行出错' : '命令输出'),
      detail: out,
      isError: isError || undefined,
      rawTitle,
    }
  }

  if (cmd) {
    if (cmdLower === '/effort' || cmdLower === '/model') return null
    if (cmdLower === '/clear') return { label: '已清空对话历史', rawTitle }
    if (cmdLower === '/compact') return { label: '已压缩上下文', rawTitle }
    return { label: args ? `已执行 ${cmd} ${args}` : `已执行 ${cmd}`, rawTitle }
  }

  return null
}
