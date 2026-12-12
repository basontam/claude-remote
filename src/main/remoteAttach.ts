import { createHash, randomUUID } from 'crypto'
import { execFile } from 'child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { IPty } from 'node-pty'
import { QUEUE_SUBMIT_KEYS, type ControlTarget } from '../shared/sessionControls'
import { binding, legacyLaunch, type RemoteBinding, type RemoteStatus } from '../shared/remoteWorkspace'
import {
  attachCommand,
  classifyProtocolError,
  clientMetadataCommand,
  confirmedCommand,
  DEFAULT_MANAGED_ROOT,
  ensureCommand,
  inspectCommand,
  launchCommand,
  newSessionCommand,
  normalizeHostDirectory,
  parseClientMetadata,
  parseEnsureReport,
  PROTOCOL_VERSION,
  reclaimCommand,
  resolveCommand,
  versionCommand,
} from './sessionProtocol'

function findSshExecutable(): string {
  if (process.platform !== 'win32') return 'ssh'
  const root = process.env.SystemRoot
  if (root) {
    const systemSsh = join(root, 'System32', 'OpenSSH', 'ssh.exe')
    if (existsSync(systemSsh)) return systemSsh
  }
  // ConPTY requires the .exe suffix even when OpenSSH is on PATH.
  return 'ssh.exe'
}
export const sshExecutable = findSshExecutable()

export const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"
export const sshArgs = (host: string, tty: boolean) => [
  tty ? '-tt' : '-T',
  '-a', '-x', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-S', 'none',
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=yes',
  '-o',
  'ConnectTimeout=6',
  '-o',
  'ServerAliveInterval=5',
  '-o',
  'ServerAliveCountMax=2',
  '--',
  host,
]
const fmt = '#{pid}:#{session_id}:#{session_created}'
const legacyNamePattern = /^serversync-([a-z0-9_-]+)-claude-([a-f0-9]{12})$/
const canonicalSession = (id: string) => 'ttmux-claude--' + id
function legacyName(host: string, id: string) {
  const digest = createHash('sha256').update(host + '\n' + id).digest('hex').slice(0, 12)
  return `serversync-${host.toLowerCase()}-claude-${digest}`.replace(/[^a-z0-9_]+/g, '-')
}
function listSessions(id: string) {
  // 只传回完整 UUID 的匹配位，避免把其他窗格的启动命令带回本机。
  const runtime = 'exec (/usr/local/bin/claude-managed|sudo -n /usr/local/bin/run-managed-claude [^;]+)'
  const resumed = "#{m/ri:" + runtime + " --resume '" + id + "'([[:space:];]|$),#{pane_start_command}}"
  return [
    'export LC_ALL=C',
    'sessions=$(tmux list-panes -a -F ' + quote(fmt + ':' + resumed + ' #{session_name}') +
      ' 2>&1) && { printf "%s\\n" "$sessions"; exit 0; }',
    'case "$sessions" in "no server running on "*|"error connecting to "*" (No such file or directory)") exit 0;; *) exit 1;; esac',
  ].join('; ')
}

export function resolveSession(target: RemoteBinding, listing: string, explicit = false): RemoteBinding | undefined {
  const id = target.claudeSessionId?.toLowerCase()
  const matches = new Map<string, RemoteBinding>()
  let replacement: RemoteBinding | undefined
  let oldIdentityPresent = false
  let oldNamePresent = false
  for (const row of listing.split(/\r?\n/)) {
    if (!row) continue
    const match = /^(\d+:\$\d+:\d+)(?::([01]))? (.+)$/.exec(row)
    if (!match) throw Error('远端 tmux 会话列表格式异常')
    const [, identity, resumed, session] = match
    oldIdentityPresent ||= identity === target.identity
    oldNamePresent ||= session === target.session
    if (!id) {
      if (session !== target.session) continue
    } else if (!session.toLowerCase().endsWith('--' + id)) {
      const old = legacyNamePattern.exec(session)
      if (!old) continue
      // 旧版哈希使用原 SSH 别名，tmux 名中的别名可能经过大小写及标点转换。
      if (resumed !== '1' && ![target.host, old[1]].some(host => session === legacyName(host, id))) continue
    }
    const matchTarget = { ...target, session, identity }
    matches.set(identity, matchTarget)
    if (explicit && id && session === canonicalSession(id) && resumed === '1') replacement = matchTarget
  }
  if (matches.size > 1) throw Error('多个 tmux 匹配所选 Claude 会话，请明确选择')
  if (target.identity) {
    const pinned = matches.get(target.identity)
    if (pinned) return pinned
    if (matches.size === 1 && replacement && !oldIdentityPresent) return replacement
    if (matches.size) throw Error('原 tmux 身份已更换，请核对远端会话')
    if (oldIdentityPresent || oldNamePresent) throw Error('原绑定的 tmux 仍存在，无法核验 Claude 会话 UUID')
    return
  }
  if (!matches.size && oldNamePresent) throw Error('原绑定的 tmux 仍存在，无法核验 Claude 会话 UUID')
  return matches.values().next().value
}
export function attachScript(b: RemoteBinding, token: string) {
  // UUID 查找已经锁定 tmux ID；名称中的空格、中文或标点不参与目标寻址。
  const target = b.claudeSessionId && b.identity ? b.identity.split(':')[1] : '=' + b.session
  return [
    'tmux has-session -t ' + quote(target) + ' 2>/dev/null || exit 44',
    'snapshot=$(tmux display-message -p -t ' +
      quote(target + ':') +
      ' ' +
      quote(fmt + '|#{pane_dead}') +
      ') || exit 44',
    'dead=${snapshot##*|}; snapshot=${snapshot%|*}',
    'case "$snapshot" in *:\\$*:*) ;; *) exit 44;; esac',
    ...(b.identity ? ['[ "$snapshot" = ' + quote(b.identity) + ' ] || exit 45'] : []),
    'case "$dead" in 0) ;; 1) exit 46;; *) exit 44;; esac',
    'sid=${snapshot#*:}; sid=${sid%:*}',
    'exec sh -c ' +
      quote('tmux attach-session -t "$1"; rc=$?; exit "$rc"') +
      ' ' +
      quote('serversync-client:' + token) +
      ' "$sid"' + (b.claudeSessionId && legacyNamePattern.test(b.session)
        ? ' ' + quote('serversync-session:' + b.claudeSessionId.toLowerCase() + ':' + b.session) : ''),
  ].join('; ')
}

