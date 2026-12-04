// 本地 agent 进程识别 —— 纯逻辑（不 import electron，便于单测）
// 判断 PTY 进程树里的某个进程 / `pgrep -la` 的某一行是不是"本机在跑的 claude/codex"

export interface ProcessRecord {
  ProcessId?: number
  ParentProcessId?: number
  Name?: string
  CommandLine?: string
  CreationDate?: string
}

export function processToken(token: string): string {
  return token
    .replace(/^['"]|['"]$/g, '')
    .replace(/[),;]+$/g, '')
    .split(/[\\/]/).pop()!
    .replace(/\.(?:exe|cmd|bat|js)$/i, '')
    .toLowerCase()
}

export function isProcessRecordMatch(record: ProcessRecord, processName: string): boolean {
  const normalizedName = processName.toLowerCase()
  const names = new Set([normalizedName])
  if (normalizedName === 'claude' || normalizedName === 'codex') {
    names.add(`${normalizedName}-internal`)
  }
  // npm 的 Claude 入口名是 cli.js，不能仅按文件名判断；只接受已知包的入口路径。
  if (normalizedName === 'claude' && processToken(record.Name || '') === 'node') {
    const command = (record.CommandLine || '').replace(/\\/g, '/')
    if (/(?:^|[\s"'])[^"'\r\n]*\/node_modules\/(?:@anthropic-ai\/claude-code\/cli\.js|@[\w.-]+\/claude-code-internal\/dist\/claude-code-internal\.js)(?=[\s"']|$)/i.test(command)) return true
  }
  return [record.Name || '', record.CommandLine || '']
    .some(value => value.split(/\s+/).some(token => names.has(processToken(token))))
}

/** 远程启动器：它们的命令行里出现 claude/codex 只说明 agent 在远端跑，本机并没有 */
const REMOTE_LAUNCHERS = new Set(['ssh', 'wsl', 'plink', 'mosh', 'et'])

export function isAgentProcessRecord(record: ProcessRecord): boolean {
  if (REMOTE_LAUNCHERS.has(processToken(record.Name || ''))) return false
  return isProcessRecordMatch(record, 'claude') || isProcessRecordMatch(record, 'codex')
}

/** `pgrep -la` 的一行（"PID CMD ARGS…"）是否是本地 agent；远程启动器同样排除 */
export function isAgentPgrepLine(line: string): boolean {
  const parts = line.trim().split(/\s+/)
  if (parts.length < 2) return false
  if (REMOTE_LAUNCHERS.has(processToken(parts[1]))) return false
  return /(?:^|\s)(?:claude|claude-internal|codex|codex-internal)(?:\s|$)/i.test(line)
}

/** 进程记录是否是远程启动器（ssh/wsl/plink/mosh/et）本身 */
export function isRemoteLauncherRecord(record: ProcessRecord): boolean {
  return REMOTE_LAUNCHERS.has(processToken(record.Name || ''))
}

/** `pgrep -la` 的一行是否是远程启动器进程 */
export function isRemoteLauncherPgrepLine(line: string): boolean {
  const parts = line.trim().split(/\s+/)
  return parts.length >= 2 && REMOTE_LAUNCHERS.has(processToken(parts[1]))
}
