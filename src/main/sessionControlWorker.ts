import * as childProcess from 'node:child_process'
import { deflateSync } from 'node:zlib'
import helper from '../../resources/remote/session-controls.py?raw'
import { initialControls, type InitialControls } from '../shared/remoteWorkspace'
import { sanitizeRemoteCommandCatalog, type RemoteCommandCatalog } from '../shared/composerCommands'
import { quote, sshArgs, sshExecutable, type RemoteAttach } from './remoteAttach'

const compressedHelper = deflateSync(helper).toString('base64')
// 第一行为压缩后的 session-controls.py，随后每行一条 NDJSON 请求；与 transcriptReader 同构的单向出向 SSH 长连接。
const workerBootstrap =
  "import sys,base64,zlib;ns={'__name__':'ttmux_control_worker'};" +
  "exec(compile(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())),'session-controls.py','exec'),ns);" +
  "ns['serve']()"

const IDLE_TIMEOUT_MS = 90 * 1000
const HOST_PROBE_IDLE_MS = 10 * 60 * 1000
const STANDBY_IDLE_MS = 5 * 60 * 1000
const HOST_CAPS_TTL_MS = 5 * 60 * 1000
const HOST_COMMANDS_TTL_MS = 60 * 1000
const REQUEST_TIMEOUT_MS = 10_000
const REUSED_READ_TIMEOUT_MS = 2_500
const HOST_PROBE_TIMEOUT_MS = 8_000
const HOST_SESSIONS_TIMEOUT_MS = 15_000
const HOST_ENSURE_TIMEOUT_MS = 20_000
const MAX_LINE_BYTES = 2 * 1024 * 1024

export interface HostCapabilities {
  version: string
  supportsLaunch: boolean
  supportsNew?: boolean
  defaults?: InitialControls
  checkedAt: number
}

export interface HostConfirmResult {
  confirmed: boolean
  identity?: string
  session?: string
  detachedPeers?: number
  peersDetachComplete?: boolean
}

export interface HostSessionCandidate {
  id: string
  displayName: string
  titleText?: string
  summary?: string
  excerpt?: string
  workingDirectory?: string
  lastModifiedUtc?: string
  activityText?: string
  hasTranscript?: boolean
  hasConversation?: boolean
  usesFallbackName?: boolean
}

interface CachedHostSession {
  rev: string
  mtime: number
  candidate: HostSessionCandidate
}

interface QueuedRequest {
  id: number
  payload: string
  timeoutMs: number
  signal?: AbortSignal
  onDispatch?: () => void
  resolve: (stdout: string) => void
  reject: (error: Error) => void
}

interface ControlWorker {
  readonly closed: boolean
  readonly idle: boolean
  token: string
  rebind: (nextToken: string, signal?: AbortSignal) => void
  send: (req: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal, onDispatch?: () => void) => Promise<{ stdout: string }>
  close: (error?: Error) => void
}

const workers = new WeakMap<RemoteAttach, ControlWorker>()
const standbyWorkers = new Map<string, ControlWorker>()
const hostProbeWorkers = new Map<string, ControlWorker>()
const hostCapsCache = new Map<string, HostCapabilities>()
const hostWarmups = new Map<string, Promise<HostCapabilities | undefined>>()
const hostCommandsCache = new Map<string, { catalog: RemoteCommandCatalog; checkedAt: number }>()
const hostCommandsInflight = new Map<string, Promise<RemoteCommandCatalog>>()
const hostSessionsCache = new Map<string, Map<string, CachedHostSession>>()
const hostSessionsInflight = new Map<string, Promise<HostSessionCandidate[]>>()

export function canUsePersistentControlWorker(): boolean {
  try {
    return typeof childProcess.spawn === 'function'
  } catch {
    return false
  }
}

