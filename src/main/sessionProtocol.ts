/**
 * 共享会话协议 v1 客户端（/usr/local/bin/serversync-session）。
 *
 * 严格约束：
 * - 由当前 SSH 登录用户直接调用绝对路径 /usr/local/bin/serversync-session，不以 root 运行。
 * - 会话身份仅由 (host, sshUser, runtime='managed', lowercase UUID) 决定；中文名/工作区名/tmux 名仅用于显示或配置。
 * - 只有用户手动点「继续」时才调用 ensure，随后开 PTY 调 attach；自动恢复与断网重连只调用 attach + confirmed。
 * - 遇到 conflict / unmapped / uncertain / 版本不兼容或校验失败时停止并展示原因，绝不回退 claude --resume 或另建 tmux。
 */

export const SESSION_ENTRY = '/usr/local/bin/serversync-session'
export const DEFAULT_MANAGED_ROOT = '/opt/claude-code/workspace'
export const PROTOCOL_VERSION = '1'

export type SessionRuntime = 'managed' | 'native'

export const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const CONNECTION_TOKEN_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export const shellQuote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"

export function isLowercaseUuid(value: unknown): value is string {
  return typeof value === 'string' && LOWERCASE_UUID.test(value)
}

export function isValidConnectionToken(value: unknown): value is string {
  return typeof value === 'string' && CONNECTION_TOKEN_PATTERN.test(value)
}

/**
 * 规范化传给 `serversync-session ensure` 的远端宿主机目录（单参数安全校验）。
 * 兼容容器内 `/workspace/...` 路径向宿主机 `/opt/claude-code/workspace/...` 的映射。
 */
export function normalizeHostDirectory(raw: string | undefined, runtime: SessionRuntime = 'managed'): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) {
    if (runtime === 'managed') return DEFAULT_MANAGED_ROOT
    throw Error('缺少远端工作目录')
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw Error('远端工作目录包含非法控制字符')
  }
  if (!trimmed.startsWith('/')) {
    throw Error('远端工作目录必须为绝对路径')
  }
  const normalized = trimmed.replace(/\/+$/, '') || '/'
  if (normalized.split('/').includes('..')) {
    throw Error('远端工作目录不得包含上级路径跳转（..）')
  }
  if (runtime === 'managed') {
    if (normalized === '/workspace') return DEFAULT_MANAGED_ROOT
    if (normalized.startsWith('/workspace/')) {
      return DEFAULT_MANAGED_ROOT + normalized.slice('/workspace'.length)
    }
    if (normalized === DEFAULT_MANAGED_ROOT || normalized.startsWith(DEFAULT_MANAGED_ROOT + '/')) {
      return normalized
    }
    throw Error('受管环境目录必须位于 ' + DEFAULT_MANAGED_ROOT + ' 下')
  }
  return normalized
}

export function versionCommand(): string {
  return `${SESSION_ENTRY} version`
}

export function inspectCommand(runtime: SessionRuntime, sid: string): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  return `${SESSION_ENTRY} inspect ${shellQuote(runtime)} ${shellQuote(id)}`
}

export function ensureCommand(runtime: SessionRuntime, sid: string, hostDirectory: string): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  const dir = normalizeHostDirectory(hostDirectory, runtime)
  return `${SESSION_ENTRY} ensure ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(dir)}`
}

export function attachCommand(runtime: SessionRuntime, sid: string, connToken: string): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  if (!isLowercaseUuid(connToken)) throw Error('连接标识必须为小写 UUID')
  return `${SESSION_ENTRY} attach ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(connToken)}`
}

function sanitizeSessionTitle(title: string | undefined): string | undefined {
  const trimmed = (title ?? '').trim()
  if (!trimmed) return undefined
  if (trimmed.length > 120 || /[\x00-\x1f\x7f]/.test(trimmed)) throw Error('会话名称包含非法字符或过长')
  return trimmed
}

/**
 * 新建远端会话的直连启动命令：单次 PTY SSH 创建规范 tmux + Claude 并直接附着，跳过恢复路径的 ensure 轮询与二次 attach。
 */