// Linux tmux may rewrite its own argv. Match the token on THIS attached client's parent.
export function proofScript(b: RemoteBinding, token: string) {
  const selector = b.claudeSessionId && b.identity ? '"$identity" = ' + quote(b.identity) : '"$name" = ' + quote(b.session)
  return (
    'for n in 1 2 3 4 5 6 7 8; do tmux list-clients -F ' +
    quote('#{client_pid} ' + fmt + ' #{pane_dead} #{session_name}') +
    ' 2>/dev/null | ' +
    'while IFS=" " read -r p identity dead name; do [ ' + selector +
    ' ] && [ "$dead" = 0 ] || continue; ' +
    'case "$p" in ""|*[!0-9]*) continue;; esac; parent=$(ps -o ppid= -p "$p" | tr -d " "); ' +
    'case "$parent" in ""|*[!0-9]*) continue;; esac; grep -Fzxq -- ' +
    quote('serversync-client:' + token) +
    ' "/proc/$parent/cmdline" && { printf "%s %s\\n" ' +
    quote(token) +
    ' "$identity"; break; }; done | ' +
    'grep -F -- ' +
    quote(token + ' ') +
    ' && exit 0; sleep 0.5; done; exit 1'
  )
}
export function verifyProof(output: string, token: string, expected?: string) {
  const rows = output.trim().split(/\r?\n/)
  const identity = rows[0]?.split(' ')[1]
  return identity &&
    /^\d+:\$\d+:\d+$/.test(identity) &&
    (!expected || identity === expected) &&
    rows.every((row) => row === token + ' ' + identity)
    ? identity
    : undefined
}
type LegacyLaunch = NonNullable<ReturnType<typeof legacyLaunch>>
type ColdResume = { id: string; wrapper: string; executable?: string; directory: string }
const shellArgument = /'(?:[^']|'\\'')*'/.source
const unwrap = (s: string) => s.slice(1, -1).replaceAll("'\\''", "'")
const managedWrapper = '/usr/local/bin/run-managed-claude'

function readRuntimeResume(entry: string): Omit<ColdResume, 'directory'> | undefined {
  const direct = /exec (\/usr\/local\/bin\/claude-managed) --resume '([0-9a-fA-F-]{36})'/.exec(entry)
  if (direct) {
    const [run, wrapper, id] = direct
    const missing = '未找到 受控主机的 claude-managed 入口'
    const guarded = `if test -x ${wrapper}; then ${run}; else echo ${quote(missing)} >&2; exit 127; fi`
    if (entry === run || entry === guarded) return { id: id.toLowerCase(), wrapper }
    return
  }

  const managed = new RegExp(`exec sudo -n ${managedWrapper} (${shellArgument}) --resume '([0-9a-fA-F-]{36})'`).exec(entry)
  if (!managed) return
  const [run, executableArg, id] = managed
  const guarded = `if test -x ${managedWrapper}; then if command -v sudo >/dev/null 2>&1; then ${run}; ` +
    "else echo 'Claude runtime wrapper requires sudo' >&2; exit 78; fi; else echo '未找到远端容器入口' >&2; exit 127; fi"
  const executable = unwrap(executableArg)
  // 受管模板只接受 Claude 可执行文件这一个参数，避免把任意程序交给 sudo 包装器。
  if (entry === guarded && /^(?:\/(?:[a-zA-Z0-9_][\w.-]*\/)*)?claude(?:-[a-zA-Z0-9_][\w-]*)?$/.test(executable))
    return { id: id.toLowerCase(), wrapper: managedWrapper, executable }
}

function readColdResume({ remote, token, script }: LegacyLaunch): ColdResume | undefined {
  const wrap = (command: string) => 'exec sh -c ' + quote(command + '; rc=$?; exit $rc') + ' ' + quote('serversync-client:' + token)
  const exact = quote('=' + remote.session)
  const prefix = `if tmux has-session -t ${exact} 2>/dev/null; then ${wrap('tmux attach-session -t ' + exact)}; else `
  const tail = ` ${quote('serversync-client:' + token)}; fi`
  if (!script.startsWith(prefix) || !script.endsWith(tail)) return
  const create = new RegExp(`^(?:mkdir -p (${shellArgument}) && )?exec sh -c (${shellArgument})$`).exec(script.slice(prefix.length, -tail.length))
  if (!create) return
  const command = new RegExp(`^tmux new-session (-A -s|-s) (${shellArgument}) -c (${shellArgument}|"\\$HOME") (${shellArgument}); rc=\\$\\?; exit \\$rc$`).exec(unwrap(create[2]))
  if (!command || (create[1] && create[1] !== command[3])) return
  const resume = readRuntimeResume(unwrap(command[4]))
  if (!resume) return
  const { id } = resume
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || remote.session !== legacyName(remote.host, id)) return
  if (unwrap(command[2]) !== (command[1] === '-A -s' ? canonicalSession(id) : remote.session)) return
  // 目录只作为一个参数，恢复时不创建目录。
  const directory = command[3] === '"$HOME"' ? '' : unwrap(command[3])
  if (command[3] !== '"$HOME"' && (!directory.startsWith('/') || /[\x00-\x1f\x7f]/.test(directory))) return
  return { ...resume, directory }
}

function coldResumeScript(resume: ColdResume, token: string) {
  const directory = resume.directory ? quote(resume.directory) : '"$HOME"'
  const runtime = resume.executable ? 'sudo -n ' + resume.wrapper + ' ' + quote(resume.executable) : resume.wrapper
  const launch = 'exec ' + runtime + ' --resume ' + quote(resume.id)
  const requireSudo = resume.executable ? 'command -v sudo >/dev/null 2>&1 || exit 47; ' : ''
  return `[ -x ${resume.wrapper} ] || exit 47; [ -d ${directory} ] || exit 48; ` +
    requireSudo + `exec sh -c ${quote('tmux new-session -A -s ' + quote(canonicalSession(resume.id)) + ' -c ' + directory + ' ' + quote(launch) + '; rc=$?; exit "$rc"')} ${quote('serversync-client:' + token)}`
}

const tickets = new Map<string, LegacyLaunch & { resume?: ColdResume }>()
export function issueLaunchTicket(cmd: unknown) {
  const launch = legacyLaunch(cmd)
  if (!launch) return
  const id = randomUUID()
  tickets.set(id, { ...launch, resume: readColdResume(launch) })
  setTimeout(() => tickets.delete(id), 30000).unref()
  return id
}

export const DIRECT_STEER_SEQUENCES = new Set([QUEUE_SUBMIT_KEYS, '\x18\x13', '\x1b[13;5u', '\x1b\r', '\x13'])