function openRawWorker(host: string, initialToken: string, idleTimeoutMs: number, signal?: AbortSignal): ControlWorker {
  const child = childProcess.spawn(
    sshExecutable,
    [...sshArgs(host, false), 'python3 -I -B -u -c ' + quote(workerBootstrap)],
    { windowsHide: true, ...(signal ? { signal } : {}) },
  )
  const queue: QueuedRequest[] = []
  let active: QueuedRequest | undefined
  let nextId = 1
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let requestTimer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let boundToken = initialToken
  let pendingChunks: Buffer[] = []
  let pendingBytes = 0
  let boundSignal: AbortSignal | undefined
  const onAbort = () => close(Error('远端会话已关闭'))

  function detachAbort(): void {
    if (boundSignal) {
      boundSignal.removeEventListener('abort', onAbort)
      boundSignal = undefined
    }
  }

  function close(error = Error('远端控制通道已关闭')): void {
    if (closed) return
    closed = true
    detachAbort()
    clearTimeout(idleTimer)
    clearTimeout(requestTimer)
    pendingChunks = []
    pendingBytes = 0
    if (active) {
      const current = active
      active = undefined
      current.reject(error)
    }
    while (queue.length > 0) {
      queue.shift()!.reject(error)
    }
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }

  function armIdle(): void {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => close(Error('远端控制通道空闲回收')), idleTimeoutMs)
  }

  function pump(): void {
    if (closed || active || queue.length === 0) return
    clearTimeout(idleTimer)
    const item = queue.shift()!
    if (item.signal?.aborted) {
      item.reject(Error('已取消'))
      if (queue.length) pump()
      else armIdle()
      return
    }
    active = item
    requestTimer = setTimeout(() => close(Error('远端控制请求超时')), item.timeoutMs)
    try {
      item.onDispatch?.()
      child.stdin.write(item.payload)
    } catch (error) {
      close(error instanceof Error ? error : Error('远端控制写入失败'))
    }
  }

  function handleLine(line: string): void {
    if (!active || Buffer.byteLength(line) > MAX_LINE_BYTES) {
      close(Error('远端控制响应异常'))
      return
    }
    let parsed: { id?: unknown; ok?: unknown; data?: unknown }
    try {
      parsed = JSON.parse(line)
    } catch {
      close(Error('远端控制响应格式无效'))
      return
    }
    if (!parsed || typeof parsed !== 'object' || parsed.id !== active.id || typeof parsed.data !== 'object' || parsed.data === null) {
      close(Error('远端控制响应序号不匹配'))
      return
    }
    const current = active
    active = undefined
    clearTimeout(requestTimer)
    current.resolve(JSON.stringify(parsed.data))
    if (queue.length > 0) pump()
    else armIdle()
  }

  child.stdout.on('data', (chunk: Buffer | string) => {
    if (closed) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    let offset = 0
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset)
      if (nl === -1) {
        const tail = buf.subarray(offset)
        pendingBytes += tail.length
        if (pendingBytes > MAX_LINE_BYTES) {
          close(Error('远端控制响应超出单行上限'))
          return
        }
        pendingChunks.push(tail)
        return
      }
      const part = buf.subarray(offset, nl)
      if (pendingBytes + part.length > MAX_LINE_BYTES) {
        close(Error('远端控制响应超出单行上限'))
        return
      }
      const full = pendingChunks.length > 0 ? Buffer.concat([...pendingChunks, part]) : part
      pendingChunks = []
      pendingBytes = 0
      offset = nl + 1
      const line = full.toString('utf8').replace(/\r$/, '')
      handleLine(line)
      if (closed) return
    }
  })

  child.stderr.on('data', () => {
    /* 保留只读丢弃，避免 stderr 缓冲区阻塞子进程 */
  })
  child.on('error', err => close(err instanceof Error ? err : Error('远端控制通道错误')))
  child.stdin.on('error', err => close(err instanceof Error ? err : Error('远端控制输入关闭')))
  child.on('close', () => close())

  try {
    child.stdin.write(compressedHelper + '\n')
  } catch (error) {
    close(error instanceof Error ? error : Error('远端控制初始化失败'))
  }
  armIdle()

  return {
    get closed() {
      return closed
    },
    get idle() {
      return !active && !queue.length
    },
    get token() {
      return boundToken
    },
    set token(next: string) {
      boundToken = next
    },
    rebind(nextToken: string, nextSignal?: AbortSignal) {
      boundToken = nextToken
      detachAbort()
      if (nextSignal) {
        if (nextSignal.aborted) {
          close(Error('远端会话已关闭'))
          return
        }
        boundSignal = nextSignal
        nextSignal.addEventListener('abort', onAbort, { once: true })
      }
      armIdle()
    },
    close,
    send(req, timeoutMs = REQUEST_TIMEOUT_MS, signal, onDispatch) {
      if (signal?.aborted) return Promise.reject(Error('已取消'))
      if (closed) return Promise.reject(Error('远端控制通道已关闭'))
      const id = nextId++
      const payload = JSON.stringify({ id, req }) + '\n'
      return new Promise<{ stdout: string }>((resolve, reject) => {
        const cancel = () => {
          const index = queue.indexOf(item)
          if (index >= 0) queue.splice(index, 1)
          // 已写入的请求仍占用序号，必须先收完它的回执才能发送下一条。
          item.reject(Error('已取消'))
        }
        const cleanup = () => signal?.removeEventListener('abort', cancel)
        const item: QueuedRequest = {
          id, payload, timeoutMs, signal, onDispatch,
          resolve: stdout => { cleanup(); resolve({ stdout }) },
          reject: error => { cleanup(); reject(error) },
        }
        signal?.addEventListener('abort', cancel, { once: true })
        queue.push(item)
        pump()
      })
    },
  }
}