export function launchCommand(
  runtime: SessionRuntime,
  sid: string,
  connToken: string,
  hostDirectory: string,
  title?: string,
): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  if (!isLowercaseUuid(connToken)) throw Error('连接标识必须为小写 UUID')
  const dir = normalizeHostDirectory(hostDirectory, runtime)
  const cleanTitle = sanitizeSessionTitle(title)
  return `${SESSION_ENTRY} launch ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(connToken)} ${shellQuote(dir)}` +
    (cleanTitle ? ` ${shellQuote('--name=' + cleanTitle)}` : '')
}

export function newSessionCommand(
  runtime: SessionRuntime,
  sid: string,
  hostDirectory: string,
  title?: string,
): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  const dir = normalizeHostDirectory(hostDirectory, runtime)
  const cleanTitle = sanitizeSessionTitle(title)
  return `${SESSION_ENTRY} new ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(dir)}` +
    (cleanTitle ? ` ${shellQuote('--name=' + cleanTitle)}` : '')
}

export function confirmedCommand(runtime: SessionRuntime, sid: string, connToken: string): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  if (!isLowercaseUuid(connToken)) throw Error('连接标识必须为小写 UUID')
  return `${SESSION_ENTRY} confirmed ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(connToken)}`
}

export function reclaimCommand(runtime: SessionRuntime, sid: string, pid: number, start: string): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  if (!Number.isInteger(pid) || pid <= 1) throw Error('无效的远端进程 PID')
  if (!/^\d+$/.test(start)) throw Error('无效的远端进程启动标识')
  return `${SESSION_ENTRY} reclaim ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(String(pid))} ${shellQuote(start)}`
}

export function resolveCommand(
  runtime: SessionRuntime,
  sid: string,
  keepPid: number,
  targets: Array<{ pid: number; start: string }>,
): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id)) throw Error('无效的 Claude 会话 UUID')
  if (!Number.isInteger(keepPid) || keepPid < 0 || keepPid === 1) throw Error('无效的主进程 PID')
  if (!targets.length) throw Error('缺少待清理的目标进程')
  const pairs: string[] = []
  const seen = new Set<number>()
  for (const t of targets) {
    if (!Number.isInteger(t.pid) || t.pid <= 1 || (keepPid > 0 && t.pid === keepPid) || seen.has(t.pid)) {
      throw Error('无效或重复的目标进程 PID')
    }
    if (!/^\d+$/.test(t.start)) throw Error('无效的远端进程启动标识')
    seen.add(t.pid)
    pairs.push(shellQuote(`${t.pid}:${t.start}`))
  }
  return `${SESSION_ENTRY} resolve ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(String(keepPid))} ${pairs.join(' ')}`
}

/**
 * 纯只读查询已由 `serversync-session confirmed` 证实的客户端所附着的 tmux 身份与会话名，
 * 仅供会话控制面（session-controls.py）和文件浏览绑定使用，绝不创建或修改任何会话。
 */
export function clientMetadataCommand(runtime: SessionRuntime, sid: string, connToken: string): string {
  const id = sid.toLowerCase()
  if (!isLowercaseUuid(id) || !isLowercaseUuid(connToken)) throw Error('无效的会话或连接 UUID')
  const py = [
    'import os,subprocess,sys',
    'from pathlib import Path',
    'rt,sid,tok=sys.argv[1:4]',
    'r=subprocess.run(["tmux","-L","default","list-clients","-F","#{client_pid}\\t#{pid}:#{session_id}:#{session_created}\\t#{session_name}"],text=True,capture_output=True,timeout=5)',
    'if r.returncode: sys.exit(1)',
    'for row in r.stdout.splitlines():',
    '  parts=row.split("\\t",2)',
    '  if len(parts)!=3: continue',
    '  pid,ident,name=parts',
    '  try:',
    '    ppid=(Path("/proc")/pid/"stat").read_text().rsplit(") ",1)[1].split()[1]',
    '    args=(Path("/proc")/ppid/"cmdline").read_bytes().decode("utf-8","replace").strip("\\0").split("\\0")',
    '    idx=next((i for i,a in enumerate(args) if os.path.basename(a)=="serversync-session"),-1)',
    '    tail=args[idx+1:] if idx>=0 else []',
    '    if (len(tail)==4 and tail==["attach",rt,sid,tok]) or (len(tail) in (5,6) and tail[:4]==["launch",rt,sid,tok]):',
    '      print(ident+"\\t"+name); sys.exit(0)',
    '  except OSError: continue',
    'sys.exit(1)',
  ].join('\n')
  return `python3 -I -B -c ${shellQuote(py)} ${shellQuote(runtime)} ${shellQuote(id)} ${shellQuote(connToken)}`
}

