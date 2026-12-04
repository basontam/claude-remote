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
const MAX_LINE_BYTES = 256 * 1024

export interface HostCapabilities {
  version: string
  supportsLaunch: boolean
  defaults?: InitialControls
  checkedAt: number
}

export interface HostConfirmResult {
  confirmed: boolean
  identity?: string
  session?: string
}

interface QueuedRequest {
  id: number
  payload: string
  timeoutMs: number
  resolve: (stdout: string) => void
  reject: (error: Error) => void
}

interface ControlWorker {
  readonly closed: boolean
  token: string
  rebind: (nextToken: string, signal?: AbortSignal) => void
  send: (req: Record<string, unknown>, timeoutMs?: number) => Promise<{ stdout: string }>
  close: (error?: Error) => void
}

const workers = new WeakMap<RemoteAttach, ControlWorker>()
const standbyWorkers = new Map<string, ControlWorker>()
const hostProbeWorkers = new Map<string, ControlWorker>()
const hostCapsCache = new Map<string, HostCapabilities>()
const hostWarmups = new Map<string, Promise<HostCapabilities | undefined>>()
const hostCommandsCache = new Map<string, { catalog: RemoteCommandCatalog; checkedAt: number }>()
const hostCommandsInflight = new Map<string, Promise<RemoteCommandCatalog>>()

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
    active = item
    requestTimer = setTimeout(() => close(Error('远端控制请求超时')), item.timeoutMs)
    try {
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
    send(req: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS) {
      if (closed) return Promise.reject(Error('远端控制通道已关闭'))
      const id = nextId++
      const payload = JSON.stringify({ id, req }) + '\n'
      return new Promise<{ stdout: string }>((resolve, reject) => {
        queue.push({ id, payload, timeoutMs, resolve: stdout => resolve({ stdout }), reject })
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

async function sendHostProbe(host: string, req: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  if (!canUsePersistentControlWorker()) throw Error('不可用')
  if (signal?.aborted) throw Error('已取消')
  const runOnce = async (freshOnly: boolean) => {
    if (freshOnly) {
      const old = hostProbeWorkers.get(host)
      if (old) {
        hostProbeWorkers.delete(host)
        old.close()
      }
    }
    const worker = getOrOpenHostProbeWorker(host)
    const { stdout } = await worker.send(req, HOST_PROBE_TIMEOUT_MS)
    return JSON.parse(stdout)
  }
  const hadExisting = Boolean(hostProbeWorkers.get(host) && !hostProbeWorkers.get(host)!.closed)
  try {
    return await runOnce(false)
  } catch (err) {
    if (hadExisting && !signal?.aborted) {
      return runOnce(true)
    }
    throw err
  }
}

export function getCachedHostCaps(host: string): HostCapabilities | undefined {
  const cached = hostCapsCache.get(host)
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
    const cached = getCachedHostCaps(host)
    if (cached && cached.version === '1') return cached
  }
  const reply = await sendHostProbe(host, { op: 'host-version', ...(configDir ? { config: configDir } : {}) }, signal)
  if (typeof reply?.reason === 'string') throw Error(reply.reason)
  const version = typeof reply?.version === 'string' ? reply.version.trim() : ''
  const defaults = initialControls(reply?.defaults)
  const caps: HostCapabilities = {
    version,
    supportsLaunch: reply?.supportsLaunch === true,
    ...(defaults && Object.keys(defaults).length ? { defaults } : {}),
    checkedAt: Date.now(),
  }
  if (version) hostCapsCache.set(host, caps)
  return caps
}

export async function probeHostConfirm(
  host: string,
  runtime: 'managed' | 'native',
  sid: string,
  token: string,
  signal?: AbortSignal,
): Promise<HostConfirmResult> {
  const reply = await sendHostProbe(host, { op: 'host-confirm', runtime, sid, token }, signal)
  if (typeof reply?.reason === 'string') throw Error(reply.reason)
  return {
    confirmed: reply?.confirmed === true,
    identity: typeof reply?.identity === 'string' ? reply.identity : undefined,
    session: typeof reply?.session === 'string' ? reply.session : undefined,
  }
}

export function warmupHostSession(host: string, configDir?: string): Promise<HostCapabilities | undefined> {
  if (!canUsePersistentControlWorker() || !host || !/^[a-zA-Z0-9_][a-zA-Z0-9@_.-]{0,254}$/.test(host)) {
    return Promise.resolve(undefined)
  }
  prewarmControlWorker(host)
  const cached = getCachedHostCaps(host)
  if (cached && cached.version === '1' && hostProbeWorkers.get(host) && !hostProbeWorkers.get(host)!.closed) {
    return Promise.resolve(cached)
  }
  const inflight = hostWarmups.get(host)
  if (inflight) return inflight
  const task = probeHostVersion(host, configDir, undefined, true)
    .catch(() => undefined)
    .finally(() => {
      if (hostWarmups.get(host) === task) hostWarmups.delete(host)
    })
  hostWarmups.set(host, task)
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

export function closeAllHostWorkers(): void {
  for (const worker of standbyWorkers.values()) worker.close()
  standbyWorkers.clear()
  for (const worker of hostProbeWorkers.values()) worker.close()
  hostProbeWorkers.clear()
  hostCapsCache.clear()
  hostWarmups.clear()
  hostCommandsCache.clear()
  hostCommandsInflight.clear()
}

export async function runPersistentControl(client: RemoteAttach, req: Record<string, unknown>): Promise<{ stdout: string }> {
  const token = client.status.clientToken ?? ''
  let worker = workers.get(client)
  const reused = Boolean(worker && !worker.closed && worker.token === token)
  const idempotent = req.op === 'read' || req.op === 'approval-read'
  if (!reused) {
    worker?.close()
    worker = openWorker(client, token)
    workers.set(client, worker)
  }
  try {
    // 复用长连接若遇 NAT/防火墙静默断链，读请求 2.5s 快速失败并立即切换新连接，避免卡满 10 秒。
    return await worker!.send(req, reused && idempotent ? REUSED_READ_TIMEOUT_MS : REQUEST_TIMEOUT_MS)
  } catch (error) {
    if (reused && idempotent && !client.lifetime.signal.aborted && (client.status.clientToken ?? '') === token) {
      worker?.close()
      const fresh = openWorker(client, token)
      workers.set(client, fresh)
      return fresh.send(req, REQUEST_TIMEOUT_MS)
    }
    throw error
  }
}

export function closeControlWorker(client: RemoteAttach): void {
  const worker = workers.get(client)
  if (worker) {
    workers.delete(client)
    worker.close()
  }
}