function openWorker(client: RemoteAttach, token: string): ControlWorker {
  const host = client.target.host
  const standby = standbyWorkers.get(host)
  if (standby && !standby.closed) {
    standbyWorkers.delete(host)
    standby.rebind(token, client.lifetime.signal)
    return standby
  }
  return openRawWorker(host, token, IDLE_TIMEOUT_MS, client.lifetime.signal)
}

function getOrOpenHostProbeWorker(host: string): ControlWorker {
  const existing = hostProbeWorkers.get(host)
  if (existing && !existing.closed) return existing
  const fresh = openRawWorker(host, 'host-probe', HOST_PROBE_IDLE_MS)
  hostProbeWorkers.set(host, fresh)
  return fresh
}

async function sendHostProbe(
  host: string,
  req: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = HOST_PROBE_TIMEOUT_MS,
  onDispatch?: () => void,
): Promise<any> {
  if (!canUsePersistentControlWorker()) throw Error('不可用')
  if (signal?.aborted) throw Error('已取消')
  const existing = hostProbeWorkers.get(host)
  const worker = getOrOpenHostProbeWorker(host)
  const readOnly = req.op === 'host-version' || req.op === 'host-inspect' || req.op === 'list-commands' || req.op === 'list-sessions'
  let dispatched = false
  const send = async (channel: ControlWorker) => {
    const { stdout } = await channel.send(req, timeoutMs, signal, () => { dispatched = true; onDispatch?.() })
    return JSON.parse(stdout)
  }
  try {
    return await send(worker)
  } catch (err) {
    if (!readOnly && dispatched) {
      throw Object.assign(Error(err instanceof Error ? err.message : '未收到远端回执'), { deliveryUnknown: true })
    }
    if (!readOnly || signal?.aborted || existing !== worker || !worker.closed || !hostProbeWorkers.has(host)) throw err
    return send(getOrOpenHostProbeWorker(host))
  }
}

function hostCapsKey(host: string, configDir?: string) {
  return JSON.stringify([host, configDir || ''])
}

export function getCachedHostCaps(host: string, configDir?: string): HostCapabilities | undefined {
  const cached = hostCapsCache.get(hostCapsKey(host, configDir))
  if (!cached) return undefined
  if (Date.now() - cached.checkedAt > HOST_CAPS_TTL_MS) return undefined
  return cached
}

export function prewarmControlWorker(host: string): void {
  if (!canUsePersistentControlWorker() || !host) return
  const existing = standbyWorkers.get(host)
  if (existing && !existing.closed) return
  const worker = openRawWorker(host, '', STANDBY_IDLE_MS)
  standbyWorkers.set(host, worker)
}