export function parseClientMetadata(output: string): { identity: string; session: string } | undefined {
  const line = output.trim().split(/\r?\n/)[0] ?? ''
  const tab = line.indexOf('\t')
  if (tab <= 0) return
  const identity = line.slice(0, tab)
  const session = line.slice(tab + 1)
  if (!/^\d+:\$\d+:\d+$/.test(identity) || !session || /[\x00-\x1f\x7f]/.test(session)) return
  return { identity, session }
}

export interface EnsureReportInstance {
  pid: number
  start?: string
  status?: string | null
  updatedAt?: number | null
  ambiguous?: boolean
  switched?: boolean
  canonical?: boolean
  orphan?: boolean
  detachedTmux?: boolean
  quietClients?: boolean
  attachedClients?: number
  clientIdleSec?: number
  target?: { key: string; sid: string; win: string; pane: string; dead: string; name: string } | null
}

export interface EnsureReport {
  state: 'active' | 'absent' | 'conflict' | 'unmapped' | 'uncertain'
  instances: EnsureReportInstance[]
  unidentified?: number[]
}

/**
 * 为多 PID 冲突/未映射状态推荐主进程与待清理列表：
 * - 优先保护唯一 busy 且可附着的主进程；
 * - 全部 idle 时，若规范终端就是最新活跃态则保留它并清理其余冗余 PID；
 * - 若非规范/切换进程更新（说明磁盘 JSONL 已有更新回合），keepPid=0 清理所有可回收进程后由 ensure 重新 --resume 加载最新记录。
 */
export function recommendConflictResolution(instances: EnsureReportInstance[]): {
  keepPid: number
  terminatePids: number[]
  reason: string
} {
  if (!instances.length) return { keepPid: 0, terminatePids: [], reason: '' }
  const busy = instances.filter(i => i.status === 'busy')
  const mapped = instances.filter(i => i.target != null && !i.switched && !i.ambiguous)
  const ts = (i: EnsureReportInstance) => (typeof i.updatedAt === 'number' && Number.isFinite(i.updatedAt) ? i.updatedAt : 0)
  if (busy.length === 1) {
    const primary = busy[0]
    const others = instances.filter(i => i.pid !== primary.pid).map(i => i.pid)
    return {
      keepPid: primary.pid,
      terminatePids: others,
      reason: `保留正在运行中的主进程（PID ${primary.pid}）并清理其余闲置进程`,
    }
  }
  const maxTs = Math.max(...instances.map(ts))
  if (mapped.length === 1 && ts(mapped[0]) >= maxTs && busy.length === 0) {
    const primary = mapped[0]
    const others = instances.filter(i => i.pid !== primary.pid).map(i => i.pid)
    return {
      keepPid: primary.pid,
      terminatePids: others,
      reason: `保留受管活跃主进程（PID ${primary.pid}）并清理其余冗余进程`,
    }
  }
  if (busy.length === 0) {
    return {
      keepPid: 0,
      terminatePids: instances.map(i => i.pid),
      reason: '优雅结束闲置冲突进程并从最新会话记录干净接回',
    }
  }
  // 多个都在 busy：优先保留最新 updatedAt（或规范终端），由用户二次确认。
  const sorted = [...busy].sort((a, b) => (ts(b) - ts(a)) || ((b.target ? 1 : 0) - (a.target ? 1 : 0)))
  const keep = sorted[0]
  return {
    keepPid: keep.pid,
    terminatePids: instances.filter(i => i.pid !== keep.pid).map(i => i.pid),
    reason: `保留最新活跃进程（PID ${keep.pid}）并优雅结束其余进程`,
  }
}

export function parseEnsureReport(stdout: string): EnsureReport {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw Error('远端 serversync-session ensure 返回格式无效')
  }
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as EnsureReport).state !== 'string') {
    throw Error('远端 serversync-session ensure 缺少状态字段')
  }
  return parsed as EnsureReport
}

export interface ProtocolFailure {
  reason: string
  missingTmux: boolean
  transient: boolean
  blockKind?: 'unmapped' | 'conflict' | 'uncertain'
  blockPids?: number[]
}