export function validateDirectSteerText(text: unknown): string | undefined {
  if (typeof text !== 'string' || !text.trim()) return '没有可立即送出的正文。'
  if (/^[!/]/.test(text.trimStart())) return '斜杠命令或 Shell 输入请使用普通排队。'
  if (text !== text.trim() || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(text))
    return '立即送出无法核对首尾空白或控制字符，请使用普通排队。'
  if (/\[(?:Pasted text|Image|\.\.\.Truncated text) #/.test(text))
    return '正文含有和原生粘贴标记相同的文字，请使用普通排队。'
  return undefined
}

export type FreshLaunchSpec = {
  title?: string
  directory?: string
}

export type AttachDeps = {
  spawn: (
    args: string[],
    cols: number,
    rows: number,
  ) => Pick<IPty, 'onData' | 'onExit' | 'kill' | 'resize' | 'write'>
  probe: (args: string[], signal: AbortSignal) => Promise<string>
  protocol?: 'v1' | 'legacy'
  hostVersion?: (signal: AbortSignal) => Promise<{ version: string; supportsLaunch: boolean }>
  hostEnsure?: (runtime: 'managed' | 'native', sid: string, directory: string, signal: AbortSignal, onDispatch: () => void) => Promise<string>
  hostInspect?: (runtime: 'managed' | 'native', sid: string, signal: AbortSignal) => Promise<string>
  hostConfirm?: (
    runtime: 'managed' | 'native',
    sid: string,
    token: string,
    signal: AbortSignal,
  ) => Promise<{ confirmed: boolean; identity?: string; session?: string; detachedPeers?: number; peersDetachComplete?: boolean }>
}
export const probe: AttachDeps['probe'] = (args, signal) =>
  new Promise((resolve, reject) =>
    execFile(sshExecutable, args, { timeout: 20000, maxBuffer: 256 * 1024, windowsHide: true, signal }, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stdout, stderr })) : resolve(stdout),
    ),
  )

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(false) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true) }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function errorDiagnostic(e: unknown): { text: string; code?: number | string; killed?: boolean } {
  const err = e as { code?: number | string; killed?: boolean; stderr?: string; stdout?: string; message?: string }
  const text = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join('\n')
  return { text, code: err?.code, killed: err?.killed }
}