export async function probeHostVersion(
  host: string,
  configDir?: string,
  signal?: AbortSignal,
  force = false,
): Promise<HostCapabilities> {
  if (!force) {
    const cached = getCachedHostCaps(host, configDir)
    if (cached && cached.version === '1') return cached
  }
  const reply = await sendHostProbe(host, { op: 'host-version', ...(configDir ? { config: configDir } : {}) }, signal)
  if (typeof reply?.reason === 'string') throw Error(reply.reason)
  const version = typeof reply?.version === 'string' ? reply.version.trim() : ''
  const defaults = initialControls(reply?.defaults)
  const caps: HostCapabilities = {
    version,
    supportsLaunch: reply?.supportsLaunch === true,
    supportsNew: reply?.supportsNew === true,
    ...(defaults && Object.keys(defaults).length ? { defaults } : {}),
    checkedAt: Date.now(),
  }
  if (version) hostCapsCache.set(hostCapsKey(host, configDir), caps)
  return caps
}

export async function probeHostConfirm(
  host: string,
  runtime: 'managed' | 'native',
  sid: string,
  token: string,
  signal?: AbortSignal,
): Promise<HostConfirmResult> {
  const reply = await sendHostProbe(host, { op: 'host-confirm', runtime, sid, token, detachPeers: true }, signal)
  if (typeof reply?.reason === 'string') throw Error(reply.reason)
  return {
    confirmed: reply?.confirmed === true,
    identity: typeof reply?.identity === 'string' ? reply.identity : undefined,
    session: typeof reply?.session === 'string' ? reply.session : undefined,
    detachedPeers: typeof reply?.detachedPeers === 'number' ? reply.detachedPeers : undefined,
    peersDetachComplete: reply?.peersDetachComplete === true,
  }
}

export async function probeHostEnsure(
  host: string,
  runtime: 'managed' | 'native',
  sid: string,
  directory: string,
  signal?: AbortSignal,
  onDispatch?: () => void,
): Promise<string> {
  const reply = await sendHostProbe(
    host,
    { op: 'host-ensure', runtime, sid, directory },
    signal,
    HOST_ENSURE_TIMEOUT_MS,
    onDispatch,
  )
  if (typeof reply?.reason === 'string') throw Object.assign(Error(reply.reason), { protocolError: true })
  const rc = typeof reply?.returncode === 'number' ? reply.returncode : 1
  const stdout = typeof reply?.stdout === 'string' ? reply.stdout : ''
  const stderr = typeof reply?.stderr === 'string' ? reply.stderr : ''
  if (rc !== 0) {
    const err = Error(stderr.trim() || stdout.trim() || `serversync-session ensure exited ${rc}`) as Error & {
      code?: number
      stdout?: string
      stderr?: string
      protocolError?: boolean
    }
    err.code = rc
    err.stdout = stdout
    err.stderr = stderr
    err.protocolError = true
    throw err
  }
  return stdout
}

export async function probeHostInspect(
  host: string,
  runtime: 'managed' | 'native',
  sid: string,
  signal?: AbortSignal,
): Promise<string> {
  const reply = await sendHostProbe(host, { op: 'host-inspect', runtime, sid }, signal)
  if (typeof reply?.reason === 'string') throw Error(reply.reason)
  const rc = typeof reply?.returncode === 'number' ? reply.returncode : 1
  const stdout = typeof reply?.stdout === 'string' ? reply.stdout : ''
  const stderr = typeof reply?.stderr === 'string' ? reply.stderr : ''
  if (rc !== 0) {
    const err = Error(stderr.trim() || stdout.trim() || `serversync-session inspect exited ${rc}`) as Error & {
      code?: number
      stdout?: string
      stderr?: string
      protocolError?: boolean
    }
    err.code = rc
    err.stdout = stdout
    err.stderr = stderr
    err.protocolError = true
    throw err
  }
  return stdout
}