export function classifyProtocolError(diagnostic: string, exitCode?: number | string): ProtocolFailure {
  const clean = diagnostic.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '').trim()
  const pidMatch = /PIDs\s*(\[[^\]]*\])/i.exec(clean)
  const pids = pidMatch ? `（PIDs ${pidMatch[1]}）` : ''
  const parsedPids = pidMatch
    ? (pidMatch[1].match(/\d+/g)?.map(Number).filter(n => Number.isInteger(n) && n > 0) ?? [])
    : []
  const blockPids = parsedPids.length ? parsedPids : undefined

  if (/Session\s+conflict\b/i.test(clean)) {
    return {
      reason: `远端存在多个同 UUID 冲突进程（conflict）${pids}，已停止接入且未另起新进程，请先核对远端终端`,
      missingTmux: false,
      transient: false,
      blockKind: 'conflict',
      blockPids,
    }
  }
  if (/Session\s+unmapped\b/i.test(clean)) {
    return {
      reason: `远端已有该 UUID 的 Claude 进程但未映射到可接回终端（unmapped）${pids}，已停止接入且未另起新进程`,
      missingTmux: false,
      transient: false,
      blockKind: 'unmapped',
      blockPids,
    }
  }
  if (/Session\s+uncertain\b/i.test(clean)) {
    return {
      reason: `远端存在未识别身份的 Claude 进程（uncertain）${pids}，已停止接入且未另起新进程`,
      missingTmux: false,
      transient: false,
      blockKind: 'uncertain',
      blockPids,
    }
  }
  if (/Session\s+absent\b/i.test(clean)) {
    return {
      reason: '远端当前无运行中的该会话，请手动点击「继续」恢复',
      missingTmux: true,
      transient: false,
    }
  }
  if (/workspace directory does not exist/i.test(clean)) {
    return {
      reason: '远端配置的宿主机工作目录不存在，已停止继续',
      missingTmux: false,
      transient: false,
    }
  }
  if (/may still be starting this UUID|identity is unverified|did not produce a verified live pane|Cannot verify live Claude processes/i.test(clean)) {
    const line = clean.split('\n').find(l => /ServerSync:/i.test(l)) ?? clean.split('\n').at(-1) ?? ''
    return {
      reason: `远端会话状态未确认，已停止且未重试：${line.slice(0, 160)}`,
      missingTmux: false,
      transient: false,
    }
  }
  if (exitCode === 127 || /No such file or directory|not found/i.test(clean) && /serversync-session/i.test(clean)) {
    return {
      reason: '远端缺少 /usr/local/bin/serversync-session（需要协议 v1），已停止操作',
      missingTmux: false,
      transient: false,
    }
  }
  if (exitCode === 126 || /Permission denied/i.test(clean) && /serversync-session/i.test(clean)) {
    return {
      reason: '当前 SSH 用户无权执行 /usr/local/bin/serversync-session，已停止操作',
      missingTmux: false,
      transient: false,
    }
  }
  if (/host key verification|identification has changed/i.test(clean)) {
    return { reason: '请核对 SSH 主机指纹', missingTmux: false, transient: false }
  }
  if (/permission denied|authentication failed/i.test(clean)) {
    return { reason: '请检查 SSH 认证', missingTmux: false, transient: false }
  }
  if (/could not resolve hostname/i.test(clean)) {
    return { reason: '无法解析 SSH 主机', missingTmux: false, transient: false }
  }
  if (/connection refused/i.test(clean)) {
    return { reason: '远端拒绝 SSH 连接', missingTmux: false, transient: false }
  }
  if (exitCode === 255 || /timed out/i.test(clean)) {
    const waiting = /timed out during banner exchange/i.test(clean)
      ? 'SSH 握手超时，等待重试'
      : /timed out/i.test(clean)
        ? 'SSH 连接超时，等待重试'
        : '网络断开'
    return { reason: waiting, missingTmux: false, transient: true }
  }
  if (exitCode === 0) {
    return { reason: 'SSH 已断开，可重新连接原会话', missingTmux: false, transient: false }
  }
  const summary = clean.split('\n').filter(Boolean).at(-1)?.slice(0, 160)
  return {
    reason: summary ? `远端共享会话检查失败：${summary}` : '未能通过共享会话协议接入远端终端',
    missingTmux: false,
    transient: false,
  }
}