type Job = { run: () => Promise<void>; priority: boolean; host: string }
const queue: Job[] = []
const connectingHosts = new Set<string>()
function pump() {
  while (connectingHosts.size < 2) {
    let i = queue.findIndex(j => j.priority && !connectingHosts.has(j.host))
    if (i < 0) i = queue.findIndex(j => !connectingHosts.has(j.host))
    if (i < 0) return
    const [job] = queue.splice(i, 1)
    connectingHosts.add(job.host)
    void job.run().finally(() => {
      connectingHosts.delete(job.host)
      pump()
    })
  }
}
export class RemoteAttach {
  readonly lifetime = new AbortController()
  preferred = false
  status: RemoteStatus & { missingTmux?: true } = { phase: 'waiting' }
  private job?: Job
  private proc?: ReturnType<AttachDeps['spawn']>
  private timer?: ReturnType<typeof setTimeout>
  private check?: AbortController
  private stopped = false
  private retries = 0
  private first?: LegacyLaunch & { resume?: ColdResume }
  private pendingEnsureDir?: string
  private pendingFreshLaunch?: FreshLaunchSpec
  private isFreshSession = false
  private resolving = false
  private clientToken?: string
  private messageInFlight?:'enter'|'sendNow'
  connectedSession?: string
  peersDetachedOnConfirm = false
  constructor(
    readonly target: RemoteBinding,
    private deps: AttachDeps,
    private output: (s: string) => void,
    private update: (s: RemoteAttach['status']) => void,
    private cols: number,
    private rows: number,
    ticket?: string,
    ensureDirectory?: string,
    freshLaunch?: FreshLaunchSpec,
  ) {
    this.target = binding(target)
    if (ticket) {
      const t = tickets.get(ticket)
      tickets.delete(ticket)
      if (!t || t.remote.host !== target.host || t.remote.session !== target.session)
        throw Error('启动请求已失效')
      if (this.target.claudeSessionId && !t.resume) throw Error('恢复票据缺少可核验的受管容器入口及会话 UUID')
      if (t.resume && (t.resume.id !== this.target.claudeSessionId?.toLowerCase() ||
          (t.resume.directory && this.target.root && t.resume.directory !== this.target.root)))
        throw Error('恢复票据与所选 Claude 会话或目录不匹配')
      this.first = t
      if (this.usesProtocolV1() && t.resume) {
        this.pendingEnsureDir = ensureDirectory || t.resume.directory || this.target.attachmentRoot || this.target.root || DEFAULT_MANAGED_ROOT
      }
    } else if (freshLaunch && this.usesProtocolV1()) {
      this.pendingFreshLaunch = freshLaunch
      this.isFreshSession = true
    } else if (ensureDirectory && this.usesProtocolV1()) {
      this.pendingEnsureDir = ensureDirectory
    }
  }
  private usesProtocolV1(): boolean {
    if (!this.target.claudeSessionId) return false
    return this.deps.protocol === 'v1' || (this.deps.protocol === undefined && this.deps.probe === probe)
  }
  private state(
    phase: RemoteStatus['phase'],
    reason?: string,
    missingTmux = false,
    block?: { blockKind?: RemoteStatus['blockKind']; blockPids?: number[]; blockInstances?: RemoteStatus['blockInstances'] },
  ) {
    if (phase === 'connected' || phase === 'paused') this.isFreshSession = false
    this.status = {
      phase,
      ...(this.isFreshSession && phase === 'connecting' ? { creating: true as const } : {}),
      reason,
      identity: this.target.identity,
      clientToken: this.clientToken,
      ...(missingTmux ? { missingTmux: true } : {}),
      ...(block?.blockKind ? { blockKind: block.blockKind } : {}),
      ...(block?.blockPids?.length ? { blockPids: block.blockPids } : {}),
      ...(block?.blockInstances?.length ? { blockInstances: block.blockInstances } : {}),
    }
    this.update(this.status)
  }
  /** 仅限只读查询当前会话远端进程状态（用于冲突/外部忙碌旁观态自动检测空闲接管）。 */
  async inspectSession(): Promise<ReturnType<typeof parseEnsureReport> | undefined> {
    if (this.stopped || !this.usesProtocolV1() || !this.target.claudeSessionId) return undefined
    const sid = this.target.claudeSessionId.toLowerCase()
    try {
      let out: string
      if (this.deps.hostInspect) {
        try {
          out = await this.deps.hostInspect('managed', sid, this.lifetime.signal)
        } catch (err) {
          if ((err as { protocolError?: boolean })?.protocolError) throw err
          out = await this.deps.probe(
            [...sshArgs(this.target.host, false), inspectCommand('managed', sid)],
            this.lifetime.signal,
          )
        }
      } else {
        out = await this.deps.probe(
          [...sshArgs(this.target.host, false), inspectCommand('managed', sid)],
          this.lifetime.signal,
        )
      }
      return parseEnsureReport(out)
    } catch {
      return undefined
    }
  }
  /** 仅限用户手动点击「继续 / 恢复」时调用：先非交互 ensure，成功后再 attach + confirmed。 */
  requestContinue(hostDirectory?: string) {
    if (this.stopped || this.proc || this.resolving) return
    if (this.usesProtocolV1()) {
      this.pendingEnsureDir = hostDirectory || this.target.attachmentRoot || this.target.root || DEFAULT_MANAGED_ROOT
    }
    this.request(true)
  }
  /** 仅限用户在界面显式二次确认后调用：核验 (uuid, pid, start) 后向残留 unmapped 进程发 SIGTERM 并继续恢复。 */
  async reclaimAndContinue(expectedPid: number, hostDirectory?: string): Promise<{ ok: boolean; error?: string }> {
    if (this.stopped || this.proc || this.resolving || !this.usesProtocolV1()) {
      return { ok: false, error: '当前连接状态不可执行接管' }
    }
    const id = this.target.claudeSessionId!.toLowerCase()
    const runtime = 'managed' as const
    const dir = hostDirectory || this.target.attachmentRoot || this.target.root || DEFAULT_MANAGED_ROOT
    const prevPids = this.status.blockPids
    if (this.status.phase !== 'paused' || this.status.blockKind !== 'unmapped' ||
        !Number.isSafeInteger(expectedPid) || expectedPid <= 1 || prevPids?.length !== 1 || prevPids[0] !== expectedPid) {
      return { ok: false, error: '会话状态已变化，请重新检测并确认进程' }
    }
    let shouldContinue = false
    this.resolving = true
    this.state('connecting', '正在核对远端残留进程…')
    try {
      const inspectOut = await this.deps.probe(
        [...sshArgs(this.target.host, false), inspectCommand(runtime, id)],
        this.lifetime.signal,
      )
      if (this.stopped) return { ok: false, error: '连接已关闭' }
      const report = parseEnsureReport(inspectOut)
      if (report.state === 'active' || report.state === 'absent') {
        shouldContinue = true
        return { ok: true }
      }
      if (report.state !== 'unmapped' || report.instances.length !== 1) {
        const pids = [...report.instances.map(i => i.pid), ...(report.unidentified ?? [])]
        const failure = classifyProtocolError(`Session ${report.state}; PIDs ${JSON.stringify(pids)}`)
        this.state('paused', failure.reason, failure.missingTmux, { blockKind: failure.blockKind, blockPids: failure.blockPids })
        return { ok: false, error: failure.reason }
      }
      const inst = report.instances[0]
      if (inst.ambiguous || report.unidentified?.length || inst.target) {
        const msg = '远端进程的会话身份无法唯一核验，已停止接管'
        this.state('paused', msg, false, { blockKind: 'uncertain', blockPids: [inst.pid] })
        return { ok: false, error: msg }
      }
      if (inst.pid !== expectedPid) {
        const msg = '远端进程已变化，请核对新的 PID 后重新确认'
        this.state('paused', msg, false, { blockKind: 'unmapped', blockPids: [inst.pid] })
        return { ok: false, error: msg }
      }
      if (!inst.start) {
        const msg = '远端未返回可核验的进程启动标识，已停止接管'
        this.state('paused', msg, false, { blockKind: 'unmapped', blockPids: [inst.pid] })
        return { ok: false, error: msg }
      }
      this.state('connecting', `正在向远端残留进程 PID ${inst.pid} 发送优雅退出信号…`)
      await this.deps.probe(
        [...sshArgs(this.target.host, false), reclaimCommand(runtime, id, inst.pid, inst.start)],
        this.lifetime.signal,
      )
      if (this.stopped) return { ok: false, error: '连接已关闭' }
      shouldContinue = true
      return { ok: true }
    } catch (e) {
      if (this.stopped) return { ok: false, error: '连接已关闭' }
      const { text, code, killed } = errorDiagnostic(e)
      const msg = /Invalid session command/i.test(text)
        ? '远端 /usr/local/bin/serversync-session 版本较旧，暂不支持在线接管（请先更新远端脚本或手动退出该进程）'
        : classifyProtocolError(text, killed ? 255 : code).reason
      this.state('paused', msg, false, { blockKind: 'unmapped', blockPids: prevPids })
      return { ok: false, error: msg }
    } finally {
      this.resolving = false
      if (shouldContinue && !this.stopped) this.requestContinue(dir)
    }
  }
  /**
   * 多 PID 冲突/未映射接管：
   * - keepPid === -1 时仅只读 inspect 刷新每个 PID 的实时活跃状态（busy/idle/canonical/updatedAt）供界面二次确认；
   * - keepPid >= 0 且传入显式 terminatePids 时，先 inspect 核对全部 (pid, start) 再调用 serversync-session resolve 优雅清理并自动接回。
   */
  async resolveConflictAndContinue(
    keepPid: number,
    terminatePids: number[],
    hostDirectory?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.stopped || this.proc || this.resolving || !this.usesProtocolV1()) {
      return { ok: false, error: '当前连接状态不可执行冲突处理' }
    }
    const id = this.target.claudeSessionId!.toLowerCase()
    const runtime = 'managed' as const
    const dir = hostDirectory || this.target.attachmentRoot || this.target.root || DEFAULT_MANAGED_ROOT
    const prevKind = this.status.blockKind
    const prevPids = this.status.blockPids
    const prevInstances = this.status.blockInstances
    if (this.status.phase !== 'paused' || (prevKind !== 'conflict' && prevKind !== 'unmapped')) {
      return { ok: false, error: '会话状态已变化，请重新检测进程状态' }
    }
    const inspectOnly = keepPid === -1
    if (!inspectOnly) {
      if (!Number.isSafeInteger(keepPid) || keepPid < 0 || keepPid === 1 || !Array.isArray(terminatePids) || !terminatePids.length) {
        return { ok: false, error: '无效的冲突处理参数' }
      }
      if (terminatePids.some(p => !Number.isSafeInteger(p) || p <= 1 || (keepPid > 0 && p === keepPid))) {
        return { ok: false, error: '待清理 PID 列表无效' }
      }
    }
    let shouldContinue = false
    this.resolving = true
    this.state('connecting', inspectOnly ? '正在核对远端冲突进程详情…' : '正在核对并清理冲突进程…')
    try {
      const inspectOut = await this.deps.probe(
        [...sshArgs(this.target.host, false), inspectCommand(runtime, id)],
        this.lifetime.signal,
      )
      if (this.stopped) return { ok: false, error: '连接已关闭' }
      const report = parseEnsureReport(inspectOut)
      if (report.state === 'active' || report.state === 'absent') {
        shouldContinue = true
        return { ok: true }
      }
      const pids = [...report.instances.map(i => i.pid), ...(report.unidentified ?? [])]
      const failure = classifyProtocolError(`Session ${report.state}; PIDs ${JSON.stringify(pids)}`)
      if (inspectOnly) {
        this.state('paused', failure.reason, failure.missingTmux, {
          blockKind: failure.blockKind,
          blockPids: failure.blockPids,
          blockInstances: report.instances,
        })
        return { ok: true }
      }
      if ((report.state !== 'conflict' && report.state !== 'unmapped') || report.unidentified?.length) {
        this.state('paused', failure.reason, failure.missingTmux, {
          blockKind: failure.blockKind,
          blockPids: failure.blockPids,
          blockInstances: report.instances,
        })
        return { ok: false, error: failure.reason }
      }
      if (keepPid > 0 && !report.instances.some(i => i.pid === keepPid)) {
        const msg = `拟保留的主进程 PID ${keepPid} 已变化，请重新核对进程列表`
        this.state('paused', msg, false, {
          blockKind: report.state,
          blockPids: pids,
          blockInstances: report.instances,
        })
        return { ok: false, error: msg }
      }
      const targets: Array<{ pid: number; start: string }> = []
      for (const pid of terminatePids) {
        const inst = report.instances.find(i => i.pid === pid)
        if (!inst || !inst.start) {
          const msg = `远端进程 PID ${pid} 已变化或缺少启动标识，请重新核对后确认`
          this.state('paused', msg, false, {
            blockKind: report.state,
            blockPids: pids,
            blockInstances: report.instances,
          })
          return { ok: false, error: msg }
        }
        if (inst.ambiguous) {
          const msg = `远端进程 PID ${pid} 身份不唯一，已停止清理`
          this.state('paused', msg, false, {
            blockKind: 'uncertain',
            blockPids: pids,
            blockInstances: report.instances,
          })
          return { ok: false, error: msg }
        }
        targets.push({ pid: inst.pid, start: inst.start })
      }
      this.state('connecting', `正在向冲突进程 PID ${targets.map(t => t.pid).join(', ')} 发送优雅退出信号…`)
      await this.deps.probe(
        [...sshArgs(this.target.host, false), resolveCommand(runtime, id, keepPid, targets)],
        this.lifetime.signal,
      )
      if (this.stopped) return { ok: false, error: '连接已关闭' }
      shouldContinue = true
      return { ok: true }
    } catch (e) {
      if (this.stopped) return { ok: false, error: '连接已关闭' }
      const { text, code, killed } = errorDiagnostic(e)
      const msg = /Invalid session command/i.test(text)
        ? '远端 /usr/local/bin/serversync-session 版本较旧，暂不支持在线处理多进程冲突（请先更新远端脚本）'
        : classifyProtocolError(text, killed ? 255 : code).reason
      this.state('paused', msg, false, { blockKind: prevKind, blockPids: prevPids, blockInstances: prevInstances })
      return { ok: false, error: msg }
    } finally {
      this.resolving = false
      if (shouldContinue && !this.stopped) this.requestContinue(dir)
    }
  }
  request(priority = false) {
    if (this.stopped || this.proc || this.resolving) return
    clearTimeout(this.timer)
    if (this.job) {
      this.job.priority ||= priority
      return
    }
    const token = this.usesProtocolV1()
      ? randomUUID().toLowerCase()
      : (this.first?.token ?? randomUUID().replace(/-/g, ''))
    this.clientToken = token
    this.state('connecting')
    this.job = {
      host: this.target.host.toLowerCase(),
      priority: priority || this.preferred,
      run: async () => {
        this.job = undefined
        if (!this.stopped) await this.connect(token)
      },
    }
    queue.push(this.job)
    pump()
  }
  private lost(code: number, diagnostic: string) {
    if (this.stopped) return
    this.connectedSession = undefined
    const reason =
      code === 44
        ? '原 tmux 不存在'
        : code === 45
          ? '原 tmux 身份已变化，请核对远端会话'
          : code === 47 ? '远端受管容器入口不可用，无法恢复 Claude'
          : code === 48 ? '原远端项目目录不可用，无法恢复 Claude'
          : code === 46
            ? '远端 tmux 窗格已退出，原 Claude 或容器进程无法接回'
          : code === 0
            ? 'SSH 已断开，可重新连接原会话'
            : /host key verification|identification has changed/i.test(diagnostic)
              ? '请核对 SSH 主机指纹'
              : /permission denied|authentication failed/i.test(diagnostic)
                ? '请检查 SSH 认证'
                : /could not resolve hostname/i.test(diagnostic) ? '无法解析 SSH 主机'
                : /connection refused/i.test(diagnostic) ? '远端拒绝 SSH 连接' : undefined
    if (reason || code !== 255) {
      this.state('paused', reason || '未能接回原 tmux', code === 44 || code === 47 || code === 48)
      return
    }
    const waiting = /timed out during banner exchange/i.test(diagnostic) ? 'SSH 握手超时，等待重试'
      : /timed out/i.test(diagnostic) ? 'SSH 连接超时，等待重试' : '网络断开'
    this.state('waiting', waiting)
    this.timer = setTimeout(() => this.request(), Math.min(60000, 1500 * 2 ** Math.min(6, this.retries++)))
  }
  private async connectV1(token: string) {
    const id = this.target.claudeSessionId!.toLowerCase()
    // 只读能力探测可重试。创建请求一旦发出，重连只接回同一 UUID。
    const ensureDir = this.pendingEnsureDir
    const freshLaunch = this.pendingFreshLaunch
    let ensureSent = false
    const markEnsureSent = () => { ensureSent = true; this.pendingEnsureDir = undefined }
    this.first = undefined
    const runtime = 'managed' as const
    let supportsLaunch = false

    this.resolving = true
    try {
      // 1. 检查远端协议入口版本必须为 1；优先走已预热的宿主机常驻通道（0ms 缓存或 ~15ms RPC）。
      try {
        let versionStr = ''
        if (this.deps.hostVersion) {
          try {
            const caps = await this.deps.hostVersion(this.lifetime.signal)
            versionStr = caps.version.trim()
            supportsLaunch = caps.supportsLaunch === true
          } catch {
            // 常驻预热通道异常时安全回退至独立 SSH version 校验
            const versionOut = await this.deps.probe(
              [...sshArgs(this.target.host, false), versionCommand()],
              this.lifetime.signal,
            )
            versionStr = versionOut.trim()
          }
        } else {
          const versionOut = await this.deps.probe(
            [...sshArgs(this.target.host, false), versionCommand()],
            this.lifetime.signal,
          )
          versionStr = versionOut.trim()
        }
        if (this.stopped) return
        if (versionStr !== PROTOCOL_VERSION) {
          this.state(
            'paused',
            `远端共享会话协议版本不兼容（收到 ${versionStr || '空'}，要求 ${PROTOCOL_VERSION}），已停止操作`,
          )
          return
        }
      } catch (e) {
        if (this.stopped) return
        const { text, code, killed } = errorDiagnostic(e)
        const failure = classifyProtocolError(text, killed ? 255 : code)
        if (failure.transient) this.lost(255, text || 'Connection timed out')
        else this.state('paused', failure.reason, failure.missingTmux)
        return
      }

      // 2. 新建会话且远端支持 launch 时跳过 ensure 直达单次 PTY 启动；
      //    仅当远端脚本较旧不支持 launch 时回退到 new -> attach；历史会话则保持原 ensure 路径。
      if (freshLaunch && !supportsLaunch) {
        const launchDir = freshLaunch.directory || this.target.attachmentRoot || this.target.root || DEFAULT_MANAGED_ROOT
        let cmd: string
        try {
          cmd = newSessionCommand(runtime, id, launchDir, freshLaunch.title)
        } catch (err) {
          this.state('paused', err instanceof Error ? err.message : String(err))
          return
        }
        try {
          this.pendingFreshLaunch = undefined
          const newOut = await this.deps.probe(
            [...sshArgs(this.target.host, false), cmd],
            this.lifetime.signal,
          )
          if (this.stopped) return
          const report = parseEnsureReport(newOut)
          if (report.state !== 'active') {
            const pids = [...report.instances.map(i => i.pid), ...(report.unidentified ?? [])]
            const failure = classifyProtocolError(`Session ${report.state}; PIDs ${JSON.stringify(pids)}`)
            this.state('paused', failure.reason, failure.missingTmux, { blockKind: failure.blockKind, blockPids: failure.blockPids, blockInstances: report.instances })
            return
          }
        } catch (e) {
          if (this.stopped) return
          const { text, code, killed } = errorDiagnostic(e)
          const failure = classifyProtocolError(text, killed ? 255 : code)
          if (failure.transient) this.lost(255, text || 'Connection timed out')
          else this.state('paused', failure.reason, failure.missingTmux, { blockKind: failure.blockKind, blockPids: failure.blockPids })
          return
        }
      } else if (!freshLaunch && ensureDir !== undefined) {
        const signal = this.lifetime.signal
        const active = (report?: ReturnType<typeof parseEnsureReport>) => report?.state === 'active' &&
          report.instances.length === 1 && (!report.unidentified?.length || report.instances[0].canonical === true)
        try {
          const dir = normalizeHostDirectory(ensureDir, runtime)
          const runStandalone = () => {
            const cmd = ensureCommand(runtime, id, dir)
            markEnsureSent()
            return this.deps.probe([...sshArgs(this.target.host, false), cmd], signal)
          }
          let out: string
          if (this.deps.hostEnsure) {
            try {
              out = await this.deps.hostEnsure(runtime, id, dir, signal, markEnsureSent)
              markEnsureSent()
            } catch (err) {
              if (signal.aborted) return
              const failure = err as { protocolError?: boolean; deliveryUnknown?: boolean }
              if (ensureSent || failure?.protocolError || failure?.deliveryUnknown) throw err
              out = await runStandalone()
            }
          } else out = await runStandalone()
          if (this.stopped) return
          const report = parseEnsureReport(out)
          if (!active(report) && !active(await this.inspectSession())) {
            if (this.stopped) return
            const pids = [...report.instances.map(i => i.pid), ...(report.unidentified ?? [])]
            const failure = classifyProtocolError(`Session ${report.state}; PIDs ${JSON.stringify(pids)}`)
            this.state('paused', failure.reason, failure.missingTmux, { blockKind: failure.blockKind, blockPids: failure.blockPids, blockInstances: report.instances })
            return
          }
        } catch (err) {
          if (this.stopped) return
          const { text, code, killed } = errorDiagnostic(err)
          const failure = classifyProtocolError(text, killed ? 255 : code)
          const unknown = (err as { deliveryUnknown?: boolean })?.deliveryUnknown || (ensureSent && failure.transient)
          if (unknown) markEnsureSent()
          const current = (unknown || failure.blockKind) ? await this.inspectSession() : undefined
          if (this.stopped) return
          if (!active(current)) {
            if (current && current.state !== 'active') {
              const pids = [...current.instances.map(i => i.pid), ...(current.unidentified ?? [])]
              const actual = classifyProtocolError(`Session ${current.state}; PIDs ${JSON.stringify(pids)}`)
              this.state('paused', actual.reason, actual.missingTmux, { blockKind: actual.blockKind, blockPids: actual.blockPids, blockInstances: current.instances })
            } else if (failure.transient || unknown) this.lost(255, failure.transient ? text : 'Connection lost')
            else this.state('paused', failure.reason, failure.missingTmux, { blockKind: failure.blockKind, blockPids: failure.blockPids })
            return
          }
        }
        if (this.stopped) return
      }
    } finally {
      this.resolving = false
    }

    // 3. 开带 PTY 的 SSH：新建直连走 launch（单次 SSH 创建规范 tmux + Claude 并附着），历史恢复/断网重连严格走 attach。
    let ptyCmd: string
    try {
      if (freshLaunch && supportsLaunch) {
        const launchDir = freshLaunch.directory || this.target.attachmentRoot || this.target.root || DEFAULT_MANAGED_ROOT
        ptyCmd = launchCommand(runtime, id, token, launchDir, freshLaunch.title)
      } else {
        ptyCmd = attachCommand(runtime, id, token)
      }
    } catch (err) {
      this.state('paused', err instanceof Error ? err.message : String(err))
      return
    }
    let proc: ReturnType<AttachDeps['spawn']>
    try {
      proc = this.deps.spawn(
        [...sshArgs(this.target.host, true), ptyCmd],
        this.cols,
        this.rows,
      )
    } catch {
      this.state('paused', '无法启动 OpenSSH')
      return
    }
    this.pendingFreshLaunch = undefined
    this.proc = proc
    const check = (this.check = new AbortController())
    let diagnostic = ''
    let recentOutput = ''
    let firstOutputSeen = false
    let wakeOnFirstOutput: (() => void) | undefined
    proc.onData((data) => {
      if (this.proc !== proc) return
      if (!firstOutputSeen) {
        firstOutputSeen = true
        wakeOnFirstOutput?.()
        wakeOnFirstOutput = undefined
      }
      if (this.status.phase === 'connecting') diagnostic = (diagnostic + data).slice(-2000)
      recentOutput = (recentOutput + data).slice(-512)
      this.output(data)
    })
    proc.onExit(({ exitCode }) => {
      if (this.proc !== proc) return
      const wasConnected = this.status.phase === 'connected'
      this.proc = undefined
      check.abort()
      this.connectedSession = undefined
      if (exitCode === 0 && wasConnected && /\[detached\b/i.test(recentOutput)) {
        this.state('paused', '已在其他客户端接管，本端已自动离线')
        return
      }
      const failure = classifyProtocolError(diagnostic, exitCode)
      if (failure.transient) {
        this.state('waiting', failure.reason)
        this.timer = setTimeout(() => this.request(), Math.min(60000, 1500 * 2 ** Math.min(6, this.retries++)))
      } else {
        this.state('paused', failure.reason, failure.missingTmux, { blockKind: failure.blockKind, blockPids: failure.blockPids })
      }
    })

    // 4. 确认附着并同时拿回 tmux 身份：优先复用常驻宿主机通道（~15ms 单次 RPC，合并 confirmed + metadata），失败时回退独立 SSH。
    let confirmedOk = false
    let transient = false
    let confirmedIdentity: string | undefined
    let confirmedSession: string | undefined
    let peersDetached = false
    let useFastConfirm = Boolean(this.deps.hostConfirm)
    const confirmTimer = setTimeout(() => {
      if (this.proc !== proc) return
      this.proc = undefined
      check.abort()
      proc.kill()
      this.connectedSession = undefined
      this.state('paused', '在 20 秒内未能核验当前 SSH 客户端，已停止连接')
    }, 20_000)
    check.signal.addEventListener('abort', () => clearTimeout(confirmTimer), { once: true })
    for (let attempt = 0; ; attempt++) {
      if (this.proc !== proc || this.stopped || check.signal.aborted) return
      if (useFastConfirm) {
        const delayMs = attempt === 0 ? 50 : attempt < 8 ? 80 : attempt < 24 ? 140 : 450
        const alive = await new Promise<boolean>(resolve => {
          if (check.signal.aborted) { resolve(false); return }
          if (attempt === 0 && firstOutputSeen) { resolve(true); return }
          const done = (ok: boolean) => {
            clearTimeout(timer)
            check.signal.removeEventListener('abort', onAbort)
            if (wakeOnFirstOutput === onFirst) wakeOnFirstOutput = undefined
            resolve(ok)
          }
          const onAbort = () => done(false)
          const onFirst = () => done(true)
          const timer = setTimeout(() => done(true), delayMs)
          check.signal.addEventListener('abort', onAbort, { once: true })
          if (attempt === 0) wakeOnFirstOutput = onFirst
        })
        if (!alive || this.proc !== proc || this.stopped) return
        try {
          const res = await this.deps.hostConfirm!(runtime, id, token, check.signal)
          if (res.confirmed) {
            confirmedOk = true
            confirmedIdentity = res.identity
            confirmedSession = res.session
            peersDetached = res.peersDetachComplete === true
            break
          }
          continue
        } catch {
          if (check.signal.aborted || this.proc !== proc || this.stopped) return
          // 常驻探测通道不可用时立即切回独立 SSH confirmed 探针
          useFastConfirm = false
        }
      }
      if (attempt > 0) {
        const alive = await sleepAbortable(450, check.signal)
        if (!alive || this.proc !== proc || this.stopped) return
      }
      try {
        await this.deps.probe(
          [...sshArgs(this.target.host, false), confirmedCommand(runtime, id, token)],
          check.signal,
        )
        confirmedOk = true
        break
      } catch (e) {
        if (check.signal.aborted || this.proc !== proc || this.stopped) return
        const { code, killed } = errorDiagnostic(e)
        if (code === 255 || killed) {
          transient = true
          break
        }
      }
    }
    clearTimeout(confirmTimer)
    if (this.proc !== proc || this.stopped) return
    if (!confirmedOk) {
      this.proc = undefined
      proc.kill()
      this.connectedSession = undefined
      if (transient) {
        this.lost(255, diagnostic || 'Connection timed out')
      } else {
        const failure = diagnostic
          ? classifyProtocolError(diagnostic)
          : { reason: '未收到 serversync-session confirmed 确认，已停止连接', missingTmux: false, transient: false }
        this.state('paused', failure.reason, failure.missingTmux, { blockKind: failure.blockKind, blockPids: failure.blockPids })
      }
      return
    }

    // 5. 若常驻通道已一并返回合法身份与会话名，直接采用并省去第 5 次独立 SSH；否则按原逻辑只读补全。
    if (confirmedIdentity && /^\d+:\$\d+:\d+$/.test(confirmedIdentity) && confirmedSession && !/[\x00-\x1f\x7f]/.test(confirmedSession)) {
      this.target.identity = confirmedIdentity
      this.connectedSession = confirmedSession
    } else {
      try {
        const metaRaw = await this.deps.probe(
          [...sshArgs(this.target.host, false), clientMetadataCommand(runtime, id, token)],
          check.signal,
        )
        const meta = parseClientMetadata(metaRaw)
        if (meta) {
          this.target.identity = meta.identity
          this.connectedSession = meta.session
        }
      } catch {
        /* confirmed 已证实连接；元数据缺失时仍允许已连接终端工作，控制面自行按需核对。 */
      }
    }
    if (this.proc !== proc || this.stopped) return
    if (!this.connectedSession) this.connectedSession = canonicalSession(id)
    diagnostic = ''
    this.retries = 0
    this.peersDetachedOnConfirm = peersDetached
    this.state('connected')
  }

  private async connect(token: string) {
    if (this.usesProtocolV1()) {
      await this.connectV1(token)
      return
    }
    const first = this.first
    this.first = undefined
    let selected = this.target
    // 票据只在这轮有效；自动重连只查找已存在的会话。
    let script = this.target.claudeSessionId ? undefined : first?.script
    if (this.target.claudeSessionId) {
      this.resolving = true
      try {
        const id = this.target.claudeSessionId.toLowerCase()
        const listing = await this.deps.probe([...sshArgs(this.target.host, false), listSessions(id)], this.lifetime.signal)
        if (this.stopped) return
        const existing = resolveSession(this.target, listing, !!first?.resume)
        if (existing) selected = existing
        else if (first?.resume) {
          selected = { ...this.target, session: canonicalSession(id), identity: undefined }
          script = coldResumeScript(first.resume, token)
        } else {
          this.state('paused', '远端已无对应的 tmux，原会话可能已退出', true)
          return
        }
      } catch (e) {
        if (this.stopped) return
        const err = e as Error & { code?: number | string; killed?: boolean }
        if (err.code === 255 || err.killed) {
          this.lost(255, err.killed ? 'Connection timed out' : err.message)
        } else this.state('paused', err.code != null ? '无法读取远端 tmux 会话列表' : err.message)
        return
      } finally {
        this.resolving = false
      }
    }
    let proc: ReturnType<AttachDeps['spawn']>
    try {
      proc = this.deps.spawn(
        [...sshArgs(this.target.host, true), script ?? attachScript(selected, token)],
        this.cols,
        this.rows,
      )
    } catch {
      this.state('paused', '无法启动 OpenSSH')
      return
    }
    this.proc = proc
    const check = (this.check = new AbortController())
    let diagnostic = ''
    proc.onData((data) => {
      if (this.proc !== proc) return
      if (this.status.phase === 'connecting') diagnostic = (diagnostic + data).slice(-2000)
      this.output(data)
    })
    proc.onExit(({ exitCode }) => {
      if (this.proc !== proc) return
      this.proc = undefined
      check.abort()
      if (first?.resume && script && this.status.phase === 'connecting' && (exitCode === 0 || exitCode === 1)) {
        this.state('paused', '远端容器入口已退出或不可用，原 Claude 会话未能恢复')
      } else this.lost(exitCode, diagnostic)
    })
    let identity: string | undefined
    let transient = false
    try {
      identity = verifyProof(
        await this.deps.probe(
          [...sshArgs(this.target.host, false), proofScript(selected, token)],
          check.signal,
        ),
        token,
        selected.identity,
      )
    } catch (e) {
      const err = e as { code?: number | string; killed?: boolean }
      transient = err.code === 255 || !!err.killed
    }
    if (this.proc !== proc || this.stopped) return
    if (identity) {
      diagnostic = ''
      this.target.identity = identity
      this.connectedSession = selected.session
      this.retries = 0
      this.state('connected')
      return
    }
    // Never expose an unverified terminal to input or leave a second client behind.
    this.proc = undefined
    proc.kill()
    if (transient) this.lost(255, diagnostic)
    else this.state('paused', '无法核验当前 SSH 客户端已接回原 tmux')
  }
  write(s: string) {
    if (this.status.phase === 'connected' && this.messageInFlight!=='sendNow') this.proc?.write(s)
  }
  get nativeMessagePending(){return this.messageInFlight==='sendNow'}

  async runNativeMessage(target:ControlTarget, submit:()=>Promise<'written'|'unavailable'|'uncertain'>) {
    if(this.messageInFlight || !this.status.clientToken || this.status.phase!=='connected' ||
      this.status.clientToken!==target.token || this.status.identity!==target.identity ||
      this.target.claudeSessionId!==target.sid || !this.connectedSession)return 'unavailable'
    this.messageInFlight='sendNow'
    try{return await submit()}
    finally{this.messageInFlight=undefined}
  }
  async submitMessage(target:ControlTarget,text:string,mode:'enter'|'sendNow'='enter'):Promise<'written'|'unavailable'|'uncertain'> {
    const proc=this.proc
    const current=()=>!!proc && this.proc===proc && !this.stopped && this.status.phase==='connected' &&
      this.status.clientToken===target.token && this.status.identity===target.identity &&
      !!target.sid && this.target.claudeSessionId===target.sid && !!this.connectedSession
    // 普通提交只发 Enter，插话通过专用的原生按键路径发送。
    if(mode!=='enter' || this.messageInFlight || !current() || typeof text!=='string' || !text.trim() ||
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text))return 'unavailable'
    this.messageInFlight='enter'
    try {
      // 按终端的括号粘贴协议发送。把回车放到下一次写入，避免 CLI 将它并入粘贴文本。
      proc!.write('\x1b[200~'+text.replace(/\n/g,'\r')+'\x1b[201~')
      await new Promise<void>(resolve=>setTimeout(resolve,text.length<=400 && !text.includes('\n') ? 50 : 100))
      if(!current())return 'uncertain'
      proc!.write('\r')
      return 'written'
    } catch {return 'uncertain'}
    finally {this.messageInFlight=undefined}
  }
  async submitDirectSteer(
    target: ControlTarget,
    text: string,
    sequence = '\x18\x13',
    report?: (reason: string) => void,
  ): Promise<'written' | 'unavailable' | 'uncertain'> {
    const unavailable = (reason: string) => { report?.(reason); return 'unavailable' as const }
    const invalid = validateDirectSteerText(text)
    if (invalid) return unavailable(invalid)
    if (!DIRECT_STEER_SEQUENCES.has(sequence)) return unavailable('无效的插队快捷键序列。')
    const proc = this.proc
    const current = () =>
      !!proc && this.proc === proc && !this.stopped && this.status.phase === 'connected' &&
      this.status.clientToken === target.token && this.status.identity === target.identity &&
      !!target.sid && this.target.claudeSessionId === target.sid && !!this.connectedSession
    if (this.messageInFlight || !current()) return unavailable('终端连接已变化，或已有发送正在进行。')
    this.messageInFlight = 'sendNow'
    try {
      proc!.write('\x1b[200~' + text.replace(/\n/g, '\r') + '\x1b[201~')
      await new Promise<void>(resolve => setTimeout(resolve, 120))
      if (!current()) return 'uncertain'
      proc!.write(sequence)
      return 'written'
    } catch {
      return 'uncertain'
    } finally {
      this.messageInFlight = undefined
    }
  }
  writePromptKey(target: ControlTarget, data: string): boolean {
    if (!this.proc || this.stopped || this.messageInFlight || !this.connectedSession || this.status.phase !== 'connected' ||
        !target.token || this.status.clientToken !== target.token || this.status.identity !== target.identity ||
        !target.sid || this.target.claudeSessionId !== target.sid) return false
    this.proc.write(data)
    return true
  }
  clearDraft(target: ControlTarget, lines = 1): boolean {
    const proc = this.proc
    const current = () =>
      !!proc && this.proc === proc && !this.stopped && this.status.phase === 'connected' &&
      this.status.clientToken === target.token && this.status.identity === target.identity &&
      !!target.sid && this.target.claudeSessionId === target.sid && !!this.connectedSession
    if (this.messageInFlight || !current()) return false
    const count = Math.max(1, Math.min(20, Math.floor(lines || 1)))
    // Ctrl+E + Ctrl+U（多行逐行合并删除）：绝不发送 Ctrl+C 或 Esc，空框时也完全无副作用。
    const payload = count === 1 ? '\x05\x15' : '\x05\x15\x7f'.repeat(count - 1) + '\x05\x15'
    proc!.write(payload)
    return true
  }
  resize(c: number, r: number) {
    this.cols = c
    this.rows = r
    this.proc?.resize(c, r)
  }
  close() {
    this.lifetime.abort()
    this.stopped = true
    clearTimeout(this.timer)
    this.check?.abort()
    if (this.job) {
      const i = queue.indexOf(this.job)
      if (i >= 0) queue.splice(i, 1)
      this.job = undefined
    }
    const proc = this.proc
    this.proc = undefined
    proc?.kill()
  }
}