function formatSessionActivity(mtimeSec: number): { lastModifiedUtc?: string; activityText?: string } {
  if (!Number.isFinite(mtimeSec) || mtimeSec <= 0) return {}
  const date = new Date(mtimeSec * 1000)
  const lastModifiedUtc = date.toISOString()
  const pad = (n: number) => (n < 10 ? '0' + n : String(n))
  const activityText = `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return { lastModifiedUtc, activityText }
}

export async function probeHostSessions(host: string, configDir?: string): Promise<HostSessionCandidate[]> {
  if (!canUsePersistentControlWorker() || !host || !/^[a-zA-Z0-9_][a-zA-Z0-9@_.-]{0,254}$/.test(host)) {
    throw Error('宿主机常驻通道不可用')
  }
  const cacheKey = `${host}|${configDir || ''}`
  const inflight = hostSessionsInflight.get(cacheKey)
  if (inflight) return inflight
  const run = async (): Promise<HostSessionCandidate[]> => {
    const prevMap = hostSessionsCache.get(cacheKey) ?? new Map<string, CachedHostSession>()
    const known: Record<string, string> = {}
    let knownCount = 0
    for (const [sid, entry] of prevMap) {
      if (entry.rev && knownCount < 400) {
        known[sid] = entry.rev
        knownCount++
      }
    }
    const reply = await sendHostProbe(
      host,
      {
        op: 'list-sessions',
        ...(configDir ? { config: configDir } : {}),
        ...(knownCount > 0 ? { known } : {}),
      },
      undefined,
      HOST_SESSIONS_TIMEOUT_MS,
    )
    if (typeof reply?.reason === 'string') throw Error(reply.reason)
    if (!Array.isArray(reply?.sessions)) throw Error('远端会话列表响应无效')
    const nextMap = new Map<string, CachedHostSession>()
    const ordered: Array<{ mtime: number; candidate: HostSessionCandidate }> = []
    for (const row of reply.sessions) {
      if (!row || typeof row.id !== 'string') continue
      const sid = row.id.toLowerCase()
      if (row.u === 1) {
        const cached = prevMap.get(sid)
        if (cached) {
          nextMap.set(sid, cached)
          ordered.push({ mtime: cached.mtime, candidate: cached.candidate })
        }
        continue
      }
      if (!row.hasConversation) continue
      const mtime = typeof row.mtime === 'number' && Number.isFinite(row.mtime) ? row.mtime : 0
      const title = typeof row.summary === 'string' && row.summary.trim() ? row.summary.trim() : ''
      const brief = typeof row.conversationSummary === 'string' && row.conversationSummary.trim() ? row.conversationSummary.trim() : ''
      const excerpt = typeof row.conversationExcerpt === 'string' && row.conversationExcerpt.trim() ? row.conversationExcerpt.trim() : ''
      const cwd = typeof row.cwd === 'string' ? row.cwd.trim() : ''
      const displayName = title || brief || excerpt.split('\n')[0]?.slice(0, 48) || sid.slice(0, 8)
      const { lastModifiedUtc, activityText } = formatSessionActivity(mtime)
      const candidate: HostSessionCandidate = {
        id: sid,
        displayName,
        titleText: title || displayName,
        summary: brief || undefined,
        excerpt: excerpt || undefined,
        workingDirectory: cwd || undefined,
        lastModifiedUtc,
        activityText,
        hasTranscript: row.hasHistory === true,
        hasConversation: true,
        usesFallbackName: row.usesFallbackName === true,
      }
      const rev = typeof row.rev === 'string' ? row.rev : ''
      nextMap.set(sid, { rev, mtime, candidate })
      ordered.push({ mtime, candidate })
    }
    hostSessionsCache.set(cacheKey, nextMap)
    ordered.sort((a, b) => b.mtime - a.mtime)
    return ordered.map(item => item.candidate)
  }
  const task = run().finally(() => {
    if (hostSessionsInflight.get(cacheKey) === task) hostSessionsInflight.delete(cacheKey)
  })
  hostSessionsInflight.set(cacheKey, task)
  return task
}

export function warmupHostSession(host: string, configDir?: string): Promise<HostCapabilities | undefined> {
  if (!canUsePersistentControlWorker() || !host || !/^[a-zA-Z0-9_][a-zA-Z0-9@_.-]{0,254}$/.test(host)) {
    return Promise.resolve(undefined)
  }
  prewarmControlWorker(host)
  const cached = getCachedHostCaps(host, configDir)
  if (cached && cached.version === '1' && hostProbeWorkers.get(host) && !hostProbeWorkers.get(host)!.closed) {
    return Promise.resolve(cached)
  }
  const key = hostCapsKey(host, configDir)
  const inflight = hostWarmups.get(key)
  if (inflight) return inflight
  const task = probeHostVersion(host, configDir, undefined, true)
    .catch(() => undefined)
    .finally(() => {
      if (hostWarmups.get(key) === task) hostWarmups.delete(key)
    })
  hostWarmups.set(key, task)
  return task
}

export async function probeHostCommands(
  host: string,
  configDir?: string,
  projectDir?: string,
  force = false,
): Promise<RemoteCommandCatalog> {
  if (!canUsePersistentControlWorker() || !host || !/^[a-zA-Z0-9_][a-zA-Z0-9@_.-]{0,254}$/.test(host)) {
    return { skills: [], commands: [] }
  }
  const key = `${host}|${configDir || ''}|${projectDir || ''}`
  const cached = hostCommandsCache.get(key)
  if (!force && cached && Date.now() - cached.checkedAt <= HOST_COMMANDS_TTL_MS) {
    return cached.catalog
  }
  const inflight = hostCommandsInflight.get(key)
  if (inflight) return inflight
  const task = sendHostProbe(host, {
    op: 'list-commands',
    ...(configDir ? { config: configDir } : {}),
    ...(projectDir ? { project: projectDir } : {}),
  })
    .then(reply => {
      if (typeof reply?.reason === 'string') throw Error(reply.reason)
      const catalog = sanitizeRemoteCommandCatalog(reply)
      hostCommandsCache.set(key, { catalog, checkedAt: Date.now() })
      return catalog
    })
    .catch(() => cached?.catalog ?? { skills: [], commands: [] })
    .finally(() => {
      if (hostCommandsInflight.get(key) === task) hostCommandsInflight.delete(key)
    })
  hostCommandsInflight.set(key, task)
  return task
}

export function closeIdleHostWorkers(): void {
  for (const pool of [standbyWorkers, hostProbeWorkers]) {
    for (const [key, worker] of pool) {
      if (!worker.idle) continue
      pool.delete(key)
      worker.close()
    }
  }
}

export function closeAllHostWorkers(): void {
  for (const worker of standbyWorkers.values()) worker.close()
  standbyWorkers.clear()
  for (const worker of hostProbeWorkers.values()) worker.close()
  hostProbeWorkers.clear()
  hostCapsCache.clear()
  hostWarmups.clear()
  hostCommandsCache.clear()
  hostCommandsInflight.clear()
  hostSessionsCache.clear()
  hostSessionsInflight.clear()
}

export async function runPersistentControl(client: RemoteAttach, req: Record<string, unknown>): Promise<{ stdout: string }> {
  const token = client.status.clientToken ?? ''
  const getOrOpen = () => {
    const current = workers.get(client)
    if (current && !current.closed && current.token === token) return current
    current?.close()
    const fresh = openWorker(client, token)
    workers.set(client, fresh)
    return fresh
  }
  const existing = workers.get(client)
  const worker = getOrOpen()
  const reused = existing === worker
  const idempotent = req.op === 'read' || req.op === 'approval-read'
  try {
    return await worker.send(req, reused && idempotent ? REUSED_READ_TIMEOUT_MS : REQUEST_TIMEOUT_MS)
  } catch (error) {
    if (reused && idempotent && worker.closed && workers.has(client) && !client.lifetime.signal.aborted && (client.status.clientToken ?? '') === token) {
      return getOrOpen().send(req, REQUEST_TIMEOUT_MS)
    }
    throw error
  }
}

export function closeIdleControlWorker(client: RemoteAttach): void {
  if (workers.get(client)?.idle) closeControlWorker(client)
}

export function closeControlWorker(client: RemoteAttach): void {
  const worker = workers.get(client)
  if (worker) {
    workers.delete(client)
    worker.close()
  }
}
